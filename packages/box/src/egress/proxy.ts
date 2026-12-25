import { lookup } from 'node:dns/promises';
import { createServer, request as httpRequest, STATUS_CODES, type IncomingMessage, type ServerResponse } from 'node:http';
import { connect, type Socket } from 'node:net';
import { connect as tlsConnect, createSecureContext, rootCertificates, TLSSocket } from 'node:tls';
import type { Duplex } from 'node:stream';
import { carriesBody, withoutHopByHop } from '../http/headers';
import { listenOnUnixSocket } from '../infrastructure/unix-socket';
import { isAllowed, isPublicAddress } from './allowlist';

export interface EgressEvent {
  host: string;
  port: number;
  allowed: boolean;
  /** The box whose proxy credentials came with it; absent for an anonymous request. */
  box?: string;
  /** The proxy answered the tunnel itself and sent its requests on with the role's credential. */
  brokered?: true;
}

/** The hosts whose tunnels the proxy can answer itself, to add a credential the box never holds. */
export const BROKERED_HOSTS: ReadonlySet<string> = new Set(['github.com', 'api.github.com']);

/** What gh and git send; TRACE and the like never leave with the credential. */
const BROKERED_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']);

export interface EgressBroker {
  /** The Authorization header for a request of `box` to `host`, or undefined: tunnelled untouched. */
  authorization(box: string, host: string): string | undefined;
  /** The key and certificate the proxy presents for `host`, signed by the CA boxes trust. */
  leaf(host: string): { key: string; cert: string };
  /** Trusted for the upstream connection on top of the system roots (tests). */
  upstreamCa?: string;
}

export interface EgressProxyOptions {
  socketPath: string;
  /** The hosts `box` may reach; undefined for an anonymous box. */
  list: (box?: string) => readonly string[];
  log: (e: EgressEvent) => void;
  /**
   * The box a token (the password of Basic proxy credentials) belongs to, or undefined (refused, 407).
   * A request without credentials is anonymous: the VM's own Docker, image builds, a box that drops them.
   */
  identify: (token: string) => Promise<string | undefined>;
  resolve?: (host: string) => Promise<string[]>;
  isAddressAllowed?: (address: string) => boolean;
  dial?: (address: string, port: number) => Socket;
  broker?: EgressBroker;
}

export interface EgressProxy {
  socketPath: string;
  close(): Promise<void>;
}

const CONNECT_TARGET = /^(?:\[([0-9a-fA-F:.]+)\]|([^\s:/@[\]]+)):(\d{1,5})$/;

async function lookupAll(host: string): Promise<string[]> {
  return (await lookup(host, { all: true })).map((a) => a.address);
}

function dialAddress(address: string, port: number): Socket {
  return connect({ host: address, port });
}

function sameHost(a: string, b: string): boolean {
  const strip = (h: string) => h.toLowerCase().replace(/\.$/, '');
  return strip(a) === strip(b);
}

function parseHttpTarget(req: IncomingMessage): { host: string; port: number; path: string } | undefined {
  const hostHeader = req.headers.host;
  if (!req.url?.startsWith('http://') || !hostHeader) return undefined;
  let url: URL;
  let declared: URL;
  try {
    url = new URL(req.url);
    declared = new URL(`http://${hostHeader}`);
  } catch {
    return undefined;
  }
  if (url.username || url.password || declared.username || declared.pathname !== '/') return undefined;
  if (!sameHost(url.hostname, declared.hostname) || url.port !== declared.port) return undefined;
  return { host: url.hostname.toLowerCase(), port: url.port ? Number(url.port) : 80, path: url.pathname + url.search };
}

function parseConnectTarget(target: string | undefined): { host: string; port: number } | undefined {
  const match = CONNECT_TARGET.exec(target ?? '');
  if (!match) return undefined;
  const port = Number(match[3]);
  if (port < 1 || port > 65535) return undefined;
  return { host: (match[1] ?? match[2]!).toLowerCase(), port };
}

const CHALLENGE = 'Basic realm="tarfa-box"';

function rawStatus(status: number): string {
  const challenge = status === 407 ? `Proxy-Authenticate: ${CHALLENGE}\r\n` : '';
  return `HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\n${challenge}Connection: close\r\nContent-Length: 0\r\n\r\n`;
}

/** The password of Basic proxy credentials, '' when there are none, undefined when they are not Basic. */
function proxyPassword(req: IncomingMessage): string | undefined {
  const header = req.headers['proxy-authorization'];
  if (header === undefined) return '';
  const match = /^basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(header);
  if (!match) return undefined;
  const decoded = Buffer.from(match[1]!, 'base64').toString('utf8');
  const colon = decoded.indexOf(':');
  // Credentials sent with no password are wrong ones, not none.
  return colon < 0 || colon === decoded.length - 1 ? undefined : decoded.slice(colon + 1);
}

type Caller = { box?: string } | 'refused';

export async function startEgressProxy(opts: EgressProxyOptions): Promise<EgressProxy> {
  const resolve = opts.resolve ?? lookupAll;
  const isAddressAllowed = opts.isAddressAllowed ?? isPublicAddress;
  const dial = opts.dial ?? dialAddress;
  const tunnels = new Set<Duplex>();
  const brokered = new WeakMap<object, { box: string; host: string; address: string }>();
  const broker = opts.broker;

  // A brokered tunnel's requests, decrypted with the host's leaf: each is sent on, over TLS
  // verified against the real host, with the role's credential in place of whatever the box sent.
  const answer = createServer((req, res) => {
    try {
      answerOne(req, res);
    } catch {
      if (res.headersSent) res.destroy();
      else res.writeHead(500, { connection: 'close' }).end();
    }
  });

  function answerOne(req: IncomingMessage, res: ServerResponse): void {
    const ctx = brokered.get(req.socket);
    const authorization = ctx && broker?.authorization(ctx.box, ctx.host);
    if (!ctx || !authorization) {
      res.writeHead(403, { connection: 'close' }).end();
      return;
    }
    const declared = String(req.headers.host ?? '').toLowerCase().replace(/:443$/, '');
    // An absolute target (`GET https://other.example/x`) or `*` would leave GitHub's front end
    // to route a request that carries the role's credential.
    if (declared !== ctx.host || !req.url?.startsWith('/')) {
      res.writeHead(421, { connection: 'close' }).end();
      return;
    }
    if (!BROKERED_METHODS.has(req.method ?? '') || ((req.method === 'GET' || req.method === 'HEAD') && carriesBody(req))) {
      res.writeHead(req.method === 'GET' || req.method === 'HEAD' ? 400 : 405, { connection: 'close' }).end();
      return;
    }
    const headers = withoutHopByHop(req.headers);
    delete headers.authorization;
    // Transfer-Encoding is hop by hop and dropped above. A chunked body sent on unframed would let
    // the box write raw bytes, a second request, on a connection the credential opened.
    if (req.headers['transfer-encoding'] !== undefined) headers['transfer-encoding'] = 'chunked';
    // Over a TLS socket made here. createConnection is used only with no agent: `agent: false`
    // makes a default agent, which would send the request, credential and all, in clear text to
    // its own host. host and port name the vetted address, so no fallback reaches localhost.
    const upstream = httpRequest(
      {
        host: ctx.address,
        port: 443,
        method: req.method,
        path: req.url,
        headers: { ...headers, host: ctx.host, authorization },
        createConnection: () =>
          tlsConnect({
            socket: dial(ctx.address, 443),
            servername: ctx.host,
            ca: broker?.upstreamCa === undefined ? undefined : [...rootCertificates, broker.upstreamCa],
            ALPNProtocols: ['http/1.1'],
          }),
      },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 502, withoutHopByHop(upstreamRes.headers));
        upstreamRes.pipe(res);
        upstreamRes.on('error', () => res.destroy());
      },
    );
    upstream.on('error', () => {
      if (res.headersSent) res.destroy();
      else res.writeHead(502, { connection: 'close' }).end();
    });
    res.on('close', () => {
      if (!res.writableFinished) upstream.destroy();
    });
    req.pipe(upstream);
  }

  // The name is checked against the list before any lookup, and every address it resolves to
  // must be public: an allowed name pointing at an internal address must not reach host services.
  // The vetted address is what gets dialled, so a second lookup cannot rebind the name.
  async function caller(req: IncomingMessage): Promise<Caller> {
    const token = proxyPassword(req);
    if (token === '') return {};
    const box = token === undefined ? undefined : await opts.identify(token).catch(() => undefined);
    return box === undefined ? 'refused' : { box };
  }

  async function vet(host: string, port: number, who: { box?: string }, extra: readonly string[] = []): Promise<{ address: string } | { status: number }> {
    if (!isAllowed(host, port, [...opts.list(who.box), ...extra])) {
      opts.log({ host, port, allowed: false, ...who });
      return { status: 403 };
    }
    let addresses: string[];
    try {
      addresses = await resolve(host);
    } catch {
      return { status: 502 };
    }
    if (addresses.length === 0 || !addresses.every(isAddressAllowed)) {
      opts.log({ host, port, allowed: false, ...who });
      return { status: 403 };
    }
    opts.log({ host, port, allowed: true, ...who, ...(extra.length > 0 ? { brokered: true as const } : {}) });
    return { address: addresses[0]! };
  }

  async function forward(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const target = parseHttpTarget(req);
    if (!target || ((req.method === 'GET' || req.method === 'HEAD') && carriesBody(req))) {
      res.writeHead(400, { connection: 'close' }).end();
      return;
    }
    const who = await caller(req);
    if (who === 'refused') {
      res.writeHead(407, { connection: 'close', 'proxy-authenticate': CHALLENGE }).end();
      return;
    }
    const verdict = await vet(target.host, target.port, who);
    if ('status' in verdict) {
      res.writeHead(verdict.status, { connection: 'close' }).end();
      return;
    }
    const upstream = httpRequest(
      {
        method: req.method,
        path: target.path,
        headers: withoutHopByHop(req.headers),
        createConnection: () => dial(verdict.address, target.port),
      },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 502, withoutHopByHop(upstreamRes.headers));
        upstreamRes.pipe(res);
        upstreamRes.on('error', () => res.destroy());
      },
    );
    upstream.on('error', () => {
      if (res.headersSent) res.destroy();
      else res.writeHead(502, { connection: 'close' }).end();
    });
    req.pipe(upstream);
  }

  async function tunnel(req: IncomingMessage, client: Duplex, head: Buffer): Promise<void> {
    tunnels.add(client);
    client.on('error', () => client.destroy());
    client.on('close', () => tunnels.delete(client));
    const target = parseConnectTarget(req.url);
    if (!target) {
      client.end(rawStatus(400));
      return;
    }
    const who = await caller(req);
    if (who === 'refused') {
      client.end(rawStatus(407));
      return;
    }
    // A host the role holds a credential for is reached through the broker, listed or not.
    const viaBroker =
      broker !== undefined && who.box !== undefined && target.port === 443 && BROKERED_HOSTS.has(target.host) && broker.authorization(who.box, target.host) !== undefined;
    const verdict = await vet(target.host, target.port, who, viaBroker ? [target.host] : []);
    if ('status' in verdict) {
      client.end(rawStatus(verdict.status));
      return;
    }
    if (client.destroyed) return;
    if (viaBroker) {
      const { key, cert } = broker.leaf(target.host);
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length > 0) client.unshift(head);
      const tls = new TLSSocket(client, { isServer: true, secureContext: createSecureContext({ key, cert }), ALPNProtocols: ['http/1.1'] });
      tunnels.add(tls);
      tls.on('error', () => tls.destroy());
      tls.on('close', () => {
        tunnels.delete(tls);
        client.destroy();
      });
      brokered.set(tls, { box: who.box!, host: target.host, address: verdict.address });
      answer.emit('connection', tls);
      return;
    }
    const upstream = dial(verdict.address, target.port);
    tunnels.add(upstream);
    let connected = false;
    upstream.on('error', () => {
      if (connected) client.destroy();
      else client.end(rawStatus(502));
      upstream.destroy();
    });
    upstream.on('close', () => {
      tunnels.delete(upstream);
      client.destroy();
    });
    client.on('close', () => upstream.destroy());
    upstream.once('connect', () => {
      connected = true;
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length > 0) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
  }

  const server = createServer((req, res) => {
    forward(req, res).catch(() => {
      if (res.headersSent) res.destroy();
      else res.writeHead(500, { connection: 'close' }).end();
    });
  });
  server.on('connect', (req, client: Duplex, head: Buffer) => {
    tunnel(req, client, head).catch(() => client.end(rawStatus(500)));
  });

  await listenOnUnixSocket(server, opts.socketPath);

  return {
    socketPath: opts.socketPath,
    close: () =>
      new Promise<void>((done) => {
        for (const socket of tunnels) socket.destroy();
        server.closeAllConnections();
        server.close(() => done());
      }),
  };
}

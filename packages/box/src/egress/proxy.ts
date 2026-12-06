import { lookup } from 'node:dns/promises';
import {
  createServer,
  request as httpRequest,
  STATUS_CODES,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type ServerResponse,
} from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { isAllowed, isPublicAddress } from './allowlist';

export interface EgressEvent {
  host: string;
  port: number;
  allowed: boolean;
}

export interface EgressProxyOptions {
  port: number;
  host: '127.0.0.1';
  list: () => readonly string[];
  log: (e: EgressEvent) => void;
  resolve?: (host: string) => Promise<string[]>;
  isAddressAllowed?: (address: string) => boolean;
  dial?: (address: string, port: number) => Socket;
}

export interface EgressProxy {
  port: number;
  close(): Promise<void>;
}

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

const CONNECT_TARGET = /^(?:\[([0-9a-fA-F:.]+)\]|([^\s:/@[\]]+)):(\d{1,5})$/;

async function lookupAll(host: string): Promise<string[]> {
  return (await lookup(host, { all: true })).map((a) => a.address);
}

function dialAddress(address: string, port: number): Socket {
  return connect({ host: address, port });
}

function withoutHopByHop(headers: IncomingHttpHeaders): OutgoingHttpHeaders {
  const listed = new Set(
    String(headers.connection ?? '')
      .split(',')
      .map((token) => token.trim().toLowerCase())
      .filter(Boolean),
  );
  const out: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || HOP_BY_HOP.has(name) || listed.has(name)) continue;
    out[name] = value;
  }
  return out;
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

function carriesBody(req: IncomingMessage): boolean {
  return req.headers['transfer-encoding'] !== undefined || Number(req.headers['content-length'] ?? 0) !== 0;
}

function rawStatus(status: number): string {
  return `HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`;
}

export async function startEgressProxy(opts: EgressProxyOptions): Promise<EgressProxy> {
  const resolve = opts.resolve ?? lookupAll;
  const isAddressAllowed = opts.isAddressAllowed ?? isPublicAddress;
  const dial = opts.dial ?? dialAddress;
  const tunnels = new Set<Duplex>();

  // The name is checked against the list before any lookup, and every address it resolves to
  // must be public: an allowed name pointing at an internal address must not reach host services.
  // The vetted address is what gets dialled, so a second lookup cannot rebind the name.
  async function vet(host: string, port: number): Promise<{ address: string } | { status: number }> {
    if (!isAllowed(host, port, opts.list())) {
      opts.log({ host, port, allowed: false });
      return { status: 403 };
    }
    let addresses: string[];
    try {
      addresses = await resolve(host);
    } catch {
      return { status: 502 };
    }
    if (addresses.length === 0 || !addresses.every(isAddressAllowed)) {
      opts.log({ host, port, allowed: false });
      return { status: 403 };
    }
    opts.log({ host, port, allowed: true });
    return { address: addresses[0]! };
  }

  async function forward(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const target = parseHttpTarget(req);
    if (!target || ((req.method === 'GET' || req.method === 'HEAD') && carriesBody(req))) {
      res.writeHead(400, { connection: 'close' }).end();
      return;
    }
    const verdict = await vet(target.host, target.port);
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
    const verdict = await vet(target.host, target.port);
    if ('status' in verdict) {
      client.end(rawStatus(verdict.status));
      return;
    }
    if (client.destroyed) return;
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

  await new Promise<void>((done, fail) => {
    server.once('error', fail);
    server.listen(opts.port, opts.host, () => {
      server.off('error', fail);
      done();
    });
  });

  return {
    port: (server.address() as AddressInfo).port,
    close: () =>
      new Promise<void>((done) => {
        for (const socket of tunnels) socket.destroy();
        server.closeAllConnections();
        server.close(() => done());
      }),
  };
}

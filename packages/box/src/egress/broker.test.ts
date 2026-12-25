import { mkdtempSync, rmSync } from 'node:fs';
import { Agent, request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import { createServer as createHttpsServer, type Server } from 'node:https';
import { connect, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect as tlsConnect, createSecureContext } from 'node:tls';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ensureBoxCa } from './box-ca';
import { startEgressProxy, type EgressEvent, type EgressProxyOptions, type BrokeredRequest } from './proxy';

const BOX = `feat-1.${'ab'.repeat(32)}`;
const OTHER = `feat-2.${'cd'.repeat(32)}`;
const proxyAuth = (token: string) => `Proxy-Authorization: Basic ${Buffer.from(`box:${token}`).toString('base64')}\r\n`;

const dir = mkdtempSync(join(tmpdir(), 'box-broker-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const ca = ensureBoxCa(join(dir, 'ca'));

interface Seen {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: string;
}

/** CONNECT through the proxy, then TLS trusting the box CA, as a box's gh or git would. */
function viaProxy(
  sock: string,
  opts: { host?: string; token?: string; method?: string; path?: string; headers?: Record<string, string>; body?: string; requests?: number },
): Promise<{ connect: string; responses: { status: number; headers: IncomingHttpHeaders; body: string }[] }> {
  const host = opts.host ?? 'api.github.com';
  return new Promise((resolve, reject) => {
    const raw = connect(sock);
    raw.on('error', reject);
    raw.write(`CONNECT ${host}:443 HTTP/1.1\r\nHost: ${host}:443\r\n${opts.token ? proxyAuth(opts.token) : ''}\r\n`);
    let head = '';
    const onData = (chunk: Buffer) => {
      head += chunk.toString('latin1');
      if (!head.includes('\r\n\r\n')) return;
      raw.off('data', onData);
      if (!/^HTTP\/1\.1 200 /.test(head)) {
        raw.destroy();
        resolve({ connect: head, responses: [] });
        return;
      }
      const tls = tlsConnect({ socket: raw, servername: host, ca: ca.cert, ALPNProtocols: ['http/1.1'] });
      tls.on('error', reject);
      const responses: { status: number; headers: IncomingHttpHeaders; body: string }[] = [];
      // One TLS socket for every request, kept alive between them, as gh reuses its connection.
      const agent = new Agent({ keepAlive: true, maxSockets: 1 });
      agent.createConnection = () => tls;
      const one = (left: number) => {
        // Plain HTTP over the TLS socket made above.
        const req = httpRequest(
          { method: opts.method ?? 'GET', path: opts.path ?? '/user', headers: { host, ...opts.headers }, agent },
          (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (c: string) => (body += c));
            res.on('end', () => {
              responses.push({ status: res.statusCode ?? 0, headers: res.headers, body });
              if (left > 1) one(left - 1);
              else {
                agent.destroy();
                tls.destroy();
                resolve({ connect: head, responses });
              }
            });
          },
        );
        req.on('error', reject);
        req.end(opts.body);
      };
      one(opts.requests ?? 1);
    };
    raw.on('data', onData);
  });
}

describe('egress broker', () => {
  let github: Server;
  let githubPort: number;
  let seen: Seen[];
  let handle: (seen: Seen, res: import('node:http').ServerResponse) => void;
  // The certificate the fake GitHub presents for each name it is asked for.
  let serves: Record<string, string>;
  let tokens: Record<string, string | undefined>;
  let events: EgressEvent[];
  let proxy: { socketPath: string; close(): Promise<void> } | undefined;

  async function start(overrides: Partial<EgressProxyOptions> = {}) {
    proxy = await startEgressProxy({
      socketPath: join(dir, 'proxy.sock'),
      list: () => [],
      log: (e) => events.push(e),
      resolve: async () => ['127.0.0.1'],
      isAddressAllowed: () => true,
      dial: () => connect(githubPort, '127.0.0.1'),
      identify: async (token) => ({ [BOX]: 'feat-1', [OTHER]: 'feat-2' })[token],
      broker: {
        authorization: (box, host) => (box === 'feat-1' && tokens[host] ? `Bearer ${tokens[host]}` : undefined),
        leaf: (host) => ca.leaf(host),
        upstreamCa: ca.cert,
      },
      ...overrides,
    });
    return proxy.socketPath;
  }

  beforeEach(async () => {
    seen = [];
    events = [];
    tokens = { 'api.github.com': 'role-secret', 'github.com': 'role-secret' };
    handle = (_s, res) => {
      res.setHeader('content-type', 'application/json');
      res.end('{"login":"bot"}');
    };
    serves = { 'api.github.com': 'api.github.com', 'github.com': 'github.com' };
    // No usable default: a connection that names no host, or the wrong one, does not verify.
    github = createHttpsServer({ ...ca.leaf('nobody.github.com'), SNICallback: (name, done) => done(null, createSecureContext(ca.leaf(serves[name] ?? 'nobody.github.com'))) }, (req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => (body += c.toString()));
      req.on('end', () => {
        const s = { method: req.method!, url: req.url!, headers: req.headers, body };
        seen.push(s);
        handle(s, res);
      });
    });
    githubPort = await new Promise((r) => github.listen(0, '127.0.0.1', () => r((github.address() as AddressInfo).port)));
  });

  afterEach(async () => {
    await proxy?.close();
    proxy = undefined;
    github.closeAllConnections();
    await new Promise<void>((r) => github.close(() => r()));
  });

  it("sends the box's request on with the role's credential in place of the box's own", async () => {
    const sock = await start();
    const { responses } = await viaProxy(sock, {
      token: BOX,
      method: 'POST',
      path: '/repos/acme-org/acme-app/issues',
      headers: { authorization: 'token box-placeholder', 'content-type': 'application/json' },
      body: '{"title":"t"}',
    });
    expect(responses).toEqual([{ status: 200, headers: expect.objectContaining({ 'content-type': 'application/json' }), body: '{"login":"bot"}' }]);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ method: 'POST', url: '/repos/acme-org/acme-app/issues', body: '{"title":"t"}' });
    expect(seen[0]!.headers.authorization).toBe('Bearer role-secret');
    expect(seen[0]!.headers.host).toBe('api.github.com');
    expect(seen[0]!.headers).not.toHaveProperty('proxy-authorization');
    expect(events).toEqual([{ host: 'api.github.com', port: 443, allowed: true, box: 'feat-1', brokered: true }]);
  });

  it('adds the credential to a request that came without one, as git sends its first', async () => {
    const sock = await start();
    await viaProxy(sock, { host: 'github.com', token: BOX, path: '/acme-org/acme-app.git/info/refs?service=git-upload-pack' });
    expect(seen[0]!.headers.authorization).toBe('Bearer role-secret');
    expect(seen[0]!.url).toBe('/acme-org/acme-app.git/info/refs?service=git-upload-pack');
  });

  it('serves several requests on one tunnel, each with the credential', async () => {
    const sock = await start();
    const { responses } = await viaProxy(sock, { token: BOX, requests: 3 });
    expect(responses.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(seen.map((s) => s.headers.authorization)).toEqual(['Bearer role-secret', 'Bearer role-secret', 'Bearer role-secret']);
  });

  it('hands a redirect back to the box rather than following it', async () => {
    handle = (_s, res) => res.writeHead(302, { location: 'https://objects.example.com/x' }).end();
    const sock = await start();
    const { responses } = await viaProxy(sock, { token: BOX });
    expect(responses[0]).toMatchObject({ status: 302, headers: expect.objectContaining({ location: 'https://objects.example.com/x' }) });
    expect(seen).toHaveLength(1);
  });

  it('refuses a request inside the tunnel for another host, before anything reaches upstream', async () => {
    const sock = await start();
    const { responses } = await viaProxy(sock, { token: BOX, headers: { host: 'evil.example.com' } });
    expect(responses[0]!.status).toBe(421);
    expect(seen).toEqual([]);
  });

  it('stops adding the credential once the role no longer holds it', async () => {
    const sock = await start();
    handle = (_s, res) => {
      tokens = {};
      res.end('{}');
    };
    const { responses } = await viaProxy(sock, { token: BOX, requests: 2 });
    expect(responses.map((r) => r.status)).toEqual([200, 403]);
    expect(seen).toHaveLength(1);
    const { connect: head } = await viaProxy(sock, { token: BOX });
    expect(head).toMatch(/^HTTP\/1\.1 403 /);
  });

  it('does not broker a box whose role holds no credential, nor an anonymous request: they need the list', async () => {
    const sock = await start();
    for (const token of [OTHER, undefined]) {
      const { connect: head, responses } = await viaProxy(sock, { token });
      expect(head).toMatch(/^HTTP\/1\.1 403 /);
      expect(responses).toEqual([]);
    }
    expect(seen).toEqual([]);
  });

  it('does not broker a host outside the brokered set, even for a box with credentials', async () => {
    tokens = { 'gitlab.com': 'role-secret' };
    const sock = await start();
    const { connect: head } = await viaProxy(sock, { host: 'gitlab.com', token: BOX });
    expect(head).toMatch(/^HTTP\/1\.1 403 /);
  });

  it('refuses a GET or HEAD with a body, which would go upstream unframed', async () => {
    const sock = await start();
    for (const method of ['GET', 'HEAD']) {
      const { responses } = await viaProxy(sock, { token: BOX, method, headers: { 'transfer-encoding': 'chunked' }, body: 'GET /smuggled HTTP/1.1\r\nHost: api.github.com\r\n\r\n' });
      expect(responses[0]!.status, method).toBe(400);
    }
    expect(seen).toEqual([]);
  });

  it('sends a chunked body on framed, as one request whatever it holds', async () => {
    const sock = await start();
    const body = 'x\r\n\r\nGET /smuggled HTTP/1.1\r\nHost: api.github.com\r\n\r\n';
    const { responses } = await viaProxy(sock, { token: BOX, method: 'POST', path: '/repos/acme-org/acme-app/issues', headers: { 'transfer-encoding': 'chunked' }, body });
    expect(responses[0]!.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ method: 'POST', url: '/repos/acme-org/acme-app/issues', body });
  });

  it('refuses an absolute or asterisk request target, which another host could be named in', async () => {
    const sock = await start();
    for (const path of ['https://evil.example.com/x', '*']) {
      const { responses } = await viaProxy(sock, { token: BOX, method: path === '*' ? 'OPTIONS' : 'GET', path });
      expect(responses[0]!.status, path).toBe(421);
    }
    expect(seen).toEqual([]);
  });

  it('sends no method gh and git do not use', async () => {
    const sock = await start();
    for (const method of ['TRACE', 'OPTIONS']) {
      const { responses } = await viaProxy(sock, { token: BOX, method, path: '/' });
      expect(responses[0]!.status, method).toBe(405);
    }
    // A CONNECT inside the tunnel never reaches the handler: the connection is closed.
    await expect(viaProxy(sock, { token: BOX, method: 'CONNECT', path: '/' })).rejects.toThrow();
    expect(seen).toEqual([]);
  });

  it('tunnels a listed host outside the brokered set untouched, even for a box with credentials', async () => {
    tokens = { 'gitlab.com': 'role-secret' };
    const sock = await start({ list: () => ['gitlab.com'] });
    const { connect: head } = await viaProxy(sock, { host: 'gitlab.com', token: BOX }).catch(() => ({ connect: 'tls failed after 200' }));
    expect(head).toMatch(/200|tls failed after 200/);
    expect(events).toEqual([{ host: 'gitlab.com', port: 443, allowed: true, box: 'feat-1' }]);
  });

  it('answers 502 when upstream presents a certificate for another name, even from a trusted CA', async () => {
    serves['github.com'] = 'api.github.com';
    const sock = await start();
    const { responses } = await viaProxy(sock, { host: 'github.com', token: BOX, path: '/acme-org/acme-app.git/info/refs' });
    expect(responses[0]!.status).toBe(502);
    expect(seen).toEqual([]);
  });

  it('refuses a merge before it reaches GitHub, says why, and records it', async () => {
    const records: BrokeredRequest[] = [];
    const sock = await start({ broker: { authorization: () => 'Bearer role-secret', leaf: (host) => ca.leaf(host), upstreamCa: ca.cert, record: (e) => records.push(e) } });
    const { responses } = await viaProxy(sock, { token: BOX, method: 'PUT', path: '/repos/acme-org/acme-app/pulls/12/merge', headers: { 'content-type': 'application/json', 'content-length': '2' }, body: '{}' });
    expect(responses[0]!.status).toBe(403);
    expect(JSON.parse(responses[0]!.body).message).toContain('merging a pull request');
    expect(seen).toEqual([]);
    expect(records).toEqual([{ box: 'feat-1', host: 'api.github.com', method: 'PUT', path: '/repos/acme-org/acme-app/pulls/12/merge', status: 403, denied: 'merging a pull request' }]);
  });

  it('reads a review whole to refuse an approval, and sends a comment review on unchanged', async () => {
    const records: BrokeredRequest[] = [];
    const sock = await start({ broker: { authorization: () => 'Bearer role-secret', leaf: (host) => ca.leaf(host), upstreamCa: ca.cert, record: (e) => records.push(e) } });
    const path = '/repos/acme-org/acme-app/pulls/12/reviews';
    const approve = await viaProxy(sock, { token: BOX, method: 'POST', path, headers: { 'transfer-encoding': 'chunked' }, body: '{"event":"APPROVE"}' });
    expect(approve.responses[0]!.status).toBe(403);
    expect(seen).toEqual([]);
    const comment = '{"event":"COMMENT","body":"nit"}';
    const sent = await viaProxy(sock, { token: BOX, method: 'POST', path, headers: { 'transfer-encoding': 'chunked' }, body: comment });
    expect(sent.responses[0]!.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ method: 'POST', url: path, body: comment });
    expect(seen[0]!.headers['content-length']).toBe(String(comment.length));
    expect(records.map((r) => [r.status, r.denied])).toEqual([[403, 'approving a review'], [200, undefined]]);
  });

  it('records a request the box hangs up on, as aborted', async () => {
    const records: BrokeredRequest[] = [];
    let answer!: () => void;
    handle = (_s, res) => (answer = () => res.end('{}'));
    const sock = await start({ broker: { authorization: () => 'Bearer role-secret', leaf: (host) => ca.leaf(host), upstreamCa: ca.cert, record: (e) => records.push(e) } });
    const raw = connect(sock);
    raw.write(`CONNECT api.github.com:443 HTTP/1.1\r\nHost: api.github.com:443\r\n${proxyAuth(BOX)}\r\n`);
    await new Promise((r) => raw.once('data', r));
    const tls = tlsConnect({ socket: raw, servername: 'api.github.com', ca: ca.cert });
    await new Promise((r) => tls.once('secureConnect', r));
    tls.write('POST /repos/acme-org/acme-app/issues HTTP/1.1\r\nHost: api.github.com\r\nContent-Length: 2\r\n\r\n{}');
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    tls.destroy();
    await vi.waitFor(() => expect(records).toEqual([{ box: 'feat-1', host: 'api.github.com', method: 'POST', path: '/repos/acme-org/acme-app/issues', status: 'aborted' }]));
    answer();
  });

  it('drops a method override header, so the method judged is the one sent', async () => {
    const sock = await start();
    await viaProxy(sock, { token: BOX, method: 'POST', path: '/repos/acme-org/acme-app/issues', headers: { 'x-http-method-override': 'PUT', 'content-length': '2' }, body: '{}' });
    expect(seen[0]!.headers['x-http-method-override']).toBeUndefined();
  });

  it('refuses a merge mutation over GraphQL', async () => {
    const sock = await start();
    const { responses } = await viaProxy(sock, { token: BOX, method: 'POST', path: '/graphql', headers: { 'transfer-encoding': 'chunked' }, body: JSON.stringify({ query: 'mutation { mergePullRequest(input: {}) { clientMutationId } }' }) });
    expect(responses[0]!.status).toBe(403);
    expect(seen).toEqual([]);
  });

  it('answers 413 to a body too large to judge', async () => {
    const sock = await start();
    const big = JSON.stringify({ query: 'query { viewer { login } }', pad: 'x'.repeat(1024 * 1024) });
    const chunked = await viaProxy(sock, { token: BOX, method: 'POST', path: '/graphql', headers: { 'transfer-encoding': 'chunked' }, body: big });
    expect(chunked.responses[0]!.status).toBe(413);
    const declared = await viaProxy(sock, { token: BOX, method: 'POST', path: '/graphql', headers: { 'content-length': String(big.length) }, body: big });
    expect(declared.responses[0]!.status).toBe(413);
    expect(seen).toEqual([]);
  });

  it('answers 502, and sends nothing on, when the upstream certificate does not verify', async () => {
    const sock = await start({
      broker: { authorization: () => 'Bearer role-secret', leaf: (host) => ca.leaf(host) },
    });
    const { responses } = await viaProxy(sock, { token: BOX });
    expect(responses[0]!.status).toBe(502);
    expect(seen).toEqual([]);
  });
});

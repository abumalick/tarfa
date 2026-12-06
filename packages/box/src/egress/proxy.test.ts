import { createServer as createHttpServer, type IncomingHttpHeaders, type Server as HttpServer } from 'node:http';
import { connect, createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startEgressProxy, type EgressEvent, type EgressProxyOptions } from './proxy';

function listen(server: Server | HttpServer): Promise<number> {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));
}

function closeServer(server: Server | HttpServer): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

function openRaw(sock: string, text: string): { socket: Socket; head: Promise<string> } {
  const socket = connect(sock);
  socket.write(text);
  const head = new Promise<string>((resolve, reject) => {
    let buf = '';
    const onData = (chunk: Buffer) => {
      buf += chunk.toString('latin1');
      const end = buf.indexOf('\r\n\r\n');
      if (end !== -1) {
        socket.off('data', onData);
        resolve(buf);
      }
    };
    socket.on('data', onData);
    socket.on('error', reject);
    socket.on('close', () => resolve(buf));
  });
  return { socket, head };
}

function readOnce(socket: Socket): Promise<string> {
  return new Promise((resolve) => socket.once('data', (chunk: Buffer) => resolve(chunk.toString())));
}

const sockDir = mkdtempSync(join(tmpdir(), 'box-egress-'));
afterAll(() => rmSync(sockDir, { recursive: true, force: true }));

describe('egress proxy', () => {
  let echo: Server;
  let echoPort: number;
  let web: HttpServer;
  let webPort: number;
  let seenHeaders: IncomingHttpHeaders[];
  let events: EgressEvent[];
  let list: string[];
  let proxy: { socketPath: string; close(): Promise<void> } | undefined;

  const resolve = vi.fn(async (_host: string) => ['127.0.0.1']);
  const dial = vi.fn((address: string, port: number) => connect(port === 443 ? echoPort : webPort, address));

  async function start(overrides: Partial<EgressProxyOptions> = {}) {
    proxy = await startEgressProxy({
      socketPath: join(sockDir, 'proxy.sock'),
      list: () => list,
      log: (e) => events.push(e),
      resolve,
      isAddressAllowed: () => true,
      dial,
      ...overrides,
    });
    return proxy.socketPath;
  }

  beforeEach(async () => {
    events = [];
    list = ['allowed.test'];
    seenHeaders = [];
    resolve.mockClear();
    dial.mockClear();
    echo = createServer((s) => s.pipe(s));
    echoPort = await listen(echo);
    web = createHttpServer((req, res) => {
      seenHeaders.push(req.headers);
      res.setHeader('x-upstream', 'yes');
      res.end(`hello ${req.method} ${req.url}`);
    });
    webPort = await listen(web);
  });

  afterEach(async () => {
    await proxy?.close();
    proxy = undefined;
    await closeServer(echo);
    web.closeAllConnections();
    await closeServer(web);
  });

  it('tunnels bytes for a CONNECT to an allowed host', async () => {
    const sock = await start();
    const { socket, head } = openRaw(sock, 'CONNECT allowed.test:443 HTTP/1.1\r\nHost: allowed.test:443\r\n\r\n');
    expect(await head).toMatch(/^HTTP\/1\.1 200 /);
    socket.write('ping');
    expect(await readOnce(socket)).toBe('ping');
    socket.destroy();
    expect(resolve).toHaveBeenCalledWith('allowed.test');
    expect(dial).toHaveBeenCalledWith('127.0.0.1', 443);
    expect(events).toEqual([{ host: 'allowed.test', port: 443, allowed: true }]);
  });

  it('refuses a CONNECT to a denied host with 403 before any lookup', async () => {
    const sock = await start();
    const { socket, head } = openRaw(sock, 'CONNECT denied.test:443 HTTP/1.1\r\nHost: denied.test:443\r\n\r\n');
    expect(await head).toMatch(/^HTTP\/1\.1 403 /);
    socket.destroy();
    expect(events).toEqual([{ host: 'denied.test', port: 443, allowed: false }]);
    expect(resolve).not.toHaveBeenCalled();
    expect(dial).not.toHaveBeenCalled();
  });

  it('refuses a CONNECT to an allowed host on a port other than 80/443', async () => {
    const sock = await start();
    const { socket, head } = openRaw(sock, 'CONNECT allowed.test:22 HTTP/1.1\r\nHost: allowed.test:22\r\n\r\n');
    expect(await head).toMatch(/^HTTP\/1\.1 403 /);
    socket.destroy();
    expect(events).toEqual([{ host: 'allowed.test', port: 22, allowed: false }]);
  });

  it.each(['allowed.test', 'allowed.test:443/x', 'user@allowed.test:443', 'allowed.test:abc', '[::1:443'])(
    'answers 400 to the malformed CONNECT target %s',
    async (target) => {
      const sock = await start();
      const { socket, head } = openRaw(sock, `CONNECT ${target} HTTP/1.1\r\nHost: x\r\n\r\n`);
      expect(await head).toMatch(/^HTTP\/1\.1 400 /);
      socket.destroy();
      expect(dial).not.toHaveBeenCalled();
    },
  );

  it('answers 400 to a request with no Host', async () => {
    const sock = await start();
    for (const version of ['1.1', '1.0']) {
      const { socket, head } = openRaw(sock, `GET http://allowed.test/ HTTP/${version}\r\n\r\n`);
      expect(await head, version).toMatch(/^HTTP\/1\.1 400 /);
      socket.destroy();
    }
    expect(dial).not.toHaveBeenCalled();
  });

  it('forwards an absolute-URL GET to an allowed host without proxy headers', async () => {
    const sock = await start();
    const { socket, head } = openRaw(
      sock,
      'GET http://allowed.test/pool/a.deb HTTP/1.1\r\nHost: allowed.test\r\nProxy-Authorization: Basic eDp5\r\nProxy-Connection: keep-alive\r\nConnection: close\r\n\r\n',
    );
    const response = await head;
    socket.destroy();
    expect(response).toMatch(/^HTTP\/1\.1 200 /);
    expect(response.toLowerCase()).toContain('x-upstream: yes');
    expect(dial).toHaveBeenCalledWith('127.0.0.1', 80);
    expect(seenHeaders).toHaveLength(1);
    expect(seenHeaders[0]!.host).toBe('allowed.test');
    expect(seenHeaders[0]!['proxy-authorization']).toBeUndefined();
    expect(seenHeaders[0]!['proxy-connection']).toBeUndefined();
    expect(events).toEqual([{ host: 'allowed.test', port: 80, allowed: true }]);
  });

  it('returns the upstream body for a forwarded GET', async () => {
    const sock = await start();
    const socket = connect(sock);
    socket.write('GET http://allowed.test/x?y=1 HTTP/1.1\r\nHost: allowed.test\r\nConnection: close\r\n\r\n');
    let response = '';
    await new Promise<void>((done) => {
      socket.on('data', (c: Buffer) => (response += c.toString()));
      socket.on('close', () => done());
    });
    expect(response).toContain('hello GET /x?y=1');
  });

  it('refuses a GET whose Host header names another host than its URL', async () => {
    const sock = await start();
    list = ['allowed.test', 'other.test'];
    for (const host of ['other.test', 'allowed.test:8080']) {
      const { socket, head } = openRaw(sock, `GET http://allowed.test/ HTTP/1.1\r\nHost: ${host}\r\n\r\n`);
      expect(await head, host).toMatch(/^HTTP\/1\.1 400 /);
      socket.destroy();
    }
    expect(dial).not.toHaveBeenCalled();
  });

  it('refuses a GET that is not an absolute http URL', async () => {
    const sock = await start();
    for (const target of ['/', 'https://allowed.test/']) {
      const { socket, head } = openRaw(sock, `GET ${target} HTTP/1.1\r\nHost: allowed.test\r\n\r\n`);
      expect(await head, target).toMatch(/^HTTP\/1\.1 400 /);
      socket.destroy();
    }
    expect(dial).not.toHaveBeenCalled();
  });

  it('refuses a GET to a denied host with 403 before any lookup', async () => {
    const sock = await start();
    const { socket, head } = openRaw(sock, 'GET http://denied.test/ HTTP/1.1\r\nHost: denied.test\r\n\r\n');
    expect(await head).toMatch(/^HTTP\/1\.1 403 /);
    socket.destroy();
    expect(resolve).not.toHaveBeenCalled();
    expect(events).toEqual([{ host: 'denied.test', port: 80, allowed: false }]);
  });

  it('refuses an allowed name that resolves to a loopback address', async () => {
    const sock = await start({ isAddressAllowed: undefined });
    const { socket, head } = openRaw(sock, 'CONNECT allowed.test:443 HTTP/1.1\r\nHost: allowed.test:443\r\n\r\n');
    expect(await head).toMatch(/^HTTP\/1\.1 403 /);
    socket.destroy();
    const get = openRaw(sock, 'GET http://allowed.test/ HTTP/1.1\r\nHost: allowed.test\r\n\r\n');
    expect(await get.head).toMatch(/^HTTP\/1\.1 403 /);
    get.socket.destroy();
    expect(dial).not.toHaveBeenCalled();
    expect(events).toEqual([
      { host: 'allowed.test', port: 443, allowed: false },
      { host: 'allowed.test', port: 80, allowed: false },
    ]);
  });

  it('refuses a name with any internal address among its results', async () => {
    const sock = await start({ isAddressAllowed: undefined, resolve: async () => ['1.1.1.1', '10.0.0.1'] });
    const { socket, head } = openRaw(sock, 'CONNECT allowed.test:443 HTTP/1.1\r\nHost: allowed.test:443\r\n\r\n');
    expect(await head).toMatch(/^HTTP\/1\.1 403 /);
    socket.destroy();
    expect(dial).not.toHaveBeenCalled();
  });

  it('answers 502 when the name does not resolve', async () => {
    const sock = await start({
      resolve: async () => {
        throw new Error('ENOTFOUND');
      },
    });
    const { socket, head } = openRaw(sock, 'CONNECT allowed.test:443 HTTP/1.1\r\nHost: allowed.test:443\r\n\r\n');
    expect(await head).toMatch(/^HTTP\/1\.1 502 /);
    socket.destroy();
  });

  it('answers 502 when the upstream refuses, and keeps serving', async () => {
    const closed = createServer();
    const closedPort = await listen(closed);
    await closeServer(closed);
    const sock = await start({ dial: (address, p) => connect(p === 443 ? closedPort : webPort, address) });
    const { socket, head } = openRaw(sock, 'CONNECT allowed.test:443 HTTP/1.1\r\nHost: allowed.test:443\r\n\r\n');
    expect(await head).toMatch(/^HTTP\/1\.1 502 /);
    socket.destroy();
    const get = openRaw(sock, 'GET http://allowed.test/ HTTP/1.1\r\nHost: allowed.test\r\nConnection: close\r\n\r\n');
    expect(await get.head).toMatch(/^HTTP\/1\.1 200 /);
    get.socket.destroy();
  });

  it('answers 502 to a GET whose upstream refuses', async () => {
    const closed = createServer();
    const closedPort = await listen(closed);
    await closeServer(closed);
    const sock = await start({ dial: (address) => connect(closedPort, address) });
    const { socket, head } = openRaw(sock, 'GET http://allowed.test/ HTTP/1.1\r\nHost: allowed.test\r\n\r\n');
    expect(await head).toMatch(/^HTTP\/1\.1 502 /);
    socket.destroy();
  });

  it('answers 500 when the list throws, and keeps serving', async () => {
    let broken = true;
    const sock = await start({
      list: () => {
        if (broken) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
        return list;
      },
    });
    const tunnel = openRaw(sock, 'CONNECT allowed.test:443 HTTP/1.1\r\nHost: allowed.test:443\r\n\r\n');
    expect(await tunnel.head).toMatch(/^HTTP\/1\.1 500 /);
    tunnel.socket.destroy();
    const get = openRaw(sock, 'GET http://allowed.test/ HTTP/1.1\r\nHost: allowed.test\r\n\r\n');
    expect(await get.head).toMatch(/^HTTP\/1\.1 500 /);
    get.socket.destroy();
    broken = false;
    const next = openRaw(sock, 'CONNECT allowed.test:443 HTTP/1.1\r\nHost: allowed.test:443\r\n\r\n');
    expect(await next.head).toMatch(/^HTTP\/1\.1 200 /);
    next.socket.destroy();
  });

  it('answers 500 when the log throws, and keeps serving', async () => {
    let broken = true;
    const sock = await start({
      log: (e) => {
        if (broken) throw new Error('log failed');
        events.push(e);
      },
    });
    const get = openRaw(sock, 'GET http://denied.test/ HTTP/1.1\r\nHost: denied.test\r\n\r\n');
    expect(await get.head).toMatch(/^HTTP\/1\.1 500 /);
    get.socket.destroy();
    broken = false;
    const next = openRaw(sock, 'GET http://allowed.test/ HTTP/1.1\r\nHost: allowed.test\r\nConnection: close\r\n\r\n');
    expect(await next.head).toMatch(/^HTTP\/1\.1 200 /);
    next.socket.destroy();
  });

  it.each([
    ['GET', 'Transfer-Encoding: chunked\r\n\r\n4\r\nbody\r\n0\r\n\r\n'],
    ['HEAD', 'Transfer-Encoding: chunked\r\n\r\n0\r\n\r\n'],
    ['GET', 'Content-Length: 4\r\n\r\nbody'],
  ])('answers 400 to a %s that carries a body', async (method, rest) => {
    const sock = await start();
    const { socket, head } = openRaw(sock, `${method} http://allowed.test/ HTTP/1.1\r\nHost: allowed.test\r\n${rest}`);
    expect(await head).toMatch(/^HTTP\/1\.1 400 /);
    socket.destroy();
    expect(dial).not.toHaveBeenCalled();
  });

  it('forwards a GET with an empty Content-Length', async () => {
    const sock = await start();
    const { socket, head } = openRaw(
      sock,
      'GET http://allowed.test/ HTTP/1.1\r\nHost: allowed.test\r\nContent-Length: 0\r\nConnection: close\r\n\r\n',
    );
    expect(await head).toMatch(/^HTTP\/1\.1 200 /);
    socket.destroy();
  });

  it('reads the list on each request', async () => {
    const sock = await start();
    list = [];
    const first = openRaw(sock, 'CONNECT allowed.test:443 HTTP/1.1\r\nHost: allowed.test:443\r\n\r\n');
    expect(await first.head).toMatch(/^HTTP\/1\.1 403 /);
    first.socket.destroy();
    list = ['allowed.test'];
    const second = openRaw(sock, 'CONNECT allowed.test:443 HTTP/1.1\r\nHost: allowed.test:443\r\n\r\n');
    expect(await second.head).toMatch(/^HTTP\/1\.1 200 /);
    second.socket.destroy();
  });

  it('closes while a tunnel is still open', async () => {
    const sock = await start();
    const { socket, head } = openRaw(sock, 'CONNECT allowed.test:443 HTTP/1.1\r\nHost: allowed.test:443\r\n\r\n');
    await head;
    const closedClient = new Promise<void>((done) => socket.on('close', () => done()));
    await proxy!.close();
    proxy = undefined;
    await closedClient;
  });
});

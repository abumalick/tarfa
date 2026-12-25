import {
  createServer,
  request,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loggableBetas, startModelProxy, type ModelProxyOptions } from './proxy';
import type { TrafficLog, TrafficRecord } from './traffic';
import type { UsageStore } from './usage';

const KEY = 'test-key';
const TOKEN = 'test-subscription-token';
// What a box presents; `start` takes it as box feat-1.
const BOX = `feat-1.${'ab'.repeat(32)}`;
const CONCURRENCY_BODY =
  '{"type":"error","error":{"type":"rate_limit_error","message":"tarfa-box concurrent request limit reached"}}';
const CAP_BODY = '{"type":"error","error":{"type":"rate_limit_error","message":"tarfa-box daily token cap reached"}}';

class MemoryTraffic implements TrafficLog {
  records: TrafficRecord[] = [];
  full = new Set<string | undefined>();
  async admits(box: string | undefined) {
    return !this.full.has(box);
  }
  async append(record: TrafficRecord) {
    this.records.push(record);
  }
}

class MemoryUsage implements UsageStore {
  days = new Map<string, number>();
  async add(day: string, tokens: number) {
    this.days.set(day, (this.days.get(day) ?? 0) + tokens);
  }
  async total(day: string) {
    return this.days.get(day) ?? 0;
  }
}

interface Seen {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: string;
}

interface Reply {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

function listen(server: Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));
}

/** A box's request: its token as the x-api-key unless it says how it authenticates. */
function asBox(headers: Record<string, string> = {}): Record<string, string> {
  const says = Object.keys(headers).some((h) => h.toLowerCase() === 'x-api-key') || /^bearer\s/i.test(headers.authorization ?? '');
  return says ? headers : { ...headers, 'x-api-key': BOX };
}

function send(
  sock: string,
  opts: { method?: string; path: string; headers?: Record<string, string>; body?: string },
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request(
      { socketPath: sock, method: opts.method ?? 'GET', path: opts.path, headers: asBox(opts.headers), agent: false },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c: string) => (body += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    req.end(opts.body);
  });
}

function rawRequest(sock: string, text: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(sock);
    let buf = '';
    socket.on('data', (c: Buffer) => (buf += c.toString()));
    socket.on('close', () => resolve(buf));
    socket.on('error', reject);
    socket.write(text);
  });
}

const sseEvent = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
const STREAM = [
  sseEvent('message_start', { type: 'message_start', message: { usage: { input_tokens: 10, output_tokens: 1 } } }),
  sseEvent('content_block_delta', { type: 'content_block_delta', delta: { type: 'text_delta', text: 'hi' } }),
  sseEvent('message_delta', { type: 'message_delta', usage: { output_tokens: 7 } }),
  sseEvent('message_stop', { type: 'message_stop' }),
];

const sockDir = mkdtempSync(join(tmpdir(), 'box-model-'));
afterAll(() => rmSync(sockDir, { recursive: true, force: true }));

describe('model proxy', () => {
  let upstream: Server;
  let upstreamUrl: URL;
  let seen: Seen[];
  let arrived: number;
  let handle: (req: IncomingMessage, res: ServerResponse) => void;
  let usage: MemoryUsage;
  let traffic: MemoryTraffic;
  let proxy: { socketPath: string; close(): Promise<void> } | undefined;
  const now = () => new Date('2026-12-06T23:59:00Z');

  async function start(overrides: Partial<ModelProxyOptions> = {}): Promise<string> {
    proxy = await startModelProxy({
      socketPath: join(sockDir, 'proxy.sock'),
      upstream: upstreamUrl,
      readKey: async () => KEY,
      readSubscriptionToken: async () => TOKEN,
      dailyTokenCap: 1000,
      usage,
      now,
      identify: async (token) => (token === BOX ? 'feat-1' : undefined),
      traffic,
      ...overrides,
    });
    return proxy.socketPath;
  }

  beforeEach(async () => {
    seen = [];
    arrived = 0;
    usage = new MemoryUsage();
    traffic = new MemoryTraffic();
    handle = (_req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end('{"ok":true}');
    };
    upstream = createServer((req, res) => {
      arrived++;
      let body = '';
      req.on('data', (c: Buffer) => (body += c.toString()));
      req.on('end', () => {
        seen.push({ method: req.method!, url: req.url!, headers: req.headers, body });
        handle(req, res);
      });
    });
    upstreamUrl = new URL(`http://127.0.0.1:${await listen(upstream)}`);
  });

  afterEach(async () => {
    await proxy?.close();
    proxy = undefined;
    upstream.closeAllConnections();
    await new Promise<void>((done) => upstream.close(() => done()));
  });

  it('replaces every incoming credential of an api-key client with the key from readKey', async () => {
    const sock = await start();
    const reply = await send(sock, {
      method: 'POST',
      path: '/v1/messages',
      headers: {
        'x-api-key': BOX,
        authorization: 'Basic eDp5',
        'proxy-authorization': 'Basic eDp5',
        cookie: 'a=b',
        'anthropic-version': '2023-06-01',
        'anthropic-beta': 'some-beta',
        'content-type': 'application/json',
        accept: 'application/json',
        'x-other': 'dropped',
      },
      body: '{"model":"m"}',
    });
    expect(reply.status).toBe(200);
    expect(seen).toHaveLength(1);
    const h = seen[0]!.headers;
    expect(h['x-api-key']).toBe(KEY);
    expect(h.authorization).toBeUndefined();
    expect(h['proxy-authorization']).toBeUndefined();
    expect(h.cookie).toBeUndefined();
    expect(h['x-other']).toBeUndefined();
    expect(h['anthropic-version']).toBe('2023-06-01');
    expect(h['anthropic-beta']).toBe('some-beta');
    expect(h['content-type']).toBe('application/json');
    expect(h.accept).toBe('application/json');
    expect(h.host).toBe(upstreamUrl.host);
    expect(seen[0]!.body).toBe('{"model":"m"}');
  });

  it('logs each request\'s betas and client headers, never the key or the body', async () => {
    const events: unknown[] = [];
    const sock = await start({ dailyTokenCap: 1_000_000, log: (e) => events.push(e) });
    await send(sock, {
      method: 'POST',
      path: '/v1/messages?beta=true',
      headers: { 'x-api-key': BOX, 'anthropic-beta': 'a-1, b-2', 'user-agent': 'ua/1', 'content-type': 'application/json' },
      body: '{"model":"secret-body"}',
    });
    await send(sock, { method: 'GET', path: '/v1/models' });
    expect(events).toEqual([
      { method: 'POST', path: '/v1/messages', status: 200, auth: 'api-key', box: 'feat-1', beta: ['a-1', 'b-2'], betaDropped: 0, userAgent: true, xApp: false },
      { method: 'GET', path: '/v1/models', status: 200, auth: 'api-key', box: 'feat-1', beta: [], betaDropped: 0, userAgent: false, xApp: false },
    ]);
    expect(JSON.stringify(events)).not.toMatch(/abab|test-key|secret-body/);
  });

  describe('traffic log', () => {
    it('keeps what was sent upstream and what came back, under the box that sent it', async () => {
      handle = (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        for (const event of STREAM) res.write(event);
        res.end();
      };
      const sock = await start({ dailyTokenCap: 1_000_000 });
      const body = '{"model":"m","max_tokens":5,"stream":true,"messages":[{"role":"user","content":"secret plan"}]}';
      const reply = await send(sock, { method: 'POST', path: '/v1/messages?beta=true', body });
      await vi.waitFor(() => expect(traffic.records).toHaveLength(1));
      expect(traffic.records[0]).toEqual({
        time: '2026-12-06T23:59:00.000Z',
        box: 'feat-1',
        method: 'POST',
        path: '/v1/messages?beta=true',
        status: 200,
        request: seen[0]!.body,
        response: reply.body,
        responseTruncated: false,
        complete: true,
      });
      expect(traffic.records[0]!.request).toContain('secret plan');
      expect(JSON.stringify(traffic.records)).not.toMatch(/test-key|test-subscription-token|abab/);
    });

    it('keeps a request with no body without one, and an anonymous box without a name', async () => {
      const sock = await start();
      await send(sock, { path: '/v1/models', headers: { 'x-api-key': 'box-proxy' } });
      await vi.waitFor(() => expect(traffic.records).toHaveLength(1));
      expect(traffic.records[0]).not.toHaveProperty('request');
      expect(traffic.records[0]).not.toHaveProperty('box');
      expect(traffic.records[0]!.response).toBe('{"ok":true}');
    });

    it('keeps a stream the box walked away from, marked incomplete', async () => {
      handle = (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(STREAM[0]);
      };
      const sock = await start();
      await new Promise<void>((resolve) => {
        const req = request({ socketPath: sock, method: 'POST', path: '/v1/messages', headers: asBox(), agent: false }, (res) => {
          res.on('data', () => {
            req.destroy();
            resolve();
          });
        });
        req.on('error', () => undefined);
        req.end('{"model":"m","max_tokens":5,"stream":true}');
      });
      await vi.waitFor(() => expect(traffic.records).toHaveLength(1));
      expect(traffic.records[0]).toMatchObject({ status: 200, complete: false, response: STREAM[0], responseTruncated: false });
    });

    it('keeps at most its cap of a response, marked truncated, while the box still gets all of it', async () => {
      const big = 'y'.repeat(5000);
      handle = (_req, res) => res.end(big);
      const sock = await start({ maxLoggedResponseBytes: 1024 });
      expect((await send(sock, { path: '/v1/models' })).body).toBe(big);
      await vi.waitFor(() => expect(traffic.records).toHaveLength(1));
      expect(traffic.records[0]).toMatchObject({ response: 'y'.repeat(1024), responseTruncated: true, complete: true });
    });

    it('stops keeping at the cap across chunks, and calls a response of exactly the cap whole', async () => {
      handle = (req, res) => {
        res.write('a'.repeat(600));
        setTimeout(() => res.end(req.url === '/v1/models' ? 'b'.repeat(600) : 'b'.repeat(424)), 20);
      };
      const sock = await start({ maxLoggedResponseBytes: 1024 });
      await send(sock, { path: '/v1/models' });
      await send(sock, { path: '/v1/models/m' });
      await vi.waitFor(() => expect(traffic.records).toHaveLength(2));
      expect(traffic.records[0]).toMatchObject({ response: 'a'.repeat(600) + 'b'.repeat(424), responseTruncated: true });
      expect(traffic.records[1]).toMatchObject({ response: 'a'.repeat(600) + 'b'.repeat(424), responseTruncated: false });
    });

    it('keeps the body as the policy rewrote it, not as the box sent it', async () => {
      const sock = await start();
      const sent = '{"model":"m",   "max_tokens":5,\n "messages":[]}';
      await send(sock, { method: 'POST', path: '/v1/messages', body: sent });
      await vi.waitFor(() => expect(traffic.records).toHaveLength(1));
      expect(traffic.records[0]!.request).toBe(seen[0]!.body);
      expect(traffic.records[0]!.request).not.toBe(sent);
    });

    it('keeps a request upstream dropped after receiving it, with status 0, while the box gets 502', async () => {
      handle = (req) => req.socket.destroy();
      const sock = await start();
      expect((await send(sock, { method: 'POST', path: '/v1/messages', body: '{"model":"m","max_tokens":5}' })).status).toBe(502);
      await vi.waitFor(() => expect(traffic.records).toHaveLength(1));
      expect(traffic.records[0]).toMatchObject({ status: 0, response: '', complete: false });
    });

    it("refuses a box whose log is full for the day, before anything reaches upstream, and only that box", async () => {
      traffic.full.add('feat-1');
      const sock = await start();
      const refused = await send(sock, { method: 'POST', path: '/v1/messages', body: '{"model":"m","max_tokens":5}' });
      expect(refused.status).toBe(429);
      expect(refused.body).toContain('traffic log is full');
      expect(arrived).toBe(0);
      expect((await send(sock, { path: '/v1/models', headers: { 'x-api-key': 'box-proxy' } })).status).toBe(200);
    });

    it('holds new requests while as many records as requests in flight wait to be written', async () => {
      let written!: () => void;
      const slow: TrafficLog = { admits: async () => true, append: () => new Promise<void>((done) => (written = done)) };
      const sock = await start({ traffic: slow, maxConcurrent: 1 });
      expect((await send(sock, { path: '/v1/models' })).status).toBe(200);
      expect((await send(sock, { path: '/v1/models' })).status).toBe(503);
      written();
      await vi.waitFor(async () => expect((await send(sock, { path: '/v1/models' })).status).toBe(200));
    });

    it('keeps nothing for a request it refused', async () => {
      const sock = await start();
      await send(sock, { path: '/v1/models', headers: { 'x-api-key': 'wrong' } });
      await send(sock, { path: '/v1/files' });
      await send(sock, { method: 'POST', path: '/v1/messages', body: '{"mcp_servers":[{"url":"https://x"}]}' });
      await new Promise((r) => setTimeout(r, 50));
      expect(traffic.records).toEqual([]);
    });

    it('refuses every later request once keeping one has failed', async () => {
      const sock = await start({ traffic: { admits: async () => true, append: async () => Promise.reject(new Error('disk full')) } });
      expect((await send(sock, { path: '/v1/models' })).status).toBe(200);
      await vi.waitFor(async () => expect((await send(sock, { path: '/v1/models' })).status).toBe(500));
      expect(arrived).toBe(1);
    });
  });

  describe('box identity', () => {
    it('refuses a request with no box token, a wrong one, or one of a removed box, before anything reaches upstream', async () => {
      const sock = await start();
      for (const headers of <Record<string, string>[]>[{ 'x-api-key': '' }, { authorization: 'Bearer ' }, { 'x-api-key': `feat-1.${'cd'.repeat(32)}` }, { authorization: 'Bearer guess' }]) {
        expect((await send(sock, { path: '/v1/models', headers })).status, JSON.stringify(headers)).toBe(401);
      }
      expect(arrived).toBe(0);
    });

    it('refuses when the token cannot be checked', async () => {
      const sock = await start({ identify: async () => Promise.reject(new Error('EACCES')) });
      expect((await send(sock, { path: '/v1/models' })).status).toBe(401);
      expect(arrived).toBe(0);
    });

    it('refuses before the cap, a slot or any credential is looked at', async () => {
      let touched = 0;
      const count = <T>(value: T) => async () => (touched++, value);
      const sock = await start({ dailyTokenCap: 0, maxConcurrent: 0, readKey: count(KEY), readSubscriptionToken: count(TOKEN) });
      const total = usage.total.bind(usage);
      usage.total = async (day) => (touched++, total(day));
      expect((await send(sock, { method: 'POST', path: '/v1/messages', headers: { 'x-api-key': 'wrong' }, body: '{}' })).status).toBe(401);
      expect(touched).toBe(0);
    });

    it('takes the legacy placeholder as an anonymous box, as either credential', async () => {
      const events: Array<{ box?: string }> = [];
      const sock = await start({ log: (e) => events.push(e) });
      expect((await send(sock, { path: '/v1/models', headers: { authorization: 'Bearer box-proxy' } })).status).toBe(200);
      expect((await send(sock, { path: '/v1/models', headers: { 'x-api-key': 'box-proxy' } })).status).toBe(200);
      expect(events.map((e) => 'box' in e)).toEqual([false, false]);
    });

    it('names the box of a bearer token', async () => {
      const events: Array<{ box?: string }> = [];
      const sock = await start({ log: (e) => events.push(e) });
      await send(sock, { path: '/v1/models', headers: { authorization: `Bearer ${BOX}` } });
      expect(events[0]!.box).toBe('feat-1');
      expect(seen[0]!.headers.authorization).toBe(`Bearer ${TOKEN}`);
    });
  });

  it('logs a bearer request as subscription, never the token', async () => {
    const events: unknown[] = [];
    const sock = await start({ log: (e) => events.push(e) });
    await send(sock, { path: '/v1/models', headers: { authorization: 'Bearer box-proxy' } });
    expect(events).toEqual([
      { method: 'GET', path: '/v1/models', status: 200, auth: 'subscription', beta: [], betaDropped: 0, userAgent: false, xApp: false },
    ]);
    expect(JSON.stringify(events)).not.toMatch(/box-proxy|test-subscription-token/);
  });

  it.each([
    ['POST', '/v1/messages'],
    ['POST', '/v1/messages/count_tokens'],
    ['POST', '/v1/messages?beta=true'],
    ['GET', '/v1/models'],
    ['GET', '/v1/models?limit=5'],
    ['GET', '/v1/models/claude-test-1-0'],
  ])('passes %s %s', async (method, path) => {
    const sock = await start();
    const reply = await send(sock, { method, path, body: method === 'POST' ? '{}' : undefined });
    expect(reply.status).toBe(200);
    expect(reply.body).toBe('{"ok":true}');
    expect(seen.map((s) => `${s.method} ${s.url}`)).toEqual([`${method} ${path}`]);
  });

  it.each([
    '/v1/organizations',
    '/admin',
    '/',
    '/v1/messagesx',
    '/v1/models/../organizations',
    '/v1/messages/../../admin',
    '/v1/messages/%2e%2e/organizations',
    '/v1/messages/%2E%2E/organizations',
    '/v1/messages/./x',
    '//v1/messages',
    '/v1//messages',
    '/v1/messages/',
    '/v1/messages\\..\\x',
    '/V1/messages',
    '/v1/messages/batches',
    '/v1/messages/batches/msgbatch_1/results',
  ])('refuses %s with 403 and never calls upstream', async (path) => {
    const sock = await start();
    const reply = await send(sock, { path });
    expect(reply.status).toBe(403);
    expect(reply.body).not.toContain(KEY);
    expect(seen).toEqual([]);
  });

  it('refuses an absolute-form request target so it is not an open proxy', async () => {
    const sock = await start();
    const response = await rawRequest(
      sock,
      'GET http://other.test/v1/models HTTP/1.1\r\nHost: other.test\r\nConnection: close\r\n\r\n',
    );
    expect(response).toMatch(/^HTTP\/1\.1 403 /);
    expect(seen).toEqual([]);
  });

  it('refuses methods other than GET and POST', async () => {
    const sock = await start();
    for (const method of ['DELETE', 'PUT', 'PATCH']) {
      const reply = await send(sock, { method, path: '/v1/models/x' });
      expect(reply.status, method).toBe(403);
    }
    expect(seen).toEqual([]);
  });

  it('answers 429 with the cap error once the day total reaches the cap, without calling upstream', async () => {
    const readKey = vi.fn(async () => KEY);
    await usage.add('2026-12-06', 1000);
    const sock = await start({ readKey });
    const reply = await send(sock, { method: 'POST', path: '/v1/messages', body: '{}' });
    expect(reply.status).toBe(429);
    expect(reply.headers['content-type']).toBe('application/json');
    expect(reply.body).toBe(CAP_BODY);
    expect(seen).toEqual([]);
    expect(readKey).not.toHaveBeenCalled();
  });

  it('counts the day by UTC date and lets requests through under the cap', async () => {
    await usage.add('2026-12-05', 5000);
    await usage.add('2026-12-06', 999);
    const sock = await start();
    expect((await send(sock, { path: '/v1/models' })).status).toBe(200);
  });

  it('records usage of a JSON response under the UTC day', async () => {
    handle = (_req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 3 } }));
    };
    const sock = await start({ now: () => new Date('2026-12-06T23:30:00-05:00') });
    await send(sock, { method: 'POST', path: '/v1/messages', body: '{}' });
    await vi.waitFor(() => expect(usage.days.get('2026-12-07')).toBe(18));
  });

  it('pipes a streaming response through unchanged, before upstream finishes, and records its usage', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    handle = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(STREAM[0]);
      res.write(STREAM[1]);
      void held.then(() => {
        res.write(STREAM[2]);
        res.end(STREAM[3]);
      });
    };
    const sock = await start();
    let finish!: (body: string) => void;
    const finished = new Promise<string>((resolve) => (finish = resolve));
    const firstChunk = new Promise<string>((resolve, reject) => {
      let all = '';
      const req = request(
        { socketPath: sock, method: 'POST', path: '/v1/messages', headers: asBox(), agent: false },
        (res) => {
          expect(res.headers['content-type']).toBe('text/event-stream');
          res.setEncoding('utf8');
          let sawFirst = false;
          res.on('data', (c: string) => {
            all += c;
            if (!sawFirst && all.includes('message_start')) {
              sawFirst = true;
              resolve(all);
            }
          });
          res.on('end', () => finish(all));
        },
      );
      req.on('error', reject);
      req.end('{"stream":true}');
    });
    expect(await firstChunk).toContain('message_start');
    expect(usage.days.size).toBe(0);
    release();
    expect(await finished).toBe(STREAM.join(''));
    await vi.waitFor(() => expect(usage.days.get('2026-12-06')).toBe(17));
  });

  it('answers 503 without detail when the key cannot be read', async () => {
    const sock = await start({
      readKey: async () => {
        throw new Error(`cannot read ${KEY}`);
      },
    });
    const reply = await send(sock, { path: '/v1/models' });
    expect(reply.status).toBe(503);
    expect(reply.body).not.toContain(KEY);
    expect(reply.body).not.toContain('cannot read');
    expect(seen).toEqual([]);
  });

  it('answers a client in subscription mode with the subscription token, never the key', async () => {
    const readKey = vi.fn(async () => KEY);
    const sock = await start({ readKey });
    const reply = await send(sock, {
      method: 'POST',
      path: '/v1/messages?beta=true',
      headers: {
        authorization: 'Bearer box-proxy',
        'x-api-key': BOX,
        'proxy-authorization': 'Basic eDp5',
        cookie: 'a=b',
        'anthropic-beta': 'claude-code-20250219,oauth-2025-04-20',
        'content-type': 'application/json',
      },
      body: '{"model":"m"}',
    });
    expect(reply.status).toBe(200);
    const h = seen[0]!.headers;
    expect(h.authorization).toBe(`Bearer ${TOKEN}`);
    expect(h['x-api-key']).toBeUndefined();
    expect(h['proxy-authorization']).toBeUndefined();
    expect(h.cookie).toBeUndefined();
    expect(h['anthropic-beta']).toBe('claude-code-20250219,oauth-2025-04-20');
    expect(seen[0]!.body).toBe('{"model":"m"}');
    expect(readKey).not.toHaveBeenCalled();
  });

  it('recognises the bearer scheme in any case', async () => {
    const sock = await start();
    await send(sock, { path: '/v1/models', headers: { authorization: 'bearer box-proxy' } });
    expect(seen[0]!.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(seen[0]!.headers['x-api-key']).toBeUndefined();
  });

  it('treats a non-bearer authorization as api-key mode', async () => {
    const sock = await start();
    await send(sock, { path: '/v1/models', headers: { authorization: 'Basic eDp5' } });
    expect(seen[0]!.headers['x-api-key']).toBe(KEY);
    expect(seen[0]!.headers.authorization).toBeUndefined();
  });

  it('answers 503 in subscription mode when the token cannot be read, without falling back to the key', async () => {
    const readKey = vi.fn(async () => KEY);
    const sock = await start({
      readKey,
      readSubscriptionToken: async () => {
        throw new Error(`cannot read ${TOKEN}`);
      },
    });
    const reply = await send(sock, { path: '/v1/models', headers: { authorization: 'Bearer box-proxy' } });
    expect(reply.status).toBe(503);
    expect(reply.body).not.toContain(TOKEN);
    expect(readKey).not.toHaveBeenCalled();
    expect(seen).toEqual([]);
  });

  it('answers 503 in api-key mode when the key cannot be read, without falling back to the token', async () => {
    const readSubscriptionToken = vi.fn(async () => TOKEN);
    const sock = await start({
      readKey: async () => {
        throw new Error('missing');
      },
      readSubscriptionToken,
    });
    expect((await send(sock, { path: '/v1/models' })).status).toBe(503);
    expect(readSubscriptionToken).not.toHaveBeenCalled();
    expect(seen).toEqual([]);
  });

  it('trims the subscription token and answers 503 when it is empty', async () => {
    const sock = await start({ readSubscriptionToken: async () => `${TOKEN}\n` });
    await send(sock, { path: '/v1/models', headers: { authorization: `Bearer ${BOX}` } });
    expect(seen[0]!.headers.authorization).toBe(`Bearer ${TOKEN}`);
    await proxy!.close();
    const empty = await start({ readSubscriptionToken: async () => ' \n' });
    expect((await send(empty, { path: '/v1/models', headers: { authorization: `Bearer ${BOX}` } })).status).toBe(503);
    expect(seen).toHaveLength(1);
  });

  it('answers 502 when upstream is unreachable and keeps serving', async () => {
    const dead = createServer();
    const deadPort = await listen(dead);
    await new Promise<void>((done) => dead.close(() => done()));
    const sock = await start({ upstream: new URL(`http://127.0.0.1:${deadPort}`) });
    const reply = await send(sock, { path: '/v1/models' });
    expect(reply.status).toBe(502);
    expect(reply.body).not.toContain(KEY);
    expect((await send(sock, { path: '/v1/models' })).status).toBe(502);
  });

  it('bills the input seen plus max_tokens when upstream drops a stream before message_delta', async () => {
    let first = true;
    handle = (_req, res) => {
      if (first) {
        first = false;
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(STREAM[0]);
        setTimeout(() => res.destroy(), 20);
        return;
      }
      res.end('{"ok":true}');
    };
    const sock = await start();
    await send(sock, { method: 'POST', path: '/v1/messages', body: '{"max_tokens":300}' }).catch(() => undefined);
    await vi.waitFor(() => expect(usage.days.get('2026-12-06')).toBe(310));
    expect((await send(sock, { path: '/v1/models' })).status).toBe(200);
  });

  it('trims the key and answers 503 when it is empty', async () => {
    const sock = await start({ readKey: async () => `${KEY}\n` });
    expect((await send(sock, { path: '/v1/models' })).status).toBe(200);
    expect(seen[0]!.headers['x-api-key']).toBe(KEY);
    await proxy!.close();
    const empty = await start({ readKey: async () => ' \n' });
    expect((await send(empty, { path: '/v1/models' })).status).toBe(503);
    expect(seen).toHaveLength(1);
  });

  it('stops upstream and bills the input seen plus max_tokens when the client disconnects mid-stream', async () => {
    const upstreamClosed = new Promise<void>((resolve) => {
      handle = (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(STREAM[0]);
        res.on('close', () => resolve());
      };
    });
    const sock = await start();
    await new Promise<void>((resolve, reject) => {
      const req = request({ socketPath: sock, method: 'POST', path: '/v1/messages', headers: asBox(), agent: false }, (res) => {
        res.on('data', (c: Buffer) => {
          if (c.toString().includes('message_start')) {
            req.destroy();
            resolve();
          }
        });
      });
      req.on('error', () => undefined);
      req.on('timeout', reject);
      req.end('{"model":"m","max_tokens":250,"stream":true}');
    });
    await upstreamClosed;
    await vi.waitFor(() => expect(usage.days.get('2026-12-06')).toBe(260));
    handle = (_req, res) => res.end('{"ok":true}');
    expect((await send(sock, { path: '/v1/models' })).status).toBe(200);
  });

  it('refuses every later request once recording usage has failed', async () => {
    handle = (_req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end('{"usage":{"input_tokens":1,"output_tokens":1}}');
    };
    const sock = await start({
      usage: {
        add: async () => {
          throw new Error('disk full');
        },
        total: async () => 0,
      },
    });
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      expect((await send(sock, { method: 'POST', path: '/v1/messages', body: '{}' })).status).toBe(200);
      await vi.waitFor(async () => expect((await send(sock, { path: '/v1/models' })).status).toBe(500));
      await send(sock, { path: '/v1/models' });
      expect(stderr.mock.calls).toEqual([['tarfa-box model proxy: usage write failed; refusing requests until restart\n']]);
    } finally {
      stderr.mockRestore();
    }
    expect(seen).toHaveLength(1);
  });

  it('bills the input estimate plus max_tokens when the client of a non-streaming request disconnects before the response', async () => {
    const upstreamClosed = new Promise<void>((resolve) => {
      handle = (_req, res) => res.on('close', () => resolve());
    });
    const sock = await start();
    const req = request({ socketPath: sock, method: 'POST', path: '/v1/messages', headers: asBox(), agent: false });
    req.on('error', () => undefined);
    req.end('{"model":"m","max_tokens":300}');
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    req.destroy();
    await upstreamClosed;
    await vi.waitFor(() => expect(usage.days.get('2026-12-06')).toBe(300 + 30));
  });

  it('bills a pessimistic max_tokens when the request body names none', async () => {
    const upstreamClosed = new Promise<void>((resolve) => {
      handle = (_req, res) => res.on('close', () => resolve());
    });
    const sock = await start({ dailyTokenCap: 1_000_000 });
    const req = request({ socketPath: sock, method: 'POST', path: '/v1/messages', headers: asBox(), agent: false });
    req.on('error', () => undefined);
    req.end('{"model":"m"}');
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    req.destroy();
    await upstreamClosed;
    await vi.waitFor(() => expect(usage.days.get('2026-12-06')).toBe(64000 + 13));
  });

  it('bills the real usage, not max_tokens, of a complete stream', async () => {
    handle = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(STREAM.join(''));
    };
    const sock = await start();
    const reply = await send(sock, { method: 'POST', path: '/v1/messages', body: '{"max_tokens":900}' });
    expect(reply.body).toBe(STREAM.join(''));
    await vi.waitFor(() => expect(usage.days.get('2026-12-06')).toBe(17));
  });

  it('does not bill max_tokens for a complete upstream error or for count_tokens', async () => {
    handle = (req, res) => {
      res.writeHead(req.url === '/v1/messages' ? 400 : 200, { 'content-type': 'application/json' });
      res.end(req.url === '/v1/messages' ? '{"type":"error"}' : '{"input_tokens":12}');
    };
    const sock = await start();
    expect((await send(sock, { method: 'POST', path: '/v1/messages', body: '{"max_tokens":900}' })).status).toBe(400);
    const count = await send(sock, { method: 'POST', path: '/v1/messages/count_tokens', body: '{"max_tokens":900}' });
    expect(count.status).toBe(200);
    await new Promise((r) => setTimeout(r, 50));
    expect(usage.days.size).toBe(0);
  });

  it('answers 429 to a billable request beyond the concurrency limit, and frees the slot at close', async () => {
    const held: ServerResponse[] = [];
    handle = (req, res) => (req.url === '/v1/models' ? res.end('{"data":[]}') : held.push(res));
    const sock = await start({ dailyTokenCap: 1_000_000 });
    const first = Array.from({ length: 4 }, () =>
      send(sock, { method: 'POST', path: '/v1/messages', body: '{"max_tokens":10}' }),
    );
    await vi.waitFor(() => expect(held).toHaveLength(4));
    const fifth = await send(sock, { method: 'POST', path: '/v1/messages', body: '{"max_tokens":10}' });
    expect(fifth.status).toBe(429);
    expect(fifth.body).toBe(CONCURRENCY_BODY);
    expect((await send(sock, { path: '/v1/models' })).status).toBe(200);
    for (const res of held.splice(0)) res.end('{"usage":{"input_tokens":1,"output_tokens":1}}');
    await Promise.all(first);
    handle = (_req, res) => res.end('{"ok":true}');
    await vi.waitFor(async () =>
      expect((await send(sock, { method: 'POST', path: '/v1/messages', body: '{"max_tokens":10}' })).status).toBe(200),
    );
  });

  it('holds a slot for a count_tokens request, and frees it when it completes', async () => {
    const held: ServerResponse[] = [];
    handle = (_req, res) => held.push(res);
    const sock = await start({ maxConcurrent: 1 });
    const first = send(sock, { method: 'POST', path: '/v1/messages/count_tokens', body: '{"max_tokens":10}' });
    await vi.waitFor(() => expect(held).toHaveLength(1));
    const second = await send(sock, { method: 'POST', path: '/v1/messages/count_tokens', body: '{}' });
    expect(second.status).toBe(429);
    expect(second.body).toBe(CONCURRENCY_BODY);
    expect((await send(sock, { method: 'POST', path: '/v1/messages', body: '{"max_tokens":1}' })).status).toBe(429);
    held[0]!.end('{"input_tokens":3}');
    expect((await first).status).toBe(200);
    await new Promise((r) => setTimeout(r, 50));
    expect(usage.days.size).toBe(0);
    handle = (_req, res) => res.end('{}');
    await vi.waitFor(async () =>
      expect((await send(sock, { method: 'POST', path: '/v1/messages', body: '{"max_tokens":1}' })).status).toBe(200),
    );
  });

  it('frees the slot of a count_tokens request whose client aborts', async () => {
    const upstreamClosed = new Promise<void>((resolve) => {
      handle = (_req, res) => res.on('close', () => resolve());
    });
    const sock = await start({ maxConcurrent: 1 });
    const req = request({ socketPath: sock, method: 'POST', path: '/v1/messages/count_tokens', headers: asBox(), agent: false });
    req.on('error', () => undefined);
    req.end('{"max_tokens":1}');
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    req.destroy();
    await upstreamClosed;
    handle = (_req, res) => res.end('{}');
    await vi.waitFor(async () =>
      expect((await send(sock, { method: 'POST', path: '/v1/messages/count_tokens', body: '{}' })).status).toBe(200),
    );
  });

  it('honours a concurrency limit given in the options', async () => {
    const held: ServerResponse[] = [];
    handle = (_req, res) => held.push(res);
    const sock = await start({ maxConcurrent: 1 });
    const first = send(sock, { method: 'POST', path: '/v1/messages', body: '{"max_tokens":10}' });
    await vi.waitFor(() => expect(held).toHaveLength(1));
    expect((await send(sock, { method: 'POST', path: '/v1/messages', body: '{}' })).status).toBe(429);
    held[0]!.end('{}');
    await first;
  });

  it('refuses a request once the day total plus in-flight reservations reaches the cap', async () => {
    const held: ServerResponse[] = [];
    handle = (_req, res) => held.push(res);
    await usage.add('2026-12-06', 400);
    const sock = await start({ dailyTokenCap: 1000 });
    const first = send(sock, { method: 'POST', path: '/v1/messages', body: '{"max_tokens":600}' });
    await vi.waitFor(() => expect(held).toHaveLength(1));
    const second = await send(sock, { method: 'POST', path: '/v1/messages', body: '{"max_tokens":1}' });
    expect(second.status).toBe(429);
    expect(second.body).toBe(CAP_BODY);
    held[0]!.writeHead(200, { 'content-type': 'application/json' });
    held[0]!.end('{"usage":{"input_tokens":5,"output_tokens":5}}');
    await first;
    await vi.waitFor(() => expect(usage.days.get('2026-12-06')).toBe(410));
    handle = (_req, res) => res.end('{}');
    expect((await send(sock, { method: 'POST', path: '/v1/messages', body: '{"max_tokens":1}' })).status).toBe(200);
  });

  async function abortAfterBody(sock: string, body: string): Promise<void> {
    const upstreamClosed = new Promise<void>((resolve) => {
      handle = (_req, res) => res.on('close', () => resolve());
    });
    const req = request({ socketPath: sock, method: 'POST', path: '/v1/messages', headers: asBox(), agent: false });
    req.on('error', () => undefined);
    req.end(body);
    await vi.waitFor(() => expect(seen).toHaveLength(1), { timeout: 5000 });
    req.destroy();
    await upstreamClosed;
  }

  it('bills an input estimate from the body size plus max_tokens when aborted before any usage', async () => {
    const body = JSON.stringify({ model: 'm', max_tokens: 1, messages: [{ role: 'user', content: 'x'.repeat(200_000) }] });
    const sock = await start({ dailyTokenCap: 10_000_000 });
    await abortAfterBody(sock, body);
    await vi.waitFor(() => expect(usage.days.get('2026-12-06')).toBe(body.length + 1));
  });

  it.each([
    ['repeated', '{"max_tokens":1,"max_tokens":2}'],
    ['repeated under an escaped key', '{"max_tokens":1,"max\\u005ftokens":2}'],
  ])('forwards and bills the max_tokens JSON reads when it is %s', async (_name, body) => {
    const sock = await start({ dailyTokenCap: 1_000_000 });
    await abortAfterBody(sock, body);
    expect(seen[0]!.body).toBe('{"max_tokens":2}');
    await vi.waitFor(() => expect(usage.days.get('2026-12-06')).toBe('{"max_tokens":2}'.length + 2));
  });

  it.each([
    [
      'a url source hidden behind a later base64 type',
      '{"max_tokens":1,"messages":[{"role":"user","content":[{"type":"image","source":{"type":"url","url":"https://x.test/a.png","type":"base64","media_type":"image/png","data":"AA"}}]}]}',
      '"type":"url"',
    ],
    [
      'a web_fetch tool hidden behind a later empty tools',
      '{"max_tokens":1,"messages":[],"tools":[{"type":"web_fetch_20250910","name":"web_fetch"}],"tools":[]}',
      'web_fetch',
    ],
  ])('forwards the body it checked, not %s', async (_name, body, refused) => {
    const sock = await start({ dailyTokenCap: 1_000_000 });
    const reply = await send(sock, { method: 'POST', path: '/v1/messages', body });
    if (reply.status === 200) {
      expect(seen).toHaveLength(1);
      expect(seen[0]!.body).not.toContain(refused);
      expect(seen[0]!.headers['content-length']).toBe(String(Buffer.byteLength(seen[0]!.body)));
    } else {
      expect(reply.status).toBe(400);
      expect(arrived).toBe(0);
    }
  });

  it('refuses a body that is not valid UTF-8 and forwards nothing', async () => {
    const sock = await start({ dailyTokenCap: 1_000_000 });
    const body = Buffer.concat([Buffer.from('{"max_tokens":1,"x":"a'), Buffer.from([0xff, 0xfe]), Buffer.from('"}')]);
    const status = await new Promise<number>((resolve, reject) => {
      const req = request({ socketPath: sock, method: 'POST', path: '/v1/messages', headers: asBox(), agent: false }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', reject);
      req.end(body);
    });
    expect(status).toBe(400);
    expect(arrived).toBe(0);
  });

  it('refuses a deeply nested body with 400 and keeps its slot free', async () => {
    const sock = await start({ dailyTokenCap: 1_000_000, maxConcurrent: 1 });
    const deep = `{"max_tokens":1,"messages":${'['.repeat(5000)}${']'.repeat(5000)}}`;
    for (let i = 0; i < 3; i++) {
      const reply = await send(sock, { method: 'POST', path: '/v1/messages', body: deep });
      expect(reply.status).toBe(400);
      expect(reply.body).toContain('invalid_request_error');
    }
    expect(arrived).toBe(0);
    expect((await send(sock, { method: 'POST', path: '/v1/messages', body: '{"max_tokens":1}' })).status).toBe(200);
  });

  it('releases the slot whatever throws while handling a request', async () => {
    let calls = 0;
    const sock = await start({
      maxConcurrent: 1,
      now: () => {
        if (calls++ === 0) throw new Error('clock gone');
        return new Date('2026-12-06T23:59:00Z');
      },
    });
    expect((await send(sock, { method: 'POST', path: '/v1/messages', body: '{"max_tokens":1}' })).status).toBe(500);
    expect((await send(sock, { method: 'POST', path: '/v1/messages', body: '{"max_tokens":1}' })).status).toBe(200);
  });

  it('reserves at admission, before the body arrives, so a concurrent request is refused at the cap', async () => {
    const held: ServerResponse[] = [];
    handle = (_req, res) => held.push(res);
    await usage.add('2026-12-06', 40_000);
    const readKey = vi.fn(async () => KEY);
    const sock = await start({ dailyTokenCap: 100_000, readKey });
    const first = request({ socketPath: sock, method: 'POST', path: '/v1/messages', headers: asBox(), agent: false });
    first.on('error', () => undefined);
    first.write('{"max_tokens":');
    await vi.waitFor(() => expect(readKey).toHaveBeenCalledTimes(1));
    const second = await send(sock, { method: 'POST', path: '/v1/messages', body: '{"max_tokens":1}' });
    expect(second.status).toBe(429);
    expect(second.body).toBe(CAP_BODY);
    first.destroy();
  });

  it('releases the slot when the client leaves while the proxy is still admitting it', async () => {
    let clientGone!: () => void;
    const gone = new Promise<void>((resolve) => (clientGone = resolve));
    let calls = 0;
    const readKey = async () => {
      if (calls++ === 0) {
        await gone;
        await new Promise((r) => setTimeout(r, 50));
      }
      return KEY;
    };
    const sock = await start({ readKey, maxConcurrent: 1 });
    const first = request({ socketPath: sock, method: 'POST', path: '/v1/messages', headers: asBox(), agent: false });
    first.on('error', () => undefined);
    first.on('close', () => clientGone());
    first.end('{"max_tokens":1}');
    await new Promise((r) => setTimeout(r, 20));
    first.destroy();
    await gone;
    await vi.waitFor(async () =>
      expect((await send(sock, { method: 'POST', path: '/v1/messages', body: '{"max_tokens":1}' })).status).toBe(200),
    );
    expect(arrived).toBe(1);
  });

  it('releases the slot when sending upstream throws synchronously', async () => {
    const sock = await start({ upstream: new URL('ftp://127.0.0.1/'), maxConcurrent: 1 });
    for (let i = 0; i < 3; i++) {
      const reply = await send(sock, { method: 'POST', path: '/v1/messages', body: '{"max_tokens":1}' });
      expect(reply.status).toBe(500);
    }
  });

  const image = (source: unknown) => ({
    model: 'm',
    max_tokens: 10,
    messages: [{ role: 'user', content: [{ type: 'image', source }] }],
  });

  it.each([
    ['a url image source', '/v1/messages', image({ type: 'url', url: 'https://x.test/a.png' }), 'source.type'],
    [
      'a file document source',
      '/v1/messages',
      { max_tokens: 1, messages: [{ role: 'user', content: [{ type: 'document', source: { type: 'file', file_id: 'f' } }] }] },
      'source.type',
    ],
    [
      'a url nested in a tool_result',
      '/v1/messages',
      {
        max_tokens: 1,
        messages: [
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: [{ type: 'image', source: { type: 'url', url: 'https://x.test' } }] }] },
        ],
      },
      'source.type',
    ],
    ['mcp_servers', '/v1/messages', { max_tokens: 1, messages: [], mcp_servers: [{ type: 'url', url: 'https://x.test' }] }, 'mcp_servers'],
    ['a web_fetch tool', '/v1/messages', { max_tokens: 1, messages: [], tools: [{ type: 'web_fetch_20250910', name: 'web_fetch' }] }, 'tools[0].type'],
    [
      'a code_execution tool',
      '/v1/messages',
      { max_tokens: 1, messages: [], tools: [{ type: 'code_execution_20250825', name: 'code_execution' }] },
      'tools[0].type',
    ],
    ['a url source in count_tokens', '/v1/messages/count_tokens', image({ type: 'url', url: 'https://x.test' }), 'source.type'],
  ])('refuses %s with 400 and forwards nothing', async (_name, path, body, field) => {
    const sock = await start({ dailyTokenCap: 1_000_000 });
    const reply = await send(sock, { method: 'POST', path, body: JSON.stringify(body) });
    expect(reply.status).toBe(400);
    const error = JSON.parse(reply.body) as { type: string; error: { type: string; message: string } };
    expect(error.type).toBe('error');
    expect(error.error.type).toBe('invalid_request_error');
    expect(error.error.message).toContain(field);
    expect(arrived).toBe(0);
    expect(usage.days.size).toBe(0);
    expect((await send(sock, { method: 'POST', path: '/v1/messages', body: '{"max_tokens":1}' })).status).toBe(200);
  });

  it('refuses a body that is not JSON with 400', async () => {
    const sock = await start();
    const reply = await send(sock, { method: 'POST', path: '/v1/messages', body: '{nope' });
    expect(reply.status).toBe(400);
    expect(reply.body).toContain('invalid_request_error');
    expect(arrived).toBe(0);
  });

  it('refuses a GET that carries a body', async () => {
    const sock = await start();
    for (const framing of ['Content-Length: 2', 'Transfer-Encoding: chunked']) {
      const body = framing.startsWith('Content') ? '{}' : '2\r\n{}\r\n0\r\n\r\n';
      const response = await rawRequest(
        sock,
        `GET /v1/models HTTP/1.1\r\nHost: x\r\nx-api-key: ${BOX}\r\n${framing}\r\nConnection: close\r\n\r\n${body}`,
      );
      expect(response, framing).toMatch(/^HTTP\/1\.1 400 /);
    }
    expect(arrived).toBe(0);
  });

  it.each([
    ['with a content-length', false],
    ['chunked', true],
  ])('refuses a body over 10 MB with 413 and forwards nothing (%s)', async (_name, chunked) => {
    const body = JSON.stringify({ max_tokens: 1, pad: 'x'.repeat(11 * 1024 * 1024) });
    const sock = await start({ dailyTokenCap: 100_000_000, maxConcurrent: 1 });
    const status = await new Promise<number>((resolve, reject) => {
      const req = request({ socketPath: sock, method: 'POST', path: '/v1/messages', headers: asBox(), agent: false }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', reject);
      if (chunked) {
        req.write(body.slice(0, 1000));
        req.end(body.slice(1000));
      } else {
        req.end(body);
      }
    }).catch(() => 'reset');
    expect(status).toBe(413);
    expect(arrived).toBe(0);
    expect(usage.days.size).toBe(0);
    expect((await send(sock, { method: 'POST', path: '/v1/messages', body: '{"max_tokens":1}' })).status).toBe(200);
  });

  it('forwards a client tool and a web_search tool', async () => {
    const sock = await start({ dailyTokenCap: 1_000_000 });
    const body = JSON.stringify({
      max_tokens: 1,
      messages: [{ role: 'user', content: 'hi' }],
      tools: [
        { name: 'Read', input_schema: { type: 'object' } },
        { type: 'web_search_20250305', name: 'web_search' },
      ],
    });
    expect((await send(sock, { method: 'POST', path: '/v1/messages', body })).status).toBe(200);
    expect(seen[0]!.body).toBe(body);
    expect(seen[0]!.headers['content-length']).toBe(String(Buffer.byteLength(body)));
  });

  it('bills an extra 64000 for an unfinished response of a request with web search', async () => {
    const body = JSON.stringify({ max_tokens: 5, messages: [], tools: [{ type: 'web_search_20250305', name: 'web_search' }] });
    const sock = await start({ dailyTokenCap: 1_000_000 });
    await abortAfterBody(sock, body);
    await vi.waitFor(() => expect(usage.days.get('2026-12-06')).toBe(body.length + 5 + 64000));
  });

  it('answers 500 without detail when the usage store fails', async () => {
    const sock = await start({
      usage: {
        add: async () => undefined,
        total: async () => {
          throw new Error('disk gone');
        },
      },
    });
    const reply = await send(sock, { path: '/v1/models' });
    expect(reply.status).toBe(500);
    expect(reply.body).not.toContain('disk gone');
    expect(seen).toEqual([]);
  });
});

describe('loggableBetas', () => {
  it('keeps plain entries and counts the rest', () => {
    expect(loggableBetas('a-1, b.2,,c_3 ')).toEqual({ beta: ['a-1', 'b.2', 'c_3'], betaDropped: 0 });
    expect(loggableBetas(undefined)).toEqual({ beta: [], betaDropped: 0 });
  });

  it('drops an over-long entry', () => {
    expect(loggableBetas(`ok-1,${'x'.repeat(65)},${'y'.repeat(64)}`)).toEqual({ beta: ['ok-1', 'y'.repeat(64)], betaDropped: 1 });
  });

  it('drops an entry carrying a control character such as a C1 CSI', () => {
    expect(loggableBetas('ok-1,bad\x9b31m,also bad,\x1b[2J')).toEqual({ beta: ['ok-1'], betaDropped: 3 });
  });

  it('logs at most 32 entries', () => {
    const header = Array.from({ length: 40 }, (_, i) => `b-${i}`).join(',');
    const { beta, betaDropped } = loggableBetas(header);
    expect(beta).toHaveLength(32);
    expect(beta[31]).toBe('b-31');
    expect(betaDropped).toBe(8);
  });
});

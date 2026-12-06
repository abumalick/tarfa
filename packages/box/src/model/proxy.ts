import {
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type ServerResponse,
} from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { AddressInfo } from 'node:net';
import { TokenCounter, type UsageStore } from './usage';

export interface ModelProxyOptions {
  port: number;
  upstream: URL;
  readKey: () => Promise<string>;
  dailyTokenCap: number;
  usage: UsageStore;
  now: () => Date;
}

export interface ModelProxy {
  port: number;
  close(): Promise<void>;
}

const CAP_REACHED = JSON.stringify({
  type: 'error',
  error: { type: 'rate_limit_error', message: 'tarfa-box daily token cap reached' },
});

const FORWARDED_REQUEST_HEADERS = ['anthropic-version', 'anthropic-beta', 'content-type', 'accept', 'content-length'];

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

// Only plain segments: no `.`/`..`, no empty segment, no percent-encoding or backslash, so
// nothing a server could normalize into a path outside these two families.
const ALLOWED_PATH = /^\/v1\/(?:messages|models)(?:\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*$/;

// Batch results come back as JSONL with no usage the counter can read, so batches would spend
// outside the cap.
const BATCHES_PATH = /^\/v1\/messages\/batches(?:\/|$)/;

function allowedTarget(method: string | undefined, url: string | undefined): string | undefined {
  if (method !== 'GET' && method !== 'POST') return undefined;
  if (!url?.startsWith('/')) return undefined;
  const query = url.indexOf('?');
  const path = query === -1 ? url : url.slice(0, query);
  if (!ALLOWED_PATH.test(path) || path.split('/').some((s) => s === '.' || s === '..')) return undefined;
  if (BATCHES_PATH.test(path)) return undefined;
  return url;
}

function upstreamRequestHeaders(req: IncomingMessage, upstream: URL, key: string): OutgoingHttpHeaders {
  const out: OutgoingHttpHeaders = {};
  for (const name of FORWARDED_REQUEST_HEADERS) {
    const value = req.headers[name];
    if (value !== undefined) out[name] = value;
  }
  out.host = upstream.host;
  out['accept-encoding'] = 'identity';
  out['x-api-key'] = key;
  return out;
}

function responseHeaders(headers: IncomingHttpHeaders): OutgoingHttpHeaders {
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

function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function reply(res: ServerResponse, status: number, body = ''): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const headers: OutgoingHttpHeaders = { connection: 'close' };
  if (body) headers['content-type'] = 'application/json';
  res.writeHead(status, headers).end(body);
}

export async function startModelProxy(opts: ModelProxyOptions): Promise<ModelProxy> {
  const send = opts.upstream.protocol === 'https:' ? httpsRequest : httpRequest;
  // Unrecorded usage would leave the cap unenforced, so a failed write closes the proxy to new requests.
  let accountingBroken = false;

  async function forward(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const target = allowedTarget(req.method, req.url);
    if (!target) return reply(res, 403);
    if (accountingBroken) return reply(res, 500);
    const day = utcDay(opts.now());
    if ((await opts.usage.total(day)) >= opts.dailyTokenCap) return reply(res, 429, CAP_REACHED);
    let key: string;
    try {
      key = (await opts.readKey()).trim();
    } catch {
      return reply(res, 503);
    }
    if (!key) return reply(res, 503);
    if (res.destroyed) return;

    const upstream = send(
      {
        protocol: opts.upstream.protocol,
        hostname: opts.upstream.hostname,
        port: opts.upstream.port || undefined,
        method: req.method,
        path: target,
        headers: upstreamRequestHeaders(req, opts.upstream, key),
      },
      (upstreamRes) => {
        const counter = new TokenCounter(String(upstreamRes.headers['content-type'] ?? ''));
        upstreamRes.on('data', (chunk: Buffer) => counter.push(chunk));
        // 'close' follows both a complete body and a dropped one: what was seen is billed either way.
        upstreamRes.once('close', () => {
          const tokens = counter.total();
          if (tokens > 0) {
            opts.usage.add(day, tokens).catch(() => {
              accountingBroken = true;
            });
          }
        });
        upstreamRes.on('error', () => res.destroy());
        res.writeHead(upstreamRes.statusCode ?? 502, responseHeaders(upstreamRes.headers));
        upstreamRes.pipe(res);
      },
    );
    upstream.on('error', () => reply(res, 502));
    res.on('close', () => {
      if (!res.writableFinished) upstream.destroy();
    });
    req.pipe(upstream);
  }

  const server = createServer((req, res) => {
    forward(req, res).catch(() => reply(res, 500));
  });

  await new Promise<void>((done, fail) => {
    server.once('error', fail);
    server.listen(opts.port, '127.0.0.1', () => {
      server.off('error', fail);
      done();
    });
  });

  return {
    port: (server.address() as AddressInfo).port,
    close: () =>
      new Promise<void>((done) => {
        server.closeAllConnections();
        server.close(() => done());
      }),
  };
}

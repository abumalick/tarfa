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
  maxConcurrent?: number;
}

export interface ModelProxy {
  port: number;
  close(): Promise<void>;
}

const CAP_REACHED = JSON.stringify({
  type: 'error',
  error: { type: 'rate_limit_error', message: 'tarfa-box daily token cap reached' },
});

const CONCURRENCY_REACHED = JSON.stringify({
  type: 'error',
  error: { type: 'rate_limit_error', message: 'tarfa-box concurrent request limit reached' },
});

const MAX_CONCURRENT = 4;
const MAX_TEED_BODY = 10 * 1024 * 1024;
const FALLBACK_MAX_TOKENS = 64_000;

const JSON_STRING = /"(?:[^"\\]|\\.)*"/g;

// A body naming max_tokens twice (possibly under an escaped key) could be read differently
// upstream, so only a single occurrence is trusted.
function parseMaxTokens(body: Buffer): number | undefined {
  const text = body.toString('utf8');
  let value: unknown;
  try {
    value = (JSON.parse(text) as { max_tokens?: unknown }).max_tokens;
  } catch {
    return undefined;
  }
  let occurrences = 0;
  for (const [literal] of text.matchAll(JSON_STRING)) {
    if (JSON.parse(literal) === 'max_tokens' && ++occurrences > 1) return undefined;
  }
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

// Pessimistic: no tokenizer averages fewer than two bytes of request JSON per input token.
function inputEstimate(bytes: number): number {
  return Math.ceil(bytes / 2);
}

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
  const maxConcurrent = opts.maxConcurrent ?? MAX_CONCURRENT;
  // Unrecorded usage would leave the cap unenforced, so a failed write closes the proxy to new requests.
  let accountingBroken = false;
  let inFlight = 0;
  let reserved = 0;

  function record(day: string, tokens: number): void {
    if (tokens <= 0) return;
    opts.usage.add(day, tokens).catch(() => {
      if (accountingBroken) return;
      accountingBroken = true;
      process.stderr.write('tarfa-box model proxy: usage write failed; refusing requests until restart\n');
    });
  }

  async function forward(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const target = allowedTarget(req.method, req.url);
    if (!target) return reply(res, 403);
    if (accountingBroken) return reply(res, 500);
    const billable = req.method === 'POST' && target.split('?')[0] === '/v1/messages';
    if (billable && inFlight >= maxConcurrent) return reply(res, 429, CONCURRENCY_REACHED);

    // Everything below holds a slot and possibly a reservation, released exactly once by settle().
    if (billable) inFlight++;
    let reservation = 0;
    let settled = false;
    const release = () => {
      if (settled) return false;
      settled = true;
      if (billable) inFlight--;
      reserved -= reservation;
      return true;
    };
    const refuse = (status: number, body?: string) => {
      release();
      reply(res, status, body);
    };

    const day = utcDay(opts.now());
    let total: number;
    try {
      total = await opts.usage.total(day);
    } catch (err) {
      release();
      throw err;
    }
    if (total + reserved >= opts.dailyTokenCap) return refuse(429, CAP_REACHED);
    // Reserved in the same tick as the check, so concurrent admissions see each other. The
    // placeholder is replaced by the parsed value once the body has arrived.
    const reserve = (tokens: number) => {
      reserved += tokens - reservation;
      reservation = tokens;
    };
    if (billable) {
      const declared = Number(req.headers['content-length']);
      reserve(FALLBACK_MAX_TOKENS + (Number.isSafeInteger(declared) && declared > 0 ? inputEstimate(declared) : 0));
    }
    let key: string;
    try {
      key = (await opts.readKey()).trim();
    } catch {
      return refuse(503);
    }
    if (!key) return refuse(503);
    if (res.destroyed) {
      release();
      return;
    }

    // A response cut short carries no final usage, so it is billed from the request: its max_tokens
    // and, unless upstream already reported it, an input estimate from the body size. The body is
    // teed (bounded) while it is forwarded; its full size is counted past the bound.
    let teed: Buffer[] | undefined = billable ? [] : undefined;
    let bodySize = 0;
    let maxTokens = FALLBACK_MAX_TOKENS;
    if (billable) {
      req.on('data', (chunk: Buffer) => {
        bodySize += chunk.length;
        if (!teed) return;
        if (bodySize > MAX_TEED_BODY) teed = undefined;
        else teed.push(chunk);
      });
      req.on('end', () => {
        if (teed) maxTokens = parseMaxTokens(Buffer.concat(teed)) ?? FALLBACK_MAX_TOKENS;
        teed = undefined;
        if (!settled) reserve(maxTokens + inputEstimate(bodySize));
      });
    }

    let response: IncomingMessage | undefined;
    let counter: TokenCounter | undefined;
    let requestSent = false;
    let requestClosed = false;
    let responseClosed = false;

    const settle = () => {
      if (!requestClosed || (response && !responseClosed)) return;
      if (!release()) return;
      const seen = counter?.result() ?? { total: 0, input: 0, final: false };
      const status = response?.statusCode ?? 0;
      const answered = response?.complete === true && (status < 200 || status >= 300);
      if (!billable || seen.final || answered) record(day, seen.total);
      else if (requestSent) record(day, (seen.input || inputEstimate(bodySize)) + maxTokens);
    };

    let upstream: ReturnType<typeof send>;
    try {
      upstream = send(
        {
          protocol: opts.upstream.protocol,
          hostname: opts.upstream.hostname,
          port: opts.upstream.port || undefined,
          method: req.method,
          path: target,
          headers: upstreamRequestHeaders(req, opts.upstream, key),
        },
        (upstreamRes) => {
          response = upstreamRes;
          const tokens = new TokenCounter(String(upstreamRes.headers['content-type'] ?? ''));
          counter = tokens;
          upstreamRes.on('data', (chunk: Buffer) => tokens.push(chunk));
          upstreamRes.once('close', () => {
            responseClosed = true;
            settle();
          });
          upstreamRes.on('error', () => res.destroy());
          res.writeHead(upstreamRes.statusCode ?? 502, responseHeaders(upstreamRes.headers));
          upstreamRes.pipe(res);
        },
      );
    } catch (err) {
      release();
      throw err;
    }
    upstream.on('finish', () => {
      requestSent = true;
    });
    upstream.on('error', () => reply(res, 502));
    upstream.once('close', () => {
      requestClosed = true;
      settle();
    });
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

import { createServer, request as httpRequest, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { carriesBody, withoutHopByHop } from '../http/headers';
import { listenOnUnixSocket } from '../infrastructure/unix-socket';
import { LEGACY_PLACEHOLDER } from '../box/identity';
import { inspectBody } from './body-policy';
import type { TrafficLog } from './traffic';
import { TokenCounter, type UsageStore } from './usage';

export interface ModelProxyOptions {
  socketPath: string;
  upstream: URL;
  readKey: () => Promise<string>;
  /** A Claude subscription OAuth token, for clients that authenticate with a bearer token. */
  readSubscriptionToken: () => Promise<string>;
  dailyTokenCap: number;
  usage: UsageStore;
  now: () => Date;
  maxConcurrent?: number;
  /** The box a token presented as the bearer or the x-api-key belongs to, or undefined (refused, 401). */
  identify: (token: string) => Promise<string | undefined>;
  /** Every request sent upstream and its response, kept on the host where no box can reach them. */
  traffic: TrafficLog;
  /** How much of one response the traffic log keeps (32 MiB unless given); the box still gets all of it. */
  maxLoggedResponseBytes?: number;
  /** One line per answered upstream request. Carries no credential and no body. */
  log?: (event: ModelProxyLogEvent) => void;
}

export interface ModelProxyLogEvent {
  method: string;
  path: string;
  status: number;
  auth: AuthMode;
  /** The box that sent it; absent for the legacy placeholder. */
  box?: string;
  beta: string[];
  /** Beta entries left out of `beta`: malformed, over-long, or past the first 32. */
  betaDropped: number;
  userAgent: boolean;
  xApp: boolean;
}

export interface ModelProxy {
  socketPath: string;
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

const LOG_FULL = JSON.stringify({
  type: 'error',
  error: { type: 'rate_limit_error', message: 'tarfa-box traffic log is full for this box today' },
});

const BETA_NAME = /^[A-Za-z0-9._-]{1,64}$/;
const MAX_LOGGED_BETAS = 32;

/** The `anthropic-beta` entries fit for a log line; the box writes the header, so it is bounded and plain. */
export function loggableBetas(header: string | string[] | undefined): { beta: string[]; betaDropped: number } {
  const entries = (Array.isArray(header) ? header.join(',') : (header ?? ''))
    .split(',')
    .map((b) => b.trim())
    .filter(Boolean);
  const beta = entries.filter((b) => BETA_NAME.test(b)).slice(0, MAX_LOGGED_BETAS);
  return { beta, betaDropped: entries.length - beta.length };
}

const MAX_CONCURRENT = 4;
const MAX_BODY = 10 * 1024 * 1024;
const WEB_SEARCH_FLOOR = 64_000;
const FALLBACK_MAX_TOKENS = 64_000;

const TOO_LARGE = JSON.stringify({
  type: 'error',
  error: { type: 'request_too_large', message: 'tarfa-box request body over 10 MB' },
});

function refusedField(field: string): string {
  return JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: `tarfa-box refuses ${field}` } });
}

// Pessimistic: a byte-level upper bound, since no input token is shorter than one byte.
function inputEstimate(bytes: number): number {
  return bytes;
}

type BodyRead = { body: Buffer } | { tooLarge: true } | { aborted: true };

function readBody(req: IncomingMessage, limit: number): Promise<BodyRead> {
  return new Promise((resolve) => {
    if (req.destroyed) return resolve({ aborted: true });
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > limit) return resolve({ tooLarge: true });
    const chunks: Buffer[] = [];
    let size = 0;
    const onData = (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        req.off('data', onData);
        req.pause();
        resolve({ tooLarge: true });
      } else chunks.push(chunk);
    };
    req.on('data', onData);
    req.once('end', () => resolve({ body: Buffer.concat(chunks) }));
    req.once('close', () => resolve({ aborted: true }));
    req.once('error', () => resolve({ aborted: true }));
  });
}

const FORWARDED_REQUEST_HEADERS = ['anthropic-version', 'anthropic-beta', 'content-type', 'accept'];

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

export type AuthMode = 'api-key' | 'subscription';

// The client's own auth scheme picks the credential, so each client stays in the mode it runs in:
// Claude Code with an OAuth token sends a bearer, an API-key client sends x-api-key.
function authMode(req: IncomingMessage): AuthMode {
  return /^bearer\s/i.test(req.headers.authorization ?? '') ? 'subscription' : 'api-key';
}

function presentedToken(req: IncomingMessage, mode: AuthMode): string {
  if (mode === 'subscription') return (req.headers.authorization ?? '').replace(/^bearer\s+/i, '').trim();
  const key = req.headers['x-api-key'];
  return typeof key === 'string' ? key.trim() : '';
}

type Caller = { box?: string } | 'refused';

function upstreamRequestHeaders(
  req: IncomingMessage,
  upstream: URL,
  mode: AuthMode,
  credential: string,
  body: Buffer | undefined,
): OutgoingHttpHeaders {
  const out: OutgoingHttpHeaders = {};
  if (body) out['content-length'] = body.length;
  for (const name of FORWARDED_REQUEST_HEADERS) {
    const value = req.headers[name];
    if (value !== undefined) out[name] = value;
  }
  out.host = upstream.host;
  out['accept-encoding'] = 'identity';
  if (mode === 'subscription') out.authorization = `Bearer ${credential}`;
  else out['x-api-key'] = credential;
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
  // An unkept request would leave no trace the box could not have edited: a failed write closes the proxy too.
  let trafficBroken = false;
  const maxLogged = opts.maxLoggedResponseBytes ?? 32 * 1024 * 1024;
  let inFlight = 0;
  let reserved = 0;
  // Records handed to the traffic log and not written yet: each holds its bodies in memory.
  let unwritten = 0;

  function record(day: string, tokens: number): void {
    if (tokens <= 0) return;
    opts.usage.add(day, tokens).catch(() => {
      if (accountingBroken) return;
      accountingBroken = true;
      process.stderr.write('tarfa-box model proxy: usage write failed; refusing requests until restart\n');
    });
  }

  async function caller(req: IncomingMessage): Promise<Caller> {
    const token = presentedToken(req, authMode(req));
    // Boxes made by a release older than box tokens send it: anonymous, like every box was before.
    // Goes once a release that makes tokens runs on every machine.
    if (token === LEGACY_PLACEHOLDER) return {};
    const box = token ? await opts.identify(token).catch(() => undefined) : undefined;
    return box === undefined ? 'refused' : { box };
  }

  async function forward(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const target = allowedTarget(req.method, req.url);
    if (!target) return reply(res, 403);
    const who = await caller(req);
    if (who === 'refused') return reply(res, 401);
    if (accountingBroken || trafficBroken) return reply(res, 500);
    if (unwritten >= maxConcurrent) return reply(res, 503);
    const arrivedAt = opts.now().toISOString();
    // A box that could fill the host's disk could also cut short the record of what it did next.
    if (!(await opts.traffic.admits(who.box, arrivedAt.slice(0, 10)))) return reply(res, 429, LOG_FULL);
    // Every POST buffers and parses a body of up to 10 MB, so every POST takes a slot; only
    // /v1/messages also reserves tokens.
    const slotted = req.method === 'POST';
    const billable = slotted && target.split('?')[0] === '/v1/messages';
    if (slotted && inFlight >= maxConcurrent) return reply(res, 429, CONCURRENCY_REACHED);

    // Everything below holds a slot and possibly a reservation, released exactly once.
    if (slotted) inFlight++;
    let reservation = 0;
    let settled = false;
    const release = () => {
      if (settled) return false;
      settled = true;
      if (slotted) inFlight--;
      reserved -= reservation;
      return true;
    };
    const refuse = (status: number, body?: string) => {
      release();
      reply(res, status, body);
    };

    // A throw anywhere below must not leak the slot or the reservation.
    try {
      const day = utcDay(opts.now());
      const total = await opts.usage.total(day);
      if (total + reserved >= opts.dailyTokenCap) return refuse(429, CAP_REACHED);
      // Reserved in the same tick as the check, so concurrent admissions see each other. The
      // placeholder is replaced by the parsed value once the body has arrived.
      const reserve = (tokens: number) => {
        reserved += tokens - reservation;
        reservation = tokens;
      };
      let body: Buffer | undefined;
      let maxTokens = FALLBACK_MAX_TOKENS;
      let webSearch = false;
      const bodySize = () => body?.length ?? 0;
      const unfinishedCost = (inputSeen: number) =>
        (inputSeen || inputEstimate(bodySize())) + maxTokens + (webSearch ? WEB_SEARCH_FLOOR : 0);
      if (billable) {
        const declared = Number(req.headers['content-length']);
        reserve(FALLBACK_MAX_TOKENS + (Number.isSafeInteger(declared) && declared > 0 ? inputEstimate(declared) : 0));
      }
      const mode = authMode(req);
      let credential: string;
      try {
        credential = (await (mode === 'subscription' ? opts.readSubscriptionToken() : opts.readKey())).trim();
      } catch {
        return refuse(503);
      }
      if (!credential) return refuse(503);

      // The body is read whole (bounded) and checked before anything reaches upstream. A response cut
      // short carries no final usage, so it is billed from the request: its max_tokens and, unless
      // upstream already reported it, an input estimate from the body size.
      if (req.method === 'POST') {
        const read = await readBody(req, MAX_BODY);
        if ('aborted' in read) {
          release();
          return;
        }
        if ('tooLarge' in read) return refuse(413, TOO_LARGE);
        const verdict = inspectBody(read.body);
        if (!verdict.ok) return refuse(400, refusedField(verdict.field));
        body = verdict.body;
        maxTokens = verdict.maxTokens ?? FALLBACK_MAX_TOKENS;
        webSearch = verdict.webSearch;
        if (billable) reserve(unfinishedCost(0));
      } else if (carriesBody(req)) {
        return refuse(400);
      }

      if (res.destroyed) {
        release();
        return;
      }

      let response: IncomingMessage | undefined;
      let counter: TokenCounter | undefined;
      let requestSent = false;
      let requestClosed = false;
      let responseClosed = false;

      const kept: Buffer[] = [];
      let keptBytes = 0;
      let truncated = false;
      const keep = (chunk: Buffer) => {
        const room = maxLogged - keptBytes;
        if (chunk.length > room) truncated = true;
        if (room <= 0) return;
        const part = chunk.length > room ? chunk.subarray(0, room) : chunk;
        kept.push(part);
        keptBytes += part.length;
      };

      const settle = () => {
        if (!requestClosed || (response && !responseClosed)) return;
        if (!release()) return;
        if (requestSent || response) {
          unwritten++;
          opts.traffic
            .append({
              time: arrivedAt,
              ...who,
              method: req.method ?? '',
              path: target,
              status: response?.statusCode ?? 0,
              ...(body === undefined ? {} : { request: body.toString('utf8') }),
              response: Buffer.concat(kept).toString('utf8'),
              responseTruncated: truncated,
              complete: response?.complete === true,
            })
            .catch(() => {
              if (trafficBroken) return;
              trafficBroken = true;
              process.stderr.write('tarfa-box model proxy: traffic log write failed; refusing requests until restart\n');
            })
            .finally(() => unwritten--);
        }
        const seen = counter?.result() ?? { total: 0, input: 0, final: false };
        const status = response?.statusCode ?? 0;
        const answered = response?.complete === true && (status < 200 || status >= 300);
        if (!billable || seen.final || answered) record(day, seen.total);
        else if (requestSent) record(day, unfinishedCost(seen.input));
      };

      const upstream = send(
        {
          protocol: opts.upstream.protocol,
          hostname: opts.upstream.hostname,
          port: opts.upstream.port || undefined,
          method: req.method,
          path: target,
          headers: upstreamRequestHeaders(req, opts.upstream, mode, credential, body),
        },
        (upstreamRes) => {
          response = upstreamRes;
          opts.log?.({
            method: req.method ?? '',
            path: target.split('?')[0]!,
            status: upstreamRes.statusCode ?? 0,
            auth: mode,
            ...who,
            ...loggableBetas(req.headers['anthropic-beta']),
            userAgent: req.headers['user-agent'] !== undefined,
            xApp: req.headers['x-app'] !== undefined,
          });
          const tokens = new TokenCounter(String(upstreamRes.headers['content-type'] ?? ''));
          counter = tokens;
          upstreamRes.on('data', (chunk: Buffer) => {
            tokens.push(chunk);
            keep(chunk);
          });
          upstreamRes.once('close', () => {
            responseClosed = true;
            settle();
          });
          upstreamRes.on('error', () => res.destroy());
          res.writeHead(upstreamRes.statusCode ?? 502, withoutHopByHop(upstreamRes.headers));
          upstreamRes.pipe(res);
        },
      );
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
      upstream.end(body);
    } catch (err) {
      release();
      throw err;
    }
  }

  const server = createServer((req, res) => {
    forward(req, res).catch(() => reply(res, 500));
  });

  await listenOnUnixSocket(server, opts.socketPath);

  return {
    socketPath: opts.socketPath,
    close: () =>
      new Promise<void>((done) => {
        server.closeAllConnections();
        server.close(() => done());
      }),
  };
}

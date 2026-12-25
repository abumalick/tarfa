import { printable, replaceControls } from '@tarfa/box/transfer';
import { BOX_GRANT_NAME, BOX_HOOK_FIELDS, BOX_SEND_ID, BOX_SEND_TO, MAX_BOX_GRANT_MINUTES, MAX_BOX_GRANT_REASON_CHARS, MAX_BOX_SEND_BODY_BYTES } from './box-channel-rules';
import { HOOK_EVENTS } from './install-hooks';
import { MAX_REPLY_CHARS } from './last-replies';

export const MAX_BOX_LINE_BYTES = 65_536;

const NEWLINE = 0x0a;

/** Splits a byte stream into lines, never holding more than one capped line. */
export class BoxLineSplitter {
  private buffer: Buffer = Buffer.alloc(0);
  private discarding = false;
  private offset = 0;
  private received = 0;

  constructor(private readonly onLine: (line: string) => void) {}

  /** The offset just past the last newline taken in: where to resume reading. */
  get consumed(): number {
    return this.offset;
  }

  push(chunk: Buffer): void {
    let start = 0;
    for (;;) {
      const newline = chunk.indexOf(NEWLINE, start);
      if (newline === -1) break;
      const piece = chunk.subarray(start, newline);
      const keep = !this.discarding && this.buffer.length + piece.length <= MAX_BOX_LINE_BYTES;
      const line = keep ? Buffer.concat([this.buffer, piece]).toString('utf8') : undefined;
      this.buffer = Buffer.alloc(0);
      this.discarding = false;
      this.offset = this.received + newline + 1;
      start = newline + 1;
      // `consumed` is already past this line while onLine runs.
      if (line !== undefined) this.onLine(line);
    }
    this.received += chunk.length;
    const rest = chunk.subarray(start);
    if (this.discarding) return;
    if (this.buffer.length + rest.length > MAX_BOX_LINE_BYTES) {
      this.buffer = Buffer.alloc(0);
      this.discarding = true;
      return;
    }
    this.buffer = Buffer.concat([this.buffer, rest]);
  }
}

export type BoxChannelEvent =
  | { k: 'hook'; event: string; claude: Record<string, unknown> }
  | { k: 'send'; id: string; to: string; body: string }
  | { k: 'grant'; id: string; grant: string; minutes?: number; reason: string }
  | { k: 'bad-send'; id: string; reason: string }
  | { k: 'start'; offset: number };

const FIELD_CAP = 2000;

function hookClaude(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {};
  const claude: Record<string, unknown> = {};
  for (const field of BOX_HOOK_FIELDS) {
    const value = (raw as Record<string, unknown>)[field];
    if (field === 'background_tasks') {
      if (Array.isArray(value)) claude[field] = value;
    } else if (typeof value === 'string') {
      claude[field] = printable(value, field === 'last_assistant_message' ? MAX_REPLY_CHARS : FIELD_CAP);
    }
  }
  return claude;
}

export function parseBoxChannelLine(line: string): BoxChannelEvent | null {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;
  if (obj.k === 'hook') {
    if (typeof obj.event !== 'string' || !(HOOK_EVENTS as readonly string[]).includes(obj.event)) return null;
    return { k: 'hook', event: obj.event, claude: hookClaude(obj.claude) };
  }
  if (obj.k === 'send') {
    const { id, to, body } = obj;
    if (typeof id !== 'string' || !BOX_SEND_ID.test(id)) return null;
    if (typeof to !== 'string' || !BOX_SEND_TO.test(to)) return { k: 'bad-send', id, reason: 'bad destination' };
    const size = typeof body === 'string' ? Buffer.byteLength(body) : 0;
    if (typeof body !== 'string' || size < 1 || size > MAX_BOX_SEND_BODY_BYTES) return { k: 'bad-send', id, reason: 'bad message size' };
    return { k: 'send', id, to, body };
  }
  if (obj.k === 'grant') {
    const { id, grant, minutes, reason } = obj;
    if (typeof id !== 'string' || !BOX_SEND_ID.test(id)) return null;
    if (typeof grant !== 'string' || !BOX_GRANT_NAME.test(grant)) return { k: 'bad-send', id, reason: 'that is not a grant name' };
    if (minutes !== undefined && (typeof minutes !== 'number' || !Number.isInteger(minutes) || minutes < 1 || minutes > MAX_BOX_GRANT_MINUTES)) {
      return { k: 'bad-send', id, reason: `minutes must be a whole number from 1 to ${MAX_BOX_GRANT_MINUTES}` };
    }
    if (typeof reason !== 'string' || reason.trim() === '') return { k: 'bad-send', id, reason: 'say why the task needs it' };
    return { k: 'grant', id, grant, ...(minutes === undefined ? {} : { minutes }), reason: replaceControls(reason, { layout: true }).trim().slice(0, MAX_BOX_GRANT_REASON_CHARS) };
  }
  if (obj.k === 'start') {
    return typeof obj.offset === 'number' && Number.isSafeInteger(obj.offset) && obj.offset >= 0 ? { k: 'start', offset: obj.offset } : null;
  }
  return null;
}

/** A fixed window: at most `perWindow` takes per `windowMs`. */
export class BoxRate {
  private windowStart: number;
  private count = 0;

  constructor(
    private readonly perWindow: number,
    private readonly windowMs: number,
    private readonly now: () => number,
  ) {
    this.windowStart = now();
  }

  take(): boolean {
    const t = this.now();
    if (t - this.windowStart >= this.windowMs) {
      this.windowStart = t;
      this.count = 0;
    }
    if (this.count >= this.perWindow) return false;
    this.count++;
    return true;
  }

  msUntilReset(): number {
    return Math.max(0, this.windowStart + this.windowMs - this.now());
  }
}

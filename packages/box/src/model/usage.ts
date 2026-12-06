import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { STATE_DIR } from '../paths';
import { isRecord, MIB, parseJson } from '../shared';

export interface UsageStore {
  add(day: string, tokens: number): Promise<void>;
  total(day: string): Promise<number>;
}

const USAGE_FIELDS = ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens'] as const;
type UsageField = (typeof USAGE_FIELDS)[number];
const INPUT_FIELDS: readonly UsageField[] = ['input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens'];

const MAX_BUFFERED_BYTES = 32 * MIB;

function mediaType(contentType: string): string {
  return contentType.split(';')[0]!.trim().toLowerCase();
}

/**
 * Counts the tokens a Messages API response reports, fed chunk by chunk as it streams.
 * In a stream, `message_delta` usage is cumulative: each field keeps its latest value, so
 * `message_start`'s placeholder output count is replaced rather than added to.
 * Past `maxBufferedBytes` of unparsed text (a JSON body, or one SSE line), it stops reading: what
 * was counted stays, and the response is not final, so the proxy bills it from the request.
 */
export class TokenCounter {
  private readonly kind: 'json' | 'sse' | 'other';
  private readonly decoder = new StringDecoder('utf8');
  private text = '';
  private readonly latest: Partial<Record<UsageField, number>> = {};
  private final = false;
  private bufferedBytes = 0;
  private overflowed = false;

  constructor(contentType: string, private readonly maxBufferedBytes = MAX_BUFFERED_BYTES) {
    const type = mediaType(contentType);
    this.kind = type === 'text/event-stream' ? 'sse' : type === 'application/json' ? 'json' : 'other';
  }

  push(chunk: Buffer): void {
    if (this.kind === 'other' || this.overflowed) return;
    this.text += this.decoder.write(chunk);
    if (this.kind === 'sse') {
      this.drainLines();
      this.bufferedBytes = Buffer.byteLength(this.text);
    } else this.bufferedBytes += chunk.length;
    if (this.bufferedBytes > this.maxBufferedBytes) {
      this.overflowed = true;
      this.text = '';
    }
  }

  total(): number {
    return this.result().total;
  }

  /**
   * `final` is true once the response's closing usage was seen (a parsed JSON body with usage, or
   * an SSE `message_delta` with usage); `input` is the input-side tokens seen so far.
   */
  result(): { total: number; input: number; final: boolean } {
    if (this.kind !== 'other' && !this.overflowed) {
      const text = this.text + this.decoder.end();
      this.text = '';
      if (this.kind === 'json') {
        const body = parseJson(text);
        if (isRecord(body) && isRecord(body.usage)) {
          this.take(body.usage);
          this.final = true;
        }
      } else {
        this.text = text + '\n';
        this.drainLines();
      }
    }
    const sum = (fields: readonly UsageField[]) => fields.reduce((n, field) => n + (this.latest[field] ?? 0), 0);
    return { total: sum(USAGE_FIELDS), input: sum(INPUT_FIELDS), final: this.final };
  }

  private drainLines(): void {
    let end: number;
    while ((end = this.text.indexOf('\n')) !== -1) {
      const line = this.text.slice(0, end).replace(/\r$/, '');
      this.text = this.text.slice(end + 1);
      if (line.startsWith('data:')) this.takeEvent(parseJson(line.slice(5)));
    }
  }

  private takeEvent(event: unknown): void {
    if (!isRecord(event)) return;
    if (event.type === 'message_start' && isRecord(event.message)) this.take(event.message.usage);
    else if (event.type === 'message_delta' && isRecord(event.usage)) {
      this.take(event.usage);
      this.final = true;
    }
  }

  private take(usage: unknown): void {
    if (!isRecord(usage)) return;
    for (const field of USAGE_FIELDS) {
      const value = usage[field];
      if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) this.latest[field] = value;
    }
  }
}

export function tokensFromResponse(contentType: string, body: string): number {
  const counter = new TokenCounter(contentType);
  counter.push(Buffer.from(body));
  return counter.total();
}

export const DEFAULT_USAGE_PATH = join(STATE_DIR, 'usage.json');
const KEPT_DAYS = 31;

export class FileUsageStore implements UsageStore {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly path: string = DEFAULT_USAGE_PATH) {}

  async total(day: string): Promise<number> {
    return (await this.read())[day] ?? 0;
  }

  add(day: string, tokens: number): Promise<void> {
    const next = this.queue.then(async () => {
      const days = await this.read();
      days[day] = (days[day] ?? 0) + tokens;
      const kept = Object.fromEntries(
        Object.entries(days)
          .sort(([a], [b]) => (a < b ? 1 : a > b ? -1 : 0))
          .slice(0, KEPT_DAYS),
      );
      await mkdir(dirname(this.path), { recursive: true });
      const temp = `${this.path}.${process.pid}.tmp`;
      await writeFile(temp, JSON.stringify(kept));
      await rename(temp, this.path);
    });
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async read(): Promise<Record<string, number>> {
    let text: string;
    try {
      text = await readFile(this.path, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw err;
    }
    const days = parseJson(text);
    if (!isRecord(days) || !Object.values(days).every((n) => typeof n === 'number')) {
      throw new Error(`${this.path}: malformed usage file`);
    }
    return days as Record<string, number>;
  }
}

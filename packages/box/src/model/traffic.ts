import { appendFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { parseBoxName } from '../box/name';

/** One request the model proxy sent upstream, and what came back, as the host saw them. */
export interface TrafficRecord {
  /** When the request arrived, ISO 8601 UTC. */
  time: string;
  /** The box whose token came with it; absent for an anonymous request (the legacy placeholder). */
  box?: string;
  method: string;
  path: string;
  status: number;
  /** The body as sent upstream (after the proxy's policy); absent for a request with none. */
  request?: string;
  /** The response body as it reached the box, up to the proxy's cap. */
  response: string;
  responseTruncated: boolean;
  /** False when either side stopped before the response ended. */
  complete: boolean;
}

export interface TrafficLog {
  append(record: TrafficRecord): Promise<void>;
}

// Not a valid box name, so no box's directory can take it.
const ANONYMOUS = '_anonymous';

/**
 * `<dir>/<box>/<UTC day>.jsonl.gz`: each record is one gzip member holding one JSON line, so the
 * file stays a valid gzip stream (`zcat`) however many are appended. Records are written one at a time.
 */
export class FileTrafficLog implements TrafficLog {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly dir: string) {}

  append(record: TrafficRecord): Promise<void> {
    const next = this.queue.then(async () => {
      const boxDir = join(this.dir, record.box === undefined ? ANONYMOUS : parseBoxName(record.box));
      await mkdir(boxDir, { recursive: true, mode: 0o700 });
      await appendFile(join(boxDir, `${record.time.slice(0, 10)}.jsonl.gz`), gzipSync(`${JSON.stringify(record)}\n`), { mode: 0o600 });
    });
    this.queue = next.catch(() => undefined);
    return next;
  }
}

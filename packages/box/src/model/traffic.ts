import { mkdir, open, readdir, stat, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { parseBoxName } from '../box/name';
import { MIB } from '../shared';

const gzipAsync = promisify(gzip);
const GIB = 1024 * MIB;

/** One request the model proxy sent upstream, and what came back, as the host saw them. */
export interface TrafficRecord {
  /** When the request arrived, ISO 8601 UTC. */
  time: string;
  /** The box whose token came with it; absent for an anonymous request (the legacy placeholder). */
  box?: string;
  method: string;
  path: string;
  /** Upstream's status; 0 when upstream failed before answering (the box got a 502). */
  status: number;
  /** The body as sent upstream (after the proxy's policy); absent for a request with none. */
  request?: string;
  /** The response body as upstream sent it, up to the proxy's cap. */
  response: string;
  responseTruncated: boolean;
  /** False when either side stopped before the response ended. */
  complete: boolean;
}

export interface TrafficLog {
  /** Whether a record of `box` (undefined: anonymous) for `day` would still be kept. */
  admits(box: string | undefined, day: string): Promise<boolean>;
  append(record: TrafficRecord): Promise<void>;
}

export interface FileTrafficLogOptions {
  /** What one box may add to the log in a UTC day, compressed (2 GiB unless given). */
  maxBytesPerBoxDay?: number;
  /** Below this much free space on the log's filesystem, nothing more is admitted (2 GiB unless given). */
  minFreeBytes?: number;
  freeBytes?: (dir: string) => Promise<number>;
}

// Not a valid box name, so no box's directory can take it.
const ANONYMOUS = '_anonymous';

async function freeBytesOf(dir: string): Promise<number> {
  const fs = await statfs(dir);
  return fs.bavail * fs.bsize;
}

/**
 * `<dir>/<box>/<UTC day>.<run>.jsonl.gz`: each record is one gzip member holding one JSON line, so
 * the files of a day read as one stream (`zcat <day>.*`). Each start of the proxy writes its own
 * file, and a failed write is cut back off, so a member left half written by a crash or a full disk
 * never hides the records behind it. Records are written one at a time.
 */
export class FileTrafficLog implements TrafficLog {
  private queue: Promise<unknown> = Promise.resolve();
  private readonly run = `${Date.now().toString(36)}-${process.pid}`;
  private readonly written = new Map<string, number>();
  private readonly maxBytesPerBoxDay: number;
  private readonly minFreeBytes: number;
  private readonly freeBytes: (dir: string) => Promise<number>;

  constructor(
    private readonly dir: string,
    opts: FileTrafficLogOptions = {},
  ) {
    this.maxBytesPerBoxDay = opts.maxBytesPerBoxDay ?? 2 * GIB;
    this.minFreeBytes = opts.minFreeBytes ?? 2 * GIB;
    this.freeBytes = opts.freeBytes ?? freeBytesOf;
  }

  async admits(box: string | undefined, day: string): Promise<boolean> {
    const boxDir = await this.boxDir(box);
    if ((await this.bytesOf(boxDir, day)) >= this.maxBytesPerBoxDay) return false;
    return (await this.freeBytes(this.dir)) >= this.minFreeBytes;
  }

  append(record: TrafficRecord): Promise<void> {
    const next = this.queue.then(async () => {
      const boxDir = await this.boxDir(record.box);
      const day = record.time.slice(0, 10);
      const before = await this.bytesOf(boxDir, day);
      const member = await gzipAsync(`${JSON.stringify(record)}\n`);
      const file = await open(join(boxDir, `${day}.${this.run}.jsonl.gz`), 'a', 0o600);
      try {
        const { size } = await file.stat();
        try {
          await file.write(member);
        } catch (error) {
          await file.truncate(size).catch(() => undefined);
          throw error;
        }
      } finally {
        await file.close();
      }
      this.written.set(`${boxDir}\0${day}`, before + member.length);
    });
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async boxDir(box: string | undefined): Promise<string> {
    const boxDir = join(this.dir, box === undefined ? ANONYMOUS : parseBoxName(box));
    await mkdir(boxDir, { recursive: true, mode: 0o700 });
    return boxDir;
  }

  /** What the box's files of `day` hold, read from disk once per run and counted after. */
  private async bytesOf(boxDir: string, day: string): Promise<number> {
    const key = `${boxDir}\0${day}`;
    const known = this.written.get(key);
    if (known !== undefined) return known;
    let total = 0;
    for (const name of await readdir(boxDir)) {
      if (name.startsWith(`${day}.`)) total += (await stat(join(boxDir, name))).size;
    }
    this.written.set(key, total);
    return total;
  }
}

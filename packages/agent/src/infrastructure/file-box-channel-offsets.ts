import { readFile } from 'node:fs/promises';
import type { BoxChannelOffsetsPort } from '../ports/box-channel-offsets-port';
import { atomicWrite } from './atomic-write';

// ~/.tarfa/box-channel.json: { "<box>": <offset> }. Loaded once and kept in memory; a missing or
// corrupt file starts empty, which only makes a box's reader start at the end of its log. Any other
// read error fails the call and is tried again on the next, so the file is never rewritten from
// an empty map it could not read.
// Writes go one after another: atomicWrite's temp name is per process, so two at once collide.
export class FileBoxChannelOffsets implements BoxChannelOffsetsPort {
  private loaded: Promise<Map<string, number>> | undefined;
  private writes: Promise<void> = Promise.resolve();

  constructor(private readonly path: string) {}

  async get(box: string): Promise<number | undefined> {
    return (await this.load()).get(box);
  }

  set(box: string, offset: number): Promise<void> {
    return this.change((offsets) => offsets.set(box, offset));
  }

  delete(box: string): Promise<void> {
    return this.change((offsets) => offsets.delete(box));
  }

  private change(apply: (offsets: Map<string, number>) => void): Promise<void> {
    const write = this.writes.then(async () => {
      const offsets = await this.load();
      apply(offsets);
      await atomicWrite(this.path, `${JSON.stringify(Object.fromEntries(offsets), null, 2)}\n`, 0o600);
    });
    this.writes = write.catch(() => {});
    return write;
  }

  private load(): Promise<Map<string, number>> {
    this.loaded ??= readFile(this.path, 'utf8').then(parse, (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return new Map<string, number>();
      this.loaded = undefined;
      throw err;
    });
    return this.loaded;
  }
}

function parse(raw: string): Map<string, number> {
  const offsets = new Map<string, number>();
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return offsets;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return offsets;
  for (const [box, offset] of Object.entries(value)) {
    if (typeof offset === 'number' && Number.isSafeInteger(offset) && offset >= 0) offsets.set(box, offset);
  }
  return offsets;
}

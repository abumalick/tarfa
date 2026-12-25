import { appendFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { parseBoxName } from '../box/name';
import type { BrokeredRequest } from './proxy';

/**
 * `<dir>/<box>.jsonl` (0600): one line per brokered GitHub request, in the order they were
 * answered. Writes are chained so lines never interleave; a failed write is reported, not thrown.
 */
export function githubLog(dir: string, now: () => Date, warn: (message: string) => void): (e: BrokeredRequest) => void {
  let queue = Promise.resolve();
  return (e) => {
    queue = queue
      .then(async () => {
        await mkdir(dir, { recursive: true, mode: 0o700 });
        await appendFile(join(dir, `${parseBoxName(e.box)}.jsonl`), `${JSON.stringify({ time: now().toISOString(), ...e })}\n`, { mode: 0o600 });
      })
      .catch((error: unknown) => warn(`GitHub log: ${error instanceof Error ? error.message : String(error)}`));
  };
}

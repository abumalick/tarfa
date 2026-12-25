import { link, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { printable } from '../git/transfer';
import type { Shell } from '../ports/shell';
import { MIB } from '../shared';
import type { BoxExec } from './boxes';
import { parseBoxName } from './name';

export const MAX_SESSIONS_BYTES = 256 * MIB;
// A gzip from the box can expand a thousandfold: the host check is bounded in time, its listing discarded.
const CHECK_TIMEOUT_MS = 120_000;
const NO_SESSIONS_EXIT = 3;
// GNU tar exits 1 when a file changed while it read it (the box's Claude Code may still be writing):
// made 0 in the box, so an exit 1 of docker exec itself (a stopped box) stays a failure.
const SAVE = `[ -e "$HOME/.claude/projects" ] || exit ${NO_SESSIONS_EXIT}\ntar -czf - -C "$HOME/.claude" projects\ns=$?\n[ $s -eq 1 ] && exit 0\nexit $s`;

function stamp(now: Date): string {
  return now.toISOString().replace(/\.\d+Z$/, 'Z').replaceAll(/[-:]/g, '');
}

/**
 * Copies the box's Claude Code transcripts (`~/.claude/projects`) out as one tar.gz in `dir`, never
 * extracted on the host: the box wrote it. Returns its path, or undefined when Claude Code never ran.
 */
export async function saveSessions(host: Shell, box: BoxExec, name: string, opts: { dir: string; now?: Date }): Promise<string | undefined> {
  const failed = "saving the box's Claude sessions failed";
  const out = await box.run(SAVE, undefined, { maxStdoutBytes: MAX_SESSIONS_BYTES, login: false }).catch((error: unknown) => {
    throw new Error(`${failed}: ${printable(error instanceof Error ? error.message : String(error))}`, { cause: error });
  });
  if (out.code === NO_SESSIONS_EXIT) return undefined;
  if (out.code !== 0) throw new Error(`${failed} (exit ${out.code}): ${printable(out.stderr.trim())}`);

  try {
    return await store(host, out.stdout, opts.dir, `${parseBoxName(name)}-${stamp(opts.now ?? new Date())}`);
  } catch (error) {
    throw new Error(`${failed}: ${printable(error instanceof Error ? error.message : String(error), 200)}`, { cause: error });
  }
}

async function store(host: Shell, archive: Buffer, dir: string, base: string): Promise<string> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const part = join(dir, `${base}.part`);
  await writeFile(part, archive, { mode: 0o600, flag: 'wx' });
  try {
    const check = await host.run('sh', ['-c', 'tar -tzf "$1" >/dev/null', 'sh', part], { timeoutMs: CHECK_TIMEOUT_MS });
    if (check.code !== 0) throw new Error(`the box sent an incomplete archive (${check.stderr.trim()})`);
    for (let n = 0; ; n++) {
      const file = join(dir, `${base}${n === 0 ? '' : `-${n}`}.tar.gz`);
      // A link, unlike a rename, never replaces a file already there.
      try {
        await link(part, file);
        return file;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    }
  } finally {
    await rm(part, { force: true });
  }
}

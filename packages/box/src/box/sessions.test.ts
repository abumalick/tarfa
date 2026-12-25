import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NodeShell } from '../infrastructure/node-shell';
import { shq, type BoxExec } from './boxes';
import { saveSessions } from './sessions';

let tmp: string;
let home: string;
let dir: string;
const saved = () => readdir(dir).catch(() => []);
const now = new Date('2026-12-25T10:11:12.345Z');

/** Stands in for a box: runs each command through bash with HOME at `home`, the agent's home. */
function localBox(): BoxExec & { cmds: string[] } {
  const cmds: string[] = [];
  const shell = new NodeShell();
  return {
    cmds,
    run: (cmd, input, opts) => {
      cmds.push(cmd);
      return shell.run('bash', ['-c', `export HOME=${shq(home)}\n${cmd}`], { input, maxStdoutBytes: opts?.maxStdoutBytes });
    },
  };
}

const answering = (reply: { code?: number; stdout?: Buffer; stderr?: string }): BoxExec => ({
  run: async () => ({ code: 0, stdout: Buffer.alloc(0), stderr: '', ...reply }),
});

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'box-sessions-'));
  home = join(tmp, 'home');
  dir = join(tmp, 'state', 'sessions');
  await mkdir(join(home, '.claude', 'projects', '-work'), { recursive: true });
});

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

describe('saveSessions', () => {
  it("keeps the box's Claude projects as a tar.gz named by box and UTC time, private to the user", async () => {
    await writeFile(join(home, '.claude', 'projects', '-work', 's1.jsonl'), '{"type":"user"}\n');
    await writeFile(join(home, '.claude', 'settings.json'), '{}');
    const file = await saveSessions(new NodeShell(), localBox(), 'feat-1', { dir, now });
    expect(file).toBe(join(dir, 'feat-1-20261225T101112Z.tar.gz'));
    expect(execFileSync('tar', ['-tzf', file!]).toString().split('\n').filter(Boolean).sort()).toEqual([
      'projects/',
      'projects/-work/',
      'projects/-work/s1.jsonl',
    ]);
    expect((await stat(file!)).mode & 0o777).toBe(0o600);
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
  });

  it('keeps a symlink as a link, never what it points at', async () => {
    await symlink('/etc/hostname', join(home, '.claude', 'projects', 'link'));
    const file = await saveSessions(new NodeShell(), localBox(), 'feat-1', { dir, now });
    const listing = execFileSync('tar', ['-tvzf', file!]).toString();
    expect(listing).toMatch(/^l.* projects\/link -> \/etc\/hostname$/m);
  });

  it('saves nothing for a box whose Claude Code never ran', async () => {
    await rm(join(home, '.claude', 'projects'), { recursive: true });
    expect(await saveSessions(new NodeShell(), localBox(), 'feat-1', { dir, now })).toBeUndefined();
    expect(await saved()).toEqual([]);
  });

  // Puts a tar first on the box's PATH that does the real tar's work, then exits with `code`.
  async function boxWithTarExiting(code: number): Promise<BoxExec> {
    const realTar = execFileSync('bash', ['-c', 'command -v tar']).toString().trim();
    const bin = join(tmp, 'bin');
    await mkdir(bin, { recursive: true });
    await writeFile(join(bin, 'tar'), `#!/bin/bash\n${shq(realTar)} "$@"\nexit ${code}\n`, { mode: 0o755 });
    return { run: (cmd, input, opts) => localBox().run(`export PATH=${shq(bin)}:$PATH\n${cmd}`, input, opts) };
  }

  it('accepts a transcript that changed while tar read it (tar exit 1)', async () => {
    await writeFile(join(home, '.claude', 'projects', '-work', 's1.jsonl'), '{}\n');
    expect(await saveSessions(new NodeShell(), await boxWithTarExiting(1), 'feat-1', { dir, now })).toBe(join(dir, 'feat-1-20261225T101112Z.tar.gz'));
  });

  it('refuses any other tar failure in the box', async () => {
    await expect(saveSessions(new NodeShell(), await boxWithTarExiting(2), 'feat-1', { dir, now })).rejects.toThrow(/^saving the box's Claude sessions failed \(exit 2\)/);
    expect(await saved()).toEqual([]);
  });

  it('refuses a box docker could not exec into, with what docker said', async () => {
    await expect(saveSessions(new NodeShell(), answering({ code: 1, stderr: 'Error response from daemon: container x is not running' }), 'feat-1', { dir, now })).rejects.toThrow(
      "saving the box's Claude sessions failed (exit 1): Error response from daemon: container x is not running",
    );
    expect(await saved()).toEqual([]);
  });

  it('refuses a failed tar and leaves no file', async () => {
    await expect(saveSessions(new NodeShell(), answering({ code: 2, stderr: 'tar: \x1b]52;c;eA==\x07 broken' }), 'feat-1', { dir, now })).rejects.toThrow(
      /^saving the box's Claude sessions failed \(exit 2\): tar: .*broken$/,
    );
    expect(await saved()).toEqual([]);
  });

  it('refuses an archive that is not a whole tar.gz, and leaves no file', async () => {
    const tgz = execFileSync('tar', ['-czf', '-', '-C', join(home, '.claude'), 'projects']);
    for (const stdout of [Buffer.from('not an archive'), tgz.subarray(0, tgz.length - 8)]) {
      await expect(saveSessions(new NodeShell(), answering({ stdout }), 'feat-1', { dir, now })).rejects.toThrow(
        /^saving the box's Claude sessions failed: the box sent an incomplete archive/,
      );
    }
    expect(await saved()).toEqual([]);
  });

  it('caps what it reads from the box', async () => {
    let cap: number | undefined;
    const box: BoxExec = { run: async (_cmd, _input, opts) => ((cap = opts?.maxStdoutBytes), { code: 2, stdout: Buffer.alloc(0), stderr: '' }) };
    await saveSessions(new NodeShell(), box, 'feat-1', { dir, now }).catch(() => undefined);
    expect(cap).toBe(256 * 1024 * 1024);
  });

  it('never overwrites an earlier save of a box with the same name', async () => {
    const first = await saveSessions(new NodeShell(), localBox(), 'feat-1', { dir, now });
    const second = await saveSessions(new NodeShell(), localBox(), 'feat-1', { dir, now });
    expect(second).not.toBe(first);
    expect((await readdir(dir)).sort()).toEqual(['feat-1-20261225T101112Z-1.tar.gz', 'feat-1-20261225T101112Z.tar.gz']);
  });

  it('runs a plain bash, so profile output cannot mix into the archive', async () => {
    let login: boolean | undefined;
    const box: BoxExec = { run: async (_cmd, _input, opts) => ((login = opts?.login), { code: 2, stdout: Buffer.alloc(0), stderr: '' }) };
    await saveSessions(new NodeShell(), box, 'feat-1', { dir, now }).catch(() => undefined);
    expect(login).toBe(false);
  });
});

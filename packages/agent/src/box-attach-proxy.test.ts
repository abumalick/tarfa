import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TmuxAdapter } from './infrastructure/tmux-adapter';
import { boxAttachProxyArgv } from './infrastructure/box-attach-proxy-argv';
import { boxAttachLoop } from './application/box-attach-loop';

// ISOLATION: every tmux call carries `-S <sandbox socket>`, which beats $TMUX, and the sandbox
// server loads only its own config (`set-clipboard on`, the setting that lets a pane's OSC 52
// write and read the host's paste buffers).
const exec = promisify(execFile);
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '.tmp');

let sandbox: string;
let socket: string;
let adapter: TmuxAdapter;
const t = (args: string[]) => exec('tmux', ['-S', socket, ...args]).then((r) => r.stdout.replace(/\n$/, ''));

async function until(check: () => Promise<boolean>, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('condition not reached');
    await new Promise((r) => setTimeout(r, 50));
  }
}
const read = (path: string) => readFile(path, 'utf8').catch(() => undefined);

async function script(name: string, lines: string[]): Promise<string> {
  const path = join(sandbox, name);
  await writeFile(path, ['#!/bin/bash', ...lines, ''].join('\n'));
  await chmod(path, 0o755);
  return path;
}

beforeAll(async () => {
  await mkdir(ROOT, { recursive: true });
  sandbox = await mkdtemp(join(ROOT, 'proxy-'));
  socket = join(sandbox, 's');
  const config = join(sandbox, 'tmux.conf');
  await writeFile(config, 'set -g set-clipboard on\n');
  const env = { ...process.env };
  delete env.TMUX;
  delete env.TMUX_PANE;
  adapter = new TmuxAdapter({ socket, config, env });
});

afterAll(async () => {
  if (socket?.startsWith(`${sandbox}/`)) await t(['kill-server']).catch(() => undefined);
  if (sandbox) await rm(sandbox, { recursive: true, force: true });
});

describe('box-attach-proxy', () => {
  it('passes output on without string sequences and exits with the command\'s code', async () => {
    const [node, ...args] = boxAttachProxyArgv();
    const run = await exec(node!, [...args, 'bash', '-c', "printf 'a\\033]52;c;eA==\\007b\\033Ptmux;\\033\\033]52;c;eA==\\007\\033\\\\c'; exit 7"]).then(
      () => ({ code: 0, stdout: '' }),
      (err: { code: number; stdout: string }) => err,
    );
    expect(run.code).toBe(7);
    expect(run.stdout).not.toContain('52;');
    expect(run.stdout).toMatch(/^ab.*c$/s);
  });

  // A box that writes the clipboard and then asks for it back: through the proxy, the host's
  // paste buffers stay as they were and no reply reaches the box; a plain pane gets both.
  it('keeps a box from writing or reading the host paste buffer, unlike a plain pane', async () => {
    // printf formats: a plain write and query, then the shapes that once slipped past the filter
    // (an ESC held over a CR, a doubled ESC).
    const plain = ['\\033]52;c;Ym94\\007', '\\033]52;c;?\\007'] as const;
    const bypass = ['\\033\\r]52;c;Ym94\\007', '\\033\\033]x\\007]52;c;?\\007'] as const;
    const asker = (out: string, [write, query]: readonly [string, string] = plain) =>
      script(`ask-${out}`, [
        `out='${join(sandbox, out)}'`,
        `printf '${write}'`,
        'sleep 0.3',
        'stty raw -echo',
        `printf '${query}'`,
        "IFS= read -r -t 2 -d $'\\a' reply",
        'stty sane',
        'printf \'%s\' "$reply" > "$out.reply"',
        'exec sleep 60',
      ]);
    await adapter.createSession({ name: 'perch-plain', cwd: sandbox, command: 'sleep 60' });
    await t(['set-buffer', '-b', 'host', 'host-secret']);
    const before = await t(['list-buffers', '-F', '#{buffer_name}=#{buffer_sample}']);

    await adapter.createSession({ name: 'perch-boxed', cwd: sandbox, command: boxAttachLoop(boxAttachProxyArgv(), [await asker('boxed')]), storedCommand: 'box', box: 'acme-1' });
    await until(async () => (await read(join(sandbox, 'boxed.reply'))) !== undefined);
    expect(await read(join(sandbox, 'boxed.reply'))).toBe('');
    expect(await t(['list-buffers', '-F', '#{buffer_name}=#{buffer_sample}'])).toBe(before);

    await adapter.createSession({ name: 'perch-bypass', cwd: sandbox, command: boxAttachLoop(boxAttachProxyArgv(), [await asker('bypass', bypass)]), storedCommand: 'box', box: 'acme-3' });
    await until(async () => (await read(join(sandbox, 'bypass.reply'))) !== undefined);
    expect(await read(join(sandbox, 'bypass.reply'))).toBe('');
    expect(await t(['list-buffers', '-F', '#{buffer_name}=#{buffer_sample}'])).toBe(before);

    await adapter.createSession({ name: 'perch-control', cwd: sandbox, command: await asker('control') });
    await until(async () => (await read(join(sandbox, 'control.reply'))) !== undefined);
    // Some tmux versions (3.6a) answer without the selection (`52;;`).
    expect(await read(join(sandbox, 'control.reply'))).toMatch(/52;c?;Ym94/);
    expect(await t(['show-buffer'])).toBe('box');
  }, 30_000);

  it('passes a resize of the pane on to the box', async () => {
    const sizes = join(sandbox, 'sizes');
    const watcher = await script('watch-size', [
      `trap 'stty size >> "${sizes}"' WINCH`,
      `stty size >> "${sizes}"`,
      'while :; do sleep 0.1; done',
    ]);
    await adapter.createSession({ name: 'perch-size', cwd: sandbox, command: boxAttachLoop(boxAttachProxyArgv(), [watcher]), storedCommand: 'box', box: 'acme-2' });
    await until(async () => (await read(sizes)) !== undefined);
    await t(['resize-window', '-t', '=perch-size:', '-x', '101', '-y', '31']);
    await until(async () => ((await read(sizes)) ?? '').includes('31 101'));
  }, 30_000);
});

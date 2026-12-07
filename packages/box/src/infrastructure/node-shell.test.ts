import { describe, expect, it } from 'vitest';
import { OutputLimitError } from '../ports/shell';
import { NodeShell } from './node-shell';

describe('NodeShell', () => {
  const shell = new NodeShell();

  it('passes input through and returns stdout as bytes', async () => {
    const bytes = Buffer.from([0, 1, 2, 255]);
    const result = await shell.run('cat', [], { input: bytes });
    expect(result.code).toBe(0);
    expect(result.stdout.equals(bytes)).toBe(true);
  });

  it('reports the exit code and stderr without throwing', async () => {
    const result = await shell.run('sh', ['-c', 'echo oops >&2; exit 3']);
    expect(result).toMatchObject({ code: 3, stderr: 'oops\n' });
  });

  it('kills a command that outlives its timeout', async () => {
    const result = await shell.run('sleep', ['10'], { timeoutMs: 100 });
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain('SIGTERM');
  });

  it('kills a command whose stdout passes the limit instead of buffering it', async () => {
    // `yes` never ends: only the limit stops it.
    const run = shell.run('yes', [], { maxStdoutBytes: 1024 * 1024 });
    await expect(run).rejects.toThrow(OutputLimitError);
    await expect(run).rejects.toMatchObject({ limit: 1024 * 1024 });
  });

  it('returns output that stays within the limit', async () => {
    const result = await shell.run('head', ['-c', '1000', '/dev/zero'], { maxStdoutBytes: 1000 });
    expect(result.stdout.length).toBe(1000);
  });

  it('keeps the first 64 KiB of stderr and drops the rest', async () => {
    const result = await shell.run('sh', ['-c', "head -c 1000000 /dev/zero | tr '\\0' x >&2; echo done"]);
    expect(result.stdout.toString()).toBe('done\n');
    expect(result.stderr.startsWith('x'.repeat(64 * 1024))).toBe(true);
    expect(result.stderr.slice(64 * 1024)).toBe(`\n[… ${1_000_000 - 64 * 1024} bytes dropped]`);
  });

  it('runs the command with the given environment only', async () => {
    const result = await shell.run('sh', ['-c', 'echo "$TARFA_BOX_A|${HOME-unset}"'], { env: { TARFA_BOX_A: 'x', PATH: process.env.PATH } });
    expect(result.stdout.toString()).toBe('x|unset\n');
  });

  it('runs the command in the given directory', async () => {
    const result = await shell.run('pwd', [], { cwd: '/' });
    expect(result.stdout.toString()).toBe('/\n');
  });

  it('rejects when the command does not exist', async () => {
    await expect(shell.run('tarfa-box-no-such-command', [])).rejects.toThrow(/ENOENT/);
  });
});

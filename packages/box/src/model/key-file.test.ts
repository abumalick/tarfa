import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readKeyFile } from './key-file';

describe('readKeyFile', () => {
  let dir: string;
  let key: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'box-key-'));
    key = join(dir, 'anthropic-key');
    writeFileSync(key, 'k-123\n', { mode: 0o600 });
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('reads a 0600 file its user owns', async () => {
    expect(await readKeyFile(key)).toBe('k-123\n');
  });

  it.each([0o644, 0o640, 0o604, 0o660])('refuses mode %o', async (mode) => {
    chmodSync(key, mode);
    await expect(readKeyFile(key)).rejects.toThrow('readable by its owner only (chmod 600)');
  });

  it("refuses a file someone else owns", async () => {
    await expect(readKeyFile(key, process.getuid!() + 1)).rejects.toThrow(/must be owned by uid/);
  });

  it('refuses a symlink, even to a good file', async () => {
    const link = join(dir, 'link');
    symlinkSync(key, link);
    await expect(readKeyFile(link)).rejects.toThrow(/ELOOP/);
  });

  it('refuses a directory', async () => {
    await expect(readKeyFile(dir)).rejects.toThrow(/regular file|EISDIR/);
  });
});

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG, loadConfig } from './config';

describe('loadConfig', () => {
  let dir: string;
  let path: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tarfa-box-config-'));
    path = join(dir, 'config.json');
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('gives the defaults when the file is missing', async () => {
    expect(await loadConfig(path)).toEqual({ dailyTokenCap: 2_000_000, sshPort: 47122 });
    expect(DEFAULT_CONFIG.dailyTokenCap).toBe(2_000_000);
  });

  it('overrides only the keys the file sets', async () => {
    await writeFile(path, JSON.stringify({ dailyTokenCap: 500, sshPort: 2222 }));
    expect(await loadConfig(path)).toEqual({ dailyTokenCap: 500, sshPort: 2222 });
  });

  it('ignores the proxy ports an older config still names (the proxies are on Unix sockets)', async () => {
    await writeFile(path, JSON.stringify({ egressPort: 47128, modelPort: 47180, sshPort: 2222 }));
    expect(await loadConfig(path)).toEqual({ dailyTokenCap: 2_000_000, sshPort: 2222 });
  });

  it('throws a clear error on malformed JSON', async () => {
    await writeFile(path, '{nope');
    await expect(loadConfig(path)).rejects.toThrow(`${path}: invalid JSON`);
  });

  it.each([
    ['[]', /expected a JSON object/],
    ['{"dailyTokenCap":"lots"}', /dailyTokenCap/],
    ['{"dailyTokenCap":-1}', /dailyTokenCap/],
    ['{"sshPort":70000}', /sshPort/],
    ['{"sshPort":1.5}', /sshPort/],
  ])('rejects %s', async (content, message) => {
    await writeFile(path, content);
    await expect(loadConfig(path)).rejects.toThrow(message);
  });
});

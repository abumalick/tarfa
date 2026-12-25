import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { boxOfToken, forgetBoxToken, newBoxToken, saveBoxToken } from './identity';

let tmp: string;
let dir: string;

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'box-identity-'));
  dir = join(tmp, 'tokens');
});

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

describe('box tokens', () => {
  it('names the box, then 32 random bytes', () => {
    const token = newBoxToken('feat-1');
    expect(token).toMatch(/^feat-1\.[0-9a-f]{64}$/);
    expect(newBoxToken('feat-1')).not.toBe(token);
  });

  it('keeps only its hash, private to the user, and finds the box by it', async () => {
    const token = newBoxToken('feat-1');
    await saveBoxToken(dir, 'feat-1', token);
    expect(await readFile(join(dir, 'feat-1'), 'utf8')).toBe(createHash('sha256').update(token).digest('hex'));
    expect((await stat(join(dir, 'feat-1'))).mode & 0o777).toBe(0o600);
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    expect(await boxOfToken(dir, token)).toBe('feat-1');
  });

  it('refuses a token that names another box than its own', async () => {
    const one = newBoxToken('feat-1');
    await saveBoxToken(dir, 'feat-1', one);
    await saveBoxToken(dir, 'feat-2', newBoxToken('feat-2'));
    expect(await boxOfToken(dir, `feat-2.${one.split('.')[1]}`)).toBeUndefined();
  });

  it('refuses a wrong secret, an unknown box, a forgotten box and malformed tokens', async () => {
    const token = newBoxToken('feat-1');
    await saveBoxToken(dir, 'feat-1', token);
    expect(await boxOfToken(dir, `feat-1.${'0'.repeat(64)}`)).toBeUndefined();
    expect(await boxOfToken(dir, newBoxToken('feat-9'))).toBeUndefined();
    for (const bad of ['', 'box-proxy', 'feat-1', 'feat-1.', '../tokens/feat-1.x', '.feat-1', `${token}\n`]) {
      expect(await boxOfToken(dir, bad)).toBeUndefined();
    }
    await forgetBoxToken(dir, 'feat-1');
    expect(await boxOfToken(dir, token)).toBeUndefined();
  });

  it('never reads a file a token names outside the dir', async () => {
    await writeFile(join(tmp, 'outside'), createHash('sha256').update('../outside.x').digest('hex'));
    expect(await boxOfToken(dir, '../outside.x')).toBeUndefined();
  });

  it('replaces the token of an earlier box of the same name', async () => {
    const old = newBoxToken('feat-1');
    await saveBoxToken(dir, 'feat-1', old);
    const fresh = newBoxToken('feat-1');
    await saveBoxToken(dir, 'feat-1', fresh);
    expect(await boxOfToken(dir, old)).toBeUndefined();
    expect(await boxOfToken(dir, fresh)).toBe('feat-1');
  });

  it('forgets a box that has no token without complaint', async () => {
    await forgetBoxToken(dir, 'feat-1');
  });
});

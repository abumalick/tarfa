import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { githubLog } from './github-log';

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'github-log-'));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('githubLog', () => {
  it('keeps each box its own file of brokered requests, in order and private to the user', async () => {
    const dir = join(root, 'github-log');
    const record = githubLog(dir, () => new Date('2026-12-25T10:00:00Z'), () => undefined);
    for (let i = 0; i < 20; i++) record({ box: 'feat-1', host: 'api.github.com', method: 'GET', path: `/user?n=${i}`, status: 200 });
    record({ box: 'feat-2', host: 'api.github.com', method: 'PUT', path: '/repos/acme-org/acme-app/pulls/1/merge', status: 403, denied: 'merging a pull request' });
    await vi.waitFor(async () => expect((await readFile(join(dir, 'feat-1.jsonl'), 'utf8')).trim().split('\n')).toHaveLength(20));
    const lines = (await readFile(join(dir, 'feat-1.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
    expect(lines.map((l) => l.path)).toEqual(Array.from({ length: 20 }, (_, i) => `/user?n=${i}`));
    expect(lines[0]).toEqual({ time: '2026-12-25T10:00:00.000Z', box: 'feat-1', host: 'api.github.com', method: 'GET', path: '/user?n=0', status: 200 });
    await vi.waitFor(async () => expect(JSON.parse(await readFile(join(dir, 'feat-2.jsonl'), 'utf8')).denied).toBe('merging a pull request'));
    expect((await stat(join(dir, 'feat-1.jsonl'))).mode & 0o777).toBe(0o600);
  });

  it('reports a failed write and keeps logging', async () => {
    const warned: string[] = [];
    const record = githubLog(join(root, 'missing', '\0bad'), () => new Date(), (w) => warned.push(w));
    record({ box: 'feat-1', host: 'api.github.com', method: 'GET', path: '/', status: 200 });
    await vi.waitFor(() => expect(warned).toHaveLength(1));
  });
});

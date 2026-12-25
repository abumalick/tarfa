import { gunzipSync } from 'node:zlib';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileTrafficLog, type TrafficRecord } from './traffic';

let dir: string;

const record = (over: Partial<TrafficRecord> = {}): TrafficRecord => ({
  time: '2026-12-25T10:11:12.000Z',
  box: 'feat-1',
  method: 'POST',
  path: '/v1/messages',
  status: 200,
  request: '{"messages":[{"role":"user","content":"hi"}]}',
  response: 'event: message_start\ndata: {}\n\n',
  responseTruncated: false,
  complete: true,
  ...over,
});

const lines = async (file: string) =>
  gunzipSync(await readFile(file))
    .toString('utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as TrafficRecord);

beforeEach(async () => {
  dir = join(await mkdtemp(join(tmpdir(), 'box-traffic-')), 'traffic');
});

afterEach(async () => {
  await rm(join(dir, '..'), { recursive: true, force: true });
});

describe('FileTrafficLog', () => {
  it('appends each record, whole, to its box and UTC day, private to the user', async () => {
    const log = new FileTrafficLog(dir);
    await log.append(record());
    await log.append(record({ time: '2026-12-25T23:59:59.000Z', path: '/v1/models', method: 'GET', request: undefined }));
    const file = join(dir, 'feat-1', '2026-12-25.jsonl.gz');
    expect(await lines(file)).toEqual([record(), record({ time: '2026-12-25T23:59:59.000Z', path: '/v1/models', method: 'GET', request: undefined })]);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    expect((await stat(join(dir, 'feat-1'))).mode & 0o777).toBe(0o700);
  });

  it('starts a new file each UTC day and keeps anonymous traffic apart, under a name no box can have', async () => {
    const log = new FileTrafficLog(dir);
    await log.append(record({ time: '2026-12-26T00:00:01.000Z' }));
    await log.append(record({ box: undefined }));
    expect(await readdir(join(dir, 'feat-1'))).toEqual(['2026-12-26.jsonl.gz']);
    expect(await lines(join(dir, '_anonymous', '2026-12-25.jsonl.gz'))).toEqual([record({ box: undefined })]);
  });

  it('keeps concurrent records whole, in the order they were handed in', async () => {
    const log = new FileTrafficLog(dir);
    const big = 'x'.repeat(4 * 1024 * 1024);
    await Promise.all(Array.from({ length: 8 }, (_, i) => log.append(record({ path: `/v1/messages/${i}`, request: big }))));
    const read = await lines(join(dir, 'feat-1', '2026-12-25.jsonl.gz'));
    expect(read.map((r) => r.path)).toEqual(Array.from({ length: 8 }, (_, i) => `/v1/messages/${i}`));
    expect(read.every((r) => r.request === big)).toBe(true);
  });

  it('fails when it cannot write, and still writes the next record once it can', async () => {
    await mkdir(dir, { mode: 0o700 });
    await chmod(dir, 0o500);
    const log = new FileTrafficLog(dir);
    await expect(log.append(record())).rejects.toThrow();
    await chmod(dir, 0o700);
    await log.append(record());
    expect(await lines(join(dir, 'feat-1', '2026-12-25.jsonl.gz'))).toHaveLength(1);
  });

  it('refuses a box name that could leave its dir', async () => {
    await expect(new FileTrafficLog(dir).append(record({ box: '../x' }))).rejects.toThrow('invalid box name');
  });
});

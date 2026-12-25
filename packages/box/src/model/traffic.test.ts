import { randomBytes } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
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

/** Every record of one box and day, across runs, as `zcat <day>.*` reads them. */
const lines = async (boxDir: string, day = '2026-12-25') => {
  const files = (await readdir(boxDir)).filter((n) => n.startsWith(`${day}.`)).sort();
  if (files.length === 0) return [];
  const parts = await Promise.all(files.map((n) => readFile(join(boxDir, n))));
  return gunzipSync(Buffer.concat(parts))
    .toString('utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as TrafficRecord);
};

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
    const [file] = await readdir(join(dir, 'feat-1'));
    expect(file).toMatch(/^2026-12-25\.[a-z0-9]+-\d+\.jsonl\.gz$/);
    expect(await lines(join(dir, 'feat-1'))).toEqual([record(), record({ time: '2026-12-25T23:59:59.000Z', path: '/v1/models', method: 'GET', request: undefined })]);
    expect((await stat(join(dir, 'feat-1', file!))).mode & 0o777).toBe(0o600);
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    expect((await stat(join(dir, 'feat-1'))).mode & 0o777).toBe(0o700);
  });

  it('starts a new file each UTC day and keeps anonymous traffic apart, under a name no box can have', async () => {
    const log = new FileTrafficLog(dir);
    await log.append(record({ time: '2026-12-26T00:00:01.000Z' }));
    await log.append(record({ box: undefined }));
    expect(await lines(join(dir, 'feat-1'), '2026-12-26')).toHaveLength(1);
    expect(await lines(join(dir, 'feat-1'))).toEqual([]);
    expect(await lines(join(dir, '_anonymous'))).toEqual([record({ box: undefined })]);
  });

  // The first record is the slowest to compress: without the queue the small ones would overtake it.
  it('keeps concurrent records whole, in the order they were handed in', async () => {
    const log = new FileTrafficLog(dir);
    const big = randomBytes(6 * 1024 * 1024).toString('base64');
    const requests = [big, ...Array.from({ length: 7 }, (_, i) => `small ${i}`)];
    await Promise.all(requests.map((request, i) => log.append(record({ path: `/v1/messages/${i}`, request }))));
    const read = await lines(join(dir, 'feat-1'));
    expect(read.map((r) => r.path)).toEqual(requests.map((_, i) => `/v1/messages/${i}`));
    expect(read.map((r) => r.request)).toEqual(requests);
  });

  it('reads every later record when an earlier run left a member half written', async () => {
    await mkdir(join(dir, 'feat-1'), { recursive: true });
    const whole = gzipSync('{"a":1}\n');
    await writeFile(join(dir, 'feat-1', '2026-12-25.aaaa-1.jsonl.gz'), whole.subarray(0, whole.length - 5));
    await new FileTrafficLog(dir).append(record());
    const files = (await readdir(join(dir, 'feat-1'))).filter((n) => !n.startsWith('2026-12-25.aaaa'));
    expect(gunzipSync(await readFile(join(dir, 'feat-1', files[0]!))).toString()).toBe(`${JSON.stringify(record())}\n`);
  });

  it("stops admitting a box once its day's files reach the budget, counting earlier runs, and only that box", async () => {
    const first = new FileTrafficLog(dir, { maxBytesPerBoxDay: 10_000, freeBytes: async () => Infinity });
    expect(await first.admits('feat-1', '2026-12-25')).toBe(true);
    await first.append(record({ request: randomBytes(12_000).toString('base64') }));
    expect(await first.admits('feat-1', '2026-12-25')).toBe(false);
    const restarted = new FileTrafficLog(dir, { maxBytesPerBoxDay: 10_000, freeBytes: async () => Infinity });
    expect(await restarted.admits('feat-1', '2026-12-25')).toBe(false);
    expect(await restarted.admits('feat-1', '2026-12-26')).toBe(true);
    expect(await restarted.admits('feat-2', '2026-12-25')).toBe(true);
    expect(await restarted.admits(undefined, '2026-12-25')).toBe(true);
  });

  it('admits nothing once the disk is nearly full', async () => {
    let free = 5_000;
    const log = new FileTrafficLog(dir, { minFreeBytes: 4_000, freeBytes: async () => free });
    expect(await log.admits('feat-1', '2026-12-25')).toBe(true);
    free = 3_999;
    expect(await log.admits('feat-1', '2026-12-25')).toBe(false);
  });

  it('measures free space on the real filesystem by default', async () => {
    expect(await new FileTrafficLog(dir, { minFreeBytes: 1 }).admits('feat-1', '2026-12-25')).toBe(true);
    expect(await new FileTrafficLog(dir, { minFreeBytes: Number.MAX_SAFE_INTEGER }).admits('feat-1', '2026-12-25')).toBe(false);
  });

  it('fails when it cannot write, and still writes the next record once it can', async () => {
    await mkdir(dir, { mode: 0o700 });
    await chmod(dir, 0o500);
    const log = new FileTrafficLog(dir);
    await expect(log.append(record())).rejects.toThrow();
    await chmod(dir, 0o700);
    await log.append(record());
    expect(await lines(join(dir, 'feat-1'))).toHaveLength(1);
  });

  it('refuses a box name that could leave its dir', async () => {
    await expect(new FileTrafficLog(dir).append(record({ box: '../x' }))).rejects.toThrow('invalid box name');
  });
});

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileBoxChannelOffsets } from './file-box-channel-offsets';

let dir: string;
let file: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'tarfa-box-offsets-'));
  file = join(dir, 'box-channel.json');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('FileBoxChannelOffsets', () => {
  it('round-trips and survives a missing or corrupt file as empty', async () => {
    expect(await new FileBoxChannelOffsets(file).get('acme-1')).toBeUndefined();

    const offsets = new FileBoxChannelOffsets(file);
    await offsets.set('acme-1', 120);
    await offsets.set('acme-2', 7);
    await offsets.delete('acme-2');
    const again = new FileBoxChannelOffsets(file);
    expect(await again.get('acme-1')).toBe(120);
    expect(await again.get('acme-2')).toBeUndefined();
    expect((await stat(file)).mode & 0o777).toBe(0o600);

    await writeFile(file, 'not json', 'utf8');
    expect(await new FileBoxChannelOffsets(file).get('acme-1')).toBeUndefined();
  });

  it('ignores entries that are not safe non-negative integers', async () => {
    await writeFile(file, JSON.stringify({ a: 5, b: -1, c: 1.5, d: 'x', e: 2 ** 60 }), 'utf8');
    const offsets = new FileBoxChannelOffsets(file);
    expect(await offsets.get('a')).toBe(5);
    for (const box of ['b', 'c', 'd', 'e']) expect(await offsets.get(box)).toBeUndefined();
  });

  it('keeps both of two writes made at once', async () => {
    const offsets = new FileBoxChannelOffsets(file);
    await Promise.all([offsets.set('acme-1', 1), offsets.set('acme-2', 2), offsets.set('acme-3', 3)]);
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ 'acme-1': 1, 'acme-2': 2, 'acme-3': 3 });
  });
});

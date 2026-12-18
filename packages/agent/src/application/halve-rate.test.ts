import { describe, expect, it } from 'vitest';
import { HalveRate } from './halve-rate';

const RATE = 48_000;
const tone = (hz: number, ms = 400) => {
  const pcm = Buffer.alloc((RATE / 1000) * ms * 2);
  for (let i = 0; i < pcm.length / 2; i++) pcm.writeInt16LE(Math.round(10_000 * Math.sin((2 * Math.PI * hz * i) / RATE)), i * 2);
  return pcm;
};
const inPieces = (pcm: Buffer, bytes: number) => {
  const filter = new HalveRate();
  const out: Buffer[] = [];
  for (let i = 0; i < pcm.length; i += bytes) out.push(Buffer.from(filter.push(pcm.subarray(i, i + bytes))));
  return Buffer.concat(out);
};
// Past the filter's warm-up, against the 10 000 of the tone that went in.
const levelDb = (pcm: Buffer) => {
  let sum = 0;
  let n = 0;
  for (let i = 400; i < pcm.length; i += 2, n++) sum += pcm.readInt16LE(i) ** 2;
  return 10 * Math.log10(Math.max(sum / n, 1e-3) / (10_000 ** 2 / 2));
};

describe('HalveRate', () => {
  it('halves the number of samples', () => {
    expect(inPieces(tone(1000), 3840).length).toBe(tone(1000).length / 2);
  });

  it('keeps the voice as loud as it was', () => {
    for (const hz of [200, 1000, 4000, 9000]) expect(Math.abs(levelDb(inPieces(tone(hz), 3840)))).toBeLessThan(0.5);
  });

  it('takes out what would fold back into the voice', () => {
    for (const hz of [15_000, 20_000]) expect(levelDb(inPieces(tone(hz), 3840))).toBeLessThan(-50);
  });

  it('leaves no seam between pieces', () => {
    expect(inPieces(tone(3000), 3840).equals(inPieces(tone(3000), tone(3000).length))).toBe(true);
  });

  it('keeps silence silent', () => {
    expect(inPieces(Buffer.alloc(7680), 3840).every((b) => b === 0)).toBe(true);
  });

  it('clips rather than wraps on a full-scale edge', () => {
    const edge = Buffer.alloc(800);
    for (let i = 0; i < 400; i++) edge.writeInt16LE(i < 200 ? -32_768 : 32_767, i * 2);
    const out = inPieces(edge, 800);
    for (let i = 240; i < out.length; i += 2) expect(out.readInt16LE(i)).toBeGreaterThan(0);
  });
});

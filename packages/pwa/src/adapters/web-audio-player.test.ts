import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebAudioPlayer } from './web-audio-player';

class FakeContext {
  static last: FakeContext;
  state: string = 'running';
  currentTime = 0;
  destination = {};
  starts: number[] = [];
  resume = vi.fn(async () => undefined);
  close = vi.fn(async () => undefined);
  constructor(readonly options?: { sampleRate?: number }) {
    FakeContext.last = this;
  }
  createBuffer(_channels: number, length: number, rate: number) {
    return { duration: length / rate, copyToChannel: () => undefined };
  }
  createBufferSource() {
    return { buffer: null, connect: () => undefined, start: (at: number) => void this.starts.push(at) };
  }
}

describe('WebAudioPlayer', () => {
  beforeEach(() => vi.stubGlobal('AudioContext', FakeContext));
  afterEach(() => vi.unstubAllGlobals());

  const frame = () => new Uint8Array(4800); // 100 ms at 24 kHz
  function open() {
    const player = new WebAudioPlayer();
    player.open();
    return { player, ctx: FakeContext.last };
  }
  const rounded = (ns: number[]) => ns.map((n) => Number(n.toFixed(2)));

  // At any other rate the browser converts each piece on its own, and the voice crackles at every seam.
  it('runs at the voice’s own rate', () => {
    expect(open().ctx.options).toEqual({ sampleRate: 24_000 });
  });

  it('plays pieces end to end, and starts a new phrase after a pause', () => {
    const { player, ctx } = open();
    ctx.currentTime = 1;
    player.play(frame());
    player.play(frame());
    ctx.currentTime = 5;
    player.play(frame());
    expect(rounded(ctx.starts)).toEqual([1.15, 1.25, 5.15]);
  });

  it('drops what it would play over a second late', () => {
    const { player, ctx } = open();
    ctx.currentTime = 1;
    for (let i = 0; i < 50; i++) player.play(frame());
    expect(ctx.starts.length).toBeLessThanOrEqual(11);
    ctx.currentTime = 2;
    const before = ctx.starts.length;
    player.play(frame());
    expect(ctx.starts).toHaveLength(before + 1);
  });

  it('drops speech while the phone has its sound suspended, asks for it back, and then plays at once', () => {
    const { player, ctx } = open();
    ctx.currentTime = 1;
    ctx.state = 'interrupted';
    ctx.resume.mockClear();
    for (let i = 0; i < 5; i++) player.play(frame());
    expect(ctx.starts).toEqual([]);
    expect(ctx.resume).toHaveBeenCalled();
    ctx.state = 'running';
    player.play(frame());
    expect(rounded(ctx.starts)).toEqual([1.15]);
  });
});

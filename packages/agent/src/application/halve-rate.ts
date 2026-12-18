// A half-band low-pass: what lies above the new rate's reach folds back into the voice otherwise.
const HALF = 31;
const TAPS = Array.from({ length: 2 * HALF + 1 }, (_, i) => {
  const n = i - HALF;
  const sinc = n === 0 ? 0.5 : Math.sin((Math.PI * n) / 2) / (Math.PI * n);
  const blackman = 0.42 + 0.5 * Math.cos((Math.PI * n) / (HALF + 1)) + 0.08 * Math.cos((2 * Math.PI * n) / (HALF + 1));
  return sinc * blackman;
});

// Halves the sample rate of a 16-bit mono stream, piece by piece. Each piece holds an even number
// of samples.
export class HalveRate {
  private past = new Int16Array(2 * HALF);

  push(pcm: Uint8Array): Uint8Array {
    const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
    const count = pcm.byteLength / 2;
    const samples = new Int16Array(this.past.length + count);
    samples.set(this.past);
    for (let i = 0; i < count; i++) samples[this.past.length + i] = view.getInt16(i * 2, true);
    const out = new DataView(new ArrayBuffer(count));
    for (let i = 0; i < count / 2; i++) {
      let sum = 0;
      for (let t = 0; t < TAPS.length; t++) sum += TAPS[t]! * samples[2 * i + t]!;
      out.setInt16(i * 2, Math.max(-32_768, Math.min(32_767, Math.round(sum))), true);
    }
    this.past = samples.slice(count);
    return new Uint8Array(out.buffer);
  }
}

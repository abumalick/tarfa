import { CALL_REPLY_RATE } from '@tarfa/contracts';
import { fromPcm16 } from '../core/pcm';
import type { PcmPlayer } from '../core/ports/pcm-player';

// How far ahead of the clock a phrase starts, so the next pieces arrive before they are due.
const LEAD_S = 0.15;
// Speech that would play later than this is dropped, as the agent does in the other direction.
const MAX_LAG_S = 1;

// Buffers scheduled end to end on Web Audio's clock. The agent leaves silence out, so after a
// pause the next piece is past due and starts a new phrase. No worklet: the CSP allows no module
// but the bundle's.
export class WebAudioPlayer implements PcmPlayer {
  private ctx: AudioContext | null = null;
  private next = 0;

  open(): void {
    this.close();
    // At the voice's own rate: at the device's, each piece is converted on its own and every seam
    // between two crackles.
    this.ctx = new AudioContext({ sampleRate: CALL_REPLY_RATE });
    this.next = 0;
    void this.ctx.resume().catch(() => undefined);
  }

  play(pcm: Uint8Array): void {
    const ctx = this.ctx;
    const samples = fromPcm16(pcm);
    if (!ctx || samples.length === 0) return;
    // Siri or a phone call suspends the context and stops its clock: what came meanwhile would all
    // play late, so it is dropped until the sound is back.
    if (ctx.state !== 'running') {
      void ctx.resume().catch(() => undefined);
      return;
    }
    if (this.next - ctx.currentTime > MAX_LAG_S) return;
    const buffer = ctx.createBuffer(1, samples.length, CALL_REPLY_RATE);
    buffer.copyToChannel(samples, 0);
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(ctx.destination);
    if (this.next < ctx.currentTime) this.next = ctx.currentTime + LEAD_S;
    source.start(this.next);
    this.next += buffer.duration;
  }

  close(): void {
    void this.ctx?.close();
    this.ctx = null;
  }
}

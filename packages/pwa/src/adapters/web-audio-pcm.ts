import { toPcm16 } from '../core/pcm';
import type { CallMic } from '../core/ports/pcm-source';
import { AUDIO_CONSTRAINTS } from './media-recorder-audio';
import { msg } from '../i18n.svelte';

// Chrome on Android names its call routes so, in English whatever the language, and lists them as
// microphones. Other browsers have no such entry. Off the loudspeaker, the first of the others wins.
const SPEAKER = 'Speakerphone';
const HEADSETS = ['Wired headset', 'USB audio', 'Bluetooth headset'];
const OTHERS = [...HEADSETS, 'Headset earpiece'];

// Microphone PCM from Web Audio, the same on WebKit and Blink (MediaRecorder's containers are
// not: Safari's MP4 cannot be decoded until it is finished). The context is created before
// the first await so it starts inside the tap that asked for it, which iOS requires.
// ScriptProcessorNode is deprecated but needs no worklet module, which the CSP would have to allow.
export class WebAudioPcm implements CallMic {
  private stopCapture: (() => void) | null = null;
  private swap: ((stream: MediaStream) => void) | null = null;
  // Bumped by every start and stop, so a start that a stop overtook releases what it opened.
  private generation = 0;

  async start(onPcm: (pcm: Uint8Array) => void): Promise<void> {
    this.stop();
    const generation = this.generation;
    const ctx = new AudioContext();
    let stream: MediaStream;
    try {
      void ctx.resume();
      stream = await navigator.mediaDevices.getUserMedia({ audio: AUDIO_CONSTRAINTS });
    } catch (e) {
      void ctx.close();
      throw e;
    }
    if (generation !== this.generation) {
      stream.getTracks().forEach((track) => track.stop());
      void ctx.close();
      throw new Error(msg().dictation.stopped);
    }
    let source = ctx.createMediaStreamSource(stream);
    const processor = ctx.createScriptProcessor(4096, 1, 1);
    processor.onaudioprocess = (e) => onPcm(toPcm16(e.inputBuffer.getChannelData(0), ctx.sampleRate));
    source.connect(processor);
    // A processor only runs while connected to the output; it writes nothing, so it is silent.
    processor.connect(ctx.destination);
    this.swap = (next) => {
      source.disconnect();
      stream.getTracks().forEach((track) => track.stop());
      stream = next;
      source = ctx.createMediaStreamSource(next);
      source.connect(processor);
    };
    this.stopCapture = () => {
      processor.onaudioprocess = null;
      source.disconnect();
      processor.disconnect();
      stream.getTracks().forEach((track) => track.stop());
      void ctx.close();
    };
  }

  async prefersSpeaker(): Promise<boolean | null> {
    const routes = await this.routes();
    if (!routes.has(SPEAKER) || !OTHERS.some((name) => routes.has(name))) return null;
    return !HEADSETS.some((name) => routes.has(name));
  }

  async useSpeaker(on: boolean): Promise<void> {
    const generation = this.generation;
    const routes = await this.routes();
    const deviceId = routes.get(on ? SPEAKER : (OTHERS.find((name) => routes.has(name)) ?? ''));
    if (!deviceId) throw new Error('no such audio route');
    // Opened before the old one closes: with no microphone left, Android leaves call mode and
    // forgets the route.
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { ...AUDIO_CONSTRAINTS, deviceId: { exact: deviceId } } });
    if (generation === this.generation && this.swap) return this.swap(stream);
    stream.getTracks().forEach((track) => track.stop());
    throw new Error('the call ended');
  }

  private async routes(): Promise<Map<string, string>> {
    const devices = await navigator.mediaDevices.enumerateDevices?.().catch(() => []);
    return new Map((devices ?? []).filter((d) => d.kind === 'audioinput').map((d) => [d.label, d.deviceId]));
  }

  stop(): void {
    this.generation++;
    this.stopCapture?.();
    this.stopCapture = null;
    this.swap = null;
  }
}

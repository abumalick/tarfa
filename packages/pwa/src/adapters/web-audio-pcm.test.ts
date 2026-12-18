import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebAudioPcm } from './web-audio-pcm';

type Stream = { id: string; stopped: boolean };
let routes: string[];
let opened: Stream[];
let heard: Stream | null;
let events: string[];

const node = { connect: () => undefined, disconnect: () => undefined };
class FakeContext {
  sampleRate = 48_000;
  destination = {};
  resume = async () => undefined;
  close = async () => undefined;
  createMediaStreamSource = (s: { of: Stream }) => ({ connect: () => void (heard = s.of), disconnect: () => undefined });
  createScriptProcessor = () => ({ ...node, onaudioprocess: null });
}

describe('WebAudioPcm routes', () => {
  beforeEach(() => {
    routes = ['Default', 'Speakerphone', 'Headset earpiece'];
    opened = [];
    events = [];
    heard = null;
    vi.stubGlobal('AudioContext', FakeContext);
    vi.stubGlobal('navigator', {
      mediaDevices: {
        enumerateDevices: async () => routes.map((label) => ({ kind: 'audioinput', label, deviceId: `id:${label}` })),
        getUserMedia: async ({ audio }: { audio: { deviceId?: { exact: string } } }) => {
          const stream: Stream = { id: audio.deviceId?.exact.replace(/^id:/, '') ?? 'default', stopped: false };
          opened.push(stream);
          events.push(`open ${stream.id}`);
          return { of: stream, getTracks: () => [{ stop: () => ((stream.stopped = true), events.push(`stop ${stream.id}`)) }] };
        },
      },
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('prefers the loudspeaker to an earpiece, not to a headset, and offers no choice without either', async () => {
    const mic = new WebAudioPcm();
    expect(await mic.prefersSpeaker()).toBe(true);
    routes = ['Default', 'Speakerphone', 'Headset earpiece', 'Bluetooth headset'];
    expect(await mic.prefersSpeaker()).toBe(false);
    routes = ['Default', 'Speakerphone'];
    expect(await mic.prefersSpeaker()).toBeNull();
    routes = ['MacBook Pro Microphone'];
    expect(await mic.prefersSpeaker()).toBeNull();
  });

  it('opens the new route before closing the old one, and listens on it', async () => {
    const mic = new WebAudioPcm();
    await mic.start(() => undefined);
    await mic.useSpeaker(true);
    expect(events).toEqual(['open default', 'open Speakerphone', 'stop default']);
    expect(heard!.id).toBe('Speakerphone');
    mic.stop();
    expect(opened.every((s) => s.stopped)).toBe(true);
  });

  it('goes back to the headset that is plugged in rather than the earpiece', async () => {
    routes = ['Speakerphone', 'Headset earpiece', 'Bluetooth headset'];
    const mic = new WebAudioPcm();
    await mic.start(() => undefined);
    await mic.useSpeaker(false);
    expect(heard!.id).toBe('Bluetooth headset');
  });

  it('leaves no microphone open when the call ends during the switch', async () => {
    const mic = new WebAudioPcm();
    await mic.start(() => undefined);
    const switching = mic.useSpeaker(true);
    mic.stop();
    await expect(switching).rejects.toThrow();
    expect(opened.every((s) => s.stopped)).toBe(true);
  });
});

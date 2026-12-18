// The microphone as a live stream of 16 kHz PCM blocks (see core/pcm.ts). `start` resolves
// once capture runs; blocks reach `onPcm` only after that. Faked in tests.
export interface PcmSource {
  start(onPcm: (pcm: Uint8Array) => void): Promise<void>;
  stop(): void;
}

// A call's microphone also decides where the other side is heard: Android routes both together.
export interface CallMic extends PcmSource {
  // Whether a call belongs on the loudspeaker (there is only an earpiece beside it) or not (a
  // headset is connected); null where the device offers no choice. Once started only.
  prefersSpeaker(): Promise<boolean | null>;
  useSpeaker(on: boolean): Promise<void>;
}

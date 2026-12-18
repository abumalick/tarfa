import type { VoiceStream } from './voice-stream-port';

export interface CallSpeaker {
  close(): void;
}

// Both ends of a voice call's audio on this machine. `openMic` is what Claude Code hears (16 kHz
// mono s16le PCM); `openSpeaker` hands over what it says, CALL_REPLY_RATE mono s16le PCM in frames
// of CALL_FRAME_MS, silence included. `onFail` fires once if the recording dies by itself.
export interface CallAudioPort {
  openMic(): VoiceStream;
  openSpeaker(onFrame: (pcm: Uint8Array) => void, onFail: (error: Error) => void): CallSpeaker;
}

export const CALL_FRAME_MS = 40;

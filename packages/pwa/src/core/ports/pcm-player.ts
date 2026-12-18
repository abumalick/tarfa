// Plays live 16-bit PCM as it arrives (Claude's voice in a call). `open` must run inside the tap
// that starts the call: iOS lets a page play sound only once it began to within a gesture.
export interface PcmPlayer {
  open(): void;
  play(pcm: Uint8Array): void;
  close(): void;
}

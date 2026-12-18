import { spawn } from 'node:child_process';
import { CALL_REPLY_RATE } from '@tarfa/contracts';
import { HalveRate } from '../application/halve-rate';
import { CALL_FRAME_MS, type CallAudioPort, type CallSpeaker } from '../ports/call-audio-port';
import type { VoiceStream } from '../ports/voice-stream-port';
import { AplayVoicePlayer, aplayArgs } from './aplay-voice-player';
import { childEnv } from './child-env';

// The rate Claude plays at. Asked for half of it, ALSA skips every other sample without a filter
// (its stock converter), and the voice turns metallic.
const RECORD_RATE = CALL_REPLY_RATE * 2;
const FRAME_BYTES = (RECORD_RATE * 2 * CALL_FRAME_MS) / 1000;
// ALSA's default buffer is half a second, and aplay starts only once it is full: both directions
// of a conversation would lag by it. In microseconds.
const BUFFER = ['-B', '200000', '-F', '40000'];

export const callMicArgs = (device: string) => [...BUFFER, ...aplayArgs(device)];
export const arecordArgs = (device: string) => [...BUFFER, '-q', '-D', device, '-t', 'raw', '-f', 'S16_LE', '-c', '1', '-r', String(RECORD_RATE), '-'];

export class AlsaCallAudio implements CallAudioPort {
  private readonly mic: AplayVoicePlayer;

  constructor(
    micDevice: string,
    speakerDevice: string,
    private readonly recorder: { command: string; args: string[] } = { command: 'arecord', args: arecordArgs(speakerDevice) },
  ) {
    this.mic = new AplayVoicePlayer('aplay', callMicArgs(micDevice));
  }

  openMic(): VoiceStream {
    return this.mic.open();
  }

  openSpeaker(onFrame: (pcm: Uint8Array) => void, onFail: (error: Error) => void): CallSpeaker {
    const child = spawn(this.recorder.command, this.recorder.args, { env: childEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    const halve = new HalveRate();
    let closed = false;
    let stderr = '';
    let rest: Buffer = Buffer.alloc(0);
    const fail = (why: string) => {
      if (closed) return;
      closed = true;
      onFail(new Error(`arecord: ${why}`));
    };
    child.stderr.on('data', (d: Buffer) => {
      stderr = (stderr + d.toString()).slice(-2000);
    });
    // Whole frames only: a pipe read can end inside a sample.
    child.stdout.on('data', (d: Buffer) => {
      rest = rest.length ? Buffer.concat([rest, d]) : d;
      while (!closed && rest.length >= FRAME_BYTES) {
        onFrame(halve.push(rest.subarray(0, FRAME_BYTES)));
        rest = rest.subarray(FRAME_BYTES);
      }
    });
    child.on('error', (e) => fail(e.message));
    child.on('close', (code, signal) => fail(stderr.split('\n').filter((l) => l.trim() && !l.includes('overrun')).at(-1)?.trim() ?? `exited with ${code ?? signal}`));
    return {
      close: () => {
        closed = true;
        child.kill('SIGKILL');
      },
    };
  }
}

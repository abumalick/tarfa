import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { HalveRate } from '../application/halve-rate';
import { AlsaCallAudio, arecordArgs, callMicArgs } from './alsa-call-audio';

describe('AlsaCallAudio', () => {
  it('records the reply at the rate Claude plays it and keeps both ALSA buffers short', () => {
    expect(arecordArgs('plughw:Loopback,1,1').join(' ')).toBe('-B 200000 -F 40000 -q -D plughw:Loopback,1,1 -t raw -f S16_LE -c 1 -r 48000 -');
    expect(callMicArgs('plughw:Loopback,0').join(' ')).toContain('-B 200000 -F 40000 -q -D plughw:Loopback,0 ');
  });

  const recording = (script: string) => new AlsaCallAudio('mic', 'speaker', { command: 'sh', args: ['-c', script] });

  it('hands over whole 40 ms frames, however the pipe splits them', async () => {
    const frames: number[] = [];
    const speaker = recording('head -c 1001 /dev/zero; sleep 0.1; head -c 7000 /dev/zero; exec sleep 30').openSpeaker((f) => void frames.push(f.byteLength), vi.fn());
    await vi.waitFor(() => expect(frames).toEqual([1920, 1920]), 3000);
    speaker.close();
  });

  it('filters the recording as one sound, not frame by frame', async () => {
    const file = join(tmpdir(), `call-tone-${process.pid}`);
    const tone = Buffer.alloc(3840 * 4);
    for (let i = 0; i < tone.length / 2; i++) tone.writeInt16LE(Math.round(9000 * Math.sin(i / 3)), i * 2);
    writeFileSync(file, tone);
    const frames: Uint8Array[] = [];
    const speaker = recording(`cat ${file}; exec sleep 30`).openSpeaker((f) => void frames.push(f), vi.fn());
    await vi.waitFor(() => expect(frames).toHaveLength(4), 3000);
    speaker.close();
    rmSync(file);
    expect(Buffer.concat(frames).equals(Buffer.from(new HalveRate().push(tone)))).toBe(true);
  });

  it('says why the recorder died, and nothing once closed', async () => {
    const failed = vi.fn();
    recording('echo "audio open error: Device or resource busy" >&2; exit 1').openSpeaker(vi.fn(), failed);
    await vi.waitFor(() => expect(failed).toHaveBeenCalledOnce(), 3000);
    expect(failed.mock.calls[0]![0].message).toBe('arecord: audio open error: Device or resource busy');
    const quiet = vi.fn();
    const pid = join(tmpdir(), `call-recorder-${process.pid}`);
    const speaker = recording(`echo $$ > ${pid}; exec sleep 30`).openSpeaker(vi.fn(), quiet);
    await vi.waitFor(() => expect(Number(readFileSync(pid, 'utf8'))).toBeGreaterThan(0), 3000);
    speaker.close();
    const alive = () => process.kill(Number(readFileSync(pid, 'utf8')), 0);
    await vi.waitFor(() => expect(alive).toThrow(), 3000);
    rmSync(pid);
    expect(quiet).not.toHaveBeenCalled();
  });
});

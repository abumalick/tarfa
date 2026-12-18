import { describe, expect, it, vi } from 'vitest';
import { CALL_ANSWER_MS, PhoneCall, type CallFailure, type CallView } from './phone-call';

const tick = () => new Promise((r) => setTimeout(r, 0));

function setup(micStart: () => Promise<void> = async () => undefined) {
  let hear!: (pcm: Uint8Array) => void;
  const mic = { start: vi.fn((on: typeof hear) => ((hear = on), micStart())), stop: vi.fn() };
  const player = { open: vi.fn(), play: vi.fn(), close: vi.fn() };
  const release = vi.fn(async () => undefined);
  const awake = vi.fn(async () => ({ release }));
  const sent: Array<{ type: string; data?: string }> = [];
  const views: Array<CallView | null> = [];
  const failures: CallFailure[] = [];
  const timers: Array<{ fn: () => void; ms: number; cancelled: boolean }> = [];
  let n = 0;
  const call = new PhoneCall({
    mic,
    player,
    send: (_machine, m) => void sent.push(m),
    startTimer: (fn, ms) => {
      const timer = { fn, ms, cancelled: false };
      timers.push(timer);
      return () => void (timer.cancelled = true);
    },
    keepAwake: awake,
    newId: () => `c${++n}`,
    now: () => 5000,
    onChange: (v) => void views.push(v),
    onFailure: (f) => void failures.push(f),
  });
  return { call, mic, player, release, awake, sent, views, failures, timers, hear: (...b: number[]) => hear(new Uint8Array(b)), view: () => views.at(-1) };
}

describe('PhoneCall', () => {
  it('opens the sound inside the tap, then calls, and talks only once Claude picked up', async () => {
    const c = setup();
    const starting = c.call.start('mac', 'w1');
    expect(c.player.open).toHaveBeenCalledOnce();
    expect(c.mic.start).toHaveBeenCalledOnce();
    await starting;
    expect(c.sent).toEqual([{ type: 'callStart', workspaceId: 'w1', id: 'c1' }]);
    c.hear(1, 2, 3);
    expect(c.sent).toHaveLength(1);
    c.call.started('mac', 'c1');
    expect(c.view()).toEqual({ state: 'on', muted: false, since: 5000 });
    expect(c.timers[0]).toMatchObject({ ms: CALL_ANSWER_MS, cancelled: true });
    c.hear(1, 2, 3);
    expect(c.sent.at(-1)).toEqual({ type: 'callAudio', id: 'c1', data: 'AQID' });
  });

  it('plays and acknowledges its own call’s audio only', async () => {
    const c = setup();
    await c.call.start('mac', 'w1');
    c.call.audio('mac', 'c0', 'AQI=');
    c.call.audio('other', 'c1', 'AQI=');
    expect(c.player.play).not.toHaveBeenCalled();
    c.call.audio('mac', 'c1', 'AQI=');
    expect(c.player.play).toHaveBeenCalledWith(new Uint8Array([1, 2]));
    expect(c.sent.at(-1)).toEqual({ type: 'callAck', id: 'c1' });
  });

  it('sends silence while muted, so the agent knows the phone is there', async () => {
    const c = setup();
    await c.call.start('mac', 'w1');
    c.call.started('mac', 'c1');
    c.call.toggleMute();
    c.hear(1, 2, 3);
    expect(c.sent.at(-1)).toEqual({ type: 'callAudio', id: 'c1', data: 'AAAA' });
    c.call.toggleMute();
    c.hear(1, 2, 3);
    expect(c.sent.at(-1)!.data).toBe('AQID');
  });

  it('hangs up: tells the agent and lets go of the microphone, the speaker and the screen', async () => {
    const c = setup();
    await c.call.start('mac', 'w1');
    c.call.hangUp();
    await tick();
    expect(c.sent.at(-1)).toEqual({ type: 'callEnd', id: 'c1' });
    expect(c.mic.stop).toHaveBeenCalledOnce();
    expect(c.player.close).toHaveBeenCalledOnce();
    expect(c.release).toHaveBeenCalledOnce();
    expect(c.view()).toBeNull();
    c.call.ended('mac', 'c1', 'late');
    expect(c.failures).toEqual([]);
  });

  it('places no call when hung up while the browser asks for the microphone', async () => {
    let allow!: () => void;
    const c = setup(() => new Promise((r) => (allow = r)));
    const starting = c.call.start('mac', 'w1');
    c.call.hangUp();
    allow();
    await starting;
    expect(c.sent.some((m) => m.type === 'callStart')).toBe(false);
    expect(c.view()).toBeNull();
  });

  it('says why a call failed', async () => {
    const denied = setup(async () => Promise.reject(new Error('NotAllowedError')));
    await denied.call.start('mac', 'w1');
    expect(denied.failures).toEqual([{ kind: 'microphone' }]);
    expect(denied.sent).toEqual([]);

    const refused = setup();
    await refused.call.start('mac', 'w1');
    refused.call.ended('mac', 'c1', 'busy');
    expect(refused.failures).toEqual([{ kind: 'agent', message: 'busy' }]);

    const silent = setup();
    await silent.call.start('mac', 'w1');
    silent.timers[0]!.fn();
    expect(silent.failures).toEqual([{ kind: 'no-answer' }]);
    expect(silent.sent.at(-1)).toEqual({ type: 'callEnd', id: 'c1' });

    const dropped = setup();
    await dropped.call.start('mac', 'w1');
    dropped.call.offline('other');
    expect(dropped.failures).toEqual([]);
    dropped.call.offline('mac');
    expect(dropped.failures).toEqual([{ kind: 'dropped' }]);
    expect(dropped.mic.stop).toHaveBeenCalled();
  });

  it('holds the screen again when the page is back in front, only during a call', async () => {
    const c = setup();
    c.call.visible();
    await c.call.start('mac', 'w1');
    expect(c.awake).toHaveBeenCalledTimes(1);
    c.call.visible();
    expect(c.awake).toHaveBeenCalledTimes(2);
    c.call.hangUp();
    await tick();
    expect(c.release).toHaveBeenCalledTimes(2);
  });

  it('keeps one call at a time, and can call again after it', async () => {
    const c = setup();
    await c.call.start('mac', 'w1');
    await c.call.start('mac', 'w2');
    expect(c.sent).toHaveLength(1);
    c.call.ended('mac', 'c1');
    expect(c.failures).toEqual([]);
    await c.call.start('mac', 'w2');
    expect(c.sent.at(-1)).toEqual({ type: 'callStart', workspaceId: 'w2', id: 'c2' });
  });
});

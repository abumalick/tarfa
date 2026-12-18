import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClaudeVoice } from './claude-voice';
import { MicSlot } from './mic-slot';
import { CALL_COMMAND, CONNECT_MS, GONE_MS, IDLE_MS, MAX_IN_FLIGHT, TRAILING_FRAMES, VoiceCall, callState, promptText } from './voice-call';

const RULE = '─'.repeat(40);
const CALL_LINE = '  ✔ Call · listening · ctrl+x m to mute · ctrl+x h to hang up';

// Claude Code's screen as a call sees it: a prompt that takes text, a stash, a call line.
class FakeClaude {
  prompt = '';
  stash: string | null = null;
  call = false;
  connecting = false;
  question = false;
  accepts = true;
  pressed: string[] = [];
  history = '';

  constructor(private readonly onEnter: (c: FakeClaude) => void = (c) => void (c.call = true)) {}

  screen = async () => {
    const footer = this.connecting ? '\n  … Call · connecting…' : this.call ? `\n${CALL_LINE}` : '';
    if (this.question) return `${RULE}\n  Tea or coffee?\n  ❯ 1. Tea\n    2. Coffee${footer}\n`;
    return `● earlier\n${this.history}\n${RULE}\n❯ ${this.prompt}\n${RULE}\n  ⏵⏵ auto mode on${footer}\n\n`;
  };
  text = async (text: string) => {
    if (!this.question) this.prompt += text;
  };
  keys = async (keys: string[]) => {
    this.pressed.push(keys.join(' '));
    if (keys[0] === 'C-x') {
      if (this.call || this.connecting) this.call = this.connecting = false;
      else this.prompt += 'h';
    } else if (keys[0] === 'C-s') {
      [this.stash, this.prompt] = [this.prompt, ''];
    } else if (keys[0] === 'BSpace') {
      if (!this.question) this.prompt = this.prompt.slice(0, -keys.length);
    } else if (keys[0] === 'Enter') {
      if (this.prompt !== CALL_COMMAND) throw new Error(`submitted ${this.prompt}`);
      this.prompt = this.stash ?? '';
      this.stash = null;
      if (this.accepts) this.onEnter(this);
    }
  };
}

const loud = () => new Uint8Array([0, 0, 0, 40]);
const quiet = () => new Uint8Array(4);

describe('reading Claude’s screen', () => {
  it('sees a call only in its line under the prompt', () => {
    const under = (line: string) => `${RULE}\n❯ \n${RULE}\n  auto mode\n${line}\n\n\n`;
    expect(callState(under(CALL_LINE))).toBe('on');
    expect(callState(under('  … Call · connecting…'))).toBe('connecting');
    expect(callState(`❯ /voice call\n  ⎿  Started a call with Claude.\n${under('')}`)).toBeNull();
    expect(callState(`${CALL_LINE}\n${'text\n'.repeat(10)}`)).toBeNull();
  });

  it('sees it on a phone’s narrow terminal, which cuts the line short', () => {
    expect(callState(`${RULE}\n❯ \n${RULE}\n  ⏵⏵ auto mode on\n  ✔ Call · listening\n`)).toBe('on');
    expect(callState(`${RULE}\n❯ \n${RULE}\n  ⏵⏵ auto mode on\n  ✔ Call · speaking\n`)).toBe('on');
  });

  it('reads the prompt box, several lines and all, and none behind a question', () => {
    expect(promptText(`${RULE}\n❯ one\n  two\n${RULE}\n  auto`)).toBe('one\n  two');
    expect(promptText(`${RULE}\n❯\u00a0\n${RULE}`)).toBe('');
    expect(promptText(`${RULE}\n  Tea?\n  ❯ 1. Tea`)).toBeNull();
    expect(promptText('no rules at all')).toBeNull();
  });
});

describe('VoiceCall', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function setup(claude = new FakeClaude(), others: FakeClaude[] = []) {
    const mic = { played: new Promise<void>(() => undefined), write: vi.fn(), end: vi.fn(), abort: vi.fn() };
    const speaker = { close: vi.fn() };
    let frame!: (pcm: Uint8Array) => void;
    let fail!: (e: Error) => void;
    const audio = {
      openMic: vi.fn(() => mic),
      openSpeaker: vi.fn((f: typeof frame, e: typeof fail) => {
        frame = f;
        fail = e;
        return speaker;
      }),
    };
    const slot = new MicSlot();
    const calls = new VoiceCall({ audio, slot });
    const events = { onStarted: vi.fn(), onAudio: vi.fn() };
    const start = () => calls.start(claude, async () => others, events);
    const session = start()!;
    let ended: string | null | undefined;
    void session.done.then((r) => (ended = r));
    return { claude, mic, speaker, audio, slot, start, session, events, frame: (p: Uint8Array) => frame(p), fail: (e: Error) => fail(e), ended: () => ended };
  }
  const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

  it('types the command, waits for the call and then opens the sound', async () => {
    const c = setup();
    expect(c.audio.openMic).not.toHaveBeenCalled();
    await pass(1000);
    expect(c.events.onStarted).toHaveBeenCalledOnce();
    c.session.write(loud());
    expect(c.mic.write).toHaveBeenCalledOnce();
  });

  it('keeps an unsent draft', async () => {
    const claude = new FakeClaude();
    claude.prompt = 'my draft';
    const c = setup(claude);
    await pass(3000);
    expect(c.events.onStarted).toHaveBeenCalledOnce();
    expect(claude.prompt).toBe('my draft');
  });

  it('never presses Enter on a question that opened meanwhile', async () => {
    const claude = new FakeClaude();
    claude.question = true;
    const c = setup(claude);
    await pass(5000);
    expect(claude.pressed).not.toContain('Enter');
    expect(c.ended()).toMatch(/prompt is not free/);
    expect(c.slot.take()).toBe(true);
  });

  it('does not answer a question that opens while it types', async () => {
    const claude = new FakeClaude();
    const type = claude.text;
    claude.text = async (text) => {
      await type(text);
      claude.question = true;
    };
    const c = setup(claude);
    await pass(5000);
    expect(claude.pressed).not.toContain('Enter');
    expect(c.ended()).toMatch(/prompt is not free/);
  });

  it('joins a call already running in the workspace instead of placing one', async () => {
    const claude = new FakeClaude();
    claude.call = true;
    const c = setup(claude);
    await pass(100);
    expect(c.events.onStarted).toHaveBeenCalledOnce();
    expect(claude.pressed).toEqual([]);
  });

  it('hangs up a call forgotten in another workspace first', async () => {
    const [forgotten, idle] = [new FakeClaude(), new FakeClaude()];
    forgotten.call = true;
    const c = setup(new FakeClaude(), [forgotten, idle]);
    await pass(3000);
    expect(forgotten.call).toBe(false);
    expect(idle.pressed).toEqual([]);
    expect(c.events.onStarted).toHaveBeenCalledOnce();
  });

  it('hangs Claude up at the end and only then frees the microphone', async () => {
    const c = setup();
    await pass(1000);
    c.session.end(null);
    expect(c.mic.abort).toHaveBeenCalledOnce();
    expect(c.speaker.close).toHaveBeenCalledOnce();
    expect(c.start()).toBeNull();
    await pass(5000);
    expect(c.ended()).toBeNull();
    expect(c.claude.call).toBe(false);
    expect(c.claude.prompt).toBe('');
    expect(c.start()).not.toBeNull();
  });

  it('hangs up a call that connects after the phone gave up', async () => {
    const claude = new FakeClaude((self) => {
      setTimeout(() => (self.connecting = true), 1500);
    });
    const c = setup(claude);
    await pass(500);
    c.session.end('The phone disconnected');
    await pass(6000);
    expect(claude.pressed).toContain('C-x h');
    expect(claude.connecting).toBe(false);
    expect(c.events.onStarted).not.toHaveBeenCalled();
  });

  it('waits while Claude connects, and hangs up a call that never gets through', async () => {
    const c = setup(new FakeClaude((self) => void (self.connecting = true)));
    await pass(CONNECT_MS - 1000);
    expect(c.events.onStarted).not.toHaveBeenCalled();
    expect(c.audio.openMic).not.toHaveBeenCalled();
    await pass(5000);
    expect(c.ended()).toMatch(/did not start/);
    expect(c.claude.connecting).toBe(false);
  });

  it('passes on what Claude said when the call does not start', async () => {
    const claude = new FakeClaude((self) => void (self.history = `❯ ${CALL_COMMAND}\n  ⎿  Voice mode needs a Claude.ai account.`));
    const c = setup(claude);
    await pass(CONNECT_MS + 2000);
    expect(c.ended()).toBe('Claude Code did not start the call: Voice mode needs a Claude.ai account.');
    await pass(4000);
    expect(claude.pressed).not.toContain('C-x h');
    expect(c.slot.take()).toBe(true);
  });

  it('ends soon after Claude hangs up, and frees the microphone with it', async () => {
    const c = setup();
    await pass(1000);
    c.claude.call = false;
    await pass(5000);
    expect(c.ended()).toBeNull();
    await pass(3000);
    expect(c.slot.take()).toBe(true);
    expect(c.claude.prompt).toBe('');
  });

  it('goes on while a dialog covers the prompt and the call line', async () => {
    const c = setup();
    await pass(1000);
    const alive = setInterval(() => c.session.write(quiet()), 1000);
    c.claude.question = true;
    c.claude.call = false;
    await pass(GONE_MS / 2);
    c.claude.call = true;
    await pass(GONE_MS);
    expect(c.ended()).toBeUndefined();
    clearInterval(alive);
  });

  it('presses the hang-up chord again when it did not land, and after a failed look at the pane', async () => {
    const c = setup();
    await pass(1000);
    const { keys, screen } = c.claude;
    let lost = 2;
    c.claude.keys = async (k) => (k[0] === 'C-x' && lost-- > 0 ? undefined : keys(k));
    let broken = 2;
    c.claude.screen = async () => {
      if (broken-- > 0) throw new Error('tmux: busy');
      return screen();
    };
    c.session.end(null);
    await pass(10_000);
    expect(c.claude.call).toBe(false);
    expect(c.slot.take()).toBe(true);
  });

  it('hangs up behind an open question without waiting for its answer, here and elsewhere', async () => {
    const c = setup();
    await pass(1000);
    c.claude.question = true;
    c.session.end(null);
    await pass(5000);
    expect(c.claude.call).toBe(false);
    expect(c.slot.take()).toBe(true);

    const asking = new FakeClaude();
    asking.call = asking.question = true;
    const d = setup(new FakeClaude(), [asking]);
    await pass(5000);
    expect(asking.call).toBe(false);
    expect(d.events.onStarted).toHaveBeenCalledOnce();
  });

  it('frees the microphone when the workspace is gone', async () => {
    const c = setup();
    await pass(1000);
    c.claude.screen = async () => Promise.reject(new Error("can't find session"));
    c.session.end(null);
    await pass(4000);
    expect(c.slot.take()).toBe(true);
  });

  it('ends when the phone stops sending audio, or the sound devices fail', async () => {
    const c = setup();
    await pass(1000);
    await pass(IDLE_MS);
    expect(c.ended()).toMatch(/stopped sending/);
    const d = setup();
    await pass(1000);
    d.fail(new Error('arecord: busy'));
    await pass(0);
    expect(d.ended()).toBe('arecord: busy');
    await pass(3000);
    expect(d.claude.call).toBe(false);
  });

  it('drops the phone’s audio once it would be heard late, and catches up', async () => {
    const c = setup();
    await pass(1000);
    const chunk = new Uint8Array(3200); // 100 ms
    for (let i = 0; i < 20; i++) c.session.write(chunk);
    expect(c.mic.write).toHaveBeenCalledTimes(5);
    await pass(1000);
    c.session.write(chunk);
    expect(c.mic.write).toHaveBeenCalledTimes(6);
  });

  it('sends what Claude says without the silence around it', async () => {
    const c = setup();
    await pass(1000);
    c.frame(quiet());
    expect(c.events.onAudio).not.toHaveBeenCalled();
    c.frame(loud());
    c.session.ack();
    for (let i = 0; i < 50; i++) {
      c.frame(quiet());
      c.session.ack();
    }
    expect(c.events.onAudio).toHaveBeenCalledTimes(TRAILING_FRAMES);
  });

  it('sends nothing more to a phone that stopped acknowledging, until it does', async () => {
    const c = setup();
    await pass(1000);
    for (let i = 0; i < 100; i++) c.frame(loud());
    expect(c.events.onAudio).toHaveBeenCalledTimes(MAX_IN_FLIGHT);
    c.session.ack();
    c.frame(loud());
    expect(c.events.onAudio).toHaveBeenCalledTimes(MAX_IN_FLIGHT + 1);
  });

  it('shares the microphone with dictation', async () => {
    const c = setup();
    const dictation = new ClaudeVoice({ player: { open: vi.fn(), available: async () => true }, settings: { read: async () => null } }, c.slot);
    await expect(dictation.start(vi.fn()).done).resolves.toMatch(/already in use/);
  });
});

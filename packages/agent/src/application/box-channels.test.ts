import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BoxChannelStream } from '../ports/box-backend-port';
import type { BoxChannelOffsetsPort } from '../ports/box-channel-offsets-port';
import { BoxChannels } from './box-channels';

class FakeStream implements BoxChannelStream {
  private dataCbs: Array<(chunk: Buffer) => void> = [];
  private endCbs: Array<() => void> = [];
  ended = false;
  stopped = false;
  paused = false;
  pauses = 0;
  resumes = 0;
  // Chunks emitted while paused wait here, as a paused pipe holds what the box writes.
  private held: string[] = [];

  onData(cb: (chunk: Buffer) => void): void {
    this.dataCbs.push(cb);
  }

  onEnd(cb: () => void): void {
    if (this.ended) cb();
    else this.endCbs.push(cb);
  }

  stop(): void {
    this.stopped = true;
    this.end();
  }

  pause(): void {
    this.paused = true;
    this.pauses++;
  }

  resume(): void {
    this.paused = false;
    this.resumes++;
    while (!this.paused && this.held.length > 0) this.deliver(this.held.shift()!);
  }

  emit(text: string): void {
    if (this.paused) this.held.push(text);
    else this.deliver(text);
  }

  private deliver(text: string): void {
    for (const cb of this.dataCbs) cb(Buffer.from(text));
  }

  end(): void {
    if (this.ended) return;
    this.ended = true;
    for (const cb of this.endCbs) cb();
  }
}

const start = (offset: number) => `${JSON.stringify({ k: 'start', offset })}\n`;
const hook = (event = 'Stop', claude: Record<string, unknown> = {}) => `${JSON.stringify({ k: 'hook', event, claude })}\n`;
const sendId = (n: number) => n.toString(16).padStart(16, '0');
const send = (n: number, to = 'parent-1', body = 'hello') => `${JSON.stringify({ k: 'send', id: sendId(n), to, body })}\n`;
const bytes = (text: string) => Buffer.byteLength(text);

function setup(options: { offsets?: Record<string, number>; installFails?: boolean } = {}) {
  const calls: string[] = [];
  const streams: Array<{ box: string; from: number | 'end'; stream: FakeStream }> = [];
  const replies: Array<{ box: string; id: string; result: string }> = [];
  const grants: Array<Record<string, unknown>> = [];
  const hooks: Array<{ session: string; event: string; claude: Record<string, unknown> }> = [];
  const sends: Array<{ session: string; box: string; to: string; body: string; savedAtDelivery: number | undefined }> = [];
  const logs: string[] = [];
  const saved = new Map<string, number>(Object.entries(options.offsets ?? {}));
  let installFails = options.installFails ?? false;
  let replyInto: (box: string, id: string, result: string) => Promise<void> = async (box, id, result) => {
    replies.push({ box, id, result });
  };
  let onSend: (session: string, req: { to: string; body: string }) => Promise<string> = async () => 'delivered';

  const offsets: BoxChannelOffsetsPort = {
    get: vi.fn(async (box: string) => saved.get(box)),
    set: vi.fn(async (box: string, n: number) => {
      calls.push(`set ${box} ${n}`);
      saved.set(box, n);
    }),
    delete: vi.fn(async (box: string) => {
      calls.push(`delete ${box}`);
      saved.delete(box);
    }),
  };
  const boxes = {
    installChannel: vi.fn(async (box: string) => {
      calls.push(`install ${box}`);
      if (installFails) throw new Error('ssh: no route');
    }),
    readChannel: vi.fn((box: string, from: number | 'end') => {
      calls.push(`read ${box} ${from}`);
      const stream = new FakeStream();
      streams.push({ box, from, stream });
      return stream;
    }),
    replyInto: vi.fn((box: string, id: string, result: string) => replyInto(box, id, result)),
  };
  const channels = new BoxChannels({
    boxes,
    offsets,
    onHook: (session, event, claude) => hooks.push({ session, event, claude }),
    onSend: (session, box, req) => {
      sends.push({ session, box, ...req, savedAtDelivery: saved.get('acme-1') });
      return onSend(session, req);
    },
    onGrant: async (session, box, req) => {
      grants.push({ session, box, ...req });
      return 'asked: waiting for the phone';
    },
    now: () => Date.now(),
    log: (line) => logs.push(line),
  });
  return {
    channels,
    boxes,
    offsets,
    calls,
    streams,
    replies,
    grants,
    hooks,
    sends,
    logs,
    saved,
    stream: (i = streams.length - 1) => streams[i]!.stream,
    setInstallFails: (fails: boolean) => {
      installFails = fails;
    },
    setReplyInto: (fn: typeof replyInto) => {
      replyInto = fn;
    },
    setOnSend: (fn: typeof onSend) => {
      onSend = fn;
    },
  };
}

const flush = () => vi.advanceTimersByTimeAsync(0);
const SESSION = { name: 'ws-1', box: 'acme-1' };

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('BoxChannels', () => {
  it('starts a box it has no offset for at the end', async () => {
    const t = setup();
    await t.channels.reconcile([SESSION]);
    await flush();
    expect(t.streams.map((s) => [s.box, s.from])).toEqual([['acme-1', 'end']]);
    t.channels.stop();
  });

  it('installs before reading', async () => {
    const t = setup({ offsets: { 'acme-1': 40 } });
    await t.channels.reconcile([SESSION]);
    await flush();
    expect(t.calls.slice(0, 2)).toEqual(['install acme-1', 'read acme-1 40']);
    t.channels.stop();
  });

  it('ignores sessions without a box', async () => {
    const t = setup();
    await t.channels.reconcile([{ name: 'plain-1' }]);
    await flush();
    expect(t.boxes.installChannel).not.toHaveBeenCalled();
    t.channels.stop();
  });

  it('a second reconcile does not start a second reader', async () => {
    const t = setup();
    await Promise.all([t.channels.reconcile([SESSION]), t.channels.reconcile([SESSION])]);
    await t.channels.reconcile([SESSION]);
    await flush();
    expect(t.boxes.installChannel).toHaveBeenCalledTimes(1);
    expect(t.boxes.readChannel).toHaveBeenCalledTimes(1);
    t.channels.stop();
  });

  it('resumes from the saved offset after a reconnect', async () => {
    const t = setup();
    await t.channels.reconcile([SESSION]);
    await flush();
    const line = hook();
    t.stream().emit(start(100) + line);
    t.stream().end();
    await flush();
    expect(t.saved.get('acme-1')).toBe(100 + bytes(line));
    await vi.advanceTimersByTimeAsync(5000);
    expect(t.streams.map((s) => s.from)).toEqual(['end', 100 + bytes(line)]);
    t.channels.stop();
  });

  it('saves nothing before the start line, and ignores lines before it', async () => {
    const t = setup();
    await t.channels.reconcile([SESSION]);
    await flush();
    t.stream().emit(hook() + send(1));
    await vi.advanceTimersByTimeAsync(2000);
    t.stream().end();
    await flush();
    expect(t.offsets.set).not.toHaveBeenCalled();
    expect(t.hooks).toEqual([]);
    expect(t.sends).toEqual([]);
    t.channels.stop();
  });

  it('saves the offset at most once a second while lines arrive', async () => {
    const t = setup();
    await t.channels.reconcile([SESSION]);
    await flush();
    const line = hook();
    t.stream().emit(start(0));
    for (let i = 0; i < 10; i++) {
      t.stream().emit(line);
      await vi.advanceTimersByTimeAsync(200);
    }
    expect(vi.mocked(t.offsets.set).mock.calls.length).toBeLessThanOrEqual(2);
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.saved.get('acme-1')).toBe(10 * bytes(line));
    t.channels.stop();
  });

  it('hands a hook line to onHook with the session name, not anything in the line', async () => {
    const t = setup();
    await t.channels.reconcile([SESSION]);
    await flush();
    t.stream().emit(start(0) + `${JSON.stringify({ k: 'hook', event: 'Stop', session: 'other-9', claude: { tool_name: 'Bash', cwd: '/etc' } })}\n`);
    expect(t.hooks).toEqual([{ session: 'ws-1', event: 'Stop', claude: { tool_name: 'Bash' } }]);
    t.channels.stop();
  });

  it('holds lines past 20 a second and handles them after the window, losing none', async () => {
    const t = setup();
    await t.channels.reconcile([SESSION]);
    await flush();
    // The start line counts too: 19 hooks fit in the first window.
    t.stream().emit(start(0) + hook().repeat(25));
    expect(t.hooks).toHaveLength(19);
    expect(t.stream().paused).toBe(true);
    t.stream().emit(hook().repeat(5));
    expect(t.hooks).toHaveLength(19);
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.hooks).toHaveLength(30);
    expect(t.stream().paused).toBe(false);
    t.stream().emit(hook());
    expect(t.hooks).toHaveLength(31);
    t.channels.stop();
  });

  it('a flood of lines is paused, handled at most 20 per window, and counts unreadable lines too', async () => {
    const t = setup();
    await t.channels.reconcile([SESSION]);
    await flush();
    const unreadable = 'not json\n';
    t.stream().emit(start(0) + (hook() + unreadable).repeat(100));
    expect(t.stream().pauses).toBeGreaterThan(0);
    const perWindow: number[] = [t.hooks.length];
    for (let w = 0; w < 12; w++) {
      const before = t.hooks.length;
      await vi.advanceTimersByTimeAsync(1000);
      perWindow.push(t.hooks.length - before);
    }
    expect(Math.max(...perWindow)).toBeLessThanOrEqual(10);
    expect(t.hooks).toHaveLength(100);
    t.channels.stop();
  });

  it('a stream ending while lines are held saves past the handled ones only and replays the rest', async () => {
    const t = setup();
    await t.channels.reconcile([SESSION]);
    await flush();
    const line = hook();
    t.stream().emit(start(0) + line.repeat(25));
    expect(t.hooks).toHaveLength(19);
    t.stream().end();
    await flush();
    expect(t.saved.get('acme-1')).toBe(19 * bytes(line));
    await vi.advanceTimersByTimeAsync(5000);
    expect(t.streams.map((s) => s.from)).toEqual(['end', 19 * bytes(line)]);
    expect(t.hooks).toHaveLength(19);
    t.channels.stop();
  });

  it('a grant request goes to onGrant, and its answer into the box', async () => {
    const t = setup();
    await t.channels.reconcile([SESSION]);
    await flush();
    t.stream().emit(start(0) + `${JSON.stringify({ k: 'grant', id: sendId(1), grant: 'prod-read', minutes: 10, reason: 'one row' })}\n`);
    await flush();
    expect(t.grants).toEqual([{ session: 'ws-1', box: 'acme-1', grant: 'prod-read', minutes: 10, reason: 'one row' }]);
    expect(t.replies).toEqual([{ box: 'acme-1', id: sendId(1), result: 'asked: waiting for the phone' }]);
    t.channels.stop();
  });

  it('a send is answered into the box with onSend\'s result', async () => {
    const t = setup();
    t.setOnSend(async () => 'refused: not your parent');
    await t.channels.reconcile([SESSION]);
    await flush();
    t.stream().emit(start(0) + send(1, 'parent-1', 'hi there'));
    await flush();
    expect(t.sends).toEqual([{ session: 'ws-1', box: 'acme-1', to: 'parent-1', body: 'hi there', savedAtDelivery: expect.any(Number) }]);
    expect(t.replies).toEqual([{ box: 'acme-1', id: sendId(1), result: 'refused: not your parent' }]);
    t.channels.stop();
  });

  it('saves the offset past a send before delivering it', async () => {
    const t = setup();
    await t.channels.reconcile([SESSION]);
    await flush();
    const first = send(1);
    const second = hook();
    t.stream().emit(start(50) + first + second);
    await flush();
    expect(t.sends[0]!.savedAtDelivery).toBe(50 + bytes(first));
    t.channels.stop();
  });

  it('a pending send holds back the periodic save', async () => {
    const t = setup();
    let release!: (r: string) => void;
    t.setOnSend(() => new Promise((resolve) => (release = resolve)));
    await t.channels.reconcile([SESSION]);
    await flush();
    const h = hook();
    const s1 = send(1);
    const s2 = send(2);
    t.stream().emit(start(0) + h + s1 + s2 + h);
    await vi.advanceTimersByTimeAsync(1500);
    // s1 is past (saved before delivery); s2 waits behind it and must not be skipped on restart.
    expect(t.saved.get('acme-1')).toBe(bytes(h + s1));
    release('delivered');
    await flush();
    release('delivered');
    await vi.advanceTimersByTimeAsync(1500);
    expect(t.saved.get('acme-1')).toBe(bytes(h + s1 + s2 + h));
    t.channels.stop();
  });

  it('does not deliver a send whose offset could not be saved', async () => {
    const t = setup();
    vi.mocked(t.offsets.set).mockRejectedValue(new Error('disk full'));
    await t.channels.reconcile([SESSION]);
    await flush();
    t.stream().emit(start(0) + send(1));
    await flush();
    expect(t.sends).toEqual([]);
    expect(t.replies).toEqual([{ box: 'acme-1', id: sendId(1), result: 'refused: agent error' }]);
    t.channels.stop();
  });

  it('answers a send whose delivery throws with a refusal and keeps going', async () => {
    const t = setup();
    let n = 0;
    t.setOnSend(async () => {
      if (n++ === 0) throw new Error('boom');
      return 'delivered';
    });
    await t.channels.reconcile([SESSION]);
    await flush();
    t.stream().emit(start(0) + send(1) + send(2));
    await flush();
    expect(t.replies.map((r) => r.result)).toEqual(['refused: delivery failed', 'delivered']);
    t.channels.stop();
  });

  it('refuses a send the host does not deliver in 30 s and moves on', async () => {
    const t = setup();
    let n = 0;
    t.setOnSend(() => (n++ === 0 ? new Promise(() => {}) : Promise.resolve('delivered')));
    await t.channels.reconcile([SESSION]);
    await flush();
    t.stream().emit(start(0) + send(1) + send(2));
    await vi.advanceTimersByTimeAsync(29_999);
    expect(t.replies).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.replies.map((r) => r.result)).toEqual(['refused: the host did not deliver in time', 'delivered']);
    t.channels.stop();
  });

  it('retries when the saved offset cannot be read', async () => {
    const t = setup();
    vi.mocked(t.offsets.get).mockRejectedValueOnce(new Error('EACCES'));
    await t.channels.reconcile([SESSION]);
    await flush();
    expect(t.boxes.readChannel).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5000);
    expect(t.boxes.readChannel).toHaveBeenCalledTimes(1);
    t.channels.stop();
  });

  it('a throw while handling a line never escapes into the stream', async () => {
    const t = setup();
    await t.channels.reconcile([SESSION]);
    await flush();
    t.stream().emit(start(0));
    vi.spyOn(Date, 'now').mockImplementationOnce(() => {
      throw new Error('clock');
    });
    expect(() => t.stream().emit(hook())).not.toThrow();
    // The line the throw interrupted is still held, and handled with the next one.
    t.stream().emit(hook());
    expect(t.hooks).toHaveLength(2);
    await flush();
    t.channels.stop();
  });

  it('answers a repeated send id once', async () => {
    const t = setup();
    let release!: (r: string) => void;
    t.setOnSend(() => new Promise((resolve) => (release = resolve)));
    await t.channels.reconcile([SESSION]);
    await flush();
    t.stream().emit(start(0) + send(1) + send(1));
    await flush();
    release('delivered');
    await flush();
    t.stream().emit(send(1));
    await flush();
    expect(t.sends).toHaveLength(1);
    expect(t.replies).toEqual([{ box: 'acme-1', id: sendId(1), result: 'delivered' }]);
    t.channels.stop();
  });

  it('refuses the seventh send in a minute', async () => {
    const t = setup();
    await t.channels.reconcile([SESSION]);
    await flush();
    t.stream().emit(start(0) + [1, 2, 3, 4, 5, 6, 7].map((n) => send(n)).join(''));
    await flush();
    expect(t.sends).toHaveLength(6);
    expect(t.replies.find((r) => r.id === sendId(7))?.result).toBe('refused: rate limited');
    await vi.advanceTimersByTimeAsync(60_000);
    t.stream().emit(send(8));
    await flush();
    expect(t.sends).toHaveLength(7);
    t.channels.stop();
  });

  it('answers a bad send with its reason', async () => {
    const t = setup();
    await t.channels.reconcile([SESSION]);
    await flush();
    t.stream().emit(start(0) + send(1, 'Not A Workspace!'));
    await flush();
    expect(t.sends).toEqual([]);
    expect(t.replies).toEqual([{ box: 'acme-1', id: sendId(1), result: 'refused: bad destination' }]);
    t.channels.stop();
  });

  it('10 000 send lines cause at most 5 replyInto calls in flight or queued', async () => {
    const t = setup();
    t.setOnSend(() => new Promise(() => {}));
    const pending: Array<() => void> = [];
    t.setReplyInto(() => new Promise<void>((resolve) => pending.push(resolve)));
    await t.channels.reconcile([SESSION]);
    await flush();
    let lines = start(0);
    for (let n = 1; n <= 10_000; n++) lines += send(n);
    t.stream().emit(lines);
    await flush();
    // One call in flight; the rest wait in a queue that holds at most 4, window after window.
    for (let w = 0; w < 10; w++) {
      expect(t.boxes.replyInto).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(t.boxes.replyInto).toHaveBeenCalledTimes(1);
    expect(t.stream().paused).toBe(true);
    while (pending.length > 0) {
      pending.shift()!();
      await flush();
    }
    expect(t.boxes.replyInto).toHaveBeenCalledTimes(5);
    t.channels.stop();
  });

  it('a reply that fails is logged and the queue moves on', async () => {
    const t = setup();
    t.setReplyInto(async () => {
      throw new Error('write failed');
    });
    await t.channels.reconcile([SESSION]);
    await flush();
    t.stream().emit(start(0) + send(1, 'BAD') + send(2, 'BAD'));
    await flush();
    expect(t.boxes.replyInto).toHaveBeenCalledTimes(2);
    expect(t.logs.some((l) => l.includes('acme-1'))).toBe(true);
    t.channels.stop();
  });

  it('stops the reader and forgets the offset when the session goes', async () => {
    const t = setup();
    await t.channels.reconcile([SESSION]);
    await flush();
    t.stream().emit(start(0) + hook());
    await t.channels.reconcile([]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.stream().stopped).toBe(true);
    expect(t.saved.has('acme-1')).toBe(false);
    expect(t.calls.at(-1)).toBe('delete acme-1');
    expect(t.boxes.readChannel).toHaveBeenCalledTimes(1);
  });

  it('retries after the stream ends while the session lives, not after it is gone', async () => {
    const t = setup();
    await t.channels.reconcile([SESSION]);
    await flush();
    t.stream().end();
    await vi.advanceTimersByTimeAsync(4999);
    expect(t.boxes.readChannel).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.boxes.readChannel).toHaveBeenCalledTimes(2);

    t.stream().end();
    await flush();
    await t.channels.reconcile([]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.boxes.readChannel).toHaveBeenCalledTimes(2);
  });

  it('retries a failed install while the session lives', async () => {
    const t = setup({ installFails: true });
    await t.channels.reconcile([SESSION]);
    await flush();
    expect(t.boxes.readChannel).not.toHaveBeenCalled();
    t.setInstallFails(false);
    await vi.advanceTimersByTimeAsync(5000);
    expect(t.boxes.installChannel).toHaveBeenCalledTimes(2);
    expect(t.boxes.readChannel).toHaveBeenCalledTimes(1);
    t.channels.stop();
  });

  it('stop() ends every reader and leaves no timer behind', async () => {
    const t = setup();
    await t.channels.reconcile([SESSION, { name: 'ws-2', box: 'acme-2' }]);
    await flush();
    t.stream(0).emit(start(0) + hook());
    t.channels.stop();
    expect(t.streams.every((s) => s.stream.stopped)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.boxes.readChannel).toHaveBeenCalledTimes(2);
  });
});

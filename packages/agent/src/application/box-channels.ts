import { printable } from '@tarfa/box/transfer';
import type { BoxBackend, BoxChannelStream } from '../ports/box-backend-port';
import type { BoxChannelOffsetsPort } from '../ports/box-channel-offsets-port';
import { BoxLineSplitter, BoxRate, parseBoxChannelLine, type BoxChannelEvent } from './box-channel-lines';

export interface BoxChannelsDeps {
  boxes: Pick<BoxBackend, 'installChannel' | 'readChannel' | 'replyInto'>;
  offsets: BoxChannelOffsetsPort;
  onHook(session: string, event: string, claude: Record<string, unknown>): void;
  /** `box` is the box whose channel carried the send. Resolves to `delivered` or `refused: <reason>`. */
  onSend(session: string, box: string, req: { to: string; body: string }): Promise<string>;
  /** A grant the box asked for. Resolves to `asked: <what happens next>` or `refused: <reason>`. */
  onGrant?(session: string, box: string, req: { grant: string; minutes?: number; reason: string }): Promise<string>;
  now(): number;
  log(line: string): void;
  retryMs?: number;
  sendTimeoutMs?: number;
}

const SAVE_EVERY_MS = 1000;
const LOG_EVERY_MS = 10_000;
const MAX_PENDING_REFUSALS = 4;
const REMEMBERED_SEND_IDS = 100;
const ERROR_CHARS = 200;
export const SEND_TIMEOUT_MS = 30_000;
const LINES_PER_WINDOW = 20;
const LINE_WINDOW_MS = 1000;

/** One reader per boxed workspace, each tailing its box's channel. */
export class BoxChannels {
  private readonly readers = new Map<string, BoxReader>();

  constructor(private readonly deps: BoxChannelsDeps) {}

  async reconcile(sessions: Array<{ name: string; box?: string }>): Promise<void> {
    const wanted = new Map<string, string>();
    for (const { name, box } of sessions) if (box !== undefined) wanted.set(name, box);
    const gone: BoxReader[] = [];
    for (const [name, reader] of this.readers) {
      if (wanted.get(name) === reader.box) continue;
      this.readers.delete(name);
      reader.stop();
      gone.push(reader);
    }
    for (const [name, box] of wanted) {
      if (this.readers.has(name)) continue;
      const reader = new BoxReader(name, box, this.deps);
      this.readers.set(name, reader);
      reader.start();
    }
    const inUse = new Set([...this.readers.values()].map((r) => r.box));
    await Promise.all(gone.filter((r) => !inUse.has(r.box)).map((r) => r.forget()));
  }

  stop(): void {
    for (const reader of this.readers.values()) reader.stop();
    this.readers.clear();
  }
}

class BoxReader {
  private stopped = false;
  private stream: BoxChannelStream | undefined;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private resumeTimer: ReturnType<typeof setTimeout> | undefined;
  // Lines split off the stream and not yet handled, each with the splitter's offset past it. A
  // stream is paused while any wait, so they come from one chunk at most.
  private held: Array<{ line: string; consumed: number }> = [];
  private paused = false;
  // A file offset is base + splitter.consumed, once the start line has fixed base (ruling P2).
  private base: number | undefined;
  private saveTimer: ReturnType<typeof setTimeout> | undefined;
  // Offsets in the box's event log: past the last line handled, and the start of each accepted
  // send not yet saved past. A save never goes beyond the oldest of those sends.
  private handled: number | undefined;
  private readonly sendStarts: number[] = [];
  private lastSaved = -1;
  private saves: Promise<void> = Promise.resolve();
  private deliveries: Promise<void> = Promise.resolve();
  // Ids accepted and not yet answered, plus the last REMEMBERED_SEND_IDS answered.
  private readonly seen = new Set<string>();
  private readonly answered: string[] = [];
  private readonly replies: Array<{ id: string; result: string; refusal: boolean }> = [];
  private replying = false;
  private readonly lineRate: BoxRate;
  private readonly sendRate: BoxRate;
  private readonly logRate: BoxRate;

  constructor(
    readonly session: string,
    readonly box: string,
    private readonly deps: BoxChannelsDeps,
  ) {
    this.lineRate = new BoxRate(LINES_PER_WINDOW, LINE_WINDOW_MS, deps.now);
    this.sendRate = new BoxRate(6, 60_000, deps.now);
    this.logRate = new BoxRate(1, LOG_EVERY_MS, deps.now);
  }

  start(): void {
    void this.run();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.retryTimer);
    clearTimeout(this.saveTimer);
    this.release();
    this.replies.length = 0;
    const stream = this.stream;
    this.stream = undefined;
    stream?.stop();
  }

  /** After stop: waits for a save under way, then deletes the box's offset. */
  async forget(): Promise<void> {
    await this.saves;
    try {
      await this.deps.offsets.delete(this.box);
    } catch {
      this.deps.log(`box channel ${this.box}: could not forget its offset`);
    }
  }

  private async run(): Promise<void> {
    if (this.stopped) return;
    let stream: BoxChannelStream;
    try {
      await this.deps.boxes.installChannel(this.box);
      if (this.stopped) return;
      const from = await this.deps.offsets.get(this.box);
      if (this.stopped) return;
      stream = this.deps.boxes.readChannel(this.box, from ?? 'end');
    } catch (err) {
      this.note(`could not start: ${printable(err instanceof Error ? err.message : String(err), ERROR_CHARS)}`);
      this.retry();
      return;
    }
    this.stream = stream;
    this.base = undefined;
    const splitter = new BoxLineSplitter((line) => this.held.push({ line, consumed: splitter.consumed }));
    stream.onData((chunk) => {
      if (this.stream !== stream) return;
      try {
        splitter.push(chunk);
      } catch {
        this.note('a chunk could not be split');
      }
      this.drainSafely(stream);
    });
    stream.onEnd(() => {
      if (this.stream !== stream) return;
      this.stream = undefined;
      this.release();
      clearTimeout(this.saveTimer);
      this.saveTimer = undefined;
      void this.save(this.saveable()).catch(() => {}).then(() => this.retry());
    });
  }

  // Every line counts against the budget before it is parsed, unreadable ones too. Past it the
  // stream is paused until the window resets: nothing is dropped, and the saved offset never
  // passes a line not yet handled.
  private drain(stream: BoxChannelStream): void {
    while (this.stream === stream && this.held.length > 0) {
      if (!this.lineRate.take()) {
        this.hold(stream);
        return;
      }
      const { line, consumed } = this.held.shift()!;
      try {
        this.handleLine(line, consumed);
      } catch {
        this.note('a line could not be handled');
      }
    }
    if (this.stream === stream && this.paused) {
      this.paused = false;
      stream.resume();
    }
  }

  private drainSafely(stream: BoxChannelStream): void {
    try {
      this.drain(stream);
    } catch {
      this.note('could not handle held lines');
    }
  }

  private hold(stream: BoxChannelStream): void {
    if (!this.paused) {
      this.paused = true;
      stream.pause();
      this.note('holding lines past the rate');
    }
    if (this.resumeTimer !== undefined) return;
    this.resumeTimer = setTimeout(() => {
      this.resumeTimer = undefined;
      this.drainSafely(stream);
    }, this.lineRate.msUntilReset());
    this.resumeTimer.unref?.();
  }

  // Lines still held are left for the next stream, which starts at the saved offset.
  private release(): void {
    clearTimeout(this.resumeTimer);
    this.resumeTimer = undefined;
    this.held = [];
    this.paused = false;
  }

  private handleLine(line: string, consumed: number): void {
    const event = parseBoxChannelLine(line);
    if (this.base === undefined) {
      if (event?.k !== 'start') return;
      this.base = event.offset - consumed;
      this.handled = event.offset;
      this.dirty();
      return;
    }
    this.handle(event, this.base + consumed);
  }

  private handle(event: BoxChannelEvent | null, end: number): void {
    if (event === null) {
      this.note('dropped an unreadable line');
    } else if (event.k === 'hook') {
      try {
        this.deps.onHook(this.session, event.event, event.claude);
      } catch {
        this.note('a hook event failed');
      }
    } else if (event.k === 'bad-send') {
      this.reply(event.id, `refused: ${event.reason}`, true);
    } else if ((event.k === 'send' || event.k === 'grant') && !this.seen.has(event.id)) {
      if (this.sendRate.take()) {
        this.seen.add(event.id);
        this.sendStarts.push(this.handled!);
        const onGrant = this.deps.onGrant;
        const run =
          event.k === 'send'
            ? () => this.deps.onSend(this.session, this.box, { to: event.to, body: event.body })
            : onGrant
              ? () => onGrant(this.session, this.box, { grant: event.grant, ...(event.minutes === undefined ? {} : { minutes: event.minutes }), reason: event.reason })
              : async () => 'refused: grants are off on this agent';
        this.deliver(event.id, run, end);
      } else {
        this.reply(event.id, 'refused: rate limited', true);
      }
    }
    this.handled = end;
    this.dirty();
  }

  private deliver(id: string, run: () => Promise<string>, end: number): void {
    this.deliveries = this.deliveries.then(async () => {
      if (this.stopped) return;
      try {
        await this.save(end);
      } catch {
        this.sendStarts.shift();
        this.answer(id, 'refused: agent error');
        return;
      }
      this.sendStarts.shift();
      this.dirty();
      if (this.stopped) return;
      this.answer(id, await this.send(run));
    }).catch(() => this.note('a delivery failed'));
  }

  // A hung delivery would hold every later send and the saved offset, so it gets a deadline.
  private async send(run: () => Promise<string>): Promise<string> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<string>((resolve) => {
      timer = setTimeout(() => resolve('refused: the host did not deliver in time'), this.deps.sendTimeoutMs ?? SEND_TIMEOUT_MS);
      timer.unref?.();
    });
    try {
      return await Promise.race([run(), timeout]);
    } catch {
      return 'refused: delivery failed';
    } finally {
      clearTimeout(timer);
    }
  }

  private answer(id: string, result: string): void {
    this.answered.push(id);
    if (this.answered.length > REMEMBERED_SEND_IDS) this.seen.delete(this.answered.shift()!);
    this.reply(id, result, false);
  }

  // One reply at a time per box, and at most MAX_PENDING_REFUSALS refusals waiting: a box
  // flooding the channel must never make the agent start ssh without bound. A dropped refusal is
  // covered by the helper's own timeout. Answers to accepted sends are bounded by the send rate.
  private reply(id: string, result: string, refusal: boolean): void {
    if (this.stopped) return;
    if (refusal && this.replies.filter((r) => r.refusal).length >= MAX_PENDING_REFUSALS) {
      this.note('dropped refusals past the queue');
      return;
    }
    this.replies.push({ id, result, refusal });
    void this.pump();
  }

  private async pump(): Promise<void> {
    if (this.replying) return;
    this.replying = true;
    while (!this.stopped && this.replies.length > 0) {
      const { id, result } = this.replies.shift()!;
      try {
        await this.deps.boxes.replyInto(this.box, id, result);
      } catch {
        this.note('a reply failed');
      }
    }
    this.replying = false;
  }

  private saveable(): number | undefined {
    return this.sendStarts[0] ?? this.handled;
  }

  private dirty(): void {
    if (this.saveTimer !== undefined || this.stopped) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined;
      void this.save(this.saveable()).catch(() => {});
    }, SAVE_EVERY_MS);
    this.saveTimer.unref?.();
  }

  // Saves run one after another and never move the offset back.
  private save(offset: number | undefined): Promise<void> {
    const run = this.saves.then(async () => {
      if (this.stopped || offset === undefined || offset <= this.lastSaved) return;
      await this.deps.offsets.set(this.box, offset);
      this.lastSaved = offset;
    });
    this.saves = run.catch(() => this.note('could not save its offset'));
    return run;
  }

  private retry(): void {
    if (this.stopped) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      void this.run();
    }, this.deps.retryMs ?? 5000);
    this.retryTimer.unref?.();
  }

  private note(what: string): void {
    if (this.logRate.take()) this.deps.log(`box channel ${this.box} (${this.session}): ${what}`);
  }
}

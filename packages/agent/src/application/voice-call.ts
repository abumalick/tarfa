import { CALL_FRAME_MS, type CallAudioPort, type CallSpeaker } from '../ports/call-audio-port';
import type { VoiceStream } from '../ports/voice-stream-port';
import type { MicSlot } from './mic-slot';

export const CALL_COMMAND = '/voice call';
export const POLL_MS = 1000;
// How long a typed key may take to show in the prompt.
export const ECHO_MS = 1500;
export const ECHO_POLL_MS = 100;
export const CONNECT_MS = 15_000;
// The phone streams its microphone all along, silence included.
export const IDLE_MS = 10_000;
// Claude's call line missing while its prompt shows means no call, once seen this many times in a
// row. With the prompt hidden too, a dialog may cover the line: only a long absence counts.
export const CLEAR_CHECKS = 4;
export const GONE_MS = 10_000;
export const HANGUP_MS = 60_000;
export const HANGUP_RETRY_MS = 700;
// Audio that would be heard later than this is dropped: after a network stall the backlog would
// otherwise delay the rest of the call for good.
export const MAX_LAG_MS = 400;
const MIC_BYTES_PER_MS = 32;
export const MAX_IN_FLIGHT = 1000 / CALL_FRAME_MS;
// Kept after the last audible frame, so the end of a word is not cut.
export const TRAILING_FRAMES = 10;
const SILENCE_PEAK = 4;

// Claude Code's line under the prompt during a call (measured on 2.1.352): `… Call · connecting…`,
// then `✔ Call · listening · ctrl+x m to mute · ctrl+x h to hang up`. A phone's narrow terminal
// cuts it to `✔ Call · listening`, so nothing past that may be relied on.
export function callState(screen: string): 'connecting' | 'on' | null {
  const last = screen.split('\n').filter((l) => l.trim()).slice(-4);
  const state = last.map((l) => /^\s*\S Call · (\S+)/.exec(l)?.[1]).find((m) => m !== undefined);
  if (state === undefined) return null;
  return state.startsWith('connecting') ? 'connecting' : 'on';
}

const isRule = (line: string) => /^\s*─{3}/.test(line);

// The index of the last line before `end` that passes, or -1.
function lastLine(lines: string[], test: (line: string) => boolean, end = lines.length): number {
  let i = end - 1;
  while (i >= 0 && !test(lines[i]!)) i--;
  return i;
}

// What Claude's prompt box holds, or null when the screen shows none (a question or a dialog has
// its place): the text between the last two rules, the first line behind its `❯`.
export function promptText(screen: string): string | null {
  const lines = screen.split('\n');
  const bottom = lastLine(lines, isRule);
  const top = lastLine(lines, isRule, bottom);
  if (top < 0 || !lines[top + 1]?.startsWith('❯')) return null;
  return lines.slice(top + 1, bottom).join('\n').slice(1).trim();
}

// What Claude answered to the call command, for a call that did not start.
function commandReply(screen: string): string | null {
  const lines = screen.split('\n');
  const at = lastLine(lines, (l) => l.trim() === `❯ ${CALL_COMMAND}`);
  return (at >= 0 && /^\s*⎿\s+(.+)$/.exec(lines[at + 1] ?? '')?.[1]?.trim()) || null;
}

function silent(pcm: Uint8Array): boolean {
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  for (let i = 0; i + 1 < pcm.byteLength; i += 2) if (Math.abs(view.getInt16(i, true)) > SILENCE_PEAK) return false;
  return true;
}

// The workspace a call runs in. It is typed into through tmux, not the phone's attachment: a call
// is hung up exactly when that attachment is gone.
export interface CallPane {
  screen(): Promise<string>;
  text(text: string): Promise<void>;
  keys(keys: string[]): Promise<void>;
}

export interface CallEvents {
  onStarted(): void;
  onAudio(pcm: Uint8Array): void;
}

export interface CallSession {
  write(pcm: Uint8Array): void;
  ack(): void;
  // Ends the call: null on purpose, or why. Claude is hung up even if it was still connecting.
  end(reason: string | null): void;
  // Settles as soon as the phone's side is over, with why it failed, or null.
  readonly done: Promise<string | null>;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

// Presses Claude's hang-up chord until its call line is gone. Never without that line on screen:
// outside a call the chord's `h` would be typed. One failed look at the pane proves nothing; a few
// in a row mean the workspace is gone.
async function hangUp(pane: CallPane): Promise<void> {
  const until = Date.now() + HANGUP_MS;
  let pressed = false;
  let clear = 0;
  let unreadable = 0;
  while (Date.now() < until) {
    const screen = await pane.screen().catch(() => null);
    if (screen === null) {
      if (++unreadable >= CLEAR_CHECKS) return;
    } else {
      unreadable = 0;
      if (callState(screen)) {
        clear = 0;
        pressed = true;
        await pane.keys(['C-x', 'h']).catch(() => undefined);
      } else if ((pressed || promptText(screen) !== null) && ++clear >= CLEAR_CHECKS) return;
    }
    await sleep(HANGUP_RETRY_MS);
  }
}

class Call implements CallSession {
  readonly done: Promise<string | null>;
  private resolve!: (reason: string | null) => void;
  private over = false;
  // Whether Claude may be on a call because of us: Enter was pressed, or its line was seen.
  private placed = false;
  private mic: VoiceStream | null = null;
  private speaker: CallSpeaker | null = null;
  private heardUntil = 0;
  private inFlight = 0;
  private trailing = 0;
  private idle: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly audio: CallAudioPort,
    private readonly pane: CallPane,
    private readonly others: () => Promise<CallPane[]>,
    private readonly events: CallEvents,
    release: () => void,
  ) {
    this.done = new Promise((resolve) => (this.resolve = resolve));
    void this.run()
      .catch((e: unknown) => this.end(errorText(e)))
      .then(async () => {
        if (this.placed) await hangUp(this.pane);
      })
      .finally(release);
  }

  write(pcm: Uint8Array): void {
    if (this.over || !this.mic) return;
    this.touch();
    const now = Date.now();
    const start = Math.max(now, this.heardUntil);
    if (start - now > MAX_LAG_MS) return;
    this.heardUntil = start + pcm.byteLength / MIC_BYTES_PER_MS;
    this.mic.write(pcm);
  }

  ack(): void {
    this.inFlight = Math.max(0, this.inFlight - 1);
  }

  end(reason: string | null): void {
    if (this.over) return;
    this.over = true;
    clearTimeout(this.idle);
    this.mic?.abort();
    this.speaker?.close();
    this.resolve(reason);
  }

  private async run(): Promise<void> {
    if (!callState(await this.pane.screen())) {
      // A call left running elsewhere (an agent restarted under it) still holds the microphone.
      for (const other of await this.others()) {
        if (callState(await other.screen().catch(() => ''))) await hangUp(other);
      }
      if (this.over) return;
      await this.place();
      if (!this.placed) return;
    }
    this.placed = true;
    const deadline = Date.now() + CONNECT_MS;
    let screen = await this.pane.screen();
    while (!this.over && callState(screen) !== 'on') {
      if (Date.now() >= deadline) throw new Error(`Claude Code did not start the call${commandReply(screen) ? `: ${commandReply(screen)}` : ''}`);
      await sleep(ECHO_POLL_MS * 2);
      screen = await this.pane.screen();
    }
    if (this.over) return;
    this.open();
    this.events.onStarted();
    let seen = Date.now();
    let clear = 0;
    while (!this.over) {
      await sleep(POLL_MS);
      const now = await this.pane.screen().catch(() => '');
      if (callState(now)) {
        seen = Date.now();
        clear = 0;
      } else if ((promptText(now) !== null && ++clear >= CLEAR_CHECKS) || Date.now() - seen >= GONE_MS) this.end(null);
    }
  }

  private open(): void {
    this.mic = this.audio.openMic();
    this.mic.played.catch((e: unknown) => this.end(errorText(e)));
    this.speaker = this.audio.openSpeaker(
      (pcm) => this.say(pcm),
      (e) => this.end(e.message),
    );
    this.touch();
  }

  // The reply's silence is not sent, and a phone that stopped acknowledging gets nothing more
  // until it catches up: late speech is worth less than none, and it would hold up the terminal.
  private say(pcm: Uint8Array): void {
    if (this.over) return;
    this.trailing = silent(pcm) ? this.trailing - 1 : TRAILING_FRAMES;
    if (this.trailing < 0) this.trailing = 0;
    if (this.trailing === 0 || this.inFlight >= MAX_IN_FLIGHT) return;
    this.inFlight++;
    this.events.onAudio(pcm);
  }

  // Types the command and reads it back before Enter. A question can open at any moment while
  // Claude works, and Enter would then answer it with whatever was typed. Something already in the
  // prompt is stashed (ctrl+s), which Claude puts back by itself once the command ran.
  private async place(): Promise<void> {
    for (const retry of [false, true]) {
      await this.pane.text(CALL_COMMAND);
      const typed = await this.typed();
      if (typed === CALL_COMMAND && !this.over) {
        this.placed = true;
        return this.pane.keys(['Enter']);
      }
      await this.pane.keys(Array.from(CALL_COMMAND, () => 'BSpace'));
      if (this.over) return;
      if (typed === null) throw new Error('Claude’s prompt is not free: answer or close what it shows, then call');
      if (retry) throw new Error('Clear Claude’s prompt first, then call');
      await this.pane.keys(['C-s']);
      await sleep(ECHO_POLL_MS * 3);
    }
  }

  private async typed(): Promise<string | null> {
    const until = Date.now() + ECHO_MS;
    for (;;) {
      await sleep(ECHO_POLL_MS);
      const text = promptText(await this.pane.screen());
      if (text?.includes(CALL_COMMAND) || Date.now() >= until) return text;
    }
  }

  private touch(): void {
    clearTimeout(this.idle);
    this.idle = setTimeout(() => this.end('Call ended: the phone stopped sending audio'), IDLE_MS);
  }
}

// Places a call with Claude Code (`/voice call`) in a workspace and carries its sound between the
// phone and the ALSA loopback Claude Code uses as its microphone and speaker.
export class VoiceCall {
  constructor(private readonly deps: { audio: CallAudioPort; slot: MicSlot }) {}

  // `others`: the machine's other Claude workspaces, where a forgotten call is hung up first.
  // Null when the microphone is taken.
  start(pane: CallPane, others: () => Promise<CallPane[]>, events: CallEvents): CallSession | null {
    if (!this.deps.slot.take()) return null;
    return new Call(this.deps.audio, pane, others, events, () => this.deps.slot.release());
  }
}

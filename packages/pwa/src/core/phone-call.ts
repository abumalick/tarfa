import type { ClientMessage } from '@tarfa/contracts';
import { bytesToBase64 } from './base64';
import type { PcmPlayer } from './ports/pcm-player';
import type { CallMic } from './ports/pcm-source';
import type { HeldLock } from './wake-lock-recorder';

// The agent gives Claude 15 s to connect; past this it is the agent that does not answer.
export const CALL_ANSWER_MS = 30_000;

export interface CallView {
  state: 'connecting' | 'on';
  muted: boolean;
  // When Claude picked up (ms), or null while connecting.
  since: number | null;
  // Whether Claude is on the loudspeaker, or null where the device offers no choice.
  speaker: boolean | null;
}

export type CallFailure = { kind: 'microphone' | 'no-answer' | 'dropped' } | { kind: 'agent'; message: string };

interface Deps {
  mic: CallMic;
  player: PcmPlayer;
  send: (machineId: string, message: ClientMessage) => void;
  startTimer: (fn: () => void, ms: number) => () => void;
  keepAwake?: () => Promise<HeldLock>;
  newId: () => string;
  now: () => number;
  onChange: (view: CallView | null) => void;
  onFailure: (failure: CallFailure) => void;
}

type Current = { id: string; machineId: string; view: CallView; stopTimer: () => void; switching: boolean; lock: Promise<HeldLock | null> | null };

// The phone's side of a voice call with Claude Code: its microphone goes to the workspace's
// machine and Claude's voice comes back, from the tap that calls until either side hangs up.
export class PhoneCall {
  private current: Current | null = null;

  constructor(private readonly deps: Deps) {}

  // Must run inside the tap: both audio contexts are opened before the first await.
  async start(machineId: string, workspaceId: string): Promise<void> {
    if (this.current) return;
    const call: Current = { id: this.deps.newId(), machineId, view: { state: 'connecting', muted: false, since: null, speaker: null }, stopTimer: () => undefined, switching: false, lock: null };
    this.current = call;
    this.deps.onChange(call.view);
    this.deps.player.open();
    try {
      await this.deps.mic.start((pcm) => this.heard(call, pcm));
    } catch {
      if (this.current === call) this.fail({ kind: 'microphone' });
      return;
    }
    // Hung up while the browser was asking for the microphone: the source was stopped then.
    if (this.current !== call) return;
    this.holdScreen(call);
    call.stopTimer = this.deps.startTimer(() => {
      if (this.current !== call) return;
      this.deps.send(machineId, { type: 'callEnd', id: call.id });
      this.fail({ kind: 'no-answer' });
    }, CALL_ANSWER_MS);
    this.deps.send(machineId, { type: 'callStart', workspaceId, id: call.id });
    // Chosen outright rather than left to the browser, whose default lands on either one.
    const speaker = await this.deps.mic.prefersSpeaker();
    if (this.current !== call) return;
    if (speaker !== null) await this.useSpeaker(call, speaker);
  }

  started(machineId: string, id: string): void {
    const call = this.named(machineId, id);
    if (!call) return;
    call.stopTimer();
    this.update(call, { state: 'on', since: this.deps.now() });
  }

  audio(machineId: string, id: string, data: string): void {
    const call = this.named(machineId, id);
    if (!call) return;
    this.deps.player.play(Uint8Array.from(atob(data), (c) => c.charCodeAt(0)));
    this.deps.send(machineId, { type: 'callAck', id });
  }

  ended(machineId: string, id: string, error?: string): void {
    if (!this.named(machineId, id)) return;
    if (error) this.fail({ kind: 'agent', message: error });
    else this.stop();
  }

  // The machine went offline: the agent hangs Claude up by itself.
  offline(machineId: string): void {
    if (this.current?.machineId === machineId) this.fail({ kind: 'dropped' });
  }

  // The browser lets go of the screen whenever the page is hidden, and does not take it back.
  visible(): void {
    if (this.current?.lock) this.holdScreen(this.current);
  }

  toggleMute(): void {
    if (this.current) this.update(this.current, { muted: !this.current.view.muted });
  }

  async toggleSpeaker(): Promise<void> {
    const call = this.current;
    if (call && call.view.speaker !== null) await this.useSpeaker(call, !call.view.speaker);
  }

  hangUp(): void {
    const call = this.current;
    if (!call) return;
    this.deps.send(call.machineId, { type: 'callEnd', id: call.id });
    this.stop();
  }

  // Muted, the phone goes on sending, only silence: the agent ends a call it hears nothing from.
  private heard(call: Current, pcm: Uint8Array): void {
    if (this.current !== call || call.view.state !== 'on') return;
    const data = bytesToBase64(call.view.muted ? new Uint8Array(pcm.byteLength) : pcm);
    this.deps.send(call.machineId, { type: 'callAudio', id: call.id, data });
  }

  private async useSpeaker(call: Current, on: boolean): Promise<void> {
    if (call.switching) return;
    call.switching = true;
    try {
      await this.deps.mic.useSpeaker(on);
      if (this.current !== call) return;
      // Android routes a sound by what was true when its output opened.
      this.deps.player.open();
      this.update(call, { speaker: on });
    } catch {
      // The call goes on where it was.
      if (this.current === call) this.update(call, { speaker: call.view.speaker ?? !on });
    } finally {
      call.switching = false;
    }
  }

  private holdScreen(call: Current): void {
    this.releaseScreen(call);
    call.lock = this.deps.keepAwake?.().catch(() => null) ?? null;
  }

  private releaseScreen(call: Current): void {
    void call.lock?.then((lock) => lock?.release().catch(() => undefined));
  }

  private named(machineId: string, id: string): Current | null {
    return this.current?.id === id && this.current.machineId === machineId ? this.current : null;
  }

  private update(call: Current, change: Partial<CallView>): void {
    call.view = { ...call.view, ...change };
    this.deps.onChange(call.view);
  }

  private fail(failure: CallFailure): void {
    this.stop();
    this.deps.onFailure(failure);
  }

  private stop(): void {
    const call = this.current;
    if (!call) return;
    this.current = null;
    call.stopTimer();
    this.releaseScreen(call);
    this.deps.mic.stop();
    this.deps.player.close();
    this.deps.onChange(null);
  }
}

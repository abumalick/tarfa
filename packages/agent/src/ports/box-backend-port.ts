import type { Extra } from '@tarfa/box/transfer';

export type { Extra };

/** What Claude Code starts with in a new box. */
export interface BoxLaunch {
  brief: string;
  model: string;
  name: string;
  notes?: string;
}

export interface BoxCollectResult {
  fetched: number;
  removed: boolean;
  error?: string;
  kept?: 'dirty';
}

export interface BoxChannelStream {
  onData(cb: (chunk: Buffer) => void): void;
  onEnd(cb: () => void): void;
  /** No data until `resume`: the box's writes wait in the pipe. */
  pause(): void;
  resume(): void;
  stop(): void;
}

/** Workspaces whose Claude Code runs in a box of the machine's box VM. */
export interface BoxBackend {
  /** The VM's unit is active and its state dir exists. Never starts the VM, never throws. */
  available(): Promise<boolean>;
  /** Checks the image, creates the box and pushes the project's HEAD with `launch`; removes the box on any failure after creating it. */
  start(name: string, projectPath: string, launch: BoxLaunch, extras: Extra[]): Promise<void>;
  attachArgv(name: string): string[];
  /** The filtering pty proxy every attach runs under (`box-attach-proxy`, docs/BOXES.md). */
  attachProxyArgv(): string[];
  /**
   * Fetches the box's commits into `box/<name>`, then removes the box; keeps it when the fetch fails.
   * A box whose work tree has changes, or with commits HEAD does not reach (a stash, another branch),
   * is kept (`kept: 'dirty'`), with whatever was fetched.
   */
  collect(name: string, projectPath: string): Promise<BoxCollectResult>;
  list(): Promise<string[]>;
  /** Box names with a `box/<name>` branch in the project, which a new box of that name could not be collected into. */
  branches(projectPath: string): Promise<string[]>;
  /** Removes the box and whatever is in it. */
  remove(name: string): Promise<void>;
  /** Puts the channel script into the box and runs its install (hooks, settings); throws when that fails. */
  installChannel(name: string): Promise<void>;
  /** Tails the box's event log from a byte offset (or its end), over a connection that dies with the stream. */
  readChannel(name: string, from: number | 'end'): BoxChannelStream;
  /** Hands one frame to the box's channel; the answer is what the box says, never trusted. */
  deliverInto(name: string, frame: string): Promise<{ ok: true } | { ok: false; reason: string }>;
  /** Writes the host's answer to a box's send (`delivered` or `refused: <reason>`) for the waiting helper. */
  replyInto(name: string, id: string, result: string): Promise<void>;
}

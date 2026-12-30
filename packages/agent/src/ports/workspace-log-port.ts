import type { WorkspaceStatus } from '@tarfa/contracts';

// `exited`: the workspace's process ended on its own; `server-lost`: it went down with its tmux
// server. trackLiveWorkspaces logs both.
export type WorkspaceCloseReason = 'closed-by-user' | 'exited' | 'server-lost';

export interface WorkspaceLogEntry {
  id: string;
  name: string;
  projectPath: string;
  machineId: string;
  createdAt: number;
  closedAt: number;
  reason: WorkspaceCloseReason;
  lastStatus: WorkspaceStatus | undefined;
  // The Claude Code session id running in this workspace at close time, if any hook event
  // ever carried one. Lets `claude --resume <id>` (run from `projectPath`) pick the exact
  // conversation back up.
  claudeSessionId: string | undefined;
  // The command the workspace ran, so resuming it keeps the launcher's flags (`--model`). Absent
  // from lines written before it was recorded.
  command?: string;
  // The box a boxed workspace ran in, when it ended without a close.
  boxName?: string;
  // The orchestrator workspace it was spawned for, restored when it is resumed.
  parent?: string;
  // A boxed workspace's close: what collecting its box did (see BoxBackend.collect).
  box?: ClosedBox;
}

export interface ClosedBox {
  name: string;
  fetched: number;
  removed: boolean;
  error?: string;
  kept?: 'dirty';
}

export interface WorkspaceLogPort {
  // Appends one closed-workspace record to durable storage. One call = one JSONL line.
  append(entry: WorkspaceLogEntry): Promise<void>;
}

export interface WorkspaceLogReader {
  // Every well-formed record, in file order. A missing log is empty.
  read(): Promise<WorkspaceLogEntry[]>;
}

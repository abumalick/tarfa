import type { Workspace } from '@tarfa/contracts';
import type { BoxBackend } from '../ports/box-backend-port';
import type { BrowserCommandPort } from '../ports/browser-command-port';
import type { BrowserDiscoveryPort } from '../ports/browser-discovery-port';
import type { Clock } from '../ports/clock';
import type { ParkedStorePort } from '../ports/parked-store-port';
import type { ProcessScopePort } from '../ports/process-scope-port';
import type { StatusStorePort } from '../ports/status-store-port';
import type { TmuxPort } from '../ports/tmux-port';
import type { ClosedBox, WorkspaceLogEntry, WorkspaceLogPort } from '../ports/workspace-log-port';
import { closeWorkspace } from './close-workspace';
import { closeWorkspaceBrowserSessions } from './close-workspace-browsers';
import { reapWorkspaceScope } from './reap-workspace-scope';
import { closedEntry, recordWorkspaceClosed } from './record-workspace-closed';

export interface RetireWorkspaceDeps {
  tmux: TmuxPort;
  scopes?: ProcessScopePort;
  parked: ParkedStorePort;
  status: Pick<StatusStorePort, 'get' | 'getClaudeSessionId'>;
  workspaceLog: WorkspaceLogPort;
  clock: Clock;
  // See WsServer.forgetWorkspace.
  forgetWorkspace: (id: string, closing?: boolean) => Workspace | undefined;
  // See WsServer.dropWorkspaceState.
  dropWorkspaceState?: (id: string) => void;
  // The live workspace with this id, for one no poll has observed yet (created and closed within
  // the same tick).
  snapshot: (id: string) => Promise<Workspace | undefined>;
}

// The box of a closed boxed workspace, still to collect. Its closed entry waits for the collect,
// so that it carries the result.
export interface BoxToCollect {
  name: string;
  projectPath: string;
  entry: WorkspaceLogEntry;
}

export interface RetiredWorkspace {
  // The scope the pane lived in, for finishClose to reap.
  scope: string | null;
  box?: BoxToCollect;
}

// An explicit close, from the phone or `tarfa close`: the workspace stops existing and is logged
// `closed-by-user`. Returns what finishClose has left to do once the caller has acknowledged it.
export async function retireWorkspace(deps: RetireWorkspaceDeps, id: string): Promise<RetiredWorkspace> {
  const parkedRecord = await deps.parked.get(id);
  const workspace =
    deps.forgetWorkspace(id, true) ??
    (parkedRecord
      ? {
          machineId: parkedRecord.machineId,
          id: parkedRecord.id,
          name: parkedRecord.name,
          projectPath: parkedRecord.projectPath,
          command: parkedRecord.command,
          createdAt: parkedRecord.createdAt,
          lastActivityAt: parkedRecord.parkedAt,
          status: 'parked' as const,
          ...(parkedRecord.box ? { box: parkedRecord.box } : {}),
        }
      : await deps.snapshot(id));
  // Read first: once neither tmux nor parked.json holds the id, the poll may drop its
  // status entry (WsServer.dropGoneWorkspaces) before the log entry below is written.
  const lastStatus = deps.status.get(id);
  const claudeSessionId = parkedRecord ? parkedRecord.claudeSessionId : deps.status.getClaudeSessionId(id);
  if (parkedRecord) {
    await deps.parked.remove(id);
  }
  const scope = await closeWorkspace({ tmux: deps.tmux, scopes: deps.scopes }, id);
  const status = { get: () => lastStatus, getClaudeSessionId: () => claudeSessionId };
  let box: BoxToCollect | undefined;
  if (workspace?.box) {
    box = { name: workspace.box, projectPath: workspace.projectPath, entry: closedEntry({ status, clock: deps.clock }, workspace, 'closed-by-user') };
  } else if (workspace) {
    await recordWorkspaceClosed({ workspaceLog: deps.workspaceLog, status, clock: deps.clock }, workspace, 'closed-by-user');
  }
  deps.dropWorkspaceState?.(id);
  return box ? { scope, box } : { scope };
}

// Fetches the box's commits into `box/<name>` and removes the box, or keeps it (see
// BoxBackend.collect), then writes the workspace's closed entry with the result. Never throws.
export async function collectClosedBox(
  deps: { boxes?: Pick<BoxBackend, 'collect'>; workspaceLog: WorkspaceLogPort },
  box: BoxToCollect,
): Promise<ClosedBox> {
  let closed: ClosedBox;
  try {
    if (!deps.boxes) throw new Error('this agent cannot reach boxes');
    closed = { name: box.name, ...(await deps.boxes.collect(box.name, box.projectPath)) };
  } catch (error) {
    closed = { name: box.name, fetched: 0, removed: false, error: error instanceof Error ? error.message : String(error) };
  }
  try {
    await deps.workspaceLog.append({ ...box.entry, box: closed });
  } catch {
    // Best-effort, like every workspace-log write.
  }
  return closed;
}

// The slow tail of a close, run detached once the client has been acknowledged. Every step
// swallows its own failures; the outer catch only guards against an unhandled rejection
// taking the agent down for work nobody is waiting on. The scope goes before the box is
// collected: an attach loop that outlived the kill would otherwise keep retrying into a box
// being removed.
export async function finishClose(
  deps: {
    scopes?: ProcessScopePort;
    browserDiscovery: BrowserDiscoveryPort;
    browserCommands: BrowserCommandPort;
    boxes?: Pick<BoxBackend, 'collect'>;
    workspaceLog: WorkspaceLogPort;
  },
  id: string,
  retired: RetiredWorkspace,
): Promise<void> {
  try {
    await reapWorkspaceScope({ scopes: deps.scopes }, retired.scope);
    await closeWorkspaceBrowserSessions({ discovery: deps.browserDiscovery, commands: deps.browserCommands }, id);
  } catch {
    // best-effort
  }
  if (retired.box) await collectClosedBox(deps, retired.box);
}

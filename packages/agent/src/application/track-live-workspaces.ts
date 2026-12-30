import type { TmuxPort } from '../ports/tmux-port';
import type { LiveSnapshotPort, LiveWorkspace } from '../ports/live-snapshot-port';
import type { ParkedStorePort } from '../ports/parked-store-port';
import type { StatusStorePort } from '../ports/status-store-port';
import type { WorkspaceLogPort } from '../ports/workspace-log-port';
import type { Clock } from '../ports/clock';
import { deriveWorkspaceName } from './derive-workspace-name';

export interface TrackLiveWorkspacesDeps {
  tmux: Pick<TmuxPort, 'listSessions' | 'serverId'>;
  snapshot: Pick<LiveSnapshotPort, 'read' | 'write'>;
  parked: Pick<ParkedStorePort, 'list' | 'add'>;
  status: Pick<StatusStorePort, 'get' | 'getClaudeSessionId' | 'set'>;
  workspaceLog: WorkspaceLogPort;
  clock: Clock;
  machineId: string;
  sessionPrefix: string;
  // A workspace closed a moment ago: a tick may have listed it before the kill, or read its
  // snapshot entry before the close removed it. It is neither logged nor written back.
  justClosed?: (id: string) => boolean;
}

// Keeps a durable snapshot of the live workspaces, logs the ones that ended on their own as
// `exited`, and parks the ones lost with their tmux server so they can be reopened with their
// conversation. It runs with or without a phone, and across agent restarts, so it is the one
// place an ending is logged without a close.
//
// Every workspace dies with the tmux server (a `pkill -f` from inside a workspace, a reboot), and
// usually the agent with it, so nothing saw them go. The snapshot's server identity is what tells
// that apart from an ordinary exit: one workspace ending leaves the same server running, so only
// a changed (or absent) server makes the missing ones lost. A session on the new server without
// its `@tarfa_command` is lost too: tmux-resurrect brings the name back as a bare shell, which
// `reconcileParked` then kills in favour of the record.
//
// Returns the ids it parked. Runs at startup before `reconcileParked` and `status.prune`, and on
// every poll tick.
export async function trackLiveWorkspaces(deps: TrackLiveWorkspacesDeps): Promise<string[]> {
  if (!deps.tmux.serverId) return [];
  const serverId = await deps.tmux.serverId();
  const sessions = await deps.tmux.listSessions(deps.sessionPrefix);
  const parkedIds = new Set((await deps.parked.list()).map((p) => p.id));
  const previous = await deps.snapshot.read();
  const parkedNow: string[] = [];
  if (previous && previous.serverId === serverId) {
    const present = new Set(sessions.map((s) => s.name));
    for (const entry of previous.workspaces) {
      if (present.has(entry.id) || parkedIds.has(entry.id) || deps.justClosed?.(entry.id)) continue;
      await logGone(deps, entry, 'exited');
    }
  }
  if (previous && previous.serverId !== serverId) {
    const survivors = new Set(sessions.filter((s) => s.command.trim().length > 0).map((s) => s.name));
    for (const entry of previous.workspaces) {
      if (survivors.has(entry.id) || parkedIds.has(entry.id)) continue;
      const claudeSessionId = await logGone(deps, entry, 'server-lost');
      const now = deps.clock.now();
      if (entry.box) {
        // Its Claude Code runs on in the box: unparking re-attaches to it.
        await deps.parked.add({ ...entry, command: 'box', parkedAt: now });
      } else if (claudeSessionId) {
        await deps.parked.add({
          ...entry,
          command: entry.command.trim().length > 0 ? entry.command : 'claude',
          claudeSessionId,
          parkedAt: now,
        });
      } else {
        continue;
      }
      parkedIds.add(entry.id);
      parkedNow.push(entry.id);
      deps.status.set(entry.id, 'parked');
    }
  }
  await deps.snapshot.write({
    serverId,
    workspaces: sessions
      .filter((s) => !parkedIds.has(s.name) && !deps.justClosed?.(s.name))
      .map((s): LiveWorkspace => {
        const claudeSessionId = deps.status.getClaudeSessionId(s.name);
        return {
          id: s.name,
          name: deriveWorkspaceName(s.title, s.startPath, s.command, s.name),
          projectPath: s.startPath,
          command: s.command,
          machineId: deps.machineId,
          createdAt: s.createdAt,
          ...(claudeSessionId ? { claudeSessionId } : {}),
          ...(s.parent ? { parent: s.parent } : {}),
          ...(s.box ? { box: s.box } : {}),
        };
      }),
  });
  return parkedNow;
}

// Returns the Claude session id it logged, the freshest one known.
async function logGone(
  deps: TrackLiveWorkspacesDeps,
  entry: LiveWorkspace,
  reason: 'exited' | 'server-lost',
): Promise<string | undefined> {
  const claudeSessionId = deps.status.getClaudeSessionId(entry.id) ?? entry.claudeSessionId;
  try {
    await deps.workspaceLog.append({
      id: entry.id,
      name: entry.name,
      projectPath: entry.projectPath,
      machineId: entry.machineId,
      createdAt: entry.createdAt,
      closedAt: deps.clock.now(),
      reason,
      lastStatus: deps.status.get(entry.id),
      claudeSessionId,
      ...(entry.command.trim().length > 0 ? { command: entry.command } : {}),
      ...(entry.box ? { boxName: entry.box } : {}),
      ...(entry.parent ? { parent: entry.parent } : {}),
    });
  } catch {
    // Best-effort, like every workspace-log write.
  }
  return claudeSessionId;
}

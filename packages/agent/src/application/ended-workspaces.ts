import type { EndedWorkspace } from '@tarfa/contracts';
import type { WorkspaceLogEntry, WorkspaceLogReader } from '../ports/workspace-log-port';
import type { TranscriptsPort } from '../ports/transcripts-port';
import type { ParkedStorePort } from '../ports/parked-store-port';
import type { TmuxPort } from '../ports/tmux-port';
import type { StatusStorePort } from '../ports/status-store-port';
import type { HiddenFoldersPort } from '../ports/hidden-folders-port';
import type { Clock } from '../ports/clock';
import { isHiddenPath } from './is-hidden-path';

export const ENDED_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
export const ENDED_MAX = 20;

export interface EndedWorkspacesDeps {
  log: WorkspaceLogReader;
  transcripts: Pick<TranscriptsPort, 'exists'>;
  parked: Pick<ParkedStorePort, 'list' | 'add'>;
  tmux: Pick<TmuxPort, 'listSessions'>;
  status: Pick<StatusStorePort, 'set'>;
  hiddenFolders: Pick<HiddenFoldersPort, 'list'>;
  clock: Clock;
  sessionPrefix: string;
}

interface Ended {
  entry: WorkspaceLogEntry;
  resumable: boolean;
}

// The workspaces that ended without a Tarfa close in the last ENDED_WINDOW_MS, newest first:
// `exited` (killed for memory, crashed, quit) and `server-lost` (down with the tmux server, which
// exits with its last session). An id that is live or parked again (resumed, a lost one parked,
// or the id taken by a new workspace) is left out, as is a later close of the same id.
export async function listEndedWorkspaces(deps: EndedWorkspacesDeps): Promise<EndedWorkspace[]> {
  return (await endedEntries(deps)).map(({ entry, resumable }) => ({
    id: entry.id,
    name: entry.name,
    projectPath: entry.projectPath,
    endedAt: entry.closedAt,
    resumable,
  }));
}

// Brings one back as a parked workspace, so opening it from the phone runs unparkWorkspace,
// which resumes the conversation under the same id and name. No second resume path.
export async function resumeEndedWorkspace(
  deps: EndedWorkspacesDeps,
  id: string,
): Promise<'resumed' | 'not-found' | 'not-resumable'> {
  const found = (await endedEntries(deps)).find((e) => e.entry.id === id);
  if (!found) return 'not-found';
  if (!found.resumable) return 'not-resumable';
  const { entry } = found;
  await deps.parked.add({
    id: entry.id,
    name: entry.name,
    projectPath: entry.projectPath,
    command: entry.command ?? 'claude',
    machineId: entry.machineId,
    createdAt: entry.createdAt,
    parkedAt: deps.clock.now(),
    claudeSessionId: entry.claudeSessionId!,
    ...(entry.parent ? { parent: entry.parent } : {}),
  });
  // Last, so the broadcast it fires finds the record (see parkWorkspace).
  deps.status.set(entry.id, 'parked');
  return 'resumed';
}

async function endedEntries(deps: EndedWorkspacesDeps): Promise<Ended[]> {
  const [log, sessions, parked, hidden] = await Promise.all([
    deps.log.read(),
    deps.tmux.listSessions(deps.sessionPrefix),
    deps.parked.list(),
    deps.hiddenFolders.list(),
  ]);
  const taken = new Set([...sessions.map((s) => s.name), ...parked.map((p) => p.id)]);
  const latest = new Map<string, WorkspaceLogEntry>();
  for (const entry of log) latest.set(entry.id, entry);
  const since = deps.clock.now() - ENDED_WINDOW_MS;
  const entries = [...latest.values()]
    .filter((e) => e.reason !== 'closed-by-user' && e.closedAt >= since && !taken.has(e.id) && !isHiddenPath(e.projectPath, hidden))
    .sort((a, b) => b.closedAt - a.closedAt)
    .slice(0, ENDED_MAX);
  return Promise.all(entries.map(async (entry) => ({ entry, resumable: await canResume(deps, entry) })));
}

// A boxed workspace's Claude ran in its box and a Codex one keeps no Claude transcript, so
// neither has one on this host; Claude Code deletes old transcripts, and resuming a missing
// one would start a blank conversation.
async function canResume(deps: EndedWorkspacesDeps, entry: WorkspaceLogEntry): Promise<boolean> {
  if (!entry.claudeSessionId || entry.boxName) return false;
  if ((entry.command ?? 'claude').trim().split(/\s+/)[0] === 'codex') return false;
  return deps.transcripts.exists(entry.claudeSessionId).catch(() => false);
}

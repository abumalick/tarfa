import { WORKSPACE_STATUSES } from './workspace-status';
import type { Workspace } from './workspace';

// A `working` row whose turn is over with work pending reads "Waiting", unless
// it waits on its orchestrator, which reads "Needs orchestrator".
// `waiting` comes from older agents only.
export function readsWaiting(ws: Pick<Workspace, 'status' | 'waitingOn' | 'waiting' | 'turnEnded'>): boolean {
  return ws.status === 'working' && ws.waitingOn !== 'parent' && !!(ws.waiting || ws.turnEnded);
}

// The list's order (lower = higher in the list): WORKSPACE_STATUSES, with the rows that read
// Waiting just above the working ones, since nothing works on them.
const ORDER = [...WORKSPACE_STATUSES.filter((s) => s !== 'working'), 'waiting', 'working'] as const;
const RANK = Object.fromEntries(ORDER.map((s, i) => [s, i])) as Record<(typeof ORDER)[number], number>;

export function statusRank(ws: Pick<Workspace, 'status' | 'waitingOn' | 'waiting' | 'turnEnded'>): number {
  return RANK[readsWaiting(ws) ? 'waiting' : ws.status];
}

export function sortByStatus(workspaces: readonly Workspace[]): Workspace[] {
  return [...workspaces].sort((a, b) => {
    const byRank = statusRank(a) - statusRank(b);
    if (byRank !== 0) return byRank;
    // Within a status group, urgent (pinned) workspaces float to the top.
    const byUrgent = Number(b.urgent ?? false) - Number(a.urgent ?? false);
    if (byUrgent !== 0) return byUrgent;
    // Oldest activity first so a group can be drained top-to-bottom: the workspace
    // that entered its status earliest sits at the top.
    return a.lastActivityAt - b.lastActivityAt;
  });
}

// One flat status per workspace. The array order is the canonical priority the list sorts by
// (top = needs you most; `working` last — an actively-running session needs no attention), with
// the rows that read Waiting just above `working` (statusRank). The phone's picker offers only
// some of them, in its own list. Hooks set `working`/`needs-feedback` (never `finished`); the
// user can manually set any value, and the next hook event overrides it.
export const WORKSPACE_STATUSES = [
  'needs-feedback',
  'finished',
  'parked',
  'blocked',
  'review',
  'working',
] as const;

export type WorkspaceStatus = (typeof WORKSPACE_STATUSES)[number];

// What a workspace reads as until something sets its status: nothing runs in it yet.
export const DEFAULT_WORKSPACE_STATUS: WorkspaceStatus = 'needs-feedback';

// `idle` and `needs-hands` were merged into `needs-feedback`. Older agents and phones still send
// them, and status.json files still hold them.
export function migrateWorkspaceStatus(value: unknown): unknown {
  return value === 'idle' || value === 'needs-hands' ? 'needs-feedback' : value;
}

export function isWorkspaceStatus(value: unknown): value is WorkspaceStatus {
  return typeof value === 'string' && (WORKSPACE_STATUSES as readonly string[]).includes(value);
}

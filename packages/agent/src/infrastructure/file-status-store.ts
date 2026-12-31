import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DEFAULT_WORKSPACE_STATUS, isWorkspaceStatus, migrateWorkspaceStatus, stageKindSchema, type StageKind, type WorkspaceStage, type WorkspaceStatus } from '@tarfa/contracts';
import type { StatusStorePort } from '../ports/status-store-port';

interface Entry {
  status: WorkspaceStatus;
  // Epoch ms of the transition. Undefined for entries migrated from the legacy
  // string format, which carried no timestamp.
  changedAt?: number;
  // Manual pin flag, orthogonal to status. Absent/false means not urgent.
  urgent?: boolean;
  lead?: true;
  claudeSessionId?: string;
  // Last main-loop tool call was SendMessage. Absent means false.
  messagedLast?: true;
  stage?: WorkspaceStage;
  // Epoch ms the turn ended while `working` is held. Absent means no such hold.
  turnEndedAt?: number;
}

// Durable last-write-wins status store. Mirrors InMemoryStatusStore's semantics
// but persists to ~/.tarfa/status.json so statuses survive an agent restart.
// Synchronous I/O matches the synchronous StatusStorePort and keeps the map hot
// before the first `list`. Tolerant of a missing or corrupt file (starts empty).
export class FileStatusStore implements StatusStorePort {
  private readonly statuses = new Map<string, Entry>();
  private readonly listeners: Array<(id: string, status: WorkspaceStatus) => void> = [];

  constructor(
    private readonly filePath: string,
    private readonly now: () => number = Date.now,
  ) {
    this.load();
  }

  get(workspaceId: string): WorkspaceStatus | undefined {
    return this.statuses.get(workspaceId)?.status;
  }

  getChangedAt(workspaceId: string): number | undefined {
    return this.statuses.get(workspaceId)?.changedAt;
  }

  set(workspaceId: string, status: WorkspaceStatus): void {
    const current = this.statuses.get(workspaceId);
    if (current?.status === status) {
      return;
    }
    // Preserve the urgent pin across a status change (spread `current` first).
    this.statuses.set(workspaceId, { ...current, status, changedAt: this.now() });
    for (const listener of this.listeners) {
      listener(workspaceId, status);
    }
    this.persist();
  }

  getUrgent(workspaceId: string): boolean {
    return this.statuses.get(workspaceId)?.urgent ?? false;
  }

  setUrgent(workspaceId: string, urgent: boolean): void {
    const current = this.statuses.get(workspaceId);
    if ((current?.urgent ?? false) === urgent) {
      return;
    }
    // An id with no status entry yet resolves to the default status; keep its changedAt
    // untouched so pinning never reshuffles the within-group oldest-first order.
    const status = current?.status ?? DEFAULT_WORKSPACE_STATUS;
    this.statuses.set(workspaceId, { ...current, status, urgent });
    for (const listener of this.listeners) {
      listener(workspaceId, status);
    }
    this.persist();
  }

  getLead(workspaceId: string): boolean {
    return this.statuses.get(workspaceId)?.lead === true;
  }

  setLead(workspaceId: string, lead: boolean): void {
    if (this.getLead(workspaceId) === lead) {
      return;
    }
    const changed = lead ? [...this.statuses.keys()].filter((id) => id !== workspaceId && this.getLead(id)) : [];
    changed.push(workspaceId);
    for (const id of changed) {
      const { lead: _drop, ...current } = this.statuses.get(id) ?? { status: DEFAULT_WORKSPACE_STATUS };
      this.statuses.set(id, lead && id === workspaceId ? { ...current, lead: true } : current);
    }
    this.persist();
    for (const id of changed) {
      for (const listener of this.listeners) {
        listener(id, this.statuses.get(id)!.status);
      }
    }
  }

  getClaudeSessionId(workspaceId: string): string | undefined {
    return this.statuses.get(workspaceId)?.claudeSessionId;
  }

  setClaudeSessionId(workspaceId: string, sessionId: string): void {
    const current = this.statuses.get(workspaceId);
    if (current?.claudeSessionId === sessionId) {
      return;
    }
    const status = current?.status ?? DEFAULT_WORKSPACE_STATUS;
    this.statuses.set(workspaceId, { ...current, status, claudeSessionId: sessionId });
    this.persist();
  }

  getMessagedLast(workspaceId: string): boolean {
    return this.statuses.get(workspaceId)?.messagedLast === true;
  }

  setMessagedLast(workspaceId: string, value: boolean): void {
    if (this.getMessagedLast(workspaceId) === value) {
      return;
    }
    const { messagedLast: _drop, ...current } = this.statuses.get(workspaceId) ?? { status: DEFAULT_WORKSPACE_STATUS };
    this.statuses.set(workspaceId, value ? { ...current, messagedLast: true } : current);
    this.persist();
  }

  getStage(workspaceId: string): WorkspaceStage | undefined {
    return this.statuses.get(workspaceId)?.stage;
  }

  setStage(workspaceId: string, stage: { name: string; kind: StageKind }): void {
    const current = this.statuses.get(workspaceId);
    const status = current?.status ?? DEFAULT_WORKSPACE_STATUS;
    const since = current?.stage?.name === stage.name ? current.stage.since : this.now();
    this.statuses.set(workspaceId, { ...current, status, stage: { ...stage, since } });
    for (const listener of this.listeners) {
      listener(workspaceId, status);
    }
    this.persist();
  }

  getTurnEnded(workspaceId: string): boolean {
    return this.getTurnEndedAt(workspaceId) !== undefined;
  }

  getTurnEndedAt(workspaceId: string): number | undefined {
    return this.statuses.get(workspaceId)?.turnEndedAt;
  }

  setTurnEnded(workspaceId: string, value: boolean): void {
    if (this.getTurnEnded(workspaceId) === value) {
      return;
    }
    const { turnEndedAt: _drop, ...current } = this.statuses.get(workspaceId) ?? { status: DEFAULT_WORKSPACE_STATUS };
    this.statuses.set(workspaceId, value ? { ...current, turnEndedAt: this.now() } : current);
    this.persist();
  }

  onChange(listener: (workspaceId: string, status: WorkspaceStatus) => void): void {
    this.listeners.push(listener);
  }

  ids(): string[] {
    return [...this.statuses.keys()];
  }

  forget(workspaceId: string): void {
    if (this.statuses.delete(workspaceId)) this.persist();
  }

  // Drop persisted statuses for sessions that no longer exist, so a reused
  // session name cannot inherit a dead one's status. Called once at startup.
  prune(liveIds: Iterable<string>): void {
    const live = new Set(liveIds);
    let changed = false;
    for (const id of this.statuses.keys()) {
      if (!live.has(id)) {
        this.statuses.delete(id);
        changed = true;
      }
    }
    if (changed) {
      this.persist();
    }
  }

  private load(): void {
    let raw: string;
    try {
      raw = readFileSync(this.filePath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return; // corrupt file (e.g. partial write on crash) → start empty
    }
    if (typeof parsed !== 'object' || parsed === null) return;
    for (const [id, value] of Object.entries(parsed)) {
      const entry = parseEntry(value);
      if (entry) {
        this.statuses.set(id, entry);
      }
    }
  }

  private persist(): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    writeFileSync(this.filePath, JSON.stringify(Object.fromEntries(this.statuses), null, 2), 'utf8');
  }
}

// `postponed` was renamed to `parked`, and two statuses were merged into `needs-feedback`
// (migrateWorkspaceStatus). Existing ~/.tarfa/status.json files on each agent
// machine still hold the old literals, and nothing syncs config between machines — so
// migrate at read rather than requiring a manual step per machine.
function migrateStatus(value: unknown): unknown {
  return value === 'postponed' ? 'parked' : migrateWorkspaceStatus(value);
}

// Accept both the current `{ status, changedAt }` shape and the legacy bare-string
// format so existing status.json files survive an upgrade. Unknown statuses are dropped.
function parseEntry(value: unknown): Entry | undefined {
  const bare = migrateStatus(value);
  if (isWorkspaceStatus(bare)) {
    return { status: bare };
  }
  if (typeof value === 'object' && value !== null) {
    const { status, changedAt, urgent, lead, claudeSessionId, messagedLast, stage, stagedLast, turnEndedAt } = value as {
      status?: unknown;
      changedAt?: unknown;
      urgent?: unknown;
      lead?: unknown;
      claudeSessionId?: unknown;
      messagedLast?: unknown;
      stage?: unknown;
      stagedLast?: unknown;
      turnEndedAt?: unknown;
    };
    // `stagedLast` used to hold a turn that had ended on a waiting stage at `working`, where nothing
    // would end it now. A row really waiting on a message or background work has `turnEndedAt`;
    // with `messagedLast` but without it, the row predates that mark and is just as stuck.
    const heldByStage = status === 'working' && stagedLast === true && typeof turnEndedAt !== 'number';
    const migrated = heldByStage ? 'needs-feedback' : migrateStatus(status);
    if (isWorkspaceStatus(migrated)) {
      return {
        status: migrated,
        changedAt: typeof changedAt === 'number' ? changedAt : undefined,
        urgent: typeof urgent === 'boolean' ? urgent : undefined,
        ...(lead === true ? { lead: true as const } : {}),
        claudeSessionId: typeof claudeSessionId === 'string' ? claudeSessionId : undefined,
        ...(messagedLast === true ? { messagedLast: true as const } : {}),
        ...(parseStage(stage) ? { stage: parseStage(stage) } : {}),
        ...(typeof turnEndedAt === 'number' ? { turnEndedAt } : {}),
      };
    }
  }
  return undefined;
}

function parseStage(value: unknown): WorkspaceStage | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { name, kind, since } = value as { name?: unknown; kind?: unknown; since?: unknown };
  const parsedKind = stageKindSchema.safeParse(kind);
  if (typeof name !== 'string' || !name || !parsedKind.success || typeof since !== 'number') return undefined;
  return { name: RENAMED_STAGES[name] ?? name, kind: parsedKind.data, since };
}

// A stage renamed in DEFAULT_STAGES: a workspace that was on it keeps its place under the new name.
const RENAMED_STAGES: Record<string, string> = { Review: 'Always on' };

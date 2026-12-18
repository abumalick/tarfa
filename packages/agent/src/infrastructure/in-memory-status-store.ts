import { DEFAULT_WORKSPACE_STATUS, type StageKind, type WorkspaceStage, type WorkspaceStatus } from '@tarfa/contracts';
import type { StatusStorePort } from '../ports/status-store-port';

interface Entry {
  status: WorkspaceStatus;
  changedAt: number;
  // Manual pin flag, orthogonal to status. Absent/false means not urgent.
  urgent?: boolean;
  lead?: true;
  claudeSessionId?: string;
  messagedLast?: boolean;
  stage?: WorkspaceStage;
  turnEndedAt?: number;
}

// Last-write-wins, in-memory. Both hook events and the PWA's setStatus message write here;
// the value resets on agent restart (sessions then show `needs-feedback` until the next hook event).
export class InMemoryStatusStore implements StatusStorePort {
  private readonly statuses = new Map<string, Entry>();
  private readonly listeners: Array<(id: string, status: WorkspaceStatus) => void> = [];

  constructor(private readonly now: () => number = Date.now) {}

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
  }

  getUrgent(workspaceId: string): boolean {
    return this.statuses.get(workspaceId)?.urgent ?? false;
  }

  setUrgent(workspaceId: string, urgent: boolean): void {
    const current = this.statuses.get(workspaceId);
    if ((current?.urgent ?? false) === urgent) {
      return;
    }
    const status = current?.status ?? DEFAULT_WORKSPACE_STATUS;
    // Keep changedAt untouched so pinning never reshuffles the within-group order; a
    // brand-new entry gets `now()` to satisfy the required field.
    this.statuses.set(workspaceId, { changedAt: this.now(), ...current, status, urgent });
    for (const listener of this.listeners) {
      listener(workspaceId, status);
    }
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
      const { lead: _drop, ...current } = this.statuses.get(id) ?? { status: DEFAULT_WORKSPACE_STATUS, changedAt: this.now() };
      this.statuses.set(id, lead && id === workspaceId ? { ...current, lead: true } : current);
    }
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
    this.statuses.set(workspaceId, { changedAt: this.now(), ...current, status, claudeSessionId: sessionId });
  }

  getMessagedLast(workspaceId: string): boolean {
    return this.statuses.get(workspaceId)?.messagedLast ?? false;
  }

  setMessagedLast(workspaceId: string, value: boolean): void {
    if (this.getMessagedLast(workspaceId) === value) {
      return;
    }
    const current = this.statuses.get(workspaceId);
    const status = current?.status ?? DEFAULT_WORKSPACE_STATUS;
    this.statuses.set(workspaceId, { changedAt: this.now(), ...current, status, messagedLast: value });
  }

  getStage(workspaceId: string): WorkspaceStage | undefined {
    return this.statuses.get(workspaceId)?.stage;
  }

  setStage(workspaceId: string, stage: { name: string; kind: StageKind }): void {
    const current = this.statuses.get(workspaceId);
    const status = current?.status ?? DEFAULT_WORKSPACE_STATUS;
    const since = current?.stage?.name === stage.name ? current.stage.since : this.now();
    this.statuses.set(workspaceId, { changedAt: this.now(), ...current, status, stage: { ...stage, since } });
    for (const listener of this.listeners) {
      listener(workspaceId, status);
    }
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
    const { turnEndedAt: _drop, ...current } = this.statuses.get(workspaceId) ?? { status: DEFAULT_WORKSPACE_STATUS, changedAt: this.now() };
    this.statuses.set(workspaceId, value ? { ...current, turnEndedAt: this.now() } : current);
  }

  ids(): string[] {
    return [...this.statuses.keys()];
  }

  forget(workspaceId: string): void {
    this.statuses.delete(workspaceId);
  }

  onChange(listener: (workspaceId: string, status: WorkspaceStatus) => void): void {
    this.listeners.push(listener);
  }
}

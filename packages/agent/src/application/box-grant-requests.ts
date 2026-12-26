import type { GrantHistoryEntry, GrantRequest } from '@tarfa/contracts';

/** A command a box ran under one of its grants, from the host's grant log. */
export interface GrantRun {
  at: string;
  grant: string;
  command: string[];
  stdin?: string;
  code?: number | null;
}

export interface GrantOffer {
  label: string;
  maxMinutes: number;
  /** How the box runs it, e.g. `ssh reader@db.example.com sql …`. */
  use: string;
  /** When the box holds it now, when that ends. */
  until?: string;
}

/** The host's side of a box's grants: its role's offer, giving one, and what ran under them (packages/box, "Grants"). */
export interface BoxGrantsPort {
  /** The role of `box` and the grants it offers; no role, no grants. Throws when the role is unreadable. */
  offers(box: string): { role?: string; grants: Record<string, GrantOffer> };
  /** Gives `box` the grant for `minutes`; resolves to when it ends. */
  give(box: string, grant: string, minutes: number): Promise<Date>;
  /** The commands `box` ran under a grant, oldest first. */
  runs(box: string): GrantRun[];
}

export type GrantOutcome = 'approved' | 'denied' | 'failed' | 'dropped';

export type GrantRequestRecord =
  | ({ event: 'asked' } & GrantRequest)
  | { event: 'decided'; id: string; at: string; outcome: GrantOutcome; until?: string }
  // The workspace is gone: a later one with the same id (and box name) starts a history of its own.
  | { event: 'closed'; workspaceId: string; at: string };

/** Where requests and their outcomes are kept, so a waiting one outlives an agent restart. */
export interface GrantRequestLogPort {
  append(box: string, record: GrantRequestRecord): void;
  /** Every record of every box, each box's in the order appended. */
  read(): { box: string; record: GrantRequestRecord }[];
}

export interface BoxGrantRequestsDeps {
  grants: BoxGrantsPort;
  log: GrantRequestLogPort;
  now(): Date;
  newId(): string;
  /** The set of waiting requests changed: phones are sent it again. */
  onChange(): void;
  /** Tells the box's Claude a decision, as a message into its session; best effort. */
  tell(session: string, box: string, text: string): Promise<void>;
}

const HISTORY_LIMIT = 200;

interface Pending extends GrantRequest {
  box: string;
}

function useOf(grants: BoxGrantsPort, request: Pending): string | undefined {
  try {
    return grants.offers(request.box).grants[request.grant]?.use;
  } catch {
    return undefined;
  }
}

/**
 * Grant requests from boxes, each waiting for a phone to approve or deny it, for as long as that
 * takes. One at a time per workspace; every request needs its own approval, and nothing is renewed
 * on its own.
 */
export class BoxGrantRequests {
  private readonly pending = new Map<string, Pending>();
  // Each workspace with a history not closed yet, and the box it is kept under.
  private readonly open = new Map<string, string>();

  constructor(private readonly deps: BoxGrantRequestsDeps) {
    for (const { box, record } of deps.log.read()) {
      if (record.event === 'asked') {
        const { event: _event, ...request } = record;
        this.pending.set(record.id, { ...request, box });
        this.open.set(record.workspaceId, box);
      } else if (record.event === 'decided') this.pending.delete(record.id);
      else this.open.delete(record.workspaceId);
    }
  }

  /** `session` is the boxed workspace, `box` the box whose channel carried the request. */
  ask(session: string, box: string, req: { grant: string; minutes?: number; reason: string }): string {
    let offers: ReturnType<BoxGrantsPort['offers']>;
    try {
      offers = this.deps.grants.offers(box);
    } catch {
      return 'refused: the role of this box is unreadable on the host';
    }
    if (offers.role === undefined) return 'refused: this box was made with no role, so it has no grants';
    const offer = offers.grants[req.grant];
    if (!offer) {
      const names = Object.keys(offers.grants);
      return `refused: role ${offers.role} offers no grant "${req.grant}"${names.length > 0 ? `; it offers ${names.join(', ')}` : ''}`;
    }
    if (offer.until !== undefined) return `asked: run it as: ${offer.use} (grant ${req.grant} is already yours until ${offer.until}; nothing new was asked)`;
    const minutes = req.minutes ?? offer.maxMinutes;
    if (minutes > offer.maxMinutes) return `refused: grant ${req.grant} lasts at most ${offer.maxMinutes} minutes`;
    if ([...this.pending.values()].some((p) => p.workspaceId === session)) return 'refused: a request of this box is already waiting for the phone';

    const request: GrantRequest = { id: this.deps.newId(), workspaceId: session, role: offers.role, grant: req.grant, label: offer.label, minutes, reason: req.reason, askedAt: this.deps.now().toISOString() };
    try {
      this.deps.log.append(box, { event: 'asked', ...request });
    } catch {
      return 'refused: the host could not record the request';
    }
    this.pending.set(request.id, { ...request, box });
    this.open.set(session, box);
    this.deps.onChange();
    return `asked: the phone was asked for grant ${req.grant} (${minutes} min); the decision comes here as a message, however long it takes. Do not ask again meanwhile; you may go on talking with the user.`;
  }

  list(): GrantRequest[] {
    return [...this.pending.values()].map(({ box: _box, ...request }) => request);
  }

  async decide(id: string, approve: boolean): Promise<{ ok: true } | { ok: false; error: string }> {
    const request = this.pending.get(id);
    if (!request) return { ok: false, error: 'that request is no longer waiting' };
    this.pending.delete(id);
    this.deps.onChange();
    if (!approve) {
      this.record(request, 'denied');
      await this.tell(request, `Your request for grant ${request.grant} was denied on the phone. Do not ask again for this task unless you are told to.`);
      return { ok: true };
    }
    let until: Date;
    try {
      until = await this.deps.grants.give(request.box, request.grant, request.minutes);
    } catch {
      this.record(request, 'failed');
      await this.tell(request, `Your request for grant ${request.grant} was approved, but the host could not give it.`);
      return { ok: false, error: 'the host could not give the grant' };
    }
    this.record(request, 'approved', until.toISOString());
    const use = useOf(this.deps.grants, request);
    await this.tell(request, `Your request for grant ${request.grant} was approved until ${until.toISOString()}${use ? `; run it as: ${use}` : ''}. Once it has ended, ask for it only if the task still needs it.`);
    return { ok: true };
  }

  /**
   * The workspace's requests and what became of them, with what its box ran under a grant since
   * the workspace's first request, oldest first.
   */
  history(workspaceId: string): GrantHistoryEntry[] {
    const requests = new Map<string, Extract<GrantHistoryEntry, { kind: 'request' }>>();
    const since = new Map<string, string>();
    for (const { box, record } of this.deps.log.read()) {
      if (record.event === 'closed') {
        if (record.workspaceId !== workspaceId) continue;
        for (const [id, entry] of requests) if (entry.workspaceId === workspaceId) requests.delete(id);
        since.delete(box);
        continue;
      }
      if (record.event === 'asked') {
        if (record.workspaceId !== workspaceId) continue;
        const { event: _event, ...request } = record;
        requests.set(record.id, { kind: 'request', ...request, outcome: 'waiting' });
        if (!since.has(box)) since.set(box, record.askedAt);
        continue;
      }
      const entry = requests.get(record.id);
      if (!entry) continue;
      entry.outcome = record.outcome;
      entry.decidedAt = record.at;
      if (record.until) entry.until = record.until;
    }
    const runs: GrantHistoryEntry[] = [...since].flatMap(([box, from]) =>
      this.deps.grants
        .runs(box)
        .filter((run) => run.at >= from)
        .map((run) => ({ kind: 'run' as const, ...run })),
    );
    const at = (e: GrantHistoryEntry) => (e.kind === 'run' ? e.at : e.askedAt);
    return [...requests.values(), ...runs].sort((a, b) => at(a).localeCompare(at(b))).slice(-HISTORY_LIMIT);
  }

  /** Drops the requests of boxed workspaces that are gone, and closes their history. */
  prune(alive: ReadonlySet<string>): void {
    for (const p of [...this.pending.values()]) {
      if (alive.has(p.workspaceId)) continue;
      this.pending.delete(p.id);
      this.record(p, 'dropped');
      this.deps.onChange();
    }
    for (const [workspaceId, box] of [...this.open]) {
      if (alive.has(workspaceId)) continue;
      try {
        this.deps.log.append(box, { event: 'closed', workspaceId, at: this.deps.now().toISOString() });
        this.open.delete(workspaceId);
      } catch {
        // Tried again next round.
      }
    }
  }

  private record(request: Pending, outcome: GrantOutcome, until?: string): void {
    try {
      this.deps.log.append(request.box, { event: 'decided', id: request.id, at: this.deps.now().toISOString(), outcome, ...(until ? { until } : {}) });
    } catch {
      // The decision is made; only its line in the history is lost.
    }
  }

  private async tell(request: Pending, text: string): Promise<void> {
    try {
      // Claude drops a body equal to one the same sender sent within 30 s: the request id keeps
      // a second denial of the same grant from vanishing.
      await this.deps.tell(request.workspaceId, request.box, `${text} (request ${request.id})`);
    } catch {
      // The box may be gone; the phone already has the outcome.
    }
  }
}

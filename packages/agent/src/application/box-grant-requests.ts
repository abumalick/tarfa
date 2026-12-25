import type { GrantRequest } from '@tarfa/contracts';

/** The host's side of a box's grants: its role's offer, and giving one (packages/box, "Grants"). */
export interface BoxGrantsPort {
  /** The role of `box` and the grants it offers; no role, no grants. Throws when the role is unreadable. */
  offers(box: string): { role?: string; grants: Record<string, { label: string; maxMinutes: number }> };
  /** Gives `box` the grant for `minutes`; resolves to when it ends. */
  give(box: string, grant: string, minutes: number): Promise<Date>;
}

export interface BoxGrantRequestsDeps {
  grants: BoxGrantsPort;
  now(): Date;
  newId(): string;
  /** The set of waiting requests changed: phones are sent it again. */
  onChange(): void;
  /** Tells the box's Claude a decision, as a message into its session; best effort. */
  tell(session: string, box: string, text: string): Promise<void>;
  lapseMs?: number;
}

/** A request nobody decides lapses: a grant must be approved for the task at hand, not later. */
export const GRANT_REQUEST_LAPSE_MS = 15 * 60_000;

interface Pending extends GrantRequest {
  box: string;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Grant requests from boxes, each waiting for a phone to approve or deny it. One at a time per
 * box; every request needs its own approval, and nothing is renewed on its own.
 */
export class BoxGrantRequests {
  private readonly pending = new Map<string, Pending>();

  constructor(private readonly deps: BoxGrantRequestsDeps) {}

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
    const minutes = req.minutes ?? offer.maxMinutes;
    if (minutes > offer.maxMinutes) return `refused: grant ${req.grant} lasts at most ${offer.maxMinutes} minutes`;
    if ([...this.pending.values()].some((p) => p.workspaceId === session)) return 'refused: a request of this box is already waiting for the phone';

    const id = this.deps.newId();
    const timer = setTimeout(() => this.lapse(id), this.deps.lapseMs ?? GRANT_REQUEST_LAPSE_MS);
    timer.unref?.();
    this.pending.set(id, { id, workspaceId: session, box, role: offers.role, grant: req.grant, label: offer.label, minutes, reason: req.reason, askedAt: this.deps.now().toISOString(), timer });
    this.deps.onChange();
    return `asked: the phone was asked for grant ${req.grant} (${minutes} min); the decision comes here as a message. Do not ask again meanwhile.`;
  }

  list(): GrantRequest[] {
    return [...this.pending.values()].map(({ box: _box, timer: _timer, ...request }) => request);
  }

  async decide(id: string, approve: boolean): Promise<{ ok: true } | { ok: false; error: string }> {
    const request = this.take(id);
    if (!request) return { ok: false, error: 'that request is no longer waiting' };
    if (!approve) {
      await this.tell(request, `Your request for grant ${request.grant} was denied on the phone. Do not ask again for this task unless you are told to.`);
      return { ok: true };
    }
    let until: Date;
    try {
      until = await this.deps.grants.give(request.box, request.grant, request.minutes);
    } catch {
      await this.tell(request, `Your request for grant ${request.grant} was approved, but the host could not give it.`);
      return { ok: false, error: 'the host could not give the grant' };
    }
    await this.tell(request, `Your request for grant ${request.grant} was approved until ${until.toISOString()}: run your command again. Ask again once it has ended, only if the task still needs it.`);
    return { ok: true };
  }

  /** Drops the requests of boxed workspaces that are gone. */
  prune(alive: ReadonlySet<string>): void {
    for (const p of [...this.pending.values()]) if (!alive.has(p.workspaceId)) this.take(p.id);
  }

  stop(): void {
    for (const p of this.pending.values()) clearTimeout(p.timer);
    this.pending.clear();
  }

  private take(id: string): Pending | undefined {
    const request = this.pending.get(id);
    if (!request) return undefined;
    clearTimeout(request.timer);
    this.pending.delete(id);
    this.deps.onChange();
    return request;
  }

  private lapse(id: string): void {
    const request = this.take(id);
    if (request) void this.tell(request, `Your request for grant ${request.grant} lapsed: nobody decided within ${Math.round((this.deps.lapseMs ?? GRANT_REQUEST_LAPSE_MS) / 60_000)} minutes.`);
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

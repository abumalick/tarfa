import type { WorkspaceStatus } from '@tarfa/contracts';
import type { StatusStorePort } from '../ports/status-store-port';
import type { HookEventLogPort, HookMarks } from '../ports/hook-event-log-port';
import type { MarkSet } from './apply-hook-event';

// A turn held on background work reads "Waiting", out of Needs you. Most holds end within
// minutes when the work finishes, but some never do (a loop that cannot end, a wait on someone
// who does not answer), and the turn's last message may need the user all the same.
export const HOLD_LIMIT_MS = 30 * 60_000;

export interface ExpireHeldTurnsDeps {
  store: Pick<StatusStorePort, 'ids' | 'get' | 'set' | 'getTurnEndedAt' | 'getStage'>;
  deferred: Set<string>;
  turnEnded: MarkSet;
  messagedLast: MarkSet;
  stagedLast: MarkSet;
  questionPending: Set<string>;
  dismissed?: Set<string>;
  log?: HookEventLogPort;
}

function marks(deps: ExpireHeldTurnsDeps, status: WorkspaceStatus | undefined, id: string) {
  return {
    ...(status ? { status } : {}),
    deferred: deps.deferred.has(id),
    messagedLast: deps.messagedLast.has(id),
    stagedLast: deps.stagedLast.has(id),
    questionPending: deps.questionPending.has(id),
    ...(deps.dismissed ? { dismissed: deps.dismissed.has(id) } : {}),
    turnEnded: deps.turnEnded.has(id),
  } satisfies { status?: WorkspaceStatus } & HookMarks;
}

// Moves each turn held on background work past the limit to needs-feedback. A turn that ended on
// a message to another session waits on that session, and one on a waiting stage on whoever the
// stage names: both stay held. Returns the ids it moved.
export function expireHeldTurns(deps: ExpireHeldTurnsDeps, now: number): string[] {
  const moved: string[] = [];
  for (const id of deps.store.ids()) {
    const endedAt = deps.store.getTurnEndedAt(id);
    if (endedAt === undefined || now - endedAt < HOLD_LIMIT_MS) continue;
    if (deps.store.get(id) !== 'working') continue;
    // The stage itself, not only `stagedLast`: the tool call that started the background work
    // after `tarfa stage` cleared that mark.
    if (deps.messagedLast.has(id) || deps.stagedLast.has(id) || deps.store.getStage(id)?.kind === 'waiting') continue;
    const before = marks(deps, 'working', id);
    deps.turnEnded.delete(id);
    deps.deferred.delete(id);
    deps.store.set(id, 'needs-feedback');
    moved.push(id);
    deps.log
      ?.append({ workspace: id, event: 'HoldExpired', reason: 'hold-expired', before, after: marks(deps, 'needs-feedback', id) })
      .catch(() => undefined);
  }
  return moved;
}

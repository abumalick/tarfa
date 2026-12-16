import type { WorkspaceStatus } from '@tarfa/contracts';
import type { StatusStorePort } from '../ports/status-store-port';
import type { HookEventLogPort, HookMarks } from '../ports/hook-event-log-port';
import type { MarkSet } from './apply-hook-event';
import { programStatusDecision } from './program-status-decision';

export interface ProgramStatusPane {
  name: string;
  // The pane's OSC 7501 root record and when tmux saw it change; absent with a stock tmux.
  program?: { state: string; changedAt: number };
}

// `idle` is Codex's turn end (and an Esc interrupt).
const TURN_ENDS = new Set(['done', 'error', 'idle']);

export interface ApplyProgramStatusDeps {
  store: Pick<StatusStorePort, 'get' | 'set'> & Partial<Pick<StatusStorePort, 'getStage'>>;
  deferred: Set<string>;
  messagedLast: MarkSet;
  stagedLast: MarkSet;
  questionPending: Set<string>;
  // The phone's dismissals (attentionDecision): never read here, only ended by a new turn.
  dismissed?: Set<string>;
  // The turn-ended mark (applyHookEvent), only logged here. An OSC `working` must not clear it: a
  // late poll can report the turn that has just ended, and a new turn's own hooks clear it.
  turnEnded?: MarkSet;
  // The last record seen per workspace (state and change time), so only a change is applied.
  seen: Map<string, string>;
  // The sessions this rule moved to needs-feedback at a turn end, so the Stop hook landing just
  // after can tell that one from a needs-feedback a permission prompt raised (attentionDecision).
  oscTurnEnded: Set<string>;
  log?: HookEventLogPort;
}

function marks(deps: ApplyProgramStatusDeps, status: WorkspaceStatus | undefined, id: string) {
  return {
    ...(status ? { status } : {}),
    deferred: deps.deferred.has(id),
    messagedLast: deps.messagedLast.has(id),
    stagedLast: deps.stagedLast.has(id),
    questionPending: deps.questionPending.has(id),
    ...(deps.dismissed ? { dismissed: deps.dismissed.has(id) } : {}),
    ...(deps.turnEnded ? { turnEnded: deps.turnEnded.has(id) } : {}),
  } satisfies { status?: WorkspaceStatus } & HookMarks;
}

// Applies each pane's program status when it changes. The first sighting only records it: the
// record has no heartbeat, so after an agent restart it may be hours old. Returns the ids whose
// status it set.
export function applyProgramStatus(deps: ApplyProgramStatusDeps, panes: ProgramStatusPane[]): string[] {
  const changed: string[] = [];
  const present = new Set<string>();
  for (const { name, program } of panes) {
    if (!program) continue;
    present.add(name);
    const key = `${program.state}@${program.changedAt}`;
    const previous = deps.seen.get(name);
    deps.seen.set(name, key);
    if (previous === undefined || previous === key) continue;

    const currentStatus = deps.store.get(name);
    const before = marks(deps, currentStatus, name);
    // A turn end on a waiting stage is held like one after `tarfa stage` (applyHookEvent).
    const heldByStage =
      TURN_ENDS.has(program.state) && deps.store.getStage?.(name)?.kind === 'waiting';
    const decision = programStatusDecision({
      state: program.state,
      currentStatus,
      deferred: before.deferred,
      messagedLast: before.messagedLast,
      stagedLast: before.stagedLast || heldByStage,
    });
    if (decision.reason === 'osc-staged') deps.stagedLast.add(name);
    if (decision.deferral === 'clear') deps.deferred.delete(name);
    if (program.state === 'working') deps.dismissed?.delete(name);
    const turnEnd = decision.reason === 'osc-done' || decision.reason === 'osc-idle';
    if (decision.status && !turnEnd) deps.oscTurnEnded.delete(name);
    if (decision.status && decision.status !== currentStatus) {
      deps.store.set(name, decision.status);
      if (turnEnd) deps.oscTurnEnded.add(name);
      changed.push(name);
    }
    deps.log
      ?.append({
        workspace: name,
        event: 'OSC7501',
        programState: program.state,
        reason: decision.reason,
        before,
        after: marks(deps, decision.status ?? currentStatus, name),
      })
      .catch(() => undefined);
  }
  for (const name of deps.seen.keys()) {
    if (!present.has(name)) deps.seen.delete(name);
  }
  return changed;
}

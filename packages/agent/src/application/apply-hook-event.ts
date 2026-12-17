import type { WorkspaceStatus } from '@tarfa/contracts';
import type { StatusStorePort } from '../ports/status-store-port';
import type { HookEventEntry, HookEventLogPort, HookMarks } from '../ports/hook-event-log-port';
import { attentionDecision, type AttentionDecision, type AttentionReason } from './attention-decision';

function field(claude: unknown, key: string): string | undefined {
  if (typeof claude !== 'object' || claude === null) return undefined;
  const value = (claude as Record<string, unknown>)[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

// Claude Code sends `session_id` on every hook event's payload. Read it defensively (the
// payload is `unknown`) — a missing or malformed field means "leave the last known value
// alone," never "clear it."
function extractSessionId(claude: unknown): string | undefined {
  return field(claude, 'session_id');
}

const MAX_LOGGED_TASKS = 20;
const MAX_LOGGED_CHARS = 200;

function trim(value: string): string {
  return value.length > MAX_LOGGED_CHARS ? `${value.slice(0, MAX_LOGGED_CHARS)}…` : value;
}

// StopFailure's `error` is a string or an object; either way it is what explains the event.
function errorField(claude: unknown): string | undefined {
  if (typeof claude !== 'object' || claude === null) return undefined;
  const value = (claude as { error?: unknown }).error;
  if (value === undefined || value === null) return undefined;
  return typeof value === 'string' ? value : JSON.stringify(value);
}

function loggedTasks(claude: unknown): unknown[] | undefined {
  if (typeof claude !== 'object' || claude === null) return undefined;
  const tasks = (claude as { background_tasks?: unknown }).background_tasks;
  if (!Array.isArray(tasks)) return undefined;
  return tasks.slice(0, MAX_LOGGED_TASKS).map((task) =>
    typeof task === 'object' && task !== null
      ? Object.fromEntries(Object.entries(task).map(([k, v]) => [k, typeof v === 'string' ? trim(v) : v]))
      : task,
  );
}

// Only the fields that place an event: never the prompt, a tool's input or output, or the
// assistant's last message.
function logEntry(
  input: { sessionName: string; event: string; claude?: unknown; agent?: string },
  decision: AttentionDecision,
  before: HookEntryState,
  after: HookEntryState,
): HookEventEntry {
  const { claude } = input;
  const error = errorField(claude);
  const entry: HookEventEntry = {
    workspace: input.sessionName,
    event: input.event,
    agent: input.agent,
    sessionId: field(claude, 'session_id'),
    tool: field(claude, 'tool_name'),
    notificationType: field(claude, 'notification_type'),
    source: field(claude, 'source'),
    subagent: field(claude, 'agent_id') ? true : undefined,
    backgroundTasks: loggedTasks(claude),
    error: error && trim(error),
    reason: decision.reason,
    before,
    after,
  };
  return Object.fromEntries(Object.entries(entry).filter(([, v]) => v !== undefined)) as HookEventEntry;
}

type HookEntryState = { status?: WorkspaceStatus } & HookMarks;

// What applyHookEvent needs of a mark: a Set, or a view over a store.
export interface MarkSet {
  has(id: string): boolean;
  add(id: string): unknown;
  delete(id: string): unknown;
}

interface Marks {
  deferred: Set<string>;
  messagedLast: MarkSet;
  sentDuringTool: MarkSet;
  stagedLast: MarkSet;
  stagedDuringTool: MarkSet;
  questionPending: Set<string>;
  // The sessions whose needs-feedback the phone dismissed; optional, as only WsServer has a phone.
  dismissed?: Set<string>;
  // The sessions whose turn is over while their status is held `working`; optional like `dismissed`.
  turnEnded?: MarkSet;
}

const HOLDS_ENDED_TURN = new Set<AttentionReason>(['stop-background', 'stop-messaged']);
// What can happen while the turn stays over: the mark stands.
const KEEPS_TURN_ENDED = new Set<AttentionReason>([
  'idle-suppressed',
  'notification',
  'permission',
  'subagent-tool',
  'compact',
  'unknown-event',
]);

// The events after which a dismissal no longer speaks for the session: its idle prompt is a new one.
const ENDS_DISMISSAL = new Set(['UserPromptSubmit', 'PreToolUse', 'Stop', 'StopFailure', 'SessionStart']);

// A `tarfa send` runs inside a tool call, whose own PostToolUse arrives after the mark is set and
// would clear it; `sentDuringTool` makes that one PostToolUse leave the mark alone. Under Codex it
// also covers a `write_stdin` poll: one that sees an earlier command exit fires that command's
// PostToolUse with no PreToolUse of its own, and nothing in the payload says it is a poll. So
// there the mark holds until the next PreToolUse, the start of a call made after the send, and
// that call ends it.
export function markSent(marks: Pick<Marks, 'sentDuringTool' | 'messagedLast'>, id: string): void {
  marks.sentDuringTool.add(id);
  marks.messagedLast.add(id);
}

// `tarfa stage` to a waiting stage, the same way: the turn that ends on it waits instead of asking.
export function markStaged(marks: Pick<Marks, 'stagedDuringTool' | 'stagedLast'>, id: string): void {
  marks.stagedDuringTool.add(id);
  marks.stagedLast.add(id);
}

// `tarfa stage` to an active or done stage: the turn waits only if the last stage set was a waiting one.
export function clearStaged(marks: Pick<Marks, 'stagedDuringTool' | 'stagedLast'>, id: string): void {
  marks.stagedDuringTool.delete(id);
  marks.stagedLast.delete(id);
}

// The sessions whose needs-feedback an OSC 7501 turn end set (applyProgramStatus); optional, as
// only WsServer reads OSC.

function state(marks: Marks, status: WorkspaceStatus | undefined, id: string): HookEntryState {
  return {
    ...(status ? { status } : {}),
    deferred: marks.deferred.has(id),
    messagedLast: marks.messagedLast.has(id),
    stagedLast: marks.stagedLast.has(id),
    questionPending: marks.questionPending.has(id),
    ...(marks.dismissed ? { dismissed: marks.dismissed.has(id) } : {}),
    ...(marks.turnEnded ? { turnEnded: marks.turnEnded.has(id) } : {}),
  };
}

// `deferred` holds the sessions parked on background work or on a peer session's reply, so the
// idle notification that follows their Stop can be told apart from a genuine one.
// `deferred` is deliberately in-memory: losing it on restart costs at most one extra "Needs
// you", never a missed one. `messagedLast` holds the sessions whose last main-loop tool call was
// SendMessage; WsServer backs it with the status store, since it also drives a child's
// `waitingOn` that `tarfa ls` reads. `stagedLast` holds those whose last one ran `tarfa stage`;
// durable like `messagedLast`, but it drives nothing else.
// `questionPending` holds the Codex sessions with a question waiting on the user.
// `turnEnded` holds those whose turn is over though `working` is held. It is not `deferred`, which
// outlives the turn that resumes; durable, so the row does not read "Working" again after a restart.
// `log` records every event and its decision; a failed write never affects the decision.
// `oscTurnEnded` holds the sessions whose needs-feedback an OSC 7501 turn end set (applyProgramStatus).
export function applyHookEvent(
  deps: {
    store: Pick<StatusStorePort, 'get' | 'set' | 'setClaudeSessionId'> & Partial<Pick<StatusStorePort, 'getStage'>>;
    log?: HookEventLogPort;
    oscTurnEnded?: Set<string>;
  } & Marks,
  // `agent` names the CLI that ran the hook; absent means Claude Code. `claude` is that CLI's payload.
  input: { sessionName: string; event: string; claude?: unknown; agent?: string },
): { workspaceId: string; status: WorkspaceStatus } | null {
  // Parking resumes with `claude --resume`, so only a Claude Code session id makes a workspace
  // restorable; a Codex one would let it be parked and reopened without its conversation.
  const sessionId = input.agent === 'codex' ? undefined : extractSessionId(input.claude);
  if (sessionId) {
    deps.store.setClaudeSessionId(input.sessionName, sessionId);
  }

  const currentStatus = deps.store.get(input.sessionName);
  const before = state(deps, currentStatus, input.sessionName);
  // A turn that ends on a waiting stage, however the stage was set, waits like one that ran
  // `tarfa stage` last: only a question or a permission prompt raises needs-feedback.
  const heldByStage = input.event === 'Stop' && deps.store.getStage?.(input.sessionName)?.kind === 'waiting';
  const decision = attentionDecision({
    event: input.event,
    claude: input.claude,
    wasDeferred: before.deferred,
    messagedLast: before.messagedLast,
    sentDuringTool: deps.sentDuringTool.has(input.sessionName),
    stagedLast: before.stagedLast || heldByStage,
    stagedDuringTool: deps.stagedDuringTool.has(input.sessionName),
    questionPending: before.questionPending,
    currentStatus,
    endedByOsc: deps.oscTurnEnded?.has(input.sessionName),
    dismissed: before.dismissed,
  });
  if (ENDS_DISMISSAL.has(input.event)) deps.dismissed?.delete(input.sessionName);

  if (decision.deferral === 'set') {
    deps.deferred.add(input.sessionName);
  } else if (decision.deferral === 'clear') {
    deps.deferred.delete(input.sessionName);
  }
  const startsCodexCall = input.agent === 'codex' && input.event === 'PreToolUse' && decision.reason === 'tool';
  const endsMarkedCall = decision.reason === 'tarfa-send' || decision.reason === 'tarfa-stage';
  if (startsCodexCall || (endsMarkedCall && input.agent !== 'codex')) {
    deps.sentDuringTool.delete(input.sessionName);
    deps.stagedDuringTool.delete(input.sessionName);
  }
  if (startsCodexCall) {
    deps.messagedLast.delete(input.sessionName);
    deps.stagedLast.delete(input.sessionName);
  }
  if (decision.messagedLast === 'set') {
    deps.messagedLast.add(input.sessionName);
    deps.sentDuringTool.delete(input.sessionName);
  } else if (decision.messagedLast === 'clear') {
    deps.messagedLast.delete(input.sessionName);
    deps.sentDuringTool.delete(input.sessionName);
  }
  if (decision.stagedLast === 'clear') {
    deps.stagedLast.delete(input.sessionName);
    deps.stagedDuringTool.delete(input.sessionName);
  }
  if (decision.reason === 'stop-staged') deps.stagedLast.add(input.sessionName);

  if (HOLDS_ENDED_TURN.has(decision.reason)) {
    // Each held turn end starts the hold limit over (expireHeldTurns), even one with nothing between.
    deps.turnEnded?.delete(input.sessionName);
    deps.turnEnded?.add(input.sessionName);
  } else if (!KEEPS_TURN_ENDED.has(decision.reason)) {
    deps.turnEnded?.delete(input.sessionName);
  }

  if (decision.question === 'set') {
    deps.questionPending.add(input.sessionName);
  } else if (decision.question === 'clear') {
    deps.questionPending.delete(input.sessionName);
  }

  if (decision.status) {
    deps.store.set(input.sessionName, decision.status);
    deps.oscTurnEnded?.delete(input.sessionName);
  }
  if (deps.log) {
    const after = state(deps, decision.status ?? currentStatus, input.sessionName);
    deps.log.append(logEntry(input, decision, before, after)).catch(() => undefined);
  }
  return decision.status ? { workspaceId: input.sessionName, status: decision.status } : null;
}

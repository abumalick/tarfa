import { readsWaiting, type Workspace, type WorkspaceStatus } from '@tarfa/contracts';
import { msg } from '../i18n.svelte';

// Getters, so each read at a call site takes the current language.
export const STATUS_LABELS: Record<WorkspaceStatus, string> = {
  get 'needs-feedback'() { return msg().status.labels['needs-feedback']; },
  get 'needs-hands'() { return msg().status.labels['needs-hands']; },
  get idle() { return msg().status.labels.idle; },
  get finished() { return msg().status.labels.finished; },
  get review() { return msg().status.labels.review; },
  get blocked() { return msg().status.labels.blocked; },
  get parked() { return msg().status.labels.parked; },
  get working() { return msg().status.labels.working; },
};

// A child waiting on its orchestrator stays `working` (it never alarms the user), but
// "Working" would hide that its orchestrator is the one who must act. A turn that ended on a
// waiting stage, or with work still pending, is held `working` the same way.
type StatusFields = Pick<Workspace, 'status' | 'waitingOn' | 'waiting' | 'turnEnded'>;

export { readsWaiting };

// The status a row is coloured by: a `working` row that reads Waiting gets its own colour.
export function statusTone(ws: StatusFields): WorkspaceStatus | 'waiting' {
  return readsWaiting(ws) ? 'waiting' : ws.status;
}

export function statusLabel(ws: StatusFields): string {
  if (ws.status === 'working' && ws.waitingOn === 'parent') return msg().status.needsOrchestrator;
  if (readsWaiting(ws)) return msg().status.waiting;
  return STATUS_LABELS[ws.status];
}


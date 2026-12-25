// The rules of the box channel, in one place: the in-box script interpolates them and the host
// validates a box's lines against the same values.

// The hook payload keys the host reads (attention-decision, apply-hook-event's log entry and
// LastReplies); everything else a hook carries (prompts, tool input and output, `cwd`, the
// transcript path, `session_id`) stays in the box.
export const BOX_HOOK_FIELDS = [
  // Stop: running tasks decide whether the turn is over.
  'background_tasks',
  // Notification: `idle_prompt` is told apart from a permission prompt.
  'notification_type',
  // PreToolUse/PostToolUse: a subagent's call is told apart from the main loop's.
  'agent_id',
  // Tool events: SendMessage, AskUserQuestion and ExitPlanMode change the status.
  'tool_name',
  // SessionStart: whether a new conversation begins.
  'source',
  // StopFailure: what ended the turn, for the hook-event log.
  'error',
  // Stop and StopFailure: the phone's last reply.
  'last_assistant_message',
] as const;

export const BOX_SEND_ID = /^[0-9a-f]{16}$/;
// A workspace id: a tmux session name Tarfa made (`<folder slug>-<n>`).
export const BOX_SEND_TO = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const MAX_BOX_SEND_BODY_BYTES = 16_384;
// How long `tarfa send` in a box waits for the host's answer: past the host's own delivery
// deadline and a reader's reconnect. A send queued behind a backlog of held lines can still
// outlast it, which is why the timeout says the send may yet be delivered.
export const BOX_SEND_WAIT_MS = 60_000;

// `tarfa grant` in a box: a grant name of its role (the box-name rule), the minutes it asks for and
// why, all untrusted; the phone shows the reason as the box's words.
export const BOX_GRANT_NAME = /^[a-z][a-z0-9-]{0,30}$/;
export const MAX_BOX_GRANT_REASON_CHARS = 500;
export const MAX_BOX_GRANT_MINUTES = 1440;

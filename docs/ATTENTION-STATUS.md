# Attention status and hooks

How a workspace's status (working, Needs you, Needs orchestrator) is decided from Claude Code and Codex hooks and from OSC 7501, and the kill guard `install-hooks` adds. Each bullet records a decision; read it before changing that code.

- Install Claude Code hooks on each agent machine: the agent CLI `install-hooks` command.
- **Attention status self-heals via tool hooks:** the attention state is last-hook-wins
  (`attention-decision.ts`). `UserPromptSubmit`/`PreToolUse`/`PostToolUse` → `working`,
  `Notification` and `Stop` → `needs-feedback` ("Needs you"). A bare `Stop` only means the
  turn ended, **not** that the task is done, so it maps to `needs-feedback`. **`finished`
  is a manual status the user sets from the PWA StatusPicker** — no hook emits it (a trailing
  `Stop` would overwrite anything Claude tried to set, so auto-`finished` isn't possible
  without a side channel; intentionally out of scope). Mapping `Pre`/`PostToolUse` to
  `working` is what unsticks a stale "Needs you" after a mid-task permission/idle
  `Notification` once Claude resumes — keep these five registered in `install-hooks.ts`, beside the two
  that end a stale `working`: **`StopFailure`**, which Claude Code fires *instead of*
  `Stop` when an API error (usage limit, overload, dropped connection) ends the turn, maps to
  `needs-feedback`; and **`SessionStart`** with source `startup`/`resume`/`clear`/`fork` (a new
  `claude` process or conversation, which has none of the old one's background tasks) drops all
  three marks and turns a `working` into `needs-feedback`, leaving any other status
  alone. Source `compact` fires
  mid-turn on auto-compaction and changes nothing. An Esc interrupt fires no hook at all, so it
  still leaves `working` behind unless tmux reports OSC 7501 (next item).
- **A tmux patched for OSC 7501 is a second status source; the hooks stay.** Claude Code and
  Codex report their status with OSC 7501 (Program Status Protocol); stock tmux drops it and never
  answers the probe Claude waits for. `deploy/tmux-osc7501/` patches tmux to answer the probe and
  keep each pane's record as `#{pane_program_state}`/`#{pane_program_time}`, which the agent reads
  in `listSessions` on every tick, phone connected or not (`applyProgramStatus`). Rules in
  `program-status-decision.ts`; build, rules and cutover in `docs/TMUX-OSC7501.md`. Things not to
  "simplify": **only a change is applied, and a first sighting only records** (no heartbeat: an
  hours-old `done` must not overwrite `status.json` after an agent restart, nor a `finished` the
  user set; the change time is in the key, since a whole turn fits between two polls); **a turn
  end yields to the deferral, `messagedLast` and the waiting hold** (OSC says `done` while a
  background shell runs, while a child waits on its orchestrator, and on a waiting stage); `idle`
  moves only a `working` session, to `needs-feedback` (Codex says `idle` at a turn end), and
  yields to the waiting hold; **a deferring `Stop` sets `working` only
  over a needs-feedback that an OSC turn end set** (the in-memory `oscTurnEnded` mark): OSC's
  `done` lands before the Stop hook's curl, so a poll in that gap would leave `needs-feedback`
  while the shell runs, but a needs-feedback from a permission prompt or an OSC `blocked` (a
  background subagent asking) must stand, or the prompt waits behind "working". A titled `tarfa spawn` locks the pane title
  with `allow-set-title off` (3.5+) rather than `CLAUDE_CODE_DISABLE_TERMINAL_TITLE`, which also
  silences Claude's OSC 7501; the env switch remains on an older tmux. A boxed pane's record is
  never read: a box's status report is untrusted (docs/BOXES.md), and a boxed workspace's status
  comes from its hooks alone (next item). The agent's tests never
  need the patched binary: `tmux-adapter.osc.test.ts` runs only with `TARFA_TMUX_OSC` set.
- **A box's hooks come over its box channel, not `POST /hooks`.** A box has no `tarfa-hook.sh`
  and cannot reach the hooks port: its Claude's hooks append to the box's event log, which the
  agent reads (`docs/BOXES.md`, "The box channel") and hands to the same `applyHook`, with no
  `agent`, as Claude Code's own hooks. The workspace is the one whose box the line came from;
  only the payload fields the rules read cross, and events outside `HOOK_EVENTS`, or past 20 a
  second per box, are dropped. With the OSC 7501 record ignored, an Esc interrupt
  leaves a boxed workspace `working`.
- **Every hook event is logged with the rule that decided it.** `applyHookEvent` appends one
  JSON line per event to a gitignored `~/.tarfa/hook-events.jsonl` (`FileHookEventLog`, moved to
  `.1` past 50 MB): workspace, event, session id, tool, notification type, source, whether a
  subagent made the call, the Stop's `background_tasks` (trimmed), a `StopFailure`'s `error`,
  the `reason` (`AttentionReason`), and the status and three marks before and after. Never the
  prompt, a tool's input or output, or the assistant's message. It is what answers "why is this
  workspace still `working`": `rg '"workspace":"perch-xxxx"' ~/.tarfa/hook-events.jsonl | tail`.
  Best-effort: a failed write never changes the decision or the 204. No PWA/UI.
- **A session parked on background work stays `working`, and the 60s idle notification must
  not undo it.** `tarfa-hook.sh` forwards Claude's hook stdin verbatim as a nested `claude`
  object on `POST /hooks`; `attention-decision.ts` reads `background_tasks` from it. A `Stop`
  with a running or pending task the session is **waiting on** leaves the session at `working`
  and marks it deferred in an in-memory `Set` on `WsServer`. That is a task of type `shell`
  (backgrounded Bash, and also the Monitor tool and `until` loops), `subagent`, `workflow`,
  `teammate` or `cloud session`, or one naming a `server` (an MCP monitor or task). **A watched
  artifact is a `monitor` task with no `server` that lasts the session's whole life**, so it
  must not count: it pinned every session with a `⧉` watch at `working` until closed. Nor do
  Claude's housekeeping kinds (`dream`, `auto-mode scan`, `memory import`) or any kind not on
  the list: a wrong "Needs you" costs a glance, a wrong `working` hides a waiting session
  indefinitely. (Kinds read from the claude 2.1.310 Stop payload builder.) This is **not** an LLM judgement — the Stop payload carries the answer
  as data (`background_tasks`, `last_assistant_message`, `session_crons` — all undocumented,
  so read defensively; anything unexpected falls back to `needs-feedback`, i.e. the old
  behaviour). **Claude Code emits a `Notification` with `notification_type: 'idle_prompt'`
  exactly 60s after every `Stop` — even while a background task is still running** — so
  without suppressing that one on a deferred session the feature would silently die after a
  minute. Only `idle_prompt` is suppressed; permission prompts always get through. And
  `Pre`/`PostToolUse` must **keep** the deferral (they don't clear it): a background
  subagent's own tool calls fire them in the parent session after its `Stop`, and clearing
  there would re-open the 60s hole for the subagent case. The deferral `Set` is deliberately
  in-memory — losing it on restart costs one extra "Needs you", never a missed one.
  **`tarfa-hook.sh` posts only when the pane named by `$TMUX_PANE` has its own process among
  the script's ancestors.** `$TMUX`/`$TMUX_PANE` alone prove nothing: an untargeted
  `tmux display-message -p '#S'` resolves to the most-recently-active session, and Codex runs
  hooks in a shared daemon that kept the environment of whichever pane started it. Both stamped
  statuses onto unrelated workspaces. Changing the script means re-running `install-hooks` per
  machine (it copies it to `~/.tarfa/tarfa-hook.sh`).
  **A turn that ends right after a main-loop `SendMessage` defers the same way.** That is a
  session waiting on another Claude session's reply (a spawned child on its orchestrator, an
  orchestrator on its children; see the `tarfa-orchestrate` skill), not on the user. The fact
  is a second marker (`messagedLast`), set by a main-loop `PostToolUse` of
  `SendMessage`, cleared by the next main-loop tool call starting or finishing and by
  `UserPromptSubmit` (the reply arrives as one). Without the `PreToolUse` clear, a child that sent a
  progress note and started a long test read "Needs orchestrator" for the whole test. It must stay separate from the deferral `Set`, because tool calls keep
  the deferral but change this. Unlike the other two marks it is **durable**, an entry field in
  `status.json` (pruned with its entry), because it is what derives a child's
  `waitingOn: 'parent'` ("Needs orchestrator"), which the PWA and `tarfa ls` both show. Accepted
  cost: a child whose last act was its final report stays `working` until it is closed.
- **A turn held `working` reads "Waiting" once it is over (`turnEnded`).** The hold keeps a
  session out of Needs you while a background task runs or another session owes it a reply, but
  "Working" also claimed the agent was busy, for hours or, behind a loop that never ends, for
  days. A `Stop` decided `stop-background` or `stop-messaged` sets a durable mark, sent as
  `Workspace.turnEnded`; a prompt, a main-loop tool event, any other turn end and `SessionStart`
  (not `compact`) clear it. The status stays `working`. Things not to "simplify": **it is not the
  deferral**, which outlives the turn that resumes and dies with the agent; **it is not `waiting`**,
  which `tarfa wait` reports as a stop, and a child whose tests run in the background has not
  stopped (`tarfa ls` does show both as `waiting`); **OSC `working` does not clear it**, because
  a poll landing just after the `Stop` can report the turn that has just ended, and the mark would
  be lost until the next one.
- **A background hold lasts 30 minutes at most (`hold-expired`).** "Waiting" keeps the row out
  of Needs you, and some holds never end (a loop that cannot finish, a wait on a reply that never
  comes) or end on a message that needed the user after all, often a decision with no question
  mark. The poll moves a `working` row whose turn ended on background work 30 minutes ago to
  `needs-feedback` and drops its deferral and mark, logged as a `HoldExpired` event. The store keeps
  when the turn ended (`turnEndedAt` in status.json), so a restart does not start the count over;
  each held turn end does, even one the session reached with no prompt or tool since the last. A hold on a message to another session (that session owes the reply) or
  on a waiting stage (the agent chose it; read from the stage itself, since the tool call that
  starts the background work after `tarfa stage` clears `stagedLast`) is left alone. Most holds end well before the limit,
  when the work finishes and the session resumes; one that resumes after it just goes back to
  `working`. The phone's "Waiting" pick sets the same mark, so it, too, comes back after 30
  minutes, counted from the last pick; any other pick clears it. On a needs-feedback row it also
  dismisses, or the turn's idle prompt would bring the row straight back.
- **A question in the closing paragraph beats the background hold (`stop-question`).** The turn
  asks the user, so it ends as needs-feedback with no deferral, whatever still runs. Read from
  `last_assistant_message` (never logged): the last paragraph, code and links removed, holding a
  question mark, not only ending on one, since "Should I merge? I recommend yes." is common. A
  wrong hit costs a glance. A question followed by another paragraph or a list of options is missed. It applies to the background hold alone: after a message to another
  session the question is that session's, and a waiting stage keeps the rule below. Accepted hole:
  a question left unanswered is hidden again if a later turn ends on background work without
  repeating it.
- **Activity and stage are separate; hooks never write the stage.** `status` is the activity
  (hook-driven); the stage (`name`, `kind` active/waiting/done, `since`) is its own field in the
  workspace's `status.json` entry, set only by `tarfa stage` (`set-stage.ts`) or the phone's
  `setStage`. Before this split every hook overwrote a manual review/blocked/finished, usually at
  the next prompt. A stored `review`/`blocked`/`finished` status is left alone by the agent and
  mapped to a stage kind for display by the phone.
- **A turn that ends on a waiting stage is "waiting", not "Needs you" (`stagedLast`).** A
  `tarfa stage` to a `waiting` stage sets a durable mark (`stagedLast`, in the status store like
  `messagedLast`, but separate from it: that one derives `waitingOn: 'parent'`). A `Stop` with the
  mark set and no later tool call holds `working` and sets the deferral (reason `stop-staged`), so
  the 60 s `idle_prompt` is suppressed; the OSC `done` yields to it (`osc-staged`). The phone
  shows it as `waiting: true`. Like `sentDuringTool`, `stagedDuringTool` makes the PostToolUse of
  the Bash call that ran the command leave the mark alone; any later tool call and a prompt clear it, as do `StopFailure` and `SessionStart` (`DROP_MARKS`). A
  permission prompt or a question does not clear it: it sets needs-feedback, which reads Needs you
  (the phone shows waiting only over `working`), and the mark drops at the next tool call. **Only the last stage set
  decides:** a non-waiting `tarfa stage` (active or done) in the same turn clears an earlier
  waiting mark (`clearStaged`), so a turn that ends on "In progress" asks as usual; a phone pick
  of an active or done stage clears it too, so the row stops reading "Waiting". **A turn that
  ends while the workspace sits on a waiting stage is held the same way, however the stage was
  set** (a phone pick, or a `tarfa stage` followed by more tool calls): `Stop` and the OSC `done` or
  `error` treat the stage as the mark and set it, so the row reads "Waiting" instead of
  climbing to Needs you each time the agent finishes. Only a question or a permission prompt
  raises it. An active or done stage ends a turn as usual. The hold lasts as long as the stage:
  an agent given new work on a task in review must set an active stage first (the
  `tarfa-stages` skill says so), and with the stages view off the phone shows "Waiting" with no
  stage beside it. Accepted
  hole: a waiting stage set last, then a question in the closing text, stays out of Needs you; the
  `tarfa-stages` skill tells the agent to use the question tool, which always raises "Needs you".
- **A phone pick that holds a row must outlast the turn's `idle_prompt`, through its own
  mark.** Claude Code sends an `idle_prompt` about 60 s after a turn ends; the Notification branch
  only suppressed it for a deferred session, so a pick flipped back to needs-feedback. The phone's
  Waiting, and a waiting stage picked on a row that is in needs-feedback, set an in-memory
  `dismissed` mark instead of the deferral. The stage pick also sets `working` and `stagedLast`, so
  the row reads "Waiting" as if its turn had ended on that stage; an active or done pick on a row
  held by its stage alone, its turn over (`turnOver`: the staged mark also stands while the turn that
  ran `tarfa stage` goes on), puts it back to needs-feedback, since "Working" would claim a run that
  is over. A done pick never hides a row: like a done stage the agent sets, it reads Needs you, in the
  section of rows ready to close. The `dismissed` mark suppresses every `idle_prompt` until it is cleared, by
  `UserPromptSubmit`, `PreToolUse`, `Stop`/`StopFailure`, `SessionStart`, OSC `working` or the
  close. **It is deliberately not the deferral**: the deferral also holds the OSC `done` and the
  `Stop` decision, so reusing it would keep a dismissed row `working`; the OSC decision never
  reads `dismissed`. In-memory like the deferral: losing it on restart costs one extra "Needs
  you", never a hidden prompt.
- **`install-hooks` also installs a kill guard (`tarfa-guard.sh`, a `PreToolUse` hook on `Bash`
  for Claude Code and Codex).** A workspace session once ran `pkill -f "x"`, which matches
  nearly every command line: it took down the tmux server, the agent and every other session in
  one second. Everything runs as one Linux user, so nothing at the OS level can stop that; a
  private PID namespace per pane would, but breaks `sudo` in workspaces and `tarfa-hook.sh`'s
  pane-ancestry check (the pane pid tmux reports would be outside the namespace). The guard
  refuses `pkill`, `killall`, `kill -1`, `xargs kill`, `kill $(pgrep|pidof …)` and `tmux
  kill-server`/`kill-session -a` without `-S`/`-L`, including behind `sudo`/`env`/`sh -c`, and
  tells the session to `pgrep -af` then `kill <pid>`. It acts only when `$TMUX_PANE` is set, and
  is an accident guard, not a boundary. Its splitter (awk, so it runs on macOS's bash 3.2 and
  BSD tools) keeps a quoted string whole, so `rg "pkill|killall"` or a commit message naming
  these commands is not refused (refusing those taught sessions to route around the hook), and
  checks a `sh -c` script as its own command line. It also refuses the two plain routes to
  another session's authority (docs/MESSAGING.md): a raw socket client (`nc`, `ncat`, `socat`,
  `curl`) whose command names a message socket (`cc-socks/`, `.tarfa/inbox/`,
  `app-server-control/`; a client on any other socket passes), and `tmux set`/`set-option`/
  `setw`/`set-window-option` of `@tarfa_parent`, `@tarfa_codex_thread` or `@tarfa_box` (the box
  a close collects, docs/WORKSPACES.md) on the default server;
  it points at `tarfa send` and `tarfa spawn --child`. It parses the JSON without `jq`, like
  `tarfa-hook.sh`. Table-tested in `tarfa-guard.test.sh`; re-run `install-hooks` per machine,
  and re-trust the Codex hooks in `/hooks`.
- **Codex reports status through the same hook script, with `codex` as a third argument.**
  `install-hooks` also writes Codex's `hooks.json` where its home exists (`infrastructure/codex-home.ts`:
  `CODEX_HOME` from agent.env or the environment, else the login shell's, else `~/.codex`; the agent
  reads it once at startup, and the app-server socket is found there too, connected through its
  link's short `/tmp/codex-daemon-<uid>/` target since node refuses a socket path over 107 bytes); Codex runs nothing
  until the user trusts the hooks in `/hooks` (hash-keyed, so re-trust after a change). Three
  differences from Claude Code, all observed on Codex 0.162:
  - **Hooks run outside the pane unless Codex is started with `--no-daemon`**, which the create
    form adds. Under the shared daemon the hook posts the payload's `session_id` as `thread`
    instead of a session name, and `/hooks` maps it through `@tarfa_codex_thread`; a thread no
    workspace recorded changes nothing (`docs/MESSAGING.md`, "Codex delivery").
  - **A question is asynchronous.** `request_user_input_async`'s `PostToolUse` fires as soon as
    the question is shown, then the model sleeps on `clocksleep`; the answer arrives as a
    `UserPromptSubmit`. A third in-memory marker (`questionPending`) holds `needs-feedback`
    across those tool events. It is the opposite of the deferral (stay `needs-feedback` despite
    tool events, versus stay `working` despite `Stop`), so keep the two separate.
  - **Approval is `PermissionRequest`, with no `Notification`.** It fires under an automatic
    reviewer too, so an auto-approved call flashes "Needs you" for a second until `PostToolUse`.
    A subagent's request still maps to `needs-feedback`: the user is the one asked. `SessionEnd`
    is not registered: it can fire late, from a newer Codex process.
- **A subagent's tool calls must not stamp the parent workspace's status.** `PreToolUse`/
  `PostToolUse` fire in the **parent** session for a subagent's own tool calls, carrying an
  `agent_id`/`agent_type` pair that is absent on the main loop's calls. Mapping those to
  `working` meant that whenever a session sat blocked on a question with a background subagent
  still running, the subagent's next tool call (seconds later) silently overwrote the
  `needs-feedback` the block had just raised — so the workspace showed `working` with a prompt
  waiting on screen, indefinitely. `attentionDecision` now returns `status: null` for any tool
  event carrying an `agent_id`, leaving the parent's status alone. Read `agent_id` defensively;
  it is undocumented.
- **A pending multiple choice is read off the tool name, not a notification.** Claude blocks
  indefinitely on `AskUserQuestion`/`ExitPlanMode` waiting for the user to pick an option, and
  (from v2.1.200) these never auto-time-out. A `Notification` with
  `notification_type: 'permission_prompt'` *is* emitted for them on 2.1.215 — but a few seconds
  late and undocumented for `AskUserQuestion`, so it is not the primary signal. `PreToolUse` for
  those two tools maps straight to `needs-feedback`; the matching `PostToolUse` (which fires only
  once the user has answered) returns the session to `working`. Both checks are skipped for
  subagent calls, so a subagent's own question never speaks for the parent.

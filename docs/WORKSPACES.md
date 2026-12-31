# Workspaces: lifecycle, parking, ids and the tarfa CLI

How workspaces are created, closed, parked, recovered, named and linked, and the `tarfa` CLI that drives them. Each bullet records a decision; read it before changing that code.

- **Hidden folders are per-machine, file-based config — not a protocol/PWA feature.** A
  gitignored `~/.tarfa/hidden-folders.json` (JSON array of folder names) on each agent
  machine hides matching projects from workspaces, recent paths, and the folder picker
  (`is-hidden-path.ts`: any path segment equal to a listed name is filtered). Read fresh
  from disk on every call (`FileHiddenFoldersStore`) — no caching, so edits take effect
  immediately with no agent restart. Missing or malformed file → empty list (opt-in;
  filtering only activates once the file exists). Manage it directly on each machine (there's
  no CLI/PWA UI to edit it), and set it up separately per machine — nothing syncs it.
- **The create form's folder picker also hides dot-folders**, in the PWA (`FolderPicker`), not
  the agent: the file browser shares `browseDir` and keeps showing them. The picker's
  "already exists" check still counts the hidden ones.
- **The Create Workspace command list is per machine: detected CLIs plus remembered ones.**
  The PWA sends `listLaunchers` each time the form opens (`askCreateData`) and the agent answers
  `launchers {detected, custom}`. `detected` is `claude`/`codex` resolved **through the login
  shell** (`$SHELL -lc 'command -v …'`) — the service's own PATH lacks `~/.local/bin`, so
  walking it would hide Claude. Only the shell's exit 1 means "absent": a failing profile, a
  timeout or an unstartable shell keeps the CLI offered, since hiding Claude would silently make
  Bash the form's default. A PATH set only in `.zshrc` is invisible to a login shell. Bash is always
  offered. `custom` is a gitignored `~/.tarfa/launchers.json` (capped at 20): a `create` carrying
  `remember: true` — set only when the Custom radio was used — adds its command after the
  workspace exists, unless it is exactly `bash`/`claude`/`codex` (so `claude --resume` typed as
  Custom is kept). A remembered command runs as typed, with no model picker; `forgetLauncher`
  removes one. An agent that predates this never answers, and the PWA keeps the fixed
  Claude/Codex/Bash list. Needs an agent restart per machine.
- **The create form's `--model` value must stay single-quoted.** `CreateWorkspace.svelte`
  builds `claude --model '<value>'`, and two Claude entries carry Claude Code's `[1m]`
  suffix — `opus[1m]` (the default) and `sonnet[1m]`. That suffix used to be what bought the
  1M window, the bare alias being the *smaller* 200K one despite looking canonical; Opus 5
  and Sonnet 5 are now natively 1M, so the CLI strips the suffix for them and it buys nothing.
  It is kept because it is what ships and works — the window is what matters here (Claude Code
  never errors at the context limit, it silently autocompacts, so a small window costs
  fidelity rather than raising an error anyone would notice), and re-testing the default
  launch command to win a cosmetic tidy is a bad trade. The suffix is **not** a safety net for
  a future non-native-1M model: on one of those the CLI passes it through as a request for the
  1M beta, which a model without a 1M window rejects — `claude-haiku-4-5[1m]` returns
  a 400 because Haiku 4.5 is a 200K model, which is also why Haiku is the one 200K entry in the picker. tmux runs the command string through the login shell, and brackets
  are a glob pattern there: under zsh an unmatched glob aborts the whole command line, so an
  unquoted `opus[1m]` means the session dies before `claude` ever starts — and because the
  command *is* the pane's process, the workspace vanishes from the list instantly. The quote
  is applied to **every** model, not just this one, so the next value someone adds can't
  reintroduce it; it lives at the build site rather than in `value`, which doubles as the
  radio's identity. `resumeCommand`'s whitespace split preserves it, so park/unpark is safe
  (guarded by a test). Verified against zsh through `tmux new-session`, not just in jsdom.
- **Workspace lifecycle log — a durable record of every closed workspace.**
  One JSON line per workspace that stops existing — id, name, project path, machine id,
  created/closed timestamps, a reason, the last known attention status, the Claude session id and
  the command — in a gitignored `~/.tarfa/workspace-log.jsonl` (`FileWorkspaceLogStore`). Reasons:
  `closed-by-user` (an explicit close from the PWA or `tarfa close`), `exited` (the process ended
  on its own: the out-of-memory killer, a crash, `/exit`, a manual `tmux kill-session`) and
  `server-lost` (below). An explicit close snapshots via `WsServer.forgetWorkspace(id)` *before*
  killing the tmux session (tmux can't answer afterward) and falls back to a fresh tmux lookup if
  the workspace was closed within its first title-poll tick. **`exited` is written by
  `trackLiveWorkspaces`, not the title poll:** it runs every tick with or without a phone, and at
  startup, from `live.json`, so an exit while the phone is in the background or the agent is
  restarting is still on record (the title poll returns at once with no phone, and only knew
  workspaces held in memory). A workspace missing under the same tmux server is logged `exited`
  once (the snapshot is rewritten without it). A close removes the snapshot entry, and
  `WsServer.closed` keeps a tick that read the snapshot just before from logging it `exited`
  for CLOSING_MS; a park needs no mark, since its record is written before the kill. A poll
  landing between the close's forget and its async tmux kill does not take the workspace back:
  `WsServer.closing` holds it until tmux stops listing it (at most 10 s). Only an explicit close
  sets it: an unpark revives the same id, which the poll must go on following. Log writes are
  best-effort and fail silently by design.
- **Recently ended workspaces (`AGENT_FEATURES.endedWorkspaces`).** The PWA folds them in a
  "Recently ended" group after Parked, with a link to `docs/SETUP-MACHINE.md` step 2 (memory
  caps). `listEndedWorkspaces` reads the log back: the latest line per id, kept when it is
  `exited` or `server-lost` (one lost with its server that could not be parked), at most 7 days
  old, the id neither live nor parked, the folder not hidden; newest
  first, at most 20. **Resumable** only with a Claude session id whose transcript is still under
  `~/.claude/projects` (Claude Code deletes old ones; resuming a missing one would start blank),
  not boxed (its Claude ran in the box) and not Codex. `resumeEnded` writes a parked record from
  the line (`command` kept, plain `claude` for older lines) and sets `parked`; the phone then
  opens it and the attach-time `unparkWorkspace` resumes it — no second resume path. No dismiss:
  entries age out. The PWA asks `listEnded` on connect and after each `closed`.
- **Parking a workspace — stop the session, keep the conversation.** Setting a workspace's
  status to `parked` (renamed from `postponed`) kills its tmux session to free the `claude`
  process, and snapshots what's needed to revive it — id, name, path, command, and the
  captured `claudeSessionId` — into a gitignored `~/.tarfa/parked.json`
  (`FileParkedStore`). `listWorkspaces` unions parked records with live tmux sessions, so
  a parked workspace stays in the list with no protocol change, no new `Workspace` field,
  and no PWA logic — and the disappearance poll never sees it vanish, so it logs no
  spurious `exited`. Opening it recreates the session with `--resume` injected into the
  **original** command (`claude --model 'opus[1m]' --resume <id>`, preserving flags), then
  clears the record, run under `/bin/sh -c` whatever the default-shell (fish has neither `$?`
  nor `{ }`). Its fallback, `|| { [ $? -ge 128 ] || exec <cmd>; }`, starts a fresh
  session only when `--resume` failed with an error (a stale id): a session killed by a signal
  (SIGKILL from the out-of-memory killer is 137) ends instead, so it is logged `exited` and can be
  resumed again rather than replaced by a blank conversation. **The name is put back and held:** a workspace's name is its pane title,
  and the resumed Claude writes a new one at once (the bare id for a `--name perch-…` spawn, a
  fresh summary otherwise), so unpark sets `✳ <parked name>` (the glyph is what makes
  `deriveWorkspaceName` trust it) and locks it with `allow-set-title off` on tmux 3.5+. The lock
  applies to **every** unpark: the record cannot tell an explicit `--title` from a name Claude
  chose, and a frozen name the user knows beats one that moves to something they do not; the
  cost is that an unparked workspace stops renaming itself. On an older tmux the title is set
  unlocked and may not hold: the spawn's `CLAUDE_CODE_DISABLE_TERMINAL_TITLE` prefix would cover
  only the left half of `<cmd> --resume <id> || exec <cmd>`, and it silences OSC 7501 too.
  `tarfa unpark <id>...` opens parked workspaces from a shell through the same path, by asking
  the running agent (`POST /unpark`, the hooks secret): the agent holds `status.json` in memory
  and writes `parked.json`, so a CLI writing either would race it, and only the agent tells the
  phones. **The parked record — not `status === 'parked'` — is the source of
  truth for behavior:** the rename migration relabels pre-existing live workspaces to
  `parked` with no record, so status-keyed logic would try to recreate a live session on
  attach. The unpark command carries a `|| exec <original>` tail because
  `claude --resume <unknown-id>` is a hard error that would otherwise destroy the
  workspace. **A known `claudeSessionId` is required to park at all** — without one the
  conversation could not be resumed, so parking would free the resources and silently throw
  the conversation away, which is worse than not parking; `parkWorkspace` returns
  `not-restorable` and the agent sends an `error` the PWA shows as a dismissible banner
  (`ActionErrorBanner`, fed by `store.actionError` — the fallback arm of the `error` handler,
  for refusals no view owns). The id arrives with the first Claude Code hook event, so a
  workspace becomes parkable once it is used; non-Claude workspaces (Codex, zsh) cannot be
  parked. Codex hooks report status too, but their `session_id` is never recorded
  (`applyHookEvent` skips it for `agent: 'codex'`): unparking would run `claude --resume` on it. `FileStatusStore`
  migrates the old `postponed` literal on read, since nothing syncs config between machines.
  At agent startup, `reconcileParked` kills any tmux session whose id collides with a
  parked record — the one case is tmux-continuum resurrecting a parked id as a Claude-less
  shell on restart — so the parked record stays the single source of truth. Requires an
  agent rebuild + restart per machine.
- **Workspaces lost with the tmux server come back parked.** Everything dies with the tmux
  server — a reboot, or a session's own `pkill -f <pattern>` matching `tmux -D` — usually with
  the agent beside it, so the disappearance poll never sees them go, and the startup prune then
  drops their status entries (and session ids). `trackLiveWorkspaces` keeps a gitignored
  `~/.tarfa/live.json` (`FileLiveSnapshotStore`): every live workspace in the parked-record shape,
  plus the server's identity (`TmuxPort.serverId`, `#{pid}:#{start_time}` from
  `display-message`, which an empty but running server still answers). It runs at startup
  **before** `reconcileParked` and the prune, and on every poll tick **before** `pollTitles`,
  connected client or not. **The server identity is the discriminator:** a workspace missing
  while the same server runs is an ordinary exit, logged `exited` (above); one missing after the
  identity changed (or with no server) is logged `server-lost` and, when its Claude session id
  is known, written to `parked.json`, so the PWA lists it as parked and opening it resumes the
  conversation. A session present on the new server without `@tarfa_command` counts as lost too
  (tmux-resurrect's bare shell), and `reconcileParked` kills it. An explicit close or park drops
  the entry at once (`forgetWorkspace`). Accepted edge: on a machine whose tmux server exits
  with its last session, that last workspace exiting on its own comes back parked; close it.
  Nothing reopens on its own: starting every lost `claude` at once is a real memory cost.
- **A boxed workspace never starts `claude` on the host** (`tarfa spawn --box`: a session tagged
  `@tarfa_box=<box>` with `@tarfa_command` `box`, whose pane only re-attaches to the box, through
  the filtering attach proxy: docs/BOXES.md).
  - **From the phone**, the create form's "Run in a box" switch (shown for the Claude launcher on
    an agent advertising `boxes`) sends `create` with `box: true`, which takes `tarfa spawn
    --box`'s path (`startBoxedWorkspace`) with an empty brief: Claude Code starts with none. Only
    the Claude launcher's own command (`claude`, or `claude --model '<model>'`) is accepted; the
    model is taken from it. Refusals carry codes the phone words (`boxes-unavailable`,
    `boxes-need-title-lock`).
  - **Close** collects the box after the kill, and after the pane's scope is reaped (an attach
    loop that outlived the kill would retry into a box being removed): `BoxBackend.collect`
    fetches its commits into `box/<box>` and removes it. Before any removal, fetched or not, it
    runs `git -c status.showUntrackedFiles=normal status --porcelain` and `git rev-list --count
    --all --not HEAD` in the box, and keeps it (`kept: 'dirty'`, with the fetched count) when
    either finds something: changes, untracked files, a stash or another branch. It also keeps
    it when the fetch or either check fails. Every error built from the box's output is passed
    through `printable` (no terminal escapes) before it reaches the log or `tarfa close`. The
    quick ssh steps (`git status`, `git rev-list`, `docker rm`, the image check, the box list) time out after
    60 s; the bundle fetch has only the guest exec's 10-minute bound. The closed entry waits for the collect and carries its result
    (`box: {name, fetched, removed, kept?, error?}`). The phone's close stays detached
    (`finishClose`); `POST /close` awaits the scope's reap, then the collect (only the browser
    teardown stays detached), and answers with `box`, so `tarfa close` prints one of:
    - `box <box>: fetched <n> commit(s) into box/<box>, removed`
    - `box <box>: no new commits, removed`
    - `box <box>: fetched <n> commit(s) into box/<box>, kept: <error>` (the removal failed)
    - `box <box> kept: <error>`
    - `box <box>: fetched <n> commit(s) into box/<box>, kept: uncommitted changes or other refs`
    - `box <box> kept: uncommitted changes or other refs`

    It exits 0 when the box is kept: the workspace did close. When the agent has not answered
    within fetch's 300 s header timeout, it prints `<id>: the agent has not answered the close in
    300 s (a boxed close may still be collecting its box): check tarfa ls and
    ~/.tarfa/workspace-log.jsonl` and exits non-zero: the close itself is unconfirmed, and the
    agent writes the collect's result to the log when it is done. The box a
    close acts on is the session's `@tarfa_box`, which `tarfa-guard.sh` refuses to set by hand.
  - **Park** is refused (`ParkResult` `boxed`, error code `park-boxed`): the box runs on, so parking
    would free nothing.
  - **A session gone without a close** (`exited`) leaves its box alone: it is logged, never collected.
  - **Lost with the tmux server**, it is parked with `command: 'box'` and its `box`, session id or
    not; opening it re-attaches (`boxAttachLoop`, never `resumeCommand`). With the box VM down, or
    no box backend, the unpark is refused (`boxes-unavailable`) and the record kept; a record with
    command `box` but no box is refused too (`box-missing`), never run as a shell command.
  - **At startup**, once the lost ones are parked, each box no live session or parked record names
    is logged `orphan-box <name>` in the agent's log (detached: listing goes over ssh), never removed.

- **Workspace ids are `<folder>-<n>`, the smallest free n** (`short-workspace-ids.ts`), so one
  is easy to say aloud; older workspaces keep their `perch-<6 hex>`. Three things follow, don't
  undo any: **Tarfa finds its sessions by the `@tarfa_command` it sets on each**, not by name
  (`listSessions` also takes the old prefix, for a tmux-resurrect shell, which has no marker;
  `reconcileParked` looks parked ids up by name for the same reason; such a shell under a new id
  whose workspace had no Claude session id to park stays invisible, holding its name). **tmux
  matches a `-t` name as a prefix** when none has it exactly, and `perch-1` is a prefix of
  `perch-10`, so every target goes through `exactTarget` (`=name:`); a bare `-t <id>` once
  killed the wrong workspace. **An id is claimed by creating its session**
  (`createWithFreshId` retries on tmux's "duplicate session"), and a spawn's brief and hook files
  are named by a nonce, never the id, since two spawns into one folder race for the same number. **A number is reused, so
  nothing keyed by an id may outlive its workspace:** a close or exit calls
  `WsServer.dropWorkspaceState` (the status entry with its Claude session id, and the in-memory
  marks; `dropGoneWorkspaces` on every tick catches exits with no phone connected), and the
  allocator also skips any id still in `status.json` or `parked.json`, any tmux
  session at all, and any live Claude session's name (Claude Code up to 2.1.340 names an unnamed
  session `<folder>-<2 hex>`, a valid id; later ones use its topic title, so the PWA's list shows
  the id, never that name). **A Create-form workspace gets no `--name`:** measured on
  Claude Code 2.1.316, a named session writes its name as its title and never a summary, so the
  messaging address stays Claude's own and `tarfa spawn`'s explicit `--name <id>` is the
  exception. Claude's `/rename` writes a title with no glyph, which `deriveWorkspaceName` takes
  for a `claude` pane (but not `Claude Code` or the id; the adapter reads tmux's host-name
  default as no title).

- **The `tarfa` CLI and the orchestrator → child link.** `deploy/install-cli.sh` links
  `deploy/tarfa-cli.sh` to `~/.local/bin/tarfa` (and, for one release, `~/.local/bin/perch` to
  `tarfa`) on each machine, so any session in any repo can
  run `tarfa spawn [--child]`, `tarfa ls [--mine|--role|--path]`, `tarfa peek <id>`, `tarfa wait <id>...`,
  `tarfa unpark <id>...`, `tarfa close <id>...`, `tarfa rename [<id>] <title>` and `tarfa link [<id>]`. `rename` sets `✳ <title>` locked, as unpark does, so Claude
  stops renaming that workspace; without an id it renames the caller's own. The first three read tmux and the `~/.tarfa` stores directly (read-only, no agent.env needed)
  and skip the GitHub lookup, so `ls` answers in a fraction of a second; `unpark` asks the
  running agent (parking section). **Orchestration is explicit:** a plain
  `tarfa spawn` is an ordinary workspace; `--child` records the caller's **workspace id** (never
  its Claude session name, which changes on rename) as the tmux option `@tarfa_parent`, read
  into `Workspace.parentId`. The link is carried in `parked.json` and `live.json` and re-set by
  unpark, so it survives park/unpark and a lost tmux server. A child whose turn ended right
  after messaging its parent gets `waitingOn: 'parent'` (the durable `messagedLast` mark): its
  status stays `working`, the PWA labels it "Needs orchestrator" and `tarfa ls` shows
  `needs-orchestrator`. The PWA nests one level of children under a listed, unparked parent on
  the same machine (`core/nest-workspaces.ts`), folded by default; a group ranks by its most
  urgent member, and Next walks children of parents folded by nesting too (a parent's own fold, not a stage fold).
  **`tarfa close <id>...` is the phone's close** (`POST /close`, the hooks secret;
  `application/retire-workspace.ts` is shared with the phone's path, so the two cannot drift): the
  snapshot, the kill, the `closed-by-user` log line, the state drop, the reply, then the scope reap
  (a boxed workspace's reply waits for the scope reap and the box's collect, above).
  The agent refuses an id that names no workspace, and the CLI the caller's own workspace (the kill
  would take the command with it) unless it is asked as **`tarfa close --self`**, alone: a session
  ends itself that way when the user asks it to ("do this, then close yourself"), as its last
  action, never on its own judgment. The command never reports: the kill takes the pane, and the
  Claude process with it, before the agent's answer arrives. The named-id refusal stays, so a
  session that lists itself by mistake is still stopped. Not for boxed workspaces, whose box
  channel offers no `close`. **It is deliberately not limited to the
  caller's children:** one Linux user can `tmux kill-session` anything anyway, the phone and
  `unpark` take any id, and a limit would stop the owner closing from a plain shell.
  **`tarfa stage "<name>"` sets the caller's stage** (`POST /stage`, the hooks secret;
  `application/set-stage.ts`), resolving the workspace like `tarfa send`. The name must be in the
  stage list (case-insensitive, stored with the list's spelling); an unknown one is refused
  with the valid names. **The list is the same for every project**: To do, In progress (active),
  Blocked, Always on (waiting), Done (done) (`DEFAULT_STAGES`). Always on is for a workspace that
  stays open, running something in the background; it was called Review, and a stored Review stage
  loads as Always on (`file-status-store.ts`). There is no per-project list, on
  purpose: the home list merges every project's workspaces under shared stage headings, which only
  works when every project has the same stages in the same order, with the same kind for each name. A workspace nobody staged reads as the
  default stage (`defaultStage`: "In progress", else the first active stage, none without one), derived
  by `listWorkspaces` and never stored, so every workspace of an agent with stages has one; To do
  is for work set aside for later. An old manual status (review, blocked, finished) keeps
  standing for its own stage. The stage lives in the workspace's
  `status.json` entry (gone with it on close; a parked row reads it from the status store).
  The waiting/needs-you rules are in `docs/ATTENTION-STATUS.md`. With Settings → Task stages
  on (`tarfa.stagesView`, off by default, per device and origin), the phone's home list puts
  every stage under its own heading, coloured by its kind, that folds it (open until folded):
  the done stages first, headed "<name> — ready to close", then the active stages, the furthest
  along first (In progress before To do), then the rows with no stage (an agent without stages;
  headed only when another stage is listed), then the waiting stages in their list's order. Done
  leads because agents set it when nothing is left for the user, and a done turn still reads
  Needs you: on top, a finished task no longer looks like a question. Grouped by project, the
  done rows of every project sit in that one section above the projects. In that section, a row
  whose own stage is done has a ✕ beside it (a sibling of the row, so a tap never attaches) that
  closes it, with no confirm, like the terminal menu's ✕; no other row has one, not even a done
  child filed under an orchestrator's other stage. A row on any other stage that is not the
  project's default active one (In progress, else its first active stage: `defaultStage`), so To do,
  Blocked or Always on, has a ▶ in the same place that moves it there in one tap (`setStage`), without
  attaching it. There is no separate needs-you section: a thread (an orchestrator and its
  children) is filed under the orchestrator's stage, so a blocked orchestrator takes a child that
  needs you with it, and rows still sort by urgency inside each stage. Next stops only on
  rows whose own stage is the default one, like `tarfa next` (a row with no stage counts), and a stage pill over the project's stages sits before
  the activity pill; off, the list and Next are the ones from before stages, whatever the agent
  supports. The activity picker is the same either way, in the order the list shows them: Needs you,
  Waiting (only against an agent that names `setWaiting`; the pick is `working` with the turn
  held as over, `turnEnded`), Working, Parked (folded at the end of the list), worded as the pill and the list word them. It offers the agent's
  own states and the park gesture only: what the task waits on (later, someone else) is its
  stage. **A workspace needs you until something says otherwise:** one nothing has reported on yet
  (just created, unparked, a plain shell) reads `needs-feedback` (`DEFAULT_WORKSPACE_STATUS`). The retired
  `idle` and `needs-hands` are read as `needs-feedback` from older agents, phones and `status.json`
  files (`migrateWorkspaceStatus`); without that, one old value would drop a whole workspace list.
  The list sorts a row that reads Waiting just above the working ones (`statusRank`), so a
  session nothing works on is seen before those still busy. The waiting
  hold is the agent's, so it shows either way; a turn that ends on a waiting stage is not
  held, it needs you like any other. The `tarfa-stages` skill
  sets a project up.
  **`tarfa next [--skip <id>]... [--all] [--json]` prints the workspace that has needed the user
  longest** (pinned ones first): its row, Claude's last reply from the transcript, and the end of its
  screen, where a question or permission prompt is. It takes the rows on the default stage ("In
  progress"; an unstaged one counts), `--all` takes every stage, and it never names the caller. A flat
  list: the app's lifting of children under their orchestrator and its project grouping are left out.
  Exit 1 with `nothing needs you`. Made for the lead (`docs/MESSAGING.md`, the `tarfa-lead` skill).
  **`tarfa wait <id>... [--timeout <s, at least 10>]` blocks until one stops working** and prints `<id> <state>`
  per stopped workspace, polling the same read-only stores as `ls` every 2 s, hidden folders
  included (a hidden child is not gone). Exit 0 a stop, 124 the timeout, 2 usage, 1 otherwise.
  Things not to "simplify" (`application/wait-tracker.ts`): **a stop already there when the wait
  began is reported after 10 s, not ignored.** Waiting for a change instead would hang for good on
  a child that hit a permission prompt before the wait started, which is what the wait is for; the
  10 s covers the old state lingering after a `tarfa send` (measured: at most 6.7 s for a recipient
  able to take the message, while a longer one is blocked on a prompt and is reporting truly).
  **A stop seen after working must last two polls:** a queued message's prompt lands 0.1 s after
  the `Stop` of the turn it waited behind. **`needs-orchestrator` always takes the 10 s:** the mark
  stands from the send until the next tool starts, while the model may be thinking on.
  A turn that ended with background work running or on a message (`turnEnded`) reads `waiting` in
  `ls` but still counts as working for `wait`: the child resumes by itself. One held on background
  work for 30 minutes turns `needs-feedback` (`docs/ATTENTION-STATUS.md`), which `wait` reports. **A child under 60 s old whose status nothing
  has set counts as starting**: it reads `needs-feedback` until its first hook, told from one that
  really asks by its activity time still being its creation time. Past that it is reported, so a
  child stuck before its first hook cannot hang the wait. **`gone` and `parked` report at once.**
  **tmux listing no session at all on the first look is an error, not `gone`:** tmux says
  `error connecting to` for a socket a Codex sandbox blocks too, which `isNoServer` reads as no
  server, and every child would read as gone.
- **Project colors: the agent finds the project, the phone picks the color.** Each listed
  workspace carries `project: { root, color?, source? }` (`FileProjectIdentity`, feature
  `projectColors`). `root` is the main checkout of the workspace's repo, found from the
  filesystem with no git process (`.git` dir, or a `.git` file's `gitdir` and `commondir`; no
  `commondir` means a submodule, its own project), after `realpath`, so worktrees, subfolders
  and a checkout reached through a symlink are one project. The base (`TARFA_DEFAULT_PATH`, else
  home) bounds it: a repo at or above the base would make every folder one project, so the folder
  itself is used then. `color` comes from `.tarfa.json` (`{ "color": "#RRGGBB" }`) at the root
  (`project`), else the nearest one above it up to the base, never higher (`company`). **The agent
  never writes the file**: a file appearing in every repo would dirty checkouts and two machines
  would disagree; `tarfa color [<#RRGGBB>] [--company]` shows or writes it. It refuses to write at
  or above the base (that file would be every project's company color), `--company` outside the
  base (never read there), and over a `.tarfa.json` that is not valid JSON. A root under a base
  reached through a symlink is sent spelled under the base as configured, which is what the phone
  labels it against. An untracked `.tarfa.json` in a main
  checkout blocks clean-tree checks (`deploy/land.sh`, `deploy/pwa-deploy.sh`), so commit it. With
  no color the phone derives one from the root's label (`core/project-colors.ts`), so every color
  math lives in one place and the label matches the filter's.
- **Project chips are a second filter** (Settings → Project chips, off by default;
  `core/project-chips.ts`, `ProjectChips.svelte`). One chip per project (`project.root`'s label, so
  worktrees share one) among the top-level rows the folder filter leaves, alphabetical by that path
  relative to the workspace folder, so chips stay put as urgency reorders the list. They sit in one
  block per top folder (`groupProjectChips`): the folder's name once, then chips named without it.
  The folder's name is a button that picks all its projects, or drops them when all are picked. A
  project that is the top folder itself is a chip in its own block; projects alone in their top
  folder share a last block under their full names, since a heading each costs a line. Chips come
  from the folder-filtered list, not the chip-filtered one, so an unpicked project keeps its chip.
  Each tap adds or removes a project; the list, its count and Next then hold only rows filed under a
  picked one (a child rides with its orchestrator's; a row from an agent that sends no project is
  hidden). An All chip leads, on its own line, pressed while nothing is picked, and clears the pick.
  A hidden workspace that needs you is never silent: a line under the chips counts them and clears
  the pick on a tap. A picked project that leaves the list stops counting. Not persisted, so a
  reload always opens on every project.
- **Workspace links open the app on one workspace** (`tarfa link [<id>] [--pwa <origin>]`, for a
  session to hand the owner in its terminal or a chat message). The link is
  `<TARFA_PWA_ORIGIN>/#open?k=<agent key>&w=<workspace id>` (`workspaceLink` in contracts): the
  machine is named by its agent key, the one thing every phone paired with it shares (each phone's
  entry id is its own). The CLI only reads (`readAgentPublicKey`, never `loadOrCreateAgentKeys`),
  and refuses an id it cannot list or one in a hidden folder, which phones never see. The PWA takes
  the fragment at launch (read before `replaceState`, as a pairing link), on `hashchange` (an
  Android app already open gets the link as a same-page navigation, with no reload), from a tap in
  the app (this origin only) and from the paste field. Things not to "simplify"
  (`core/workspace-link-open.ts`, `store.requestWorkspaceOpen`): **only a list that arrived after
  the link proves a workspace gone** (a resumed app's list predates the workspace it was told
  about), so the request also probes the machine and asks for `list`; **it is navigation only**
  (never switches an entry on, pairs or unparks beyond what a tap does) and **gives way** to
  anything the user opens while it waits, then gives up after `RECONNECT_GRACE_MS`. On iOS outside
  the Home Screen app the link is held (`OpenInAppFirst`: copy, then paste in the app). Ids are
  reused, so an old link may open a newer workspace of the same id: accepted.
  **Inside a terminal a bare id is already a link** (`core/workspace-id-links.ts`, a link provider):
  one a listed, unparked workspace has, other than the open one, opens it on a tap. xterm underlines
  a link only under a hovering pointer, so `lib/workspace-id-underlines.ts` keeps a bar drawn under
  each in a layer of its own, redrawn per frame at most from `onRender`/`onScroll`/`onResize` and on
  a list change. **Not xterm's decorations:** they exist only in the normal buffer, and a tmux
  client draws in the alternate one. The skills tell sessions to write the bare id in the terminal
  and add `tarfa link` anywhere else.
- **Closing a workspace reaps the pane's systemd scope — and acknowledges before it does.**
  tmux (built with systemd support) puts every pane it spawns in its own transient
  `tmux-spawn-<uuid>.scope`. `tmux kill-session` only SIGHUPs the pane's process **group**, so
  anything that called `setsid()` — a backgrounded dev server, or a self-daemonizing tool like
  `adb`'s fork-server or `Xvfb` — survives with no tmux session left to find it by. Left alone,
  such scopes accumulate indefinitely, holding memory/swap and squatting localhost ports.
  `closeWorkspace` resolves the pane's scope **before** the kill (`/proc/<pid>/cgroup` vanishes
  with the process, so afterwards there is nothing to read) and returns it; `reapWorkspaceScope`
  stops it with `systemctl --user stop`. `SystemdScopeReaper` **refuses any unit that is not
  `tmux-spawn-<uuid>.scope`** — a pane under a tmux built without systemd support sits in
  `tarfa-agent.service`, and stopping that would kill the agent itself. Linux-only by
  construction: on macOS `scopeForPid` returns null and the leak remains.
  **Two orderings carry the design.** Claude Code exits gracefully on SIGTERM as well as SIGHUP
  (verified: its `~/.claude/sessions/<pid>.json` registry entry, key and socket are all removed;
  only SIGKILL leaves a stale entry), so the scope stop cannot strand a session — but the tmux
  kill must still come first. And the `closed` reply is sent **before** the slow tail
  (`finishClose` — the scope stop, then the agent-browser cascade, which waits on a Chrome
  shutdown). Don't move either back in front of the acknowledgement: everything after the kill
  only touches the local machine, and waiting on it is what made the phone's close button feel
  hung. The one exception is a boxed `tarfa close` (`POST /close`): it reports the collect, so it
  awaits the scope stop and the collect before answering; the phone's close never waits.
  Reaping is best-effort at every layer — a workspace must still close on a machine where
  none of this works. There is no exclusion list, so a shared daemon started from a workspace
  (the `adb` fork-server is the one that bites) dies with it; re-running `adb connect` is the cost.

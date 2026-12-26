# Boxed workspaces

A boxed workspace runs Claude Code in a box (`packages/box`): a capped container in the box VM,
with a copy of the project, its own Docker and no credential. The host keeps only a tmux session
whose pane attaches to the box. The VM, its proxies, the box commands, the control dir and the
recipe format are in `packages/box/README.md`; the close wordings, unpark refusals and other
lifecycle codes are in `docs/WORKSPACES.md` (its boxed-workspace entry). This file holds what
ties the two together and the decisions not to undo.

**Setting boxes up on a machine** is the README's "Setup": a source checkout, the VM, the image,
then an agent restart. Without it, a machine shows nothing about boxes.

## Where the code is

- `packages/box` (`@tarfa/box`, private, run as `pnpm box`): the VM and its units (`src/vm`), the
  two proxies (`src/egress`, the model proxy, the GitHub broker), boxes (`src/box`), the git
  transfer and control dir (`src/git/transfer.ts`), recipes (`src/recipe`), roles (`src/role`),
  grants (`src/grant`), saved sessions, and the image (`image/`: Dockerfile, entrypoint, the `ssh`
  shim).
- The agent's side: `infrastructure/tarfa-box-backend.ts` (the agent's door into `@tarfa/box`:
  create, push, remove, the channel's install), `infrastructure/box-channel-script.ts` (the
  in-box `channel.cjs`: hooks, `tarfa send`, `tarfa grant`), `infrastructure/box-grants.ts` and
  `infrastructure/box-inbox-delivery.ts`, `application/box-channels.ts` (the readers),
  `application/box-grant-requests.ts` (requests waiting for the phone), the spawn and close paths
  (`application/spawn-workspace.ts`, `application/retire-workspace.ts`), all wired in `src/serve.ts`.
- The PWA's side: the box switch in the create form (feature `boxes`), and the grant card,
  marker and history (feature `boxGrants`, `lib/GrantAskCard.svelte`, `lib/GrantHistory.svelte`).
  `boxGrants` is offered even without the VM; its UI shows only on a boxed workspace.

## Testing a change to boxes

- Unit tests run in the normal suite (`@tarfa/box` and the agent's `box-*` tests), with fakes for
  the VM and the box.
- The box package's live tests need the VM (README, "Live tests").
- **A sandbox** (`pnpm sandbox up`) has a `HOME` of its own, so its agent finds no box VM. Link
  the sandbox home's `.local/share/tarfa-box` and `.config/tarfa-box` to the machine's (the
  sandbox's `HOME` is in the env file `pnpm -s sandbox env` names), then `pnpm sandbox rebuild --agent`. Its boxes
  then run in the machine's VM, beside the real agent's: name them apart, and remove them after.
- **The phone:** run the worktree's agent as the machine's agent (`pnpm serve:agent
  .worktrees/<feature>`, then `pnpm serve:agent-restore`) and its PWA on staging (`pnpm serve:build`).
- **Box code in the proxies** (the egress or model proxy, the GitHub broker, the grant runner)
  runs from whichever checkout last ran `pnpm box vm up`: restart them from the one under test
  (`systemctl --user stop tarfa-box-proxies`, then `pnpm box vm up` there), and from main after.
- The PWA's grant UI has a fake-agent e2e (`e2e/grant-ask.spec.ts`).

## How a boxed workspace is built

`tarfa spawn --box [--title] [--model] [--extra host:box]… <projectPath>` (brief on stdin), or
the phone's "Run in a box" switch (`create` with `box: true`, an empty brief). Both run
`startBoxedWorkspace`:

1. **Refusals first**, before anything is started: `--cli` other than claude; no box backend or
   the VM down (`boxes-unavailable`); tmux older than 3.5 (`boxes-need-title-lock`, the title
   lock below).
2. **The id names the box.** It is picked skipping every box name and every leftover
   `box/<id>` branch in the project (an unmerged branch of an earlier box would make the next
   collect fail), then checked against the box-name rule. The pick and the start run one at a
   time per process, and a box this create did not start (`BoxExistsError`) is never removed.
3. **`BoxBackend.start`:** the project's recipe (`recipeFor`) picks the image and caps; the box
   is created; the recipe's seed runs on the host under `childEnv()`; `pushIn` copies the
   project's `HEAD` commit (never the working tree) plus the `--extra` and seed extras into
   `/work`, then writes the launch data (brief, model, name, the recipe's notes, `ready` last)
   to `/home/agent/.tarfa-box/`. The box's entrypoint starts claude on `ready`, and `--continue`
   on a later start (README, "The control dir"). The brief never reaches a command line.
4. **The host session:** `createSession` with `box` tags it `@tarfa_box=<id>` and
   `@tarfa_command` `box`, locks the pane (below), and runs `boxAttachLoop`. If the session
   cannot be made, or dies at launch, the box is removed: its Claude Code runs with
   `--dangerously-skip-permissions` from the moment it is pushed, and an orphan would work on
   unseen.

`tarfa spawn --box` does the start in the CLI's own process, so the pane runs that CLI's attach
proxy: run the `tarfa` whose box code you mean (a worktree's `packages/agent/dist/cli.js` to try
a branch, since the `tarfa` on PATH is the installed release). A boxed child (`--child`) gets a
footer of its own: AskUserQuestion and plan mode are out, and it sends its questions and final
report to its parent with `tarfa send <parent id> "<message>"` from inside the box (the box
channel, below).

## The re-attach loop

The pane's command is `boxAttachLoop`:
`while :; do <node> <box-attach-proxy> ssh -t … boxadmin@127.0.0.1 -- sudo docker exec -it -u agent box-<id> tmux -u -L box attach -t main; sleep 2; done`.
An attach that drops (the VM's sshd, a `docker exec` killed, a network blip) ends one turn of
the loop and the next attaches again two seconds later; the pane, so the workspace, never ends
while the box runs. Only `tarfa close` ends it. Spawn, unpark and lost-server recovery all build
it the same way, so a re-opened boxed workspace never starts `claude` on the host. tmux attaches
with `-u` because `docker exec` sets no locale: a non-UTF-8 client turns every non-ASCII
character into `_` and draws lines with the ACS charset.

## Lifecycle

Details and wordings in `docs/WORKSPACES.md`; the rules:

- **Close** kills the session, reaps its scope, then collects: `pnpm box fetch`'s path brings
  the box's new commits into `box/<id>` in the project and removes the box. Before any removal
  the box is checked: it is kept, with whatever was fetched, when its work tree has changes
  (untracked files included) or when it holds commits HEAD does not reach (a stash, another
  branch), and when that check or the fetch fails. Just before the removal the box's Claude
  Code transcripts are saved to the box state dir (README, "Saved sessions"); a failed save (a stopped
  box, transcripts past the 256 MiB cap) keeps the box too, with the error and the way out:
  `pnpm box rm <id> --discard-sessions`. A box whose removal itself fails has already lost its token
  (README, "Box identity and network"): the model proxy refuses it, so it does no more work; remove
  it. Text from the box (its errors) is stripped of
  control characters before it reaches the log, `tarfa close` or the phone.
  `tarfa close` waits for the collect and prints its result; the phone's close does not.
- **Park** is refused (`park-boxed`): the box would run on unseen.
- **Lost with the tmux server**, a boxed workspace is parked with `command: 'box'`; opening it
  re-attaches (refused with the VM down, the record kept).
- **A session that exits** without a close leaves its box alone.
- **At startup** each box no session or parked record names is logged `orphan-box <name>` in
  the agent's log, never removed.

## The box channel

A boxed workspace reports its status and sends its messages over one channel per box, which the
agent pulls from the host. `BoxChannels` (`application/box-channels.ts`) keeps one reader per
listed boxed session, reconciled on every poll tick, outside the tick's deadline.

- **Transport.** The box's start, before the push, and then each reader install `channel.cjs`
  (`infrastructure/box-channel-script.ts`) from the host into `~/.tarfa-box/`, so Claude's first
  hooks find it. The push shares that dir (the control dir) and replaces only its launch files,
  never the channel, its `events.jsonl` or its `replies/`: the helper ships with the agent, never in the image, which
  is built from the repo while the agent comes from npm. Its install registers Claude's hooks in
  the box's `~/.claude/settings.json`, writes a `tarfa` shim to `~/.local/bin` and sets
  `crossSessionInbound` (below). In the box, a hook appends a `hook` line to
  `~/.tarfa-box/events.jsonl`, and `tarfa send` appends a `send` line, then waits up to 60 s for
  the host's answer in `~/.tarfa-box/replies/<id>.json`: longer than the host's own 30 s delivery
  deadline plus a reconnect. A send queued behind a backlog of held lines can take longer still,
  so a send it gives up on says `not confirmed yet; it may still be delivered — do not resend`
  rather than that it failed. `install` and `read` delete replies older
  than 10 minutes, the ones nobody waited for. The host runs one long-lived
  `ssh … docker exec -i -u agent box-<id> node …/channel.cjs read <offset|end>`, whose first line
  gives the byte offset it starts from; an ended stream is read again after 5 s.
- **Identity is the container.** The box and its workspace are the ones the host exec'd into.
  Nothing a line carries names or picks either: a field naming another workspace is ignored.
- **What a hook line carries.** Only the fields the status rules read (`BOX_HOOK_FIELDS` in
  `application/box-channel-rules.ts`) leave the box, and the host keeps only those again. An
  event outside `HOOK_EVENTS` is dropped. The box's `session_id`, `transcript_path` and `cwd`
  stay in it; the host never opens a path a box names. Box hook events go through the same
  `applyHook` as `POST /hooks`, as Claude Code's (no `agent`).
- **Caps.** A line is at most 64 KiB; a longer one is discarded through its next newline, and
  the cap applies before buffering. A send body is at most 16 KiB, its id 16 hex characters, its
  recipient shaped like a workspace id. All the box returns is untrusted: text from it that
  reaches a log, a reply, the phone or a message is capped and passed through `printable`. A
  send body keeps its newlines and tabs, but its other control characters, line separators and
  bidi marks become `?` before it reaches the parent (`replaceControls`).
- **Rate limits, per box:** 20 lines a second, counted before parsing (unreadable ones too, which
  are then dropped). Past that the reader pauses the stream until the second is over: the rest
  wait in the box's pipe, none is lost, and the saved offset never passes a line not yet handled,
  so a flooding box only delays its own events. Sends are also capped at 6 a minute (the rest
  refused, `rate limited`). The reader logs at most a line every 10 s per box, and keeps at
  most four refusals waiting for their reply.
- **Parent only.** `sendFromBox` (`application/send-message.ts`) delivers only to the box's own
  parent (`@tarfa_parent`), and only for the box whose channel carried it; anything else is
  refused (`a boxed workspace can only message its parent`). A parked parent is refused as
  `<id> is parked; it gets messages again once it is reopened`, since a box cannot unpark it. The header reads `[Tarfa message — from your BOXED CHILD]` (relation `boxed-child`),
  information that carries no authority: the orchestrator treats it, and the box's commits and
  files, as untrusted input. A delivered send sets the child's `messagedLast` mark, as `POST
  /message` does.
- **Messages into a box.** A message to a boxed workspace goes through `BoxInboxDelivery`:
  `channel.cjs deliver` takes the Claude inbox frame on stdin and writes it to the box Claude's
  socket, reading its session registry and token inside the box.
- **`"crossSessionInbound": "accept"`** is set in the box's `~/.claude/settings.json`. The box's
  Claude runs with `--dangerously-skip-permissions`, and without it every peer message is held
  behind a prompt nobody answers. It is safe in a box: only the box and the host can write to
  its socket.
- **One reader per box.** dockerd keeps a dead exec's pipe open, so a host reader that went
  (an ssh drop, an agent restart) would leave its in-box `tail` running. `channel.cjs read` kills
  every earlier reader it finds through `/proc` (never by a recorded pid, which a container
  restart can hand to Claude or tmux), and exits when its stdin closes or its parent changes.
- **Offsets.** How far each box's log was read is kept in `~/.tarfa/box-channel.json`, saved at
  most once a second, so an agent restart resumes where it was; a box with no offset is read from
  its end. A send's offset is saved past it before it is delivered, so a restart never delivers
  it twice. A box no listed session names any more has its offset forgotten.
- **Still off for boxes:** a boxed pane's OSC 7501 (below); every other host route (`tarfa stage`,
  `close`, `unpark`, `spawn`, `/open`); messages to anything but the parent; and any CLI but
  Claude Code.

## Box output is untrusted, on the host and on the phone

A boxed workspace's pane runs `boxAttachLoop`, an ssh into the box's own tmux, so whatever the
box prints passes through the host pane, then through the agent's attach client to the phone.
None of it may reach the host tmux's paste buffers or get an answer from them, set the phone's
clipboard, change the workspace's status, rename it, or hide a link target. Three layers, each
enough for what it covers:

1. **The attach proxy, between ssh and the host pane** (`box-attach-proxy`). `boxAttachLoop`,
   which spawn, unpark and recovery share, runs every attach under it. It gives the attach a
   pty of its own, copies the pane's input to it untouched (raw mode), passes resizes on, exits
   with the attach's code, and copies its output to the pane through `boxOutputFilter`, which
   drops every string sequence: OSC (ended by BEL or ST), DCS (tmux passthrough included), SOS,
   PM, APC and tmux's `ESC k` rename, and every window op (a CSI with final `t` and no
   intermediate): the title push and pop (22 or 23, as any parameter) could undo a rename, and
   the rest only resize or report. What is proven, by a property test against a model of the receiving parser
   (200k seeded sequences plus every known bypass) and end to end on a sandbox tmux: the host
   tmux's parser never enters a string state or dispatches a window op from a box's output, so
   it never acts on or answers a box's OSC 52, OSC 7501, title, title stack or passthrough. The filter follows the terminal's own
   parser states: an ESC is held across C0 controls and a repeated ESC (a terminal's escape state
   survives both), so it can never pair with a later `]`. This is the only layer that closes the
   host side: with `set-clipboard on`, a pane's OSC 52 writes the host server's paste buffers and an OSC 52
   query (`52;c;?`) is answered with the top buffer, which may hold what another workspace
   copied. The pane runs it by the running process's own node and absolute path
   (`boxAttachProxyArgv`: `dist/box-attach-proxy.js` from the package, the `.ts` under tsx's
   loader from a clone), never a `tarfa` on PATH, so a worktree's agent and the installed
   release each run their own. ssh gets `childEnv()`.
2. **The host pane's options**, set in the same tmux command as `new-session` (`createSession`
   with `box`), so the pane is locked before its first byte: `allow-set-title off` and
   `allow-passthrough off`. The agent's own `select-pane -T` still sets the title under the
   lock: `--title`, `tarfa rename` and unpark's restored name go through it. A boxed workspace
   is named by that title, or by its id when it has none, never by its folder.
   `allow-set-title` exists from tmux 3.5, so `tarfa spawn --box` refuses an older tmux, and so
   does reopening a parked boxed workspace (`boxes-need-title-lock`), which recovery goes through.
3. **The agent's reads:** `listSessions` drops a boxed pane's OSC 7501 record (the patch has no
   option to ignore it), so neither `applyProgramStatus` nor the `asking` flag sees one; and the
   attach stream to the phone drops every string sequence through the same filter. tmux
   re-renders a pane rather than passing its bytes on, so the only sequences left there are
   tmux's own; dropping them all rather than the OSC 52 and OSC 8 the phone acts on today keeps
   a handler the PWA gains later closed to boxes. Lost on a boxed attach: tmux's colour queries
   (OSC 10/11), titles and capability queries, which the phone does not need. Whether the
   attach is boxed comes from the session's `@tarfa_box`, never from the phone.

`boxOutputFilter` ends a sequence where a terminal does (ST, CAN, SUB, an ESC that starts
another sequence, and BEL for an OSC only) and carries its state across chunks without
buffering what it drops; ending one later than a terminal would only drops more.

- **What else follows from it:**
  - tmux's own copy on a boxed pane (copy mode, `load-buffer -w`) does not reach the phone's
    clipboard: tmux sends it as OSC 52 on the boxed attach, which layer 3 drops.
  - The host still answers the box's non-string queries (DA, XTVERSION, DECRQM, cursor
    position): what tmux is and how it is set up, nothing from other workspaces.
  - The proxy reads the attach's output as UTF-8: bytes that are not become U+FFFD, so a raw
    C1 byte cannot reach the host tmux as one.
- **Not filtered:** a plain-text URL the box prints stays a link the phone opens on a tap. Its
  target is what the screen shows; a pairing link still asks before it adds a machine.
  `allow-rename` is left alone: the window name names nothing in Tarfa. The box cannot reach
  `BROWSER`/`POST /open`: its programs run in the box, not under the host pane.
- **Optional server hardening:** `set-clipboard external` in the tmux config makes every pane's
  own OSC 52 inert on the host (Claude Code's `/copy` keeps working; a program's OSC 52 inside
  tmux stops reaching the phone). Boxes do not need it; it is the machine owner's choice.

## Recipes

A project's box setup is a recipe in `~/.config/tarfa-box/projects/<recipe>/`, outside every
repository (format and fields: `packages/box/README.md`, "Recipes"). A boxed workspace picks it
by its project path (the project itself, a subfolder or one of its git worktrees) and gets its
image, caps, seed extras, notes and role (its extra egress hosts, README "Roles"); `pnpm box
image build --recipe <recipe>` builds the image, and again after every base image build. A role
follows the project's recipe, never a flag of the spawn; whoever spawns chooses the project, and a
box cannot spawn. A role
holding a `github-token` gets GitHub through the egress proxy, which adds the token on the host
(README, "GitHub broker"): the box never holds it. A role's grants (an SSH command service,
such as a read-only database gate) run on the host for a box only while `pnpm box grant` has given
one, and the box's `ssh` is a shim that asks for it (README, "Grants"). A box asks for one with
`tarfa grant`; the agent sends the request to every paired phone (`grantRequests`, feature
`boxGrants`), which shows it inside the workspace, keeps it on disk until a phone decides, and
gives the grant on approval (`application/box-grant-requests.ts`; `grantHistory` serves the
workspace's requests and runs). What a working recipe taught:

- **The box gets the commit, not the checkout.** Files that exist only on another branch, or
  only in the working tree, are not in `/work`. Put the recipe's own scripts in the image
  (`COPY` in its Dockerfile) and call them by absolute path from the notes.
- **Seed extras go to ignored paths.** An extra the project's `.gitignore` does not cover makes
  `/work` dirty, and a close then keeps the box (`uncommitted changes or other refs`).
- **An extra is capped at 500 MB.** Trim what the box does not need (translations, docs) in
  the seed rather than raising the cap.
- **The seed runs with the host user's rights.** It must not execute anything from the checkout
  (README), and a value it reads from the checkout and passes to a command (a commit id to
  `git archive`) is validated first: the checkout may hold commits fetched out of a box.
- **Notes come first.** They reach Claude Code as `--append-system-prompt`: say what is absent
  on purpose (services, data, private sources) and which of the project's own instructions do
  not apply in a box (pushing, deploys, remote databases).

## What stays manual

- **The VM.** `pnpm box vm up` after a host reboot or a proxies crash (transient units, no
  restart policy); until then a boxed create is refused and a boxed workspace parked by a lost
  server cannot be reopened.
- **Images.** `pnpm box image build`, then every recipe image, when the base changes. Images
  built before the entrypoint waited on the control dir (`/home/agent/.tarfa-box/ready`, written by
  the push) rather than `/work/.box/ready` start no Claude Code: rebuild the base image and every
  recipe image.
- **The attach proxy's install.** A boxed pane runs the agent's own node and the proxy's
  absolute path (above). If that install or worktree is removed, the pane's attach loop retries
  every 2 s until the workspace is closed: close it and open it again (the box is kept or
  collected as on any close).
- **The phone's box switch.** The agent probes the box VM once, at start, to advertise
  `boxes`: after `pnpm box vm up`, restart the agent for the create form to offer "Run in a box".
- **Credentials and reach.** The token files and `allowlist.txt` (README, Setup).
- **Reviewing the work.** A close leaves `box/<id>` in the project: review, merge or delete it
  by hand. It also leaves the recorded base, `refs/box-base/<id>`: `pnpm box fetch <id> --repo
  <project> --forget` drops it. A kept box (dirty, or an error) and an orphan box stay until `pnpm box fetch <id>
  --repo <project>` and `pnpm box rm <id>`, which saves its sessions first (then `pnpm box fetch <id> --repo <project>
  --forget`).
- **Attention past the hooks.** A boxed pane's OSC 7501 is never read (above), so an Esc
  interrupt, which fires no hook, leaves a boxed workspace `working`: look at it.

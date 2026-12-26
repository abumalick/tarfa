# tarfa-box

`@tarfa/box` runs coding agents (Claude Code) in **boxes**: capped containers inside one
long-lived, closed-network VM on the host. A box holds a copy of a repository, its own Docker for
the project's services, and an agent with no API key. The agent reaches the network through two
host-side proxies only:

- an **egress proxy** (`10.0.2.100:3128` in the VM) that allows a fixed list of package and
  registry hosts, plus extras from `~/.config/tarfa-box/allowlist.txt`;
- a **model proxy** (`10.0.2.101:80`) that adds the real credential on the host, refuses what the
  policy forbids, and counts tokens against a daily cap (per UTC day).

The credential follows the client's own auth scheme. Claude Code in a box runs in subscription
mode (its box token as `CLAUDE_CODE_OAUTH_TOKEN`, below) and sends `Authorization: Bearer`; the proxy swaps
in a Claude subscription OAuth token. A client in API-key mode sends `x-api-key`; the proxy swaps
in the API key. Each request gets only its own mode's credential: a missing one answers 503,
never the other. Nothing in the request body is changed.

## Box identity and network

Each box has a token of its own, `<name>.<64 hex>`, made when the box is created and handed to
`docker run` on stdin as an env file, never on a command line. The host keeps only its SHA-256, in
`~/.local/share/tarfa-box/tokens/<name>` (0600), written once the box runs (by the create that won
the name, never one that lost it) and deleted first when the box is removed, so a removed box's
token names it at neither proxy. A box whose removal then fails has lost its identity for good: it
can only be removed. The box presents it twice:

- to the **model proxy** as its credential, the bearer (`CLAUDE_CODE_OAUTH_TOKEN`) or the
  `x-api-key`. A missing, unknown or wrong token is refused (401) before anything is read or
  counted. One exception: the exact string `box-proxy`, what boxes sent before tokens and what a
  box made by an older release still sends, passes as an anonymous box, logged without a name. It
  goes once a release that makes tokens runs on every machine.
- to the **egress proxy** as the password of its proxy credentials (`HTTP(S)_PROXY` is
  `http://box:<token>@10.0.2.100:3128`). Wrong, empty or unreadable credentials get 407, unlogged. A request with
  none is anonymous and gets the same base list: the VM's own Docker and `pnpm box image build`
  send none, and a tool in a box that drops them does too. What a box can reach is never more
  than an anonymous request can, so dropping the credentials gains a box nothing but going unnamed.

Both proxies log the box by name. Each box also sits on a Docker network of its own,
`box-<name>`, made before the container and removed after it, so no box reaches another's ports
or sees its traffic. They come from Docker's default address pools: about 30 networks in all. A box
made by this code and removed by an older release leaves its network and token file behind; a new
box of the same name reuses the one and replaces the other.

## The host side

On the host both proxies listen on Unix sockets, `egress.sock` and `model.sock` (mode 0600) in
the state directory `~/.local/share/tarfa-box` (mode 0700), so other local users cannot reach
them; QEMU's `guestfwd` dials them with `nc -N -U` once per guest connection. No proxy listens on
TCP.

Code goes in as a git bundle and commits come out as one, fetched into `box/<name>` on the host
without running anything from the box.

## Setup

Boxes are optional, and off by default. A machine without them shows nothing about boxes: the
agent offers boxed workspaces (feature `boxes`, the create form's box switch) only when
`~/.local/share/tarfa-box` exists and the `tarfa-box-vm` unit is active when the agent starts
(`TarfaBoxBackend.available`), and the grant card and history appear only on a boxed workspace.

### What a machine needs

- **Linux, x86-64, with KVM:** `/dev/kvm` readable and writable by the user (the `kvm` group:
  `sudo usermod -aG kvm $USER`, then log in again). The VM runs as that user, never as root.
- **Packages** (Debian/Ubuntu names): `qemu-system-x86`, `qemu-utils` (`qemu-img`),
  `genisoimage`, `git`, `netcat-openbsd` (at `/usr/bin/nc`; it needs `-N` and `-U`), `openssh-client`
  (`ssh`, `ssh-keygen`), `curl`, `openssl` (without it the GitHub broker is off) and coreutils'
  `sha256sum`.
- **A systemd user session with lingering** (`loginctl enable-linger <user>`): the VM and the
  proxies are transient `systemd-run --user` units, which die at logout without it.
- **tmux 3.5 or later** for the agent's tmux: a boxed workspace locks its pane title, and an older
  tmux is refused.
- **Room:** the VM takes 15 GiB of RAM and 8 CPUs (`DEFAULT_VM_RESOURCES`, `vm/qemu-args.ts`; its
  unit is capped at that plus 1 GiB), and an 80 GB qcow2 disk that grows as it is used, plus the
  images. This is not configurable today.
- **A source checkout of Tarfa** at the agent's release: `git clone`, `git checkout v<version>`,
  then `mise trust && mise install` (the checkout pins node and pnpm in `mise.toml`) and
  `pnpm install`. The npm package carries the agent's box code but not the `pnpm box` commands,
  the image's build context (`packages/box/image`) or the proxies' entry point: the proxies unit
  runs the checkout's `packages/box/src/cli.ts` with the node that started it. Keep both where
  they are: moving or deleting the checkout (or a worktree that ran `vm up`), or removing that
  node version, breaks the next proxies start. The agent itself may be the npm release or the
  checkout.

### Steps

1. **The credentials**, each mode 0600, written without printing them (for example by piping
   from a password manager into `install -m 600 /dev/stdin <path>`). Only the model proxy reads
   them, per request, so a new one applies without a restart.
   - `~/.config/tarfa-box/claude-oauth-token`: a Claude subscription token from
     `claude setup-token`, for Claude Code.
   - `~/.config/tarfa-box/anthropic-key`: an Anthropic API key, for API-key clients (Pi,
     OpenCode, …). Optional while no such client runs in a box.
2. **Optional settings** in `~/.config/tarfa-box/config.json`: `dailyTokenCap` (default 2,000,000
   tokens per UTC day, all boxes together) and `sshPort` (the VM's SSH forward on 127.0.0.1, default
   47122). Extra egress hosts for every box go in `~/.config/tarfa-box/allowlist.txt`, one host per
   line in the role syntax (below); a line starting with `#` is a comment (not a `#` after a
   host). The proxy reads it on every connection, so an edit needs no restart.
3. **The VM:** `pnpm box vm up`, from the checkout. The first boot installs Docker and Sysbox in the
   VM (several minutes); later boots take seconds. It starts both units: `tarfa-box-vm` and
   `tarfa-box-proxies`. Neither has a restart policy: after a host reboot, or if the proxies crash,
   nothing comes back until the next `pnpm box vm up`. A proxies crash fails closed: the VM keeps
   running but reaches neither the network nor the model.
4. **The image:** `pnpm box image build` builds `tarfa-box-agent` in the VM (Ubuntu 24.04,
   Docker, docker compose, Node, uv, Playwright Chromium, Claude Code). Claude Code does not update
   itself in a box: rebuild the image (and every recipe image, below) to update it.
5. **Restart the agent** (`systemctl --user restart tarfa-agent`): it looks for the VM once, at
   start. The create form then shows the box switch for that machine.
6. **A first box:** from the phone, the create form with the switch on, or from a shell
   `tarfa spawn --box <absolute project path> --title try-box --model sonnet`, with a brief on stdin.
   The project must be a git repository; a recipe (below) is needed only for a project image, a
   seed or a role.

### Checking and undoing it

- `pnpm box vm status` (the VM and its memory), `pnpm box ls` (the boxes),
  `journalctl --user -u tarfa-box-proxies` (refusals, token counts) and
  `~/.local/share/tarfa-box/traffic/` (the model traffic log, below).
- **After a host reboot** the agent comes back but the VM does not: `pnpm box vm up`, then restart
  the agent for the phone's box switch to come back.
- "boxed workspaces need the box VM" from `tarfa spawn --box`: the VM is down (`pnpm box vm up`)
  or `~/.local/share/tarfa-box` is missing. `tarfa spawn` looks every time; only the phone's box
  switch is decided once, at the agent's start, so a missing switch needs an agent restart.
- A box that cannot reach a host: the egress proxy logs the refusal; add the host to
  `allowlist.txt` or to the box's role.
- To remove boxes from a machine: `pnpm box rm` each box (`pnpm box ls`), `pnpm box vm down`, then
  delete `~/.local/share/tarfa-box` (which holds the saved Claude sessions and the logs too) and
  `~/.config/tarfa-box`, and restart the agent. Each project keeps its `box/<name>` branches and
  `refs/box-base/*` refs: delete those by hand.

## Commands

All run from the repository root. `pnpm box` itself runs in `packages/box`, so `--repo` and the
host side of `--extra` must be absolute paths; relative ones are refused.

| Command | What it does |
|---|---|
| `pnpm box vm up` | Starts the VM and the proxies; installs Sysbox on first use. |
| `pnpm box vm down` | Stops the VM and the proxies. |
| `pnpm box vm status` | `active` with the VM's RSS on the host, or `inactive`. |
| `pnpm box image build [--recipe <recipe>]` | Builds the box image in the VM, through the egress proxy; with `--recipe`, the recipe's project image. |
| `pnpm box create <name> [--recipe <recipe>] [--mem 2g] [--cpus 2]` | Starts a box (default 2048 MiB, 2 CPUs, 4096 pids, Sysbox); with `--recipe`, on its image and with its caps. |
| `pnpm box ls` | Lists boxes with their state and memory cap. |
| `pnpm box rm <name> [--discard-sessions]` | Saves the box's Claude sessions (below), then removes the box and its nested Docker data. Refuses when the save fails (a stopped box, say); `--discard-sessions` removes it without saving. |
| `pnpm box exec <name> -- <command…>` | Runs a command as `agent` in `/work`; stdin is passed on. Output past 16 MiB stops the command with an error. |
| `pnpm box attach <name>` | Attaches to the box's tmux session, where Claude Code runs. |
| `pnpm box push <name> --repo <path> [--ref HEAD] [--extra host:box …] [--brief-file <path>] [--model <model>] [--name <session>] [--force]` | Copies a commit into `/work` as a bundle, plus extra files and the recipe's seed extras, then writes the launch data, which starts Claude Code. |
| `pnpm box fetch <name> --repo <path> [--force]` | Fetches the box's new commits into `box/<name>` and prints a diffstat (at most 200 files listed). |
| `pnpm box fetch <name> --repo <path> --forget` | Drops the recorded base after `pnpm box rm`. |
| `pnpm box grant <name> <grant> [--minutes N]` | Gives the box one of its role's grants (below), for N minutes or the grant's `maxMinutes`. |
| `pnpm box revoke <name> <grant>` / `pnpm box grants <name>` | Takes a grant back at once / lists the box's live grants. |
| `pnpm box proxies` | Runs both proxies in the foreground (what the unit runs). |

Inside a box, Claude Code starts without a first-run prompt: the image carries
`~agent/.claude.json` with onboarding done, `/work` trusted and the placeholder key approved, and
the box sets `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`, `DISABLE_AUTOUPDATER=1` and
`CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL=1`. Without them it calls api.anthropic.com,
platform.claude.com and raw.githubusercontent.com directly (refused by the egress proxy), checks
for updates and installs the official plugin marketplace from downloads.claude.ai. With them, a
box's Claude Code opens no direct connection in the live tests. `claude.ai` and
`downloads.claude.ai` stay on the allowlist because the image build installs Claude Code from
them, so a box can still reach them at runtime.

## Recipes

A recipe is a project's box setup, kept outside every repository in
`~/.config/tarfa-box/projects/<recipe>/` (the name follows the box-name rule). Its `recipe.json`:

```json
{ "project": "/abs/path/to/acme", "dockerfile": "Dockerfile", "seed": "seed.sh", "notes": "BOX.md", "mem": "2560m", "cpus": 2 }
```

Only `project` is required, and it must be absolute. `dockerfile`, `seed` and `notes` name files
in the recipe dir; an absolute path or a `..` is refused. `push` reads every recipe, so one bad
`recipe.json` fails every push until it is fixed.

- **`dockerfile`** builds `tarfa-box-recipe-<recipe>` from a tar of the recipe dir (`pnpm box image
  build --recipe <recipe>`), FROM whatever it names, usually `tarfa-box-agent`. Everything in the
  recipe dir goes into the build context, so keep no secret there. Without it, the recipe's boxes
  run `tarfa-box-agent`. A recipe image holds the base image it was built on: after `pnpm box
  image build`, rebuild every recipe image too.
- **`seed`** (executable) runs on the host when a box is pushed from the project or one of its git
  worktrees, in that checkout, for up to 30 minutes, without the pusher's `TARFA_*` variables. Each
  line it prints is an extra, `host:box` with an absolute host path, copied in like `--extra`. The
  secret-path refusal applies, so it cannot hand in files kept in the recipe dir: put those in the
  image with a `COPY` in the recipe's Dockerfile. **A seed must not execute files from the
  checkout** (its scripts, its `package.json` scripts, a Makefile): the checkout may hold branches
  fetched out of a box, so running them runs the box's code on the host.
- **`notes`** reach Claude Code as `--append-system-prompt`.
- **`mem`** and **`cpus`** are the caps of `pnpm box create --recipe`; `--mem` and `--cpus` win.
- **`role`** names the role its boxes get (below). It must exist when a box is created.

A recipe is picked twice and nothing checks the two agree: `pnpm box create --recipe <recipe>`
picks the image and caps, and `pnpm box push` picks the seed and notes from `--repo` (a
repository two recipes match is refused). Create the box with the recipe its repository matches.
A push whose recipe names another role than the box was made with is refused.

## Roles

A role is what a box may do beyond the base, kept in `~/.config/tarfa-box/roles/<role>/role.json`
(the name follows the box-name rule): extra egress hosts (`allow`), per-task grants (`grants`,
below) and a GitHub bot token (`github-token`, below). The hosts:

```json
{ "allow": ["demo.example.com", "*.example.org"] }
```

Each entry is a host name or `*.` and a name of two labels or more, in the allowlist's syntax,
with no scheme, port or IP. `*.example.org` opens everything under it: never write `*.co.uk` or
another public suffix. A box gets its role from its project's recipe, at create, and nowhere else:
there is no flag to pick one. Whoever creates a box still chooses the project (`tarfa spawn --box
<path>`, `pnpm box create --recipe`), so a host-side agent can name another project to get its
role; a box itself cannot create boxes. The role is recorded on the
host in `~/.local/share/tarfa-box/box-roles/<name>` (0600), written once the box runs and removed
with it, beside the box's token. The egress proxy gives a box the base list (default, plus
`allowlist.txt`) and its role's hosts, read from the role file on every request, so an edit takes
effect at once. A box with no role, whose role is gone or whose role file does not parse gets the
base list only (the proxy says so on stderr, once per box and failure). The model proxy treats every role alike.

### GitHub broker

A role whose dir holds `github-token` (0600; a file other users can read is refused, said once on
stderr) gets GitHub without the box ever holding the token. Give it a bot identity's token scoped
to the role's repositories, never one that can approve production. For a box of that role, a
CONNECT to `github.com:443` or `api.github.com:443` is answered by the egress proxy itself, listed
or not: it presents a certificate for that name signed by the broker CA, reads each request, drops
the box's `Authorization`, adds the role's (`Bearer` for the API, Basic `x-access-token` for git's
smart HTTP) and sends it on over TLS verified against the real host. The token file is read on
every request, so removing it stops the next one. Redirects go back to the box, never followed on
the host. A request inside the tunnel for another host, or with an absolute or `*` target, gets 421;
only GET, HEAD, POST, PUT, PATCH and DELETE go on, a GET or HEAD with a body is refused, and a
chunked body is sent on chunked, so the box cannot write a second request onto the connection. Any other box, an anonymous
request and every other host are tunnelled untouched, so they need the list as before.

- **The broker CA** is made once in `~/.local/share/tarfa-box/box-ca/` (key 0600), with a name
  constraint: it can vouch for `github.com` and the names under it only, so even its stolen key
  impersonates nothing else to a box. `createBox` installs `ca.crt` into the box's system trust
  (curl, git, gh) and the box gets `NODE_EXTRA_CA_CERTS`. A box made before the broker has no CA: once
  its role holds a token, its GitHub calls fail TLS. Recreate it. Without `openssl` on the host the
  proxies still start, with no broker.
- **In the box:** `gh` is in the image and `GH_TOKEN=tarfa-box-broker`, a placeholder (gh refuses to
  run without one) the broker replaces. git needs nothing: its first request comes without
  credentials and the broker adds them. Downloads GitHub redirects to (`codeload.github.com`,
  `objects.githubusercontent.com`) are plain tunnels: list them in the role if the box needs them.
- **What the broker refuses, whatever the token may do** (`egress/github-policy.ts`), with a 403
  that says why and before anything reaches GitHub, under `/repos/<owner>/<repo>` and
  `/repositories/<id>` alike: merging (any write to `…/pulls/<n>/merge`, `POST …/merges`), approving
  a deployment (`pending_deployments`, `deployment_protection_rule`) or a fork's workflow run
  (`…/runs/<id>/approve`), dispatching a workflow (`…/workflows/<id>/dispatches`, `…/dispatches`), a
  review whose `event` is `APPROVE`, and over GraphQL (body or query string) `mergePullRequest`,
  `enablePullRequestAutoMerge`, `enqueuePullRequest`, `mergeBranch`, `approveDeployments` and a review
  mutation with the `APPROVE` enum or a variable equal to it. A mutation is matched by its name in
  the document, so a document that merely mentions one in a string literal is refused too. A review
  or GraphQL body is read whole (1 MiB at most, 413 past it) and refused when it does not parse.
  Paths are matched decoded and in lower case; one with a `.` or `..` segment, `;` or a backslash
  is refused rather than guessed at, and method-override headers are dropped. Re-running a
  workflow is not refused. On `github.com` itself nothing is refused: it takes the token for git,
  and its web routes want a browser session instead.
- **Every brokered request is recorded** in `~/.local/share/tarfa-box/github-log/<box>.jsonl`
  (0600) when its connection is done: time, host, method, path with its query, status (`aborted`
  when either side hung up first, so GitHub may have acted) and, for a refused one, why. The log
  stays after the box goes and is not rotated.
- **The token's permissions are the boundary.** The list above is a backstop, not an allowlist:
  pushing to a branch, closing an issue or anything else the token can do goes through. A role must
  hold a token that cannot do what the role must not, and the repository's rules must hold too.
  Anything it can write somewhere public is also a way out for the box's data.
- **What GitHub hands back reaches the box.** Short-lived credentials made from the token (signed
  download and Actions log URLs, Git LFS batch headers) are in the responses the box reads.
  `uploads.github.com` (`gh release upload`) is not brokered.

### Grants

A grant is something a role offers a box for one task, not standing: an SSH command service (a
read-only database gate, say) that the host runs for the box while the grant lasts. It is declared
in `role.json` by the operator:

```json
{ "grants": { "prod-read": { "label": "Read the production database", "ssh": "reader@db.example.com",
  "key": "reader-key", "knownHosts": "known_hosts", "verbs": ["sql", "tables"], "maxMinutes": 60 } } }
```

The grant's name follows the box-name rule. `label` (1 to 80 printable characters) is what the
phone shows; `ssh` is `user@host` or `user@host:port` (22 by default); `verbs` is a non-empty
list of plain words, the first word a run may send; `maxMinutes` is a whole number from 1 to 1440.
`key` and `knownHosts` are files in the role dir; the key never enters a box. `pnpm box grant
<box> prod-read` gives it, recorded in `~/.local/share/tarfa-box/grants/<box>/<grant>` (0600, its
expiry inside); it stops counting when it expires, and is removed on `pnpm box revoke` or with the box.

- **The box's `ssh` is a shim** (`image/grant-ssh.cjs`, at `/usr/local/bin/ssh`): boxes reach no
  SSH port, so it posts its argv and stdin through the egress proxy to `grant.tarfa-box.internal`,
  which is never looked up. The proxy knows the box by its token (an anonymous request runs
  nothing) and hands the call to the grant runner.
- **The host decides everything but the command.** The runner finds the grant whose `user@host`
  is a word of the argv; the box's own options are dropped and only the words after the target go
  on, the first of which must be one of the grant's `verbs`, each plain (no shell character). It
  runs `ssh -F /dev/null` with the role's key and known hosts, `StrictHostKeyChecking=yes`, no
  forwarding and an environment of `PATH` alone. Two grants on one target are told apart by
  their verbs. The run is killed when the grant expires or is revoked (looked at every 2 s) or the
  box hangs up; that stops the host's ssh, not necessarily the command on the server, so the gate
  should bound its own queries. One run at a time per box, four in all.
- **Every run is logged** in `~/.local/share/tarfa-box/grant-log/<box>.jsonl` (0600): a line
  before it starts (time, grant, command, the first MiB of stdin; nothing runs if it cannot be
  written) and one when it ends (exit code, sizes, why it was stopped). Output reaches the box, 16
  MiB at most per stream; a cut one makes the box's ssh fail. What the gate returns, including
  the host ssh's own errors, is what the task reads. A refusal names no host path.
- **Who may give a grant:** whoever runs `pnpm box grant` on the host, or a phone paired with the
  agent, when the box asks. Inside a box, `tarfa grant <grant> [--minutes N] -- <why>` sends the
  request over the box channel; the agent checks it against the box role (a grant it offers, within
  its `maxMinutes`, one waiting request per workspace) and answers at once that the phone was asked,
  so the session stays free to talk with the user meanwhile. The phone marks the workspace in its
  list and shows the request inside it, over the terminal, with the role, grant label and minutes,
  all from the host, and the box's reason marked as its own words. Approve gives the grant for the
  minutes asked, as `pnpm box grant` does; deny gives nothing. A request waits however long the
  decision takes, across agent restarts (`grant-requests/<box>.jsonl` in the state dir keeps each
  request and its outcome); closing the workspace drops it. The box's Claude is told the outcome as
  a message into its session; an approval names how to run the grant (`ssh <user@host> <verb> …`,
  the only thing a box knows of it). Asking for a grant the box holds already asks nothing and
  answers with that line. Each request needs its own approval: nothing renews itself. The
  workspace's grant history (its menu, or the request's History button) lists each request with its
  reason and outcome, and each command its box ran under a grant, from the grant log.

What roles do not do yet:
- **No secret in a box.** A role's credentials stay on the host, in the role dir; no password
  manager is read at spawn. Only GitHub is brokered.
- **The box's browser gets the base list only.** Chromium drops credentials from a proxy URL, so
  its requests reach the egress proxy anonymous.
- **One role per project.** A project's recipe picks it; for one task, a box gets more only
  through a grant its role offers, given on the host.
- **Running the orchestrator itself in a box is not covered.** Boxes hold workers; the session that
  spawns them, reads their results and lands their work stays on the host.

## The control dir

`pushIn` writes the launch data to `/home/agent/.tarfa-box/` in the box, out of `/work`, so the
agent's repository never sees it: `brief.md`, `model`, `name`, `notes.md`, then `ready` last. The
box's tmux session waits for `ready`, then runs
`claude --dangerously-skip-permissions [--model <model>] [--name <name>] [--append-system-prompt <notes>] [-- <brief>]`,
each file's content as one argument; the `--` keeps a brief that starts with `-` from being read
as an option. A part whose file is absent or empty is left out; with no brief, claude starts with
no prompt.

The brief is used once: on launch the session renames `ready` to `started`. A box restart finds
`started` and runs `claude --dangerously-skip-permissions --continue` with the same model, name
and notes but no brief; if that fails (no session to continue), it starts a fresh claude, still
without the brief. Each push clears the whole dir, `started` included, but does not restart a
claude that is already running: the new launch data applies at the box's next start.

## Saved sessions

Before a box is removed, its Claude Code transcripts (`~agent/.claude/projects`) are copied out
to `~/.local/share/tarfa-box/sessions/<name>-<UTC time>.tar.gz` (mode 0600, in a 0700 dir), so
what the agent did can be read later for mistakes, prompt injection or exfiltration. `pnpm box
rm`, a workspace close (`docs/BOXES.md`) and the cleanup of a box that failed to start all save
first; only that last one removes the box when the save fails. A box with no `projects` dir (its
Claude Code never ran) saves nothing. The archive is read through `docker exec` (`docker cp`
fails on a freshly created Sysbox box), capped at 256 MiB (a box past it is kept until `--discard-sessions`), checked whole with `tar -tzf` and never
extracted on the host. The box wrote it: it is evidence of what the box chose to leave, not a
tamper-proof record, and a hostile box can make it say anything. Nothing prunes the directory.

## Model traffic log

The model proxy keeps every request it sends upstream and what came back, on the host, where no
box can reach or edit it: `~/.local/share/tarfa-box/traffic/<box>/<UTC day>.<run>.jsonl.gz` (0600,
in 0700 dirs), one file per start of the proxies, with anonymous requests (the legacy placeholder)
under `_anonymous`. Each record is one gzip member holding one JSON line: `time`, `box`,
`method`, `path`, `status` (0 when upstream failed before answering; the box got 502),
`request` (the body as sent upstream, after the policy), `response` (up to 32 MiB of the body as
upstream sent it, with `responseTruncated`) and `complete` (false when either side stopped
first). Read a day with `zcat <day>.* | jq`. A failed write is cut back off, and a crash leaves
its half-written member at the end of its own run's file, so no record hides those after it.

Requests the proxy refused, which never left the host, are not kept. A failed write closes the
proxy to new requests until it restarts, as a failed usage write does. Each box may add 2 GiB
(compressed) a UTC day, and nothing is admitted with less than 2 GiB free on that filesystem;
past either, the box's requests get 429 rather than go unrecorded. Records waiting to be written
count against the request limit, so a slow disk holds new requests (503) instead of filling memory.

Unlike the saved sessions, which the box wrote, this is the record of what it really sent; set
the two side by side to find what a box hid. A name reused by a later box shares its directory:
`time` tells them apart. The log holds whatever the boxes sent the model (code, files, anything
they read) and keeps no credential. Nothing prunes it: a long conversation resends its whole
history every turn, so expect it to grow fast and remove old days yourself.

## Live tests

The unit tests run in the normal suite. The live tests need the VM (`pnpm box vm up`, then
`pnpm box image build`) and are skipped unless asked for:

- `TARFA_BOX_LIVE=1 heavy pnpm --filter @tarfa/box exec vitest run vm.live` — the VM, its
  proxies and their refusals.
- `TARFA_BOX_LIVE=1 heavy pnpm --filter @tarfa/box exec vitest run boxes.live` — two boxes run
  Postgres and nginx on the same ports, a memory bomb dies at its own box's cap, Sysbox refuses a
  `core_pattern` write, and Claude Code reaches its prompt in the tmux session with the flags
  the control dir gives.
  `TARFA_BOX_RUNTIME=privileged` runs it on the privileged runtime instead.
- `TARFA_BOX_LIVE=1 heavy pnpm --filter @tarfa/box exec vitest run e2e.live` — Claude Code
  (`claude -p`, Sonnet, at most 30 turns) adds a column and a test to a small Node + Postgres
  repository, runs `npm test` until it passes and commits. The host fetches the commit, checks it
  changed the schema and the test, and runs `npm test` on a clean checkout of it (more tests than
  before, all passing). No string of an Anthropic credential's shape (API key or OAuth token) is
  found under `/work` or the agent's home, and no `sk-ant-` prefix in PID 1's, claude's or the
  container's environment. It
  spends real tokens (about 75k, mostly cached input): run it once.
- `TARFA_BOX_BUDGET=1 heavy pnpm --filter @tarfa/box exec vitest run budget.live` — the memory
  measurement below (about 15 minutes; it removes its boxes afterwards).

`heavy` is a local wrapper that bounds a job's memory on a shared host; drop it where there is none.

## Memory budget

Target: the VM's RSS on the host stays at or under 8192 MiB with five boxes, each running an
idle Postgres. Measured with `budget.live` (above) in a 15 GiB, 8-CPU VM that was not freshly
booted: it had just built the image and run the other live tests.

| | VM RSS (host) | Guest used | Guest cache | Per box (`docker stats`) | Postgres in each box |
|---|---|---|---|---|---|
| Before any box | 3452 MiB | 534 MiB | 1035 MiB | – | – |
| Five boxes just started | 4979 MiB | 1346 MiB | 3421 MiB | 115–144 MiB | 21–24 MiB |
| After 10 min idle | **4536 MiB** | 952 MiB | 559 MiB | 58–62 MiB | 24–25 MiB |

**Result: 4536 MiB, under the 8192 MiB target.**

What dominates: not the boxes. After ten idle minutes the guest uses under 1 GiB and keeps about
0.5 GiB of cache (the VM drops its file cache every 5 minutes), yet the host holds 4.5 GiB. Most
of the RSS is guest memory touched earlier (the image build, the pulls, the previous tests) that
the balloon's free-page reporting has not handed back; it was already 3.4 GiB before the first
box. The five boxes themselves added about 1.1 GiB to the RSS (about 220 MiB each). Inside the
guest an idle box costs about 60 MiB: its nested dockerd and containerd, and a 25 MiB Postgres.
The VM's own daemons (dockerd, containerd, sysbox-mgr, sysbox-fs) add about 230 MiB.

## Limits and known gaps

- **The proxies know each box, but treat most of them alike.** Both name the box that sent a
  request (above), and egress adds each box's role hosts, yet the base allowlist, the token cap and
  the concurrency cap (4 requests) are still shared by every box. Every box can reach the VM itself through its network's gateway (its sshd
  takes keys only).
- **The egress proxy checks names, not TLS.** A CONNECT is allowed by its hostname, but inside the
  tunnel the box chooses the TLS SNI. An allowlisted name served by a shared CDN front end
  (Cloudflare, Google front ends including `storage.googleapis.com`, Fastly for PyPI) can carry a
  request for another tenant of that CDN. The resolved addresses are still checked, so the host
  and private ranges stay closed. Planned: require the SNI to match the CONNECT host.
- **The operator owns the allowlist's reach.** The proxy refuses private and reserved addresses
  only. An extras entry or wildcard that resolves to the host's own public address reaches
  whatever the host serves there.
- **Exfiltration through allowed hosts.** An agent can send data out through any host the egress
  proxy allows: pushing an image to Docker Hub, uploading to a `storage.googleapis.com` signed
  URL, publishing to npm. The allowlist limits where traffic goes, not what it carries.
- **Sysbox adds root daemons in the VM, and the VM kernel is shared.** `sysbox-mgr` and
  `sysbox-fs` run as root in the VM; a kernel or Sysbox bug reachable from a box reaches every box.
  The VM is the boundary that protects the host.
- **Model proxy policy.** Anything that makes Anthropic's servers fetch on the box's behalf is
  refused: server tools other than web search (web fetch, code execution), URL and file sources in
  messages, MCP servers and containers. Custom (untyped) client tools and `web_search_*` are
  allowed, so web search results do come back into the box, and the box's search queries are an
  outbound channel of their own.
- **The daily token cap is soft near its limit.** It counts per UTC day. A request is admitted while the day's total is
  under the cap; one admitted request can run past it, by up to its own size.
- **`-sandbox on,spawn=deny` is not possible.** The proxies are reached through `cmd:` guestfwd,
  which spawns a dialer per connection, so QEMU's spawn sandbox cannot be enabled.
- **Any process in a box can spend the subscription.** The proxy tells boxes apart, not clients: a
  request with a bearer gets the subscription token, whoever sent it, including a client given
  `ANTHROPIC_AUTH_TOKEN` (sent as a bearer). Give an API-key client (Pi, OpenCode) only
  `ANTHROPIC_API_KEY="$CLAUDE_CODE_OAUTH_TOKEN"` (the box token), set for that command, never in the
  container's environment: Claude Code prefers an API key over its OAuth token, and interactive
  Claude Code billed to an API key is refused by an account whose only credit is a promotional
  grant that excludes Claude Code ("Your credit balance is too low"). Boxes share the
  subscription's usage limits with every other session on it; the daily token cap is the only
  brake the proxy adds.
- **`--extra` refuses known secret paths, best-effort.** It refuses paths such as `~/.ssh`,
  `~/.aws` or `~/.config/tarfa-box` and anything that holds them, but cannot recognise every
  secret: check what you copy in.

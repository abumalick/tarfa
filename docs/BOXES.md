# Boxed workspaces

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
   PM, APC and screen's `ESC k` title. So the host tmux never sees, acts on or answers a box's
   OSC 52, OSC 7501, title or passthrough. That is the only layer that closes the host side:
   with `set-clipboard on`, a pane's OSC 52 writes the host server's paste buffers and an OSC 52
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
   `allow-set-title` exists from tmux 3.5, so `tarfa spawn --box` refuses an older tmux.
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

- **Not filtered:** a plain-text URL the box prints stays a link the phone opens on a tap. Its
  target is what the screen shows; a pairing link still asks before it adds a machine.
  `allow-rename` is left alone: the window name names nothing in Tarfa. The box cannot reach
  `BROWSER`/`POST /open`: its programs run in the box, not under the host pane.
- **Optional server hardening:** `set-clipboard external` in the tmux config makes every pane's
  own OSC 52 inert on the host (Claude Code's `/copy` keeps working; a program's OSC 52 inside
  tmux stops reaching the phone). Boxes do not need it; it is the machine owner's choice.

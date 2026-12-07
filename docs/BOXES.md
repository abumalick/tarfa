# Boxed workspaces

## Box output is untrusted on the phone

A boxed workspace's pane runs `boxAttachLoop`, an ssh into the box's own tmux, so whatever the
box prints passes through the host pane, then through the agent's attach client to the phone.
None of it may set the phone's clipboard, change the workspace's status, rename it, or hide a
link target. Where each sequence is stopped:

| Sequence | Where it acts | Stopped at |
|---|---|---|
| OSC 0/2 (title) | tmux sets the pane title, which names the workspace (`deriveWorkspaceName`) | tmux: `allow-set-title off` on the pane |
| Passthrough (`DCS tmux;`) | tmux writes the wrapped bytes raw to its clients | tmux: `allow-passthrough off` on the pane |
| OSC 7501 (status) | the patched tmux keeps the pane's record (`pane_program_state`) | the agent's read of tmux: `listSessions` drops a boxed pane's record |
| OSC 52 (clipboard) | tmux re-emits it to the pane's clients; the PWA writes the clipboard | the agent's stream: every OSC is dropped from a boxed attach |
| OSC 8 (hyperlink) | tmux re-emits it; the PWA opens its hidden target, of any scheme, on a tap | the same stream filter (the label stays as plain text) |

- **The pane options are set in the same tmux command as `new-session`** (`createSession` with
  `box`, used by spawn and unpark), so the pane is locked before the box's first byte. The
  agent's own `select-pane -T` still sets the title under the lock: `--title`, `tarfa rename`
  and unpark's restored name go through it. A boxed workspace is named by that title, or by
  its id when it has none, never by its folder. `allow-set-title` exists from tmux 3.5, so
  `tarfa spawn --box` refuses an older tmux.
- **OSC 7501 cannot be stopped inside tmux:** the patch has no option to ignore it, and a pipe
  in the attach loop would take the box's pane off a terminal. tmux still keeps the box's
  record; the agent never reads it, so neither `applyProgramStatus` nor the `asking` flag sees
  it.
- **OSC 52 and OSC 8 cannot be stopped per session in tmux:** `set-clipboard` is a server
  option, and the hyperlinks feature belongs to the client's terminal type. tmux re-renders a
  pane rather than passing its bytes on, so after it the only OSC sequences in the attach
  stream are tmux's own, and the filter (`application/box-output-filter.ts`) drops all of them
  rather than the two the phone acts on today: a handler the PWA gains later stays closed to
  boxes. It ends a sequence where xterm.js does (BEL, ST, CAN, SUB, or an ESC that starts
  another) and carries its state across chunks without buffering what it drops. Lost on a
  boxed attach: tmux's colour queries (OSC 10/11) and titles, which the phone does not use.
  Whether the attach is boxed comes from the session's `@tarfa_box`, never from the phone.
- **Not filtered:** a plain-text URL the box prints stays a link the phone opens on a tap. Its
  target is what the screen shows; a pairing link still asks before it adds a machine.
  `allow-rename` is left alone: the window name names nothing in Tarfa. The box cannot reach
  `BROWSER`/`POST /open`: its programs run in the box, not under the host pane.
- **Host-side, with `set-clipboard on`** in the user's tmux config: a box's OSC 52 still lands
  in the host server's paste buffers, and an OSC 52 query (`52;c;?`) answers with the top
  buffer, which may hold what another workspace copied. `set-clipboard` is server-wide, so only
  `external` (Claude Code's `/copy` keeps working; a program's own OSC 52 inside tmux stops
  reaching the phone) closes it.

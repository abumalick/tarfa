// Builds the command used to bring a parked workspace back.
//
// Two things this must get right:
//  - Flags survive. The PWA's default create command is `claude --model 'opus[1m]'`, not
//    bare `claude`, so hardcoding `claude --resume <id>` would silently drop the model (and
//    any other flag the user set). `--model` and `--resume` compose fine. Splitting on
//    whitespace also leaves the model's shell quoting intact, which `opus[1m]` needs.
//  - A stale session id must not destroy the workspace. `claude --resume <unknown>` is a
//    hard error with no fallback, and because the command IS the pane's process, that exit
//    makes tmux destroy the session and the workspace vanish from the list. The `|| exec`
//    tail degrades to a fresh session instead — the same degradation already chosen for a
//    workspace that never had a session id. tmux runs the command string through a shell,
//    so `||` and `exec` work without an `sh -c` wrapper.
//  - A killed session must not degrade. A status of 128 or more is a signal (SIGKILL from the
//    out-of-memory killer is 137), not a stale id: the pane then exits, the workspace is logged
//    as ended and can be resumed again, instead of a blank conversation taking its place.
//  - It runs under sh. tmux hands the string to the user's default-shell, and fish has neither
//    `$?` nor `{ }`: the line would not parse and the pane would die at once.
export function resumeCommand(command: string, sessionId: string | undefined): string {
  // An empty (or whitespace-only) command has nothing to resume or fall back to — building
  // `--resume <id> || exec` from it would leave a malformed, pane-killing shell string.
  if (!sessionId || command.trim().length === 0) {
    return command;
  }
  const base = stripResumeFlag(unwrapResume(command));
  return `${SH}'${`${base} --resume ${sessionId}${FALLBACK}${base}; }`.replaceAll("'", "'\\''")}'`;
}

const SH = 'exec /bin/sh -c ';
const FALLBACK = ' || { [ $? -ge 128 ] || exec ';
const LEGACY_FALLBACK = ' || exec ';

// An agent that predates `storedCommand` on unpark recorded this function's own output as
// `@tarfa_command`. Only that exact shape is unwrapped, old or new: the fallback arm equals the
// first arm without its `--resume`.
function unwrapResume(command: string): string {
  if (command.startsWith(`${SH}'`) && command.endsWith("'")) {
    command = command.slice(SH.length + 1, -1).replaceAll("'\\''", "'");
  }
  for (const [separator, end] of [[FALLBACK, '; }'], [LEGACY_FALLBACK, '']] as const) {
    const at = command.indexOf(separator);
    if (at < 0 || !command.endsWith(end)) continue;
    const fallback = command.slice(at + separator.length, command.length - end.length).trim();
    if (stripResumeFlag(command.slice(0, at)) === stripResumeFlag(fallback)) return fallback;
  }
  return command;
}

// Drops an existing `--resume <value>` pair so parking a workspace twice replaces the id
// instead of appending a second, conflicting flag.
function stripResumeFlag(command: string): string {
  const parts = command.split(/\s+/).filter((p) => p.length > 0);
  const out: string[] = [];
  let skipNext = false;
  for (const part of parts) {
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (part === '--resume') {
      skipNext = true; // also skip its value
      continue;
    }
    out.push(part);
  }
  return out.join(' ');
}

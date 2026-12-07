#!/bin/bash
# Tests the entrypoint's launch mode: the argv claude gets from the control dir. claude, tmux,
# runuser, dockerd and docker are stubs; the entrypoint's PID 1 path never runs here.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
entrypoint="$here/entrypoint.sh"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

stubs="$tmp/bin"
mkdir -p "$stubs"
# Records each call's argv in calls/<n>; with NO_SESSION=1, --continue fails like claude with nothing to continue.
cat >"$stubs/claude" <<'EOF'
#!/bin/bash
n=$(find "$CLAUDE_CALLS" -type f | wc -l)
printf '%s\0' claude "$@" >"$CLAUDE_CALLS/$n"
for arg in "$@"; do
  if [ "$arg" = --continue ] && [ "${NO_SESSION:-}" = 1 ]; then exit 1; fi
done
EOF
for cmd in tmux runuser dockerd docker; do
  printf '#!/bin/bash\necho "%s $*" >>"$STUB_CALLS"\nexit 1\n' "$cmd" >"$stubs/$cmd"
done
chmod +x "$stubs"/*

failures=0
fail() {
  echo "FAIL: $*" >&2
  failures=$((failures + 1))
}

control="$tmp/control"

# A fresh control dir holding the given files ("name=content" pairs).
fill() {
  rm -rf "$control" "$tmp/calls" "$tmp/stub-calls"
  mkdir -p "$control" "$tmp/calls"
  for pair in "$@"; do printf '%s' "${pair#*=}" >"$control/${pair%%=*}"; done
}

run_launch() {
  HOME="$tmp" PATH="$stubs:$PATH" BOX_CONTROL_DIR="$control" CLAUDE_CALLS="$tmp/calls" STUB_CALLS="$tmp/stub-calls" \
    timeout 20 bash "$entrypoint" launch
}

launch() {
  fill "$@"
  touch "$control/ready"
  run_launch
}

calls() {
  find "$tmp/calls" -type f | wc -l
}

argv() {
  tr '\0' '\n' <"$tmp/calls/${1:-0}"
}

expect_argv() {
  local name=$1 expected=$2 call=${3:-0}
  if [ ! -e "$tmp/calls/$call" ]; then
    fail "$name: no claude call $call"
    return
  fi
  if [ "$(argv "$call")" != "$expected" ]; then
    fail "$name: got argv:"$'\n'"$(argv "$call")"$'\n'"expected:"$'\n'"$expected"
  fi
  if [ -e "$tmp/stub-calls" ]; then fail "$name: called $(cat "$tmp/stub-calls")"; fi
}

launch brief.md='Fix the bug.' model=sonnet name=fix-bug notes.md='Run npm test.'
expect_argv 'every part' "claude
--dangerously-skip-permissions
--model
sonnet
--name
fix-bug
--append-system-prompt
Run npm test.
--
Fix the bug."
if [ -e "$control/ready" ] || [ ! -e "$control/started" ]; then fail 'the first launch did not turn ready into started'; fi

launch
expect_argv 'no part' "claude
--dangerously-skip-permissions"

launch model=opus brief.md='Go.'
expect_argv 'model and brief only' "claude
--dangerously-skip-permissions
--model
opus
--
Go."

launch name=n notes.md='Notes.'
expect_argv 'name and notes only' "claude
--dangerously-skip-permissions
--name
n
--append-system-prompt
Notes."

launch brief.md=$'---\ntitle: front matter\n---\nDo it.'
expect_argv 'a brief that starts with ---' "claude
--dangerously-skip-permissions
--
---
title: front matter
---
Do it."

# Each file is one argv element, never re-parsed by a shell.
brief=$'- a $(touch "$HOME/pwned") `x` "q" \'s\'\n\n* b; rm -rf /'
launch brief.md="$brief"
if [ "$(tr -cd '\0' <"$tmp/calls/0" | wc -c)" -ne 4 ]; then fail "the brief was not exactly one argument: $(argv)"; fi
if [ "$(tr -d '\0' <"$tmp/calls/0")" != "claude--dangerously-skip-permissions--$brief" ]; then
  fail "the brief was changed on its way: $(argv)"
fi
if [ -e "$tmp/pwned" ]; then fail 'the brief was run by a shell'; fi

# A restart after the first launch continues the session, without the brief.
fill brief.md='Fix the bug.' model=sonnet name=fix-bug notes.md='Run npm test.'
touch "$control/started"
run_launch
expect_argv 'restart' "claude
--dangerously-skip-permissions
--continue
--model
sonnet
--name
fix-bug
--append-system-prompt
Run npm test."
if [ "$(calls)" -ne 1 ]; then fail "restart: $(calls) claude calls, expected 1"; fi

# With no session to continue, a fresh one, still without the brief.
fill brief.md='Fix the bug.' model=sonnet
touch "$control/started"
NO_SESSION=1 run_launch
expect_argv 'restart, no session: --continue first' "claude
--dangerously-skip-permissions
--continue
--model
sonnet"
expect_argv 'restart, no session: then fresh' "claude
--dangerously-skip-permissions
--model
sonnet" 1
if [ "$(calls)" -ne 2 ]; then fail "restart with no session: $(calls) claude calls, expected 2"; fi

# Waits for ready.
fill
run_launch &
pid=$!
sleep 1.5
if [ "$(calls)" -ne 0 ]; then fail 'claude started before ready'; fi
printf 'haiku' >"$control/model"
touch "$control/ready"
wait "$pid" || fail "launch exited $?"
expect_argv 'after waiting' "claude
--dangerously-skip-permissions
--model
haiku"

if [ "$failures" -gt 0 ]; then
  echo "entrypoint.test.sh: $failures failure(s)" >&2
  exit 1
fi
echo 'entrypoint.test.sh: ok'

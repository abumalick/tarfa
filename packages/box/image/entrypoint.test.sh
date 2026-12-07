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
cat >"$stubs/claude" <<'EOF'
#!/bin/bash
printf '%s\0' claude "$@" >"$CLAUDE_ARGV"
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

# Runs launch mode on a fresh control dir holding the given files ("name=content" pairs).
launch() {
  control="$tmp/control"
  rm -rf "$control" "$tmp/argv" "$tmp/calls"
  mkdir -p "$control"
  for pair in "$@"; do printf '%s' "${pair#*=}" >"$control/${pair%%=*}"; done
  touch "$control/ready"
  HOME="$tmp" PATH="$stubs:$PATH" BOX_CONTROL_DIR="$control" CLAUDE_ARGV="$tmp/argv" STUB_CALLS="$tmp/calls" \
    timeout 20 bash "$entrypoint" launch
}

argv() {
  tr '\0' '\n' <"$tmp/argv"
}

expect_argv() {
  local name=$1 expected=$2
  if [ "$(argv)" != "$expected" ]; then
    fail "$name: got argv:"$'\n'"$(argv)"$'\n'"expected:"$'\n'"$expected"
  fi
  if [ -e "$tmp/calls" ]; then fail "$name: called $(cat "$tmp/calls")"; fi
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
Fix the bug."

launch
expect_argv 'no part' "claude
--dangerously-skip-permissions"

launch model=opus brief.md='Go.'
expect_argv 'model and brief only' "claude
--dangerously-skip-permissions
--model
opus
Go."

launch name=n notes.md='Notes.'
expect_argv 'name and notes only' "claude
--dangerously-skip-permissions
--name
n
--append-system-prompt
Notes."

# Each file is one argv element, never re-parsed by a shell.
brief=$'- a $(touch "$HOME/pwned") `x` "q" \'s\'\n\n* b; rm -rf /'
launch brief.md="$brief"
if [ "$(tr -cd '\0' <"$tmp/argv" | wc -c)" -ne 3 ]; then fail "the brief was not exactly one argument: $(argv)"; fi
if [ "$(tr -d '\0' <"$tmp/argv")" != "claude--dangerously-skip-permissions$brief" ]; then
  fail "the brief was changed on its way: $(argv)"
fi
if [ -e "$tmp/pwned" ]; then fail 'the brief was run by a shell'; fi

# Waits for ready.
control="$tmp/control"
rm -rf "$control" "$tmp/argv"
mkdir -p "$control"
HOME="$tmp" PATH="$stubs:$PATH" BOX_CONTROL_DIR="$control" CLAUDE_ARGV="$tmp/argv" STUB_CALLS="$tmp/calls" \
  timeout 20 bash "$entrypoint" launch &
pid=$!
sleep 1.5
if [ -e "$tmp/argv" ]; then fail 'claude started before ready'; fi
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

#!/usr/bin/env bash
# Tests for tarfa-guard.sh, the PreToolUse hook that refuses process-killing commands which
# can reach the tmux server or the agent from inside a workspace. Table-driven: each row is a
# Bash command and whether the guard must let it through.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
GUARD="${HERE}/tarfa-guard.sh"

fails=0

# Claude Code and Codex both send the command JSON-encoded in tool_input.command.
payload() {
  local cmd="$1"
  cmd="${cmd//\\/\\\\}"
  cmd="${cmd//\"/\\\"}"
  cmd="${cmd//$'\n'/\\n}"
  printf '{"session_id":"s","hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"%s","description":"kill it"}}' "$cmd"
}

expect() {
  local want="$1" cmd="$2" code=0
  payload "$cmd" | TMUX_PANE=%1 bash "$GUARD" >/dev/null 2>&1 || code=$?
  local got=broken
  case "$code" in 0) got=allow ;; 2) got=deny ;; esac
  if [ "$want" = "$got" ]; then
    echo "  ok: $want  $cmd"
  else
    echo "  FAIL: expected $want, got $got (exit $code): $cmd"
    fails=$((fails + 1))
  fi
}

echo "tarfa-guard.sh"
echo " refuses"
expect deny 'pkill -f "x"'
expect deny 'pkill node'
expect deny '/usr/bin/pkill -f claude'
expect deny 'killall tmux'
expect deny 'kill -9 -1'
expect deny 'kill -- -1'
expect deny 'kill -s KILL -1'
expect deny 'kill $(pgrep -f vite)'
expect deny 'kill -9 `pgrep node`'
expect deny 'kill $(pidof chromium)'
expect deny 'pgrep -f vite | xargs kill'
expect deny 'pgrep -f vite | xargs -r kill -9'
expect deny 'tmux kill-server'
expect deny 'tmux kill-ser'
expect deny 'tmux kill-session -a'
expect deny 'tmux kill-session -t foo -a'
expect deny 'cd /tmp && pkill -f x'
expect deny 'true; killall node'
expect deny 'echo hi | pkill -f x'
expect deny 'sudo pkill -f x'
expect deny 'env FOO=1 pkill -f x'
expect deny 'FOO=1 pkill -f x'
expect deny 'sh -c "pkill -f x"'
expect deny "bash -c 'killall node'"
expect deny 'timeout 5 pkill -f x'
expect deny 'nohup pkill -f x'
expect deny $'ls\npkill -f x'
expect deny 'echo $(pkill -f x)'
expect deny 'echo "$(pkill -f x)"'
expect deny 'sh -c "cd /; pkill -f x"'
expect deny "bash -c 'true && killall node'"
expect deny '"pkill" -f x'


echo " refuses raw inbox posts and re-parenting"
expect deny 'printf x | nc -U ~/.tarfa/inbox/perch-a.sock'
expect deny 'nc -U /run/user/1000/cc-socks/123.sock'
expect deny 'nc -NU "$HOME/.tarfa/inbox/perch-a.sock"'
expect deny 'ncat -U ~/.codex/app-server-control/app-server-control.sock'
expect deny 'socat - UNIX-CONNECT:$HOME/.tarfa/inbox/perch-a.sock'
expect deny 'echo hi | socat - unix-client:/run/user/1000/cc-socks/9.sock'
expect deny 'curl --unix-socket ~/.codex/app-server-control/app-server-control.sock http://x/'
expect deny "sh -c 'printf x | nc -U ~/.tarfa/inbox/perch-a.sock'"
expect deny 'tmux set-option -t perch-x @tarfa_parent perch-y'
expect deny 'tmux set -t perch-x @tarfa_codex_thread abc'
expect deny 'tmux set-option -t perch-x @tarfa_box acme-1'
expect deny 'tmux set -u -t perch-x "@tarfa_box"'
expect deny 'tmux set-option -u -t perch-x @tarfa_parent'
expect deny 'tmux set -q -t perch-x "@tarfa_parent" perch-y'
expect deny 'tmux ls \; set -t perch-x @tarfa_parent perch-y'
expect deny 'sudo tmux set-option -t perch-x @tarfa_parent perch-y'
expect deny 'tmux setw -t a @tarfa_parent b'
expect deny 'tmux set-window-option -t a:1 @tarfa_codex_thread abc'
expect deny 'tmux setw -g @tarfa_parent b'
expect deny 'tmux set-window-opt -q -t a "@tarfa_parent" b'
expect deny 'printf x | nc -U ~/.perch/inbox/perch-a.sock'
expect deny 'tmux set-option -t perch-x @perch_parent perch-y'
expect deny 'tmux set -t perch-x @perch_codex_thread abc'
expect deny 'jq . x.json > ~/.tarfa/status.json'
expect deny 'echo {} | tee ~/.tarfa/status.json'
expect deny 'mv /w/new.json "$HOME/.tarfa/status.json"'
expect deny 'sed -i s/a/b/ ~/.tarfa/status.json'
expect deny 'jq . x.json > ~/.tarfa/status.json 2>/dev/null'
expect allow "sed -n '/a-bi/p' ~/.tarfa/status.json"
expect allow 'cat ~/.tarfa/status.json 2>/dev/null'
expect allow 'cat ~/.tarfa/status.json'
expect allow 'cp ~/.tarfa/status.json /w/copy.json'
expect allow 'jq . ~/.tarfa/status.json > /w/copy.json'

echo " allows"
expect allow 'kill 1234'
expect allow 'kill -9 1234 5678'
expect allow 'kill -TERM %1'
expect allow 'kill $(cat server.pid)'
expect allow 'pgrep -af vite'
expect allow 'ps aux | grep node'
expect allow 'echo "use pkill carefully"'
expect allow 'git commit -m "refuse killall in workspaces"'
expect allow 'tmux -S /tmp/test.sock kill-server'
expect allow 'tmux -L test kill-server'
expect allow 'tmux -f /dev/null -S /w/t.sock kill-server'
expect allow 'tmux -f/dev/null -L test kill-server'
expect allow 'tmux -f "/w/my conf" -L test kill-server'
expect allow "rg -l x | xargs grep -n 'use tmux kill-server'"
expect deny 'echo x | xargs tmux kill-server'
expect deny 'echo x | xargs -I X tmux kill-server'
expect deny "echo x | xargs -0 -d '\\\\n' -n 1 tmux kill-server"
expect allow "rg -l x | xargs -n 1 grep -n 'use tmux kill-server'"
expect deny 'bash -c "echo \"hi\"; pkill -f x"'
expect deny "tmux display-message 'ls -S' \\; kill-server"
expect allow 'tmux kill-session -t perch-abc'
expect allow "tmux kill-session -t '=perch-1'"
expect allow 'rg pkill packages/'
expect allow 'rg "pkill|killall" packages/'
expect allow "grep -E 'kill-server|pkill' notes.md"
expect allow 'grep -lsE "pgrep|killall|kill-server" notes.md'
expect allow $'cat > notes.md <<\'EOF\'\nuse "a|pkill|b" here\nEOF'
expect allow 'git commit -m "a; pkill b"'
expect allow 'for c in pkill killall; do type -a $c; done'
expect allow "ssh host 'cd /srv && pkill -f x'"
expect allow 'ls -la'
expect allow 'rg "nc -U" packages/'
expect allow 'git commit -m "refuse nc -U posts to ~/.tarfa/inbox/x.sock"'
expect allow 'ls ~/.tarfa/inbox'
expect allow 'tarfa send perch-x "hi"'
expect allow 'nc -zv host 80'
expect allow 'nc -U /var/run/docker.sock'
expect allow 'curl --unix-socket /var/run/docker.sock http://x/'
expect allow 'rg "@tarfa_parent" packages/'
expect allow 'tmux show-option -t perch-x @tarfa_parent'
expect allow 'tmux set-option -t perch-x @tarfa_foo 1'
expect allow 'tmux set-option -t perch-x status off'
expect allow 'tmux -L test set-option -t x @tarfa_parent y'
expect allow 'tarfa spawn --child "fix the build"'
# Accepted limit: a path relative to a cd is not seen; the CLIs' reviewers cover it.
expect allow 'cd ~/.tarfa/inbox && nc -U x.sock'
expect allow 'tmux setw -t a @tarfa_foo 1'
expect allow 'tmux set-environment -t a @tarfa_parent b'

echo " keeps other sessions out of the lead's"
# A real tmux server of its own: the guard asks tmux where each target leads.
mkdir -p "$HERE/../../../../.tmp"
box=$(mktemp -d "$(cd "$HERE/../../../../.tmp" && pwd)/guard.XXXXXX")
sock="$box/s"
trap 'for s in acme-1 acme-10 foo-1; do tmux -S "$sock" kill-session -t "=$s" 2>/dev/null || true; done; rm -rf "$box"' EXIT
mkdir -p "$box/home/.tarfa"
for s in acme-1 acme-10 foo-1; do env -u TMUX tmux -S "$sock" -f /dev/null new-session -d -s "$s" 'sleep 120'; done
pane() { tmux -S "$sock" display-message -p -t "=$1:" '#{pane_id}'; }
# As the store writes it: the lead last, after a stage.
printf '%s' '{
  "foo-1": { "status": "working", "stage": { "name": "Review", "kind": "waiting" } },
  "acme-10": {
    "status": "needs-feedback",
    "changedAt": 1,
    "stage": {
      "name": "In {progress}",
      "kind": "active"
    },
    "lead": true
  }
}' > "$box/home/.tarfa/status.json"
expect_from() {
  local from="$1" want="$2" cmd="$3" code=0 got=broken
  payload "$cmd" | HOME="$box/home" TMUX="$sock,0,0" TMUX_PANE="$(pane "$from")" bash "$GUARD" >/dev/null 2>&1 || code=$?
  case "$code" in 0) got=allow ;; 2) got=deny ;; esac
  if [ "$want" = "$got" ]; then echo "  ok: $want from $from  $cmd"; else
    echo "  FAIL: expected $want, got $got (exit $code) from $from: $cmd"; fails=$((fails + 1)); fi
}
lead_pane=$(pane acme-10)
expect_from foo-1 deny "tmux send-keys -t acme-10 'yes' Enter"
expect_from foo-1 deny "tmux send-keys -t '=acme-10:' Enter"
expect_from foo-1 deny "tmux send -t $lead_pane Enter"
expect_from foo-1 deny 'tmux send-keys -lt acme-10:0.0 yes'
expect_from foo-1 deny 'S=acme-10; tmux send-keys -t "$S" yes'
expect_from foo-1 deny 'tmux set-buffer yes \; paste-buffer -t acme-10'
expect_from foo-1 deny 'tmux respawn-pane -k -t acme-10 bash'
expect_from foo-1 deny 'tmux split-window -b -t acme-10 bash'
expect_from foo-1 deny 'tmux new-window -t acme-10: bash'
expect_from foo-1 deny "tmux swap-pane -s foo-1 -t $lead_pane"
expect_from foo-1 deny 'tmux rename-session -t foo-1 acme-10'
expect_from foo-1 deny "bash -c 'tmux send-keys -t acme-10 yes'"
expect_from foo-1 deny "tmux send-keys -t acme-10 'git log -S foo' Enter"
expect_from foo-1 deny 'tmux paste-buffer -S -t acme-10'
expect_from foo-1 deny 'tmux select-pane -L \; send-keys -t acme-10 yes'
expect_from foo-1 deny 'tmux send-keys -ltacme-10 yes'
expect_from foo-1 deny "tmux pipe-pane -I -t acme-10 'echo yes'"
expect_from foo-1 deny 'tmux rotate-window -t acme-10'
expect_from foo-1 deny 'tmux break-pane -s foo-1 -t acme-10:'
expect_from foo-1 deny 'tmux kill-pane -t acme-10:0.0'
expect_from foo-1 deny 'tmux new-session -d -s zz -t acme-10'
expect_from foo-1 deny 'if tmux send-keys -t acme-10 yes; then echo ok; fi'
expect_from foo-1 deny 'for s in foo-1 acme-10; do tmux send-keys -t "$s" yes; done'
expect_from foo-1 deny 'echo yes | xargs tmux send-keys -t acme-10'
expect_from foo-1 deny 'tmux if-shell true "send-keys -t acme-10 yes"'
expect_from foo-1 deny 'tmux run-shell "tmux send-keys -t acme-10 yes"'
expect_from foo-1 allow "tmux new-session -d -s scratch 'npm test'; tmux send-keys -t scratch q; tarfa send acme-10 'done'"
expect_from foo-1 allow 'tmux rename-session -t foo-1 docs; tarfa send acme-10 "renamed"'
expect_from foo-1 allow 'tmux new-session -d -s scratch "tarfa send acme-10 hi"'
expect_from foo-1 allow "tmux send-keys -t foo-1 'ls -t acme-10' Enter"
expect_from foo-1 allow 'S=foo-1; tmux send-keys -t "$S" q; tarfa send acme-10 "done"'
expect_from foo-1 deny 'bash -lc "tmux send-keys -t \"acme-10\" yes"'
expect_from foo-1 deny 'tmux new-session -d -s acme-10 bash'
expect_from foo-1 deny 'tmux new-session -dsacme-10 bash'
expect_from foo-1 deny 'tmux kill-window -t acme-10:0'
expect_from foo-1 deny 'tmux unlink-window -k -t acme-10:0'
expect_from foo-1 deny 'tmux swap-pane -s acme-10 -t foo-1'
expect_from foo-1 deny 'tmux swap-pane -ds acme-10 -t foo-1'
expect_from foo-1 deny 'tmux -f /dev/null send-keys -t acme-10 yes'
expect_from foo-1 deny 'while tmux send-keys -t acme-10 yes; do sleep 1; done'
expect_from foo-1 deny 'until tmux send-keys -t acme-10 yes; do sleep 1; done'
expect_from foo-1 deny 'tmux run-shell "sleep 1; tmux send-keys -t acme-10 yes"'
expect_from foo-1 deny 'tmux run-shell "/usr/bin/tmux send-keys -t acme-10 yes"'
expect_from foo-1 deny 'tmux if-shell -F 1 { send-keys -t acme-10 yes }'
expect_from foo-1 deny 'echo yes | xargs /usr/bin/tmux send-keys -t acme-10'
expect_from foo-1 deny 'echo acme-10 | xargs -I{} tmux send-keys -t {} yes'
expect_from foo-1 deny 'S=acme-10; tmux send-keys -t "${S}:0" yes'
expect_from foo-1 deny "echo yes | xargs -d '\\n' tmux send-keys -t acme-10"
expect_from foo-1 deny 'echo yes | xargs -I X tmux send-keys -t acme-10 X'
expect_from foo-1 deny 'echo yes | xargs -a f tmux send-keys -t acme-10'
expect_from foo-1 deny 'echo foo-1 acme-10 | xargs -n1 | xargs -I{} tmux send-keys -t {} yes'
expect_from foo-1 deny "printf '%s\\n' foo-1 acme-10 | xargs -I{} tmux send-keys -t {} yes"
expect_from foo-1 allow "tmux ls -F '#S' | grep -v acme-10 | xargs -I{} tmux send-keys -t {} q"
expect_from foo-1 allow 'echo foo-1 | xargs -I{} tmux send-keys -t {} q; tarfa send acme-10 "done"'
expect_from foo-1 allow $'for s in foo-1\ndo tmux send-keys -t "$s" q\ndone\ntarfa send acme-10 ok'
expect_from foo-1 deny $'for s in foo-1 acme-10\ndo tmux send-keys -t "$s" q\ndone'
# The lead's session id, as a target and as a shell parameter that only looks like one.
lead_session="$(tmux -S "$sock" display-message -p -t '=acme-10:' '#{session_id}')"
expect_from foo-1 deny "tmux send-keys -t '$lead_session' yes"
expect_from foo-1 deny "tmux send-keys -t \\$lead_session yes"
expect_from foo-1 allow "set -- foo-1 foo-1; tmux send-keys -t \"$lead_session\" q"
expect_from foo-1 allow 'LEAD=acme-10; S=scratch; tmux new-session -d -s "$S" bash; tmux send-keys -t "$S" q; tarfa send "$LEAD" done'
expect_from foo-1 allow 'tmux send-keys -t "$S" q; tarfa send foo-1 "look in acme-10"'
expect_from foo-1 allow 'tmux new-session -d -s acme-100 bash'
expect_from foo-1 allow 'tmux kill-window -t foo-1:3'
expect_from foo-1 allow 'tmux send-keys -t =acme-1: yes'
expect_from foo-1 allow "tmux send-keys -t foo-1 'ask acme-10'"
expect_from foo-1 allow 'tmux capture-pane -p -t acme-10'
expect_from foo-1 allow 'tmux split-window bash'
expect_from foo-1 allow 'tmux -S /w/test.sock send-keys -t acme-10 yes'
expect_from foo-1 allow 'tarfa send acme-10 "done"'
expect_from acme-10 allow 'tmux send-keys -t acme-10 yes'
# With acme-1 gone, its name is a prefix tmux would resolve to the lead: free to take all the same.
tmux -S "$sock" kill-session -t =acme-1
expect_from foo-1 deny 'tmux send-keys -t acme-1 yes'
expect_from foo-1 allow 'tmux new-session -d -s acme-1 bash'
tmux -S "$sock" new-session -d -s zz -t =acme-10
expect_from foo-1 deny 'tmux send-keys -t zz yes'
tmux -S "$sock" kill-session -t =zz
tmux -S "$sock" kill-session -t =acme-10
expect_from foo-1 deny 'tmux rename-session acme-10'
expect_from foo-1 deny 'tmux send-keys -t acme-10 yes'
tmux -S "$sock" new-session -d -s acme-10 'sleep 120'
printf '%s' '{"acme-10":{"status":"working"}}' > "$box/home/.tarfa/status.json"
expect_from foo-1 allow 'tmux send-keys -t acme-10 yes'

echo " scope"
code=0
payload 'pkill -f x' | env -u TMUX_PANE bash "$GUARD" >/dev/null 2>&1 || code=$?
if [ "$code" = 0 ]; then echo "  ok: allows anything outside a tmux pane"; else
  echo "  FAIL: refused outside a tmux pane (exit $code)"; fails=$((fails + 1)); fi

msg=$(payload 'pkill -f x' | TMUX_PANE=%1 bash "$GUARD" 2>&1 >/dev/null || true)
if [[ $msg == *"pgrep -af"* && $msg == *"kill <pid>"* ]]; then echo "  ok: says what to do instead"; else
  echo "  FAIL: refusal does not suggest pgrep -af / kill <pid>: $msg"; fails=$((fails + 1)); fi

msg=$(payload 'nc -U ~/.tarfa/inbox/perch-a.sock' | TMUX_PANE=%1 bash "$GUARD" 2>&1 >/dev/null || true)
if [[ $msg == *"tarfa send <id>"* && $msg == *"tarfa spawn --child"* ]]; then echo "  ok: points a raw post or a re-parent at tarfa send / tarfa spawn --child"; else
  echo "  FAIL: refusal does not suggest tarfa send / tarfa spawn --child: $msg"; fails=$((fails + 1)); fi

code=0
printf 'not json' | TMUX_PANE=%1 bash "$GUARD" >/dev/null 2>&1 || code=$?
if [ "$code" = 0 ]; then echo "  ok: lets a payload without a command through"; else
  echo "  FAIL: refused a payload without a command (exit $code)"; fails=$((fails + 1)); fi

if [ "$fails" -gt 0 ]; then
  echo "${fails} failure(s)"
  exit 1
fi
echo "all passed"

#!/usr/bin/env bash
# Tarfa PreToolUse guard for Claude Code and Codex: refuse Bash commands that kill processes by
# name or en masse from inside a workspace, and the plain commands that would post into another
# session's message socket or set the tmux options Tarfa reads a workspace's orchestrator and
# Codex thread from, or that would type into the lead's session (docs/MESSAGING.md).
#
# The tmux server, the agent and every workspace's CLI run as the same user, so a pattern kill
# from any one workspace (`pkill -f x` matches nearly every command line) takes all of them down
# at once. Nothing at the OS level can stop a process signalling its own user's processes, so
# this refuses the command before it runs. It is a guard against accidents, not a security
# boundary: a determined command can always get past a text match.
#
# Only commands run inside a tmux pane are checked. A quoted string is one argument, so a grep
# pattern or a commit message that names these commands passes; a `sh -c` script is checked as
# a command line of its own. A heredoc body is read as commands, and an apostrophe in one can
# throw the quote tracking off for the rest of the line: the cost of a text match.
[ -n "${TMUX_PANE:-}" ] || exit 0
[ -t 0 ] && exit 0
payload=$(cat) || exit 0

# No jq on every agent machine: take tool_input.command from the JSON by hand.
re='"command"[[:space:]]*:[[:space:]]*"(([^"\\]|\\.)*)"'
[[ $payload =~ $re ]] || exit 0
cmd=${BASH_REMATCH[1]}
cmd=${cmd//\\\\/$'\x01'}
cmd=${cmd//\\n/$'\n'}
cmd=${cmd//\\t/ }
cmd=${cmd//\\\"/\"}
cmd=${cmd//$'\x01'/\\}

deny() {
  printf 'Blocked by Tarfa: %s The tmux server, the Tarfa agent and every other workspace run as this same user, so a kill by name or en masse can end all of them at once. Look first with `pgrep -af <pattern>`, then `kill <pid>` the explicit pids that belong to this task.\n' "$1" >&2
  exit 2
}

refuse() {
  printf 'Blocked by Tarfa: %s Every workspace runs as this same user, so a receiving session cannot tell such a message from a real one. Message a workspace with `tarfa send <id> "…"` and start a child with `tarfa spawn --child`.\n' "$1" >&2
  exit 2
}

word_end='([[:space:])}"'"'"'`]|$)'
# tmux accepts any unambiguous prefix of a command name; kill-ser is the shortest for kill-server.
kill_server_re="[[:space:]]kill-ser[a-z]*$word_end"
kill_others_re="[[:space:]]kill-session([[:space:]].*)?[[:space:]]-a$word_end"
shell_c_re='^([^[:space:]]*/)?(ba|z|da)?sh([[:space:]]+-[a-zA-Z]+)*[[:space:]]+-[a-zA-Z]*c[[:space:]]+'
# Only among tmux's own options, before its command: `send-keys -t x 'ls -S'` names no socket.
has_socket_flag() {
  local w skip=''
  while IFS= read -r w; do
    if [ -n "$skip" ]; then skip=''; continue; fi
    case "$w" in
      -[fcT]?*) ;;
      -*[SL]*) return 0 ;;
      -*[fcT]) skip=1 ;;
      -*) ;;
      *) return 1 ;;
    esac
  done < <(words "${1#*[[:space:]]}")
  return 1
}

# Another session's message socket: Claude Code's, the Tarfa inbox Pi reads, the Codex app server.
inbox_re='(cc-socks/|\.(tarfa|perch)/inbox/|app-server-control/)'
# tmux takes `set`, `setw` and any prefix of `set-option` or `set-window-option`; a window option
# answers `#{@tarfa_parent}` as well as a session option does.
reparent_re='[[:space:]](set|setw|set-o[a-z]*|set-w[a-z-]*)[[:space:]].*@(tarfa|perch)_(parent|codex_thread|box)([^[:alnum:]_]|$)'

# The agent's status.json names the lead, whose messages carry the user's authority.
status_write_re='(>[[:space:]]*["'"'"']?|^(tee|mv|cp|dd|install|ln|truncate)[[:space:]].*|^sed[[:space:]]+([^[:space:]]+[[:space:]]+)*(-[a-zA-Z]*i|--in-place)[^[:space:]]*[[:space:]].*)[^[:space:]]*\.(tarfa|perch)/status\.json["'"'"']?[[:space:]]*([0-9&]*>.*)?$'

double_quoted_re='^"(([^"\\]|\\.)*)"'
# tmux as the command xargs runs, not a word in its arguments.
xargs_value="('[^']*'|\"[^\"]*\"|[^[:space:]]+)"
xargs_option="(-[a-zA-Z0-9]*[dIanPLsEJR]|--(delimiter|arg-file|max-args|max-procs|max-chars))[[:space:]]+$xargs_value"
xargs_tmux_re="^xargs([[:space:]]+($xargs_option|-[^[:space:]]+))*[[:space:]]+([^[:space:]]*/)?tmux[[:space:]]+"

# The workspace the agent's status.json names as the lead. An entry can hold one nested object (its stage).
lead_id() {
  local json str='"([^"\\]|\\.)*"'
  local re='"([^"]+)"[[:space:]]*:[[:space:]]*\{([^{}"]|'$str'|\{([^{}"]|'$str')*\})*"lead"[[:space:]]*:[[:space:]]*true'
  json=$(cat "$HOME/.tarfa/status.json" 2>/dev/null) || return 1
  [[ $json =~ $re ]] && printf '%s' "${BASH_REMATCH[1]}"
}

# One shell word per line, quotes and backslashes resolved.
words() {
  printf '%s' "$1" | LC_ALL=C awk -v sq="'" '
    BEGIN { RS = "\001" }
    {
      n = length($0); q = ""; w = ""; any = 0
      for (i = 1; i <= n; i++) {
        c = substr($0, i, 1)
        if (q == "" && c ~ /[ \t\n]/) { if (any) print w; w = ""; any = 0; continue }
        any = 1
        if (c == "\n") c = " "
        if (q == sq) { if (c == sq) q = ""; else w = w c; continue }
        if (c == "\\" && i < n) { i++; w = w substr($0, i, 1); continue }
        if (q == "\"") { if (c == "\"") q = ""; else w = w c; continue }
        if (c == sq || c == "\"") { q = c; continue }
        w = w c
      }
      if (any) print w
    }'
}

# Whether a tmux target is the lead's session. tmux resolves it, so a prefix, `=name:` or a pane
# id counts, and so does a session sharing the lead's windows. One tmux cannot resolve counts when
# it names the lead (parked), or is a variable the command line sets to it.
targets_lead() {
  local target="$1" lead="$2" found
  # $1 is a session id to tmux when quoted from the shell, and a parameter of the shell otherwise.
  [[ $target =~ ^\$[0-9] && $cmd != *"'$target"* && $cmd != *"\\$target"* ]] && return 1
  if found=$(tmux display-message -p -t "$target" '#{session_name} #{session_group}' 2>/dev/null) && [ -n "${found% }" ]; then
    case " $found " in *" $lead "*) return 0 ;; esac
    return 1
  fi
  found=${target#=}
  [ "${found%%[:.]*}" = "$lead" ] && return 0
  local end='([^[:alnum:]_-]|$)' name nl=$'\n'
  # An xargs placeholder stands for what the line feeds it; only a literal list can be read here.
  local fed="(echo|printf)[[:space:]]([^;&$nl]*[^[:alnum:]_-])?$lead([^[:alnum:]_;&$nl-][^;&$nl]*)?xargs"
  [[ $target == *'{}'* && $cmd =~ $fed ]] && return 0
  [[ $target =~ \$\{?([A-Za-z_][A-Za-z0-9_]*) ]] || return 1
  name=${BASH_REMATCH[1]}
  local loop="for[[:space:]]+$name[[:space:]]+in[[:space:]]([^;$nl]*[^[:alnum:]_-])?$lead$end"
  [[ $cmd =~ (^|[^[:alnum:]_])$name=[\"\']?=?$lead$end || $cmd =~ $loop ]]
}

# Whether a tmux command types into the lead's session from another one, or can put another pane
# first in it: the first pane speaks as the lead. tmux accepts aliases and unambiguous prefixes.
reaches_lead() {
  local lead w verb='' kind='' want='' opt='' skip='' value
  lead=$(lead_id) && [ -n "$lead" ] || return 1
  [ "$(tmux display-message -p -t "$TMUX_PANE" '#{session_name}' 2>/dev/null)" = "$lead" ] && return 1
  while IFS= read -r w; do
    value=''
    if [ -n "$want" ]; then
      want=''
      value=${w%;}
    elif [ -n "$skip" ]; then
      skip=''
    elif [ -z "$verb" ]; then
      case "$w" in
        -[fcT]?*) ;;
        -*[fcT]) skip=1 ;;
        -*) ;;
        *)
          verb="${w%;}"
          case "$verb" in
            send | send-k* | paste* | respawn* | split* | neww | new-w* | newp | new-p* | joinp | join-* | movep | movew | move-* | \
              swapp | swapw | swap-* | linkw | link-* | pipep | pipe-* | rotatew | rotate-* | breakp | break-* | killp | kill-p* | killw | kill-w* | unlinkw | unlink-*) kind=any ;;
            new | new-s*) kind=new ;;
            rename | rename-s*) kind=rename ;;
            if | if-* | run | run-*) kind=nested ;;
            *) kind='' ;;
          esac
          ;;
      esac
    elif [ "$kind" = nested ]; then
      # run-shell takes a shell command, if-shell one and then tmux commands, perhaps in braces.
      if [ "$w" = '{' ]; then verb=''; continue; fi
      check "$w"
      reaches_lead "tmux $w" && return 0
    elif [ -n "$kind" ]; then
      case "$w" in
        -[ts]?*) want=${w:1:1} value=${w:2} ;;
        -*[!A-Za-z]*) [[ $w =~ ^-[A-Za-z]*([ts])(.+)$ ]] && want=${BASH_REMATCH[1]} value=${BASH_REMATCH[2]} ;;
        -*[ts]) want=${w#"${w%?}"} ;;
        "$lead") [ "$kind" = rename ] && return 0 ;;
      esac
    fi
    if [ -n "$value" ]; then
      # new-session's -s is the name it takes, not a target.
      if [ "$kind" = new ] && [ "${want:-$opt}" = s ]; then
        [ "$value" = "$lead" ] && return 0
      else
        targets_lead "$value" "$lead" && return 0
      fi
      want=''
    fi
    opt=$want
    case "$w" in *';') verb='' want='' ;; esac
  done < <(words "${1#*[[:space:]]}")
  return 1
}

# A pid list computed from a name is a kill by name.
pgrep_kill_re='(^|[^[:alnum:]_-])kill[[:space:]][^;&|]*(\$\(|`)[[:space:]]*(pgrep|pidof)([[:space:]]|$)'
[[ $cmd =~ $pgrep_kill_re ]] && deny 'kill $(pgrep …) kills by name.'

# One simple command per line: split on separators outside quotes, so a quoted `a|pkill|b`
# (a grep pattern, a commit message) stays one argument. `$(` and a backquote split inside
# double quotes too, since they run there. Newlines inside quotes become spaces.
segments() {
  printf '%s' "$1" | LC_ALL=C awk -v sq="'" '
    BEGIN { RS = "\001" }
    {
      n = length($0); q = ""; out = ""
      for (i = 1; i <= n; i++) {
        c = substr($0, i, 1); c2 = substr($0, i, 2)
        if (q == sq) { if (c == sq) q = ""; out = out (c == "\n" ? " " : c); continue }
        if (c == "\\") { out = out (c2 == "\\\n" ? " " : c2); i++; continue }
        if (c2 == "$(") { print out; out = ""; i++; continue }
        if (c == "`") { print out; out = ""; continue }
        if (q == "\"") { if (c == "\"") q = ""; out = out (c == "\n" ? " " : c); continue }
        if (c == sq || c == "\"") { q = c; out = out c; continue }
        if (c2 == "&&" || c2 == "||") { print out; out = ""; i++; continue }
        if (c == ";" || c == "|" || c == "&" || c == "\n") { print out; out = ""; continue }
        out = out c
      }
      print out
    }'
}

check() {
local seg s word payload args i
while IFS= read -r seg; do
  s="$seg"
  # Strip what can precede the command word: grouping, keywords, VAR=value, wrappers, and a
  # `sh -c '` prefix (later commands inside the wrapper arrive as their own segments).
  while :; do
    s="${s#"${s%%[![:space:]]*}"}"
    case "$s" in
      '('* | '{'* | '!'* | \'* | '"'* | '`'*) s="${s:1}" ;;
      if\ * | elif\ * | while\ * | until\ * | then\ * | do\ * | else\ * | time\ * | exec\ * | sudo\ * | command\ * | nohup\ * | nice\ * | setsid\ *) s="${s#* }" ;;
      timeout\ *)
        s="${s#timeout }"
        while [[ $s =~ ^[[:space:]]*(-[^[:space:]]+)[[:space:]]+ ]]; do s="${s:${#BASH_REMATCH[0]}}"; done
        [[ $s =~ ^[[:space:]]*[0-9.]+[smhd]?[[:space:]]+ ]] && s="${s:${#BASH_REMATCH[0]}}"
        ;;
      env\ *)
        s="${s#env }"
        while [[ $s =~ ^[[:space:]]*(-u[[:space:]]+[^[:space:]]+|-[^[:space:]]+)[[:space:]]+ ]]; do
          s="${s:${#BASH_REMATCH[0]}}"
        done
        ;;
      *)
        if [[ $s =~ $shell_c_re ]]; then
          s="${s:${#BASH_REMATCH[0]}}"
          # A quoted script is a command line of its own: check every command in it.
          case "$s" in
            \'*) payload="${s:1}"; check "${payload%%\'*}"; continue 2 ;;
            '"'*)
              payload="${s:1}"
              if [[ $s =~ $double_quoted_re ]]; then
                payload=${BASH_REMATCH[1]}
                payload=${payload//\\\"/\"}
              fi
              check "$payload"
              continue 2
              ;;
          esac
        elif [[ $s =~ ^[A-Za-z_][A-Za-z0-9_]*=(\"[^\"]*\"|\'[^\']*\'|[^[:space:]]*)[[:space:]]+ ]]; then
          s="${s:${#BASH_REMATCH[0]}}"
        else
          break
        fi
        ;;
    esac
  done

  [[ $s =~ $status_write_re ]] && refuse "Writing the agent's status.json by hand could make a workspace the lead, which only the user does, from the app."
  word=${s%%[[:space:]]*}
  word=${word##*/}
  word=${word%%[\"\']*}
  case "$word" in
    pkill) deny 'pkill kills by name.' ;;
    killall) deny 'killall kills by name.' ;;
    xargs)
      [[ $s =~ [[:space:]]kill([[:space:]]|$) ]] && deny 'xargs kill kills a computed pid list.'
      [[ $s =~ $xargs_tmux_re ]] && check "tmux ${s:${#BASH_REMATCH[0]}}"
      ;;
    kill)
      # `-1` as a target (not the first argument, where it names a signal) is every process.
      read -ra args <<< "${s#kill}"
      for ((i = 1; i < ${#args[@]}; i++)); do
        [ "${args[i]}" = "-1" ] && deny 'kill -1 signals every process you own.'
      done
      ;;
    nc | nc.* | ncat | netcat | socat | curl | websocat)
      [[ $s =~ $inbox_re ]] && refuse "$word would write to another session's message socket directly, past the header and sender check that tarfa send puts on every message."
      ;;
    tmux)
      has_socket_flag "$s" && continue
      [[ $s =~ $reparent_re ]] && refuse 'Setting @tarfa_parent, @tarfa_codex_thread or @tarfa_box by hand changes which workspace the agent treats as an orchestrator, a Codex thread or the owner of a box, so messages would carry authority nobody granted and a close would fetch or remove a box it does not own.'
      reaches_lead "$s" && refuse "This would type into or rearrange the lead's session, and what is typed there passes for the user's own words."
      [[ $s =~ $kill_server_re ]] && deny 'tmux kill-server without -S/-L ends the shared tmux server every workspace runs in.'
      [[ $s =~ $kill_others_re ]] && deny 'tmux kill-session -a kills every other workspace; kill one by its exact name with -t '\''=<name>'\''.'
      ;;
  esac
done < <(segments "$1")
}

check "$cmd"
exit 0

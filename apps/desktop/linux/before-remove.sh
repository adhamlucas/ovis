#!/bin/bash

[ "$1" = remove ] || exit 0

# Run as the user. Stops the core of the hc session the app recorded as its own (<userData>/hc-session, written at
# each launch; packages/hc/app-session.ts), with the terminals in it, and nothing else (README.md "Removing the app").
# No record, an unusable one, or the shared `default` session: nothing. A socket named in hc's config: nothing, as the
# address then no longer tells the session. Otherwise hc is asked only while a process listens on exactly that
# session's socket and every process holding that listener serves the session by its own environment (HC_SESSION,
# and HC_SOCKET or the socket hc derives from it); a stale socket file, or anything unreadable, is nothing to stop.
# hc gets that socket as HC_SOCKET, so no inherited HC_SOCKET or config can point the stop elsewhere, and only a
# reply that says it stopped counts. The session's socket is worked out as core-socket.ts sessionSocket does
# (app-session.test.ts runs app_session and session_socket against the TypeScript).
HAND="To stop it yourself: check which core listens on that session's socket, then run hc server stop with HC_SOCKET set to it."

app_session() {
  local name
  [ -f "$1" ] || return 0
  # a NUL byte, which the shell would drop from the name, makes it no record at all
  [ "$(wc -c < "$1")" -eq "$(tr -d '\000' < "$1" | wc -c)" ] 2>/dev/null || return 0
  name="$(cat -- "$1" 2>/dev/null)" || return 0
  case "$name" in '' | . | .. | *[!A-Za-z0-9_.-]*) return 0 ;; esac
  [ "${#name}" -gt 64 ] || printf '%s\n' "$name"
}

# the folder's trailing slashes dropped, as path.join leaves them
session_socket() {
  local session="$1" run="${XDG_RUNTIME_DIR:-}" dir
  [ -n "$run" ] || [ ! -d "/run/user/$(id -u)" ] || run="/run/user/$(id -u)"
  dir="${run:-${XDG_STATE_HOME:-$HOME/.local/state}}"
  while [ "$dir" != "${dir%/}" ]; do dir="${dir%/}"; done
  if [ -n "$run" ]; then printf '%s\n' "$dir/herdr-core/$session.sock"; else printf '%s\n' "$dir/herdr-core/$session/$session.sock"; fi
}

# whether hc's config at $1 may name a socket. It names none for certain only when it is not there, or when it passes
# line by line until its first table: each line blank, a comment, or `<bare key other than socket> = <scalar>`, the
# scalar whole on that line (a basic string with no unescaped quote, a literal string, a number, true or false) and
# maybe a comment after it. Any other line (an array, an inline table, a multiline string, a quoted or dotted key, a
# value going on to the next line, anything else) counts as naming a socket, as does a file that cannot be read; a
# table counts only once every line before it passed. stop-ovis-core.ps1's $plain is the same pattern.
config_names_socket() {
  local plain='^[[:space:]]*([A-Za-z0-9_-]+)[[:space:]]*=[[:space:]]*("([^"\\]|\\.)*"|'"'"'[^'"'"']*'"'"'|[+-]?[0-9][0-9_]*(\.[0-9][0-9_]*)?([eE][+-]?[0-9][0-9_]*)?|true|false)[[:space:]]*(#.*)?$'
  [ -e "$1" ] || return 1
  [ -f "$1" ] && [ -r "$1" ] || return 0
  PLAIN="$plain" awk '
    /^[[:space:]]*(#.*)?$/ { next }
    /^[[:space:]]*\[/ { exit }
    $0 ~ ENVIRON["PLAIN"] {
      match($0, /^[[:space:]]*[A-Za-z0-9_-]+/); key = substr($0, RSTART, RLENGTH); gsub(/[[:space:]]/, "", key)
      if (key == "socket") { maybe = 1; exit }
      next
    }
    { maybe = 1; exit }
    END { exit maybe }
  ' "$1" 2>/dev/null
  [ $? != 0 ]
}

# the inodes of the listening sockets bound at exactly $1, from /proc/net/unix: Num: RefCount Protocol Flags Type St
# Inode Path, the path being the rest of the line, spaces and all; Flags 00010000 is a listening socket
listening_inodes() {
  awk -v path="$1" 'NR > 1 && match($0, /^ *[0-9A-Fa-f]+: [0-9A-Fa-f]+ [0-9A-Fa-f]+ [0-9A-Fa-f]+ [0-9A-Fa-f]+ [0-9A-Fa-f]+ +[0-9]+ /) {
    split(substr($0, 1, RLENGTH), field, " ")
    if (field[4] == "00010000" && substr($0, RLENGTH + 1) == path) print field[7]
  }' /proc/net/unix
}

# the processes holding socket inode $1 open
socket_holders() {
  find /proc/[0-9]*/fd -lname "socket:\[$1\]" 2>/dev/null | cut -d/ -f3 | sort -u
}

# whether process $1 serves session $2 at socket $3 by its own environment, as hc works it out: HC_SESSION names the
# session, and HC_SOCKET is $3, or, without one, its hc config names no socket and its session's own socket is $3
peer_serves() {
  local pid="$1" session="$2" socket="$3" line peer_session="" peer_socket="" run="" state="" config="" home=""
  [ -r "/proc/$pid/environ" ] || return 1
  # one NUL-ended entry at a time: a line break inside a value stays part of that value
  while IFS= read -r -d '' line; do
    case "${line%%=*}" in
      HC_SESSION) peer_session="$(printf '%s' "${line#*=}" | sed 's/^[[:space:]]*//; s/[[:space:]]*$//')" ;;
      HC_SOCKET) peer_socket="${line#*=}" ;;
      XDG_RUNTIME_DIR) run="${line#*=}" ;;
      XDG_STATE_HOME) state="${line#*=}" ;;
      XDG_CONFIG_HOME) config="${line#*=}" ;;
      HOME) home="${line#*=}" ;;
    esac
  done < "/proc/$pid/environ"
  [ "$peer_session" = "$session" ] || return 1
  if [ -n "$peer_socket" ]; then
    [ "$peer_socket" = "$socket" ]
    return
  fi
  [ -n "$home" ] || return 1
  ! config_names_socket "${config:-$home/.config}/herdr-core/config.toml" || return 1
  [ "$(XDG_RUNTIME_DIR="$run" XDG_STATE_HOME="$state" HOME="$home" session_socket "$session")" = "$socket" ]
}

stop_app_core() {
  local hc="$1" user="$2" data="$3" session socket inodes holders pid out code
  session="$(app_session "$data/hc-session")"
  if [ -z "$session" ]; then
    echo "Ovis: this install records no hc session of its own ($data/hc-session), so no herdr-core server is stopped for $user."
    return 0
  fi
  if [ "$session" = default ]; then
    echo "Ovis: this install runs on the shared default hc session, which is not the app's to stop, so no herdr-core server is stopped for $user."
    return 0
  fi
  if config_names_socket "$HOME/.config/herdr-core/config.toml"; then
    echo "Ovis: hc's config names a socket of its own, so the address no longer tells the session: the herdr-core server of session $session for $user is not stopped. $HAND"
    return 0
  fi
  socket="$(session_socket "$session")"
  if ! inodes="$(listening_inodes "$socket" 2>/dev/null)"; then
    echo "Ovis: could not read the list of listening sockets, so the herdr-core server of session $session for $user is not stopped. $HAND"
    return 0
  fi
  if [ -z "$inodes" ]; then
    echo "Ovis: no herdr-core server listens on session $session for $user, so none is stopped. Cores on other sessions keep running."
    return 0
  fi
  if [ "$(printf '%s\n' "$inodes" | grep -c .)" -gt 1 ]; then
    echo "Ovis: more than one listener is bound at $socket, so the herdr-core server of session $session for $user is not stopped. $HAND"
    return 0
  fi
  holders="$(socket_holders "$inodes")"
  if [ -z "$holders" ]; then
    echo "Ovis: could not tell which process listens on session $session for $user, so nothing is stopped. $HAND"
    return 0
  fi
  for pid in $holders; do
    if ! peer_serves "$pid" "$session" "$socket"; then
      echo "Ovis: the server listening at $socket does not serve session $session by its own settings, so nothing is stopped for $user."
      return 0
    fi
  done
  out="$(HC_SOCKET="$socket" HC_SESSION="$session" "$hc" server stop 2>/dev/null)"
  code=$?
  case "$code:$out" in
    0:*'"stopped":true'*) echo "Ovis: the herdr-core server of session $session for $user is stopped, with the terminals in it. Cores on other sessions keep running." ;;
    0:*'"stopped":false'*) echo "Ovis: the herdr-core server of session $session for $user had already ended; nothing was stopped." ;;
    *) echo "Ovis: could not stop the herdr-core server of session $session for $user (exit code $code); it may still run. $HAND" ;;
  esac
}

wanted="${PKEXEC_UID:-${SUDO_UID:-}}"
case "$wanted" in '' | *[!0-9]*) exit 0 ;; esac
entry="$(getent passwd "$wanted")" || exit 0
# the account's own numbers, not the variable's spelling (00 is root too): never root
user="$(printf '%s' "$entry" | cut -d: -f1)"
uid="$(printf '%s' "$entry" | cut -d: -f3)"
home="$(printf '%s' "$entry" | cut -d: -f6)"
[ "$uid" != 0 ] || exit 0
data="$home/.config/Ovis"
hc="$data/bin/herdr-core"
[ -n "$user" ] && [ -x "$hc" ] || exit 0

runtime="/run/user/$uid"
[ -d "$runtime" ] || runtime=""
command -v runuser >/dev/null 2>&1 || exit 0
timeout 20 runuser -u "$user" -- env -i HOME="$home" USER="$user" LOGNAME="$user" PATH=/usr/local/bin:/usr/bin:/bin \
  ${runtime:+XDG_RUNTIME_DIR="$runtime"} HAND="$HAND" /bin/bash -c "$(declare -f app_session session_socket config_names_socket listening_inodes socket_holders peer_serves stop_app_core); stop_app_core \"\$@\"" \
  stop_app_core "$hc" "$user" "$data" \
  || echo "Ovis: could not check the herdr-core server of this install for $user; it may still run. $HAND"
exit 0

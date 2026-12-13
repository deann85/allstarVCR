#!/usr/bin/env bash
# "Get remote help" (Settings -> Remote help): lets the allstarVCR developer log in to this node over
# SSH, only while its owner has it turned on, and for two hours at most.
#
#   start  (node-manage.sh, as root)  registers a one-off tunnel with the relay, makes the temporary
#                                     login and starts the allstarvcr-support service
#   run    (that service)             keeps the tunnel up until the time runs out or it is ended
#   stop   (node-manage.sh)           ends it now
#   sweep  (allstarvcr.service start) removes what a session left behind after a reboot or crash
#   shell  (the developer's key)      logs one-off commands, then runs them or a login shell
#
# How it works: the node opens an OUTGOING ssh connection to the relay (allstarvcr.com), which
# forwards one port there back to this node's own SSH server, so it works behind any router, CGNAT
# or 44Net without opening anything. At the other end only the developer's key (support-keys.pub,
# next to this script) can log in, as the user allstarvcr-support (sudo), and:
#   - only through the tunnel: the key is limited to from="127.0.0.1,::1";
#   - only until the session's end: expiry-time on the key, enforced by sshd itself, even if this
#     script never got to clean up (power cut);
#   - the user, its key and its sudo rule are deleted when the session ends; anything still running
#     as that user is stopped.
# The owner sees in the dashboard when the developer is logged in, and afterwards what was typed
# (DATA_DIR/support-sessions/).
#
# Output: progress lines, then "OK <message>" or "FAIL <message>" (for the dashboard).
# Testing: SUPPORT_API (relay API), SUPPORT_KEYS, SUPPORT_HOURS (ignored above 2).
set -uo pipefail

PREFIX=${PREFIX:-/opt/allstarvcr}
RUN_USER=${RUN_USER:-asterisk}
NODE_BIN=${NODE_BIN:-$PREFIX/node/bin/node}
API=${SUPPORT_API:-https://allstarvcr.com/support/api}
KEYS=${SUPPORT_KEYS:-$(cd "$(dirname "$0")" && pwd)/support-keys.pub}
SELF="$(cd "$(dirname "$0")" && pwd)/$(basename "$0")"
SUSER=allstarvcr-support
UNIT=allstarvcr-support
RUN=/run/allstarvcr-support # tunnel key, relay secret, known_hosts: root only, gone at reboot
STATE=$PREFIX/data/support.json
LOGDIR=$PREFIX/data/support-sessions
SUDOERS=/etc/sudoers.d/allstarvcr-support

say() { echo "[support] $*"; }
ok() { echo "OK $*"; exit 0; }
die() { echo "FAIL $*"; exit 1; }

# st key=value ... : merges into the dashboard's state file (values that parse as JSON are JSON).
st() {
  "$NODE_BIN" -e '
    const fs = require("fs");
    const [file, ...kv] = process.argv.slice(1);
    let s = {};
    try { s = JSON.parse(fs.readFileSync(file, "utf8")); } catch {}
    for (const p of kv) {
      const i = p.indexOf("=");
      let v = p.slice(i + 1);
      try { v = JSON.parse(v); } catch {}
      s[p.slice(0, i)] = v;
    }
    s.at = new Date().toISOString();
    fs.writeFileSync(file + ".tmp", JSON.stringify(s, null, 1));
    fs.renameSync(file + ".tmp", file);
  ' "$STATE" "$@"
  chown "$RUN_USER:$RUN_USER" "$STATE" 2>/dev/null || true
}

# The session (written by start, read by run/stop): KEY=value lines, every value checked first.
declare -A S=()
load_session() {
  S=()
  [[ -f "$RUN/session" ]] || return 1
  local k v
  while IFS='=' read -r k v; do
    [[ "$k" =~ ^[a-z]+$ ]] && S[$k]=$v
  done <"$RUN/session"
  [[ "${S[code]:-}" =~ ^[A-Z0-9]{3}-[A-Z0-9]{3}$ ]]
}

session_log() { # one line in this session's log (shown to the owner)
  [[ -n "${S[log]:-}" ]] || return 0
  echo "$(date '+%F %T')  $*" >>"${S[log]}"
  chown "$RUN_USER:$RUN_USER" "${S[log]}" 2>/dev/null || true
}

# Removes everything a session made. Safe to run more than once, and with nothing to remove.
cleanup() {
  local why=$1
  load_session || true
  if [[ -n "${S[secret]:-}" && -n "${S[code]:-}" ]]; then
    curl -sS -o /dev/null --max-time 10 -X DELETE -H "X-Session-Secret: ${S[secret]}" "$API/session/${S[code]}" 2>/dev/null || true
  fi
  session_log "Session ended: $why"
  if id "$SUSER" >/dev/null 2>&1; then
    pkill -KILL -u "$SUSER" 2>/dev/null || true
    sleep 1
    if [[ -n "${S[log]:-}" ]]; then
      local h
      h=$(getent passwd "$SUSER" | cut -d: -f6)/.bash_history
      {
        echo
        echo "Commands typed in the session:"
        if [[ -s "$h" ]]; then
          local line t=""
          while IFS= read -r line; do
            if [[ "$line" =~ ^#([0-9]{9,})$ ]]; then t=${BASH_REMATCH[1]}; continue; fi
            printf '  %s  %s\n' "$([[ -n "$t" ]] && date -d "@$t" '+%T')" "$line"
            t=""
          done <"$h"
        else
          echo "  (none)"
        fi
        if [[ "${S[started]:-}" =~ ^[0-9]+$ ]]; then
          echo
          echo "Logins (SSH):"
          journalctl -q -o short-iso -t sshd -t sshd-session --since "@${S[started]}" 2>/dev/null | grep -F "Accepted publickey for $SUSER " | sed -E 's/^[^ ]+T([0-9:]+)[^ ]* .*Accepted publickey for [^ ]+ .*/  \1  logged in/' | grep . || echo "  (none)"
          echo
          echo "Commands run as root (sudo):"
          journalctl -q -o short-iso -t sudo --since "@${S[started]}" 2>/dev/null | grep -F "$SUSER :" | sed -E 's/^[^ ]+T([0-9:]+)[^ ]* [^ ]+ sudo\[[0-9]+\]: +/  \1  /' | grep . || echo "  (none)"
        fi
      } >>"${S[log]}"
    fi
    userdel -r -f "$SUSER" >/dev/null 2>&1 || userdel -f "$SUSER" >/dev/null 2>&1 || true
  fi
  rm -f "$SUDOERS"
  if [[ "${S[sshstarted]:-}" == 1 ]]; then systemctl stop ssh 2>/dev/null || true; fi
  rm -rf "$RUN"
  if [[ -f "$STATE" ]]; then
    st active=false connected=false tunnel=off "ended=$(date -u +%FT%TZ)" "endReason=$why"
  fi
}

# ---------------------------------------------------------------- shell (the developer's login)
# Forced by the key (command=...): writes a one-off command (ssh node 'cmd', scp/sftp) to the history
# the owner is shown, like the commands typed in an interactive login, then runs it.
if [[ "${1:-}" == shell ]]; then
  if [[ -n "${SSH_ORIGINAL_COMMAND:-}" ]]; then
    printf '#%s\n%s\n' "$(date +%s)" "$SSH_ORIGINAL_COMMAND" >>"$HOME/.bash_history"
    exec /bin/bash -c "$SSH_ORIGINAL_COMMAND"
  fi
  exec /bin/bash -l
fi

# ---------------------------------------------------------------- sweep
if [[ "${1:-}" == sweep ]]; then
  [[ $EUID -eq 0 ]] || exit 0
  if ! systemctl is-active --quiet "$UNIT" 2>/dev/null; then
    if id "$SUSER" >/dev/null 2>&1 || [[ -f "$SUDOERS" || -d "$RUN" ]] || grep -q '"active": true' "$STATE" 2>/dev/null; then
      cleanup "the node restarted during the session"
      say "removed a remote help session left over from before a restart"
    fi
  fi
  exit 0
fi

[[ $EUID -eq 0 ]] || die "Run as root."

# ---------------------------------------------------------------- stop
if [[ "${1:-}" == stop ]]; then
  if systemctl is-active --quiet "$UNIT" 2>/dev/null; then
    mkdir -p "$RUN" && echo "ended by the node's owner" >"$RUN/why"
    systemctl stop "$UNIT" 2>/dev/null || true
  fi
  # Whatever the service didn't get to (or if it wasn't running).
  cleanup "ended by the node's owner"
  ok "Remote help is off. The developer can no longer log in to this node."
fi

# ---------------------------------------------------------------- run (the allstarvcr-support service)
if [[ "${1:-}" == run ]]; then
  load_session || { say "no session"; exit 1; }
  why="the time ran out"
  child=
  finish() {
    trap - TERM INT EXIT
    [[ -n "$child" ]] && kill "$child" 2>/dev/null
    [[ -f "$RUN/why" ]] && why=$(head -c 200 "$RUN/why")
    cleanup "$why"
    exit 0
  }
  trap finish TERM INT EXIT
  was_in=0
  tries=0
  while (($(date +%s) < ${S[expires]})); do
    if [[ -z "$child" ]] || ! kill -0 "$child" 2>/dev/null; then
      if [[ -n "$child" ]]; then
        st tunnel=down
        session_log "Tunnel to the relay dropped; reconnecting"
        ((tries++))
        sleep 10 &
        wait $! || true
      fi
      ssh -N -T -i "$RUN/tunnel" -p "${S[port]}" \
        -o BatchMode=yes -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile="$RUN/known_hosts" \
        -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -o ConnectTimeout=20 \
        -R "127.0.0.1:${S[listen]}:127.0.0.1:${S[sshport]}" "${S[user]}@${S[host]}" &
      child=$!
      up_at=$(($(date +%s) + 5))
    fi
    if [[ -n "${up_at:-}" ]] && (($(date +%s) >= up_at)) && kill -0 "$child" 2>/dev/null; then
      st tunnel=up
      ((tries == 0)) && session_log "Tunnel to the relay is up"
      up_at=
    fi
    # Logged in = an ssh session of the support user ("sshd: allstarvcr-support@..." or "sshd-session: ...").
    if pgrep -u "$SUSER" -f '^sshd' >/dev/null 2>&1; then in=1; else in=0; fi
    if ((in != was_in)); then
      if ((in)); then
        st connected=true
        session_log "The developer logged in"
      else
        st connected=false
        session_log "The developer logged out"
      fi
      was_in=$in
    fi
    sleep 5 &
    wait $! || true
  done
  finish
fi

[[ "${1:-}" == start ]] || die "usage: $0 start|stop|run|sweep"

# ---------------------------------------------------------------- start
if systemctl is-active --quiet "$UNIT" 2>/dev/null && load_session; then
  ok "Remote help is already on. Give the developer this code: ${S[code]}"
fi
systemctl stop "$UNIT" >/dev/null 2>&1 || true
cleanup "replaced by a new session" >/dev/null 2>&1
rm -f "$STATE.tmp"

[[ -x "$NODE_BIN" ]] || die "allstarVCR's Node.js isn't where expected ($NODE_BIN)."
for c in ssh ssh-keygen curl useradd userdel visudo; do
  command -v "$c" >/dev/null 2>&1 || die "This node is missing the \"$c\" command (sudo apt install openssh-client openssh-server curl sudo)."
done
mapfile -t devkeys < <(grep -E '^(ssh-ed25519|ecdsa-sha2-nistp256|ssh-rsa) [A-Za-z0-9+/=]+( .*)?$' "$KEYS" 2>/dev/null)
((${#devkeys[@]})) || die "The developer's key isn't installed ($KEYS). Update allstarVCR."

# The node's own SSH server: the developer arrives through it (from 127.0.0.1 only).
command -v sshd >/dev/null 2>&1 || [[ -x /usr/sbin/sshd ]] || die "This node has no SSH server. Install it first: sudo apt install openssh-server"
sshstarted=0
if ! systemctl is-active --quiet ssh 2>/dev/null && ! systemctl is-active --quiet sshd 2>/dev/null; then
  systemctl start ssh 2>/dev/null || die "The node's SSH server isn't running and could not be started (systemctl start ssh)."
  sshstarted=1
fi
sshport=$(/usr/sbin/sshd -T 2>/dev/null | awk '$1 == "port" { print $2; exit }')
[[ "$sshport" =~ ^[0-9]+$ ]] || sshport=22
if /usr/sbin/sshd -T 2>/dev/null | grep -qiE '^(allowusers|allowgroups) '; then
  say "note: sshd has AllowUsers/AllowGroups set; the developer's login may be refused"
fi

# What the relay is told (shown to the developer next to the code).
mapfile -t who < <("$NODE_BIN" -e '
  let v = {};
  try { v = require(process.argv[1]).parseEnv(require("fs").readFileSync(process.argv[2], "utf8")); } catch {}
  console.log(v.NODE_NUMBER || ""); console.log(v.CALLSIGN || "");
' "$PREFIX/app/src/settings.js" "$PREFIX/.env" 2>/dev/null)
version=$(cat "$PREFIX/app/VERSION" 2>/dev/null || dpkg-query -W -f='${Version}' allstarvcr 2>/dev/null || echo "")

install -d -m 700 "$RUN"
ssh-keygen -q -t ed25519 -N '' -C "allstarvcr-node-${who[0]:-unknown}" -f "$RUN/tunnel" || die "Could not make a tunnel key."
body=$("$NODE_BIN" -e 'console.log(JSON.stringify({ pubkey: process.argv[1], node: process.argv[2], call: process.argv[3], version: process.argv[4] }))' \
  "$(cat "$RUN/tunnel.pub")" "${who[0]:-}" "${who[1]:-}" "$version")
say "asking the relay for a session"
resp=$(curl -sS --max-time 20 -X POST -H 'Content-Type: application/json' --data-binary "$body" -w '\n%{http_code}' "$API/session" 2>&1) || {
  rm -rf "$RUN"
  die "Could not reach the remote help service ($API). Check the node's internet connection. (${resp:0:150})"
}
http=$(tail -n 1 <<<"$resp")
resp=$(sed '$d' <<<"$resp")
mapfile -t r < <("$NODE_BIN" -e '
  let j = {};
  try { j = JSON.parse(process.argv[1]); } catch {}
  for (const k of ["code", "secret", "host", "port", "user", "listen", "hostKey", "expires", "message"]) console.log(String(j[k] ?? "").replace(/[\r\n]/g, " "));
' "$resp")
if [[ "$http" != 200 ]]; then
  rm -rf "$RUN"
  die "The remote help service said no: ${r[8]:-HTTP $http}"
fi
code=${r[0]} secret=${r[1]} host=${r[2]} port=${r[3]} user=${r[4]} listen=${r[5]} hostkey=${r[6]} expires=${r[7]}
[[ "$code" =~ ^[A-Z0-9]{3}-[A-Z0-9]{3}$ && "$secret" =~ ^[A-Za-z0-9_-]{20,64}$ && "$host" =~ ^[A-Za-z0-9.:-]{1,253}$ &&
  "$port" =~ ^[0-9]{1,5}$ && "$user" =~ ^[a-z_][a-z0-9_-]{0,31}$ && "$listen" =~ ^[0-9]{4,5}$ &&
  "$hostkey" =~ ^ssh-ed25519\ [A-Za-z0-9+/=]+$ && "$expires" =~ ^[0-9]{10}$ ]] || {
  rm -rf "$RUN"
  die "The remote help service gave an answer this node doesn't understand."
}
# Never longer than 2 hours from now, whatever the relay says.
max=$(($(date +%s) + 2 * 3600))
((expires > max)) && expires=$max
printf '[%s]:%s %s\n' "$host" "$port" "$hostkey" >"$RUN/known_hosts"

mkdir -p "$LOGDIR"
chown "$RUN_USER:$RUN_USER" "$LOGDIR" 2>/dev/null || true
logf="$LOGDIR/$(date +%Y%m%d-%H%M)-$code.log"
umask 077
cat >"$RUN/session" <<EOF
code=$code
secret=$secret
host=$host
port=$port
user=$user
listen=$listen
expires=$expires
sshport=$sshport
sshstarted=$sshstarted
started=$(date +%s)
log=$logf
EOF
umask 022

# The temporary login: no password (key only), sudo, deleted again at the end.
expiry=$(date -u -d "@$expires" +%Y%m%d%H%M)
useradd -m -s /bin/bash -c "allstarVCR remote help (temporary)" "$SUSER" 2>/dev/null || { cleanup "could not be set up"; die "Could not create the temporary login."; }
usermod -p '*' "$SUSER" # no password at all, but not "locked" (sshd refuses locked accounts' keys)
home=$(getent passwd "$SUSER" | cut -d: -f6)
install -d -m 700 -o "$SUSER" -g "$SUSER" "$home/.ssh"
for k in "${devkeys[@]}"; do
  printf 'from="127.0.0.1,::1",expiry-time="%sZ",command="%s shell",no-agent-forwarding,no-X11-forwarding %s\n' "$expiry" "$SELF" "$k"
done >"$home/.ssh/authorized_keys"
chown "$SUSER:$SUSER" "$home/.ssh/authorized_keys"
chmod 600 "$home/.ssh/authorized_keys"
cat >>"$home/.bashrc" <<'EOF'

# allstarVCR remote help: every command is saved as it is typed; the node's owner sees them afterwards.
shopt -s histappend
HISTFILE=~/.bash_history
HISTSIZE=10000
HISTFILESIZE=10000
HISTTIMEFORMAT='%F %T  '
PROMPT_COMMAND='history -a'
echo "allstarVCR remote help on $(hostname). The owner can end this session at any time; commands are logged."
EOF
echo "$SUSER ALL=(ALL) NOPASSWD: ALL" >"$SUDOERS.tmp"
chmod 440 "$SUDOERS.tmp"
if visudo -cf "$SUDOERS.tmp" >/dev/null 2>&1; then mv "$SUDOERS.tmp" "$SUDOERS"; else rm -f "$SUDOERS.tmp"; say "note: sudo rule not accepted"; fi

load_session
{
  echo "allstarVCR remote help session $code"
  echo "Started $(date '+%F %T') on $(hostname) for node ${who[0]:-?} ${who[1]:-}; ends by $(date -d "@$expires" '+%F %T') at the latest."
  echo
} >"$logf"
chown "$RUN_USER:$RUN_USER" "$logf"
# Keep the last 20 session logs.
ls -1t "$LOGDIR"/*.log 2>/dev/null | tail -n +21 | xargs -r rm -f

st active=true "code=$code" "expires=$expires" "started=$(date -u +%FT%TZ)" connected=false tunnel=starting "log=$(basename "$logf")" endReason=""
systemctl reset-failed "$UNIT" >/dev/null 2>&1 || true
systemd-run --quiet --unit="$UNIT" --description="allstarVCR remote help ($code)" --collect \
  -p KillMode=mixed -p TimeoutStopSec=30 -p RuntimeMaxSec=$((expires - $(date +%s) + 120)) \
  --setenv=PREFIX="$PREFIX" --setenv=RUN_USER="$RUN_USER" --setenv=NODE_BIN="$NODE_BIN" --setenv=SUPPORT_API="$API" \
  /bin/bash "$SELF" run || { cleanup "could not be started"; die "The tunnel service could not be started."; }

# Wait for the tunnel (up to ~30 s): a node that can't reach the relay shouldn't show a useless code.
for _ in $(seq 1 30); do
  sleep 1
  grep -q '"tunnel": "up"' "$STATE" 2>/dev/null && ok "Remote help is on. Give the developer this code: $code (ends by itself at $(date -d "@$expires" '+%H:%M'))."
  systemctl is-active --quiet "$UNIT" || break
done
systemctl stop "$UNIT" 2>/dev/null || true
cleanup "the tunnel to the relay could not be opened"
die "The tunnel to the remote help service could not be opened (outgoing SSH to $host port $port may be blocked on this network)."

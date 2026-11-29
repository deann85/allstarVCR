#!/usr/bin/env bash
# How this station's nodes register with AllStarLink: HTTP (the ASL3 default) or IAX.
#
# IAX registration keeps a connection open through the internet provider's NAT, so other nodes can
# reach this one on T-Mobile Home Internet, other cellular / CGNAT connections, and sometimes over
# 44Net Connect, where HTTP registration doesn't get through.
#
# ASL3's node-setup (asl-menu) writes both lines for every node: an active
#   register => NODE:PASSWORD@register.allstarlink.org   in rpt_http_registrations.conf [registrations]
# and the same line commented out (;register => ...) in iax.conf [general]. Switching comments out one
# and turns on the other, for every node in rpt.conf, then reloads the two Asterisk modules (no restart).
#
#   asl-regmode.sh status        prints "http" or "iax"
#   asl-regmode.sh iax|http      switch (idempotent); the last line is "OK <message>" or "FAIL <message>"
#
# Run as root. Testing overrides: CONFIG_DIR (default /etc/asterisk), NO_RELOAD=1.
set -uo pipefail
CONFIG_DIR=${CONFIG_DIR:-/etc/asterisk}
HTTP="$CONFIG_DIR/rpt_http_registrations.conf"
IAX="$CONFIG_DIR/iax.conf"
RPT="$CONFIG_DIR/rpt.conf"
HOST=register.allstarlink.org

ok() { echo "OK $*"; exit 0; }
fail() { echo "FAIL $*"; exit 1; }

# Registration lines of one section of a file, as "node password active(1/0)", for our nodes only.
#   regs FILE SECTION
regs() {
  awk -v sect="[$2]" -v host="$HOST" -v nodes=" $NODES " '
    /^[ \t]*\[/ { s = $0; sub(/^[ \t]*/, "", s); sub(/[ \t;].*$/, "", s); in_s = (s == sect); next }
    in_s {
      l = $0; active = 1
      sub(/^[ \t]*/, "", l)
      if (substr(l, 1, 1) == ";") { active = 0; sub(/^;+[ \t]*/, "", l) }
      if (l !~ /^register[ \t]*=>/) next
      sub(/^register[ \t]*=>[ \t]*/, "", l); sub(/[ \t;].*$/, "", l)
      at = index(l, "@"); if (!at || substr(l, at + 1) != host) next
      cred = substr(l, 1, at - 1); c = index(cred, ":"); if (!c) next
      node = substr(cred, 1, c - 1); pw = substr(cred, c + 1)
      if (index(nodes, " " node " ")) print node, pw, active
    }' "$1"
}

# Rewrites FILE so that in SECTION each of our nodes has exactly one registration line, active (ON=1)
# or commented out (ON=0), with its password. Missing lines are added right after the section header.
#   setregs FILE SECTION ON "node=password ..."
setregs() {
  local tmp; tmp=$(mktemp)
  awk -v sect="[$2]" -v host="$HOST" -v on="$3" -v pws="$4" '
    BEGIN { n = split(pws, a, " "); for (i = 1; i <= n; i++) { e = index(a[i], "="); pw[substr(a[i], 1, e - 1)] = substr(a[i], e + 1) } }
    function line(node) { return (on ? "" : ";") "register => " node ":" pw[node] "@" host }
    function ours(raw,   l, at, c, node) {
      l = raw; sub(/^[ \t]*;*[ \t]*/, "", l)
      if (l !~ /^register[ \t]*=>/) return ""
      sub(/^register[ \t]*=>[ \t]*/, "", l); sub(/[ \t;].*$/, "", l)
      at = index(l, "@"); if (!at || substr(l, at + 1) != host) return ""
      c = index(l, ":"); if (!c) return ""
      node = substr(l, 1, c - 1)
      return (node in pw) ? node : ""
    }
    FNR == NR {  # first pass: which nodes already have a line in the section
      if ($0 ~ /^[ \t]*\[/) { s = $0; sub(/^[ \t]*/, "", s); sub(/[ \t;].*$/, "", s); in_s = (s == sect); next }
      if (in_s && (k = ours($0)) != "") seen[k] = 1
      next
    }
    /^[ \t]*\[/ {
      print
      s = $0; sub(/^[ \t]*/, "", s); sub(/[ \t;].*$/, "", s); in_s = (s == sect)
      if (in_s) for (k in pw) if (!(k in seen) && on) print line(k)
      next
    }
    in_s && (k = ours($0)) != "" { if (!(k in done)) { print line(k); done[k] = 1 }; next }
    { print }
  ' "$1" "$1" >"$tmp" || { rm -f "$tmp"; return 1; }
  # Keep owner and mode (Asterisk reads these as the asterisk user).
  cat "$tmp" >"$1" && rm -f "$tmp"
}

mode_now() { regs "$IAX" general | awk '$3 == 1 { found = 1 } END { print (found ? "iax" : "http") }'; }

reload() {
  [[ "${NO_RELOAD:-}" == 1 ]] && return 0
  asterisk -rx "module reload res_rpt_http_registrations.so" >/dev/null 2>&1
  asterisk -rx "iax2 reload" >/dev/null 2>&1
  return 0
}

[[ -f "$RPT" && -f "$HTTP" && -f "$IAX" ]] || fail "AllStarLink's configuration was not found in $CONFIG_DIR."
NODES=$(grep -E '^\[[0-9]+\]' "$RPT" | sed -E 's/^\[([0-9]+)\].*/\1/' | awk '$1 >= 2000' | tr '\n' ' ')

cmd=${1:-}
case "$cmd" in
  status) mode_now; exit 0 ;;
  iax | http) ;;
  *) sed -n '2,17p' "$0"; exit 1 ;;
esac
[[ $EUID -eq 0 || -n "${CONFIG_DIR_TEST:-}" ]] || fail "run as root"
[[ -n "${NODES// /}" ]] || ok "No registered nodes (private nodes 1000-1999 don't register)."

# Each node's password: from either file (the HTTP line first), whether active or not.
declare -A PW=()
while read -r node pw _; do [[ -n "$pw" && -z "${PW[$node]:-}" ]] && PW[$node]=$pw; done < <(regs "$HTTP" registrations; regs "$IAX" general)
pws=""; missing=""
for n in $NODES; do
  if [[ -n "${PW[$n]:-}" ]]; then pws+="$n=${PW[$n]} "; else missing+="$n "; fi
done
[[ -n "$pws" ]] || fail "No node password found to register with (set it with: sudo asl-menu)."

if [[ "$cmd" == iax ]]; then
  setregs "$IAX" general 1 "$pws" && setregs "$HTTP" registrations 0 "$pws" || fail "Could not change the registration settings."
else
  setregs "$HTTP" registrations 1 "$pws" && setregs "$IAX" general 0 "$pws" || fail "Could not change the registration settings."
fi
reload
[[ "$(mode_now)" == "$cmd" ]] || fail "The change did not take (check $IAX and $HTTP)."
note=""; [[ -n "$missing" ]] && note=" (no password known for node ${missing% }: it was left as it was)"
ok "Nodes now register with AllStarLink over ${cmd^^}$note."

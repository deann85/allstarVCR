#!/bin/sh
# allstarVCR interactive setup: asks for your station details and writes .env in this folder.
#
#   ./setup.sh                 run from the project folder (no sudo needed)
#   ENV_FILE=/path/.env ./setup.sh   write somewhere else
#
# It only writes the settings file. It never edits /etc/asterisk, systemd or the firewall, and it
# installs packages only if you answer "y" when asked. Safe to re-run: current values become the
# defaults and the previous file is backed up first.
set -eu

DIR=$(cd "$(dirname "$0")" && pwd)
ENV_FILE=${ENV_FILE:-$DIR/.env}
EXAMPLE=$DIR/.env.example

if [ -t 1 ]; then B=$(printf '\033[1m'); Y=$(printf '\033[1;33m'); G=$(printf '\033[32m'); R=$(printf '\033[31m'); N=$(printf '\033[0m'); else B= Y= G= R= N=; fi
say() { printf '\n%s==> %s%s\n' "$Y" "$*" "$N"; }
ok() { printf '  %s✓%s %s\n' "$G" "$N" "$*"; }
warn() { printf '  %s!%s %s\n' "$R" "$N" "$*"; }

# ---------------------------------------------------------------- read existing values
# getval KEY [ALIAS...]: value from the existing .env (handles "double" and 'single' quotes).
getval() {
  [ -f "$ENV_FILE" ] || return 0
  for k in "$@"; do
    v=$(awk -v k="$k" '
      { sub(/^[ \t]*export[ \t]+/, "") }
      index($0, k "=") == 1 {
        v = substr($0, length(k) + 2)
        if (substr(v, 1, 1) == "\"") {
          out = ""; i = 2
          while (i <= length(v)) {
            c = substr(v, i, 1)
            if (c == "\\") { i++; out = out substr(v, i, 1) }
            else if (c == "\"") break
            else out = out c
            i++
          }
          v = out
        } else if (substr(v, 1, 1) == "\047") {
          v = substr(v, 2); sub(/\047.*$/, "", v)
        } else {
          sub(/[ \t]+#.*$/, "", v); gsub(/^[ \t]+|[ \t]+$/, "", v)
        }
        val = v; found = 1
      }
      END { if (found) printf "%s", val }' "$ENV_FILE")
    if [ -n "$v" ]; then printf '%s' "$v"; return 0; fi
  done
}

host_tz() {
  tz=$(timedatectl show -p Timezone --value 2>/dev/null || true)
  [ -n "$tz" ] || tz=$(cat /etc/timezone 2>/dev/null || true)
  [ -n "$tz" ] || tz=$(readlink /etc/localtime 2>/dev/null | sed 's|.*/zoneinfo/||' || true)
  printf '%s' "${tz:-UTC}"
}

# ---------------------------------------------------------------- validators (match backend/src/settings.js)
v_callsign() {
  [ "$1" != "N0CALL" ] || { echo "Enter your own callsign, not N0CALL"; return 1; }
  printf '%s' "$1" | grep -Eq '^[A-Z0-9]{3,8}(/[A-Z0-9]{1,4})?$' && printf '%s' "$1" | grep -q '[0-9]' && printf '%s' "$1" | grep -q '[A-Z]' \
    || { echo "3-8 letters and digits (an optional /suffix is allowed)"; return 1; }
}
v_node() { printf '%s' "$1" | grep -Eq '^[0-9]{3,7}$' || { echo "3-7 digits"; return 1; }; }
v_text80() { [ ${#1} -le 80 ] || { echo "Up to 80 characters"; return 1; }; }
v_tz() {
  [ -n "$1" ] && [ -f "/usr/share/zoneinfo/$1" ] || { echo "Unknown timezone (see: timedatectl list-timezones)"; return 1; }
}
v_host() { printf '%s' "$1" | grep -Eq '^[A-Za-z0-9.:-]{1,253}$' || { echo "A hostname or IP address"; return 1; }; }
v_port() {
  printf '%s' "$1" | grep -Eq '^[0-9]{1,5}$' && [ "$1" -ge 1 ] && [ "$1" -le 65535 ] || { echo "1-65535"; return 1; }
}
v_amiuser() { printf '%s' "$1" | grep -Eq '^[A-Za-z0-9_.-]{1,32}$' || { echo "Letters, digits, _ . - only"; return 1; }; }
v_amipass() {
  case "$1" in "" | your-ami-secret | change-me | changeme) echo "Required"; return 1 ;; esac
  # ; starts a comment in manager.conf; quotes/brackets/spaces/backslashes break it.
  printf '%s' "$1" | grep -Eq '^[^][[:space:];"'"'"'\\]{1,64}$' || { echo "No spaces, quotes, backslashes, brackets or ;"; return 1; }
}
v_webuser() { printf '%s' "$1" | grep -Eq '^[^[:space:]:]{1,32}$' || { echo "1-32 characters, no spaces or :"; return 1; }; }
v_webpass() {
  case "$1" in "" | change-me | changeme) echo "Required"; return 1 ;; esac
  [ ${#1} -ge 8 ] && [ ${#1} -le 128 ] || { echo "At least 8 characters"; return 1; }
}

# ask VAR "Label" default validator [secret]
ask() {
  var=$1 label=$2 def=$3 check=$4 secret=${5:-}
  eof=
  while :; do
    if [ -n "$secret" ]; then
      if [ -n "$def" ]; then printf '%s%s%s [Enter keeps current]: ' "$B" "$label" "$N"; else printf '%s%s%s: ' "$B" "$label" "$N"; fi
      if [ -t 0 ]; then stty -echo; fi
      IFS= read -r ans || { ans= eof=1; }
      if [ -t 0 ]; then stty echo; printf '\n'; fi
    else
      printf '%s%s%s [%s]: ' "$B" "$label" "$N" "$def"
      IFS= read -r ans || { ans= eof=1; }
    fi
    [ -n "$ans" ] || ans=$def
    case "$var" in CALLSIGN) ans=$(printf '%s' "$ans" | tr '[:lower:]' '[:upper:]') ;; esac
    if [ -n "$secret" ] && [ -n "$ans" ] && [ "$ans" != "$def" ] && [ -t 0 ]; then
      printf '  Again to confirm: '
      stty -echo; IFS= read -r again || again=; stty echo; printf '\n'
      [ "$ans" = "$again" ] || { warn "They don't match, try again"; continue; }
    fi
    if msg=$($check "$ans"); then
      eval "$var=\$ans"
      return 0
    fi
    warn "$msg"
    [ -z "$eof" ] || { echo "No valid value for $label before end of input" >&2; exit 1; }
  done
}

confirm() { # confirm "question" -> 0 on y/yes
  printf '%s [y/N]: ' "$1"
  IFS= read -r a || a=
  case "$a" in y | Y | yes | YES | Yes) return 0 ;; *) return 1 ;; esac
}

# ---------------------------------------------------------------- system checks (read-only)
say "Checking this system"
arch=$(uname -m)
case "$arch" in
  x86_64 | amd64) ok "Architecture $arch (64-bit PC / VM)" ;;
  aarch64 | arm64) ok "Architecture $arch (64-bit ARM, e.g. Raspberry Pi 4/5)" ;;
  armv7l | armv6l) warn "Architecture $arch is 32-bit ARM. Use 64-bit Raspberry Pi OS / ASL3 for best results (Docker images are amd64/arm64 only)." ;;
  *) warn "Architecture $arch is untested (supported: x86_64, aarch64)" ;;
esac
if [ -r /etc/os-release ]; then
  os=$(. /etc/os-release && printf '%s' "${PRETTY_NAME:-$ID}")
  ok "OS: $os"
fi
if command -v asterisk >/dev/null 2>&1 || [ -x /usr/sbin/asterisk ]; then ok "Asterisk is installed"; else warn "Asterisk not found. Install AllStarLink 3 first (https://allstarlink.github.io)."; fi
nodever=
for n in node /opt/allstarvcr/node/bin/node; do
  if command -v "$n" >/dev/null 2>&1; then nodever=$("$n" -v 2>/dev/null || true); break; fi
done
case "$nodever" in
  v2[0-9]* | v[3-9][0-9]*) ok "Node.js $nodever" ;;
  "") printf '  - Node.js not found (fine: install.sh downloads its own copy, Docker brings its own)\n' ;;
  *) printf '  - Node.js %s is too old for a manual run (install.sh downloads Node 22 for the service)\n' "$nodever" ;;
esac
if command -v docker >/dev/null 2>&1; then ok "Docker is installed (option B in the README)"; fi
missing=
command -v curl >/dev/null 2>&1 || missing="$missing curl"
command -v lame >/dev/null 2>&1 || missing="$missing lame"
if [ -n "$missing" ]; then
  warn "Missing packages:$missing (curl: install.sh downloads Node.js; lame: MP3 encoding for the net recorder)"
  if command -v apt-get >/dev/null 2>&1 && [ -t 0 ] && confirm "  Install them now with sudo apt-get?"; then
    # shellcheck disable=SC2086
    sudo apt-get install -y $missing || warn "apt-get failed; install them later with: sudo apt-get install$missing"
  else
    printf '  Install later with: sudo apt-get install -y%s\n' "$missing"
  fi
fi

# ---------------------------------------------------------------- questions
say "Your station"
[ -f "$ENV_FILE" ] && printf '  Current values from %s are shown in [brackets]. Press Enter to keep them.\n' "$ENV_FILE"
d=$(getval CALLSIGN); [ "$d" = N0CALL ] && d=
ask CALLSIGN "Callsign" "$d" v_callsign
d=$(getval NODE_NUMBER LOCAL_NODE); [ "$d" = 12345 ] && d=
ask NODE_NUMBER "AllStar node number" "$d" v_node
if [ -r /etc/asterisk/rpt.conf ]; then
  if grep -Eq "^\[$NODE_NUMBER\]" /etc/asterisk/rpt.conf; then ok "Node $NODE_NUMBER found in /etc/asterisk/rpt.conf"; else warn "No [$NODE_NUMBER] stanza in /etc/asterisk/rpt.conf. Double-check the number."; fi
elif [ -e /etc/asterisk/rpt.conf ]; then
  printf '  (Check it with: sudo grep -E "^\\[%s\\]" /etc/asterisk/rpt.conf)\n' "$NODE_NUMBER"
fi
d=$(getval NODE_DESCRIPTION); [ "$d" = "2m Simplex Node - City, ST" ] && d=
ask NODE_DESCRIPTION "Node description (optional, e.g. 2m Simplex Node - City, ST)" "$d" v_text80
d=$(getval NODE_LOCATION); [ "$d" = "City, ST" ] && d=
ask NODE_LOCATION "Location (optional, city or grid square)" "$d" v_text80
d=$(getval TIMEZONE SCHEDULE_TZ); [ -n "$d" ] || d=$(host_tz)
ask TIMEZONE "Timezone" "$d" v_tz

say "Asterisk Manager Interface (AMI)"
printf '  The dashboard talks to Asterisk through AMI. Use a user from /etc/asterisk/manager.conf\n  (ASL3 has [admin]); the section to add is printed at the end if you need one.\n'
d=$(getval AMI_HOST); ask AMI_HOST "AMI host" "${d:-127.0.0.1}" v_host
d=$(getval AMI_PORT); ask AMI_PORT "AMI port" "${d:-5038}" v_port
d=$(getval AMI_USERNAME); ask AMI_USERNAME "AMI username" "${d:-admin}" v_amiuser
d=$(getval AMI_PASSWORD AMI_SECRET); case "$d" in your-ami-secret | change-me) d= ;; esac
ask AMI_PASSWORD "AMI password" "$d" v_amipass secret

say "Dashboard login (protects connect/disconnect and everything else)"
d=$(getval DASHBOARD_ADMIN_USER WEB_USER); ask DASHBOARD_ADMIN_USER "Login name" "${d:-admin}" v_webuser
d=$(getval DASHBOARD_ADMIN_PASSWORD WEB_PASSWORD); case "$d" in change-me) d= ;; esac
ask DASHBOARD_ADMIN_PASSWORD "Password (8+ characters)" "$d" v_webpass secret
d=$(getval APP_PORT PORT); ask APP_PORT "Web port" "${d:-8080}" v_port

# ---------------------------------------------------------------- write .env
say "Summary"
printf '  Callsign      %s\n  Node          %s\n  Description   %s\n  Location      %s\n  Timezone      %s\n  AMI           %s@%s:%s\n  Dashboard     http://<this node>:%s  (login: %s)\n' \
  "$CALLSIGN" "$NODE_NUMBER" "${NODE_DESCRIPTION:--}" "${NODE_LOCATION:--}" "$TIMEZONE" "$AMI_USERNAME" "$AMI_HOST" "$AMI_PORT" "$APP_PORT" "$DASHBOARD_ADMIN_USER"
if [ -t 0 ] && ! confirm "Write these settings to $ENV_FILE?"; then echo "Nothing written."; exit 1; fi

# KEY=value, double-quoted (with \ and " escaped) unless the value is plain.
fmt() {
  case "$2" in
    *[!A-Za-z0-9_.,:/@+*%=-]* | "#"*) printf '%s="%s"\n' "$1" "$(printf '%s' "$2" | sed 's/[\\"]/\\&/g')" ;;
    *) printf '%s=%s\n' "$1" "$2" ;;
  esac
}

tmp=$(mktemp)
trap 'rm -f "$tmp" "$tmp.new"' EXIT
for k in CALLSIGN NODE_NUMBER NODE_DESCRIPTION NODE_LOCATION TIMEZONE AMI_HOST AMI_PORT AMI_USERNAME AMI_PASSWORD DASHBOARD_ADMIN_USER DASHBOARD_ADMIN_PASSWORD APP_PORT; do
  eval "val=\$$k"
  fmt "$k" "$val" >>"$tmp"
done

base=
if [ -f "$ENV_FILE" ]; then
  base=$ENV_FILE
  bak="$ENV_FILE.bak-$(date +%Y%m%d-%H%M%S)"
  cp -p "$ENV_FILE" "$bak"
  ok "Backed up the previous settings to $bak"
elif [ -f "$EXAMPLE" ]; then
  base=$EXAMPLE
fi

# Replace each key in place (renaming old names such as LOCAL_NODE), keep everything else, append the rest.
awk -v base="${base:-/dev/null}" '
  BEGIN {
    alias["LOCAL_NODE"] = "NODE_NUMBER"; alias["SCHEDULE_TZ"] = "TIMEZONE"; alias["AMI_SECRET"] = "AMI_PASSWORD"
    alias["WEB_USER"] = "DASHBOARD_ADMIN_USER"; alias["WEB_PASSWORD"] = "DASHBOARD_ADMIN_PASSWORD"; alias["PORT"] = "APP_PORT"
  }
  NR == FNR { k = $0; sub(/=.*/, "", k); line[k] = $0; order[++n] = k; next }
  {
    k = $0; sub(/^[ \t]*(export[ \t]+)?/, "", k)
    if (k ~ /^[A-Za-z_][A-Za-z0-9_]*[ \t]*=/) { sub(/[ \t]*=.*/, "", k) } else { print; next }
    if (k in alias) k = alias[k]
    if (k in line) { if (!(k in done)) { print line[k]; done[k] = 1 } ; next }
    print
  }
  END {
    sep = 0
    for (i = 1; i <= n; i++) if (!(order[i] in done)) { if (!sep) { print ""; sep = 1 } print line[order[i]] }
  }' "$tmp" "${base:-/dev/null}" >"$tmp.new"

umask 077
cat "$tmp.new" >"$ENV_FILE"
chmod 600 "$ENV_FILE"
ok "Wrote $ENV_FILE (readable only by you)"

# ---------------------------------------------------------------- next steps (printed, never applied)
say "Next: give the dashboard AMI access (on the node, if not done already)"
cat <<EOF
  This script does NOT change Asterisk. If /etc/asterisk/manager.conf has no [$AMI_USERNAME] user
  with this password yet:

    sudo cp /etc/asterisk/manager.conf /etc/asterisk/manager.conf.bak
    sudo nano /etc/asterisk/manager.conf

  Make sure [general] has "enabled = yes" and "bindaddr = 127.0.0.1", then add (or edit) this section:

${B}[$AMI_USERNAME]
secret = $AMI_PASSWORD
deny = 0.0.0.0/0.0.0.0
permit = 127.0.0.1/255.255.255.255
read = all
write = all${N}

  Then load it without restarting Asterisk:
    sudo asterisk -rx "manager reload"
  (or, after backing up, sudo systemctl restart asterisk: this briefly drops your node off the air)
EOF

say "Then start the dashboard"
cat <<EOF
  Bare metal (systemd):  sudo ./install.sh
  Docker:                docker compose up -d --build

  Open http://$(hostname -I 2>/dev/null | awk '{print $1}' || echo '<node-ip>'):$APP_PORT and log in as $DASHBOARD_ADMIN_USER.
EOF

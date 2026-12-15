#!/bin/bash
# allstarVCR first-time setup for a PC installed from the allstarVCR USB drive.
#
# Runs once on the computer's own screen (tty1, allstarvcr-pc-setup.service) instead of the login
# prompt. It asks for what the Windows Node Builder asks for on a Pi card (login password, call sign,
# node number and password, node type, time zone, dashboard login), then hands over to the same
# first-boot script the Pi cards use (deploy/pi-firstboot.sh): it configures the AllStarLink node with
# ASL's own node-setup, and sets up allstarVCR. Nothing is sent anywhere except to AllStarLink's
# servers, by Asterisk itself, as on any node.
#
# Safe to stop (Esc / Cancel): it starts over at the next boot, or run: sudo allstarvcr-pc-setup
set -uo pipefail

SRC=/opt/allstarvcr-src
CONF=/etc/allstarvcr/firstboot.conf
DONE=/etc/allstarvcr/pc-setup.done
LOG=/var/log/allstarvcr-firstboot.log
USER_NAME=allstar
TITLE="allstarVCR node setup"
[[ $EUID -eq 0 ]] || { echo "Run as root: sudo $0"; exit 1; }
export NEWT_COLORS='root=white,blue window=black,lightgray title=blue,lightgray button=white,blue actbutton=white,red'

W() { whiptail --title "$TITLE" "$@" 3>&1 1>&2 2>&3; }
# Cancel / Esc on any question: confirm, then leave (setup runs again at the next boot).
quit_if() {
  [[ $1 -eq 0 ]] && return 0
  if whiptail --title "$TITLE" --yesno "Stop the setup for now?\n\nIt starts again the next time this computer starts, or run:\n  sudo allstarvcr-pc-setup" 12 64; then
    clear
    exit 1
  fi
  return 1
}
ask() { # ask VAR "prompt" default validate-regex "error text" [--password]
  local var=$1 prompt=$2 def=$3 re=$4 err=$5 kind=${6:---inputbox} v rc
  while :; do
    if [[ $kind == --passwordbox ]]; then v=$(W --passwordbox "$prompt" 12 70); else v=$(W --inputbox "$prompt" 12 70 "$def"); fi
    rc=$?
    quit_if $rc || continue
    if [[ "$v" =~ $re ]]; then
      printf -v "$var" '%s' "$v"
      return 0
    fi
    W --msgbox "$err" 10 64
  done
}
ask_password() { # ask_password VAR "what"
  local var=$1 what=$2 a b
  while :; do
    ask a "$what\n\n(8 or more characters. Nothing shows while you type.)" "" '^[^[:space:]:]{8,64}$' "Use 8 to 64 characters, without spaces or \":\"." --passwordbox
    ask b "Type the same password again." "" '.*' "" --passwordbox
    [[ "$a" == "$b" ]] && { printf -v "$var" '%s' "$a"; return 0; }
    W --msgbox "The two passwords didn't match. Try again." 8 50
  done
}
rand() { tr -dc 'A-Za-z0-9' </dev/urandom 2>/dev/null | head -c "$1"; }

# ---------------------------------------------------------------- welcome
W --msgbox "Welcome! AllStarLink and allstarVCR are installed on this computer.\n\nA few questions set up your node. You'll need:\n\n  - your call sign\n  - your AllStar node number and its password, from\n    https://www.allstarlink.org (Portal -> Node Settings)\n    (or use a private node number, 1000-1999, to try things out)\n\nThis computer must be connected to the internet (Ethernet cable, or set up Wi-Fi on the next screen)." 20 72 || true

# ---------------------------------------------------------------- network
online() { curl -fsS --max-time 8 -o /dev/null https://repo.allstarlink.org/ 2>/dev/null; }
# A computer whose clock is far off (flat clock battery, common on older PCs) fails every https check
# ("certificate not yet valid" / "expired") even when the network works. If plain http gets through,
# take the time from the server's Date header, then check again; network time keeps it right after.
fix_clock() {
  local d
  d=$(curl -sI --max-time 8 http://repo.allstarlink.org/ 2>/dev/null | sed -n 's/^[Dd]ate: *//p' | tr -d '\r')
  [[ -n "$d" ]] || return 1
  date -s "$d" >/dev/null 2>&1 || return 1
  hwclock --systohc 2>/dev/null || true
  timedatectl set-ntp true 2>/dev/null || true
  echo "clock set from repo.allstarlink.org: $(date)" >>"$LOG"
}
until online || { fix_clock && online; }; do
  # A node needs the internet (AllStarLink registration), and so does this setup.
  choice=$(W --menu "This computer isn't connected to the internet yet.\n\nPlug in an Ethernet cable and choose \"Check again\", or set up Wi-Fi." 15 72 2 \
    check "Check again" wifi "Set up Wi-Fi (or other network settings)")
  quit_if $? || continue
  case $choice in
    wifi) nmtui; clear ;;
    *) sleep 3 ;;
  esac
done

# ---------------------------------------------------------------- questions
ask_password LOGIN_PW "Choose a password for logging in to this computer (user \"$USER_NAME\": for this screen, SSH and Cockpit)"

ask CALLSIGN "Your call sign:" "" '^[A-Za-z0-9]{3,10}$' "A call sign is 3 to 10 letters and digits, like N0CALL."
CALLSIGN=${CALLSIGN^^}
while [[ $CALLSIGN == N0CALL || $CALLSIGN == NOCALL ]]; do
  ask CALLSIGN "N0CALL is only a placeholder. Your own call sign:" "" '^[A-Za-z0-9]{3,10}$' "A call sign is 3 to 10 letters and digits."
  CALLSIGN=${CALLSIGN^^}
done

while :; do
  ask NODE "Your AllStar node number:\n\n(1000-1999 = a private node, for trying things out without registering.)" "" '^[0-9]{4,6}$' "A node number is 4 to 6 digits."
  if (( NODE < 1000 )); then W --msgbox "Node numbers start at 1000." 8 40; continue; fi
  if (( NODE >= 2000 )) && [[ $NODE == 1* ]]; then W --msgbox "Registered node numbers can't start with 1 (1000-1999 are private)." 8 60; continue; fi
  break
done
NODE_PW=""
if (( NODE >= 2000 )); then
  ask NODE_PW "The password for node $NODE (from the AllStarLink portal, where the node was created):" "" '^[0-9A-Za-z_-]{6,}$' "The node password is letters, digits, _ or -, at least 6 characters." --passwordbox
fi

NODE_TYPE=$(W --default-item hotspot --menu "What kind of node is this?" 16 78 4 \
  hotspot "Hotspot: a radio, half duplex, with telemetry tones" \
  hotspot-quiet "Hotspot without telemetry tones" \
  repeater "Repeater (full duplex)" \
  hub "Hub: no radio, links other nodes together")
quit_if $? || NODE_TYPE=hotspot

TZ_PICK=$(W --default-item America/New_York --menu "Time zone (for schedules and recordings):" 20 60 10 \
  America/New_York "Eastern" America/Chicago "Central" America/Denver "Mountain" America/Phoenix "Arizona" \
  America/Los_Angeles "Pacific" America/Anchorage "Alaska" Pacific/Honolulu "Hawaii" America/Puerto_Rico "Atlantic" \
  UTC "UTC" other "Another time zone...")
quit_if $? || TZ_PICK=America/New_York
if [[ $TZ_PICK == other ]]; then
  while :; do
    ask TZ_PICK "Time zone name (like Europe/London or America/Toronto):" "" '^[A-Za-z_]+(/[A-Za-z0-9_+-]+){0,2}$' "Like Europe/London."
    [[ -f /usr/share/zoneinfo/$TZ_PICK ]] && break
    W --msgbox "\"$TZ_PICK\" isn't a known time zone." 8 50
  done
fi

ask DASH_USER "allstarVCR dashboard login name:" "admin" '^[^[:space:]:]{1,32}$' "1 to 32 characters, no spaces or \":\"."
if W --yesno "Use the same password for the dashboard as for logging in to this computer?" 9 60; then
  DASH_PW=$LOGIN_PW
else
  ask_password DASH_PW "Choose a password for the dashboard"
fi

ask HOST "Name for this computer on your network (the dashboard will be at http://NAME.local:8080):" "allstarvcr" '^[a-z0-9]([a-z0-9-]{0,30}[a-z0-9])?$' "Lowercase letters, digits and -, up to 32 characters."

REG_IAX=0
W --defaultno --yesno "Is this node on T-Mobile Home Internet, a cellular hotspot, or another connection where you can't forward ports (CGNAT)?\n\n(If you aren't sure, choose No. You can change it later in the dashboard.)" 12 70 && REG_IAX=1

while :; do
  ask IAX_PORT "AllStar port (UDP) that other nodes connect to:\n\nKeep 4569 unless another node on the same internet connection already uses it (then 4570, 4571, ...). Forward this UDP port on your router to this computer." "4569" '^[1-9][0-9]{3,4}$' "A port is a number from 1024 to 65535."
  (( IAX_PORT >= 1024 && IAX_PORT <= 65535 && IAX_PORT != 5038 && IAX_PORT != 9090 )) && break
  W --msgbox "Use a port from 1024 to 65535 (not 5038 or 9090, which the node already uses)." 8 64
done

W --yesno "Ready to set up:\n\n  Call sign:   $CALLSIGN\n  Node:        $NODE ($NODE_TYPE), AllStar port $IAX_PORT/udp\n  Time zone:   $TZ_PICK\n  Dashboard:   http://$HOST.local:8080  (login: $DASH_USER)\n  Computer:    $HOST, login \"$USER_NAME\"\n\nSet up the node now? It takes a few minutes." 18 70
quit_if $? || exec "$0"

# ---------------------------------------------------------------- apply
clear
echo "Setting up the node. This takes a few minutes; the details go to $LOG."
echo
printf '%s:%s\n' "$USER_NAME" "$LOGIN_PW" | chpasswd
hostnamectl set-hostname "$HOST" 2>/dev/null || echo "$HOST" >/etc/hostname
sed -i -E "s/^127\.0\.1\.1\s.*/127.0.1.1\t$HOST/" /etc/hosts
grep -q '^127\.0\.1\.1' /etc/hosts || echo -e "127.0.1.1\t$HOST" >>/etc/hosts
systemctl try-restart avahi-daemon >/dev/null 2>&1
timedatectl set-timezone "$TZ_PICK" 2>/dev/null || ln -sf "/usr/share/zoneinfo/$TZ_PICK" /etc/localtime

mkdir -p /etc/allstarvcr
umask 077
{
  echo "# Written by allstarvcr-pc-setup; deleted when the setup finishes."
  printf 'AV_CALLSIGN=%q\n' "$CALLSIGN"
  printf 'AV_NODE_NUMBER=%q\n' "$NODE"
  printf 'AV_NODE_PASSWORD=%q\n' "$NODE_PW"
  printf 'AV_NODE_TYPE=%q\n' "$NODE_TYPE"
  printf 'AV_AMI_SECRET=%q\n' "$(rand 24)"
  printf 'AV_NODE_DESCRIPTION=%q\n' ""
  printf 'AV_NODE_LOCATION=%q\n' ""
  printf 'AV_TIMEZONE=%q\n' "$TZ_PICK"
  printf 'AV_DASH_USER=%q\n' "$DASH_USER"
  printf 'AV_DASH_PASSWORD=%q\n' "$DASH_PW"
  printf 'AV_APP_PORT=%q\n' 8080
  printf 'AV_AUTO_UPDATES=%q\n' yes
  printf 'AV_REG_IAX=%q\n' "$REG_IAX"
  [[ $IAX_PORT != 4569 ]] && printf 'AV_IAX_PORT=%q\n' "$IAX_PORT"
  echo 'AV_ATTEMPT=0'
  echo 'AV_PC_SETUP=1'
} >"$CONF"
umask 022
unset LOGIN_PW DASH_PW NODE_PW

# The same first-boot steps as a Pi card: node configuration, allstarVCR settings, firewall.
bash "$SRC/deploy/pi-firstboot.sh" 2>&1 | grep --line-buffered -E '^\[' | sed -u 's/^\[[^]]*\] /  /'
ok=${PIPESTATUS[0]}

ip=$(hostname -I 2>/dev/null | awk '{print $1}')
if [[ $ok -eq 0 && -f /etc/allstarvcr/firstboot.done ]]; then
  touch "$DONE"
  systemctl disable allstarvcr-pc-setup.service >/dev/null 2>&1
  W --msgbox "Your node is ready!\n\nFrom another computer or phone on the same network, open:\n\n  allstarVCR dashboard:  http://$HOST.local:8080\n                         http://${ip:-ADDRESS}:8080\n  Cockpit (system):      https://$HOST.local:9090\n  Allmon3:               http://$HOST.local/allmon3/\n\nLog in to this computer as \"$USER_NAME\".\nNeed help? https://discord.gg/veeJfZuVRk" 20 74 || true
  clear
  exit 0
fi
W --msgbox "The setup didn't finish:\n\n$(grep -E 'FAILED|WARNING' "$LOG" | tail -n 3 | sed 's/^\[[^]]*\] //')\n\nFix the problem (usually the internet connection), then run:\n  sudo allstarvcr-pc-setup\n\nIt also starts again at the next boot. Details: $LOG" 20 74 || true
clear
exit 1

#!/usr/bin/env bash
# allstarVCR bare-metal install (no Docker) for AllStarLink 3 on Debian 12/13:
# x86_64 PCs/VMs and Raspberry Pi 4/5 (64-bit). Run ./setup.sh first (or let the web wizard ask later).
#
#   sudo ./install.sh             install or upgrade
#   sudo ./install.sh uninstall   remove the service and the install folder (Asterisk is never touched)
#
# Options (environment variables):
#   PREFIX=/opt/allstarvcr  SERVICE=allstarvcr  RUN_USER=asterisk
#   YES=1                   answer "yes" to every question (unattended install)
#   AUTO_UPDATES=yes|no     nightly OS security updates + allstarVCR updates (asked if unset)
#   PACKAGED=1              set by the allstarvcr .deb's postinst: the web interface and npm packages
#                           are prebuilt, and apt-get must not be called (apt is already running)
#
# What it does:
#   - Downloads the official Node.js 22 LTS build for this CPU (x64 or arm64, SHA-256 verified) into
#     $PREFIX/node. Nothing is added to apt and any system Node.js is left alone.
#   - Builds the web interface and copies the app to $PREFIX, keeping data/ and .env on upgrades.
#   - Installs a systemd service that runs as a non-root user, starts at boot and restarts on failure.
#   - Optional (asks first): lame for recordings, a ufw rule for the public widget port, nightly updates.
# It never edits /etc/asterisk. AMI setup is printed for you to do (see README, Step 1).
set -euo pipefail

# Enable a unit and start it now, or only enable it when systemd isn't running (a chroot, such as
# the allstarVCR USB installer setting up a new system): it starts at the next boot.
enable_now() {
  if [[ -d /run/systemd/system ]]; then systemctl enable --now "$@"; else systemctl enable "$@"; fi
}

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# Earlier versions installed as "asl-dashboard" in /opt/asl-dashboard. Upgrade that in place rather
# than starting a second copy next to it (two schedulers would both send link commands).
if [[ -z "${PREFIX:-}${SERVICE:-}" && -f /etc/systemd/system/asl-dashboard.service && ! -f /etc/systemd/system/allstarvcr.service ]]; then
  PREFIX=/opt/asl-dashboard
  SERVICE=asl-dashboard
  echo "Found an existing install in /opt/asl-dashboard (service asl-dashboard); upgrading it in place."
fi
PREFIX=${PREFIX:-/opt/allstarvcr}
SERVICE=${SERVICE:-allstarvcr}
RUN_USER=${RUN_USER:-asterisk}
UNIT_TEMPLATE="$SRC/deploy/allstarvcr.service.example"

[[ $EUID -eq 0 ]] || { echo "Run with sudo: sudo $0 $*"; exit 1; }
say() { printf '\n\033[1;33m==> %s\033[0m\n' "$*"; }
ask() { # ask "question" -> 0 for yes
  [[ "${YES:-}" == 1 ]] && return 0
  [[ -t 0 ]] || return 1
  local a
  read -r -p "$1 [y/N]: " a
  [[ "$a" =~ ^([yY]|[yY][eE][sS])$ ]]
}
envval() { # envval FILE KEY [ALIAS...] -> unquoted value
  local f=$1 k v
  shift
  for k in "$@"; do
    # `|| true`: a missing key makes grep fail, and under set -e + pipefail that would end install.sh.
    v=$(grep -E "^[[:space:]]*$k=" "$f" 2>/dev/null | tail -1 | cut -d= -f2- | sed -E 's/^"(.*)"$/\1/; s/^'"'"'(.*)'"'"'$/\1/; s/[[:space:]]+#.*$//') || true
    [[ -n "$v" ]] && { printf '%s' "$v"; return 0; }
  done
  return 0  # not found: print nothing, but don't fail the caller's $(...)
}

if [[ "${1:-}" == "uninstall" ]]; then
  say "Removing service $SERVICE and $PREFIX"
  # An open remote help session (and its temporary login) goes first.
  [[ -x "$PREFIX/bin/support-session.sh" ]] && PREFIX="$PREFIX" RUN_USER="$RUN_USER" "$PREFIX/bin/support-session.sh" stop >/dev/null 2>&1
  systemctl disable --now "$SERVICE" "$SERVICE-update.timer" "$SERVICE-update.path" "$SERVICE-node.path" "$SERVICE-term.socket" "$SERVICE-clock.timer" 2>/dev/null || true
  rm -f "/etc/systemd/system/$SERVICE.service" "/etc/systemd/system/$SERVICE-update.service" "/etc/systemd/system/$SERVICE-update.timer" \
    "/etc/systemd/system/$SERVICE-update.path" "/etc/systemd/system/$SERVICE-node.service" "/etc/systemd/system/$SERVICE-node.path" \
    "/etc/systemd/system/$SERVICE-term.socket" "/etc/systemd/system/$SERVICE-term@.service" \
    "/etc/systemd/system/$SERVICE-clock.service" "/etc/systemd/system/$SERVICE-clock.timer"
  # Our automatic OS security update settings (the unattended-upgrades package itself is left installed).
  rm -f "/etc/apt/apt.conf.d/52$SERVICE-security-updates" "/etc/systemd/system/apt-daily-upgrade.timer.d/$SERVICE.conf"
  rmdir /etc/systemd/system/apt-daily-upgrade.timer.d 2>/dev/null || true
  # Screen settings (back to Raspberry Pi OS defaults at the next boot).
  rm -f /etc/sysctl.d/99-allstarvcr-console.conf
  for cfg in /boot/firmware/config.txt /boot/config.txt; do
    [[ -f "$cfg" ]] && sed -i '/^# Added by allstarVCR: no under-voltage lightning bolt/,/^avoid_warnings=1$/d' "$cfg"
  done
  if command -v ufw >/dev/null; then
    ufw status numbered 2>/dev/null | grep "$SERVICE public widget" | grep -oE '^\[ *[0-9]+\]' | tr -d '[] ' | sort -rn | while read -r n; do yes | ufw delete "$n" >/dev/null; done
  fi
  systemctl daemon-reload
  if ask "Also delete $PREFIX (your settings, schedules and recordings)?"; then rm -rf "$PREFIX"; else echo "Kept $PREFIX."; fi
  echo "Done. Your Asterisk configuration was not touched."
  exit 0
fi

id "$RUN_USER" >/dev/null 2>&1 || { echo "User $RUN_USER not found. Is AllStarLink 3 installed? (or set RUN_USER=<user>)"; exit 1; }
[[ -f "$UNIT_TEMPLATE" ]] || { echo "Missing $UNIT_TEMPLATE"; exit 1; }
for cmd in curl tar xz; do command -v "$cmd" >/dev/null || { echo "Missing $cmd: sudo apt-get install -y curl tar xz-utils"; exit 1; }; done

# ---------------------------------------------------------------- Node.js
NODE_DIR="$PREFIX/node"
if ! { [[ -x "$NODE_DIR/bin/node" ]] && "$NODE_DIR/bin/node" -e 'process.exit(+process.versions.node.split(".")[0] >= 20 ? 0 : 1)'; }; then
  arch=$(dpkg --print-architecture 2>/dev/null || uname -m)
  case "$arch" in
    amd64 | x86_64) narch=x64 ;;
    arm64 | aarch64) narch=arm64 ;;
    armhf | armv7l) narch=armv7l; echo "Note: 32-bit ARM works but is untested; 64-bit Raspberry Pi OS / ASL3 is recommended." ;;
    *) echo "Unsupported architecture: $arch (supported: amd64/x86_64, arm64/aarch64)"; exit 1 ;;
  esac
  say "Downloading Node.js 22 LTS for linux-$narch"
  base=https://nodejs.org/dist/latest-v22.x
  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT
  curl -fsSL "$base/SHASUMS256.txt" -o "$tmp/SHASUMS256.txt"
  file=$(grep -oE "node-v[0-9.]+-linux-$narch\.tar\.xz" "$tmp/SHASUMS256.txt" | head -1)
  [[ -n "$file" ]] || { echo "Could not find a Node.js build for linux-$narch"; exit 1; }
  curl -fsSL "$base/$file" -o "$tmp/$file"
  (cd "$tmp" && grep " $file\$" SHASUMS256.txt | sha256sum -c -)
  mkdir -p "$NODE_DIR"
  rm -rf "${NODE_DIR:?}"/*
  tar -xJf "$tmp/$file" -C "$NODE_DIR" --strip-components=1
fi
NPM="$NODE_DIR/bin/npm"
export PATH="$NODE_DIR/bin:$PATH"
echo "Node $("$NODE_DIR/bin/node" -v) ($(uname -m))"

# ---------------------------------------------------------------- web interface
if [[ -d "$SRC/frontend" ]]; then
  say "Building the web interface"
  owner=$(stat -c %U "$SRC")
  sudo -u "$owner" env PATH="$PATH" bash -c "cd '$SRC/frontend' && '$NPM' install --no-audit --no-fund --loglevel=error && '$NPM' run build"
else
  [[ -f "$SRC/backend/public/index.html" ]] || { echo "No frontend/ to build and no prebuilt backend/public/"; exit 1; }
  echo "Using the prebuilt web interface"
fi

# ---------------------------------------------------------------- app files
say "Installing to $PREFIX"
# A new install (no dashboard data yet), as opposed to an upgrade: see "cron jobs" below.
NEW_INSTALL=0
[[ -f "$PREFIX/data/db.json" ]] || NEW_INSTALL=1
systemctl stop "$SERVICE" 2>/dev/null || true
mkdir -p "$PREFIX/app" "$PREFIX/data"
rm -rf "$PREFIX/app/src" "$PREFIX/app/public"
cp -a "$SRC/backend/server.js" "$SRC/backend/package.json" "$SRC/backend/src" "$SRC/backend/public" "$PREFIX/app/"
[[ -f "$SRC/backend/package-lock.json" ]] && cp -a "$SRC/backend/package-lock.json" "$PREFIX/app/"
if [[ -d "$SRC/backend/node_modules" ]]; then
  # Packaged install: npm packages come prebuilt with the release.
  rm -rf "$PREFIX/app/node_modules"
  cp -a "$SRC/backend/node_modules" "$PREFIX/app/"
else
  (cd "$PREFIX/app" && "$NPM" install --omit=dev --no-audit --no-fund --loglevel=error)
fi
[[ -f "$SRC/VERSION" ]] && cp "$SRC/VERSION" "$PREFIX/app/VERSION"
chown -R root:root "$PREFIX/app" "$NODE_DIR"
chown -R "$RUN_USER:$RUN_USER" "$PREFIX/data"

# Settings: keep the installed .env unless the project's one (from ./setup.sh) is newer.
if [[ -f "$SRC/.env" ]] && [[ ! -s "$PREFIX/.env" || "$SRC/.env" -nt "$PREFIX/.env" ]]; then
  cp "$SRC/.env" "$PREFIX/.env"
  echo "Settings copied from $SRC/.env"
elif [[ ! -f "$PREFIX/.env" ]]; then
  : >"$PREFIX/.env"
  echo "No .env yet: the dashboard will open its setup page in your browser."
fi
# Owned by the service user so the first-run web wizard can write it; nobody else can read it.
chown "$RUN_USER:$RUN_USER" "$PREFIX/.env"
chmod 600 "$PREFIX/.env"

# Recorder: Asterisk writes raw audio here; the dashboard converts it to MP3 with lame.
REC_SPOOL=$(envval "$PREFIX/.env" RECORD_SPOOL_DIR)
REC_SPOOL=${REC_SPOOL:-/var/spool/asterisk/monitor/asl-dashboard}
mkdir -p "$REC_SPOOL"
chown "$RUN_USER:$RUN_USER" "$REC_SPOOL"
if ! command -v lame >/dev/null && [[ "${PACKAGED:-}" != 1 ]]; then # the package Depends on lame
  if ask "Install lame (MP3 encoder, needed for the net recorder) with apt-get?"; then apt-get install -y lame; else echo "Skipped. Recording needs it later: sudo apt-get install -y lame"; fi
fi
if ! command -v sox >/dev/null && [[ "${PACKAGED:-}" != 1 ]]; then # the package Depends on sox
  if ask "Install sox (audio converter, needed for announcements) with apt-get?"; then apt-get install -y sox; else echo "Skipped. Announcements need it later: sudo apt-get install -y sox"; fi
fi
has_time_service() { dpkg-query -W -f='${Status}\n' systemd-timesyncd chrony ntp ntpsec openntpd 2>/dev/null | grep -q 'install ok installed'; }
if ! has_time_service && [[ "${PACKAGED:-}" != 1 ]]; then # the package Depends on a time service
  if ask "Install systemd-timesyncd (keeps the clock right, so schedules run on time) with apt-get?"; then apt-get install -y systemd-timesyncd; else echo "Skipped. Schedules need a correct clock: sudo apt-get install -y systemd-timesyncd"; fi
fi

# ---------------------------------------------------------------- cron jobs -> scheduler
# On a node that already links nets with cron jobs (asterisk -rx "rpt fun ... *3..."), a new install
# moves them into allstarVCR's scheduler, so cron and the scheduler never both drive the links (two
# nets at once, a cron disconnect-all cutting off a scheduled net). Only lines that fully became
# schedules are switched off (commented, crontab backed up); Undo is on the Scheduler page.
# Upgrades never touch the crontab (Scheduler -> "Import cron jobs" does it on request).
# CRON_IMPORT=no skips this.
if [[ "$NEW_INSTALL" == 1 && "${CRON_IMPORT:-yes}" != no ]] &&
   grep -qsE 'rpt[[:space:]]+(fun|cmd)' /var/spool/cron/crontabs/* /etc/crontab /etc/cron.d/* 2>/dev/null; then
  say "Cron jobs that link nets"
  PREFIX="$PREFIX" RUN_USER="$RUN_USER" NODE_BIN="$NODE_DIR/bin/node" bash "$SRC/bin/cron-import.sh" scan |
    "$NODE_DIR/bin/node" -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const p=JSON.parse(s);
      for (const x of p.schedules) console.log(`  ${x.connect}${x.disconnect ? "-" + x.disconnect : ""} ${x.mode === "monitor" ? "monitor" : "connect"} ${x.node} on ${x.days.map(d => "SuMoTuWeThFrSa".substr(d * 2, 2)).join(",")}`);
      for (const l of p.lines.filter(l => l.status === "kept")) console.log(`  left running: ${l.raw.slice(0, 70)}\n    (${l.reason})`);
    })' || true
  if ask "Move these into the allstarVCR scheduler and switch the cron lines off (backed up; Undo on the Scheduler page)?"; then
    PREFIX="$PREFIX" RUN_USER="$RUN_USER" NODE_BIN="$NODE_DIR/bin/node" bash "$SRC/bin/cron-import.sh" apply || echo "Could not import the cron jobs; they keep running as before."
  else
    echo "Left the cron jobs as they are. Later: Scheduler -> Import cron jobs."
  fi
fi

# ---------------------------------------------------------------- systemd
say "Installing systemd service $SERVICE"
sed -e "s|@PREFIX@|$PREFIX|g" -e "s|@RUN_USER@|$RUN_USER|g" -e "s|@REC_SPOOL@|$REC_SPOOL|g" -e "s|@SERVICE@|$SERVICE|g" "$UNIT_TEMPLATE" \
  | grep -v '^#' >"/etc/systemd/system/$SERVICE.service"
systemctl daemon-reload
enable_now "$SERVICE"
sleep 2
systemctl --no-pager --lines=8 status "$SERVICE" || true

# ---------------------------------------------------------------- Raspberry Pi screen
# Many nodes have a screen on the Pi. Keep it free of kernel warnings such as "Undervoltage
# detected!" and the lightning-bolt icon. They are still recorded: journalctl -k, vcgencmd get_throttled.
cat >/etc/sysctl.d/99-allstarvcr-console.conf <<'EOF'
# Installed by allstarVCR: only emergency/alert kernel messages on the screen (Raspberry Pi OS prints
# critical ones too, e.g. under-voltage). Everything is still logged: journalctl -k
kernel.printk = 2 4 1 3
EOF
sysctl -q -p /etc/sysctl.d/99-allstarvcr-console.conf 2>/dev/null || true
PI_CFG=/boot/firmware/config.txt
[[ -f "$PI_CFG" ]] || PI_CFG=/boot/config.txt
if [[ -f "$PI_CFG" ]] && tr -d '\0' </proc/device-tree/model 2>/dev/null | grep -q 'Raspberry Pi' && ! grep -qE '^[[:space:]]*avoid_warnings=' "$PI_CFG"; then
  # avoid_warnings=1 hides the icon only. (=2 would also allow turbo at low voltage: never use that.)
  printf '\n[all]\n# Added by allstarVCR: no under-voltage lightning bolt on the screen\navoid_warnings=1\n' >>"$PI_CFG"
  echo "Turned off the on-screen under-voltage icon (takes effect at the next reboot)"
fi

# ---------------------------------------------------------------- clock (network time)
# Schedules follow the system clock, and apt refuses repository files dated "in the future". A node
# without a time service drifts (one PC node was 6 hours slow), so make sure network time is on.
# The package depends on systemd-timesyncd or another time service; an existing one is left alone.
clock_daemon=""
for u in chrony chronyd ntp ntpsec openntpd systemd-timesyncd; do
  if systemctl is-active -q "$u" 2>/dev/null; then clock_daemon=$u; break; fi
done
if [[ -z "$clock_daemon" ]] && systemctl list-unit-files systemd-timesyncd.service 2>/dev/null | grep -q timesyncd; then
  timedatectl set-ntp true 2>/dev/null || systemctl enable --now systemd-timesyncd 2>/dev/null || true
  systemctl is-active -q systemd-timesyncd 2>/dev/null && { clock_daemon=systemd-timesyncd; echo "Turned on network time (systemd-timesyncd)"; }
fi
[[ -n "$clock_daemon" ]] || echo "WARNING: no time service is running; schedules may run at the wrong time. Install one: sudo apt-get install systemd-timesyncd"

# ---------------------------------------------------------------- public widget port (firewall)
PUB_PORT=$(envval "$PREFIX/.env" PUBLIC_WIDGET_PORT | tr -d ' ')
DASH_PORT=$(envval "$PREFIX/.env" APP_PORT PORT)
DASH_PORT=${DASH_PORT:-8080}
if [[ -n "$PUB_PORT" && "$PUB_PORT" != "$DASH_PORT" ]] && command -v ufw >/dev/null && ufw status | grep -q "Status: active"; then
  if ask "Allow the read-only public widget port $PUB_PORT/tcp through ufw?"; then
    ufw allow "$PUB_PORT/tcp" comment "$SERVICE public widget (read-only)" >/dev/null
    ufw status | grep -E "^$PUB_PORT/tcp" | sed 's/^/  /'
  fi
fi

# ---------------------------------------------------------------- dashboard port (firewalld)
# The AllStarLink 3 Pi image runs firewalld with only its own services open (zone "allstarlink"), so
# without this the dashboard, and the first-run setup page, can't be reached from the local network.
# (The dashboard itself still only answers clients on the local network: netguard.) Done once per
# port: /etc/allstarvcr/firewall-port remembers it, so a port someone closed on purpose stays closed.
FW_MARK=/etc/allstarvcr/firewall-port
if [[ "$(cat "$FW_MARK" 2>/dev/null)" != "$DASH_PORT" ]] && command -v firewall-cmd >/dev/null && firewall-cmd --state >/dev/null 2>&1; then
  # Active-zone lines look like "allstarlink (default)"; take only the name.
  for z in $({ firewall-cmd --get-active-zones | awk '!/^[[:space:]]/ { print $1 }'; firewall-cmd --get-default-zone; } | sort -u); do
    firewall-cmd --permanent --zone="$z" --add-port="$DASH_PORT/tcp" >/dev/null 2>&1 || true
  done
  if firewall-cmd --reload >/dev/null 2>&1; then
    mkdir -p /etc/allstarvcr && echo "$DASH_PORT" >"$FW_MARK"
    echo "Opened the dashboard port $DASH_PORT/tcp in firewalld"
  fi
fi

# ---------------------------------------------------------------- automatic updates (optional)
want_updates=${AUTO_UPDATES:-}
if [[ -z "$want_updates" ]]; then
  if ask "Set up nightly automatic updates (Debian security updates at 04:00, allstarVCR + Node.js updates at 04:30)?"; then want_updates=yes; else want_updates=no; fi
fi
# Remembered for package upgrades (the .deb's postinst reads it).
mkdir -p /etc/allstarvcr
# The dashboard ($RUN_USER) reads its https certificate from /etc/allstarvcr/tls. Cards and USB sticks made before
# this left the folder open to root only, so the dashboard silently stayed on plain http (no microphone, no
# PTT pairing). Every secret in here has its own tight permissions; the folder itself must be readable.
chmod 755 /etc/allstarvcr
[ -d /etc/allstarvcr/tls ] && chmod 755 /etc/allstarvcr/tls
echo "$want_updates" >/etc/allstarvcr/auto-updates

# The updater service is always installed: the dashboard's "Update now" button starts it through
# $SERVICE-update.path (the dashboard runs as $RUN_USER and can't run apt itself; it drops a request file).
install -d -m 755 "$PREFIX/bin"
install -m 755 "$SRC/bin/update-dashboard.sh" "$PREFIX/bin/update-dashboard.sh"
cat >"/etc/systemd/system/$SERVICE-update.service" <<EOF
[Unit]
Description=allstarVCR update (new allstarVCR release, Node.js patch/minor + npm fixes)
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
Environment=PREFIX=$PREFIX
Environment=SERVICE=$SERVICE
Environment=RUN_USER=$RUN_USER
ExecStart=$PREFIX/bin/update-dashboard.sh
EOF
sed -e "s|@PREFIX@|$PREFIX|g" -e "s|@SERVICE@|$SERVICE|g" "$SRC/deploy/allstarvcr-update.path.example" | grep -v '^#' \
  >"/etc/systemd/system/$SERVICE-update.path"

# The node helper: Settings -> Nodes adds/removes recording nodes and restarts Asterisk through
# $SERVICE-node.path (same request-file pattern as "Update now"). Only on ASL3 (needs node-setup).
install -m 755 "$SRC/bin/node-manage.sh" "$PREFIX/bin/node-manage.sh"
install -m 755 "$SRC/bin/wg44.sh" "$PREFIX/bin/wg44.sh"
install -m 755 "$SRC/bin/asl-regmode.sh" "$PREFIX/bin/asl-regmode.sh"
install -m 755 "$SRC/bin/allstarvcr-check.sh" "$PREFIX/bin/allstarvcr-check.sh"
install -m 755 "$SRC/bin/cron-import.sh" "$PREFIX/bin/cron-import.sh"
install -m 755 "$SRC/bin/support-session.sh" "$PREFIX/bin/support-session.sh"
install -m 755 "$SRC/bin/hamvcr-addon.sh" "$PREFIX/bin/hamvcr-addon.sh"
install -m 755 "$SRC/bin/term-pty.py" "$PREFIX/bin/term-pty.py" # Settings -> Terminal (root-owned: the dashboard user cannot change it)
install -m 644 "$SRC/bin/support-keys.pub" "$PREFIX/bin/support-keys.pub"
install -m 755 "$SRC/bin/clock-guard.sh" "$PREFIX/bin/clock-guard.sh"
# Clock guard: a node whose clock is far off (flat clock battery, network time blocked) can't use
# https at all, so updates and AllStarLink registration fail. Shortly after boot and then hourly,
# while network time isn't synced, bin/clock-guard.sh sets the clock from a web server's Date header.
cat >"/etc/systemd/system/$SERVICE-clock.service" <<EOF
[Unit]
Description=allstarVCR clock guard (sets a far-off clock from the web when network time is not working)
Wants=network-online.target
After=network-online.target

[Service]
Type=oneshot
ExecStart=$PREFIX/bin/clock-guard.sh
EOF
cat >"/etc/systemd/system/$SERVICE-clock.timer" <<EOF
[Unit]
Description=allstarVCR clock guard, after boot and hourly

[Timer]
OnBootSec=90s
OnUnitActiveSec=1h

[Install]
WantedBy=timers.target
EOF
if [[ -x /usr/bin/node-setup && -f "$SRC/deploy/allstarvcr-node.path.example" ]]; then
  cat >"/etc/systemd/system/$SERVICE-node.service" <<EOF
[Unit]
Description=allstarVCR node setup (add/remove a recording node, restart Asterisk, backup and restore)

[Service]
Type=oneshot
Environment=PREFIX=$PREFIX
Environment=RUN_USER=$RUN_USER
Environment=SERVICE=$SERVICE
ExecStart=$PREFIX/bin/node-manage.sh
EOF
  sed -e "s|@PREFIX@|$PREFIX|g" -e "s|@SERVICE@|$SERVICE|g" "$SRC/deploy/allstarvcr-node.path.example" | grep -v '^#' \
    >"/etc/systemd/system/$SERVICE-node.path"
fi
# Settings -> Terminal: systemd starts bin/term-pty.py as root for each connection, outside the
# dashboard's sandbox; only the dashboard's user may connect, and /bin/login asks for the password.
PY3=$(command -v python3 || true)
if [[ -n "$PY3" ]]; then
  cat >"/etc/systemd/system/$SERVICE-term.socket" <<EOF
[Unit]
Description=allstarVCR web terminal (Settings -> Terminal)

[Socket]
ListenStream=/run/$SERVICE-term.sock
Accept=yes
SocketUser=root
SocketGroup=$RUN_USER
SocketMode=0660
MaxConnections=3

[Install]
WantedBy=sockets.target
EOF
  cat >"/etc/systemd/system/$SERVICE-term@.service" <<EOF
[Unit]
Description=allstarVCR web terminal session

[Service]
ExecStart=$PY3 -I $PREFIX/bin/term-pty.py
StandardInput=socket
StandardOutput=socket
StandardError=journal
EOF
fi
systemctl daemon-reload
enable_now "$SERVICE-update.path" >/dev/null 2>&1
enable_now "$SERVICE-clock.timer" >/dev/null 2>&1
[[ -f "/etc/systemd/system/$SERVICE-term.socket" ]] && enable_now "$SERVICE-term.socket" >/dev/null 2>&1
[[ -f "/etc/systemd/system/$SERVICE-node.path" ]] && enable_now "$SERVICE-node.path" >/dev/null 2>&1

if [[ "$want_updates" != "yes" ]]; then
  systemctl disable --now "$SERVICE-update.timer" >/dev/null 2>&1 || true
else
  say "Setting up automatic updates"
  # 1) Operating system: Debian security updates only, nightly at 04:00, never reboots.
  if ! dpkg -s unattended-upgrades >/dev/null 2>&1; then
    if [[ "${PACKAGED:-}" == 1 ]]; then # apt is running us; it can't install more packages now
      echo "unattended-upgrades is not installed, so OS security updates are off."
      echo "To turn them on: sudo apt install unattended-upgrades && sudo dpkg-reconfigure allstarvcr"
    else
      apt-get install -y unattended-upgrades
    fi
  fi
  cat >"/etc/apt/apt.conf.d/52$SERVICE-security-updates" <<'EOF'
// Installed by allstarVCR (install.sh). Delete this file to turn automatic OS updates off.
//
// Debian SECURITY updates only:
//  - nothing from the AllStarLink or other third-party repos
//  - no Debian point releases
//  - never Asterisk / ASL / DAHDI packages (belt and braces)
//  - never an automatic reboot (the dashboard shows when one is needed)
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
APT::Periodic::AutocleanInterval "7";
#clear Unattended-Upgrade::Allowed-Origins;
#clear Unattended-Upgrade::Origins-Pattern;
Unattended-Upgrade::Origins-Pattern {
        "origin=Debian,codename=${distro_codename}-security,label=Debian-Security";
};
Unattended-Upgrade::Package-Blacklist {
        "asterisk";
        "asl3";
        "allstar";
        "dahdi";
};
Unattended-Upgrade::Automatic-Reboot "false";
Unattended-Upgrade::Remove-Unused-Dependencies "false";
Unattended-Upgrade::MinimalSteps "true";
Dpkg::Options { "--force-confdef"; "--force-confold"; };
EOF
  mkdir -p /etc/systemd/system/apt-daily-upgrade.timer.d
  cat >"/etc/systemd/system/apt-daily-upgrade.timer.d/$SERVICE.conf" <<'EOF'
# Installed by allstarVCR: install OS security updates at 04:00 local time (away from evening nets),
# and don't catch up right after a reboot.
[Timer]
OnCalendar=
OnCalendar=*-*-* 04:00
RandomizedDelaySec=10m
Persistent=false
EOF

  # 2) allstarVCR itself (new releases from the apt repository) + Node.js same-major updates, nightly
  #    at 04:30, by the $SERVICE-update.service installed above.
  cat >"/etc/systemd/system/$SERVICE-update.timer" <<'EOF'
[Unit]
Description=Nightly allstarVCR update

[Timer]
OnCalendar=*-*-* 04:30
RandomizedDelaySec=10m
Persistent=false

[Install]
WantedBy=timers.target
EOF
  systemctl daemon-reload
  enable_now apt-daily.timer apt-daily-upgrade.timer "$SERVICE-update.timer"
  if [[ "${PACKAGED:-}" == 1 ]]; then
    echo "OS updates: Debian security fixes only, 04:00. allstarVCR updates: 04:30."
  else # (the dry run can't run while apt is installing us)
    echo "OS updates will come from:"
    unattended-upgrade --dry-run --debug 2>&1 | grep -E "Allowed origins are|Initial blacklist" | sed 's/^/  /' || true
  fi
fi

ip=$(hostname -I | awk '{print $1}')
say "Done: http://$ip:$DASH_PORT"
if [[ ! -s "$PREFIX/.env" ]]; then
  echo "Open that address to finish setup in your browser."
else
  AMI_USER=$(envval "$PREFIX/.env" AMI_USERNAME); AMI_USER=${AMI_USER:-admin}
  echo "If the dashboard says 'AMI offline', give it AMI access (this script never edits Asterisk):"
  echo "  sudo cp /etc/asterisk/manager.conf /etc/asterisk/manager.conf.bak"
  echo "  sudo nano /etc/asterisk/manager.conf     # [$AMI_USER] section with your AMI password (see README, Step 1)"
  echo "  sudo asterisk -rx \"manager reload\""
fi
echo "Logs:     journalctl -u $SERVICE -f"
if [[ "${PACKAGED:-}" == 1 ]]; then
  echo "Settings: edit $PREFIX/.env, then: sudo systemctl restart $SERVICE"
  echo "Upgrade:  sudo apt update && sudo apt upgrade (or Update now in the dashboard)"
else
  echo "Settings: re-run ./setup.sh then sudo ./install.sh (or edit $PREFIX/.env and: sudo systemctl restart $SERVICE)"
  echo "Upgrade:  git pull && sudo ./install.sh"
fi

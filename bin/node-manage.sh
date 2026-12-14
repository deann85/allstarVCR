#!/usr/bin/env bash
# Adds or removes a spare AllStar node (for recording several nets at once), or restarts Asterisk,
# when the dashboard's Settings -> Nodes page asks for it. Run as root by <service>-node.path
# (installed by install.sh) whenever the dashboard writes $PREFIX/data/node-request.json.
#
# It uses AllStarLink's own /usr/bin/node-setup functions (the code behind "sudo asl-menu"), running
# the same steps as the menu's "Add node" / "Remove node" without its prompts. New nodes are always
# "HUB node w/no radio interface" (Pseudo channel, duplex 2): no radio, so they can never transmit.
#
# Request (JSON, written by the dashboard, deleted here before anything else):
#   { "id": "<12 hex>", "action": "add" | "remove" | "restart", "number": "<4-7 digits>", "password": "...",
#     "sameAs": "<node>", "config64": "<base64>" }
#   (wg-enable / wg-disable: the 44Net Connect tunnel, see bin/wg44.sh; config64 is the portal's
#    WireGuard config with the private key filled in. regmode: "mode": "http" | "iax", how the
#    nodes register with AllStarLink, see bin/asl-regmode.sh. beta-join: "code": a beta tester's
#    code (name-secret) for the beta builds on apt.allstarvcr.com; beta-leave: back to releases only.
#    install-ffmpeg: apt-get install ffmpeg, for video live streams.
#    install-scene-browser: apt-get install xvfb and chromium, for the weather + nets picture.
#    gpu-access: lets the dashboard's user encode video on the graphics chip (groups render + video,
#      and the VA-API drivers for Intel and AMD), then restarts the dashboard so the groups count.
#    time-sync: sets the clock from apt.allstarvcr.com's time if it is off, installs systemd-timesyncd
#    when no time service is installed, and turns network time on.
#    sa818: "radio": JSON {port, frequency, bw, squelch, ctcss | dcs, tail}: programs an SA818 radio
#    module (HotSpotRadio-USB, SHARI) with ASL3's own /usr/bin/sa818. install-tts: installs ASL3's
#    asl3-tts package (Piper text to speech, for announcements) and sox's MP3 support.
#    cron-import / cron-restore: moves the crontab's net links into the scheduler / puts them back,
#    see bin/cron-import.sh. usb-mount / usb-eject: "uuid": a USB drive's filesystem UUID; mounts
#    it at $USB_ROOT/<uuid> for recordings (and in /etc/fstab, so it's back after a reboot) / unmounts it)
#    support-start / support-stop: "Get remote help", see bin/support-session.sh.
#    hamvcr-install ("mode": full | m17) / hamvcr-remove: Settings -> Add-ons -> hamVCR, see bin/hamvcr-addon.sh.
#    dv-radio ("mode": on | off, "number": a private node 1000-1999): "Play on the radio" for hamVCR. on: a
#      private node whose channel is USRP/127.0.0.1:34001:32001 (AllStarLink's own USRP interface type,
#      which also loads chan_usrp); hamVCR sends what it hears there and the dashboard links it to the
#      main node in local monitor mode (heard on the radio only). off: removes that node again.   (add without a password: reuse that node's password; AllStarLink gives every
#                             node on one server the same one)
# Result: $PREFIX/data/node-result.json  { id, action, number, ok, message, at }
#
# Testing overrides: PREFIX, NODE_SETUP, CONFIG_DIR, NO_RESTART=1 (skip systemctl), SA818_BIN,
# SA818_TEST_PORT=1 (accept a serial port that isn't there), USB_TEST=1 (backups: a folder
# under USB_ROOT counts as a connected drive).
set -uo pipefail

PREFIX=${PREFIX:-/opt/allstarvcr}
RUN_USER=${RUN_USER:-asterisk}
NODE_BIN=${NODE_BIN:-$PREFIX/node/bin/node}
NODE_SETUP=${NODE_SETUP:-/usr/bin/node-setup}
REQUEST="$PREFIX/data/node-request.json"
RESULT="$PREFIX/data/node-result.json"
BACKUPS="$PREFIX/backups"

log() { echo "[node-manage] $*"; }

[[ -f "$REQUEST" ]] || exit 0
req=$(head -c 4096 "$REQUEST")
rm -f "$REQUEST"

# Fields, one per line (JSON parsed by Node.js; nothing from the request is ever evaluated by bash).
mapfile -t f < <("$NODE_BIN" -e '
  let r = {};
  try { r = JSON.parse(process.argv[1]); } catch {}
  for (const k of ["id", "action", "number", "password", "sameAs", "config64", "mode", "code"]) console.log(String(r[k] ?? "").replace(/[\r\n]/g, ""));
  console.log(JSON.stringify(r.radio ?? null));
  console.log(String(r.uuid ?? "").replace(/[\r\n]/g, ""));
  for (const k of ["dest", "file", "reason", "keep"]) console.log(String(r[k] ?? "").replace(/[\r\n]/g, ""));
' "$req")
id=${f[0]:-}
action=${f[1]:-}
number=${f[2]:-}
password=${f[3]:-}
sameAs=${f[4]:-}
config64=${f[5]:-}
mode=${f[6]:-}
code=${f[7]:-}
radio=${f[8]:-null}
uuid=${f[9]:-}
dest=${f[10]:-}
file=${f[11]:-}
reason=${f[12]:-}
keep=${f[13]:-}
unset req f

# result <ok:true|false> <message>
result() {
  "$NODE_BIN" -e '
    const [file, id, action, number, ok, message] = process.argv.slice(1);
    require("fs").writeFileSync(file, JSON.stringify({ id, action, number, ok: ok === "true", message, at: new Date().toISOString() }, null, 2));
  ' "$RESULT" "$id" "$action" "$number" "$1" "$2"
  chown "$RUN_USER:$RUN_USER" "$RESULT" 2>/dev/null || true
  log "$action ${number:-}: $1 $2"
}
fail() {
  result false "$1"
  exit 1
}

[[ "$id" =~ ^[0-9a-f]{12}$ ]] || { log "ignoring a request without a valid id"; exit 1; }
case "$action" in add | remove | restart | wg-enable | wg-disable | regmode | beta-join | beta-leave | install-ffmpeg | install-scene-browser | gpu-access | time-sync | sa818 | sa818-check | install-tts | cron-import | cron-restore | usb-mount | usb-eject | backup | restore | reboot | support-start | support-stop | hamvcr-install | hamvcr-remove | dv-radio) ;; *) fail "Unknown request \"$action\"" ;; esac

# ---------------------------------------------------------------- SA818 radio module
# HotSpotRadio-USB and SHARI-type boards carry an SA818 module, programmed over a serial port (the
# HotSpotRadio-USB shows it when its USB-C plug is turned to the "Program" side). ASL3's own sa818
# tool does the talking; this checks every value again first. Volume 8 and pre/de-emphasis on with
# the other filters off, as HotSpotRadios specifies (SimpleUSB's own emphasis stays off then).
SA818_BIN=${SA818_BIN:-/usr/bin/sa818}
# sa818-check: "radio": JSON {port}. Only asks the module to answer (ASL3's sa818 tool sends
# AT+DMOCONNECT and expects +DMOCONNECT:0, then reads the firmware version). Changes nothing.
if [[ "$action" == sa818-check ]]; then
  [[ -x "$SA818_BIN" ]] || fail "ASL3's sa818 tool isn't installed ($SA818_BIN)."
  port=$("$NODE_BIN" -e '
    const r = JSON.parse(process.argv[1] || "null") || {};
    const p = String(r.port || "");
    console.log(/^\/dev\/tty(USB|ACM)\d{1,2}$/.test(p) ? p : "");
  ' "$radio")
  [[ -n "$port" ]] || fail "Radio check: bad serial port"
  [[ -c "$port" || "${SA818_TEST_PORT:-}" == 1 ]] || fail "$port isn't there. Turn the HotSpotRadio-USB's USB-C plug to the \"Program\" side (only the blue light on) and check again."
  if out=$(timeout 15 "$SA818_BIN" --port "$port" version 2>&1); then
    fw=$(grep -o 'Firmware.*' <<<"$out" | tail -n 1 | cut -c1-80)
    result true "The radio module answered on $port${fw:+ ($fw)}. Turn the USB-C plug back to the normal side when you're done."
  else
    fail "The radio module did not answer on $port ($(tail -n 1 <<<"$out" | cut -c1-120)). Check that the plug is on the \"Program\" side, then try again; if it still doesn't answer, unplug the board for a few seconds."
  fi
  exit 0
fi
if [[ "$action" == sa818 ]]; then
  [[ -x "$SA818_BIN" ]] || fail "ASL3's sa818 tool isn't installed ($SA818_BIN)."
  mapfile -t a < <("$NODE_BIN" -e '
    const r = JSON.parse(process.argv[1] || "null") || {};
    const out = [];
    const port = String(r.port || "");
    if (!/^\/dev\/tty(USB|ACM)\d{1,2}$/.test(port)) { console.log("ERR bad serial port"); process.exit(0); }
    const f = Number(r.frequency);
    if (!((f > 144 && f < 148) || (f > 420 && f < 450))) { console.log("ERR frequency outside 144-148 / 420-450 MHz"); process.exit(0); }
    const sq = Number(r.squelch);
    if (!Number.isInteger(sq) || sq < 0 || sq > 8) { console.log("ERR squelch 0-8"); process.exit(0); }
    out.push(port, "radio", "--frequency", f.toFixed(4), "--bw", Number(r.bw) === 0 ? "0" : "1", "--squelch", String(sq));
    if (r.ctcss != null) { if (!/^\d{2,3}\.\d$/.test(String(r.ctcss))) { console.log("ERR ctcss"); process.exit(0); } out.push("--ctcss", String(r.ctcss)); if (r.tail) out.push("--tail", "open"); }
    else if (r.dcs != null) { if (!/^\d{3}[NI]$/.test(String(r.dcs))) { console.log("ERR dcs"); process.exit(0); } out.push("--dcs", String(r.dcs)); }
    console.log("OK"); for (const x of out) console.log(x);
  ' "$radio")
  [[ "${a[0]:-}" == OK ]] || fail "Radio settings not accepted: ${a[0]#ERR }"
  port=${a[1]}
  [[ -c "$port" || "${SA818_TEST_PORT:-}" == 1 ]] || fail "$port isn't there. Turn the HotSpotRadio-USB's USB-C plug to the \"Program\" side (only the blue light on) and try again."
  log "programming SA818 on $port: ${a[*]:3}"
  if ! out=$(timeout 30 "$SA818_BIN" --port "$port" "${a[@]:2}" 2>&1); then
    fail "The radio module didn't take the settings: $(tail -n 2 <<<"$out" | tr '\n' ' ' | cut -c1-200)"
  fi
  out2=$(timeout 20 "$SA818_BIN" --port "$port" volume --level 8 2>&1) || fail "Frequency and tone are set, but setting the volume failed: $(tail -n 1 <<<"$out2")"
  out3=$(timeout 20 "$SA818_BIN" --port "$port" filters --emphasis enable --highpass disable --lowpass disable 2>&1) || fail "Frequency and tone are set, but setting the filters failed: $(tail -n 1 <<<"$out3")"
  "$NODE_BIN" -e '
    const [file, json] = process.argv.slice(1);
    const r = JSON.parse(json); delete r.port;
    require("fs").writeFileSync(file, JSON.stringify({ ...r, volume: 8, emphasis: true, at: new Date().toISOString() }));
  ' "$PREFIX/data/radio-module.json" "$radio"
  chown "$RUN_USER:$RUN_USER" "$PREFIX/data/radio-module.json" 2>/dev/null || true
  result true "Radio module programmed: ${a[4]} MHz. Turn the USB-C plug back to the normal side (green light flashing)."
  exit 0
fi

# ---------------------------------------------------------------- beta testing (apt.allstarvcr.com)
# Beta builds live in the repository's "beta" suite, which the server only serves to testers (one
# code each, ./beta-tester.sh on the server). Joining adds that suite next to the normal one, so the
# node installs whichever is newer: betas, and the next real release once it's out. The code is kept
# only in a root-only apt login file; the dashboard never sees it again.
APT_HOST=apt.allstarvcr.com
STABLE_SOURCES=/etc/apt/sources.list.d/allstarvcr.sources
BETA_SOURCES=/etc/apt/sources.list.d/allstarvcr-beta.sources
BETA_AUTH=/etc/apt/auth.conf.d/allstarvcr-beta.conf
# Records the beta state for the dashboard (DATA_DIR/beta.json: no code in it).
save_beta() {
  printf '{"joined":%s,"login":"%s","at":"%s"}\n' "$1" "$2" "$(date -u +%FT%TZ)" >"$PREFIX/data/beta.json"
  chown "$RUN_USER:$RUN_USER" "$PREFIX/data/beta.json" 2>/dev/null || true
}
if [[ "$action" == beta-join ]]; then
  [[ "$code" =~ ^([a-z0-9]{1,20}(_[0-9]{1,2})?)-([a-z2-9]{16})$ ]] || fail "That doesn't look like a beta code. It looks like yourname-xxxxxxxxxxxxxxxx."
  login=${BASH_REMATCH[1]}
  secret=${BASH_REMATCH[3]}
  [[ -f "$STABLE_SOURCES" ]] || fail "Turn on allstarVCR updates first: on the node run  curl -fsSL https://$APT_HOST/setup.sh | sudo bash"
  # Check the code with the server. The login goes to curl in a root-only file, never on a command line.
  netrc=$(mktemp)
  chmod 600 "$netrc"
  printf 'machine %s login %s password %s\n' "$APT_HOST" "$login" "$secret" >"$netrc"
  http=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 20 --netrc-file "$netrc" "https://$APT_HOST/dists/beta/InRelease" 2>/dev/null || true)
  rm -f "$netrc"
  case "$http" in
    200 | 404) ;; # 404: the code is good, there's just no beta build published yet
    401 | 403) fail "That beta code wasn't accepted. Check it, or ask for a new one." ;;
    *) fail "Could not reach $APT_HOST to check the code (HTTP ${http:-none}). Try again in a few minutes." ;;
  esac
  install -d -m 755 /etc/apt/auth.conf.d
  (
    umask 077
    printf 'machine %s/dists/beta\nlogin %s\npassword %s\nmachine %s/pool/beta\nlogin %s\npassword %s\n' \
      "$APT_HOST" "$login" "$secret" "$APT_HOST" "$login" "$secret" >"$BETA_AUTH"
  )
  chmod 600 "$BETA_AUTH"
  printf 'Types: deb\nURIs: https://%s\nSuites: beta\nComponents: main\nSigned-By: /usr/share/keyrings/allstarvcr-archive-keyring.gpg\n' "$APT_HOST" >"$BETA_SOURCES"
  chmod 644 "$BETA_SOURCES"
  save_beta true "$login"
  unset secret code
  # The newest beta (if any) installs right away: the updater checks both suites and health-checks.
  touch "$PREFIX/data/update-request" && chown "$RUN_USER:$RUN_USER" "$PREFIX/data/update-request" 2>/dev/null || true
  result true "Beta testing is on for $login. The newest beta build installs in a minute or two if there is one (the dashboard restarts)."
  exit 0
fi
if [[ "$action" == beta-leave ]]; then
  rm -f "$BETA_SOURCES" "$BETA_AUTH"
  save_beta false ""
  inst=$(dpkg-query -W -f='${Version}' allstarvcr 2>/dev/null || true)
  if [[ "$inst" != *+beta* ]]; then
    result true "Left beta testing. You're on allstarVCR ${inst:-?}; updates are normal releases only from now on."
    exit 0
  fi
  # On a beta: back to the newest release now (apt doesn't go down a version by itself).
  apt-get -qq -o Dir::Etc::SourceList="$STABLE_SOURCES" -o Dir::Etc::SourceParts=- -o APT::Get::List-Cleanup=0 update 2>/dev/null || true
  rel=$(apt-cache madison allstarvcr 2>/dev/null | awk -F'|' -v h="$APT_HOST" '$3 ~ h { gsub(/ /, "", $2); if ($2 !~ /\+beta/) { print $2; exit } }')
  [[ -n "$rel" ]] || fail "Left beta testing, but the current release couldn't be found to go back to: it will come with the next update."
  if DEBIAN_FRONTEND=noninteractive apt-get install -y -q --allow-downgrades -o Dpkg::Options::=--force-confold "allstarvcr=$rel" >/dev/null 2>&1; then
    result true "Left beta testing: back on allstarVCR $rel."
    exit 0
  fi
  fail "Left beta testing, but going back to allstarVCR $rel failed (still on $inst). Run: sudo apt install --allow-downgrades allstarvcr=$rel"
fi

# ---------------------------------------------------------------- USB drive for recordings
# Only a partition of a USB-attached disk, never the disk the system runs from, and only these
# filesystems. Mounted at $USB_ROOT/<uuid>, owned (FAT/exFAT/NTFS) or writable (ext) by the dashboard's
# user, with nofail in /etc/fstab: a missing drive never holds up booting. Nothing is ever formatted.
USB_ROOT=${USB_ROOT:-/media/allstarvcr}
FSTAB=${FSTAB:-/etc/fstab}
FSTAB_TAG="# allstarVCR USB storage"
if [[ "$action" == usb-mount || "$action" == usb-eject ]]; then
  [[ "$uuid" =~ ^[A-Za-z0-9-]{4,40}$ ]] || fail "That isn't a drive ID."
  mp="$USB_ROOT/$uuid"
  if [[ "$action" == usb-eject ]]; then
    sync
    if mountpoint -q "$mp"; then
      umount "$mp" 2>/dev/null || { sleep 2; umount "$mp" 2>/dev/null; } || fail "The drive is busy (a file on it is open). Wait a moment and try again."
    fi
    if grep -q "^UUID=$uuid " "$FSTAB" 2>/dev/null; then
      tmp=$(mktemp)
      grep -v -e "^UUID=$uuid " -e "^$FSTAB_TAG $uuid\$" "$FSTAB" >"$tmp" && cat "$tmp" >"$FSTAB" # same file: keeps its owner and mode
      rm -f "$tmp"
      systemctl daemon-reload 2>/dev/null || true
    fi
    rmdir "$mp" 2>/dev/null || true
    result true "The drive can be unplugged now."
    exit 0
  fi
  dev=$(blkid -U "$uuid" 2>/dev/null) || fail "That drive isn't plugged in."
  disk=$(lsblk -no PKNAME "$dev" 2>/dev/null | head -n1)
  [[ -n "$disk" ]] || disk=$(basename "$dev")
  [[ "$(lsblk -dno TRAN "/dev/$disk" 2>/dev/null)" == usb ]] || fail "That isn't a USB drive."
  if lsblk -no MOUNTPOINT "/dev/$disk" 2>/dev/null | grep -qxE '/|/boot|/boot/firmware'; then fail "That's the drive the system runs from."; fi
  fstype=$(blkid -s TYPE -o value "$dev" 2>/dev/null)
  run_uid=$(id -u "$RUN_USER") && run_gid=$(id -g "$RUN_USER") || fail "No user $RUN_USER."
  case "$fstype" in
    vfat) opts="uid=$run_uid,gid=$run_gid,umask=0022,flush,noatime" ;;
    exfat) opts="uid=$run_uid,gid=$run_gid,umask=0022,noatime" ;;
    ntfs | ntfs3) fstype=ntfs3; opts="uid=$run_uid,gid=$run_gid,umask=0022,noatime" ;;
    ext2 | ext3 | ext4) opts="noatime" ;;
    *) fail "The drive's format (${fstype:-unknown}) can't be used. FAT32, exFAT, NTFS and ext4 work." ;;
  esac
  cur=$(findmnt -nro TARGET --source "$dev" 2>/dev/null | head -n1)
  if [[ -n "$cur" && "$cur" != "$mp" ]]; then
    umount "$dev" 2>/dev/null || fail "The drive is in use at $cur. Unmount it there first."
  fi
  install -d -m 755 "$mp"
  if ! mountpoint -q "$mp"; then
    out=$(mount -t "$fstype" -o "$opts" "$dev" "$mp" 2>&1) || {
      [[ "$fstype" == ntfs3 ]] && out=$(mount -t ntfs-3g -o "$opts" "$dev" "$mp" 2>&1)
    } || { rmdir "$mp" 2>/dev/null; fail "The drive couldn't be mounted: $(tail -n1 <<<"$out" | cut -c1-200)"; }
  fi
  install -d "$mp/allstarVCR" 2>/dev/null || mkdir -p "$mp/allstarVCR"
  [[ "$fstype" == ext* ]] && chown "$RUN_USER:$RUN_USER" "$mp/allstarVCR"
  touch "$mp/allstarVCR/.write-test" 2>/dev/null && rm -f "$mp/allstarVCR/.write-test" || fail "The drive is mounted but can't be written to (is it write-protected?)."
  # Back after a reboot; nofail and a short timeout so a missing drive never holds up booting.
  if ! grep -q "^UUID=$uuid " "$FSTAB" 2>/dev/null; then
    printf '%s %s\nUUID=%s %s %s %s,nofail,x-systemd.device-timeout=10s 0 0\n' "$FSTAB_TAG" "$uuid" "$uuid" "$mp" "$fstype" "$opts" >>"$FSTAB"
    systemctl daemon-reload 2>/dev/null || true
  fi
  result true "The USB drive is ready."
  exit 0
fi

# ---------------------------------------------------------------- backup and restore
# One .tar.gz holds everything needed to bring the node back on a fresh SD card:
#   manifest.json                 what's inside (for the dashboard's list and the checks below)
#   etc/asterisk/                 node number, password, radio tuning: all of Asterisk's settings
#   etc/allmon3/                  (if present)
#   etc/wireguard/wg44.conf, wg44-firewall.nft   44Net Connect (if set up)
#   allstarvcr/.env               station, AMI and dashboard login
#   allstarvcr/data/              settings, favorites, schedules, announcements, folder pictures...
# Not included: recordings (big, and on the USB drive already if that's where they're kept), downloaded
# voices, caches. Backups go to <drive>/allstarVCR/Backups/ or, for "download", $PREFIX/data/backups/.
# They hold the node's passwords, so files in data/backups are readable by the dashboard's user only.
SERVICE=${SERVICE:-allstarvcr}
CONFIG_DIR=${CONFIG_DIR:-/etc/asterisk} # node-setup sets the same default later on
DATA="$PREFIX/data"
LOCAL_BACKUPS="$DATA/backups"
# (paths as tar sees them under $PREFIX)
BACKUP_EXCLUDES=(--anchored
  --exclude=data/recordings --exclude=data/waveforms --exclude=data/voices --exclude=data/streams --exclude=data/scene-media
  --exclude=data/backups --exclude='data/node-request.json*' --exclude=data/node-result.json --exclude='data/update-*'
  --exclude='data/*.tmp' --exclude='data/*.corrupt-*' --exclude=data/restore-result.json)
WG_FILES=(wg44.conf wg44-firewall.nft)

# backup_make <file> <reason>: writes the archive (atomically: .part, then renamed).
backup_make() {
  local out=$1 why=$2 stage parts=() w
  stage=$(mktemp -d) || return 1
  install -d -m 700 "$stage/allstarvcr"
  [[ -f "$PREFIX/.env" ]] && install -m 600 "$PREFIX/.env" "$stage/allstarvcr/.env"
  local wg=false
  [[ -f /etc/wireguard/wg44.conf ]] && wg=true
  "$NODE_BIN" -e '
    const [file, rpt, why, version, wg, env] = process.argv.slice(1);
    const fs = require("fs");
    let nodes = [], port = "";
    try { nodes = [...fs.readFileSync(rpt, "utf8").matchAll(/^\[(\d{3,7})\]/gm)].map((m) => m[1]); } catch {}
    try { port = (/^(?:APP_PORT|PORT)=["\x27]?(\d{2,5})/m.exec(fs.readFileSync(env, "utf8")) || [])[1] || ""; } catch {}
    fs.writeFileSync(file, JSON.stringify({ format: 1, app: "allstarVCR", version, created: new Date().toISOString(),
      host: require("os").hostname(), nodes, reason: why, wg44: wg === "true", appPort: port }, null, 2));
  ' "$stage/manifest.json" "$CONFIG_DIR/rpt.conf" "$why" "$(cd "$PREFIX/app" 2>/dev/null && "$NODE_BIN" -p 'require("./package.json").version' 2>/dev/null)" "$wg" "$PREFIX/.env" || { rm -rf "$stage"; return 1; }
  parts=(-C "$stage" manifest.json -C "$(dirname "$CONFIG_DIR")" --transform "s,^$(basename "$CONFIG_DIR")\\(/\\|\$\\),etc/asterisk\\1," "$(basename "$CONFIG_DIR")" -C /)
  [[ -d /etc/allmon3 ]] && parts+=(etc/allmon3)
  for w in "${WG_FILES[@]}"; do [[ -f "/etc/wireguard/$w" ]] && parts+=("etc/wireguard/$w"); done
  [[ -f "$stage/allstarvcr/.env" ]] && parts+=(-C "$stage" allstarvcr/.env)
  [[ -d "$DATA" ]] && parts+=(-C "$PREFIX" "${BACKUP_EXCLUDES[@]}" data)
  # data/... is stored as allstarvcr/data/... (nothing else starts with "data")
  if ! tar -czf "$out.part" --transform 's,^data\(/\|$\),allstarvcr/data\1,' "${parts[@]}" 2>"$stage/err"; then
    log "backup failed: $(tail -n 3 "$stage/err")"
    rm -f "$out.part"; rm -rf "$stage"; return 1
  fi
  rm -rf "$stage"
  mv -f "$out.part" "$out"
}

backup_name() { # <reason>
  local n
  n=$(grep -o '^\[[0-9]\{3,7\}\]' "$CONFIG_DIR/rpt.conf" 2>/dev/null | tr -d '[]' | head -n 3 | paste -sd+ -)
  printf 'allstarVCR backup %s %s%s.tar.gz' "${n:-node}" "$(date '+%Y-%m-%d %H%M')" "$([[ $1 == auto ]] && echo ' auto')"
}

human() { numfmt --to=iec --suffix=B "$1" 2>/dev/null || echo "$1 bytes"; }

if [[ "$action" == backup ]]; then
  if [[ "$dest" == download ]]; then
    dir="$LOCAL_BACKUPS"
    install -d -o "$RUN_USER" -g "$RUN_USER" -m 700 "$dir"
  elif [[ "$dest" =~ ^usb:([A-Za-z0-9-]{4,40})$ ]]; then
    mp="${USB_ROOT:-/media/allstarvcr}/${BASH_REMATCH[1]}"
    [[ "${USB_TEST:-}" == 1 ]] || mountpoint -q "$mp" || fail "The USB drive isn't connected."
    dir="$mp/allstarVCR/Backups"
    mkdir -p "$dir" || fail "Can't make the Backups folder on the drive."
    chown "$RUN_USER:$RUN_USER" "$mp/allstarVCR" "$dir" 2>/dev/null || true
  else
    fail "Where should the backup go?"
  fi
  [[ "$reason" == auto ]] || reason=manual
  name=$(backup_name "$reason")
  backup_make "$dir/$name" "$reason" || fail "The backup could not be written (is the drive full?)."
  chown "$RUN_USER:$RUN_USER" "$dir/$name" 2>/dev/null || true
  chmod 600 "$dir/$name" 2>/dev/null || true
  size=$(stat -c %s "$dir/$name")
  # Automatic backups: keep the newest <keep> (backups made by hand are never removed).
  pruned=0
  if [[ "$reason" == auto && "$keep" =~ ^[0-9]+$ && "$keep" -ge 1 ]]; then
    while IFS= read -r old; do rm -f -- "$old" && pruned=$((pruned + 1)); done < <(ls -1t "$dir"/allstarVCR\ backup\ *\ auto.tar.gz 2>/dev/null | tail -n +"$((keep + 1))")
  fi
  sync
  result true "Backup saved: $name ($(human "$size"))${pruned:+$([[ $pruned -gt 0 ]] && echo ", $pruned older automatic backup(s) removed")}"
  exit 0
fi

if [[ "$action" == restore ]]; then
  src=$(realpath -e -- "$file" 2>/dev/null) || fail "That backup file isn't there any more."
  case "$src" in
    "$LOCAL_BACKUPS"/*.tar.gz | "${USB_ROOT:-/media/allstarvcr}"/*/allstarVCR/Backups/*.tar.gz) ;;
    *) fail "That isn't one of the node's backups." ;;
  esac
  [[ -f "$src" && ! -L "$file" ]] || fail "That isn't a backup file."
  [[ $(stat -c %s "$src") -lt $((1024 * 1024 * 1024)) ]] || fail "That file is too big to be an allstarVCR backup."
  # Every entry: a plain file or folder at an expected place. Nothing else is ever unpacked.
  listing=$(tar -tvzf "$src" 2>/dev/null) || fail "That file isn't a backup (it can't be read as .tar.gz)."
  bad=$(awk '{ t = substr($1, 1, 1); if (t != "-" && t != "d") print "type " t; }' <<<"$listing" | head -n 1)
  [[ -z "$bad" ]] || fail "The backup has an entry that isn't a plain file or folder; it was not used."
  bad=$(tar -tzf "$src" | grep -Ev '^(manifest\.json|etc/|etc/wireguard/|allstarvcr/|etc/asterisk(/.*)?|etc/allmon3(/.*)?|etc/wireguard/(wg44\.conf|wg44-firewall\.nft)|allstarvcr/\.env|allstarvcr/data(/.*)?)$' | head -n 1)
  [[ -z "$bad" ]] || fail "The backup has a file it shouldn't ($(cut -c1-80 <<<"$bad")); it was not used."
  tar -tzf "$src" | grep -q '/\.\./\|^\.\./\|/\.\.$' && fail "The backup has an unsafe path; it was not used."
  summary=$(tar -xzOf "$src" manifest.json 2>/dev/null | "$NODE_BIN" -e '
    let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      try { const m = JSON.parse(s); if (m.app !== "allstarVCR" || m.format !== 1) throw 0;
        console.log(`${(m.nodes || []).join(", ") || "no nodes"} from ${String(m.created).slice(0, 16).replace("T", " ")} UTC`);
      } catch { console.log(""); }
    });')
  [[ -n "$summary" ]] || fail "That file isn't an allstarVCR backup."
  tar -tzf "$src" | grep -q '^etc/asterisk/rpt.conf$' || fail "The backup has no Asterisk settings (rpt.conf); it was not used."

  # The node as it is now, in case the restore isn't what was wanted (listed as "Before restore").
  install -d -o "$RUN_USER" -g "$RUN_USER" -m 700 "$LOCAL_BACKUPS"
  before="$LOCAL_BACKUPS/allstarVCR backup before restore $(date '+%Y-%m-%d %H%M%S').tar.gz"
  backup_make "$before" pre-restore || fail "Could not save the node's current settings first, so nothing was changed."
  chown "$RUN_USER:$RUN_USER" "$before"; chmod 600 "$before"

  work=$(mktemp -d /var/tmp/allstarvcr-restore.XXXXXX) || fail "No room to unpack the backup."
  tar -xzpf "$src" -C "$work" || { rm -rf "$work"; fail "The backup could not be unpacked; nothing was changed."; }
  log "restoring $src ($summary)"
  # From here on the dashboard is stopped, so it can't write its data while it's replaced.
  [[ "${NO_RESTART:-}" == 1 ]] || systemctl stop "$SERVICE" 2>/dev/null || true
  undo_asterisk=""
  if [[ -d "$work/etc/asterisk" ]]; then
    old="$CONFIG_DIR.before-restore"
    rm -rf "$old"; mv "$CONFIG_DIR" "$old" && undo_asterisk=$old
    if ! cp -a "$work/etc/asterisk" "$CONFIG_DIR"; then
      rm -rf "$CONFIG_DIR"; mv "$old" "$CONFIG_DIR"
      [[ "${NO_RESTART:-}" == 1 ]] || systemctl start "$SERVICE"; rm -rf "$work"
      fail "Asterisk's settings could not be copied; the node is unchanged."
    fi
  fi
  if [[ -d "$work/etc/allmon3" ]]; then rm -rf /etc/allmon3; cp -a "$work/etc/allmon3" /etc/allmon3; fi
  wg_back=false
  for w in "${WG_FILES[@]}"; do
    if [[ -f "$work/etc/wireguard/$w" ]]; then install -d -m 700 /etc/wireguard; install -m 600 "$work/etc/wireguard/$w" "/etc/wireguard/$w"; wg_back=true; fi
  done
  if [[ -f "$work/allstarvcr/.env" ]]; then install -o "$RUN_USER" -g "$RUN_USER" -m 600 "$work/allstarvcr/.env" "$PREFIX/.env"; fi
  if [[ -d "$work/allstarvcr/data" ]]; then
    for e in "$work/allstarvcr/data"/* "$work/allstarvcr/data"/.[!.]*; do
      [[ -e "$e" ]] || continue
      b=$(basename "$e")
      case "$b" in recordings | waveforms | voices | streams | backups | scene-media) continue ;; esac
      rm -rf -- "${DATA:?}/$b"; cp -a -- "$e" "$DATA/$b"; chown -R "$RUN_USER:$RUN_USER" "$DATA/$b"
    done
  fi
  rm -rf "$work"
  "$NODE_BIN" -e '
    const [file, name, summary, before] = process.argv.slice(1);
    require("fs").writeFileSync(file, JSON.stringify({ at: new Date().toISOString(), file: name, summary, before }, null, 2));
  ' "$DATA/restore-result.json" "$(basename "$src")" "$summary" "$(basename "$before")"
  chown "$RUN_USER:$RUN_USER" "$DATA/restore-result.json"
  note=""
  if [[ "${NO_RESTART:-}" != 1 ]]; then
    if ! systemctl restart asterisk; then
      note=" Asterisk did not start with these settings: check \"sudo journalctl -u asterisk\", or restore the \"before restore\" backup."
    fi
    if $wg_back && command -v wg-quick >/dev/null 2>&1; then
      systemctl enable --now wg-quick@wg44 >/dev/null 2>&1 || note+=" 44Net Connect did not start; turn it on again in Settings."
    elif $wg_back; then
      note+=" 44Net Connect needs WireGuard: turn it on again in Settings."
    fi
  fi
  [[ -n "$undo_asterisk" ]] && rm -rf "$undo_asterisk"
  [[ "${NO_RESTART:-}" == 1 ]] || systemctl start "$SERVICE" 2>/dev/null || true
  result true "Restored $summary.$note"
  exit 0
fi

# ---------------------------------------------------------------- ffmpeg (video live streams)
# Only the Debian package, without recommended extras. Nothing else on the system is touched.
if [[ "$action" == install-ffmpeg ]]; then
  if command -v ffmpeg >/dev/null 2>&1; then result true "ffmpeg is already installed."; exit 0; fi
  export DEBIAN_FRONTEND=noninteractive
  if ! timeout 300 apt-get update -qq >/dev/null 2>&1; then log "apt-get update failed; trying the install anyway"; fi
  if out=$(timeout 540 apt-get install -y -q --no-install-recommends ffmpeg 2>&1); then
    result true "ffmpeg is installed: video streams can start."
    exit 0
  fi
  fail "Could not install ffmpeg: $(tail -n 2 <<<"$out" | tr '\n' ' ' | cut -c1-300)"
fi

# ---------------------------------------------------------------- clock
# A node without a time service drifts (a PC's clock can be hours off): schedules then run at the wrong
# time and apt refuses newer repository files as "not valid yet". First the clock is set from our own
# server's time (HTTP Date, right to the second), then network time keeps it right.
if [[ "$action" == time-sync ]]; then
  note=""
  # https first; when the clock is far off https itself fails (certificate "not yet valid"/expired),
  # so then plain http (only the Date header is used).
  d=$(curl -fsSI --max-time 15 "https://$APT_HOST/latest.json" 2>/dev/null | tr -d '\r' | sed -n 's/^[Dd]ate: //p' | head -n1)
  [[ -n "$d" ]] || d=$(curl -sI --max-time 15 "http://$APT_HOST/latest.json" 2>/dev/null | tr -d '\r' | sed -n 's/^[Dd]ate: //p' | head -n1)
  if [[ -n "$d" ]]; then
    server=$(date -u -d "$d" +%s 2>/dev/null || echo 0)
    off=$(( $(date -u +%s) - server ))
    if (( server > 0 && (off > 60 || off < -60) )); then
      if date -u -s "@$server" >/dev/null 2>&1; then
        hwclock --systohc --utc >/dev/null 2>&1 || true
        abs=$(( off < 0 ? -off : off ))
        if (( abs >= 7200 )); then amount="$(( (abs + 1800) / 3600 )) hours"; else amount="$(( (abs + 30) / 60 )) min"; fi
        note="The clock was $amount $( (( off < 0 )) && echo slow || echo fast ) and has been set. "
      fi
    fi
  fi
  daemon=""
  for u in chrony chronyd ntp ntpsec openntpd systemd-timesyncd; do
    if systemctl is-active -q "$u" 2>/dev/null; then daemon=$u; break; fi
  done
  if [[ -z "$daemon" ]]; then
    if ! systemctl list-unit-files systemd-timesyncd.service 2>/dev/null | grep -q timesyncd; then
      export DEBIAN_FRONTEND=noninteractive
      timeout 300 apt-get update -qq >/dev/null 2>&1 || log "apt-get update had errors; trying the install anyway"
      if ! out=$(timeout 300 apt-get install -y -q systemd-timesyncd 2>&1); then
        fail "${note}Could not install a time service: $(tail -n 2 <<<"$out" | tr '\n' ' ' | cut -c1-300)"
      fi
    fi
    timedatectl set-ntp true >/dev/null 2>&1 || systemctl enable --now systemd-timesyncd >/dev/null 2>&1 || true
    systemctl is-active -q systemd-timesyncd 2>/dev/null && daemon=systemd-timesyncd
  fi
  [[ -n "$daemon" ]] || fail "${note}No time service is running. Install one (sudo apt-get install systemd-timesyncd) and run: sudo timedatectl set-ntp true"
  result true "${note}Network time is on ($daemon)."
  exit 0
fi

# ---------------------------------------------------------------- browser for the weather picture
# A virtual screen (Xvfb) and a browser that draws the picture for the stream. Only needed for that.
if [[ "$action" == install-scene-browser ]]; then
  have_chrome() { command -v google-chrome >/dev/null 2>&1 || command -v chromium >/dev/null 2>&1 || command -v chromium-browser >/dev/null 2>&1; }
  if command -v Xvfb >/dev/null 2>&1 && have_chrome; then result true "Xvfb and a browser are already installed."; exit 0; fi
  export DEBIAN_FRONTEND=noninteractive
  if ! timeout 300 apt-get update -qq >/dev/null 2>&1; then log "apt-get update failed; trying the install anyway"; fi
  pkgs=(xvfb fonts-dejavu-core)
  have_chrome || pkgs+=(chromium)
  if out=$(timeout 840 apt-get install -y -q --no-install-recommends "${pkgs[@]}" 2>&1) && command -v Xvfb >/dev/null 2>&1 && have_chrome; then
    result true "The weather picture can now be streamed."
    exit 0
  fi
  fail "Could not install the browser for the weather picture: $(tail -n 2 <<<"$out" | tr '\n' ' ' | cut -c1-300). On Ubuntu, install Google Chrome from google.com/chrome."
fi

# ---------------------------------------------------------------- graphics chip for the TV picture
# The TV station's 1080p picture is encoded on the graphics chip when the dashboard may use it:
# /dev/dri belongs to the groups render and video. Intel and AMD need their VA-API driver.
if [[ "$action" == gpu-access ]]; then
  [[ -e /dev/dri/renderD128 || -e /dev/nvidia0 ]] || fail "This computer has no graphics chip that Linux offers for video encoding."
  for g in render video; do getent group "$g" >/dev/null && usermod -aG "$g" "$RUN_USER"; done
  if [[ -e /dev/dri/renderD128 ]]; then
    export DEBIAN_FRONTEND=noninteractive
    timeout 300 apt-get update -qq >/dev/null 2>&1 || true
    pkgs=(mesa-va-drivers)
    grep -qi intel /proc/cpuinfo && pkgs+=(intel-media-va-driver)
    timeout 600 apt-get install -y -q --no-install-recommends "${pkgs[@]}" >/dev/null 2>&1 || log "VA-API drivers: install failed; trying with what is there"
  fi
  result true "allstarVCR may now use the graphics chip. The dashboard restarts in a moment."
  systemctl --no-block restart "$SERVICE" >/dev/null 2>&1 || true
  exit 0
fi

# ---------------------------------------------------------------- cron jobs -> scheduler
if [[ "$action" == cron-import || "$action" == cron-restore ]]; then
  script="$PREFIX/bin/cron-import.sh"
  [[ -f "$script" ]] || fail "This installation has no cron import yet. Update allstarVCR and try again."
  if [[ "$action" == cron-import ]]; then
    out=$(PREFIX="$PREFIX" RUN_USER="$RUN_USER" NODE_BIN="$NODE_BIN" bash "$script" apply 2>&1) || fail "The import failed: $(tail -n 1 <<<"$out" | cut -c1-200)"
  else
    out=$(PREFIX="$PREFIX" RUN_USER="$RUN_USER" NODE_BIN="$NODE_BIN" bash "$script" undo 2>&1) || fail "Undo failed: $(tail -n 1 <<<"$out" | cut -c1-200)"
  fi
  result true "$(tail -n 1 <<<"$out" | sed 's/^cron-import: //' | cut -c1-300)"
  exit 0
fi

# ---------------------------------------------------------------- text to speech (announcements)
# ASL3's asl3-tts package: the Piper engine (/usr/bin/piper), its default voice, and sox. The
# dashboard downloads any other voices into its own data folder.
if [[ "$action" == install-tts ]]; then
  apt-get -qq update >/dev/null 2>&1 || true
  if out=$(DEBIAN_FRONTEND=noninteractive timeout 900 apt-get install -y -q --no-install-recommends asl3-tts sox libsox-fmt-mp3 2>&1); then
    [[ -x /usr/bin/piper ]] || fail "asl3-tts installed, but /usr/bin/piper is missing."
    result true "Text to speech is installed."
    exit 0
  fi
  fail "Installing text to speech failed: $(printf '%s' "$out" | grep -E '^E:' | tail -n 1 | cut -c1-200)"
fi
DVRADIO=""
if [[ "$action" == dv-radio ]]; then
  [[ "$mode" == on || "$mode" == off ]] || fail "Unknown choice \"$mode\" (on or off)"
  [[ "$number" =~ ^1[0-9]{3}$ ]] || fail "The radio node should be a private node number, 1000 to 1999."
  DVRADIO=$mode
  if [[ "$mode" == on ]]; then action=add; else action=remove; fi
fi
if [[ "$action" == add || "$action" == remove ]]; then
  [[ "$number" =~ ^[1-9][0-9]{3,6}$ ]] || fail "The node number should be 4 to 7 digits."
fi
if [[ "$action" == add ]] && (( number >= 2000 )); then
  if [[ -z "$password" && -n "$sameAs" ]]; then
    [[ "$sameAs" =~ ^[1-9][0-9]{3,6}$ ]] || fail "Bad node number to copy the password from."
  else
    [[ "$password" =~ ^[0-9a-zA-Z_-]{6,40}$ ]] || fail "The node password should be letters and numbers (at least 6)."
  fi
fi

# ---------------------------------------------------------------- 44Net Connect tunnel
# The config holds the tunnel's private key: it only ever exists in a root-only temp file here.
if [[ "$action" == wg-* ]]; then
  WG44="$(cd "$(dirname "$0")" && pwd)/wg44.sh"
  [[ -f "$WG44" ]] || fail "This installation has no 44Net Connect support yet (update allstarVCR)."
  export WG44_STATE="$PREFIX/data/wg44.json" WG44_OWNER="$RUN_USER:$RUN_USER"
  if [[ "$action" == wg-enable ]]; then
    tmpconf=$(mktemp); chmod 600 "$tmpconf"
    printf '%s' "$config64" | base64 -d >"$tmpconf" 2>/dev/null || { rm -f "$tmpconf"; fail "The tunnel config could not be read."; }
    unset config64
    out=$(bash "$WG44" enable "$tmpconf" 2>&1); rm -f "$tmpconf"
  else
    out=$(bash "$WG44" disable 2>&1)
  fi
  log "$(grep -v '^OK \|^FAIL ' <<<"$out" | tail -n 5 | paste -sd ' ')"
  last=$(tail -n 1 <<<"$out")
  case "$last" in OK\ *) result true "${last#OK }" ;; FAIL\ *) result false "${last#FAIL }" ;; *) result false "The tunnel setup stopped unexpectedly: ${last:0:200}" ;; esac
  exit 0
fi

# ---------------------------------------------------------------- remote help (bin/support-session.sh)
# support-start: an outgoing tunnel to the allstarVCR relay and a temporary, time-limited login for
# the developer; support-stop: ends it now and removes the login.
if [[ "$action" == support-* ]]; then
  SUP="$(cd "$(dirname "$0")" && pwd)/support-session.sh"
  [[ -f "$SUP" ]] || fail "This installation has no remote help yet (update allstarVCR)."
  out=$(PREFIX="$PREFIX" RUN_USER="$RUN_USER" NODE_BIN="$NODE_BIN" bash "$SUP" "${action#support-}" 2>&1)
  log "$(grep -v '^OK \|^FAIL ' <<<"$out" | tail -n 5 | paste -sd ' ')"
  last=$(tail -n 1 <<<"$out")
  case "$last" in OK\ *) result true "${last#OK }" ;; FAIL\ *) result false "${last#FAIL }" ;; *) result false "Remote help stopped unexpectedly: ${last:0:200}" ;; esac
  exit 0
fi

# ---------------------------------------------------------------- add-on: hamVCR (bin/hamvcr-addon.sh)
# hamVCR (hamvcr.com) records DMR, System Fusion, P25, NXDN and M17. A separate program from its own
# signed repository; "full" adds DVSwitch for the DMR/Fusion/P25/NXDN networks, "m17" doesn't.
if [[ "$action" == hamvcr-* ]]; then
  HV="$(cd "$(dirname "$0")" && pwd)/hamvcr-addon.sh"
  [[ -f "$HV" ]] || fail "This installation has no add-ons yet (update allstarVCR)."
  if [[ "$action" == hamvcr-install ]]; then
    [[ "$mode" == full || "$mode" == m17 ]] || fail "Unknown hamVCR choice \"$mode\""
    out=$(TOKEN_DEST="$PREFIX/data/hamvcr-token" TOKEN_OWNER="$RUN_USER" bash "$HV" install "$mode" 2>&1)
    # The dashboard links to hamVCR's port; hamVCR's own settings file is readable by root only.
    hvport=$(sed -n 's/.*"httpPort"[^0-9]*\([0-9]*\).*/\1/p' /etc/hamvcr/hamvcr.json 2>/dev/null | head -n 1)
    printf '{"port":%s}\n' "${hvport:-8073}" >"$PREFIX/data/hamvcr-addon.json"
    chown "$RUN_USER:$RUN_USER" "$PREFIX/data/hamvcr-addon.json" 2>/dev/null || true
  else
    out=$(TOKEN_DEST="$PREFIX/data/hamvcr-token" bash "$HV" remove 2>&1)
  fi
  log "$(grep -v '^OK \|^FAIL ' <<<"$out" | tail -n 5 | paste -sd ' ')"
  last=$(tail -n 1 <<<"$out")
  case "$last" in OK\ *) result true "${last#OK }" ;; FAIL\ *) result false "${last#FAIL }" ;; *) result false "The hamVCR add-on stopped unexpectedly: ${last:0:200}" ;; esac
  exit 0
fi

# ---------------------------------------------------------------- restart
if [[ "$action" == restart ]]; then
  if [[ "${NO_RESTART:-}" == 1 ]]; then result true "Restart skipped (test)"; exit 0; fi
  if systemctl restart asterisk; then
    # Wait for Asterisk to answer again (up to a minute).
    for _ in $(seq 1 30); do
      if /usr/sbin/asterisk -rx 'core show version' >/dev/null 2>&1; then
        result true "Asterisk restarted"
        exit 0
      fi
      sleep 2
    done
    fail "Asterisk was restarted but is not answering yet. Give it a minute, then reload the page."
  fi
  fail "Asterisk could not be restarted (see: journalctl -u asterisk)"
fi

# ---------------------------------------------------------------- reboot (Settings / Updates: "Reboot node")
# The answer is written first: once the reboot starts, the dashboard can't read it any more.
if [[ "$action" == reboot ]]; then
  if [[ "${NO_RESTART:-}" == 1 ]]; then result true "Reboot skipped (test)"; exit 0; fi
  sync
  result true "The node is rebooting. The dashboard is back in a minute or two."
  systemctl reboot --no-block 2>/dev/null || { result false "The node could not be rebooted (systemctl reboot failed)."; exit 1; }
  exit 0
fi

# ---------------------------------------------------------------- load node-setup's functions
# Everything above its argument loop: functions and settings, without starting the menu (the same
# way deploy/pi-node-config.sh does at first boot).
[[ -r "$NODE_SETUP" ]] || fail "AllStarLink's node-setup was not found (is this an ASL3 system?)."
grep -q '^while \[\[ \$# -gt 0 \]\]; do$' "$NODE_SETUP" || fail "This AllStarLink version is not supported for adding nodes here. Use: sudo asl-menu"
_config_dir=${CONFIG_DIR:-}
DESTDIR=${DESTDIR:-}
set +u
# shellcheck disable=SC1090
source <(awk '/^while \[\[ \$# -gt 0 \]\]; do$/ { exit } { print }' "$NODE_SETUP")
[[ -n "$_config_dir" ]] && CONFIG_DIR=$_config_dir
logfile=/dev/null
need=(TEMPLATE_EDIT_START TEMPLATE_EDIT_END TEMPLATE_CATEGORY_ADD TEMPLATE_CATEGORY_REMOVE get_iax_settings
  get_node_settings do_node_set_defaults do_node_add_registration do_node_add_iax_registration
  do_node_remove_registration do_node_remove_iax_registration do_update_chan_modules update_file_permissions)
for fn in "${need[@]}"; do
  declare -F "$fn" >/dev/null || fail "This AllStarLink version is not supported for adding nodes here (no $fn). Use: sudo asl-menu"
done
RPT="$CONFIG_DIR/rpt.conf"
[[ -f "$RPT" ]] || fail "$RPT was not found."

mapfile -t nodes < <(grep '^\[[0-9][0-9]*]' "$RPT" | sed -e 's/^\[//' -e 's/].*//')
have() { local n; for n in "${nodes[@]}"; do [[ "$n" == "$1" ]] && return 0; done; return 1; }

# ---------------------------------------------------------------- backup (restored on failure)
mkdir -p "$BACKUPS"
chmod 700 "$BACKUPS"
backup="$BACKUPS/asterisk-$(date +%Y%m%d-%H%M%S)-$action-$number.tgz"
tar -czf "$backup" -C "$(dirname "$CONFIG_DIR")" "$(basename "$CONFIG_DIR")" || fail "Could not back up $CONFIG_DIR; nothing was changed."
ls -1t "$BACKUPS"/asterisk-*.tgz 2>/dev/null | tail -n +11 | xargs -r rm -f # keep the last 10
restore() {
  tar -xzf "$backup" -C "$(dirname "$CONFIG_DIR")" && log "restored $CONFIG_DIR from $backup"
}
# (No ERR trap: node-setup's functions use failing greps as tests. The outcome is checked at the end.)
recheck() { mapfile -t nodes < <(grep '^\[[0-9][0-9]*]' "$RPT" | sed -e 's/^\[//' -e 's/].*//'); }

REGMODE="$(cd "$(dirname "$0")" && pwd)/asl-regmode.sh"
# Records the registration mode for the dashboard (DATA_DIR/regmode.json, no secrets).
save_regmode() {
  [[ -f "$REGMODE" ]] || return 0
  local m; m=$(CONFIG_DIR="$CONFIG_DIR" bash "$REGMODE" status 2>/dev/null) || return 0
  printf '{"mode":"%s","at":"%s"}\n' "$m" "$(date -u +%FT%TZ)" >"$PREFIX/data/regmode.json"
  chown "$RUN_USER:$RUN_USER" "$PREFIX/data/regmode.json" 2>/dev/null || true
}

# ---------------------------------------------------------------- registration mode (HTTP / IAX)
if [[ "$action" == regmode ]]; then
  [[ "$mode" == http || "$mode" == iax ]] || fail "Unknown registration mode \"$mode\""
  [[ -f "$REGMODE" ]] || fail "This installation can't change the registration mode yet (update allstarVCR)."
  out=$(CONFIG_DIR="$CONFIG_DIR" NO_RELOAD="${NO_RESTART:-}" bash "$REGMODE" "$mode" 2>&1)
  last=$(tail -n 1 <<<"$out")
  if [[ "$last" == OK* ]]; then
    save_regmode
    result true "${last#OK }"
    exit 0
  fi
  restore
  fail "${last#FAIL }"
fi

# ---------------------------------------------------------------- add
if [[ "$action" == add ]]; then
  if [[ "$DVRADIO" == on ]] && have "$number" && grep -A12 "^\[$number\]" "$RPT" | grep -q '^rxchannel *= *USRP/'; then
    result true "Node $number already plays digital voice on the radio."
    exit 0
  fi
  have "$number" && { fail "Node $number is already set up in rpt.conf."; }
  # No password given: use the one node $sameAs registers with (same AllStarLink server, same password).
  if (( number >= 2000 )) && [[ -z "$password" ]]; then
    have "$sameAs" || fail "Node $sameAs is not set up here, so its password can't be reused. Enter the node password for $number."
    CURRENT_NODE=$sameAs
    get_node_settings
    password=$CURRENT_PASSWORD
    [[ "$password" =~ ^[0-9a-zA-Z_-]{6,40}$ ]] ||
      fail "Node $sameAs has no AllStarLink password saved on this node, so it can't be reused. Enter the node password for $number from the AllStarLink portal."
    log "node $number uses node $sameAs's password"
  fi
  main=${nodes[0]:-}
  # The new node identifies with the station's callsign (the main node's, else CALLSIGN from .env).
  callsign=""
  if [[ -n "$main" ]]; then
    CURRENT_NODE=$main
    get_node_settings
    callsign=$CURRENT_CALLSIGN
  fi
  if [[ -z "$callsign" || "$callsign" == NOTSET ]]; then
    callsign=$(grep -E '^CALLSIGN=' "$PREFIX/.env" 2>/dev/null | head -1 | cut -d= -f2 | tr -d "'\" ")
  fi
  [[ "$callsign" =~ ^[A-Za-z0-9/]{3,}$ ]] || { fail "The station callsign is not set (Settings)."; }

  # Same steps as do_node_add + do_query_node_defaults with "HUB node w/no radio interface".
  CURRENT_NODE=$number
  CURRENT_PASSWORD="=Not Set="
  if (( number >= 2000 )); then NEW_PASSWORD=$password; else NEW_PASSWORD=""; fi
  NEW_INTERFACE_TYPE=Pseudo
  NEW_DUPLEX=2
  if [[ "$DVRADIO" == on ]]; then
    # Digital voice from hamVCR: audio comes in over USRP; no telemetry or IDs sent back to it.
    NEW_INTERFACE_TYPE=USRP
    NEW_DUPLEX=0
  fi
  NEW_CALLSIGN=${callsign^^}
  CURRENT_CALLSIGN=NOTSET
  NEW_CUSTOMIZATION_SELECTION=""
  NEW_LINKTOLINK=${CURRENT_LINKTOLINK:-no}

  TEMPLATE_EDIT_START "$RPT"
  TEMPLATE_CATEGORY_ADD "$CURRENT_NODE" "node-main" "$RPT"
  ex "$RPT" <<_END_OF_INPUT
/^\[nodes]
/^\[
i
${CURRENT_NODE} = radio@127.0.0.1/${CURRENT_NODE},NONE

.
:wq
_END_OF_INPUT
  get_iax_settings
  sed -i -E -e "/^${CURRENT_NODE}\s*=\s*radio@/ { s/:[0-9]+\//\//; s/\//:$CURRENT_BINDPORT\//; s/:4569\//\// }" "$RPT"
  TEMPLATE_EDIT_END "$RPT"

  if (( CURRENT_NODE >= 2000 )); then
    do_node_add_registration
    do_node_add_iax_registration
  fi
  do_node_set_defaults

  update_file_permissions "$CONFIG_DIR/extensions.conf" "$CONFIG_DIR/iax.conf" "$CONFIG_DIR/modules.conf" "$RPT" \
    "$CONFIG_DIR/rpt_http_registrations.conf"

  # Check the result before declaring success: the new node exists, the main node is untouched,
  # and a registered node has its registration line.
  recheck
  ok=1
  have "$number" || ok=0
  [[ -z "$main" ]] || have "$main" || ok=0
  grep -q "^${number} = radio@" "$RPT" || ok=0
  if (( number >= 2000 )); then
    grep -q "^register *=> *${number}:" "$CONFIG_DIR/rpt_http_registrations.conf" || ok=0
  fi
  if (( ! ok )); then
    restore
    fail "AllStarLink did not set up node $number correctly; nothing was changed."
  fi
  # Register the new node the same way as the others (IAX on T-Mobile and similar connections).
  if [[ -f "$REGMODE" && "$(CONFIG_DIR="$CONFIG_DIR" bash "$REGMODE" status 2>/dev/null)" == iax ]]; then
    CONFIG_DIR="$CONFIG_DIR" NO_RELOAD=1 bash "$REGMODE" iax >/dev/null 2>&1 || log "could not switch node $number to IAX registration"
  fi
  if [[ "$DVRADIO" == on ]]; then
    grep -A12 "^\[$number\]" "$RPT" | grep -q '^rxchannel *= *USRP/' || { restore; fail "AllStarLink did not give node $number a USRP channel; nothing was changed."; }
    result true "Node $number was added for digital voice on the radio. Asterisk restarts when nothing is going on."
    exit 0
  fi
  result true "Node $number was added. Asterisk restarts when nothing is going on."
  exit 0
fi

# ---------------------------------------------------------------- remove
if [[ "$action" == remove ]]; then
  have "$number" || { result true "Node $number was not in rpt.conf (nothing to remove)."; exit 0; }
  [[ "$number" == "${nodes[0]}" ]] && { fail "Node $number is the station's main node; it can't be removed here."; }
  REM_NODE=$number

  # Same steps as do_node_remove (without its prompt).
  TEMPLATE_EDIT_START "$RPT"
  TEMPLATE_CATEGORY_REMOVE "$REM_NODE" "$RPT"
  sed -i -e "/^\[nodes]/,/^\[/ { /^${REM_NODE}\s*=/d }" "$RPT"
  for cat in events functions morse telemetry wait-times; do
    TEMPLATE_CATEGORY_REMOVE "${cat}-${REM_NODE}" "$RPT"
  done
  TEMPLATE_EDIT_END "$RPT"
  do_node_remove_registration
  do_node_remove_iax_registration
  for conf in simpleusb usbradio voter; do
    [[ -f "$CONFIG_DIR/$conf.conf" ]] || continue
    TEMPLATE_EDIT_START "$CONFIG_DIR/$conf.conf"
    TEMPLATE_CATEGORY_REMOVE "$REM_NODE" "$CONFIG_DIR/$conf.conf"
    TEMPLATE_EDIT_END "$CONFIG_DIR/$conf.conf"
  done
  do_update_chan_modules
  update_file_permissions "$CONFIG_DIR/iax.conf" "$CONFIG_DIR/modules.conf" "$RPT" "$CONFIG_DIR/rpt_http_registrations.conf"
  main=${nodes[0]}
  recheck
  if have "$number" || ! have "$main"; then
    restore
    fail "AllStarLink did not remove node $number correctly; nothing was changed."
  fi
  if [[ "$DVRADIO" == off ]] && ! grep -q '^rxchannel *= *USRP/' "$RPT"; then
    # node-setup only unloads "load => chan_usrp"; ASL3's modules.conf says "load = chan_usrp".
    sed -i -E 's/^load(\s*)=(\s*)chan_usrp\.so/noload\1=\2chan_usrp.so/' "$CONFIG_DIR/modules.conf"
  fi
  [[ "$DVRADIO" == off ]] && { result true "Digital voice is no longer played on the radio (node $number removed). Asterisk restarts when nothing is going on."; exit 0; }
  result true "Node $number was removed. Asterisk restarts when nothing is going on."
  exit 0
fi

#!/bin/bash
# allstarVCR first boot for a Raspberry Pi card made by the Windows Node Builder.
#
# Started by allstarvcr-firstboot.service (installed by the card's firstrun.sh). It:
#   1. waits for the network and for the ASL3 appliance's own first-boot setup to finish,
#   2. configures the AllStarLink node (pi-node-config.sh: node number, password, callsign, type),
#   3. installs the https certificate the Node Builder made (Cockpit and the dashboard),
#   4. installs allstarVCR with the settings entered in the Node Builder,
#   5. deletes the settings file (it holds passwords) and disables itself.
# Safe to re-run: each step checks what is already done. Log: /var/log/allstarvcr-firstboot.log
set -uo pipefail

CONF=/etc/allstarvcr/firstboot.conf
SRC=/opt/allstarvcr-src
LOG=/var/log/allstarvcr-firstboot.log
UNIT=allstarvcr-firstboot.service

exec > >(tee -a "$LOG") 2>&1
log() { echo "[$(date '+%F %T')] $*"; }
fail() { log "FAILED: $*"; log "It will retry automatically. Details: $LOG"; exit 1; }

[[ $EUID -eq 0 ]] || { echo "run as root"; exit 1; }
[[ -r "$CONF" ]] || { log "no $CONF: nothing to do"; systemctl disable "$UNIT" 2>/dev/null; exit 0; }
# shellcheck disable=SC1090
source "$CONF"

log "allstarVCR first boot for ${AV_CALLSIGN} node ${AV_NODE_NUMBER} (attempt $((${AV_ATTEMPT:-0} + 1)))"
sed -i "s/^AV_ATTEMPT=.*/AV_ATTEMPT=$((${AV_ATTEMPT:-0} + 1))/" "$CONF" 2>/dev/null || true
if (( ${AV_ATTEMPT:-0} >= 12 )); then
  log "giving up after 12 attempts (about an hour). Fix the problem above, then: sudo systemctl start $UNIT"
  systemctl disable "$UNIT" >/dev/null 2>&1
  exit 0
fi

# ---------------------------------------------------------------- 1. wait for network + ASL setup
log "waiting for the network"
for i in $(seq 1 120); do
  curl -fsS --max-time 10 -o /dev/null https://repo.allstarlink.org/ && break
  [[ $i -eq 120 ]] && fail "no internet connection after 30 minutes (check Wi-Fi name/password or plug in Ethernet)"
  sleep 15
done
log "network is up"

# The ASL3 appliance installs updates and may reboot during its first boot (20-30 minutes).
# Wait until boot has finished and apt/dpkg have been idle for 3 minutes in a row (max ~90 min).
log "waiting for the AllStarLink first-boot setup to finish"
# A PC set up from the allstarVCR USB drive runs this from its setup screen, which is itself part of
# boot (AV_PC_SETUP=1): don't wait for boot to finish, and one idle check of apt is enough.
need_idle=6
if [[ "${AV_PC_SETUP:-}" == 1 ]]; then
  need_idle=1
else
  timeout 1800 systemctl is-system-running --wait >/dev/null 2>&1 || true
fi
idle=0
for i in $(seq 1 180); do
  # (unattended-upgrades' long-running shutdown helper doesn't count: only a real upgrade run does)
  if pgrep -x 'apt|apt-get|dpkg|packagekitd' >/dev/null || pgrep -f '/usr/bin/unattended-upgrade( |$)' >/dev/null ||
     fuser /var/lib/dpkg/lock-frontend >/dev/null 2>&1; then
    idle=0
  else
    idle=$((idle + 1))
  fi
  [[ $idle -ge $need_idle ]] && break
  sleep 30
done
systemctl is-active --quiet asterisk || systemctl start asterisk || true
log "system is idle; continuing"

# ---------------------------------------------------------------- 2. AllStarLink node
NODE_NUMBER=$AV_NODE_NUMBER NODE_PASSWORD=$AV_NODE_PASSWORD CALLSIGN=$AV_CALLSIGN NODE_TYPE=$AV_NODE_TYPE AMI_SECRET=$AV_AMI_SECRET \
  IAX_PORT=${AV_IAX_PORT:-} bash "$SRC/deploy/pi-node-config.sh"
rc=$?
case $rc in
  0) log "node configured; restarting Asterisk"
     systemctl restart asterisk
     systemctl try-restart allmon3 2>/dev/null || true ;;
  3) log "node was already configured"
     # The AMI secret may still have changed (a second setup run makes a new one): make Asterisk
     # and Allmon3 read it, or the dashboard can't log in to AMI ("Authentication failed").
     asterisk -rx "manager reload" >/dev/null 2>&1 || true
     systemctl try-restart allmon3 2>/dev/null || true ;;
  *) log "WARNING: the node was not configured automatically (exit $rc, see above)."
     log "The dashboard is installed anyway. Configure the node with: sudo asl-menu" ;;
esac

# IAX registration instead of HTTP (Node Builder: "T-Mobile Home Internet / cellular / CGNAT").
if [[ "${AV_REG_IAX:-}" == 1 ]]; then
  out=$(bash "$SRC/bin/asl-regmode.sh" iax 2>&1)
  log "registration: $(tail -n 1 <<<"$out")"
fi

# ---------------------------------------------------------------- 3. https certificate
# Made by the Node Builder for <hostname>.local; the PC that wrote the card trusts it. Used by Cockpit
# (port 9090) and the dashboard. Without one, both keep their defaults (Cockpit's self-signed
# certificate, plain http for the dashboard).
TLS_DIR=/etc/allstarvcr/tls
tls_ok=0
if [[ -n "${AV_TLS_CERT:-}" && -n "${AV_TLS_KEY:-}" ]]; then
  install -d -m 755 "$TLS_DIR"
  printf '%s' "$AV_TLS_CERT" | base64 -d >"$TLS_DIR/node.crt.new"
  (umask 077 && printf '%s' "$AV_TLS_KEY" | base64 -d >"$TLS_DIR/node.key.new")
  printf '%s' "${AV_TLS_CA:-}" | base64 -d >"$TLS_DIR/ca.crt.new"
  # The key must belong to the certificate (compare their public keys).
  if [[ -s "$TLS_DIR/node.crt.new" ]] &&
     [[ "$(openssl x509 -in "$TLS_DIR/node.crt.new" -noout -pubkey 2>/dev/null)" == "$(openssl pkey -in "$TLS_DIR/node.key.new" -pubout 2>/dev/null)" ]]; then
    mv -f "$TLS_DIR/node.crt.new" "$TLS_DIR/node.crt"
    mv -f "$TLS_DIR/node.key.new" "$TLS_DIR/node.key"
    mv -f "$TLS_DIR/ca.crt.new" "$TLS_DIR/ca.crt"
    chmod 644 "$TLS_DIR/node.crt" "$TLS_DIR/ca.crt"
    # The dashboard runs as asterisk and reads the key itself.
    if getent group asterisk >/dev/null; then chgrp asterisk "$TLS_DIR/node.key" && chmod 640 "$TLS_DIR/node.key"; else chmod 600 "$TLS_DIR/node.key"; fi
    tls_ok=1
    if [[ -d /etc/cockpit ]]; then
      install -d -m 755 /etc/cockpit/ws-certs.d
      # Cockpit uses the last .cert file by name, with a .key of the same name next to it.
      install -m 644 "$TLS_DIR/node.crt" /etc/cockpit/ws-certs.d/90-allstarvcr.cert
      if getent group cockpit-ws >/dev/null; then
        install -m 640 -g cockpit-ws "$TLS_DIR/node.key" /etc/cockpit/ws-certs.d/90-allstarvcr.key
      else
        install -m 600 "$TLS_DIR/node.key" /etc/cockpit/ws-certs.d/90-allstarvcr.key
      fi
      systemctl try-restart cockpit.service >/dev/null 2>&1 || true
      log "https certificate installed for Cockpit ($(openssl x509 -in "$TLS_DIR/node.crt" -noout -subject 2>/dev/null))"
    fi
  else
    rm -f "$TLS_DIR"/*.new
    log "WARNING: the https certificate on the card is damaged; using plain http"
  fi
fi

# ---------------------------------------------------------------- 4. allstarVCR
q() { # KEY value -> KEY="value" (escaped)
  local v=${2//\\/\\\\}
  v=${v//\"/\\\"}
  printf '%s="%s"\n' "$1" "$v"
}
umask 077
{
  echo "# Written by the allstarVCR Node Builder at first boot."
  q CALLSIGN "$AV_CALLSIGN"
  q NODE_NUMBER "$AV_NODE_NUMBER"
  q NODE_DESCRIPTION "$AV_NODE_DESCRIPTION"
  q NODE_LOCATION "$AV_NODE_LOCATION"
  q TIMEZONE "$AV_TIMEZONE"
  q AMI_HOST 127.0.0.1
  q AMI_PORT 5038
  q AMI_USERNAME admin
  q AMI_PASSWORD "$AV_AMI_SECRET"
  q DASHBOARD_ADMIN_USER "$AV_DASH_USER"
  q DASHBOARD_ADMIN_PASSWORD "$AV_DASH_PASSWORD"
  q APP_PORT "$AV_APP_PORT"
  if (( tls_ok )); then
    q TLS_CERT_FILE "$TLS_DIR/node.crt"
    q TLS_KEY_FILE "$TLS_DIR/node.key"
  fi
} >"$SRC/.env"
umask 022

# Updates come from the allstarVCR apt repository: add its key and source (the same files the
# allstarvcr package ships). The key travels on the card, so nothing unsigned is ever trusted.
KEY_SRC="$SRC/packaging/allstarvcr-archive-keyring.gpg"
from_repo=0
# If the repository doesn't answer yet, the source is parked in /etc/allstarvcr (apt never sees it, so
# `apt update` shows no errors) and the nightly updater turns it on, hands off, the first night the
# repository answers (bin/update-dashboard.sh).
if [[ -s "$KEY_SRC" ]]; then
  install -m 644 "$KEY_SRC" /usr/share/keyrings/allstarvcr-archive-keyring.gpg
  if apt-get -qq -o Dir::Etc::SourceList="$SRC/packaging/allstarvcr.sources" -o Dir::Etc::SourceParts=- \
       -o APT::Get::List-Cleanup=0 update 2>/dev/null &&
     # apt-cache only reads lists of configured sources: ask with the same source, or it never sees the package.
     apt-cache -o Dir::Etc::SourceList="$SRC/packaging/allstarvcr.sources" -o Dir::Etc::SourceParts=- policy allstarvcr 2>/dev/null | grep -q 'Candidate: [0-9]'; then
    from_repo=1
    install -m 644 "$SRC/packaging/allstarvcr.sources" /etc/apt/sources.list.d/allstarvcr.sources
  else
    install -d -m 755 /etc/allstarvcr
    install -m 644 "$SRC/packaging/allstarvcr.sources" /etc/allstarvcr/allstarvcr.sources
    rm -f /etc/apt/sources.list.d/allstarvcr.sources
    log "allstarVCR repository not reachable yet: updates switch to it automatically once it is"
  fi
fi

mkdir -p /etc/allstarvcr
chmod 755 /etc/allstarvcr # the dashboard (asterisk) reads tls/ in here; firstboot.conf keeps its own 600
echo "$AV_AUTO_UPDATES" >/etc/allstarvcr/auto-updates
if [[ $from_repo -eq 1 ]]; then
  # Latest signed release (prebuilt: no build on the Pi). Its postinst runs install.sh, which keeps this .env.
  install -d -m 755 /opt/allstarvcr
  install -m 600 "$SRC/.env" /opt/allstarvcr/.env
  # The dashboard runs as asterisk and reads this file itself (install.sh also sets this, but on a PC
  # from the allstarVCR USB drive the package is already installed and apt has nothing to do).
  id asterisk >/dev/null 2>&1 && chown asterisk:asterisk /opt/allstarvcr/.env
  # Such a PC may have a package its installer couldn't finish configuring (allstarVCR 1.1.9 tried to
  # start its service there): finish it now that the settings are in place. No-op otherwise.
  DEBIAN_FRONTEND=noninteractive dpkg --configure -a >/dev/null 2>&1 || true
  log "installing allstarVCR from apt.allstarvcr.com"
  DEBIAN_FRONTEND=noninteractive apt-get install -y -q -o Dpkg::Options::=--force-confold allstarvcr || fail "apt-get install allstarvcr failed"
  # Already installed (the allstarVCR USB installer puts it in place): start it with the new settings.
  systemctl try-restart allstarvcr.service >/dev/null 2>&1 || true
else
  # Repository unreachable (or no key on this card): install the copy on the card. The nightly updater
  # switches this install over to the package once the repository answers (see the parked source above).
  log "installing allstarVCR from the card (downloads Node.js and builds the web interface; ~5-10 minutes on a Pi)"
  (cd "$SRC" && YES=1 AUTO_UPDATES="$AV_AUTO_UPDATES" ./install.sh) || fail "install.sh failed"
fi

# The ASL3 image's firewall only allows its own services, so open the dashboard port. The dashboard
# itself still only answers clients on the local network (netguard). The image opens AllStar's
# default port 4569/udp; a node set to another AllStar port (Node Builder) gets that one opened too.
open_ports=("$AV_APP_PORT/tcp")
iax_port=$(awk -F= '/^\[/{s=$0} s=="[general]" && $1 ~ /^[ \t]*bindport[ \t]*$/ {sub(/^[ \t]+/, "", $2); sub(/[ \t;].*/, "", $2); gsub(/[^0-9]/, "", $2); print $2; exit}' /etc/asterisk/iax.conf 2>/dev/null)
[[ -n "$iax_port" && "$iax_port" != 4569 ]] && open_ports+=("$iax_port/udp")
if command -v firewall-cmd >/dev/null && firewall-cmd --state >/dev/null 2>&1; then
  # Active-zone lines look like "allstarlink (default)"; take only the name.
  for z in $({ firewall-cmd --get-active-zones | awk '!/^[[:space:]]/ { print $1 }'; firewall-cmd --get-default-zone; } | sort -u); do
    for p in "${open_ports[@]}"; do firewall-cmd --permanent --zone="$z" --add-port="$p" >/dev/null 2>&1 || true; done
  done
  firewall-cmd --reload >/dev/null 2>&1 || true
  log "opened ${open_ports[*]} in firewalld"
elif command -v ufw >/dev/null && ufw status 2>/dev/null | grep -q 'Status: active'; then
  ufw allow "$AV_APP_PORT/tcp" comment 'allstarVCR dashboard' >/dev/null || true
  [[ ${#open_ports[@]} -gt 1 ]] && { ufw allow "$iax_port/udp" comment 'AllStarLink (IAX)' >/dev/null || true; }
  log "opened ${open_ports[*]} in ufw"
fi
scheme=http; (( tls_ok )) && scheme=https
for _ in $(seq 1 30); do
  curl -fsk --max-time 2 "$scheme://127.0.0.1:$AV_APP_PORT/api/health" >/dev/null && break
  sleep 2
done

# ---------------------------------------------------------------- 44Net Connect (optional)
# A WireGuard tunnel to 44Net Connect for a node behind CGNAT (bin/wg44.sh: checks the config, lets
# only IAX2 in on the tunnel, verifies the node's public address is 44.x, undoes it if not).
# A failure here doesn't stop the setup: the node works without it, and it can be set up again
# from the dashboard (Settings -> 44Net Connect).
wg44_addr=""
if [[ -n "${AV_WG44_CONF:-}" ]]; then
  if [[ -f /etc/wireguard/wg44.conf ]]; then
    log "44Net Connect is already set up"
  else
    log "setting up 44Net Connect (WireGuard)"
    tmpc=$(mktemp) && chmod 600 "$tmpc"
    printf '%s' "$AV_WG44_CONF" | base64 -d >"$tmpc"
    out=$(WG44_STATE=/opt/allstarvcr/data/wg44.json WG44_OWNER=asterisk:asterisk bash "$SRC/bin/wg44.sh" enable "$tmpc" 2>&1)
    rm -f "$tmpc"
    while IFS= read -r line; do log "  $line"; done <<<"$out"
    if [[ "$(tail -n 1 <<<"$out")" == OK* ]]; then
      wg44_addr=$(grep -o '44\.[0-9]*\.[0-9]*\.[0-9]*' <<<"$(tail -n 1 <<<"$out")" | head -n 1)
    else
      log "WARNING: 44Net Connect was not set up (see above). The node works without it; try again from the dashboard: Settings -> 44Net Connect."
    fi
  fi
fi

# ---------------------------------------------------------------- 5. clean up secrets, disable
rm -f "$SRC/.env" "$CONF"
systemctl disable "$UNIT" >/dev/null 2>&1 || true
rm -f "/etc/systemd/system/$UNIT"
systemctl daemon-reload
touch /etc/allstarvcr/firstboot.done
host=$(hostname)
log "DONE. Dashboard: $scheme://$host.local:$AV_APP_PORT  (login: $AV_DASH_USER)"
log "Cockpit: https://$host.local:9090   Allmon3: http://$host.local/allmon3/"
[[ -n "$wg44_addr" ]] && log "44Net Connect: other nodes reach this node at $wg44_addr"
command -v asl-say >/dev/null && asl-say "allstar v c r ready" >/dev/null 2>&1 || true
exit 0

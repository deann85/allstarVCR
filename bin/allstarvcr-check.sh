#!/usr/bin/env bash
# Checks that allstarVCR is installed and working. Read-only: changes nothing.
#
#   sudo bash allstarvcr-check.sh
#
# Finds the install (/opt/allstarvcr, or /opt/asl-dashboard from older versions; or set PREFIX and
# SERVICE), then checks the files, services, the dashboard answering (with its login, including the
# live connection), Asterisk and the AllStarLink node, registration, 44Net / WireGuard, the firewall,
# https, updates, disk, clock and Raspberry Pi power. Passwords are read from .env but never printed.
set -uo pipefail
[[ $EUID -eq 0 ]] || { echo "Run it with sudo: sudo bash $0"; exit 1; }

if [[ -z "${PREFIX:-}" ]]; then
  for p in /opt/allstarvcr /opt/asl-dashboard; do [[ -d "$p/app" ]] && { PREFIX=$p; break; }; done
fi
PREFIX=${PREFIX:-/opt/allstarvcr}
[[ -z "${SERVICE:-}" ]] && { [[ "$PREFIX" == /opt/asl-dashboard ]] && SERVICE=asl-dashboard || SERVICE=allstarvcr; }
ENV="$PREFIX/.env"
NODE="$PREFIX/node/bin/node"; [[ -x "$NODE" ]] || NODE=$(command -v node || true)

n_ok=0; n_warn=0; n_fail=0
ok() { echo "  ok    $*"; n_ok=$((n_ok + 1)); }
warn() { echo "  WARN  $*"; n_warn=$((n_warn + 1)); }
bad() { echo "  FAIL  $*"; n_fail=$((n_fail + 1)); }
hint() { echo "        -> $*"; }
section() { echo; echo "== $*"; }
envval() { [[ -r "$ENV" ]] || return 0; grep -E "^($1)=" "$ENV" | head -1 | cut -d= -f2- | sed -e "s/^[\"']//" -e "s/[\"'][[:space:]]*$//"; }
sec_ago() { echo $(( $(date +%s) - $1 )); }

echo "allstarVCR check on $(hostname) - $(date '+%F %T %Z')"

# ---------------------------------------------------------------- install
section "Install ($PREFIX, service $SERVICE)"
if [[ -f "$PREFIX/app/server.js" ]]; then
  ver=$(grep -m1 '"version"' "$PREFIX/app/package.json" 2>/dev/null | sed -E 's/.*"([0-9][^"]*)".*/\1/')
  ok "app installed, version ${ver:-unknown}"
else
  bad "no app in $PREFIX/app"; hint "install it: see the README (install.sh), or set PREFIX=... if it lives elsewhere"
fi
if [[ -n "$NODE" ]] && "$NODE" -v >/dev/null 2>&1; then ok "Node.js $("$NODE" -v)"; else bad "Node.js not found ($PREFIX/node/bin/node)"; fi
if [[ -f "$ENV" ]]; then
  m=$(stat -c %a "$ENV")
  [[ "$m" == 600 || "$m" == 640 ]] && ok ".env present (mode $m)" || warn ".env is readable by others (mode $m)"
  [[ "$m" == 600 || "$m" == 640 ]] || hint "sudo chmod 600 $ENV"
else
  bad "no settings file $ENV"; hint "run setup.sh, or open the dashboard for the first-run setup"
fi
RUN_USER=$(systemctl show -p User --value "$SERVICE" 2>/dev/null); RUN_USER=${RUN_USER:-asterisk}
if [[ -d "$PREFIX/data" ]]; then
  own=$(stat -c %U "$PREFIX/data")
  [[ "$own" == "$RUN_USER" ]] && ok "data folder owned by $RUN_USER" || bad "data folder owned by $own, the dashboard runs as $RUN_USER"
  [[ "$own" == "$RUN_USER" ]] || hint "sudo chown -R $RUN_USER:$RUN_USER $PREFIX/data"
fi
for s in node-manage.sh update-dashboard.sh wg44.sh asl-regmode.sh; do
  [[ -x "$PREFIX/bin/$s" ]] || warn "helper $s missing (an older install: Settings features that need it stay off)"
done

# ---------------------------------------------------------------- services
section "Services"
if systemctl is-active --quiet "$SERVICE"; then ok "$SERVICE is running (since $(systemctl show -p ActiveEnterTimestamp --value "$SERVICE"))"
else bad "$SERVICE is not running"; hint "sudo systemctl restart $SERVICE; journalctl -u $SERVICE -n 30"; fi
systemctl is-enabled --quiet "$SERVICE" 2>/dev/null && ok "$SERVICE starts at boot" || warn "$SERVICE does not start at boot"
restarts=$(systemctl show -p NRestarts --value "$SERVICE" 2>/dev/null)
[[ "${restarts:-0}" -gt 3 ]] && warn "$SERVICE has restarted $restarts times (crashing?)" && hint "journalctl -u $SERVICE -n 50"
for u in "$SERVICE-node.path" "$SERVICE-update.path"; do
  [[ -f "/etc/systemd/system/$u" ]] || continue
  systemctl is-active --quiet "$u" && ok "$u active" || bad "$u not active (Settings changes / Update now won't work)"
  systemctl is-active --quiet "$u" || hint "sudo systemctl enable --now $u"
done
if [[ -f "/etc/systemd/system/$SERVICE-update.timer" ]]; then
  systemctl is-active --quiet "$SERVICE-update.timer" && ok "nightly updates on (next: $(systemctl show -p NextElapseUSecRealtime --value "$SERVICE-update.timer" 2>/dev/null))" || warn "nightly updates are off"
fi
if [[ -f /etc/apt/sources.list.d/allstarvcr.sources ]]; then ok "allstarVCR updates come from the apt repository"
elif [[ -f /etc/allstarvcr/allstarvcr.sources ]]; then ok "allstarVCR repository not reachable yet: updates switch to it automatically once it is"
else warn "no allstarVCR apt source (updates only cover Node.js and npm packages)"; fi
if [[ -r "$PREFIX/data/update-status.json" && -n "$NODE" ]]; then
  "$NODE" -e '
    const s = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    console.log(`${s.result || "?"}|${(s.lastRun || "").slice(0, 16).replace("T", " ")}|${(s.message || "").slice(0, 120)}`);' "$PREFIX/data/update-status.json" 2>/dev/null |
    while IFS='|' read -r res at msg; do
      case "$res" in
        ok | updated | skipped) ok "last update ($at UTC): $msg" ;;
        rolled-back) warn "last update ($at UTC) was rolled back: $msg" ;;
        *) warn "last update ($at UTC): $res: $msg" ;;
      esac
    done
fi

# ---------------------------------------------------------------- dashboard answering
section "Dashboard"
PORT=$(envval 'APP_PORT|PORT' | tr -d ' '); PORT=${PORT:-8080}
CERT=$(envval TLS_CERT_FILE); KEY=$(envval TLS_KEY_FILE)
SCHEME=http; [[ -n "$CERT" && -n "$KEY" ]] && SCHEME=https
U=$(envval 'DASHBOARD_ADMIN_USER|WEB_USER'); W=$(envval 'DASHBOARD_ADMIN_PASSWORD|WEB_PASSWORD')
if ss -ltn "( sport = :$PORT )" 2>/dev/null | grep -q LISTEN; then ok "listening on port $PORT ($SCHEME)"; else bad "nothing listening on port $PORT"; fi
h=$(curl -sk --max-time 5 "$SCHEME://127.0.0.1:$PORT/api/health" 2>/dev/null)
case "$h" in
  *'"ok":true'*'"ami":true'*) ok "dashboard answers, connected to Asterisk (AMI)" ;;
  *'"ok":true'*) bad "dashboard answers but is NOT connected to Asterisk (AMI)"; hint "check AMI_USERNAME/AMI_PASSWORD in $ENV against /etc/asterisk/manager.conf" ;;
  *) bad "dashboard does not answer on $SCHEME://127.0.0.1:$PORT/api/health"; hint "journalctl -u $SERVICE -n 30" ;;
esac
if [[ -z "$U$W" ]]; then
  warn "no dashboard login set: anyone who can open the page can key the transmitter"; hint "set DASHBOARD_ADMIN_USER / DASHBOARD_ADMIN_PASSWORD in $ENV"
fi
code=$(curl -sk -o /dev/null -w '%{http_code}' --max-time 5 ${U:+-u "$U:$W"} "$SCHEME://127.0.0.1:$PORT/api/config")
[[ "$code" == 200 ]] && ok "login works (api/config 200)" || bad "api/config answered $code with the login from .env"
ws=$(curl -sk -o /dev/null -w '%{http_code}' --max-time 3 --http1.1 ${U:+-u "$U:$W"} -H 'Connection: Upgrade' -H 'Upgrade: websocket' \
  -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' -H "Origin: $SCHEME://127.0.0.1:$PORT" "$SCHEME://127.0.0.1:$PORT/ws")
[[ "$ws" == 101 ]] && ok "live connection (WebSocket) works" || bad "live connection (WebSocket) answered $ws instead of 101 (the page would keep spinning)"
[[ "$ws" == 403 ]] && hint "refused by the origin check: see the [guard] line in journalctl -u $SERVICE"
if [[ "$(envval ALLOW_PUBLIC_DASHBOARD)" == true ]]; then
  warn "ALLOW_PUBLIC_DASHBOARD=true: the dashboard answers on public addresses (e.g. 44Net) to anyone$([[ $SCHEME == http ]] && echo ', and the password travels unencrypted')"
  hint "safer: ALLOW_PUBLIC_DASHBOARD=false and DASHBOARD_ALLOW_IPS=<your own address>"
fi
if [[ "$SCHEME" == https ]]; then
  if sudo -u "$RUN_USER" test -r "$KEY" 2>/dev/null; then ok "https key readable by $RUN_USER"; else bad "$RUN_USER can't read $KEY (dashboard falls back to http)"; fi
  if openssl x509 -in "$CERT" -noout -checkend $((30 * 86400)) >/dev/null 2>&1; then ok "https certificate valid until $(openssl x509 -in "$CERT" -noout -enddate | cut -d= -f2)"
  else warn "https certificate expires within 30 days or is unreadable ($CERT)"; fi
fi

# ---------------------------------------------------------------- Asterisk / AllStarLink
section "Asterisk and AllStarLink"
if systemctl is-active --quiet asterisk; then ok "Asterisk running"; else bad "Asterisk is not running"; hint "sudo systemctl restart asterisk"; fi
NODEN=$(envval NODE_NUMBER | tr -d ' ')
if command -v asterisk >/dev/null && systemctl is-active --quiet asterisk; then
  local_nodes=$(asterisk -rx 'rpt localnodes' 2>/dev/null | grep -E '^[0-9]+$' | tr '\n' ' ')
  if [[ -n "$NODEN" && " $local_nodes " == *" $NODEN "* ]]; then ok "node $NODEN is running in Asterisk (local nodes: ${local_nodes% })"
  else bad "node ${NODEN:-?} (NODE_NUMBER) is not among Asterisk's nodes (${local_nodes:-none})"; hint "sudo asl-menu, or fix NODE_NUMBER in $ENV"; fi
  mode=http; [[ -x "$PREFIX/bin/asl-regmode.sh" ]] && mode=$(bash "$PREFIX/bin/asl-regmode.sh" status 2>/dev/null || echo http)
  if [[ "$mode" == iax ]]; then
    reg=$(asterisk -rx 'iax2 show registry' 2>/dev/null | awk 'NR > 1 && $3 ~ /^[0-9]+$/ {print $3 ": " $NF " (seen as " $4 ")"}')
  else
    reg=$(asterisk -rx 'rpt show registrations' 2>/dev/null | awk '/Registered|Request|Unreg|Rejected|Fail/ && !/registrations/' | sed 's/  */ /g' | head -5)
  fi
  if [[ -z "$reg" ]]; then warn "no AllStarLink registration found ($mode)"; hint "private nodes (1000-1999) don't register; otherwise check the node password (sudo asl-menu)"
  elif grep -qiE 'unreg|reject|fail|request sent|timeout' <<<"$reg" && ! grep -q 'Registered' <<<"$reg"; then
    bad "AllStarLink registration ($mode) is not succeeding:"; sed 's/^/          /' <<<"$reg"
    hint "wrong node password, or on T-Mobile / CGNAT try Settings > AllStarLink registration > IAX"
  else ok "registered with AllStarLink over ${mode^^}"; sed 's/^/          /' <<<"$reg"; fi
fi

# ---------------------------------------------------------------- network
section "Network"
myip=$(curl -4 -fsS --max-time 8 https://www.allstarlink.org/myip.php 2>/dev/null | tr -d '[:space:]')
[[ -n "$myip" ]] && ok "internet works; AllStarLink sees this node at $myip" || bad "can't reach allstarlink.org (no internet?)"
for ifc in $(ip -o link show type wireguard 2>/dev/null | awk -F': ' '{print $2}'); do
  a=$(ip -4 -o addr show dev "$ifc" | awk '{print $4}' | head -1)
  t=$(wg show "$ifc" latest-handshakes 2>/dev/null | awk '{print $2; exit}')
  if [[ -n "$t" && "$t" != 0 && $(sec_ago "$t") -lt 300 ]]; then ok "WireGuard $ifc up ($a), last handshake $(sec_ago "$t") s ago"
  else bad "WireGuard $ifc ($a) has no recent handshake (tunnel down?)"; hint "sudo systemctl restart wg-quick@$ifc; journalctl -u wg-quick@$ifc"; fi
  if [[ "$a" == 44.* && -n "$myip" && "$myip" != "${a%/*}" ]]; then warn "the 44Net tunnel is up, but the internet sees $myip, not ${a%/*}"; fi
  # Full-size packets must get through, or pages and SSH stall while small things still work.
  mtu=$(cat "/sys/class/net/$ifc/mtu" 2>/dev/null)
  for tgt in 1.1.1.1 8.8.8.8; do
    ping -c 1 -W 2 -I "$ifc" "$tgt" >/dev/null 2>&1 || continue
    if ping -c 2 -W 2 -I "$ifc" -M do -s $(( mtu - 28 )) "$tgt" >/dev/null 2>&1; then ok "$ifc: full-size packets ($mtu bytes) get through"
    else
      bad "$ifc: packets of $mtu bytes (its MTU) don't get through: pages and SSH over it will stall"
      if [[ -x "$PREFIX/bin/wg44.sh" ]]; then hint "sudo WG44_IF=$ifc bash $PREFIX/bin/wg44.sh mtu   (measures and fixes it, no restart)"
      else hint "sudo ip link set dev $ifc mtu 1320   (and MTU = 1320 under [Interface] in /etc/wireguard/$ifc.conf)"; fi
    fi
    break
  done
done
if command -v firewall-cmd >/dev/null && firewall-cmd --state >/dev/null 2>&1; then
  lan=$(ip route show default 2>/dev/null | awk '/default/ && $5 !~ /^wg/ {print $5; exit}')
  z=$(firewall-cmd --get-zone-of-interface="$lan" 2>/dev/null || firewall-cmd --get-default-zone)
  if firewall-cmd --zone="$z" --query-port="$PORT/tcp" >/dev/null 2>&1; then
    ok "firewall: port $PORT open on the local network ($lan, zone $z)"
    firewall-cmd --permanent --zone="$z" --query-port="$PORT/tcp" >/dev/null 2>&1 || { warn "port $PORT is open only until the next firewall reload (not saved)"; hint "sudo firewall-cmd --permanent --zone=$z --add-port=$PORT/tcp"; }
  else bad "firewall: port $PORT is closed on the local network ($lan, zone $z)"; hint "sudo firewall-cmd --permanent --zone=$z --add-port=$PORT/tcp && sudo firewall-cmd --reload"; fi
  for wz in $(firewall-cmd --get-active-zones | awk '!/^ / {print $1}'); do
    ifs=$(firewall-cmd --zone="$wz" --list-interfaces)
    [[ " $ifs " == *" wg"* ]] && echo "        (zone $wz on $ifs: services $(firewall-cmd --zone="$wz" --list-services), ports $(firewall-cmd --zone="$wz" --list-ports))"
  done
elif command -v ufw >/dev/null && ufw status 2>/dev/null | grep -q 'Status: active'; then
  ufw status | grep -qE "^$PORT(/tcp)? .*ALLOW" && ok "firewall (ufw): port $PORT allowed" || warn "firewall (ufw): no rule for port $PORT"
else
  ok "no host firewall active (firewalld/ufw)"
fi

# ---------------------------------------------------------------- system
section "System"
free=$(df -Pm "$PREFIX" | awk 'NR == 2 {print $4}')
[[ "${free:-0}" -gt 1024 ]] && ok "disk: $((free / 1024)) GB free" || warn "disk: only ${free:-?} MB free (recordings need space)"
if timedatectl show -p NTPSynchronized --value 2>/dev/null | grep -q yes; then ok "clock synchronized ($(date +%Z))"; else warn "clock not synchronized (schedules may run at the wrong time)"; fi
tz=$(envval TIMEZONE); [[ -n "$tz" ]] && ok "dashboard time zone $tz"
if command -v vcgencmd >/dev/null; then
  th=$(vcgencmd get_throttled 2>/dev/null | cut -d= -f2)
  case "$th" in
    0x0) ok "Raspberry Pi power OK (no under-voltage since boot)" ;;
    "") ;;
    *) v=$((th)); if (( v & 0x1 )); then bad "Raspberry Pi under-voltage NOW ($th)"; elif (( v & 0x10000 )); then warn "Raspberry Pi had under-voltage since boot ($th)"; else warn "Raspberry Pi throttled ($th)"; fi
       hint "use the official 5.1 V power supply and a short, thick cable" ;;
  esac
fi

echo
echo "Result: $n_ok ok, $n_warn warning(s), $n_fail problem(s)"
exit $(( n_fail > 0 ))

#!/usr/bin/env bash
# 44Net Connect (ARDC / AMPRNet) WireGuard tunnel for a node behind CGNAT: the node gets a public
# 44.x.x.x address through the tunnel, so other AllStar nodes can connect to it. Follows the
# AllStarLink guide (allstarlink.github.io/adv-topics/44net-connect): the full tunnel as the 44Net
# Connect portal gives it, and a firewall zone that lets only IAX2 (AllStarLink) in on the tunnel.
#
#   wg44.sh check FILE     check a config from the portal (private key filled in); prints the cleaned
#                          config on stdout
#   wg44.sh enable FILE    install WireGuard, firewall the tunnel, start it and verify that the node's
#                          public address is now 44.x.x.x. Anything that fails is undone.
#   wg44.sh disable        stop and remove the tunnel
#   wg44.sh mtu            measure what fits through a running tunnel and lower its MTU if needed,
#                          without restarting it (safe over SSH through the tunnel). WG44_IF=wg0 for a
#                          tunnel set up by hand.
#
# MTU: the portal's config usually says MTU = 1380, but what fits depends on the connection under the
# tunnel (mobile / T-Mobile connections lose more to their own headers). Packets that are too big are
# often dropped silently: small things work, but pages and SSH output stall. So enable measures the
# largest packet that gets through ("don't fragment" pings through the tunnel) and sets the MTU a
# little below it.
#
# The last line printed is "OK <message>" or "FAIL <message>". enable/disable need root.
# Used by deploy/pi-firstboot.sh (Windows Node Builder) and bin/node-manage.sh (Settings page).
#
# Safety: wg-quick runs PostUp/PreUp/... lines as root, so the pasted config is never used as is.
# Only known settings with checked values are kept (DNS is dropped: the node keeps using the
# network's DNS, so resolvconf isn't needed); anything else is refused.
#
# Environment: WG44_IF (interface, default wg44), WG44_STATE (JSON status file for the dashboard,
# no secrets), WG44_OWNER (user:group for that file), WG44_NO_VERIFY=1 (tests: skip the online check).
set -uo pipefail
IF=${WG44_IF:-wg44}
WGDIR=${WG44_DIR:-/etc/wireguard}
CONF="$WGDIR/$IF.conf"
NFT_FILE="$WGDIR/$IF-firewall.nft"
NFT_TABLE=allstarvcr_$IF
ZONE=44NetConnect
STATE=${WG44_STATE:-}

ok() { echo "OK $*"; exit 0; }
fail() { echo "FAIL $*"; exit 1; }
log() { echo "[wg44] $*" >&2; }

# ---------------------------------------------------------------- config check (no root needed)
# stdin: the portal's config. stdout: the cleaned config. Errors on stderr, exit 1.
clean_config() {
  awk '
    function err(m) { print m > "/dev/stderr"; bad = 1 }
    function trim(s) { sub(/^[ \t]+/, "", s); sub(/[ \t]+$/, "", s); return s }
    # A WireGuard key: 44 characters of base64 ending in "=" (no {n} repeats: old mawk lacks them).
    function wgkey(v) { return length(v) == 44 && v ~ /^[A-Za-z0-9+\/]+=$/ }
    function cidrs(v,   n, a, i, x) {
      n = split(v, a, ",")
      for (i = 1; i <= n; i++) {
        x = trim(a[i])
        if (x !~ /^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+\/[0-9]+$/ && x !~ /^[0-9a-fA-F:]+\/[0-9]+$/) return 0
      }
      return n > 0
    }
    BEGIN { sec = ""; ni = 0; np = 0 }
    { sub(/\r$/, "") }
    /^[ \t]*([#;].*)?$/ { next }
    /^[ \t]*\[[A-Za-z]+\][ \t]*$/ {
      s = tolower(trim($0))
      if (s == "[interface]") { sec = "i"; ni++ }
      else if (s == "[peer]") { sec = "p"; np++ }
      else { err("Unknown section " trim($0)); sec = "x" }
      next
    }
    {
      i = index($0, "=")
      if (!i) { err("Not a setting: " substr(trim($0), 1, 40)); next }
      k = tolower(trim(substr($0, 1, i - 1))); v = trim(substr($0, i + 1))
      if (v ~ /[^][A-Za-z0-9+\/=.,: _-]/) { err("Unexpected characters in " k); next }
      if (sec == "i") {
        if (k == "privatekey") { if (v ~ /REPLACE|YOUR/) err("The private key is still the placeholder: paste your private key"); else if (!wgkey(v)) err("PrivateKey is not a WireGuard key"); else pk = v }
        else if (k == "address") { if (!cidrs(v)) err("Address is not a list of addresses"); else addr = v }
        else if (k == "dns") { }   # dropped on purpose (see the top of wg44.sh)
        else if (k == "mtu") { if (v !~ /^[0-9]+$/ || v < 1280 || v > 1500) err("MTU should be 1280-1500"); else mtu = v }
        else if (k == "listenport") { if (v !~ /^[0-9]+$/ || v > 65535) err("ListenPort is not a port"); else lport = v }
        else err("Setting " trim(substr($0, 1, i - 1)) " is not allowed here (use the config exactly as the 44Net Connect portal gives it)")
      } else if (sec == "p") {
        if (k == "publickey") { if (!wgkey(v)) err("PublicKey is not a WireGuard key"); else pub = v }
        else if (k == "presharedkey") { if (!wgkey(v)) err("PresharedKey is not a WireGuard key"); else psk = v }
        else if (k == "endpoint") { if (v !~ /^([A-Za-z0-9.-]+|\[[0-9a-fA-F:]+\]):[0-9]+$/) err("Endpoint should be host:port"); else ep = v }
        else if (k == "allowedips") { if (!cidrs(v)) err("AllowedIPs is not a list of addresses"); else aips = v }
        else if (k == "persistentkeepalive") { if (v !~ /^[0-9]+$/ || v > 3600) err("PersistentKeepalive should be seconds"); else ka = v }
        else err("Setting " trim(substr($0, 1, i - 1)) " is not allowed here (use the config exactly as the 44Net Connect portal gives it)")
      } else err("Settings before [Interface]")
    }
    END {
      if (ni != 1) err("The config needs exactly one [Interface] section")
      if (np != 1) err("The config needs exactly one [Peer] section")
      if (!pk) err("No PrivateKey")
      if (addr !~ /(^|[ ,])44\.[0-9]+\.[0-9]+\.[0-9]+\//) err("Address has no 44.x.x.x address: is this a 44Net Connect config?")
      if (!pub) err("No PublicKey in [Peer]")
      if (!ep) err("No Endpoint in [Peer]")
      if (!aips) err("No AllowedIPs in [Peer]")
      if (bad) exit 1
      print "[Interface]"; print "PrivateKey = " pk; print "Address = " addr
      if (mtu) print "MTU = " mtu
      if (lport) print "ListenPort = " lport
      print ""; print "[Peer]"; print "PublicKey = " pub
      if (psk) print "PresharedKey = " psk
      print "Endpoint = " ep; print "AllowedIPs = " aips
      print "PersistentKeepalive = " (ka ? ka : 25)
    }'
}

address4() { sed -n 's/^Address = //p' "$1" | tr ',' '\n' | tr -d ' ' | grep -m1 '^44\.' | cut -d/ -f1; }

write_state() { # enabled address message
  [[ -n "$STATE" ]] || return 0
  printf '{"enabled":%s,"interface":"%s","address":"%s","message":"%s","at":"%s"}\n' \
    "$1" "$IF" "$2" "${3//\"/\'}" "$(date -u +%FT%TZ)" >"$STATE.tmp" && mv -f "$STATE.tmp" "$STATE"
  [[ -n "${WG44_OWNER:-}" ]] && chown "$WG44_OWNER" "$STATE" 2>/dev/null
  return 0
}

iax_port() {
  local p
  p=$(awk -F= '/^\[/{s=$0} s=="[general]" && $1 ~ /^[ \t]*bindport[ \t]*$/ {sub(/^[ \t]+/, "", $2); sub(/[ \t;].*/, "", $2); gsub(/[^0-9]/, "", $2); print $2; exit}' /etc/asterisk/iax.conf 2>/dev/null)
  echo "${p:-4569}"
}

have_firewalld() { command -v firewall-cmd >/dev/null && firewall-cmd --state >/dev/null 2>&1; }

firewall_on() { # Only IAX2 comes in on the tunnel.
  local port; port=$(iax_port)
  if have_firewalld; then
    firewall-cmd --permanent --get-zones | tr ' ' '\n' | grep -qx "$ZONE" || { firewall-cmd --permanent --new-zone="$ZONE" >/dev/null && firewall-cmd --reload >/dev/null; }
    if firewall-cmd --get-services | tr ' ' '\n' | grep -qx iax2 && (( port >= 4560 && port <= 4580 )); then
      firewall-cmd --permanent --zone="$ZONE" --add-service=iax2 >/dev/null
    else
      firewall-cmd --permanent --zone="$ZONE" --add-port="$port/udp" >/dev/null
    fi
    firewall-cmd --permanent --zone="$ZONE" --change-interface="$IF" >/dev/null 2>&1 || firewall-cmd --permanent --zone="$ZONE" --add-interface="$IF" >/dev/null
    firewall-cmd --reload >/dev/null || return 1
    log "firewalld zone $ZONE: only IAX2 (UDP $port) allowed in on $IF"
    FW=firewalld
  elif command -v nft >/dev/null; then
    cat >"$NFT_FILE" <<EOF
# Written by allstarVCR: only IAX2 (AllStarLink) comes in on the 44Net tunnel $IF.
table inet $NFT_TABLE {}
delete table inet $NFT_TABLE
table inet $NFT_TABLE {
  chain input {
    type filter hook input priority -10; policy accept;
    iifname "$IF" ct state established,related accept
    iifname "$IF" udp dport $port accept
    iifname "$IF" drop
  }
}
EOF
    chmod 600 "$NFT_FILE"
    log "nftables table $NFT_TABLE: only IAX2 (UDP $port) allowed in on $IF"
    FW=nft
  else
    return 2
  fi
}

firewall_off() {
  if have_firewalld; then
    firewall-cmd --permanent --zone="$ZONE" --remove-interface="$IF" >/dev/null 2>&1
    firewall-cmd --reload >/dev/null 2>&1
  fi
  command -v nft >/dev/null && nft delete table inet "$NFT_TABLE" 2>/dev/null
  rm -f "$NFT_FILE"
}

tunnel_off() {
  systemctl disable --now "wg-quick@$IF" >/dev/null 2>&1
  ip link del "$IF" 2>/dev/null
  return 0
}

# ---------------------------------------------------------------- MTU
MTU_TARGETS=${WG44_MTU_TARGETS:-"1.1.1.1 8.8.8.8 9.9.9.9"}
SYSNET=${WG44_SYSNET:-/sys/class/net}
MTU_MARGIN=32

# Does a packet of $1 bytes (IP + ICMP headers included) get through $IF to $target unfragmented?
fits() { ping -c 2 -W 2 -I "$IF" -M do -s $(( $1 - 28 )) "$target" >/dev/null 2>&1; }

# Prints the largest packet size that gets through the tunnel (bytes), or nothing if no test host
# answers through it at all (then the MTU is left alone).
probe_mtu() {
  local cur lo hi mid
  target=""
  for t in $MTU_TARGETS; do
    target=$t
    fits 128 && break
    target=""
  done
  [[ -n "$target" ]] || return 0
  cur=$(cat "$SYSNET/$IF/mtu" 2>/dev/null || echo 1420)
  if fits "$cur"; then echo "$cur"; return 0; fi
  lo=576; hi=$cur
  fits 1280 && lo=1280
  while (( hi - lo > 4 )); do
    mid=$(( (lo + hi) / 2 ))
    if fits "$mid"; then lo=$mid; else hi=$mid; fi
  done
  echo "$lo"
}

# Measures and, when packets of the current size don't get through, lowers the MTU: live (no restart)
# and in the config file. Prints what it did.
tune_mtu() {
  local cur big new
  cur=$(cat "$SYSNET/$IF/mtu" 2>/dev/null) || { echo "no interface $IF"; return 1; }
  big=$(probe_mtu)
  if [[ -z "$big" ]]; then echo "MTU $cur kept (no test host answered through the tunnel)"; return 0; fi
  if (( big >= cur )); then echo "MTU $cur fits through the tunnel"; return 0; fi
  new=$(( big - MTU_MARGIN )); (( new < 1280 )) && new=1280
  ip link set dev "$IF" mtu "$new" || { echo "could not set MTU $new"; return 1; }
  if [[ -f "$CONF" ]]; then
    if grep -qiE '^[[:space:]]*MTU[[:space:]]*=' "$CONF"; then sed -i -E "s/^[[:space:]]*MTU[[:space:]]*=.*/MTU = $new/I" "$CONF"
    else sed -i "/^\[Interface\]/a MTU = $new" "$CONF"; fi
  fi
  if (( big < 1280 )); then
    echo "MTU lowered from $cur to $new (the minimum), but this connection only carries ${big}-byte packets: expect stalls; a different internet connection may be needed"
  else
    echo "MTU lowered from $cur to $new: bigger packets (over about $big bytes) don't get through this connection"
  fi
}

# ---------------------------------------------------------------- commands
cmd=${1:-}
case "$cmd" in
  check)
    [[ -r "${2:-}" ]] || fail "usage: wg44.sh check FILE"
    clean_config <"$2" || exit 1
    ;;

  enable)
    [[ $EUID -eq 0 ]] || fail "run as root"
    [[ -r "${2:-}" ]] || fail "usage: wg44.sh enable FILE"
    errs=$(mktemp); new=$(mktemp)
    trap 'rm -f "$errs" "$new"' EXIT
    chmod 600 "$new"
    if ! clean_config <"$2" >"$new" 2>"$errs"; then
      fail "$(head -n 3 "$errs" | paste -sd ';' | sed 's/;/; /g')"
    fi
    addr=$(address4 "$new")
    # Someone set it up by hand already (e.g. wg0 from the AllStarLink guide): don't add a second one.
    for f in "$WGDIR"/*.conf; do
      [[ -e "$f" && "$f" != "$CONF" ]] || continue
      grep -Eq '^[[:space:]]*Address[[:space:]]*=.*(^|[ ,=])44\.' "$f" &&
        fail "A 44Net tunnel is already set up by hand ($f). Remove it first: sudo systemctl disable --now wg-quick@$(basename "$f" .conf)"
    done
    if ! command -v wg-quick >/dev/null; then
      log "installing WireGuard"
      DEBIAN_FRONTEND=noninteractive apt-get install -y -q -o DPkg::Lock::Timeout=600 wireguard-tools >/dev/null 2>&1 ||
        { apt-get update -q -o DPkg::Lock::Timeout=600 >/dev/null 2>&1; DEBIAN_FRONTEND=noninteractive apt-get install -y -q -o DPkg::Lock::Timeout=600 wireguard-tools >/dev/null 2>&1; } ||
        fail "Could not install WireGuard (apt-get install wireguard-tools)"
    fi
    install -d -m 700 "$WGDIR"
    # Replacing a working tunnel: keep the old config until the new one is proven.
    prev=""
    if [[ -f "$CONF" ]]; then prev="$CONF.prev"; cp -p "$CONF" "$prev"; fi
    tunnel_off
    FW=""
    firewall_on; rc=$?
    if (( rc == 2 )); then fail "No firewall to protect the public 44Net address (install firewalld, as on the ASL3 appliance)"; fi
    (( rc == 0 )) || fail "Could not set up the firewall for the tunnel"
    install -m 600 "$new" "$CONF"
    if [[ "$FW" == nft ]]; then
      printf '\n# allstarVCR firewall (only IAX2 in on this tunnel)\n' >>"$CONF"
      sed -i "/^\[Interface\]/a PostUp = nft -f $NFT_FILE\nPostDown = nft delete table inet $NFT_TABLE" "$CONF"
    fi
    undo() { # put back what was there before, then fail with $1
      tunnel_off
      if [[ -n "$prev" ]]; then
        mv -f "$prev" "$CONF"
        systemctl enable --now "wg-quick@$IF" >/dev/null 2>&1
        fail "$1 The previous tunnel was put back."
      fi
      rm -f "$CONF"; firewall_off
      write_state false "" "$1"
      fail "$1 Nothing was changed."
    }
    log "starting the tunnel ($addr)"
    systemctl enable --now "wg-quick@$IF" >/dev/null 2>&1 || undo "The tunnel did not start (journalctl -u wg-quick@$IF)."
    if [[ "${WG44_NO_VERIFY:-}" != 1 ]]; then
      shake=0
      for _ in $(seq 1 30); do
        t=$(wg show "$IF" latest-handshakes 2>/dev/null | awk '{print $2; exit}')
        [[ -n "$t" && "$t" != 0 ]] && { shake=1; break; }
        sleep 1
      done
      (( shake )) || undo "No answer from the 44Net Connect server in 30 s (check the config, or that UDP to its Endpoint isn't blocked)."
      log "$(tune_mtu)"
      seen=""
      for _ in 1 2 3; do
        seen=$(curl -4 -fsS --max-time 10 https://www.allstarlink.org/myip.php 2>/dev/null | tr -d '[:space:]')
        [[ -n "$seen" ]] && break
        sleep 3
      done
      [[ "$seen" == 44.* ]] || undo "The tunnel is up, but the internet still sees this node as ${seen:-(no answer)} instead of 44.x.x.x."
    fi
    rm -f "$prev"
    write_state true "$addr" "Tunnel up"
    ok "44Net Connect is on: this node is reachable at $addr. AllStarLink picks up the new address at its next registration (within about 3 minutes)."
    ;;

  mtu)
    [[ $EUID -eq 0 || -n "${WG44_TEST:-}" ]] || fail "run as root"
    [[ -e "$SYSNET/$IF" ]] || fail "No tunnel $IF is running (WG44_IF=wg0 for a tunnel set up by hand)."
    msg=$(tune_mtu) && ok "$msg" || fail "$msg"
    ;;

  disable)
    [[ $EUID -eq 0 ]] || fail "run as root"
    tunnel_off
    rm -f "$CONF" "$CONF.prev"
    firewall_off
    write_state false "" "Turned off"
    ok "44Net Connect is off: the node uses your internet connection directly again."
    ;;

  *)
    sed -n '2,24p' "$0"
    exit 1
    ;;
esac

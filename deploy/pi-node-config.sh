#!/bin/bash
# Configures a FRESH AllStarLink 3 node without the interactive menu, using ASL's own node-setup
# functions (the same code "sudo asl-menu" -> Node Settings runs), so whatever ASL version is
# installed applies the changes its own way. Run as root at first boot by pi-firstboot.sh.
#
# Input (environment):
#   NODE_NUMBER     4-6 digits (1000-1999 = private, not registered)
#   NODE_PASSWORD   from the AllStarLink portal (registered nodes only)
#   CALLSIGN        station callsign (used for the node's ID)
#   NODE_TYPE       hotspot | hotspot-quiet | repeater | hub
#   AMI_SECRET      new AMI secret for [admin] in manager.conf (letters, digits, _ -; 12+)
#   IAX_PORT        optional: the node's AllStar (IAX) UDP port, 1024-65535 (default 4569)
# Testing overrides: NODE_SETUP (path), CONFIG_DIR, DESTDIR, ASTERISK_BIN.
#
# Only acts on the untouched [1999] template node; an already configured node is left alone.
# Exit: 0 configured, 3 already configured (nothing changed), 2 unusable node-setup, 1 bad input.
set -uo pipefail

NODE_SETUP=${NODE_SETUP:-/usr/bin/node-setup}
log() { echo "[node-config] $*"; }
die() { log "ERROR: $*"; exit "${2:-1}"; }

[[ "${NODE_NUMBER:-}" =~ ^[0-9]{4,6}$ ]] || die "NODE_NUMBER must be 4-6 digits"
if (( NODE_NUMBER < 1000 )); then die "node numbers start at 1000"; fi
if (( NODE_NUMBER >= 2000 )); then
  [[ "$NODE_NUMBER" != 1* ]] || die "registered node numbers cannot start with 1"
  [[ "${NODE_PASSWORD:-}" =~ ^[0-9a-zA-Z_-]{6,}$ ]] || die "NODE_PASSWORD: letters, digits, _ or -, 6+ characters"
fi
[[ "${CALLSIGN:-}" =~ ^[A-Za-z0-9]{3,}$ ]] || die "CALLSIGN: letters and digits, 3+ characters"
[[ -z "${AMI_SECRET:-}" || "$AMI_SECRET" =~ ^[0-9a-zA-Z_-]{12,}$ ]] || die "AMI_SECRET: letters, digits, _ or -, 12+ characters"
# A bad port must not stop the node from being configured: keep AllStarLink's default instead.
if [[ -n "${IAX_PORT:-}" ]] && ! [[ "$IAX_PORT" =~ ^[1-9][0-9]{3,4}$ && "$IAX_PORT" -ge 1024 && "$IAX_PORT" -le 65535 ]]; then
  log "WARNING: IAX_PORT '$IAX_PORT' is not a UDP port from 1024 to 65535; keeping the default"
  IAX_PORT=""
fi
case "${NODE_TYPE:-hotspot}" in
  hotspot) want_iface="" want_duplex=1 ;;      # ASL menu: "Half-duplex node (Hotspot) with telemetry tones"
  hotspot-quiet) want_iface="" want_duplex=0 ;;  # "... with no telemetry tones"
  repeater) want_iface="" want_duplex=2 ;;     # "Full-duplex node (Repeater or Hotspot)"
  hub) want_iface="Pseudo" want_duplex=2 ;;    # "HUB node w/no radio interface"
  *) die "NODE_TYPE must be hotspot, hotspot-quiet, repeater or hub" ;;
esac

# ---- load node-setup's functions without starting its menu (everything above the argument loop)
[[ -r "$NODE_SETUP" ]] || die "$NODE_SETUP not found (is this an ASL3 image?)" 2
grep -q '^while \[\[ \$# -gt 0 \]\]; do$' "$NODE_SETUP" || die "unexpected node-setup layout; configure with: sudo asl-menu" 2
_saved_config_dir=${CONFIG_DIR:-}
# node-setup is written for plain bash and reads variables it never sets (e.g. DESTDIR), so turn
# off -u for it and for its functions below; our own inputs were validated above.
DESTDIR=${DESTDIR:-}
set +u
# shellcheck disable=SC1090
source <(awk '/^while \[\[ \$# -gt 0 \]\]; do$/ { exit } { print }' "$NODE_SETUP")
[[ -n "$_saved_config_dir" ]] && CONFIG_DIR=$_saved_config_dir
[[ -n "${ASTERISK_BIN:-}" ]] && ASTERISK=$ASTERISK_BIN
logfile=${NODE_SETUP_LOG:-/dev/null}
for fn in check_configuration get_node_settings do_node_rename do_node_set_defaults get_ami_settings do_set_ami_secret; do
  declare -F "$fn" >/dev/null || die "node-setup has no $fn(); configure with: sudo asl-menu" 2
done
[[ -f "$CONFIG_DIR/rpt.conf" ]] || die "$CONFIG_DIR/rpt.conf not found" 2

# ---- node (same steps as the menu's first-time path in do_allstar_node_select_menu)
mapfile -t nodes < <(grep '^\[[0-9][0-9]*]' "$CONFIG_DIR/rpt.conf" | sed -e 's/^\[//' -e 's/].*//')
configured=0
if [[ ${#nodes[@]} -eq 1 && "${nodes[0]}" == 1999 ]]; then
  CURRENT_NODE=1999
  get_node_settings
  if [[ "$CURRENT_PASSWORD" == "=Not Set=" && "$CURRENT_CALLSIGN" == "NOTSET" ]]; then
    log "configuring node $NODE_NUMBER ($NODE_TYPE, callsign ${CALLSIGN^^})"
    CURRENT_PASSWORD="=Not Set="
    if (( NODE_NUMBER >= 2000 )); then NEW_PASSWORD=$NODE_PASSWORD; else NEW_PASSWORD=""; fi
    NEW_INTERFACE_TYPE=$want_iface
    NEW_DUPLEX=$want_duplex
    NEW_CALLSIGN=${CALLSIGN^^}
    NEW_LINKTOLINK=${CURRENT_LINKTOLINK:-no}
    NEW_CUSTOMIZATION_SELECTION=""
    if [[ "$NODE_NUMBER" != 1999 ]]; then
      NEW_NODE=$NODE_NUMBER
      do_node_rename
      CURRENT_NODE=$NEW_NODE
      get_node_settings
    fi
    # The menu's own "$ANSWER -ge 2000" check here compares the callsign (its last answer), so in
    # practice it always continues with an empty current password. Match that: do_node_rename has
    # already turned the "1234:abcdef" template into "<node>:", which this fills in.
    CURRENT_PASSWORD=""
    # NEW_DUPLEX is always set, so this also sets the interface (hub) and enables status posting.
    do_node_set_defaults
    # The AllStar (IAX) port, when it is not the default: node-setup's own "IAX port" menu step,
    # which sets bindport in iax.conf and the port in every node's line in rpt.conf.
    if [[ -n "${IAX_PORT:-}" ]]; then
      get_iax_settings
      if [[ "$CURRENT_BINDPORT" != "$IAX_PORT" ]]; then
        if declare -F do_set_iax_bindport >/dev/null; then
          NEW_BINDPORT=$IAX_PORT
          do_set_iax_bindport
          get_iax_settings
        fi
        if [[ "$CURRENT_BINDPORT" == "$IAX_PORT" ]]; then
          log "AllStar (IAX) port set to $IAX_PORT/udp"
        else
          log "WARNING: could not set the AllStar port to $IAX_PORT (still $CURRENT_BINDPORT); change it with: sudo asl-menu"
        fi
      fi
    fi
    configured=1
  else
    log "node 1999 was already edited; leaving the node configuration alone"
  fi
else
  log "node(s) ${nodes[*]:-none} already configured; leaving the node configuration alone"
fi

# ---- AMI secret for the dashboard (also updates Allmon3's copy, as the menu does)
if [[ -n "${AMI_SECRET:-}" ]]; then
  get_ami_settings
  if [[ -n "$CURRENT_AMI_SECRET" && "$CURRENT_AMI_SECRET" != "$AMI_SECRET" ]]; then
    NEW_AMI_SECRET=$AMI_SECRET
    do_set_ami_secret
    log "AMI secret updated"
  fi
fi

if [[ $configured -eq 1 ]]; then exit 0; else exit 3; fi

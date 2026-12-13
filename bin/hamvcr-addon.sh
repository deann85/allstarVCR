#!/usr/bin/env bash
# Settings -> Add-ons -> hamVCR: installs or removes hamVCR (https://hamvcr.com), a listen-only
# recorder for DMR, System Fusion, P25, NXDN, D-STAR and M17, next to allstarVCR. Run as root by
# bin/node-manage.sh (actions hamvcr-install / hamvcr-remove).
#
#   hamvcr-addon.sh install full   hamVCR + DVSwitch (DMR, Fusion, P25, NXDN, D-STAR and M17)
#   hamvcr-addon.sh install m17    hamVCR only (M17, Codec 2)
#   hamvcr-addon.sh remove         removes the package; its recordings and settings stay
#   hamvcr-addon.sh upgrade        the nightly updater: newer hamVCR from its repository, if installed
#
# hamVCR is a separate program (GPL-3.0) installed from its own signed apt repository; this script
# only adds that repository, checking the signing key against the fingerprint pinned below, and
# then runs the package's own "hamvcr-setup" for DVSwitch and the firewall.
#
# Output: progress lines, then "OK <message>" or "FAIL <message>".
# TOKEN_DEST / TOKEN_OWNER (set by node-manage.sh and the updater): where to copy hamVCR's tune API
# token (/etc/hamvcr/api-token) for allstarVCR's digital voice schedules, and who owns the copy (0600).
# Testing overrides: HAMVCR_BASE (repository server), HAMVCR_DEB (install this .deb file instead).
set -uo pipefail

BASE=${HAMVCR_BASE:-https://hamvcr.com}
FPR=1DA25571E190F63E72D8257C8B84479659E58858
KEYRING=/usr/share/keyrings/hamvcr-archive-keyring.gpg
SOURCES=/etc/apt/sources.list.d/hamvcr.sources
export DEBIAN_FRONTEND=noninteractive

say() { echo "[hamvcr-addon] $*"; }
ok() { echo "OK $*"; exit 0; }
fail() { echo "FAIL $*"; exit 1; }
apt_err() { printf '%s' "$1" | grep -E '^E:' | tail -n 1 | cut -c1-200; }
installed() { [[ $(dpkg-query -W -f='${Status}' hamvcr 2>/dev/null) == "install ok installed" ]]; }
[[ $(id -u) -eq 0 ]] || fail "hamvcr-addon.sh must run as root"

add_repo() {
  local tmp got out
  if ! command -v gpg >/dev/null || ! command -v curl >/dev/null; then
    say "installing curl and gnupg"
    apt-get -qq update >/dev/null 2>&1 || true
    out=$(timeout 600 apt-get install -y -q --no-install-recommends ca-certificates curl gnupg 2>&1) ||
      fail "Could not install curl and gnupg: $(apt_err "$out")"
  fi
  tmp=$(mktemp)
  if ! curl -fsSL --max-time 60 "$BASE/hamvcr-archive-keyring.gpg" -o "$tmp"; then
    rm -f "$tmp"
    fail "Could not reach hamvcr.com. Check the node's internet connection and try again."
  fi
  got=$(gpg --show-keys --with-colons "$tmp" 2>/dev/null | awk -F: '$1=="fpr"{print $10; exit}')
  if [[ $got != "$FPR" ]]; then
    rm -f "$tmp"
    fail "hamVCR's signing key did not match the one allstarVCR expects (got ${got:-nothing}). Nothing was installed."
  fi
  install -m 0644 "$tmp" "$KEYRING"
  rm -f "$tmp"
  cat >"$SOURCES" <<SRC
Types: deb
URIs: $BASE/apt
Suites: stable
Components: main
Signed-By: $KEYRING
SRC
}

# Gives allstarVCR hamVCR's tune API token (Scheduler -> Digital voice). hamVCR 0.1.1 and later.
copy_token() {
  [[ -n ${TOKEN_DEST:-} && -s /etc/hamvcr/api-token ]] || return 0
  install -m 0600 -o "${TOKEN_OWNER:-root}" -g "${TOKEN_OWNER:-root}" /etc/hamvcr/api-token "$TOKEN_DEST" 2>/dev/null ||
    install -m 0600 /etc/hamvcr/api-token "$TOKEN_DEST"
}

# Runs one "hamvcr-setup" step; fails with its message.
setup_step() {
  local out last
  out=$(timeout 1500 hamvcr-setup "$@" 2>&1)
  printf '%s\n' "$out" | grep -v '^OK \|^FAIL ' | tail -n 5
  last=$(tail -n 1 <<<"$out")
  case "$last" in
    OK\ *) ;;
    FAIL\ *) fail "${last#FAIL }" ;;
    *) fail "hamvcr-setup $1 stopped unexpectedly: ${last:0:200}" ;;
  esac
}

cmd_install() {
  local mode=${1:-full} out
  [[ $mode == full || $mode == m17 ]] || fail "Unknown hamVCR choice \"$mode\""
  say "adding the hamVCR repository ($BASE/apt)"
  add_repo
  apt-get -qq update >/dev/null 2>&1 || true
  say "installing hamVCR"
  if [[ -n ${HAMVCR_DEB:-} ]]; then
    out=$(timeout 900 apt-get install -y -q "$(readlink -f "$HAMVCR_DEB")" 2>&1)
  else
    out=$(timeout 900 apt-get install -y -q hamvcr 2>&1)
  fi
  # shellcheck disable=SC2181
  [[ $? -eq 0 ]] || fail "Installing hamVCR failed: $(apt_err "$out")"
  command -v hamvcr-setup >/dev/null || fail "This hamVCR version is too old for the add-on. Try again tomorrow, or see hamvcr.com."
  local dvs=""
  if [[ $mode == full ]]; then
    if hamvcr-setup dvswitch-check >/dev/null 2>&1; then
      say "installing DVSwitch (dvswitch.org) for DMR, System Fusion, P25, NXDN and D-STAR"
      setup_step dvswitch
      dvs=" with DMR, System Fusion, P25, NXDN and D-STAR"
    else
      dvs=" for M17 only: DVSwitch has no packages for this system"
    fi
  fi
  setup_step firewall
  copy_token
  local port
  port=$(sed -n 's/.*"httpPort"[^0-9]*\([0-9]*\).*/\1/p' /etc/hamvcr/hamvcr.json 2>/dev/null | head -n 1)
  ok "hamVCR $(dpkg-query -W -f='${Version}' hamvcr) is installed$dvs. Open it on port ${port:-8073} to choose what to record."
}

cmd_remove() {
  local out
  installed || ok "hamVCR is not installed."
  out=$(timeout 600 apt-get remove -y -q hamvcr 2>&1) || fail "Removing hamVCR failed: $(apt_err "$out")"
  # The repository goes too, so nothing from hamvcr.com is updated any more.
  rm -f "$SOURCES" "$KEYRING"
  [[ -n ${TOKEN_DEST:-} ]] && rm -f "$TOKEN_DEST"
  ok "hamVCR is removed. Its recordings are still in /var/lib/hamvcr."
}

cmd_upgrade() {
  local out parts
  installed && [[ -f $SOURCES ]] || ok "hamVCR is not installed from hamvcr.com; nothing to update."
  # Refresh only hamVCR's repository (the OS's own lists are left to unattended-upgrades).
  parts=$(mktemp -d)
  ln -s "$SOURCES" "$parts/"
  if ! apt-get -qq -o Dir::Etc::SourceList=/dev/null -o Dir::Etc::SourceParts="$parts" -o APT::Get::List-Cleanup=0 update >/dev/null 2>&1; then
    rm -rf "$parts"
    fail "Could not check hamvcr.com for updates."
  fi
  rm -rf "$parts"
  out=$(timeout 900 apt-get install -y -q -o Dpkg::Options::=--force-confold --only-upgrade hamvcr 2>&1) ||
    fail "Updating hamVCR failed: $(apt_err "$out")"
  copy_token
  # hamVCR 0.1.2 added D-STAR: give installs that have DVSwitch its D-STAR gateway too.
  if [[ $(dpkg-query -W -f='${Status}' mmdvm-bridge 2>/dev/null) == *'ok installed' ]] && ! [[ -x /usr/bin/ircddbgatewayd ]] &&
    hamvcr-setup dvswitch-check >/dev/null 2>&1; then
    say "adding DVSwitch's D-STAR gateway"
    setup_step dvswitch
  fi
  ok "hamVCR $(dpkg-query -W -f='${Version}' hamvcr) is up to date."
}

case "${1:-}" in
  install) cmd_install "${2:-full}" ;;
  remove) cmd_remove ;;
  upgrade) cmd_upgrade ;;
  *) sed -n '2,15p' "$0"; exit 2 ;;
esac

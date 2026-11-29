#!/usr/bin/env bash
# Integration check for bin/node-manage.sh on a real ASL3 system, WITHOUT touching /etc/asterisk:
# copies the Asterisk config to a temp folder and runs add / remove there with ASL's own node-setup.
# Run as a normal user on the node (no sudo): bash backend/test/node-manage-pi.sh
set -uo pipefail
here=$(cd "$(dirname "$0")/../.." && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/prefix/data" "$tmp/etc"
# ASTERISK_ETC: a copy of an ASL3 /etc/asterisk to use instead (for running this off the node).
src=${ASTERISK_ETC:-/etc/asterisk}
cp -a "$src" "$tmp/etc/asterisk" 2>/dev/null || cp -r "$src" "$tmp/etc/asterisk"
export PREFIX="$tmp/prefix" CONFIG_DIR="$tmp/etc/asterisk" NO_RESTART=1 RUN_USER="$(id -un)"
export NODE_BIN="${NODE_BIN:-$(command -v node)}"
main=$(grep '^\[[0-9][0-9]*]' "$CONFIG_DIR/rpt.conf" | head -1 | sed -e 's/^\[//' -e 's/].*//')
fails=0
check() { if eval "$2"; then echo "ok   - $1"; else echo "FAIL - $1"; fails=$((fails + 1)); fi; }
run() { # run <json>
  printf '%s' "$1" >"$PREFIX/data/node-request.json"
  bash "$here/bin/node-manage.sh" >"$tmp/log" 2>&1
  cat "$PREFIX/data/node-result.json"
}

out=$(run '{"id":"aaaaaaaaaaaa","action":"add","number":"612399","password":"Test1234"}')
echo "$out" | head -3
check "add reports ok" "grep -q '\"ok\": true' <<<\"\$out\""
check "request file was consumed" "[[ ! -e $PREFIX/data/node-request.json ]]"
check "rpt.conf has [612399](node-main)" "grep -q '^\[612399\](node-main)' $CONFIG_DIR/rpt.conf"
check "[nodes] has 612399 = radio@127.0.0.1" "grep -q '^612399 = radio@127.0.0.1' $CONFIG_DIR/rpt.conf"
check "registration line with the password" "grep -q '^register => 612399:Test1234@' $CONFIG_DIR/rpt_http_registrations.conf"
check "pseudo channel (no radio)" "awk '/^\[612399\]/{p=1;next} /^\[/{p=0} p' $CONFIG_DIR/rpt.conf | grep -Eiq '^rxchannel *= *(dahdi|Local)/pseudo'"
check "duplex 2 (hub)" "awk '/^\[612399\]/{p=1;next} /^\[/{p=0} p' $CONFIG_DIR/rpt.conf | grep -Eq '^duplex *= *2'"
check "main node $main untouched" "grep -q '^\[$main\]' $CONFIG_DIR/rpt.conf && diff <(awk '/^\[$main\]/{p=1;next} /^\[/{p=0} p' $src/rpt.conf) <(awk '/^\[$main\]/{p=1;next} /^\[/{p=0} p' $CONFIG_DIR/rpt.conf) >/dev/null"
check "backup made" "ls $PREFIX/backups/asterisk-*.tgz >/dev/null 2>&1"

out=$(run '{"id":"bbbbbbbbbbbb","action":"add","number":"612399","password":"Test1234"}')
check "adding it twice is refused" "grep -q '\"ok\": false' <<<\"\$out\""

out=$(run '{"id":"cccccccccccc","action":"add","number":"612398","password":"bad pw;x"}')
check "a bad password is refused" "grep -q '\"ok\": false' <<<\"\$out\" && ! grep -q '^\[612398\]' $CONFIG_DIR/rpt.conf"

# Nodes on one AllStarLink server share a password: an add without one reuses a registered node's.
out=$(run '{"id":"a1a1a1a1a1a1","action":"add","number":"612400","password":"","sameAs":"612399"}')
check "add reusing node 612399's password reports ok" "grep -q '\"ok\": true' <<<\"\$out\""
check "612400 registers with 612399's password" "grep -q '^register => 612400:Test1234@' $CONFIG_DIR/rpt_http_registrations.conf"

out=$(run '{"id":"dddddddddddd","action":"remove","number":"612399"}')
check "remove reports ok" "grep -q '\"ok\": true' <<<\"\$out\""
check "612399 gone from rpt.conf" "! grep -q '612399' $CONFIG_DIR/rpt.conf"
check "registration gone" "! grep -q '612399' $CONFIG_DIR/rpt_http_registrations.conf"

out=$(run "{\"id\":\"eeeeeeeeeeee\",\"action\":\"remove\",\"number\":\"$main\"}")
check "the main node can't be removed" "grep -q '\"ok\": false' <<<\"\$out\" && grep -q '^\[$main\]' $CONFIG_DIR/rpt.conf"

out=$(run '{"id":"ffffffffffff","action":"add","number":"1501","password":""}')
check "private node 1501 added without a password" "grep -q '\"ok\": true' <<<\"\$out\" && grep -q '^\[1501\](node-main)' $CONFIG_DIR/rpt.conf && ! grep -q '^register => 1501' $CONFIG_DIR/rpt_http_registrations.conf"

out=$(run '{"id":"a2a2a2a2a2a2","action":"add","number":"612401","password":"","sameAs":"1501"}')
check "reusing from a node with no password is refused, nothing added" "grep -q '\"ok\": false' <<<\"\$out\" && grep -q 'no AllStarLink password' <<<\"\$out\" && ! grep -q '612401' $CONFIG_DIR/rpt.conf"
out=$(run '{"id":"a3a3a3a3a3a3","action":"add","number":"612402","password":""}')
check "no password and nothing to reuse is refused" "grep -q '\"ok\": false' <<<\"\$out\" && ! grep -q '612402' $CONFIG_DIR/rpt.conf"

out=$(run '{"id":"not-hex","action":"add","number":"612397"}')
check "a request without a valid id is ignored" "[[ ! -e $PREFIX/data/node-request.json ]] && ! grep -q 612397 $CONFIG_DIR/rpt.conf"

echo "--- last helper log:"; tail -5 "$tmp/log"
echo "$fails failure(s)"
exit $((fails > 0))

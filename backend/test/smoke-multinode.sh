#!/usr/bin/env bash
# Smoke test of the multi-node API with a simulated Asterisk (AMI_MOCK). Starts the server on a
# spare port with a throwaway data folder, so a running dashboard is not affected.
#   bash backend/test/smoke-multinode.sh
set -uo pipefail
cd "$(dirname "$0")/.."
tmp=$(mktemp -d)
PORT=${PORT:-18990}
export AMI_MOCK=true CONFIG_FILE="$tmp/none.env" DATA_DIR="$tmp/data" NODE_NUMBER=409181 CALLSIGN=KO4TEST APP_PORT=$PORT \
  LISTEN_AUDIO_PORT=$((PORT + 1)) RECORD_SPOOL_DIR="$tmp/spool" DASHBOARD_ADMIN_USER= DASHBOARD_ADMIN_PASSWORD= UPDATE_URL= TIMEZONE=America/Chicago
node server.js >"$tmp/server.log" 2>&1 &
pid=$!
trap 'kill $pid 2>/dev/null; rm -rf "$tmp"' EXIT
api() { curl -s -X "$1" -H 'Content-Type: application/json' ${3:+-d "$3"} "http://127.0.0.1:$PORT/api$2"; }
for _ in $(seq 1 40); do curl -s "http://127.0.0.1:$PORT/api/health" >/dev/null && break; sleep 0.25; done
fails=0
check() { if eval "$2"; then echo "ok   - $1"; else echo "FAIL - $1"; fails=$((fails + 1)); fi; }
j() { node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{const o=JSON.parse(d);console.log(String(eval('o.'+process.argv[1])))})" "$1"; }

check "one node to start with" "[[ \$(api GET /nodes | j 'nodes.length') == 1 ]]"
r=$(api POST /nodes/add '{"number":"409182","password":"","sameAs":"2560"}')
check "reusing a password from a node that isn't ours is refused" "grep -q 'not a registered node' <<<\"\$r\""
r=$(api POST /nodes/add '{"number":"409182","password":""}')
check "no password and nothing to reuse is refused" "grep -q 'node password' <<<\"\$r\""
r=$(api POST /nodes/add '{"number":"409182","password":"","sameAs":"409181"}')
check "a node next to the main one reuses its password" "[[ \$(j 'setup.busy.number' <<<\"\$r\") == 409182 ]]"
sleep 2
api DELETE /nodes/409182 >/dev/null
sleep 2
api POST /nodes/add '{"number":"612345","password":"Secret99"}' >/dev/null
sleep 2
check "node added (simulated helper)" "[[ \$(api GET /nodes | j 'nodes.map(n=>n.number).join()') == 409181,612345 ]]"
check "Asterisk restart is pending" "[[ \$(api GET /nodes | j 'setup.restartNeeded') == true ]]"
api POST /nodes/restart >/dev/null
sleep 2
check "restart done" "[[ \$(api GET /nodes | j 'setup.restartNeeded') == false ]]"
check "config lists both nodes" "[[ \$(api GET /config | j 'nodes.length') == 2 ]]"

r=$(api POST /node/connect '{"node":"2560","mode":"transceive","localNode":"612345"}')
check "spare links in monitor mode" "grep -q 'ilink 2 2560' <<<\"\$r\""
api POST /node/connect '{"node":"27339","mode":"transceive"}' >/dev/null
sleep 1.5
check "status per node" "[[ \$(api GET /status | j 'nodes[\"612345\"].connections.map(c=>c.node).join()') == 2560 && \$(api GET /status | j 'connections.map(c=>c.node).join()') == 27339 ]]"
r=$(api POST /node/connect '{"node":"612345"}')
check "own node can't be linked" "grep -q 'own nodes' <<<\"\$r\""

r=$(api POST /schedules '{"label":"Net A","node":"2000","localNode":"spare","connect":"19:00","disconnect":"20:00","days":[1],"mode":"transceive"}')
check "spare schedule saved as monitor" "[[ \$(j 'mode' <<<\"\$r\") == monitor && \$(j 'localNode' <<<\"\$r\") == spare ]]"
r=$(api POST /schedules '{"label":"Net B","node":"2001","localNode":"spare","connect":"19:00","days":[1]}')
check "spare schedule without end time refused" "grep -q 'disconnect time' <<<\"\$r\""

r=$(api POST /recordings/start '{"label":"Rec","targetNode":"2560","link":true}')
check "Record now uses the spare that has the net" "[[ \$(j 'node' <<<\"\$r\") == 612345 ]]"
sleep 3
id=$(j 'id' <<<"$r")
api POST "/recordings/$id/stop" >/dev/null
sleep 1

r=$(api POST /recordings/start '{"label":"Busy","targetNode":"7777","link":true}')
check "Record now refuses when every recording node is busy (main node left alone)" "grep -q 'recording nodes are busy' <<<\"\$r\""
check "  ...and links nothing" "[[ \$(api GET /status | j 'connections.map(c=>c.node).join()') == 27339 ]]"

r=$(api POST /listen/tune '{"node":"9999"}')
check "listening picks the main node when no spare is free" "[[ \$(j 'localNode' <<<\"\$r\") == 409181 ]]"
api POST /listen/release "{\"hold\":\"$(j 'hold' <<<"$r")\"}" >/dev/null
api POST /node/disconnect '{"node":"2560","localNode":"612345"}' >/dev/null
sleep 1.5
r=$(api POST /listen/tune '{"node":"8888"}')
check "listening uses a free spare" "[[ \$(j 'localNode' <<<\"\$r\") == 612345 && \$(j 'autoLinked' <<<\"\$r\") == true ]]"
hold=$(j 'hold' <<<"$r")
sleep 1.5
# The operator links the same net on the main node by hand; Stop must only drop Play's own link.
api POST /node/connect '{"node":"8888","mode":"monitor"}' >/dev/null
sleep 1.5
r=$(api POST /listen/release "{\"hold\":\"$hold\"}")
sleep 1.5
check "Stop drops the link Play made, on the node Play used" "[[ \$(j 'unlinked' <<<\"\$r\") == true && -z \$(api GET /status | j 'nodes[\"612345\"].connections.map(c=>c.node).join()') ]]"
check "  ...and leaves the operator's own link up" "grep -q 8888 <<<\"\$(api GET /status | j 'connections.map(c=>c.node).join()')\""
api POST /node/disconnect '{"node":"8888"}' >/dev/null

# Play, then Record now on the same net: stopping Play must not cut the recording off.
r=$(api POST /listen/tune '{"node":"6666"}')
hold=$(j 'hold' <<<"$r")
sleep 1.5
r=$(api POST /recordings/start '{"label":"Shared","targetNode":"6666","link":true}')
check "Record now joins the link Play made" "[[ \$(j 'node' <<<\"\$r\") == 612345 ]]"
rid=$(j 'id' <<<"$r")
r=$(api POST /listen/release "{\"hold\":\"$hold\"}")
sleep 1.5
check "Stop keeps the link while it is being recorded" "[[ \$(j 'unlinked' <<<\"\$r\") == false ]] && grep -q 6666 <<<\"\$(api GET /status | j 'nodes[\"612345\"].connections.map(c=>c.node).join()')\""
api POST "/recordings/$rid/stop" >/dev/null
sleep 2.5
check "  ...and the link goes when the recording ends" "[[ -z \$(api GET /status | j 'nodes[\"612345\"].connections.map(c=>c.node).join()') ]]"

# Two Play requests at the same moment never share a spare node.
a=$(api POST /listen/tune '{"node":"4001"}' & api POST /listen/tune '{"node":"4002"}' & wait)
check "simultaneous Play requests get different nodes" "[[ \$(grep -o '\"localNode\":\"[0-9]*\"' <<<\"\$a\" | sort -u | wc -l) == 2 ]]"

# WebSockets: browsers only from the dashboard's own address.
ws() { curl -s -o /dev/null -w '%{http_code}' --max-time 2 -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' \
  -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' "$@" "http://127.0.0.1:$PORT/ws/listen"; }
check "audio WebSocket refused from another site's page" "[[ \$(ws -H 'Origin: http://evil.example') == 403 ]]"
check "audio WebSocket open from the dashboard's own page" "[[ \$(ws -H \"Origin: http://127.0.0.1:$PORT\") == 101 ]]"
check "audio WebSocket open for a non-browser client" "[[ \$(ws) == 101 ]]"

# 44Net Connect (simulated helper)
K=$(head -c32 /dev/urandom | base64)
r=$(api POST /net44 '{"config":"hello"}')
check "44Net: a non-WireGuard paste is refused" "grep -q 'does not look like a WireGuard config' <<<\"\$r\""
cfg44='[Interface]\nPrivateKey = REPLACE_WITH_YOUR_PRIVATE_KEY\nAddress = 44.31.254.7/32\n\n[Peer]\nPublicKey = '"$K"'\nEndpoint = gw.example.net:51820\nAllowedIPs = 0.0.0.0/0'
r=$(api POST /net44 "{\"config\":\"$cfg44\"}")
check "44Net: the portal's placeholder needs the private key" "grep -q 'private key' <<<\"\$r\""
r=$(api POST /net44 "{\"config\":\"$cfg44\",\"privateKey\":\"$K\"}")
check "44Net: a good config starts the setup" "[[ \$(j 'busy.action' <<<\"\$r\") == wg-enable ]]"
sleep 2
r=$(api GET /net44)
check "44Net: on, with the 44.x address" "[[ \$(j 'enabled' <<<\"\$r\") == true && \$(j 'address' <<<\"\$r\") == 44.31.254.7 ]]"
check "44Net: the status never contains the private key" "! grep -q \"\${K:0:20}\" <<<\"\$r\" && ! grep -rq \"\${K:0:20}\" \"$tmp/data\""
api DELETE /net44 >/dev/null
sleep 2
check "44Net: off again" "[[ \$(api GET /net44 | j 'enabled') == false ]]"

# AllStarLink registration mode (simulated helper)
check "registration: HTTP by default" "[[ \$(api GET /registration | j 'mode') == http ]]"
r=$(api PUT /registration '{"mode":"sip"}')
check "registration: an unknown mode is refused" "grep -q 'http or iax' <<<\"\$r\""
r=$(api PUT /registration '{"mode":"iax"}')
check "registration: switching to IAX starts" "[[ \$(j 'busy.mode' <<<\"\$r\") == iax ]]"
sleep 2
check "registration: now IAX" "[[ \$(api GET /registration | j 'mode') == iax ]]"
api PUT /registration '{"mode":"http"}' >/dev/null
sleep 2
check "registration: back to HTTP" "[[ \$(api GET /registration | j 'mode') == http ]]"

r=$(api DELETE /nodes/612345)
sleep 2
check "node removed" "[[ \$(api GET /nodes | j 'nodes.length') == 1 ]]"
check "its schedule moved back to the main node" "[[ \$(api GET /schedules | j 'find(s=>s.label===\"Net A\").localNode') == '' ]]"
grep -iE 'error|exception' "$tmp/server.log" | grep -v amiError | head -5
echo "$fails failure(s)"
exit $((fails > 0))

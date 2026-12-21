'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { NodeControl } = require('../src/node-control');

test("the dashboard's own listen and recording calls are not shown as linked nodes", () => {
  const nc = Object.create(NodeControl.prototype);
  nc.cfg = { localNode: '123456' };
  nc.nodedb = { lookup: (n) => (n === '3157724' ? { callsign: 'W0FAKE' } : null) };
  const x = [
    'Conn: 3157724 203.0.113.9 0 OUT 00:12:03 ESTABLISHED',
    'Conn: 09912345678 0 IN 00:00:40 ESTABLISHED', // live listening
    'Conn: 09887654321 0 IN 00:00:30 ESTABLISHED', // a recording
    'LinkedNodes: T3157724',
  ];
  const s = ['Conn: 3157724 1 0', 'Conn: 09912345678 0 999', 'Conn: 09887654321 0 999'];
  const out = nc._build(x, s);
  assert.deepStrictEqual(out.connections.map((c) => c.node), ['3157724']);
  assert.strictEqual(out.connections[0].keyed, true);
  assert.strictEqual(out.connections[0].callsign, 'W0FAKE');
});

test('a hidden connected node is marked hidden but kept in connections (still counts elsewhere)', () => {
  const nc = Object.create(NodeControl.prototype);
  nc.cfg = { localNode: '696170' };
  nc.nodedb = { lookup: () => null };
  nc.nodes = { isHiddenLink: (n) => n === '696179' || n === '1977' };
  const x = [
    'Conn: 696179 203.0.113.2 0 OUT 10:00:00 ESTABLISHED', // private full-duplex hub (hidden)
    'Conn: 1977 203.0.113.3 0 OUT 09:00:00 ESTABLISHED', // beacon room (hidden)
    'Conn: 409180 203.0.113.4 0 OUT 00:05:00 ESTABLISHED', // a normal link (shown)
    'LinkedNodes: T696179,T1977,T409180',
  ];
  const s = [];
  const out = nc._build(x, s);
  const by = Object.fromEntries(out.connections.map((c) => [c.node, c]));
  // every link is still present (restart-safety / bridging still see them)...
  assert.deepStrictEqual(out.connections.map((c) => c.node), ['1977', '409180', '696179']);
  // ...but the two local ones are flagged so the UI leaves them out.
  assert.strictEqual(by['696179'].hidden, true);
  assert.strictEqual(by['1977'].hidden, true);
  assert.strictEqual(by['409180'].hidden, false);
  // network truth is unchanged.
  assert.strictEqual(out.networkCount, 3);
});

test('net guard: linking a node next to a net is flagged; local monitor and lone links are not', () => {
  const nc = Object.create(NodeControl.prototype);
  nc.cfg = { localNode: '123456' };
  const conn = (node, modeCode, secsSinceKeyed = 9999, keyed = false) => ({ node, modeCode, mode: modeCode, secsSinceKeyed, keyed, callsign: '', description: '' });
  nc.status = { connections: [] };
  assert.strictEqual(nc.bridgeRisk('2000', 'transceive'), null, 'nothing linked yet');

  nc.status = { connections: [conn('1000', 'T', 45)] };
  const r = nc.bridgeRisk('2000', 'monitor');
  assert.deepStrictEqual(r.links.map((l) => l.node), ['1000'], 'a monitored node is relayed to a transceive link');
  assert.strictEqual(r.active, true, 'talk 45 s ago = net in progress');
  assert.strictEqual(nc.bridgeRisk('2000', 'localMonitor'), null, 'local monitor is never relayed');
  assert.strictEqual(nc.bridgeRisk('1000', 'monitor'), null, 'changing the mode of the only link');

  nc.status = { connections: [conn('1000', 'T', 4000)] };
  assert.strictEqual(nc.bridgeRisk('2000', 'transceive').active, false, 'quiet for over 10 minutes');

  nc.status = { connections: [conn('1000', 'R')] };
  assert.strictEqual(nc.bridgeRisk('2000', 'monitor'), null, 'two monitor links: neither transmits');
  assert.ok(nc.bridgeRisk('2000', 'transceive'), "a transceive link gets the monitored node's audio");

  nc.status = { connections: [conn('1000', 'L', 0, true)] };
  assert.strictEqual(nc.bridgeRisk('2000', 'transceive'), null, 'a local-monitor link is never relayed');
});

test('local monitor uses ilink 8', () => {
  const nc = Object.create(NodeControl.prototype);
  nc.cfg = { localNode: '123456', commandMode: 'cmd' };
  assert.strictEqual(nc.linkCommand('localMonitor', '2000'), 'rpt cmd 123456 ilink 8 2000');
});

test('a local-monitor link (left out of LinkedNodes by app_rpt) shows as Local Monitor; -1 means never keyed', () => {
  const nc = Object.create(NodeControl.prototype);
  nc.cfg = { localNode: '123456' };
  nc.nodedb = { lookup: () => null };
  const x = [
    'Conn: 50015      203.0.113.5         0           OUT        00:00:06            ESTABLISHED',
    'Conn: 409180     203.0.113.6         0           OUT        18:24:45            ESTABLISHED',
    'Conn: 2000       203.0.113.7         0           OUT        00:00:01            CONNECTING',
    'LinkedNodes: T409180',
  ];
  const s = ['Conn: 50015 0 -1 -1', 'Conn: 409180 0 4976 4970'];
  const by = Object.fromEntries(nc._build(x, s).connections.map((c) => [c.node, c]));
  assert.strictEqual(by['50015'].modeCode, 'L');
  assert.strictEqual(by['50015'].mode, 'Local Monitor');
  assert.strictEqual(by['50015'].secsSinceKeyed, null);
  assert.strictEqual(by['409180'].mode, 'Transceive');
  assert.strictEqual(by['409180'].secsSinceKeyed, 4976);
  assert.strictEqual(by['2000'].mode, 'Connecting', 'still connecting is not local monitor');
});

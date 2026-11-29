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

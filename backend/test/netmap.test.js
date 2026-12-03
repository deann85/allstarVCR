'use strict';
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { NetMap, parseLocation } = require('../src/netmap');
const { parseStats } = require('../src/nodedb');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'netmap-'));
const memStore = () => ({ data: { settings: {} }, save() {} });

/** A station with main node 100001 linked to hub 29332 (T) and 44444 (monitor); the network also has 55555 and 1999 (private). */
function setup({ stats = {}, astdb = {}, typed } = {}) {
  const calls = [];
  const status = {
    amiConnected: true,
    rxKeyed: false,
    txKeyed: false,
    connections: [
      { node: '29332', ip: '1.2.3.4', direction: 'OUT', elapsed: '00:10:00', state: 'ESTABLISHED', elapsedSec: 600, modeCode: 'T', mode: 'Transceive', keyed: true, secsSinceKeyed: 0 },
      { node: '44444', direction: 'OUT', elapsed: '00:01:00', state: 'ESTABLISHED', elapsedSec: 60, modeCode: 'R', mode: 'Monitor', keyed: false, secsSinceKeyed: 30 },
    ],
    linkedNodes: ['T29332', 'R44444', 'T55555', 'T1999'],
  };
  const nodedb = {
    astdbInfo: (n) => astdb[n] || null,
    stats: async (n) => {
      calls.push(n);
      return stats[n] || { node: n, error: 'no such node' };
    },
  };
  const control = { statusOf: () => status };
  const nodes = { numbers: () => ['100001'] };
  const store = memStore();
  if (typed) store.data.settings.mapLocation = typed;
  const cfg = { dataDir: tmp(), statsEnabled: true, callsign: 'W1AW' };
  const map = new NetMap({ cfg, nodedb, control, nodes, store });
  return { map, calls, status, store, cfg };
}

const withLinks = (v, linkedTo) => {
  Object.defineProperty(v, 'linkedTo', { value: linkedTo, enumerable: false });
  return v;
};

test('grid squares and coordinates are read, junk is refused', () => {
  const a = parseLocation('EM85');
  assert.ok(Math.abs(a.lat - 35.5) < 1e-6 && Math.abs(a.lon - -83) < 1e-6, JSON.stringify(a));
  const b = parseLocation('em85ab');
  assert.strictEqual(b.label, 'EM85ab');
  assert.ok(Math.abs(b.lat - 35.0625) < 0.001 && Math.abs(b.lon - -83.9583) < 0.001, JSON.stringify(b));
  const c = parseLocation('36.16, -86.78');
  assert.deepStrictEqual([c.lat, c.lon], [36.16, -86.78]);
  assert.deepStrictEqual(parseLocation('36.16 -86.78') && [parseLocation('36.16 -86.78').lat], [36.16]);
  for (const bad of ['', 'hello', 'ZZ99', '95, 10', '10, 200', '0, 0', 'EM8']) assert.strictEqual(parseLocation(bad), null, bad);
});

test('parseStats gives coordinates and a hidden link list', () => {
  const r = parseStats('29332', { node: { callsign: 'X', server: { Latitude: '64.8', Logitude: '-147.5' } }, stats: { data: { links: ['T1', '129321', 'abc', '129321'] } } });
  assert.deepStrictEqual([r.lat, r.lon], [64.8, -147.5]);
  assert.deepStrictEqual(r.linkedTo, ['129321']);
  assert.ok(!('linkedTo' in JSON.parse(JSON.stringify(r))), 'the list must not go out with the favorites');
  const none = parseStats('1', { node: { server: { Latitude: '0', Logitude: '0' } } });
  assert.deepStrictEqual([none.lat, none.lon], [null, null]);
  const bad = parseStats('1', { node: { server: { Latitude: '999', Logitude: '10' } } });
  assert.strictEqual(bad.lat, null);
});

test('snapshot: live links first, far nodes from what hubs report, private nodes not looked up', async () => {
  const { map, calls } = setup({
    stats: {
      100001: withLinks({ node: '100001', lat: 36.1, lon: -86.7, callsign: 'W1AW' }, ['29332', '44444']),
      29332: withLinks({ node: '29332', lat: 64.8, lon: -147.5, callsign: 'WL7LP', location: 'Alaska' }, ['55555', '77777', '100001']),
      44444: withLinks({ node: '44444', lat: 51.5, lon: -0.1 }, []),
      55555: withLinks({ node: '55555', lat: 35, lon: 139 }, ['29332']),
    },
  });
  let snap = map.snapshot();
  assert.strictEqual(snap.homes.length, 1);
  assert.strictEqual(snap.homes[0].lat, null, 'not looked up yet');
  assert.strictEqual(snap.nodes.length, 4);
  assert.deepStrictEqual(snap.nodes.map((n) => n.node), ['29332', '44444', '1999', '55555']);

  // Run the worker until it has nothing left to ask.
  for (let i = 0; i < 10; i++) await map._work();
  assert.ok(!calls.includes('1999'), 'a private node is never requested');
  assert.strictEqual(new Set(calls).size, calls.length, 'each node is asked once');
  assert.deepStrictEqual(calls.slice(0, 3), ['100001', '29332', '44444'], 'ours first, then direct links');

  snap = map.snapshot();
  assert.deepStrictEqual([snap.homes[0].lat, snap.homes[0].lon, snap.homes[0].source], [36.1, -86.7, 'registry']);
  const hub = snap.nodes.find((n) => n.node === '29332');
  assert.ok(hub.direct && hub.keyed && hub.located && hub.callsign === 'WL7LP' && hub.mode === 'Transceive');
  assert.deepStrictEqual(hub.via, ['100001']);
  assert.ok(!('ip' in hub), 'the IP address of a link stays on the node');
  assert.strictEqual(snap.nodes.find((n) => n.node === '1999').located, false);
  assert.strictEqual(snap.unlocatable, 1);

  const pairs = snap.edges.map((e) => `${e.a}-${e.b}:${e.live ? 'live' : 'seen'}`).sort();
  // Live: home-hub, home-44444. Reported: hub-55555 (77777 isn't in this network, 100001 is us).
  assert.deepStrictEqual(pairs, ['100001-29332:live', '100001-44444:live', '29332-55555:seen'].sort());
  assert.ok(snap.edges.find((e) => e.b === '29332').keyed, 'a keyed link is marked');
  assert.strictEqual(snap.pending, 0);
});

test('nothing is requested while nobody has the map open', async () => {
  const { map, calls } = setup({ stats: { 100001: { node: '100001', lat: 1, lon: 1 } } });
  await map._work();
  assert.deepStrictEqual(calls, []);
  map.snapshot();
  await map._work();
  assert.strictEqual(calls.length, 1);
});

test('a typed-in location wins for the main node; clearing it works', () => {
  const { map, store } = setup();
  assert.strictEqual(map.snapshot().homes[0].lat, null);
  map.setLocation('EM66');
  const h = map.snapshot().homes[0];
  assert.deepStrictEqual([h.source, h.lat > 36 && h.lat < 37], ['typed', true]);
  assert.strictEqual(store.data.settings.mapLocation.value, 'EM66');
  assert.throws(() => map.setLocation('nowhere'), /grid square/);
  map.setLocation('');
  assert.strictEqual(map.snapshot().homes[0].source, '');
});

test('answers are kept between runs and failures are retried later', async () => {
  const { map, cfg, calls } = setup({ stats: { 100001: withLinks({ node: '100001', lat: 36, lon: -86 }, []) } });
  map.snapshot();
  for (let i = 0; i < 6; i++) await map._work();
  assert.ok(map.rec.get('29332').ok === false, 'unknown node recorded as a miss');
  const before = calls.length;
  for (let i = 0; i < 4; i++) await map._work();
  assert.strictEqual(calls.length, before, 'a miss is not retried straight away');
  map._save();
  await new Promise((r) => setTimeout(r, 2300));
  const saved = JSON.parse(fs.readFileSync(path.join(cfg.dataDir, 'nodepos.json'), 'utf8'));
  assert.strictEqual(saved['100001'].lat, 36);
  map.stop();
});

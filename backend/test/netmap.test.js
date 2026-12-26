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
  const batches = [];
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
  const statsCache = new Map();
  const nodedb = {
    statsCache,
    astdbInfo: (n) => astdb[n] || null,
    statsMany: async (list) => {
      batches.push(list);
      calls.push(...list);
      return Object.fromEntries(list.map((n) => [n, stats[n] || { node: n, error: 'no such node' }]));
    },
  };
  const control = { statusOf: () => status };
  const nodes = { numbers: () => ['100001'] };
  const store = memStore();
  if (typed) store.data.settings.mapLocation = typed;
  const cfg = { dataDir: tmp(), statsEnabled: true, callsign: 'W1AW' };
  const map = new NetMap({ cfg, nodedb, control, nodes, store });
  return { map, calls, batches, nodedb, status, store, cfg, statsCache };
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
  const r = parseStats('29332', { callsign: 'X', latitude: 64.8, longitude: -147.5, stats: { nodes: 'T1,T129321,Rabc,R129321' } });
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
  const { map, calls, batches } = setup({ stats: { 100001: { node: '100001', lat: 1, lon: 1 } } });
  await map._work();
  assert.deepStrictEqual(calls, []);
  map.snapshot();
  await map._work();
  assert.deepStrictEqual(batches, [['100001', '29332', '44444', '55555']], 'then everything in one request');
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

const ALL = {
  100001: withLinks({ node: '100001', lat: 36.1, lon: -86.7 }, ['29332', '44444']),
  29332: withLinks({ node: '29332', lat: 64.8, lon: -147.5 }, ['55555']),
  44444: withLinks({ node: '44444', lat: 51.5, lon: -0.1 }, []),
  55555: withLinks({ node: '55555', lat: 35, lon: 139 }, ['29332']),
};

test('a place, once known, is not asked for again, and only direct links are refreshed', async () => {
  const { map, calls } = setup({ stats: ALL });
  map.snapshot();
  for (let i = 0; i < 8; i++) await map._work();
  assert.deepStrictEqual(calls.slice().sort(), ['100001', '29332', '44444', '55555']);
  assert.strictEqual(map.snapshot().pending, 0);

  // 20 minutes later: only the two direct neighbours' link lists are due (every 3 minutes), nothing else.
  for (const r of map.rec.values()) r.at -= 20 * 60e3;
  calls.length = 0;
  for (let i = 0; i < 8; i++) await map._work();
  assert.deepStrictEqual(calls.slice().sort(), ['29332', '44444']);
  assert.strictEqual(map.snapshot().pending, 0, 'a refresh never shows as "finding"');

  // Two weeks and a bit: the far node and ours are re-checked too, quietly.
  for (const r of map.rec.values()) r.at -= 15 * 86400e3;
  assert.strictEqual(map.snapshot().pending, 0);
  assert.ok(map.snapshot().located === 3, 'places stay on the map meanwhile');
});

test('a first lookup comes before any refresh', async () => {
  const { map, batches } = setup({ stats: ALL });
  map.snapshot();
  await map._work();
  map.rec.get('29332').at -= 10 * 60e3; // due for a refresh, but 55555 was never placed
  map.rec.delete('55555');
  await map._work();
  assert.deepStrictEqual(batches[1], ['55555', '29332']);
});

test('someone who uses the map gets nodes placed in the background, at most once a minute', async () => {
  const { map, batches } = setup({ stats: ALL });
  await map._work();
  assert.deepStrictEqual(batches, [], 'never opened the map: no background lookups');
  map.usedAt = Date.now() - 86400e3 * 3; // opened it a few days ago
  map.watchedAt = 0;
  await map._work();
  assert.strictEqual(batches.length, 1);
  map.rec.delete('55555');
  await map._work();
  assert.strictEqual(batches.length, 1, 'not again within a minute');
  map.lastBackground -= 61e3;
  await map._work();
  assert.deepStrictEqual(batches[1], ['55555']);
  map.rec.delete('55555');
  map.usedAt = Date.now() - 40 * 86400e3; // not for a month: stop
  map.lastBackground = 0;
  await map._work();
  assert.strictEqual(batches.length, 2);
});

test('a big network is looked up 200 nodes at a time', async () => {
  const { map, batches, status } = setup();
  status.linkedNodes = Array.from({ length: 450 }, (_, i) => `T${40000 + i}`);
  map.snapshot();
  for (let i = 0; i < 5; i++) await map._work();
  assert.deepStrictEqual(batches.map((x) => x.length), [200, 200, 53]);
});

test('when AllStarLink cannot be asked, no node is marked as missing', async () => {
  const { map, nodedb } = setup();
  nodedb.statsMany = async (list) => Object.fromEntries(list.map((n) => [n, { node: n, error: 'too many requests', temporary: true }]));
  map.snapshot();
  await map._work();
  assert.strictEqual(map.rec.size, 0);
  assert.ok(map.snapshot().pending > 0, 'still to be found');
});

test('opening the map records that it is used', () => {
  const { map, store } = setup();
  assert.ok(!store.data.settings.mapUsedAt);
  map.snapshot();
  assert.ok(store.data.settings.mapUsedAt > Date.now() - 5000);
});

test('what the dashboard already looked up (favorites) is taken without asking again', async () => {
  const { map, calls, statsCache } = setup({ stats: ALL });
  statsCache.set('29332', { at: Date.now(), value: withLinks({ node: '29332', lat: 64.8, lon: -147.5, callsign: 'WL7LP' }, ['55555']) });
  statsCache.set('44444', { at: Date.now(), value: { node: '44444', error: 'HTTP 500' } });
  const snap = map.snapshot();
  assert.ok(snap.nodes.find((n) => n.node === '29332').located, 'placed at once');
  assert.strictEqual(snap.nodes.find((n) => n.node === '29332').callsign, 'WL7LP');
  for (let i = 0; i < 6; i++) await map._work();
  assert.ok(!calls.includes('29332'), 'not requested again');
  assert.ok(calls.includes('44444'), 'an error answer is not a place');
});

test('misses are retried less and less often', async () => {
  const { map, calls } = setup({ stats: {} });
  map.snapshot();
  await map._work();
  await map._work();
  await map._work();
  assert.strictEqual(map.rec.get('29332').misses, 1);
  const retry = async (agoMs) => {
    map.rec.get('29332').at = Date.now() - agoMs;
    calls.length = 0;
    for (let i = 0; i < 4; i++) await map._work();
    return calls.includes('29332');
  };
  assert.strictEqual(await retry(5 * 60e3), false, 'too soon after the first miss');
  assert.strictEqual(await retry(11 * 60e3), true, 'ten minutes after the first');
  assert.strictEqual(map.rec.get('29332').misses, 2);
  assert.strictEqual(await retry(30 * 60e3), false, 'the second miss waits an hour');
  assert.strictEqual(await retry(61 * 60e3), true);
  assert.strictEqual(map.rec.get('29332').misses, 3);
  assert.strictEqual(await retry(5 * 3600e3), false, 'then a day');
});

test('shutdown writes the places at once', () => {
  const { map, cfg } = setup({ stats: ALL });
  map.rec.set('1', { lat: 1, lon: 2, ok: true, at: Date.now() });
  map._save();
  map.stop();
  const saved = JSON.parse(fs.readFileSync(path.join(cfg.dataDir, 'nodepos.json'), 'utf8'));
  assert.strictEqual(saved['1'].lat, 1);
});

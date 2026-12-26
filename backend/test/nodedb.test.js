'use strict';
// AllStarLink lookups (src/nodedb.js): many nodes per request, and the published limits are kept.
const test = require('node:test');
const assert = require('node:assert');
const { NodeDB, parseStats, retryAfter } = require('../src/nodedb');

const W4BV = { node: 63086, callsign: 'W4BV/R', frequency: '147.030', location: 'FAYETTEVILLE TN', affiliation: 'W4BV', latitude: 35.08, longitude: -86.57, stats: { updated_at: new Date().toISOString(), keyed: true, link_count: 2, nodes: 'T2001,R29332' } };
const answer = (body, status = 200, headers = {}) => ({ ok: status < 400, status, headers: { get: (h) => headers[h] ?? null }, json: async () => body });

/** A NodeDB whose requests go to fn(nodes, options) instead of AllStarLink. */
function db(t, fn) {
  const sent = [];
  const real = global.fetch;
  global.fetch = async (url, o) => {
    const nodes = JSON.parse(o.body).nodes;
    sent.push({ url, nodes, o, at: Date.now() });
    return fn(nodes, sent.length);
  };
  t.after(() => (global.fetch = real));
  t.mock.method(console, 'warn', () => {});
  return { sent, n: new NodeDB({ statsEnabled: true, statsApi: 'https://api.example/multi', astdbPath: '/none' }) };
}
const all = (nodes) => answer({ nodes: Object.fromEntries(nodes.map((x) => [x, { ...W4BV, node: x }])) });

test('fifty favorites are one request, which names the app', async (t) => {
  const { n, sent } = db(t, all);
  const list = Array.from({ length: 50 }, (_, i) => String(40000 + i));
  const r = await n.statsMany([...list, list[0], '1999', '3123456']);
  assert.strictEqual(sent.length, 1);
  assert.deepStrictEqual(sent[0].nodes, list.map(Number), 'no private or EchoLink nodes, none twice');
  assert.match(sent[0].o.headers['User-Agent'], /^allstarVCR\/\d/);
  assert.strictEqual(sent[0].o.method, 'POST');
  assert.strictEqual(r['40007'].online, true);
  assert.strictEqual(r['1999'].private, true);
  await n.statsMany(list);
  assert.strictEqual(sent.length, 1, 'cached');
});

test('an answer is read: state, place, links; a node that sends no stats is unknown, not offline; an unknown one is an error', async (t) => {
  const { n } = db(t, () => answer({ nodes: { 63086: W4BV, 63087: { ...W4BV, stats: null, latitude: 0, longitude: 0 }, 99999: null } }));
  const r = await n.statsMany(['63086', '63087', '99999']);
  assert.deepStrictEqual({ ...r['63086'], updatedAt: 0 }, { node: '63086', online: true, keyed: true, callsign: 'W4BV/R', description: '147.030 · W4BV', location: 'FAYETTEVILLE TN', links: 2, updatedAt: 0, lat: 35.08, lon: -86.57 });
  assert.deepStrictEqual(r['63086'].linkedTo, ['2001', '29332']);
  assert.ok(!JSON.stringify(r).includes('linkedTo'), 'the links are not sent to every browser');
  assert.deepStrictEqual([r['63087'].online, r['63087'].lat], [null, null]);
  assert.strictEqual(r['99999'].error, 'no such node');
  assert.ok(!r['99999'].temporary);
  assert.strictEqual(parseStats('1', { stats: { updated_at: new Date(Date.now() - 3600e3).toISOString() } }).online, false);
});

test('requests are at least 3 seconds apart, and what is asked meanwhile goes in the next one', async (t) => {
  const { n, sent } = db(t, all);
  await n.stats('40001');
  await Promise.all([n.stats('40002'), n.stats('40003'), n.stats('40002')]);
  assert.deepStrictEqual(sent.map((s) => s.nodes), [[40001], [40002, 40003]]);
  assert.ok(sent[1].at - sent[0].at >= 2950, String(sent[1].at - sent[0].at));
});

test('more than 500 nodes: 500 per request', async (t) => {
  const { n, sent } = db(t, all);
  await n.statsMany(Array.from({ length: 620 }, (_, i) => String(40000 + i)));
  assert.deepStrictEqual(sent.map((s) => s.nodes.length), [500, 120]);
});

test('"too many requests": waits as long as it says, keeps the last answer, asks nothing meanwhile', async (t) => {
  const { n, sent } = db(t, (nodes, i) => (i === 2 ? answer({}, 429, { 'retry-after': '90' }) : all(nodes)));
  await n.stats('40001');
  n.statsCache.get('40001').at -= 100e3; // older than the cache time
  n.lastSent = 0;
  const [a, b] = await Promise.all([n.stats('40001'), n.stats('40002')]);
  assert.strictEqual(a.online, true, 'the last answer');
  assert.deepStrictEqual([b.temporary, b.online], [true, null]);
  assert.match(b.error, /too many requests/);
  const wait = n.pausedUntil - Date.now();
  assert.ok(wait > 85e3 && wait <= 91e3, String(wait));
  for (let i = 0; i < 40; i++) await n.stats(String(41000 + i));
  assert.strictEqual(sent.length, 2, 'nothing sent while waiting');
  assert.ok(!n.statsCache.has('40002'), 'not remembered as an answer about the node');
  n.pausedUntil = 0;
  n.lastSent = 0;
  assert.strictEqual((await n.stats('40002')).online, true, 'then it asks again');
});

test('trouble: waits longer each time, up to 10 minutes, and starts over after an answer', async (t) => {
  let ok = false;
  const { n } = db(t, (nodes) => {
    if (ok) return all(nodes);
    throw new Error('network down');
  });
  const waits = [];
  for (let i = 0; i < 7; i++) {
    n.pausedUntil = 0;
    n.lastSent = 0;
    await n.stats('40001');
    waits.push(Math.round((n.pausedUntil - Date.now()) / 1000));
  }
  assert.deepStrictEqual(waits, [30, 60, 120, 240, 480, 600, 600]);
  ok = true;
  n.pausedUntil = 0;
  n.lastSent = 0;
  await n.stats('40001');
  assert.strictEqual(n.troubles, 0);
});

test('Retry-After: seconds, a date, junk; never under 5 s or over an hour', () => {
  assert.deepStrictEqual([retryAfter('30'), retryAfter('0'), retryAfter('99999'), retryAfter(null), retryAfter('soon')], [31, 5, 3600, 61, 61]);
  const d = retryAfter(new Date(Date.now() + 120e3).toUTCString());
  assert.ok(d > 118 && d <= 121, String(d));
});

test('switched off: nothing is sent', async (t) => {
  const { n, sent } = db(t, all);
  n.cfg.statsEnabled = false;
  assert.strictEqual((await n.stats('40001')).statsDisabled, true);
  assert.strictEqual(sent.length, 0);
});

'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { planFor, preStep, cronExpr } = require('../src/schedule-utils');
const { Scheduler } = require('../src/scheduler');

const sched = (over = {}) => ({ id: 's1', label: 'Net', node: '2000', mode: 'transceive', connect: '19:00', disconnect: '20:30', oneTime: false, days: [1, 3], enabled: true, ...over });

test('pre-drop fires one minute before connect, wrapping midnight', () => {
  assert.strictEqual(cronExpr(preStep(planFor(sched())[0])), '59 18 * * 1,3');
  assert.strictEqual(cronExpr(preStep(planFor(sched({ connect: '00:00', days: [0, 3] }))[0])), '59 23 * * 2,6');
  assert.strictEqual(cronExpr(preStep(planFor(sched({ connect: '00:00', days: [0, 1, 2, 3, 4, 5, 6] }))[0])), '59 23 * * *');
  const one = preStep(planFor(sched({ oneTime: true, date: '2027-01-01', days: [], connect: '00:00' }))[0]);
  assert.strictEqual(cronExpr(one), '59 23 31 12 *');
  assert.strictEqual(one.date, '2026-12-31');
});

function rig(linked, scheduleLinks) {
  const sent = [];
  const control = {
    status: { amiConnected: true, connections: linked.map((node) => ({ node, modeCode: 'T' })) },
    async connect(n) { sent.push(`connect ${n}`); this.status.connections.push({ node: n, modeCode: 'T' }); return ''; },
    async disconnect(n) { sent.push(`disconnect ${n}`); this.status.connections = this.status.connections.filter((c) => c.node !== n); return ''; },
  };
  const store = { data: { schedules: [sched({ id: 'a', node: '2000' }), sched({ id: 'b', node: '3000' })], history: [], scheduleLinks }, save() {} };
  return { sent, control, store, scheduler: new Scheduler({ store, control, cfg: { timezone: 'America/Chicago', localNode: '409181' } }) };
}

test('pre-drop disconnects only schedule-linked nodes, never manual links or the incoming target', async () => {
  // 2000 linked by schedule a, 4000 linked by hand, 3000 (schedule b's target) also linked by a schedule.
  const { sent, store, scheduler } = rig(['2000', '3000', '4000'], { 2000: 'a', 3000: 'x' });
  const r = await scheduler.preDrop('b');
  assert.deepStrictEqual(sent, ['disconnect 2000']);
  assert.deepStrictEqual(r.dropped, ['2000']);
  assert.deepStrictEqual(store.data.scheduleLinks, { 409181: { 3000: 'x' } }); // old flat map moved under the main node
  assert.strictEqual(store.data.history[0].action, 'pre-drop');
});

test('scheduled connect/disconnect keep the link list current; stale entries are pruned', async () => {
  const { sent, store, scheduler } = rig([], undefined);
  await scheduler.fire('a', 'connect', 'manual');
  assert.deepStrictEqual(store.data.scheduleLinks, { 409181: { 2000: 'a' } });
  await scheduler.fire('a', 'disconnect', 'manual');
  assert.deepStrictEqual(store.data.scheduleLinks, { 409181: {} });
  store.data.scheduleLinks = { 5000: 'a' }; // no longer linked
  const r = await scheduler.preDrop('b');
  assert.deepStrictEqual(r.dropped, []);
  assert.deepStrictEqual(store.data.scheduleLinks, { 409181: {} });
  assert.deepStrictEqual(sent, ['connect 2000', 'disconnect 2000']);
});

test('a scheduled connect whose link never comes up is sent again (stuck half-link dropped first)', async () => {
  const { sent, store, scheduler, control } = rig([], undefined);
  store.data.settings = { app: { scheduler: { attempts: 3, retryDelaySec: 2, verifySec: 1 } } };
  let calls = 0;
  control.connect = async function (n) {
    sent.push(`connect ${n}`);
    calls += 1;
    // First try: the far node never answers (link stuck connecting). Second try: it comes up.
    this.status.connections.push(calls === 1 ? { node: n, modeCode: '', state: 'CONNECTING' } : { node: n, modeCode: 'T', state: 'ESTABLISHED' });
    return '';
  };
  const r = await scheduler.fire('a', 'connect', 'cron');
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(sent, ['connect 2000', 'disconnect 2000', 'connect 2000']);
  assert.match(r.message, /try 2 of 3/);
  assert.deepStrictEqual(store.data.scheduleLinks, { 409181: { 2000: 'a' } });
});

test('a scheduled connect that never links fails after the last try; Run now is not re-sent', async () => {
  const { sent, store, scheduler, control } = rig([], undefined);
  store.data.settings = { app: { scheduler: { attempts: 2, retryDelaySec: 2, verifySec: 1 } } };
  control.connect = async (n) => { sent.push(`connect ${n}`); return ''; };
  const r = await scheduler.fire('a', 'connect', 'cron');
  assert.strictEqual(r.ok, false);
  assert.match(r.message, /did not come up within 1 s/);
  assert.deepStrictEqual(sent, ['connect 2000', 'connect 2000']);
  sent.length = 0;
  const m = await scheduler.fire('a', 'connect', 'manual');
  assert.strictEqual(m.ok, true);
  assert.deepStrictEqual(sent, ['connect 2000']);
});

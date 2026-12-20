'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { Scheduler } = require('../src/scheduler');
const { fromMin } = require('../src/schedule-utils');
const { ctParts } = require('../src/time');

const TZ = 'America/Chicago';
const MAIN = '409181';

// "Now" in the scheduler's zone, as the reconciler sees it.
function nowMin() {
  const { h, mi } = ctParts(TZ);
  return h * 60 + mi;
}

const sched = (over = {}) => ({
  id: 's1', label: 'Net', node: '2000', mode: 'transceive',
  connect: '19:00', disconnect: '20:30', oneTime: false, days: [0, 1, 2, 3, 4, 5, 6], enabled: true, ...over,
});

function rig(schedules, { connections = [], scheduleLinks } = {}) {
  const sent = [];
  const control = {
    status: { amiConnected: true, connections: connections.map((node) => ({ node, modeCode: 'T', state: 'ESTABLISHED' })) },
    async connect(n) { sent.push(`connect ${n}`); return ''; },
    async disconnect(n) { sent.push(`disconnect ${n}`); this.status.connections = this.status.connections.filter((c) => c.node !== n); return ''; },
  };
  const store = {
    data: { schedules, history: [], scheduleLinks, settings: { app: { scheduler: { attempts: 1, retryDelaySec: 1, verifySec: 0 } } } },
    save() {},
  };
  return { sent, control, store, scheduler: new Scheduler({ store, control, cfg: { timezone: TZ, localNode: MAIN } }) };
}

test('reconcile connects a net whose scheduled connect was missed', async (t) => {
  if (nowMin() < 6) return t.skip('too close to midnight for a relative-time test');
  const s = sched({ connect: fromMin(nowMin() - 2), disconnect: fromMin(nowMin() + 60) });
  const { sent, store, scheduler } = rig([s]); // 2000 not linked
  await scheduler.reconcile();
  assert.deepStrictEqual(sent, ['connect 2000']);
  assert.deepStrictEqual(store.data.scheduleLinks, { [MAIN]: { 2000: 's1' } });
  assert.strictEqual(store.data.history[0].source, 'recover');
  assert.strictEqual(store.data.history[0].action, 'connect');
});

test('reconcile does nothing when the net is already linked', async (t) => {
  if (nowMin() < 6) return t.skip('too close to midnight');
  const s = sched({ connect: fromMin(nowMin() - 2), disconnect: fromMin(nowMin() + 60) });
  const { sent, scheduler } = rig([s], { connections: ['2000'] });
  await scheduler.reconcile();
  assert.deepStrictEqual(sent, []);
});

test('reconcile leaves the first minute to the real timer, and ignores a connect older than the window', async (t) => {
  if (nowMin() < 10) return t.skip('too close to midnight');
  const justNow = sched({ id: 'now', connect: fromMin(nowMin()), disconnect: fromMin(nowMin() + 60) });
  const longAgo = sched({ id: 'old', node: '3000', connect: fromMin(nowMin() - 9), disconnect: fromMin(nowMin() + 60) });
  const { sent, scheduler } = rig([justNow, longAgo]);
  await scheduler.reconcile();
  assert.deepStrictEqual(sent, []); // within the first minute, and past the 5-minute window
});

test('reconcile repairs each session only once, even if the link stays down', async (t) => {
  if (nowMin() < 6) return t.skip('too close to midnight');
  const s = sched({ connect: fromMin(nowMin() - 2), disconnect: fromMin(nowMin() + 60) });
  const { sent, scheduler } = rig([s]); // control.connect never adds the link, so it stays down
  await scheduler.reconcile();
  await scheduler.reconcile();
  assert.deepStrictEqual(sent, ['connect 2000']); // not sent twice
});

test('reconcile skips a schedule that does not run today', async (t) => {
  if (nowMin() < 6) return t.skip('too close to midnight');
  const { date } = ctParts(TZ);
  const [yy, mm, dd] = date.split('-').map(Number);
  const dow = new Date(Date.UTC(yy, mm - 1, dd)).getUTCDay();
  const s = sched({ connect: fromMin(nowMin() - 2), disconnect: fromMin(nowMin() + 60), days: [(dow + 3) % 7] });
  const { sent, scheduler } = rig([s]);
  await scheduler.reconcile();
  assert.deepStrictEqual(sent, []);
});

test('reconcile drops a schedule-made link whose disconnect was missed, but not a hand-made one', async (t) => {
  if (nowMin() < 6) return t.skip('too close to midnight');
  // disconnect 2 min ago; 2000 owned by the schedule, 5000 linked by hand.
  const s = sched({ connect: fromMin(nowMin() - 62), disconnect: fromMin(nowMin() - 2) });
  const { sent, store, scheduler } = rig([s], { connections: ['2000', '5000'], scheduleLinks: { [MAIN]: { 2000: 's1' } } });
  await scheduler.reconcile();
  assert.deepStrictEqual(sent, ['disconnect 2000']);
  assert.deepStrictEqual(store.data.scheduleLinks, { [MAIN]: {} });
});

test('reconcile waits until the node is reachable (AMI connected)', async (t) => {
  if (nowMin() < 6) return t.skip('too close to midnight');
  const s = sched({ connect: fromMin(nowMin() - 2), disconnect: fromMin(nowMin() + 60) });
  const { sent, control, scheduler } = rig([s]);
  control.status.amiConnected = false;
  await scheduler.reconcile();
  assert.deepStrictEqual(sent, []);
});

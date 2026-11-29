'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { RECOMMENDED, current, update } = require('../src/app-settings');
const { Scheduler } = require('../src/scheduler');

test('current() fills in recommended values, stored ones win', () => {
  assert.deepStrictEqual(current(undefined), RECOMMENDED);
  const c = current({ scheduler: { dropLeadMinutes: 3 } });
  assert.strictEqual(c.scheduler.dropLeadMinutes, 3);
  assert.strictEqual(c.scheduler.dropBeforeConnect, true);
  assert.strictEqual(c.recorder.maxMinutes, 180);
});

test('recommended: drop scheduled links 1 minute before connecting', () => {
  assert.strictEqual(RECOMMENDED.scheduler.dropBeforeConnect, true);
  assert.strictEqual(RECOMMENDED.scheduler.dropLeadMinutes, 1);
  assert.strictEqual(RECOMMENDED.scheduler.dropScope, 'scheduled');
});

test('update() validates types, ranges and names', () => {
  const ok = update({}, { scheduler: { dropScope: 'all', attempts: 2 }, listen: { idleHangupSec: 0 } });
  assert.strictEqual(ok.scheduler.dropScope, 'all');
  assert.strictEqual(ok.scheduler.attempts, 2);
  assert.strictEqual(ok.listen.idleHangupSec, 0);
  const bad = [
    { scheduler: { dropBeforeConnect: 'yes' } },
    { scheduler: { dropScope: 'everything' } },
    { scheduler: { dropLeadMinutes: 0 } },
    { scheduler: { attempts: 2.5 } },
    { recorder: { maxMinutes: 9999 } },
    { recorder: { bogus: 1 } },
    { nope: {} },
  ];
  for (const p of bad) assert.throws(() => update({}, p), (e) => e.status === 400, JSON.stringify(p));
});

// ---- the scheduler follows the settings
const sched = (over = {}) => ({ id: 's1', label: 'Net', node: '2000', mode: 'transceive', connect: '19:00', disconnect: '20:30', oneTime: false, days: [1, 3], enabled: true, ...over });

function rig(linked, scheduleLinks, app) {
  const sent = [];
  let failConnects = 0;
  const control = {
    status: { amiConnected: true, connections: linked.map((node) => ({ node, modeCode: 'T' })) },
    async connect(n) {
      sent.push(`connect ${n}`);
      if (failConnects-- > 0) throw new Error('busy');
      this.status.connections.push({ node: n, modeCode: 'T' });
      return '';
    },
    async disconnect(n) { sent.push(`disconnect ${n}`); this.status.connections = this.status.connections.filter((c) => c.node !== n); return ''; },
  };
  const store = { data: { settings: { app }, schedules: [sched({ id: 'a', node: '2000' }), sched({ id: 'b', node: '3000' })], history: [], scheduleLinks }, save() {} };
  const scheduler = new Scheduler({ store, control, cfg: { timezone: 'America/Chicago' } });
  return { sent, store, scheduler, failNext: (n) => (failConnects = n) };
}

test('dropScope "all" also drops hand-made links (never the incoming net)', async () => {
  const { sent, scheduler } = rig(['2000', '3000', '4000'], { 2000: 'a' }, { scheduler: { dropScope: 'all' } });
  const r = await scheduler.preDrop('b');
  assert.deepStrictEqual(r.dropped.sort(), ['2000', '4000']);
  assert.ok(!sent.includes('disconnect 3000'));
});

test('drop-before-connect turned off: nothing is dropped and no early timer is armed', async (t) => {
  const { sent, scheduler } = rig(['2000'], { 2000: 'a' }, { scheduler: { dropBeforeConnect: false } });
  const r = await scheduler.preDrop('b');
  assert.deepStrictEqual(r.dropped, []);
  assert.deepStrictEqual(sent, []);
  await scheduler.apply();
  t.after(() => scheduler._stopTasks());
  const off = scheduler.tasks.length;
  scheduler.store.data.settings.app = { scheduler: { dropBeforeConnect: true } };
  await scheduler.apply();
  assert.strictEqual(scheduler.tasks.length, off + 2, 'one early drop timer per enabled schedule');
  scheduler._stopTasks();
  if (scheduler.maint) scheduler.maint.stop();
});

test('scheduled connects retry the configured number of times', async () => {
  const { sent, scheduler, failNext } = rig([], {}, { scheduler: { attempts: 2, retryDelaySec: 2 } });
  failNext(1);
  const r = await scheduler.fire('a', 'connect', 'cron');
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(sent, ['connect 2000', 'connect 2000']);
});

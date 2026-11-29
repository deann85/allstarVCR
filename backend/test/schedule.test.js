'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { planFor, cronExpr, finalFireStamp } = require('../src/schedule-utils');

const sched = (over = {}) => ({ node: '2000', mode: 'transceive', connect: '19:00', disconnect: '20:30', oneTime: false, days: [1, 3], enabled: true, ...over });

test('weekly schedule produces one cron job per action', () => {
  const steps = planFor(sched());
  assert.deepStrictEqual(steps.map(cronExpr), ['0 19 * * 1,3', '30 20 * * 1,3']);
  assert.deepStrictEqual(planFor(sched({ days: [0, 1, 2, 3, 4, 5, 6] })).map(cronExpr), ['0 19 * * *', '30 20 * * *']);
  assert.deepStrictEqual(planFor(sched({ disconnect: '' })).map((s) => s.action), ['connect']);
});

test('midnight crossover shifts the disconnect day', () => {
  const steps = planFor(sched({ connect: '23:00', disconnect: '01:00', days: [6] }));
  assert.strictEqual(cronExpr(steps[0]), '0 23 * * 6');
  assert.strictEqual(cronExpr(steps[1]), '0 1 * * 0');
  const one = planFor(sched({ oneTime: true, date: '2026-12-31', days: [], connect: '23:30', disconnect: '00:30' }));
  assert.strictEqual(cronExpr(one[1]), '30 0 1 1 *');
  assert.strictEqual(finalFireStamp(sched({ oneTime: true, date: '2026-12-31', days: [], connect: '23:30', disconnect: '00:30' })), '2027-01-01 00:30');
});

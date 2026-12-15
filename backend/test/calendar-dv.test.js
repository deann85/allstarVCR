'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { upcoming, allSchedules } = require('../src/occurrences');
const { widgetData } = require('../src/widget');

const data = {
  schedules: [{ id: 'ecr', label: 'ECR net', node: '27339', mode: 'transceive', connect: '19:00', disconnect: '20:00', days: [0, 1, 2, 3, 4, 5, 6], enabled: true }],
  dvSchedules: [
    { id: 'kcw', label: 'KCW net', mode: 'YSF', room: 'US-KCWide', connect: '20:00', disconnect: '21:00', days: [0, 1, 2, 3, 4, 5, 6], enabled: true },
    { id: 'off', label: 'Hidden', mode: 'DMR', tg: 31665, connect: '18:00', disconnect: '18:30', days: [0, 1, 2, 3, 4, 5, 6], enabled: true, public: false },
  ],
  nets: [],
  settings: { widget: { enabled: true, days: 2 } },
};
const now = new Date('2026-12-15T12:00:00Z');

test('AllStar and digital voice schedules come out on one calendar', () => {
  const occ = upcoming(allSchedules(data), [], { tz: 'America/Chicago', days: 1, now });
  assert.deepEqual(occ.map((o) => o.scheduleId), ['off', 'ecr', 'kcw']);
  const kcw = occ.find((o) => o.scheduleId === 'kcw');
  assert.equal(kcw.kind, 'dv');
  assert.deepEqual(kcw.dv, { mode: 'YSF', short: 'Fusion', target: 'Fusion room US-KCWide' });
  assert.equal(kcw.node, '');
  assert.equal(occ.find((o) => o.scheduleId === 'ecr').kind, undefined);
  assert.equal(occ.find((o) => o.scheduleId === 'off').public, false);
});

test('the public widget lists the digital voice net too, not the hidden one', () => {
  const w = widgetData({ store: { data }, cfg: { timezone: 'America/Chicago', localNode: '1000' }, nodedb: { astdbInfo: () => null }, control: { status: {} }, now });
  const names = w.sessions.map((s) => s.name);
  assert.ok(names.includes('ECR net') && names.includes('KCW net'));
  assert.ok(!names.includes('Hidden'));
  assert.equal(w.sessions.find((s) => s.name === 'KCW net').hub, 'Fusion room US-KCWide');
});

'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { upcoming } = require('../src/occurrences');
const { widgetData, renderHtml, renderSvg } = require('../src/widget');

const TZ = 'America/Chicago';
const NOW = new Date('2026-11-26T01:30:00Z'); // Wed Nov 25, 7:30 PM CST

const sched = (over = {}) => ({ id: 's1', label: 'WIN System', node: '2000', mode: 'transceive', connect: '19:00', disconnect: '20:00', days: [3, 5], oneTime: false, enabled: true, ...over });

test('expands weekly schedules over the next days, marks live, converts to UTC', () => {
  const occ = upcoming([sched()], [], { tz: TZ, days: 7, now: NOW });
  assert.deepStrictEqual(occ.map((o) => [o.date, o.state]), [['2026-11-25', 'live'], ['2026-11-27', 'upcoming']]);
  assert.strictEqual(occ[0].startAt, '2026-11-26T01:00:00.000Z');
  assert.strictEqual(occ[0].endAt, '2026-11-26T02:00:00.000Z');
});

test('overnight session from yesterday still shows while running; finished ones drop off', () => {
  const late = sched({ id: 'late', connect: '23:00', disconnect: '01:00', days: [2] }); // Tue 11pm - Wed 1am
  const atMidnight = new Date('2026-11-25T06:30:00Z'); // Wed 00:30 CST
  assert.deepStrictEqual(upcoming([late], [], { tz: TZ, days: 7, now: atMidnight }).map((o) => [o.date, o.state]), [['2026-11-24', 'live'], ['2026-12-01', 'upcoming']]);
  assert.deepStrictEqual(upcoming([late], [], { tz: TZ, days: 7, now: NOW }).map((o) => o.date), ['2026-12-01']);
});

test('one-time and disabled schedules', () => {
  const occ = upcoming([sched({ id: 'o', oneTime: true, date: '2026-11-28', days: [] }), sched({ id: 'off', enabled: false })], [], { tz: TZ, days: 7, now: NOW });
  assert.deepStrictEqual(occ.map((o) => o.scheduleId), ['o']);
  assert.deepStrictEqual(upcoming([sched({ oneTime: true, date: '2026-12-10', days: [] })], [], { tz: TZ, days: 7, now: NOW }), []);
});

function ctx(schedules, linked = []) {
  return {
    store: { data: { schedules, nets: [{ id: 'n1', name: 'Tuesday <Tech> Net', hub: 'WIN', netControl: 'K6JSI', duration: 60, website: 'https://example.org' }], settings: { widget: { enabled: true, callsign: 'kr4hvs', days: 7 } } } },
    cfg: { timezone: TZ, localNode: '123456' },
    nodedb: { astdbInfo: () => null },
    control: { status: { connections: linked.map((n) => ({ node: n })) } },
    now: NOW,
  };
}

test('widget lists only public connect schedules, escapes HTML, and shows ON AIR only when linked', () => {
  const schedules = [
    sched({ netId: 'n1' }),
    sched({ id: 'private', label: 'Secret', public: false }),
    sched({ id: 'rec', label: 'Record only', recordOnly: true, record: true }),
  ];
  const notLinked = widgetData(ctx(schedules));
  assert.strictEqual(notLinked.callsign, 'KR4HVS');
  assert.deepStrictEqual(notLinked.sessions.map((s) => s.name), ['Tuesday <Tech> Net', 'Tuesday <Tech> Net']);
  assert.strictEqual(notLinked.sessions[0].live, false);
  const d = widgetData(ctx(schedules, ['2000']));
  assert.strictEqual(d.sessions[0].live, true);
  const html = renderHtml(d);
  assert.match(html, /Tuesday &lt;Tech&gt; Net/);
  assert.doesNotMatch(html, /Secret|Record only|<Tech>/);
  assert.match(html, /ON AIR/);
  assert.match(html, /7:00–8:00 PM CT/);
  const svg = renderSvg(d);
  assert.match(svg, /^<\?xml/);
  assert.match(svg, /Tuesday &lt;Tech&gt; Net/);
  assert.doesNotMatch(svg, /<script/i);
});

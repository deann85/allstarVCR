'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { extractNets, convert, categorize } = require('../src/qso1');
const { scheduleTimesFromNet } = require('../src/schedule-utils');

// Wednesday 2026-11-25 12:00 CST (UTC-6). US and EU are both on standard time.
const NOW = new Date('2026-11-25T18:00:00Z');

const net = (over = {}, sched = {}) => ({
  id: 'abc',
  name: 'Test Net',
  status: 'active',
  description: 'A net.',
  net_control_callsign: 'N0CALL',
  website: 'https://example.org',
  region: null,
  country: null,
  endpoints: [
    { protocol: 'allstarlink', network: 'allstarlink', identifier: '2000', is_primary: true, label: 'Hub' },
    { protocol: 'echolink', network: 'conference', identifier: '*TEST*', is_primary: false, label: null },
  ],
  schedules: [{ timezone: 'America/Chicago', recurrence: 'weekly', start_time: '19:00:00', nth_weekday: null, days_of_week: [2], duration_minutes: 60, ...sched }],
  ...over,
});

test('Central Time nets pass through unchanged', () => {
  const { nets } = convert([net()], { tz: 'America/Chicago', now: NOW });
  assert.strictEqual(nets.length, 1);
  assert.deepStrictEqual([nets[0].start, nets[0].days, nets[0].origin], ['19:00', [2], '']);
  assert.strictEqual(nets[0].node, '2000');
  assert.strictEqual(nets[0].id, 'qso1-abc-0');
  assert.match(nets[0].description, /Also on: EchoLink \*TEST\*/);
});

test('New York and UTC convert to Central', () => {
  const ny = convert([net({}, { timezone: 'America/New_York', start_time: '20:00:00', days_of_week: [1] })], { tz: 'America/Chicago', now: NOW }).nets[0];
  assert.deepStrictEqual([ny.start, ny.days, ny.origin], ['19:00', [1], '20:00 America/New_York']);
  // 01:00 UTC Tuesday = 19:00 CST Monday
  const utc = convert([net({}, { timezone: 'UTC', start_time: '01:00:00', days_of_week: [2] })], { tz: 'America/Chicago', now: NOW }).nets[0];
  assert.deepStrictEqual([utc.start, utc.days], ['19:00', [1]]);
});

test('Manila (UTC+8) shifts to the previous day in Central', () => {
  // Saturday 06:00 Manila = Friday 16:00 CST
  const m = convert([net({}, { timezone: 'Asia/Manila', start_time: '06:00:00', days_of_week: [6] })], { tz: 'America/Chicago', now: NOW }).nets[0];
  assert.deepStrictEqual([m.start, m.days], ['16:00', [5]]);
});

test('daily nets cover all seven days', () => {
  const d = convert([net({}, { recurrence: 'daily', days_of_week: [0, 1, 2, 3, 4, 5, 6] })], { tz: 'America/Chicago', now: NOW }).nets[0];
  assert.deepStrictEqual(d.days, [0, 1, 2, 3, 4, 5, 6]);
});

test('monthly nth weekday becomes concrete CT dates', () => {
  // 1st Saturday 09:00 Manila = the Friday before, 19:00 CST
  const m = convert([net({}, { timezone: 'Asia/Manila', recurrence: 'monthly_nth', nth_weekday: 1, start_time: '09:00:00', days_of_week: [6] })], { tz: 'America/Chicago', now: NOW }).nets[0];
  assert.strictEqual(m.start, '19:00');
  assert.deepStrictEqual(m.days, []);
  // From the start of this month (Nov 25 "now"), so the month view shows the whole month:
  assert.strictEqual(m.dates[0], '2026-11-06'); // Sat Nov 7 Manila (already past)
  assert.strictEqual(m.dates[1], '2026-12-04'); // Sat Dec 5 Manila
  assert.ok(m.dates.every((d) => new Date(`${d}T12:00:00Z`).getUTCDay() === 5));
  assert.match(m.recurrenceLabel, /1st Saturday monthly/);
  // A 2nd-Tuesday Central net
  const c = convert([net({}, { recurrence: 'monthly_nth', nth_weekday: 2, days_of_week: [2] })], { tz: 'America/Chicago', now: NOW }).nets[0];
  assert.deepStrictEqual(c.dates.slice(0, 3), ['2026-11-10', '2026-12-08', '2027-01-12']);
});

test('skips inactive, one-time, unknown rules and nets without an AllStar node', () => {
  const r = convert(
    [
      net({ id: 'a', status: 'maybe_inactive' }),
      net({ id: 'b' }, { recurrence: 'one_time' }),
      net({ id: 'c' }, { recurrence: 'monthly_nth', nth_weekday: 0, days_of_week: [0] }),
      net({ id: 'd', endpoints: [{ protocol: 'dmr', identifier: '91' }] }),
      net({ id: 'e' }, { timezone: 'Not/AZone' }),
    ],
    { tz: 'America/Chicago', now: NOW }
  );
  assert.strictEqual(r.nets.length, 0);
  assert.deepStrictEqual(r.skipped, { inactive: 1, oneTime: 1, unsupported: 2, noNode: 1, duplicate: 0 });
});

test('the same session listed in two timezones is merged', () => {
  const n = net({}, {});
  n.schedules = [
    { timezone: 'UTC', recurrence: 'weekly', start_time: '01:00:00', days_of_week: [0, 1, 2, 3, 4, 5, 6], duration_minutes: 120 },
    { timezone: 'Asia/Manila', recurrence: 'weekly', start_time: '09:00:00', days_of_week: [0, 1, 2, 3, 4, 5, 6], duration_minutes: 120 },
    { timezone: 'America/New_York', recurrence: 'weekly', start_time: '21:00:00', days_of_week: [0, 1, 2, 3, 4, 5, 6], duration_minutes: 120 },
  ];
  const r = convert([n], { tz: 'America/Chicago', now: NOW });
  assert.deepStrictEqual(r.nets.map((x) => x.start), ['19:00', '20:00']);
  assert.deepStrictEqual(r.nets[0].days, [0, 1, 2, 3, 4, 5, 6]);
  assert.strictEqual(r.skipped.duplicate, 1);
});

test('extracts the nets list from a Next.js RSC page', () => {
  const payload = `17:["$","$L1c",null,${JSON.stringify({ nets: [net()] })}]`;
  const half = Math.floor(payload.length / 2);
  const html = [payload.slice(0, half), payload.slice(half)]
    .map((c) => `<script>self.__next_f.push([1,${JSON.stringify(c)}])</script>`)
    .join('');
  const nets = extractNets(html);
  assert.strictEqual(nets.length, 1);
  assert.strictEqual(nets[0].name, 'Test Net');
  assert.throws(() => extractNets('<html></html>'), /format changed/);
});

test('category inference', () => {
  assert.strictEqual(categorize('County ARES Net'), 'emergency');
  assert.strictEqual(categorize('SKYWARN Weather Net'), 'weather');
  assert.strictEqual(categorize('Saturday am swap shop'), 'swap');
  assert.strictEqual(categorize('Tuesday Tech Net'), 'technical');
  assert.strictEqual(categorize('Coffee Break Net'), 'social');
  assert.strictEqual(categorize('Sunday Night Net'), 'general');
});

test('auto-tune times follow the net, including early connect across midnight', () => {
  assert.deepStrictEqual(scheduleTimesFromNet({ start: '19:00', duration: 60, days: [2] }, 5), { connect: '18:55', disconnect: '20:00', days: [2] });
  assert.deepStrictEqual(scheduleTimesFromNet({ start: '00:00', duration: 30, days: [0, 3] }, 10), { connect: '23:50', disconnect: '00:30', days: [2, 6] });
});

test('nodes read allstarVCR\'s cached copy (JSON) and identify as allstarVCR', async (t) => {
  const http = require('http');
  const { fetchQso1, CACHE_URL } = require('../src/qso1');
  assert.match(CACHE_URL, /^https:\/\/allstarvcr\.com\//);
  let ua = '';
  const srv = http.createServer((req, res) => {
    ua = req.headers['user-agent'];
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ format: 1, source: 'https://qso1.net/nets/allstarlink', count: 1, nets: [net()] }));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  const r = await fetchQso1({ tz: 'America/Chicago', url: `http://127.0.0.1:${srv.address().port}/data/qso1-allstarlink.json`, version: '1.1.4' });
  assert.strictEqual(r.fetched, 1);
  assert.strictEqual(r.nets.length, 1);
  assert.match(ua, /^allstarVCR\/1\.1\.4 /);
});

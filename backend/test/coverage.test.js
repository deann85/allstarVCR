'use strict';
/**
 * Scheduler Coverage view: gaps, overlaps, suggestions (frontend/src/lib/coverage.js, plain ESM) on top of
 * the server's own session expansion (src/occurrences.js), including daylight-saving days.
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { pathToFileURL } = require('url');
const { upcoming, netSessions, dayBounds, scheduleOverlaps } = require('../src/occurrences');

const TZ = 'America/Chicago';
let cov;
test.before(async () => {
  cov = await import(pathToFileURL(path.join(__dirname, '../../frontend/src/lib/coverage.js')).href);
});

const sched = (id, days, connect, disconnect, extra = {}) => ({ id, label: id, node: String(1000 + id.length), connect, disconnect, days, oneTime: false, enabled: true, localNode: '', ...extra });
/** The view's pipeline: sessions for [from-1, to+1] in node time, days in the view's zone. */
function coverage(schedules, from, to, { zone = TZ, countAll = false, nets = [] } = {}) {
  const lo = addDays(from, -1);
  const hi = addDays(to, 1);
  const occ = upcoming(schedules, nets, { tz: TZ, from: lo, to: hi });
  const blocks = cov.toBlocks(occ);
  return { occ, days: dayBounds(from, to, zone).map((d) => cov.dayCoverage(d, blocks, { countAll })) };
}
const addDays = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
const t = (date, hhmm, zone = TZ) => require('../src/time').zonedToUtc(date, hhmm, zone).getTime();
const spans = (list, date, zone = TZ) => list.map((x) => `${cov.hhmm(zone, x.s)}-${cov.hhmm(zone, x.e, t(addDays(date, 1), '00:00', zone))}`);

// 2027-01-04 is a Monday.
const WEEK = [
  sched('late', [1], '22:00', '01:00'), // Monday night, crosses midnight
  sched('morning', [2], '08:00', '10:00'), // Tuesday
  sched('overlap', [2], '09:30', '11:00'), // Tuesday, 30 min over "morning"
  sched('spare', [2], '12:00', '13:00', { localNode: '1999' }), // recording node: not carried
];

test('gaps and overlaps: a net over midnight, two overlapping, a day with nothing', () => {
  const { days } = coverage(WEEK, '2027-01-04', '2027-01-06');
  const [mon, tue, wed] = days;
  assert.deepStrictEqual(spans(mon.gaps, mon.date), ['00:00-22:00']);
  assert.deepStrictEqual(spans(tue.gaps, tue.date), ['01:00-08:00', '11:00-24:00'], 'the Monday net covers Tuesday 00:00-01:00; the gap ends at 24:00');
  assert.deepStrictEqual(spans(tue.overlaps, tue.date), ['09:30-10:00']);
  assert.deepStrictEqual(tue.overlaps[0].names.sort(), ['morning', 'overlap']);
  assert.deepStrictEqual(spans(wed.gaps, wed.date), ['00:00-24:00']);
  assert.equal(wed.uncovered, 24 * 3600e3);
  assert.equal(tue.items.find((b) => b.label === 'spare').counts, false, 'a recording-node schedule is drawn but not counted');
  assert.ok(tue.lanes >= 2, 'overlapping nets go in separate lanes');
  const s = cov.summarize(days);
  assert.equal(s.withGaps, 3);
  assert.equal(cov.fmtSpan(s.uncovered), '66h'); // 22 + 20 + 24
});

test('"count all" counts the recording-node schedule', () => {
  const tue = coverage(WEEK, '2027-01-05', '2027-01-05', { countAll: true }).days[0];
  assert.deepStrictEqual(spans(tue.gaps, tue.date), ['01:00-08:00', '11:00-12:00', '13:00-24:00']);
});

test('the same week seen in UTC days', () => {
  const tue = coverage(WEEK, '2027-01-05', '2027-01-05', { zone: 'UTC' }).days[0];
  // Monday 22:00-01:00 CST = Tue 04:00-07:00 UTC; morning 14:00-16:00; overlap 15:30-17:00 UTC.
  assert.deepStrictEqual(spans(tue.gaps, tue.date, 'UTC'), ['00:00-04:00', '07:00-14:00', '17:00-24:00']);
});

test('daylight saving: a 23-hour and a 25-hour day in Chicago', () => {
  const spring = coverage([sched('night', [0], '01:00', '04:00')], '2027-03-14', '2027-03-14').days[0];
  assert.equal(spring.e0 - spring.s0, 23 * 3600e3);
  assert.equal(spring.uncovered, (23 - 2) * 3600e3, '01:00-04:00 is only two real hours that night');
  const fall = coverage([sched('night', [0], '01:00', '04:00')], '2027-11-07', '2027-11-07').days[0];
  assert.equal(fall.e0 - fall.s0, 25 * 3600e3);
  assert.equal(fall.uncovered, (25 - 4) * 3600e3, '01:00-04:00 is four real hours that night');
  assert.deepStrictEqual(spans(fall.gaps, fall.date), ['00:00-01:00', '04:00-24:00']);
});

test('an imported net keeps its own zone across a clock change', () => {
  // Listed as Tuesdays 00:00 UTC; in Chicago that is Monday 18:00 in winter and 19:00 after March 14.
  const net = { id: 'q1', name: 'UTC Net', node: '27339', days: [1], dates: [], start: '18:00', duration: 60, origin: '00:00 UTC', category: 'general' };
  const s = netSessions([net], { tz: TZ, from: '2027-03-08', to: '2027-03-15' });
  const local = s.map((x) => `${require('../src/time').ctStamp(TZ, new Date(x.startAt))}`);
  assert.deepStrictEqual(local, ['2027-03-08 18:00', '2027-03-15 19:00']);
});

test('suggestions: only nets that fit a gap, best first, and nothing already scheduled', () => {
  const { occ, days } = coverage(WEEK, '2027-01-05', '2027-01-05');
  const tue = days[0];
  const gap = tue.gaps.find((g) => cov.hhmm(TZ, g.s) === '11:00');
  const n = (netId, name, node, a, b) => ({ netId, name, node, category: 'general', startAt: new Date(t('2027-01-05', a)).toISOString(), endAt: new Date(t('2027-01-05', b)).toISOString() });
  const sessions = [
    n('x', 'Xray Net', '2001', '12:00', '13:00'), // fits, 60
    n('y', 'Yankee Net', '2002', '10:30', '12:00'), // fills 60, clashes 30 with "overlap"
    n('z', 'Zulu Net', '2003', '13:00', '15:00'), // fits, 120
    n('w', 'Whiskey Net', '2004', '02:00', '03:00'), // another gap
    n('tuned', 'Already On', '2005', '14:00', '15:00'), // already scheduled by net id
    n('same', 'Same Node', '1007', '09:45', '10:45'), // same node as "overlap" (1007) starting 15 min after it
  ];
  const cands = cov.candidates(sessions, [...WEEK, { id: 's9', enabled: true, netId: 'tuned' }], occ);
  assert.deepStrictEqual(cands.map((c) => c.netId).sort(), ['w', 'x', 'y', 'z']);
  const list = cov.suggestFor(gap, cands, tue.counted);
  assert.deepStrictEqual(list.map((c) => c.netId), ['z', 'x', 'y']);
  assert.deepStrictEqual([list[2].fill, list[2].clash, list[2].clashWith], [60, 30, ['overlap']]);
});

test('a gap becomes a weekly schedule in node time, 5 to 720 minutes long', () => {
  const g = (a, b) => ({ s: t('2027-01-05', a), e: t('2027-01-05', b) });
  assert.deepStrictEqual(cov.gapPrefill(g('11:00', '13:30'), TZ), { days: [2], connect: '11:00', disconnect: '13:30', minutes: 150 });
  assert.equal(cov.gapPrefill(g('11:00', '11:02'), TZ).minutes, 5);
  const long = cov.gapPrefill({ s: t('2027-01-05', '11:00'), e: t('2027-01-06', '00:00') }, TZ);
  assert.deepStrictEqual([long.minutes, long.disconnect], [720, '23:00']);
  // A UTC-view gap still lands on node time: Tue 02:00 UTC = Mon 20:00 in Chicago.
  assert.deepStrictEqual(cov.gapPrefill({ s: t('2027-01-05', '02:00', 'UTC'), e: t('2027-01-05', '03:00', 'UTC') }, TZ).connect, '20:00');
});

test('the overlap check names the schedules a new one would clash with', () => {
  const now = new Date(t('2027-01-04', '00:00'));
  const hit = scheduleOverlaps(sched('new', [2], '08:30', '09:15'), WEEK, [], { tz: TZ, now });
  assert.deepStrictEqual(hit.map((h) => h.label), ['morning']);
  assert.equal(hit[0].times, 4, 'every Tuesday in the next 4 weeks');
  assert.equal(hit[0].minutes, 4 * 45);
  assert.deepStrictEqual(scheduleOverlaps(sched('new', [2], '11:00', '12:00'), WEEK, [], { tz: TZ, now }), [], 'touching end to start is not an overlap');
  assert.deepStrictEqual(scheduleOverlaps(sched('new', [2], '09:00', '09:45', { recordOnly: true }), WEEK, [], { tz: TZ, now }), [], 'record-only never clashes');
  assert.deepStrictEqual(scheduleOverlaps(sched('new', [2], '12:00', '12:30'), WEEK, [], { tz: TZ, now }), [], 'the recording-node schedule is not a clash');
});

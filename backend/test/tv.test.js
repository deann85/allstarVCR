'use strict';
/** TV station (src/tv.js): settings, time windows, ads and their limits, programs, cues, the as-run log. */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { TvStation, sanitizeSettings, inWindow, DEFAULTS } = require('../src/tv');

const TZ = 'America/Chicago';
// Wednesday 2026-12-02 19:30 Central (01:30 UTC the next day)
const WED_1930 = new Date('2026-12-03T01:30:00Z');

function fresh() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-'));
  const store = { data: {}, save() {} };
  const media = {
    list: [
      { id: 'pic', kind: 'image', name: 'Logo card', seconds: null },
      { id: 'vid', kind: 'video', name: 'Spot', seconds: null, duration: 30, sound: true },
      { id: 'show', kind: 'video', name: 'Club show', seconds: null, duration: 600 },
    ],
  };
  return { dir, store, tv: new TvStation({ store, dataDir: dir, media, tz: () => TZ }) };
}

test('settings: clamped, unknown values fall back, old ones kept', () => {
  const s = sanitizeSettings({ output: { size: '4k', fps: 60, kbps: 99999 }, bug: { corner: 'middle', opacity: 5 }, ticker: { on: true, items: [{ text: ' Hello\nworld ' }, { text: '' }] } }, DEFAULTS);
  assert.deepStrictEqual(s.output, { size: '720', fps: 15, kbps: 9000, hw: DEFAULTS.output.hw });
  assert.deepStrictEqual([s.bug.corner, s.bug.opacity], ['tr', 15]);
  assert.equal(s.ticker.items.length, 1);
  assert.equal(s.ticker.items[0].text, 'Hello world');
  assert.ok(s.ticker.items[0].id);
  const again = sanitizeSettings({ bug: { on: false } }, s);
  assert.equal(again.ticker.on, true, 'a partial save keeps the rest');
  assert.equal(again.bug.on, false);
});

test('time windows: dates, days, hours across midnight', () => {
  const w = (o) => ({ startDate: '', endDate: '', days: [], from: '', to: '', ...o });
  assert.ok(inWindow(w({}), TZ, WED_1930));
  assert.ok(inWindow(w({ days: [3] }), TZ, WED_1930));
  assert.ok(!inWindow(w({ days: [4] }), TZ, WED_1930), 'in Chicago it is still Wednesday');
  assert.ok(inWindow(w({ from: '19:00', to: '20:00' }), TZ, WED_1930));
  assert.ok(!inWindow(w({ from: '20:00', to: '21:00' }), TZ, WED_1930));
  assert.ok(inWindow(w({ from: '22:00', to: '02:00', days: [3] }), TZ, new Date('2026-12-03T07:30:00Z')), '01:30 Thursday belongs to Wednesday night');
  assert.ok(!inWindow(w({ startDate: '2026-12-03' }), TZ, WED_1930));
  assert.ok(!inWindow(w({ endDate: '2026-12-01' }), TZ, WED_1930));
});

test('ads: need a picture or video; window and limit per hour decide what may run', () => {
  const { tv } = fresh();
  assert.throws(() => tv.add('ads', { name: 'x', mediaId: 'nope' }), /Pick a picture/);
  const a = tv.add('ads', { name: 'Hamfest', sponsor: 'Elk River Radio', mediaId: 'vid', maxPerHour: 2, days: [3] });
  const b = tv.add('ads', { name: 'Banner', sponsor: 'Shop', mediaId: 'pic', placement: 'banner', from: '08:00', to: '12:00' });
  assert.deepStrictEqual(tv.adsNow(WED_1930).map((x) => x.id), [a.id], 'the banner is outside its hours');
  assert.equal(tv.adsNow(WED_1930)[0].media.sound, true);
  tv.played({ kind: 'ad', id: a.id, mediaId: 'vid' });
  tv.played({ kind: 'ad', id: a.id, mediaId: 'vid' });
  assert.deepStrictEqual(tv.adsNow(new Date()).filter((x) => x.id === a.id).length, 0, 'two plays this hour: limit reached');
  tv.update('ads', b.id, { enabled: false });
  assert.equal(tv.data.ads.find((x) => x.id === b.id).enabled, false);
});

test('programs: at a time (resuming part way) and when a net starts', () => {
  const { tv } = fresh();
  assert.throws(() => tv.add('programs', { name: 'x', mediaIds: ['pic'], when: 'time' }), /time/);
  const p = tv.add('programs', { name: 'Club show', mediaIds: ['pic', 'show'], when: 'time', time: '19:25', days: [3] });
  const on = tv.programNow(WED_1930, [], 20);
  assert.equal(on.id, p.id);
  assert.deepStrictEqual(on.items.map((i) => [i.id, i.at, i.length]), [['pic', 0, 20], ['show', 20, 600]]);
  assert.equal(on.startAt, '2026-12-03T01:25:00.000Z');
  assert.equal(tv.programNow(new Date('2026-12-03T01:36:00Z'), [], 20), null, 'over after 620 s');
  const bumper = tv.add('programs', { name: 'Intro', mediaIds: ['vid'], when: 'net', scheduleId: 's1' });
  tv.update('programs', p.id, { enabled: false });
  const starts = [{ at: '2026-12-03T01:29:50Z', scheduleId: 's1' }];
  assert.equal(tv.programNow(WED_1930, starts).id, bumper.id);
  assert.equal(tv.programNow(WED_1930, [{ at: '2026-12-03T01:29:50Z', scheduleId: 's2' }]), null, 'a different net');
  tv.forgetMedia('vid');
  assert.equal(tv.data.programs.find((x) => x.id === bumper.id), undefined, 'a program with nothing left goes');
});

test('cues: a new page gets none of the old ones; slates', () => {
  const { tv } = fresh();
  const first = tv.cuesSince(0);
  assert.deepStrictEqual(first.cues, []);
  tv.cue({ type: 'third', line1: 'KO4DDG', line2: 'Net control' });
  tv.cue({ type: 'break' });
  assert.throws(() => tv.cue({ type: 'nope' }), /Unknown/);
  const next = tv.cuesSince(first.n);
  assert.deepStrictEqual(next.cues.map((c) => c.type), ['third', 'break']);
  assert.deepStrictEqual(tv.cuesSince(next.n).cues, []);
  assert.equal(tv.setSlate({ text: '' }).slate.text, 'We’ll be right back');
  assert.equal(tv.setSlate({ off: true }).slate, null);
});

test('as-run log: rows by date and sponsor, CSV', () => {
  const { tv, dir } = fresh();
  const a = tv.add('ads', { name: 'Hamfest, "big"', sponsor: 'Elk River Radio', mediaId: 'vid' });
  tv.played({ kind: 'ad', id: a.id, mediaId: 'vid' });
  tv.played({ kind: 'break', mediaId: 'pic' });
  tv.played({ kind: 'break' });
  const rows = tv.asRun({});
  assert.deepStrictEqual(rows.map((r) => r.kind), ['break', 'break', 'ad']);
  assert.equal(rows[0].name, 'Radar');
  assert.equal(tv.asRun({ sponsor: 'Elk River Radio' }).length, 1);
  assert.equal(tv.asRun({ from: '2000-01-01', to: '2000-01-02' }).length, 0);
  const csv = tv.asRunCsv({ kind: 'ad' }).split('\r\n');
  assert.equal(csv[0], 'Date,Time,Kind,Name,Sponsor,Placement,Picture or video');
  assert.match(csv[1], /,ad,"Hamfest, ""big""",Elk River Radio,break,Spot$/);
  assert.ok(fs.existsSync(path.join(dir, 'tv-asrun.jsonl')));
});

test('programs from the control room: play now (also a turned-off one), skip', () => {
  const { tv } = fresh();
  const p = tv.add('programs', { name: 'Replay', mediaIds: ['vid'], when: 'time', time: '03:00', enabled: false });
  assert.equal(tv.programNow(), null);
  tv.cue({ type: 'program', id: p.id });
  assert.equal(tv.programNow().id, p.id);
  tv.cue({ type: 'skip' });
  assert.equal(tv.programNow(), null);
});

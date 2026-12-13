'use strict';
// Empty nets: scheduled recordings with almost no sound are discarded and counted against the schedule.
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { Recorder } = require('../src/recorder');
const silence = require('../src/silence');
const misses = require('../src/net-misses');

const RATE = 8000;

/** 16-bit mono PCM WAV: `pad` s of silence, a 1 kHz tone of `toneSec`, `pad` s of silence. */
function wavBuf(toneSec, pad = 20) {
  const total = Math.round((toneSec + 2 * pad) * RATE);
  const data = Buffer.alloc(total * 2);
  const from = pad * RATE;
  const to = from + Math.round(toneSec * RATE);
  for (let i = from; i < to; i++) data.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 1000 * i) / RATE) * 10000), i * 2);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + data.length, 4);
  h.write('WAVE', 8);
  h.write('fmt ', 12);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); // PCM
  h.writeUInt16LE(1, 22); // mono
  h.writeUInt32LE(RATE, 24);
  h.writeUInt32LE(RATE * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

function setup(app = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'emptynet-test-'));
  const lame = path.join(dir, 'fake-lame'); // stands in for lame: writes the output file
  fs.writeFileSync(lame, '#!/bin/sh\nfor a; do out="$a"; done\nhead -c 3000 /dev/zero > "$out"\n', { mode: 0o755 });
  const store = {
    data: { recordings: [], schedules: [{ id: 's1', node: '2000', connect: '19:00', days: [2] }], settings: { recordings: { keepDays: 0 }, app } },
    save() {},
  };
  const cfg = { dataDir: dir, recordSpoolDir: dir, recordDropGraceSec: 30, localNode: '123456', timezone: 'America/Chicago', lameBin: lame };
  const ami = { connected: true, send: async () => ({ headers: { Response: 'Success' } }) };
  const recorder = new Recorder({ ami, control: new EventEmitter(), store, cfg });
  let n = 0;
  const finish = async (toneSec, { source = 'schedule', occurrence = '2026-12-08', scheduleId = 's1' } = {}) => {
    const id = `t${++n}`;
    const wav = path.join(dir, `${id}.wav`);
    fs.writeFileSync(wav, wavBuf(toneSec));
    const rec = { id, label: 'Test net', startedAt: new Date(Date.now() - 1000).toISOString(), maxMinutes: 60, status: 'recording', talkers: [], wav, source, scheduleId, occurrence };
    store.data.recordings.unshift(rec);
    await recorder._finalize(rec);
    return rec;
  };
  const sch = () => store.data.schedules[0];
  const done = () => fs.rmSync(dir, { recursive: true, force: true });
  return { recorder, store, finish, sch, done, dir };
}

test('measure() counts seconds of sound, not length', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'emptynet-test-'));
  const f = path.join(dir, 'a.wav');
  fs.writeFileSync(f, wavBuf(12, 30));
  const m = silence.measure(f);
  assert.ok(Math.abs(m.soundSec - 12) <= 0.2, `soundSec ${m.soundSec}`);
  assert.ok(Math.abs(m.lengthSec - 72) < 0.01);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('empty nets are discarded and counted once per occurrence; a heard net resets the streak', async () => {
  const t = setup();
  try {
    // 1. 5 s of sound: discarded, no file, raw audio deleted, streak 1
    const a = await t.finish(5);
    assert.strictEqual(a.status, 'discarded');
    assert.ok(!a.file, 'no published file');
    assert.ok(!fs.existsSync(a.wav), 'raw audio deleted');
    assert.strictEqual(a.durationSec, 0);
    assert.strictEqual(a.soundSec, 5);
    assert.match(a.discardReason, /^No net heard: 5 s of audio in 1 min \(needs 180 s\)$/);
    assert.strictEqual(t.sch().missStreak, 1);
    assert.strictEqual(t.sch().lastMissOcc, '2026-12-08');

    // 2. an empty second part of the SAME occurrence: discarded, streak stays 1
    const b = await t.finish(0);
    assert.strictEqual(b.status, 'discarded');
    assert.strictEqual(t.sch().missStreak, 1);
    assert.strictEqual(t.sch().missTotal, 1);

    // 3. another occurrence with 100 s of sound: streak 2 (and flagged at the default of 2)
    await t.finish(100, { occurrence: '2026-12-15' });
    assert.strictEqual(t.sch().missStreak, 2);
    assert.strictEqual(t.sch().missTotal, 2);
    assert.strictEqual(misses.view(t.sch(), 2).flagged, true);

    // 4. 240 s of sound: kept, soundSec ~240, streak back to 0
    const d = await t.finish(240, { occurrence: '2026-12-22' });
    assert.strictEqual(d.status, 'ready', d.error);
    assert.ok(d.file && fs.existsSync(path.join(t.recorder.dir, d.file)));
    assert.ok(Math.abs(d.soundSec - 240) <= 1, `soundSec ${d.soundSec}`);
    assert.strictEqual(t.sch().missStreak, 0);
    assert.strictEqual(t.sch().missTotal, 2);
    assert.ok(t.sch().lastHeardAt);
    assert.strictEqual(misses.view(t.sch(), 2).flagged, false);

    // 5. the tail of that kept occurrence: 40 s kept (bar 30), 10 s discarded without counting a miss
    const e = await t.finish(40, { occurrence: '2026-12-22' });
    assert.strictEqual(e.status, 'ready', e.error);
    const f = await t.finish(10, { occurrence: '2026-12-22' });
    assert.strictEqual(f.status, 'discarded');
    assert.match(f.discardReason, /needs 30 s/);
    assert.strictEqual(t.sch().missStreak, 0);
    assert.strictEqual(t.sch().missTotal, 2);

    // 6. a recording started by hand with 5 s of sound is kept
    const g = await t.finish(5, { source: 'manual', scheduleId: '' });
    assert.strictEqual(g.status, 'ready', g.error);
  } finally {
    t.done();
  }
});

test('with the setting at 0 every recording is kept', async () => {
  const t = setup({ recorder: { minNetSoundSec: 0 } });
  try {
    const a = await t.finish(0);
    const b = await t.finish(5, { occurrence: '2026-12-15' });
    assert.strictEqual(a.status, 'ready', a.error);
    assert.strictEqual(b.status, 'ready', b.error);
    assert.strictEqual(t.sch().missStreak, 0);
  } finally {
    t.done();
  }
});

test('auto-clean by age removes discarded rows too', async () => {
  const t = setup();
  try {
    const a = await t.finish(5);
    a.startedAt = new Date(Date.now() - 40 * 86400e3).toISOString();
    t.store.data.settings.recordings.keepDays = 30;
    assert.strictEqual(t.recorder.prune(), 1);
    assert.strictEqual(t.store.data.recordings.length, 0);
  } finally {
    t.done();
  }
});

test('editing a schedule\'s node or times resets its streak; other edits do not', () => {
  const prev = { node: '2000', connect: '19:00', disconnect: '20:00', oneTime: false, date: '', days: [2], missStreak: 3, missTotal: 5 };
  const label = { ...prev, label: 'New name' };
  misses.resetOnEdit(prev, label);
  assert.strictEqual(label.missStreak, 3);
  const moved = { ...prev, node: '2001' };
  misses.resetOnEdit(prev, moved);
  assert.strictEqual(moved.missStreak, 0);
  assert.strictEqual(moved.missTotal, 5);
  const days = { ...prev, days: [2, 4] };
  misses.resetOnEdit(prev, days);
  assert.strictEqual(days.missStreak, 0);
});

test('a recording without an occurrence (from before the upgrade) uses its start date in node time', () => {
  assert.strictEqual(misses.occurrenceOf({ startedAt: '2026-12-09T01:30:00Z' }, 'America/Chicago'), '2026-12-08');
});

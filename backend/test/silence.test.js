'use strict';
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const silence = require('../src/silence');
const { Recorder } = require('../src/recorder');

const RATE = 8000;

/** A 16-bit mono 8 kHz WAV: `sound` is a list of [from, to] seconds with a 440 Hz tone, the rest
 * is near-silent noise (what an idle link sounds like). */
function makeWav(file, totalSec, sound) {
  const n = Math.round(totalSec * RATE);
  const data = Buffer.alloc(n * 2);
  let seed = 1;
  for (let i = 0; i < n; i++) {
    const t = i / RATE;
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    let v = (seed % 21) - 10; // about -70 dBFS of hiss
    if (sound.some(([a, b]) => t >= a && t < b)) v += Math.round(8000 * Math.sin(2 * Math.PI * 440 * t));
    data.writeInt16LE(v, i * 2);
  }
  const head = Buffer.alloc(44);
  head.write('RIFF', 0, 'ascii');
  head.writeUInt32LE(36 + data.length, 4);
  head.write('WAVEfmt ', 8, 'ascii');
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(RATE, 24);
  head.writeUInt32LE(RATE * 2, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write('data', 36, 'ascii');
  head.writeUInt32LE(data.length, 40);
  fs.writeFileSync(file, Buffer.concat([head, data]));
}

/** A net: transmissions of 20 s with 4 s between them (under the gap cut), from..to. */
const net = (from, to) => {
  const out = [];
  for (let t = from; t + 20 <= to; t += 24) out.push([t, t + 20]);
  return out;
};

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'silence-test-'));
const near = (a, b, tol = 1.2) => assert.ok(Math.abs(a - b) <= tol, `${a} is not within ${tol} of ${b}`);

test('cuts the quiet start (with a hub ID in it) and the quiet end', () => {
  const d = tmp();
  const src = path.join(d, 'a.wav');
  // 10 minutes of nothing but a 5 s ID at 2:00, the net 10:00-20:00, then 2 minutes of dead air.
  makeWav(src, 1320, [[120, 125], ...net(600, 1200)]);
  const r = silence.trimFile(src, path.join(d, 'b.wav'), 'edges');
  assert.ok(r, 'something was removed');
  near(r.startSec, 599);
  near(r.endSec, 1320 - 1197); // last transmission ends at 1196 s, plus 1 s
  assert.strictEqual(r.gaps, 0);
  const info = silence.wavInfo(path.join(d, 'b.wav'));
  near(info.dataBytes / info.bytesPerSec, r.durationSec, 0.05);
  near(r.durationSec, 1197 - 599);
  fs.rmSync(d, { recursive: true, force: true });
});

test('"gaps" also shortens a long pause in the middle; "edges" keeps it', () => {
  const d = tmp();
  const src = path.join(d, 'a.wav');
  // net 0:30-5:00, a 4-minute pause, net again 9:00-14:00
  makeWav(src, 900, [...net(30, 300), ...net(540, 840)]);
  const edges = silence.trimFile(src, path.join(d, 'e.wav'), 'edges');
  const gaps = silence.trimFile(src, path.join(d, 'g.wav'), 'gaps');
  assert.strictEqual(edges.gaps, 0);
  assert.strictEqual(gaps.gaps, 1);
  near(gaps.removedSec - edges.removedSec, 540 - 290 - 2, 1.5);
  fs.rmSync(d, { recursive: true, force: true });
});

test('"gaps" shortens a short pause between transmissions to about 2 s and keeps the timeline right', () => {
  const d = tmp();
  const src = path.join(d, 'a.wav');
  // net 0:20-0:50 and 1:00-1:40 with a 10 s pause between them; 20 s of dead air at each end
  makeWav(src, 120, [[20, 50], [60, 100]]);
  const r = silence.trimFile(src, path.join(d, 'g.wav'), 'gaps');
  assert.strictEqual(r.gaps, 1);
  const mid = r.cuts.find((c) => c.from > 40 && c.to < 70);
  near(mid.to - mid.from, 10 - silence.KEEP_SEC, 0.6);
  // the second transmission now starts about 2 s after the first ends
  const mapped = silence.mapTalkers([{ start: 20, end: 50 }, { start: 60, end: 100 }], r.cuts);
  near(mapped[1].start - mapped[0].end, silence.KEEP_SEC, 0.8);
  const edges = silence.trimFile(src, path.join(d, 'e.wav'), 'edges');
  assert.ok(!r.gaps || r.durationSec < edges.durationSec - 5);
  fs.rmSync(d, { recursive: true, force: true });
});

test('leaves a recording alone when it is all silence, or there is little to remove, or mode is off', () => {
  const d = tmp();
  makeWav(path.join(d, 'quiet.wav'), 120, []);
  assert.strictEqual(silence.trimFile(path.join(d, 'quiet.wav'), path.join(d, 'x.wav'), 'edges'), null);
  makeWav(path.join(d, 'busy.wav'), 120, net(2, 118));
  assert.strictEqual(silence.trimFile(path.join(d, 'busy.wav'), path.join(d, 'x.wav'), 'edges'), null);
  makeWav(path.join(d, 'late.wav'), 300, net(200, 290));
  assert.strictEqual(silence.trimFile(path.join(d, 'late.wav'), path.join(d, 'x.wav'), 'off'), null);
  assert.ok(!fs.existsSync(path.join(d, 'x.wav')));
  fs.rmSync(d, { recursive: true, force: true });
});

test('with only short bursts (no real net), just the plain silence at the ends goes', () => {
  const d = tmp();
  makeWav(path.join(d, 'a.wav'), 400, [[200, 205]]);
  const r = silence.trimFile(path.join(d, 'a.wav'), path.join(d, 'b.wav'), 'edges');
  near(r.startSec, 199);
  near(r.durationSec, 7);
  fs.rmSync(d, { recursive: true, force: true });
});

test('talker timeline moves with the cuts', () => {
  const cuts = [{ from: 0, to: 600 }, { from: 900, to: 1100 }];
  assert.strictEqual(silence.mapTime(650, cuts), 50);
  assert.strictEqual(silence.mapTime(1150, cuts), 350);
  assert.strictEqual(silence.mapTime(1000, cuts), 300); // inside a cut: where the cut is
  const t = silence.mapTalkers(
    [
      { start: 120, end: 125, node: '2741853' }, // the ID in the cut: dropped
      { start: 610, end: 630, node: '2741853' },
      { start: 1120, end: 1140, node: '2741853' },
    ],
    cuts
  );
  assert.deepStrictEqual(t.map((s) => [s.start, s.end]), [
    [10, 30],
    [320, 340],
  ]);
});

test('a finished recording is trimmed and its timeline shifted (recorder)', async () => {
  const d = tmp();
  const wav = path.join(d, 'r1.wav');
  makeWav(wav, 800, [[60, 64], ...net(600, 780)]);
  const store = { data: { recordings: [], settings: {} }, save() {} };
  const cfg = { dataDir: d, recordSpoolDir: d, localNode: '123456', timezone: 'America/Chicago', lameBin: '/nonexistent/lame' };
  const recorder = new Recorder({ ami: {}, control: new EventEmitter(), store, cfg });
  const started = new Date(Date.now() - 800e3).toISOString();
  const rec = { id: 'r1', wav, startedAt: started, status: 'recording', talkers: [{ start: 60, end: 64, node: '2741853' }, { start: 600, end: 620, node: '2741853' }] };
  store.data.recordings.push(rec);
  await recorder._finalize(rec);
  assert.strictEqual(rec.status, 'ready', rec.error);
  assert.strictEqual(rec.recordedSec, 800);
  near(rec.durationSec, 765 - 599, 2); // last transmission ends at 764 s, plus 1 s
  near(rec.silenceRemoved.startSec, 599);
  assert.strictEqual(rec.talkers.length, 1);
  near(rec.talkers[0].start, 1, 0.2);
  assert.ok(fs.existsSync(path.join(d, 'recordings', 'r1.wav')), 'kept as WAV without lame');
  assert.ok(!fs.existsSync(wav) && !fs.existsSync(`${wav}.trim.wav`), 'spool files removed');

  // "off": untouched
  const wav2 = path.join(d, 'r2.wav');
  makeWav(wav2, 800, net(600, 780));
  store.data.settings = { app: { recorder: { trimSilence: 'off' } } };
  const rec2 = { id: 'r2', wav: wav2, startedAt: started, status: 'recording', talkers: [] };
  store.data.recordings.push(rec2);
  await recorder._finalize(rec2);
  assert.strictEqual(rec2.durationSec, 800);
  assert.strictEqual(rec2.silenceRemoved, undefined);
  fs.rmSync(d, { recursive: true, force: true });
});

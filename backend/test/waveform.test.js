'use strict';
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');
const w = require('../src/waveform');

/** 8 kHz 16-bit mono WAV bytes: tone where sound(t), near-silence elsewhere. sizes: false = zeros (like lame on stdout). */
function wavBytes(totalSec, sound, { sizes = true, rate = 8000, channels = 1 } = {}) {
  const n = Math.round(totalSec * rate);
  const data = Buffer.alloc(n * 2 * channels);
  for (let i = 0; i < n; i++) {
    const t = i / rate;
    const v = sound(t) ? Math.round(8000 * Math.sin(2 * Math.PI * 440 * t)) : i % 2 ? 3 : -3;
    for (let c = 0; c < channels; c++) data.writeInt16LE(v, (i * channels + c) * 2);
  }
  const h = Buffer.alloc(44);
  h.write('RIFF', 0, 'ascii');
  h.writeUInt32LE(sizes ? 36 + data.length : 0, 4);
  h.write('WAVEfmt ', 8, 'ascii');
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(channels, 22);
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2 * channels, 28);
  h.writeUInt16LE(2 * channels, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36, 'ascii');
  h.writeUInt32LE(sizes ? data.length : 0, 40);
  return Buffer.concat([h, data]);
}

/** A stream that hands the bytes over in awkward pieces (odd sizes, splitting header and samples). */
function choppy(buf) {
  const parts = [];
  for (let i = 0, k = 0; i < buf.length; k++) {
    const len = [1, 7, 13, 333, 4097][k % 5];
    parts.push(buf.subarray(i, i + len));
    i += len;
  }
  return Readable.from(parts);
}

test('levels from a stream split mid-sample and mid-header; 100 ms windows', async () => {
  const buf = wavBytes(10, (t) => t >= 4 && t < 6, { sizes: false });
  const levels = await w.wavLevels(choppy(buf));
  assert.strictEqual(levels.length, 100);
  assert.ok(levels[50] > -20, `talk is loud (${levels[50]})`);
  assert.ok(levels[10] < -70, `idle is quiet (${levels[10]})`);
  const s = w.summarize(levels);
  assert.strictEqual(s.soundPct, 20);
  assert.strictEqual(s.durationSec, 10);
  assert.strictEqual(s.bars.length, w.BARS);
  assert.ok(s.bars[120] > 60 && s.bars[10] === 0);
});

test('stereo and other rates still give 100 ms windows', async () => {
  const levels = await w.wavLevels(choppy(wavBytes(3, () => true, { rate: 22050, channels: 2 })));
  assert.strictEqual(levels.length, 30);
});

test('a short burst stays visible in its bar; a very long recording does not overflow', () => {
  const levels = new Array(432000).fill(-90); // 12 hours
  levels[200000] = -10;
  const s = w.summarize(levels);
  assert.strictEqual(s.durationSec, 43200);
  assert.strictEqual(s.peakDb, -10);
  assert.ok(s.bars.some((b) => b > 80), 'the 100 ms burst shows');
  assert.strictEqual(w.summarize([]).soundPct, 0);
});

test('not a WAV: rejected, not crashed', async () => {
  await assert.rejects(w.wavLevels(Readable.from([Buffer.from('ID3 this is an mp3, honest')])), /not a WAV/);
});

test('Waveforms: measures ready recordings once, caches, forgets deleted ones, survives bad files', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wave-test-'));
  fs.mkdirSync(path.join(dir, 'recordings'));
  fs.writeFileSync(path.join(dir, 'recordings', 'a.wav'), wavBytes(5, (t) => t < 1));
  fs.writeFileSync(path.join(dir, 'recordings', 'b.wav'), Buffer.from('broken'));
  const list = [
    { id: 'a', status: 'ready', file: 'a.wav' },
    { id: 'b', status: 'ready', file: 'b.wav' },
    { id: 'c', status: 'recording', file: null },
  ];
  const recorder = { find: (id) => list.find((r) => r.id === id), filePath: (r) => r.file && path.join(dir, 'recordings', r.file) };
  const wf = new w.Waveforms({ cfg: { dataDir: dir, lameBin: '/nonexistent' }, recorder });
  const ready = [];
  wf.on('ready', (id) => ready.push(id));
  const warn = console.warn;
  console.warn = () => {};
  const log = console.log;
  console.log = () => {};
  try {
    for (const r of list) wf.queue(r);
    while (wf.busy || wf.pending.length) await new Promise((r) => setTimeout(r, 10));
  } finally {
    console.warn = warn;
    console.log = log;
  }
  assert.deepStrictEqual(ready, ['a']);
  assert.strictEqual(wf.get('a').soundPct, 20);
  assert.strictEqual(wf.get('b'), null, 'bad file: no summary, no crash');
  assert.strictEqual(wf.get('c'), null, 'not ready: not measured');
  // cached on disk: a new instance reads it without measuring
  const again = new w.Waveforms({ cfg: { dataDir: dir }, recorder });
  assert.strictEqual(again.get('a').durationSec, 5);
  wf.remove('a');
  assert.strictEqual(fs.existsSync(path.join(dir, 'waveforms', 'a.json')), false);
  assert.strictEqual(new w.Waveforms({ cfg: { dataDir: dir }, recorder }).get('a'), null);
  // ids can't reach outside the folder
  assert.strictEqual(path.dirname(wf._file('../../etc/x')), path.join(dir, 'waveforms'));
  fs.rmSync(dir, { recursive: true, force: true });
});

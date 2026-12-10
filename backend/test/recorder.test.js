'use strict';
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { Recorder } = require('../src/recorder');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function setup({ targetNode = '2000', graceSec = 0.05 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rec-test-'));
  const control = new EventEmitter();
  const store = { data: { recordings: [], settings: { recordings: { keepDays: 0 } } }, save() {} };
  const cfg = { dataDir: dir, recordSpoolDir: dir, recordDropGraceSec: graceSec, localNode: '123456', timezone: 'America/Chicago' };
  const recorder = new Recorder({ ami: { connected: true }, control, store, cfg });
  const rec = { id: 'r1', startedAt: new Date().toISOString(), maxMinutes: 60, status: 'recording', targetNode, talkers: [] };
  store.data.recordings.push(rec);
  recorder._track(rec);
  const stops = [];
  recorder.stop = async (id, reason) => stops.push([id, reason]);
  const status = (nodes, extra = {}) =>
    control.emit('status', { amiConnected: true, amiError: null, rxKeyed: false, connections: nodes.map((n) => ({ node: n, keyed: false })), ...extra });
  const done = () => {
    clearTimeout(recorder.active.get('r1')?.watchdog);
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return { recorder, status, stops, done };
}

test('stops when the target node drops for longer than the grace period', async () => {
  const t = setup();
  t.status(['2000', '27339']);
  t.status(['27339']); // dropped
  assert.strictEqual(t.stops.length, 0, 'not before the grace period');
  await sleep(80);
  t.status(['27339']);
  assert.deepStrictEqual(t.stops, [['r1', 'node 2000 dropped']]);
  t.status([]); // no double stop
  assert.strictEqual(t.stops.length, 1);
  t.done();
});

test('a brief blip that reconnects within the grace period does not stop', async () => {
  const t = setup({ graceSec: 0.2 });
  t.status(['2000']);
  t.status([]);
  await sleep(50);
  t.status(['2000']); // back
  await sleep(200);
  t.status(['2000']);
  assert.strictEqual(t.stops.length, 0);
  t.done();
});

test('does not stop before the node was ever linked', async () => {
  const t = setup();
  t.status([]);
  await sleep(80);
  t.status([]);
  assert.strictEqual(t.stops.length, 0);
  t.done();
});

test('losing AMI is not treated as a drop', async () => {
  const t = setup();
  t.status(['2000']);
  t.status([], { amiConnected: false });
  await sleep(80);
  t.status([], { amiConnected: false });
  t.status([], { amiConnected: true, amiError: 'AMI timeout' });
  assert.strictEqual(t.stops.length, 0);
  t.done();
});

test('recordings without a target node ignore link changes', async () => {
  const t = setup({ targetNode: '' });
  t.status(['2000']);
  t.status([]);
  await sleep(80);
  t.status([]);
  assert.strictEqual(t.stops.length, 0);
  t.done();
});

// ------------------------------------------------------------ auto-clean, locks, disk space

function library(rules, recs) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rec-clean-'));
  const store = { data: { recordings: [], settings: { recordings: { keepDays: 0, ...rules } } }, save() {} };
  const cfg = { dataDir: dir, recordSpoolDir: path.join(dir, 'spool'), localNode: '123456', timezone: 'America/Chicago' };
  const recorder = new Recorder({ ami: { connected: true }, control: new EventEmitter(), store, cfg });
  const day = 86400e3;
  for (const [id, ageDays, mb, extra] of recs) {
    store.data.recordings.push({ id, label: id, status: 'ready', startedAt: new Date(Date.now() - ageDays * day).toISOString(), sizeBytes: mb * 1e6, file: `${id}.mp3`, talkers: [], ...extra });
  }
  const left = () => store.data.recordings.map((r) => r.id).sort();
  return { recorder, store, left, done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('auto-clean by age keeps locked and in-progress recordings', () => {
  const t = library({ keepDays: 30 }, [
    ['old', 40, 10],
    ['oldLocked', 40, 10, { locked: true }],
    ['oldRecording', 40, 0, { status: 'recording' }],
    ['new', 2, 10],
  ]);
  assert.strictEqual(t.recorder.prune(), 1);
  assert.deepStrictEqual(t.left(), ['new', 'oldLocked', 'oldRecording']);
  t.done();
});

test('auto-clean by size deletes the oldest unlocked first until under the limit', () => {
  const t = library({ maxGB: 1 }, [
    ['a', 50, 400, { locked: true }],
    ['b', 40, 400],
    ['c', 30, 400],
    ['d', 1, 400],
  ]);
  t.recorder.prune(); // 1600 MB > 1 GB: b goes (1200), then c (800)
  assert.deepStrictEqual(t.left(), ['a', 'd']);
  t.done();
});

test('auto-clean is off when every rule is 0', () => {
  const t = library({}, [['a', 4000, 999999]]);
  assert.strictEqual(t.recorder.prune(), 0);
  t.done();
});

test('storage reports free space and the hours of recording left', () => {
  const t = library({}, [['a', 1, 10], ['b', 1, 5, { locked: true }]]);
  const s = t.recorder.storage();
  assert.ok(!s.error, s.error);
  assert.strictEqual(s.usedBytes, 15e6);
  assert.strictEqual(s.lockedBytes, 5e6);
  assert.strictEqual(s.mp3BytesPerHour, 10.8e6);
  assert.ok(s.freeBytes > 0 && s.totalBytes >= s.freeBytes);
  assert.strictEqual(s.sameDisk, true);
  const expect = Math.max(0, s.freeBytes - s.spoolNeedBytes - 20e6) / 10.8e6;
  assert.ok(Math.abs(s.hoursLeft - expect) < 1e-6);
  t.done();
});

test('a recording is refused when the disk has no room for it', () => {
  const t = library({}, []);
  const realStatfs = fs.statfsSync;
  fs.statfsSync = () => ({ bavail: 10, bsize: 1e6, blocks: 1000 }); // 10 MB free
  try {
    assert.throws(() => t.recorder._checkSpace(180), /Not enough disk space/);
    fs.statfsSync = () => ({ bavail: 100, bsize: 1e6, blocks: 1000 }); // 100 MB: ~83 min
    assert.match(t.recorder._checkSpace(180), /room for about 8\d minutes/);
    assert.strictEqual(t.recorder._checkSpace(60), null);
  } finally {
    fs.statfsSync = realStatfs;
    t.done();
  }
});

test('two stops at once finalize the recording once and it ends up ready', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rec-test-'));
  // Stand-in for lame: slow enough that both stops would overlap, then writes the output file.
  const lame = path.join(dir, 'fake-lame');
  fs.writeFileSync(lame, '#!/bin/sh\nsleep 0.3\nfor a; do out="$a"; done\nhead -c 5000 /dev/zero > "$out"\n', { mode: 0o755 });
  const control = new EventEmitter();
  const store = { data: { recordings: [], settings: { recordings: { keepDays: 0 }, app: {} } }, save() {} };
  const cfg = { dataDir: dir, recordSpoolDir: dir, recordDropGraceSec: 30, localNode: '123456', timezone: 'America/Chicago', lameBin: lame };
  const hangups = [];
  const ami = { connected: true, send: async (m) => (hangups.push(m), { headers: { Response: 'Success' } }) };
  const recorder = new Recorder({ ami, control, store, cfg });
  const wav = path.join(dir, 'r2.wav');
  const hdr = Buffer.alloc(44);
  fs.writeFileSync(wav, Buffer.concat([hdr, Buffer.alloc(16000 * 5)]));
  const rec = { id: 'r2', startedAt: new Date(Date.now() - 5000).toISOString(), maxMinutes: 60, status: 'recording', talkers: [], wav };
  store.data.recordings.push(rec);
  recorder._track(rec);
  const [a, b] = await Promise.all([recorder.stop('r2', 'schedule ended'), recorder.stop('r2', 'schedule ended')]);
  assert.strictEqual(a, b);
  assert.strictEqual(rec.status, 'ready', rec.error);
  assert.strictEqual(hangups.length, 1, 'hung up once');
  assert.ok(fs.existsSync(path.join(recorder.dir, rec.file)));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('recover() puts back a recording wrongly marked failed whose file is in place', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rec-test-'));
  const control = new EventEmitter();
  const store = { data: { recordings: [], settings: { recordings: { keepDays: 0 } } }, save() {} };
  const recorder = new Recorder({ ami: { connected: true }, control, store, cfg: { dataDir: dir, recordSpoolDir: dir, timezone: 'America/Chicago' } });
  fs.writeFileSync(path.join(recorder.dir, 'r3.mp3'), Buffer.alloc(1234));
  const ok = { id: 'r3', status: 'failed', file: 'r3.mp3', error: "ENOENT: no such file or directory, stat '/x/r3.mp3'" };
  const gone = { id: 'r4', status: 'failed', error: 'No audio file was written' };
  store.data.recordings.push(ok, gone);
  await recorder.recover();
  assert.strictEqual(ok.status, 'ready');
  assert.strictEqual(ok.sizeBytes, 1234);
  assert.strictEqual(ok.error, undefined);
  assert.strictEqual(gone.status, 'failed');
  fs.rmSync(dir, { recursive: true, force: true });
});

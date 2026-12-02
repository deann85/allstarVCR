'use strict';
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { Recorder } = require('../src/recorder');
const usb = require('../src/usb');

/** A recorder whose "USB drive" is a folder (mock mode: mounted = its allstarVCR folder exists). */
function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usb-test-'));
  const cfg = { dataDir: path.join(dir, 'data'), recordSpoolDir: path.join(dir, 'spool'), usbMountRoot: path.join(dir, 'media'), timezone: 'America/Chicago', localNode: '123456', ami: { mock: true } };
  fs.mkdirSync(cfg.recordSpoolDir, { recursive: true });
  const store = { data: { recordings: [], settings: { recordings: { keepDays: 0 } } }, save() {} };
  const recorder = new Recorder({ ami: { connected: true }, control: new EventEmitter(), store, cfg });
  recorder.folderOf = (r) => r.folder || 'Tuesday Night Net';
  const plug = () => usb.mockMount(cfg, 'TEST-0001');
  const unplug = () => usb.mockEject(cfg, 'TEST-0001');
  const use = () => (store.data.settings.recordings.location = { uuid: 'TEST-0001', label: 'STICK' });
  const finished = (id, startedAt = '2026-12-02T02:00:00Z') => {
    const f = path.join(cfg.recordSpoolDir, `${id}.mp3`);
    fs.writeFileSync(f, Buffer.alloc(1000, 1));
    const rec = { id, label: 'Tuesday Night Net', startedAt, status: 'ready', sizeBytes: 1000, talkers: [{ start: 1, end: 3, node: '2000' }] };
    store.data.recordings.push(rec);
    return { rec, f };
  };
  return { dir, cfg, store, recorder, plug, unplug, use, finished, done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('on a USB drive, recordings are filed by net and date, with a details file', () => {
  const t = setup();
  t.plug();
  t.use();
  const { rec, f } = t.finished('a1');
  t.recorder._place(rec, f, 'mp3');
  assert.strictEqual(rec.store, 'usb:TEST-0001');
  // 02:00 UTC on Dec 2 = 8 PM Dec 1 in Chicago
  assert.strictEqual(rec.file, path.join('Recordings', 'Tuesday Night Net', '2026-12-01 2000 Tuesday Night Net.mp3'));
  const base = usb.appDir(t.cfg, 'TEST-0001');
  assert.ok(fs.existsSync(path.join(base, rec.file)));
  const side = JSON.parse(fs.readFileSync(path.join(base, rec.file.replace(/mp3$/, 'json')), 'utf8'));
  assert.strictEqual(side.folder, 'Tuesday Night Net');
  assert.strictEqual(side.talkers.length, 1);
  assert.ok(fs.existsSync(path.join(base, 'README.txt')));
  assert.strictEqual(t.recorder.filePath(rec), path.join(base, rec.file));
  t.done();
});

test('two recordings with the same name and minute get different files', () => {
  const t = setup();
  t.plug();
  t.use();
  const a = t.finished('a1');
  const b = t.finished('b2');
  t.recorder._place(a.rec, a.f, 'mp3');
  t.recorder._place(b.rec, b.f, 'mp3');
  assert.notStrictEqual(a.rec.file, b.rec.file);
  assert.match(b.rec.file, / \(2\)\.mp3$/);
  t.done();
});

test("when the chosen drive isn't plugged in, the recording is kept on the node with a note", () => {
  const t = setup();
  t.use(); // chosen, never plugged in
  const { rec, f } = t.finished('a1');
  t.recorder._place(rec, f, 'mp3');
  assert.strictEqual(rec.store, undefined);
  assert.strictEqual(rec.file, 'a1.mp3');
  assert.match(rec.storageNote, /wasn't connected/);
  assert.ok(fs.existsSync(path.join(t.recorder.dir, 'a1.mp3')));
  t.done();
});

test('renaming or refiling a recording on the drive moves its files to match', () => {
  const t = setup();
  t.plug();
  t.use();
  const { rec, f } = t.finished('a1');
  t.recorder._place(rec, f, 'mp3');
  const base = usb.appDir(t.cfg, 'TEST-0001');
  const old = path.join(base, rec.file);
  rec.label = 'Special: Field Day?';
  rec.folder = 'Field Day 2026';
  t.recorder.relocate(rec);
  assert.strictEqual(rec.file, path.join('Recordings', 'Field Day 2026', '2026-12-01 2000 Special Field Day.mp3'));
  assert.ok(fs.existsSync(path.join(base, rec.file)));
  assert.ok(fs.existsSync(path.join(base, rec.file.replace(/mp3$/, 'json'))));
  assert.ok(!fs.existsSync(old));
  assert.ok(!fs.existsSync(path.dirname(old)), 'the emptied net folder is removed');
  t.done();
});

test('a recording moves to the node and back; unplugged, it is offline and kept', () => {
  const t = setup();
  t.plug();
  const { rec, f } = t.finished('a1');
  t.recorder._place(rec, f, 'mp3'); // no location chosen: on the node
  assert.strictEqual(rec.file, 'a1.mp3');
  t.recorder.moveOne(rec, 'usb:TEST-0001');
  assert.strictEqual(rec.store, 'usb:TEST-0001');
  assert.ok(!fs.existsSync(path.join(t.recorder.dir, 'a1.mp3')));
  t.unplug();
  assert.strictEqual(t.recorder.online(rec), false);
  assert.strictEqual(t.recorder.filePath(rec), null);
  assert.throws(() => t.recorder.remove('a1'), /not connected/);
  t.store.data.settings.recordings.keepDays = 1;
  assert.strictEqual(t.recorder.prune(), 0, "auto-clean leaves recordings on a missing drive alone");
  t.plug(); // mock eject removed the folder: the file is gone, but the move back is what's tested next
  fs.mkdirSync(path.dirname(path.join(usb.appDir(t.cfg, 'TEST-0001'), rec.file)), { recursive: true });
  fs.writeFileSync(path.join(usb.appDir(t.cfg, 'TEST-0001'), rec.file), Buffer.alloc(1000, 1));
  t.recorder.moveOne(rec, 'node');
  assert.strictEqual(rec.store, undefined);
  assert.strictEqual(rec.file, 'a1.mp3');
  assert.ok(fs.existsSync(path.join(t.recorder.dir, 'a1.mp3')));
  t.done();
});

test('names on the drive work on FAT, exFAT, NTFS and ext4', () => {
  assert.strictEqual(usb.safeName('Net: "Tuesday" / 2m <test>?'), 'Net Tuesday 2m test');
  assert.strictEqual(usb.safeName('trailing dots...'), 'trailing dots');
  assert.strictEqual(usb.safeName('CON'), '_CON');
  assert.strictEqual(usb.safeName('../..'), 'Untitled');
  assert.strictEqual(usb.safeName('a'.repeat(200)).length, 80);
});

test('a file path from the database can never leave its folder', () => {
  const t = setup();
  const rec = { id: 'x', file: '../../etc/passwd', status: 'ready' };
  assert.strictEqual(t.recorder.filePath(rec), null);
  t.done();
});

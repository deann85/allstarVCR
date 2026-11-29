'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { Announcements, sniff, speakable, fillScript, wavSeconds, SCRIPTS, VOICES } = require('../src/announcements');
const sched = require('../src/announce-schedule');
const { Scheduler } = require('../src/scheduler');

let hasSox = true;
try {
  execFileSync('sox', ['--version'], { stdio: 'ignore' });
} catch {
  hasSox = false;
}

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'avcr-ann-'));

/** A 16-bit WAV of a tone (sox), `secs` long, at `rate` Hz. */
function toneWav(dir, secs = 2, rate = 44100, name = 'in.wav') {
  const f = path.join(dir, name);
  execFileSync('sox', ['-n', '-r', String(rate), '-c', '2', '-b', '16', f, 'synth', String(secs), 'sine', '440', 'gain', '-6']);
  return f;
}

function make({ status = {}, extra = {} } = {}) {
  const dataDir = tmp();
  const store = { data: { announcements: [], announceSchedules: [] }, save() {} };
  const sent = [];
  const ami = { connected: true, command: async (c) => (sent.push(c), '') };
  const a = new Announcements({
    store,
    cfg: { dataDir, systemVoiceDirs: [path.join(dataDir, 'sys')], ...extra },
    ami,
    statusOf: (n) => status[n] || { connections: [] },
    isLocal: (n) => ['409181', '409182'].includes(String(n)),
    prefs: () => ({ announce: { quietSec: 1, maxWaitMin: 1 } }),
  });
  return { a, store, sent, dataDir };
}

test('recognizes audio by its header, and raw mu-law/GSM by name', () => {
  assert.strictEqual(sniff(Buffer.from('RIFF\0\0\0\0WAVEfmt ')), 'wav');
  assert.strictEqual(sniff(Buffer.from('OggS\0\0\0\0\0\0\0\0')), 'ogg');
  assert.strictEqual(sniff(Buffer.from('ID3\x04\0\0\0\0\0\0\0\0')), 'mp3');
  assert.strictEqual(sniff(Buffer.alloc(20, 0x7f), '.ulaw'), 'ulaw');
  assert.strictEqual(sniff(Buffer.alloc(20, 0x7f), 'id.ul'), 'ulaw');
  assert.strictEqual(sniff(Buffer.alloc(20, 0x7f), '.gsm'), 'gsm');
  assert.strictEqual(sniff(Buffer.from('<html><body>')), null);
});

test('text is made speakable: call signs spelled, node numbers digit by digit, scripts filled in', () => {
  assert.strictEqual(speakable('This is KO4DDG on node 123456.'), 'This is K O 4 D D G on node 1 2 3 4 5 6.');
  assert.strictEqual(speakable('W1AW and N2ERV, the 4th net'), 'W 1 A W and N 2 E R V, the 4th net');
  assert.throws(() => speakable('   '), /Type something/);
  assert.throws(() => speakable('This is {CALL}'), /Fill in \{CALL\}/);
  assert.throws(() => speakable('x'.repeat(4001)), /too long/);
  assert.strictEqual(fillScript('This is {CALL}, node {NODE}. {NET}', { CALL: 'N0CALL', NODE: '123456' }), 'This is N0CALL, node 123456. {NET}');
  for (const s of SCRIPTS) assert.ok(s.text.includes('{CALL}') || s.text.includes('{NODE}'), s.id);
  assert.ok(VOICES.every((v) => /^[0-9a-f]{64}$/.test(v.sha256)));
  assert.ok(VOICES.filter((v) => v.lang.startsWith('en_')).length >= 35);
  assert.strictEqual(VOICES.find((v) => v.id === 'en_GB-vctk-medium').speakers.length, 109);
});

test('imported audio is converted to 8 kHz 16-bit mono WAV, normalized to -3 dBFS', { skip: !hasSox }, async () => {
  const { a, store, dataDir } = make();
  const item = await a.addAudio(fs.readFileSync(toneWav(dataDir, 3)), { name: 'Club ID.wav' });
  assert.strictEqual(item.title, 'Club ID');
  assert.strictEqual(item.source, 'upload');
  assert.strictEqual(store.data.announcements[0].id, item.id);
  const out = a.filePath(item);
  const info = execFileSync('soxi', [out]).toString();
  assert.match(info, /Sample Rate\s*: 8000/);
  assert.match(info, /Channels\s*: 1/);
  assert.match(info, /Precision\s*: 16-bit/);
  const peak = /Pk lev dB\s+(-?[\d.]+)/.exec(execFileSync('sh', ['-c', `sox "${out}" -n stats 2>&1`]).toString());
  assert.ok(Math.abs(Number(peak[1]) + 3) < 0.2, `peak ${peak[1]}`);
  // 3 s of tone, plus the 0.7 s of lead-in and tail.
  assert.ok(Math.abs(item.durationSec - 3.7) < 0.2, String(item.durationSec));
  assert.strictEqual(wavSeconds(out), item.durationSec);
  assert.deepStrictEqual(fs.readdirSync(path.join(dataDir, 'announcements', '.tmp')), []);
});

test('raw mu-law files are read as 8 kHz mono; junk and silence are refused', { skip: !hasSox }, async () => {
  const { a, dataDir } = make();
  const ul = path.join(dataDir, 'x.ul');
  execFileSync('sox', [toneWav(dataDir, 2, 8000), '-r', '8000', '-c', '1', '-t', 'ul', ul]);
  const item = await a.addAudio(fs.readFileSync(ul), { name: 'old-id.ulaw', title: 'Old ID' });
  assert.ok(Math.abs(item.durationSec - 2.7) < 0.2);
  await assert.rejects(a.addAudio(Buffer.from('<html>'.repeat(40)), { name: 'page.html' }), /Unsupported audio/);
  const quiet = path.join(dataDir, 'quiet.wav');
  execFileSync('sox', ['-n', '-r', '8000', '-c', '1', '-b', '16', quiet, 'trim', '0', '3']);
  await assert.rejects(a.addAudio(fs.readFileSync(quiet), { name: 'quiet.wav' }), /silent or too short/);
});

test('text to speech runs Piper with the voice, then the same conversion', { skip: !hasSox }, async () => {
  const dir = tmp();
  const log = path.join(dir, 'args');
  const piper = path.join(dir, 'piper');
  // Stand-in Piper: records its arguments and stdin, writes a tone to --output_file.
  fs.writeFileSync(
    piper,
    `#!/bin/sh\necho "$@" > ${log}\ncat > ${log}.in\nwhile [ $# -gt 0 ]; do [ "$1" = --output_file ] && out=$2; shift; done\nsox -n -r 22050 -c 1 -b 16 "$out" synth 2 sine 300\n`,
    { mode: 0o755 }
  );
  const { a, dataDir } = make({ extra: { piperBin: piper } });
  fs.mkdirSync(path.join(dataDir, 'sys'));
  fs.writeFileSync(path.join(dataDir, 'sys', 'en_US-amy-low.onnx'), 'x');
  fs.writeFileSync(path.join(dataDir, 'sys', 'en_US-amy-low.onnx.json'), '{}');
  const item = await a.tts({ text: 'This is KO4DDG.', voice: 'en_US-amy-low', speed: 0.9 });
  assert.strictEqual(item.source, 'tts');
  assert.strictEqual(item.voice, 'en_US-amy-low');
  assert.strictEqual(item.text, 'This is KO4DDG.');
  assert.match(fs.readFileSync(log, 'utf8'), /--model \S+en_US-amy-low\.onnx .*--length_scale 1\.11/);
  assert.strictEqual(fs.readFileSync(`${log}.in`, 'utf8'), 'This is K O 4 D D G.');
  // A multi-speaker voice: the speaker index goes to Piper, and is checked against the model.
  fs.writeFileSync(path.join(dataDir, 'sys', 'en_GB-vctk-medium.onnx'), 'x');
  fs.writeFileSync(path.join(dataDir, 'sys', 'en_GB-vctk-medium.onnx.json'), '{}');
  const multi = await a.tts({ text: 'Hello there.', voice: 'en_GB-vctk-medium', speaker: 12 });
  assert.match(fs.readFileSync(log, 'utf8'), /--speaker 12/);
  assert.strictEqual(multi.speaker, 12);
  assert.ok(multi.speakerName);
  await assert.rejects(a.tts({ text: 'Hi', voice: 'en_GB-vctk-medium', speaker: 109 }), /Speaker must be 0 to 108/);
  // A sample is returned, not kept.
  const before = a.list.length;
  const wav = await a.preview({ voice: 'en_US-amy-low', text: 'Testing.' });
  assert.strictEqual(wav.toString('ascii', 0, 4), 'RIFF');
  assert.strictEqual(a.list.length, before);
  await assert.rejects(a.preview({ voice: 'en_US-amy-low', text: 'x'.repeat(301) }), /up to 300/);
  await assert.rejects(a.tts({ text: 'Hi', voice: 'en_US-john-medium' }), /not installed/);
  await assert.rejects(a.tts({ text: 'Hi', voice: '../../etc/passwd' }), /not installed/);
  assert.ok(a.voices().voices.find((v) => v.id === 'en_US-amy-low').installed);
});

test('voice downloads are checked against the pinned checksum', async () => {
  const body = Buffer.from('not the real model');
  const fetchStub = async () => ({ ok: true, headers: { get: () => String(body.length) }, body: [body] });
  const { a, dataDir } = make({ extra: { fetch: fetchStub } });
  a.installVoice('en_US-john-medium');
  assert.throws(() => a.installVoice('en_US-ryan-medium'), /Another voice is downloading/);
  await new Promise((r) => a.once('voices', r));
  await new Promise((r) => setTimeout(r, 20));
  const v = a.voices().voices.find((x) => x.id === 'en_US-john-medium');
  assert.strictEqual(v.installed, false);
  assert.match(v.download.error, /checksum/);
  assert.deepStrictEqual(fs.readdirSync(path.join(dataDir, 'voices')), []);
  assert.throws(() => a.installVoice('evil'), /Unknown voice/);
});

/** An announcement entry with a real file, without going through sox. */
function seed(a, title = 'ID') {
  const id = 'a1b2c3d4e5f60718';
  fs.writeFileSync(path.join(a.dir, `${id}.wav`), Buffer.alloc(100));
  const item = { id, title, durationSec: 4, source: 'tts' };
  a.list.push(item);
  return item;
}

test('Test Play sends localplay or playback with the file path, for local nodes only', async () => {
  const { a, sent } = make();
  const item = seed(a);
  const r = await a.play(item.id, '409181', { mode: 'local' });
  assert.ok(r.ok);
  assert.strictEqual(sent[0], `rpt localplay 409181 ${path.join(a.dir, item.id)}`);
  await assert.rejects(a.play(item.id, '409181'), /Another announcement is playing/);
  await a.play(item.id, '409182', { mode: 'global' });
  assert.strictEqual(sent[1], `rpt playback 409182 ${path.join(a.dir, item.id)}`);
  await assert.rejects(a.play(item.id, '2000'), /not one of this station's nodes/);
  await assert.rejects(a.play(item.id, '409181', { mode: 'loud' }), /local or global/);
});

test('a scheduled play waits for a quiet channel, and skips if it stays busy', async () => {
  const status = { 409181: { rxKeyed: true, connections: [] } };
  const { a, sent } = make({ status });
  const item = seed(a);
  setTimeout(() => (status[409181] = { connections: [{ node: '2000', keyed: false }] }), 300);
  const t0 = Date.now();
  const r = await a.play(item.id, '409181', { wait: true });
  assert.ok(r.ok);
  assert.ok(Date.now() - t0 >= 1200, 'waited for the quiet time');
  assert.strictEqual(sent.length, 1);

  // A link that keeps talking: skipped after maxWaitMin (shortened here).
  status[409182] = { connections: [{ node: '2000', keyed: true }] };
  a.prefs = () => ({ announce: { quietSec: 1, maxWaitMin: 0.02 } });
  const s = await a.play(item.id, '409182', { wait: true });
  assert.strictEqual(s.ok, false);
  assert.ok(s.skipped);
  assert.strictEqual(sent.length, 1);
});

test('voice languages: English by default, saved per station, unknown ones refused', () => {
  const { a, store } = make();
  store.data.settings = {};
  assert.deepStrictEqual(a.voices().languages, ['en']);
  const all = a.voices().allLanguages;
  assert.strictEqual(all[0].code, 'en');
  assert.ok(all.some((l) => l.code === 'es' && l.name === 'Spanish'));
  assert.deepStrictEqual(a.setLanguages(['en', 'es']), ['en', 'es']);
  assert.deepStrictEqual(store.data.settings.ttsLanguages, ['en', 'es']);
  assert.throws(() => a.setLanguages([]), /at least one/);
  assert.throws(() => a.setLanguages(['klingon']), /Unknown language/);
  assert.ok(a.voices().voices.every((v) => v.family === v.lang.split('_')[0]));
});

test('an announcement used by a schedule cannot be deleted', () => {
  const { a, store } = make();
  const item = seed(a);
  store.data.announceSchedules.push({ id: 's1', label: 'Hourly ID', announcementId: item.id });
  assert.throws(() => a.remove(item.id), /used by the schedule "Hourly ID"/);
  store.data.announceSchedules.length = 0;
  a.remove(item.id);
  assert.strictEqual(a.list.length, 0);
  assert.ok(!fs.existsSync(a.filePath(item)));
});

test('announcement schedules: play times, repeats and cron expressions', () => {
  const ctx = { isLocal: (n) => n === '409182' || n === '409181', main: '409181', hasAnnouncement: (id) => id === 'x' };
  const s = sched.sanitize({ announcementId: 'x', time: '19:50', repeatEvery: 10, repeatUntil: '21:00', days: [2, 4], mode: 'global' }, ctx);
  assert.deepStrictEqual(sched.playTimes(s).length, 8);
  assert.deepStrictEqual(sched.cronExprs(s), ['50 19 * * 2,4', '0,10,20,30,40,50 20 * * 2,4', '0 21 * * 2,4']);
  assert.strictEqual(s.mode, 'global');
  assert.strictEqual(s.localNode, '');
  const once = sched.sanitize({ announcementId: 'x', time: '08:05', oneTime: true, date: '2026-12-24', localNode: '409182' }, ctx);
  assert.deepStrictEqual(sched.cronExprs(once), ['5 8 24 12 *']);
  assert.strictEqual(sched.lastPlayStamp(once), '2026-12-24 08:05');
  assert.strictEqual(once.localNode, '409182');
  assert.throws(() => sched.sanitize({ announcementId: 'nope', time: '08:00', days: [1] }, ctx), /Pick an announcement/);
  assert.throws(() => sched.sanitize({ announcementId: 'x', time: '08:00', days: [1], repeatEvery: 2, repeatUntil: '09:00' }, ctx), /between 5 and 720/);
  assert.throws(() => sched.sanitize({ announcementId: 'x', time: '08:00', days: [1], repeatEvery: 10, repeatUntil: '07:00' }, ctx), /later the same day/);
  assert.throws(() => sched.sanitize({ announcementId: 'x', time: '08:00', days: [1], localNode: '2000' }, ctx), /not one of this station's nodes/);
});

test('the scheduler arms announcement schedules and logs each play', async () => {
  const store = {
    data: {
      schedules: [],
      history: [],
      settings: {},
      announceSchedules: [{ id: 's1', label: 'Net ID', announcementId: 'x', localNode: '', mode: 'local', time: '19:00', repeatEvery: 15, repeatUntil: '20:00', oneTime: false, date: '', days: [1], enabled: true }],
    },
    save() {},
  };
  const control = { main: '409181', status: {}, nodes: { isLocal: () => true, spares: () => [] } };
  const sc = new Scheduler({ store, control, cfg: { localNode: '409181', timezone: 'America/New_York' } });
  const calls = [];
  sc.announcer = { play: async (id, node, o) => (calls.push([id, node, o]), { ok: true, message: 'Played' }) };
  const { armed } = await sc.apply();
  assert.strictEqual(armed, 2); // 19:00,15,30,45 and 20:00
  await sc.announce('s1', 'cron');
  assert.deepStrictEqual(calls[0], ['x', '409181', { mode: 'local', wait: true }]);
  assert.strictEqual(store.data.history[0].action, 'announce');
  sc.announcer.play = async () => ({ ok: false, skipped: true, message: 'Skipped: busy' });
  await sc.announce('s1', 'manual');
  assert.strictEqual(store.data.history[0].action, 'announce-skip');
  sc._stopTasks();
  sc.maint?.stop();
});

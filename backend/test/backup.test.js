'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { Readable } = require('stream');
const { Backups, takeRestoreResult, encodeId, decodeId } = require('../src/backup');

const HELPER = path.join(__dirname, '..', '..', 'bin', 'node-manage.sh');
const me = os.userInfo().username;

/** A pretend install: PREFIX (app, data, .env), /etc/asterisk and a USB drive folder. */
function sandbox() {
  const t = fs.mkdtempSync(path.join(os.tmpdir(), 'avcr-backup-'));
  const P = path.join(t, 'opt');
  for (const d of ['app', 'data/recordings', 'data/announcements', 'data/voices']) fs.mkdirSync(path.join(P, d), { recursive: true });
  fs.mkdirSync(path.join(t, 'etc', 'asterisk'), { recursive: true });
  fs.mkdirSync(path.join(t, 'usb', 'USB-1234', 'allstarVCR'), { recursive: true });
  fs.writeFileSync(path.join(P, 'app', 'package.json'), '{"version":"1.2.3"}');
  fs.writeFileSync(path.join(P, '.env'), 'AMI_PASSWORD=old\nAPP_PORT=8080\n');
  fs.writeFileSync(path.join(P, 'data', 'db.json'), JSON.stringify({ settings: { a: 1 }, recordings: [] }));
  fs.writeFileSync(path.join(P, 'data', 'recordings', 'r.mp3'), 'audio');
  fs.writeFileSync(path.join(P, 'data', 'voices', 'v.onnx'), 'voice');
  fs.writeFileSync(path.join(P, 'data', 'announcements', 'a.wav'), 'id');
  fs.writeFileSync(path.join(t, 'etc', 'asterisk', 'rpt.conf'), '[123456](node-main)\nrxchannel = SimpleUSB/123456\n');
  fs.writeFileSync(path.join(t, 'etc', 'asterisk', 'iax.conf'), 'register => 123456:secret@register.allstarlink.org\n');
  const run = (req) => {
    fs.writeFileSync(path.join(P, 'data', 'node-request.json'), JSON.stringify({ id: 'abcdefabcdef', ...req }));
    try {
      execFileSync('bash', [HELPER], {
        env: { ...process.env, PREFIX: P, CONFIG_DIR: path.join(t, 'etc', 'asterisk'), USB_ROOT: path.join(t, 'usb'), USB_TEST: '1', NODE_BIN: process.execPath, RUN_USER: me, NO_RESTART: '1', NODE_SETUP: '/nonexistent' },
        stdio: 'pipe',
      });
    } catch {
      /* fail() exits 1; the result file says why */
    }
    return JSON.parse(fs.readFileSync(path.join(P, 'data', 'node-result.json'), 'utf8'));
  };
  const usbBackups = path.join(t, 'usb', 'USB-1234', 'allstarVCR', 'Backups');
  return { t, P, run, usbBackups };
}
const members = (f) => execFileSync('tar', ['-tzf', f]).toString().trim().split('\n');

test('helper backup: Asterisk settings, .env and data, without recordings or voices', () => {
  const { run, usbBackups } = sandbox();
  const r = run({ action: 'backup', dest: 'usb:USB-1234', reason: 'manual' });
  assert.strictEqual(r.ok, true, r.message);
  const [name] = fs.readdirSync(usbBackups);
  assert.match(name, /^allstarVCR backup 123456 \d{4}-\d\d-\d\d \d{4}\.tar\.gz$/);
  const f = path.join(usbBackups, name);
  assert.strictEqual(fs.statSync(f).mode & 0o777, 0o600);
  const m = members(f);
  for (const want of ['manifest.json', 'etc/asterisk/rpt.conf', 'etc/asterisk/iax.conf', 'allstarvcr/.env', 'allstarvcr/data/db.json', 'allstarvcr/data/announcements/a.wav']) assert.ok(m.includes(want), want);
  assert.ok(!m.some((x) => /recordings|voices|node-request/.test(x)), m.join(' '));
  const manifest = JSON.parse(execFileSync('tar', ['-xzOf', f, 'manifest.json']));
  assert.deepStrictEqual([manifest.app, manifest.format, manifest.version, manifest.nodes, manifest.appPort], ['allstarVCR', 1, '1.2.3', ['123456'], '8080']);
});

test('helper restore: settings come back, recordings stay, the node as it was is saved first', () => {
  const { t, P, run, usbBackups } = sandbox();
  run({ action: 'backup', dest: 'usb:USB-1234' });
  const f = path.join(usbBackups, fs.readdirSync(usbBackups)[0]);
  // Things go wrong.
  fs.writeFileSync(path.join(t, 'etc', 'asterisk', 'rpt.conf'), '[999999]\n');
  fs.rmSync(path.join(t, 'etc', 'asterisk', 'iax.conf'));
  fs.writeFileSync(path.join(P, '.env'), 'AMI_PASSWORD=new\n');
  fs.writeFileSync(path.join(P, 'data', 'db.json'), '{"settings":{"a":2}}');
  fs.writeFileSync(path.join(P, 'data', 'recordings', 'later.mp3'), 'newer audio');

  const r = run({ action: 'restore', file: f });
  assert.strictEqual(r.ok, true, r.message);
  assert.match(r.message, /^Restored 123456 from /);
  assert.match(fs.readFileSync(path.join(t, 'etc', 'asterisk', 'rpt.conf'), 'utf8'), /^\[123456\]/);
  assert.ok(fs.existsSync(path.join(t, 'etc', 'asterisk', 'iax.conf')));
  assert.match(fs.readFileSync(path.join(P, '.env'), 'utf8'), /AMI_PASSWORD=old/);
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(P, 'data', 'db.json'))).settings.a, 1);
  assert.ok(fs.existsSync(path.join(P, 'data', 'recordings', 'later.mp3')), 'recordings are not touched');
  const before = fs.readdirSync(path.join(P, 'data', 'backups'));
  assert.strictEqual(before.length, 1);
  assert.match(before[0], /^allstarVCR backup before restore /);
  const rr = JSON.parse(fs.readFileSync(path.join(P, 'data', 'restore-result.json')));
  assert.strictEqual(rr.before, before[0]);
  assert.match(execFileSync('tar', ['-xzOf', path.join(P, 'data', 'backups', before[0]), 'etc/asterisk/rpt.conf']).toString(), /999999/);
});

test('helper restore refuses links, unexpected files and files outside the backup folders', () => {
  const { t, P, run, usbBackups } = sandbox();
  fs.mkdirSync(usbBackups, { recursive: true });
  const evil = path.join(t, 'evil');
  fs.mkdirSync(path.join(evil, 'etc', 'asterisk'), { recursive: true });
  fs.writeFileSync(path.join(evil, 'manifest.json'), '{"format":1,"app":"allstarVCR"}');
  fs.writeFileSync(path.join(evil, 'etc', 'asterisk', 'rpt.conf'), '[1]\n');
  fs.symlinkSync('/etc/passwd', path.join(evil, 'etc', 'asterisk', 'x.conf'));
  execFileSync('tar', ['-czf', path.join(usbBackups, 'a.tar.gz'), '-C', evil, 'manifest.json', 'etc/asterisk']);
  assert.match(run({ action: 'restore', file: path.join(usbBackups, 'a.tar.gz') }).message, /isn't a plain file/);

  fs.rmSync(path.join(evil, 'etc', 'asterisk', 'x.conf'));
  fs.mkdirSync(path.join(evil, 'etc', 'cron.d'));
  fs.writeFileSync(path.join(evil, 'etc', 'cron.d', 'job'), '* * * * * root sh\n');
  execFileSync('tar', ['-czf', path.join(usbBackups, 'b.tar.gz'), '-C', evil, 'manifest.json', 'etc/asterisk', 'etc/cron.d']);
  assert.match(run({ action: 'restore', file: path.join(usbBackups, 'b.tar.gz') }).message, /has a file it shouldn't \(etc\/cron\.d/);

  assert.match(run({ action: 'restore', file: path.join(P, '.env') }).message, /isn't one of the node's backups/);
  assert.match(run({ action: 'restore', file: `${usbBackups}/../../../../opt/data/db.json` }).message, /isn't one of the node's backups/);
  assert.match(fs.readFileSync(path.join(t, 'etc', 'asterisk', 'rpt.conf'), 'utf8'), /123456/, 'nothing changed');
});

test('automatic backups keep the newest N; backups made by hand are never removed', () => {
  const { run, usbBackups } = sandbox();
  fs.mkdirSync(usbBackups, { recursive: true });
  const old = (n, auto, age) => {
    const f = path.join(usbBackups, `allstarVCR backup 123456 2026-01-0${n} 0300${auto ? ' auto' : ''}.tar.gz`);
    fs.writeFileSync(f, 'x');
    const t = new Date(Date.now() - age * 864e5);
    fs.utimesSync(f, t, t);
  };
  old(1, true, 5);
  old(2, true, 4);
  old(3, true, 3);
  old(4, false, 6);
  const r = run({ action: 'backup', dest: 'usb:USB-1234', reason: 'auto', keep: '2' });
  assert.match(r.message, /2 older automatic backup\(s\) removed/);
  const left = fs.readdirSync(usbBackups).sort();
  assert.strictEqual(left.filter((n) => / auto\.tar\.gz$/.test(n)).length, 2);
  assert.ok(left.includes('allstarVCR backup 123456 2026-01-04 0300.tar.gz'));
  assert.ok(left.includes('allstarVCR backup 123456 2026-01-03 0300 auto.tar.gz'));
});

// ---------------------------------------------------------------- dashboard side

function dashboard(t, extra = {}) {
  const cfg = { dataDir: path.join(t, 'data'), usbMountRoot: path.join(t, 'usb'), ami: { mock: true }, timezone: 'UTC', localNode: '123456' };
  const store = { data: { settings: { recordings: {} }, recordings: [] }, save() {} };
  const asked = [];
  const nodeManager = { info: { busy: null }, saved: {}, helperInstalled: true, pending: null, backup: (r) => asked.push(r), restoreBackup: (f) => asked.push({ restore: f }) };
  return { cfg, store, asked, b: new Backups({ cfg, store, nodeManager, recorder: { list: [] }, ...extra }) };
}
const makeBackup = (file, manifest) => {
  const s = fs.mkdtempSync(path.join(os.tmpdir(), 'avcr-mk-'));
  fs.writeFileSync(path.join(s, 'manifest.json'), JSON.stringify({ format: 1, app: 'allstarVCR', created: '2026-12-01T03:00:00Z', nodes: ['123456'], ...manifest }));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  execFileSync('tar', ['-czf', file, '-C', s, 'manifest.json']);
};

test('backups are listed from the node and connected drives; ids never name other files', async () => {
  const t = fs.mkdtempSync(path.join(os.tmpdir(), 'avcr-bl-'));
  const { b, asked } = dashboard(t);
  makeBackup(path.join(t, 'data', 'backups', 'allstarVCR backup 123456 2026-12-01 0300.tar.gz'), { reason: 'manual' });
  fs.mkdirSync(path.join(t, 'usb', 'MOCK-USB1', 'allstarVCR', 'Backups'), { recursive: true });
  makeBackup(path.join(t, 'usb', 'MOCK-USB1', 'allstarVCR', 'Backups', 'allstarVCR backup 123456 2026-12-02 0300 auto.tar.gz'), { reason: 'auto', created: '2026-12-02T03:00:00Z' });
  fs.writeFileSync(path.join(t, 'data', 'backups', 'junk.tar.gz'), 'not gzip');
  const { backups } = await b.list();
  assert.deepStrictEqual(
    backups.map((x) => [x.where, x.reason, x.valid]),
    [
      ['usb', 'auto', true],
      ['node', 'manual', true],
      ['node', '', false],
    ]
  );
  assert.ok(fs.existsSync(b.file(backups[0].id)));
  assert.strictEqual(decodeId(encodeId('node', '', '../db.json')), null);
  assert.strictEqual(decodeId(encodeId('node', '', 'a/b.tar.gz')), null);
  assert.strictEqual(decodeId(encodeId('usb', '../x', 'a.tar.gz')), null);
  assert.throws(() => b.file('nonsense'), /No such backup/);
  b.restore(backups[1].id);
  assert.match(asked.at(-1).restore, /data\/backups\/allstarVCR backup 123456 2026-12-01 0300\.tar\.gz$/);
});

test('an automatic backup runs when due, in the small hours or once a day overdue', () => {
  const t = fs.mkdtempSync(path.join(os.tmpdir(), 'avcr-ba-'));
  fs.mkdirSync(path.join(t, 'usb', 'MOCK-USB1', 'allstarVCR'), { recursive: true });
  const { b, store, asked } = dashboard(t);
  store.data.settings.recordings.location = { uuid: 'MOCK-USB1' };
  assert.strictEqual(b.tick(new Date('2026-12-03T14:00:00Z')), true, 'never made: right away');
  assert.strictEqual(b.tick(new Date('2026-12-03T15:00:00Z')), false);
  assert.deepStrictEqual(asked.at(-1), { dest: 'usb:MOCK-USB1', reason: 'auto', keep: 8 });
  assert.strictEqual(b.tick(new Date('2026-12-05T03:00:00Z')), false, 'weekly: not yet');
  assert.strictEqual(b.tick(new Date('2026-12-10T15:00:00Z')), false, 'due, but it waits for the night');
  assert.strictEqual(b.tick(new Date('2026-12-11T03:00:00Z')), true);
  assert.strictEqual(b.tick(new Date('2026-12-20T15:00:00Z')), true, 'more than a day overdue: any time');
  b.setSettings({ auto: 'off' });
  assert.strictEqual(b.tick(new Date('2027-01-30T03:00:00Z')), false);
  assert.throws(() => b.setSettings({ keep: 0 }), /Keep 1 to 60/);
});

test('upload keeps only real backups', async () => {
  const t = fs.mkdtempSync(path.join(os.tmpdir(), 'avcr-bu-'));
  const { b } = dashboard(t);
  await assert.rejects(b.upload(Readable.from([Buffer.from('hello')]), 'x.tar.gz'), /isn't an allstarVCR backup/);
  const f = path.join(t, 'src.tar.gz');
  makeBackup(f, {});
  const r = await b.upload(Readable.from([fs.readFileSync(f)]), 'allstarVCR backup 123456 2026-12-01 0300.tar.gz');
  assert.strictEqual(r.name, 'allstarVCR backup 123456 2026-12-01 0300.tar.gz');
  assert.deepStrictEqual(fs.readdirSync(path.join(t, 'data', 'backups')), [r.name]);
});

test('after a restore: recordings from both sides whose files are here, no stale helper request', () => {
  const t = fs.mkdtempSync(path.join(os.tmpdir(), 'avcr-br-'));
  const cfg = { dataDir: path.join(t, 'data') };
  fs.mkdirSync(path.join(t, 'data', 'recordings'), { recursive: true });
  fs.mkdirSync(path.join(t, 'data', 'backups'));
  for (const f of ['old.mp3', 'new.mp3']) fs.writeFileSync(path.join(t, 'data', 'recordings', f), 'a');
  // The "before restore" backup knows the newer recording.
  const s = fs.mkdtempSync(path.join(os.tmpdir(), 'avcr-brs-'));
  fs.mkdirSync(path.join(s, 'allstarvcr', 'data'), { recursive: true });
  fs.writeFileSync(path.join(s, 'allstarvcr', 'data', 'db.json'), JSON.stringify({ recordings: [{ id: 'n', status: 'ready', file: 'new.mp3', startedAt: '2026-12-02' }] }));
  execFileSync('tar', ['-czf', path.join(t, 'data', 'backups', 'before.tar.gz'), '-C', s, 'allstarvcr']);
  fs.writeFileSync(path.join(t, 'data', 'restore-result.json'), JSON.stringify({ at: '2026-12-03T00:00:00Z', file: 'b.tar.gz', summary: '123456 from x', before: 'before.tar.gz' }));
  const store = {
    data: {
      settings: { nodeSetup: { inFlight: { id: 'x', action: 'backup' } } },
      recordings: [
        { id: 'o', status: 'ready', file: 'old.mp3', startedAt: '2026-11-01' },
        { id: 'gone', status: 'ready', file: 'gone.mp3', startedAt: '2026-11-02' },
        { id: 'u', status: 'ready', file: 'x.mp3', store: 'usb:ABCD-1234', startedAt: '2026-11-03' },
        { id: 'r', status: 'recording', startedAt: '2026-11-04' },
      ],
    },
    save() {},
  };
  const r = takeRestoreResult(cfg, store);
  assert.strictEqual(r.file, 'b.tar.gz');
  assert.deepStrictEqual(store.data.recordings.map((x) => x.id), ['n', 'u', 'o']);
  assert.strictEqual(store.data.settings.nodeSetup.inFlight, undefined);
  assert.strictEqual(store.data.settings.nodeSetup.lastResult.action, 'restore');
  assert.strictEqual(store.data.settings.backup.lastRestore.before, 'before.tar.gz');
  assert.ok(!fs.existsSync(path.join(t, 'data', 'restore-result.json')));
  assert.strictEqual(takeRestoreResult(cfg, store), null, 'only once');
});

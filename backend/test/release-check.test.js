'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ReleaseCheck, compareVersions } = require('../src/release-check');

test('compareVersions follows Debian ordering', () => {
  const cases = [
    ['1.0.0', '1.0.1', -1],
    ['1.10.0', '1.9.9', 1],
    ['1.0.0~rc1', '1.0.0', -1],
    ['1.0.0', '1.0.0', 0],
    ['1:0.9', '2.0', 1],
    ['1.0.0-2', '1.0.0-10', -1],
    ['1.0.0+fix1', '1.0.0', 1],
  ];
  for (const [a, b, want] of cases) assert.strictEqual(Math.sign(compareVersions(a, b)), want, `${a} vs ${b}`);
});

function setup(t, fetchImpl, { sources = true, parked = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avcr-rel-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sourcesFile = path.join(dir, 'allstarvcr.sources');
  const parkedFile = path.join(dir, 'parked.sources');
  if (sources) fs.writeFileSync(sourcesFile, 'Types: deb\n');
  if (parked) fs.writeFileSync(parkedFile, 'Types: deb\n');
  const cfg = { version: '1.0.0', updateUrl: 'https://apt.example.test/', dataDir: path.join(dir, 'data') };
  return new ReleaseCheck(cfg, { fetchImpl, sourcesFile, parkedFile });
}

test('a source parked until the repository answers counts as set up (the updater turns it on)', (t) => {
  const rc = setup(t, async () => ({ ok: false, status: 404 }), { sources: false, parked: true });
  assert.strictEqual(rc.info.repoConfigured, true);
});

test('reports a newer published release', async (t) => {
  let asked;
  const rc = setup(t, async (url) => {
    asked = url;
    return { ok: true, json: async () => ({ version: '1.1.0', notes: 'Live listening', published: 'x' }) };
  });
  const info = await rc.check();
  assert.strictEqual(asked, 'https://apt.example.test/latest.json');
  assert.strictEqual(info.available, true);
  assert.strictEqual(info.latest, '1.1.0');
  assert.strictEqual(info.notes, 'Live listening');
  assert.strictEqual(info.repoConfigured, true);
});

test('same or older release is not "available"; errors keep the last good answer', async (t) => {
  let reply = { ok: true, json: async () => ({ version: '1.0.0' }) };
  const rc = setup(t, async () => reply);
  assert.strictEqual((await rc.check()).available, false);
  reply = { ok: false, status: 503 };
  const info = await rc.check();
  assert.strictEqual(info.latest, '1.0.0');
  assert.match(info.error, /HTTP 503/);
});

test('rejects a malformed latest.json', async (t) => {
  const rc = setup(t, async () => ({ ok: true, json: async () => ({ version: '<script>' }) }));
  const info = await rc.check();
  assert.strictEqual(info.latest, null);
  assert.match(info.error, /bad latest.json/);
});

test('Update now writes the request file the root-side path unit watches', async (t) => {
  const rc = setup(t, async () => ({ ok: true, json: async () => ({ version: '1.1.0' }) }), { sources: false });
  assert.strictEqual(rc.info.repoConfigured, false);
  assert.strictEqual(rc.request().requested, true);
  assert.ok(fs.existsSync(rc.requestFile));
});

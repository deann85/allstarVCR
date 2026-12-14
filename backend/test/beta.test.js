'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ReleaseCheck, compareVersions } = require('../src/release-check');
const { NodeManager } = require('../src/node-manager');

const fakeFetch = (files) => async (url) => {
  const name = url.split('/').pop();
  if (!(name in files)) return { ok: false, status: 404, json: async () => ({}) };
  return { ok: true, status: 200, json: async () => files[name] };
};

test('beta versions sort above their release and below the next one', () => {
  assert.ok(compareVersions('1.1.8+beta.202611290415', '1.1.8') > 0);
  assert.ok(compareVersions('1.1.8+beta.202611290415', '1.1.9') < 0);
  assert.ok(compareVersions('1.1.8+beta.202611300100', '1.1.8+beta.202611290415') > 0);
});

test('only beta testers are offered beta builds, and only when newer than the release', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avcr-beta-'));
  const cfg = { dataDir: dir, version: '1.1.8', updateUrl: 'https://apt.example' };
  const files = {
    'latest.json': { version: '1.1.8', notes: 'release' },
    'latest-beta.json': { version: '1.1.8+beta.202611290415', notes: 'streaming beta', beta: true },
  };
  const rc = new ReleaseCheck(cfg, { fetchImpl: fakeFetch(files), sourcesFile: '/nonexistent', parkedFile: '/nonexistent' });

  let i = await rc.check();
  assert.strictEqual(i.available, false, 'not a tester: up to date on 1.1.8');
  assert.strictEqual(i.beta, false);

  fs.writeFileSync(path.join(dir, 'beta.json'), JSON.stringify({ joined: true, login: 'kd0abc' }));
  i = await rc.check();
  assert.strictEqual(i.latest, '1.1.8+beta.202611290415');
  assert.strictEqual(i.available, true);
  assert.strictEqual(i.beta, true);
  assert.strictEqual(i.notes, 'streaming beta');

  files['latest.json'] = { version: '1.1.9', notes: 'next release' };
  i = await rc.check();
  assert.strictEqual(i.latest, '1.1.9', 'the next release wins over the older beta');
  assert.strictEqual(i.beta, false);

  fs.writeFileSync(path.join(dir, 'beta.json'), JSON.stringify({ joined: false, login: '' }));
  files['latest-beta.json'] = { version: '1.1.9+beta.202612010000' };
  i = await rc.check();
  assert.strictEqual(i.latest, '1.1.9', 'left beta: releases only');
});

test('a beta code is checked for shape before it goes to the root helper', () => {
  const nm = Object.create(NodeManager.prototype);
  let sent = null;
  nm._request = (r) => (sent = r);
  assert.throws(() => nm.betaJoin('nonsense'), /doesn't look like a beta code/);
  assert.throws(() => nm.betaJoin('kd0abc-short'), /doesn't look like a beta code/);
  nm.betaJoin('  KD0ABC-abcdefghijkmnpqr ');
  assert.deepStrictEqual(sent, { action: 'beta-join', code: 'kd0abc-abcdefghijkmnpqr' });
  // One code per node: kd0abc_1, kd0abc_2, ...
  nm.betaJoin('kd0abc_2-abcdefghijkmnpqr');
  assert.deepStrictEqual(sent, { action: 'beta-join', code: 'kd0abc_2-abcdefghijkmnpqr' });
  assert.throws(() => nm.betaJoin('kd0abc_-abcdefghijkmnpqr'), /doesn't look like a beta code/);
  assert.throws(() => nm.betaJoin('kd0abc_x-abcdefghijkmnpqr'), /doesn't look like a beta code/);
});

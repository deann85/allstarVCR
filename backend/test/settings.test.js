'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const s = require('../src/settings');
const { zoneLabels } = require('../src/time');

test('parseEnv handles quotes, escapes, comments and a bare # value', () => {
  const env = s.parseEnv(['# comment', 'A=plain', 'B="has space \\"q\\" and \\\\"', "C='single # kept'", 'D=val # trailing', 'DTMF_SUFFIX=#', 'export E=x', '', 'junk line'].join('\n'));
  assert.deepStrictEqual(env, { A: 'plain', B: 'has space "q" and \\', C: 'single # kept', D: 'val', DTMF_SUFFIX: '#', E: 'x' });
});

test('formatEnvLine round-trips through parseEnv', () => {
  for (const v of ['simple', 'p@ss:w0rd!', 'with space', 'a"b\\c', '#hash', "it's", '$HOME', '']) {
    assert.strictEqual(s.parseEnv(s.formatEnvLine('K', v)).K, v, v);
  }
});

test('updateEnvText replaces in place, renames old aliases, keeps everything else', () => {
  const before = ['# my node', 'LOCAL_NODE=47110', 'AMI_SECRET=old', 'POLL_INTERVAL_MS=1000', 'NODE_NUMBER=1'].join('\n');
  const after = s.updateEnvText(before, { NODE_NUMBER: '54321', AMI_PASSWORD: 'n3w', CALLSIGN: 'W1AW' });
  assert.strictEqual(after, ['# my node', 'NODE_NUMBER=54321', 'AMI_PASSWORD=n3w', 'POLL_INTERVAL_MS=1000', '', 'CALLSIGN=W1AW', ''].join('\n'));
});

test('read prefers new keys and falls back to old names and defaults', () => {
  assert.strictEqual(s.read({ LOCAL_NODE: '47110' }, 'NODE_NUMBER'), '47110');
  assert.strictEqual(s.read({ LOCAL_NODE: '1', NODE_NUMBER: '2' }, 'NODE_NUMBER'), '2');
  assert.strictEqual(s.read({ AMI_SECRET: 'x' }, 'AMI_PASSWORD'), 'x');
  assert.strictEqual(s.read({ PORT: '9000' }, 'APP_PORT'), '9000');
  assert.strictEqual(s.read({}, 'AMI_PORT'), '5038');
  assert.ok(s.validTimeZone(s.read({}, 'TIMEZONE')));
});

test('setupReasons: placeholders trigger setup, legacy configs without CALLSIGN do not', () => {
  assert.ok(s.setupReasons({}).length);
  assert.ok(s.setupReasons({ NODE_NUMBER: '12345', CALLSIGN: 'N0CALL', AMI_PASSWORD: 'x' }).some((r) => /N0CALL/.test(r)));
  assert.ok(s.setupReasons({ NODE_NUMBER: '12345', AMI_PASSWORD: 'your-ami-secret' }).some((r) => /AMI/.test(r)));
  assert.deepStrictEqual(s.setupReasons({ LOCAL_NODE: '47110', AMI_SECRET: 'real' }), []);
  assert.deepStrictEqual(s.setupReasons({ NODE_NUMBER: '2000' }, { mock: true }), []);
});

test('validate normalizes and rejects bad input', () => {
  const good = {
    CALLSIGN: 'w1aw', NODE_NUMBER: '54321', TIMEZONE: 'America/New_York', AMI_HOST: '127.0.0.1', AMI_PORT: '5038',
    AMI_USERNAME: 'admin', AMI_PASSWORD: 's3cret!', DASHBOARD_ADMIN_USER: 'admin', DASHBOARD_ADMIN_PASSWORD: 'longenough', APP_PORT: '8080',
  };
  const ok = s.validate(good);
  assert.deepStrictEqual(ok.errors, {});
  assert.strictEqual(ok.values.CALLSIGN, 'W1AW');
  const bad = s.validate({ ...good, CALLSIGN: 'N0CALL', NODE_NUMBER: '12ab', TIMEZONE: 'Mars/Base', AMI_PASSWORD: 'has space', DASHBOARD_ADMIN_PASSWORD: 'short', APP_PORT: '70000' });
  assert.deepStrictEqual(Object.keys(bad.errors).sort(), ['AMI_PASSWORD', 'APP_PORT', 'CALLSIGN', 'DASHBOARD_ADMIN_PASSWORD', 'NODE_NUMBER', 'TIMEZONE']);
  assert.ok(s.validate({ ...good, AMI_PASSWORD: 'semi;colon' }).errors.AMI_PASSWORD);
});

test('loadEnvFile does not override variables that are already set', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avcr-'));
  const file = path.join(dir, '.env');
  fs.writeFileSync(file, 'NODE_NUMBER=111\nCALLSIGN=W1AW\n');
  const env = { NODE_NUMBER: '222' };
  const r = s.loadEnvFile(file, env);
  assert.strictEqual(r.exists, true);
  assert.deepStrictEqual(env, { NODE_NUMBER: '222', CALLSIGN: 'W1AW' });
  assert.strictEqual(s.loadEnvFile(path.join(dir, 'missing'), {}).exists, false);
  assert.match(s.loadEnvFile(dir, {}).error, /is a directory/);
  fs.rmSync(dir, { recursive: true });
});

test('managerConfSnippet is valid manager.conf syntax with no quotes', () => {
  const snip = s.managerConfSnippet({ user: 'admin', password: 'p@ss' });
  assert.match(snip, /^\[admin\]\nsecret = p@ss\n/);
  assert.doesNotMatch(snip, /["']/);
});

test('zoneLabels gives short generic abbreviations where they exist', () => {
  assert.deepStrictEqual(zoneLabels('America/Chicago'), { abbr: 'CT', name: 'Central Time' });
  assert.strictEqual(zoneLabels('America/New_York').abbr, 'ET');
  assert.match(zoneLabels('Europe/Berlin').abbr, /^GMT\+\d|^CET|^CEST/);
});

'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { lastOsUpdate, staleLibs } = require('../src/system');

test('parses the most recent unattended-upgrades run', () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'uu-')), 'log');
  fs.writeFileSync(
    f,
    [
      '2026-11-25 04:03:10,111 INFO Starting unattended upgrades script',
      '2026-11-25 04:03:12,000 INFO No packages found that can be upgraded unattended and no pending auto-removals',
      '2026-11-26 04:05:01,500 INFO Starting unattended upgrades script',
      '2026-11-26 04:05:01,600 INFO Allowed origins are: origin=Debian,codename=bookworm-security,label=Debian-Security',
      '2026-11-26 04:05:09,900 INFO Packages that will be upgraded: libssl3 openssl',
      '2026-11-26 04:05:40,000 INFO All upgrades installed',
      '',
    ].join('\n')
  );
  assert.deepStrictEqual(lastOsUpdate(f), { at: '2026-11-26 04:05:01', packages: ['libssl3', 'openssl'], upToDate: false, errors: [] });
  assert.strictEqual(lastOsUpdate('/nonexistent/log'), null);
});

test('finds replaced (deleted) libraries in a process memory map', () => {
  const maps = [
    '7f00-7f10 r-xp 00000000 08:02 1234 /usr/lib/x86_64-linux-gnu/libssl.so.3 (deleted)',
    '7f10-7f20 r--p 00010000 08:02 1234 /usr/lib/x86_64-linux-gnu/libssl.so.3 (deleted)',
    '7f20-7f30 r-xp 00000000 08:02 5678 /usr/lib/x86_64-linux-gnu/libc.so.6',
    '7f30-7f40 rw-s 00000000 00:01 99 /dev/shm/something (deleted)',
  ].join('\n');
  assert.deepStrictEqual(staleLibs(maps), ['libssl.so.3']);
});

'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { loginUsers, Terminals, USER_RE } = require('../src/terminal');

test('terminal: offers accounts with a login shell only', () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'term-')), 'passwd');
  fs.writeFileSync(
    f,
    [
      'root:x:0:0:root:/root:/bin/bash',
      'daemon:x:1:1:daemon:/usr/sbin:/usr/sbin/nologin',
      'asterisk:x:999:999::/var/lib/asterisk:/usr/sbin/nologin',
      'n0demo:x:1000:1000:N0DEMO:/home/n0demo:/bin/bash',
      'nobody:x:65534:65534:nobody:/nonexistent:/bin/sh',
      'k0test:x:1001:1001::/home/k0test:/bin/false',
      'w0fake:x:1002:1002::/home/w0fake:',
      '',
    ].join('\n')
  );
  assert.deepStrictEqual(loginUsers(f), ['root', 'n0demo']);
  assert.deepStrictEqual(loginUsers('/nonexistent/passwd'), []);
});

test('terminal: refuses a bad user name before starting anything', () => {
  for (const bad of ['', 'Root', 'a b', '-rf', 'x;id', 'a'.repeat(33)]) assert.strictEqual(USER_RE.test(bad), false, bad);
  const sent = [];
  const ws = { send: (m) => sent.push(JSON.parse(m)), close: () => sent.push('closed') };
  const t = new Terminals({ log: { log() {}, warn() {} } });
  t.attach(ws, { user: 'x;id' });
  assert.strictEqual(sent.at(-1), 'closed');
  assert.strictEqual(sent[0].t, 'exit');
  assert.strictEqual(t.sessions.size, 0);
});

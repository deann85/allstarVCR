'use strict';
const test = require('node:test');
const assert = require('node:assert');
const net = require('net');
const { AMIClient } = require('../src/ami');

/**
 * A stand-in for Asterisk's manager port. `mode` can be changed while it runs:
 *   ok      greets, accepts the login and answers every action
 *   silent  accepts the connection and never says anything (Asterisk hung or stuck starting)
 *   deaf    greets and logs in, then stops answering (Asterisk locked up while connected)
 */
function fakeAsterisk() {
  const f = { mode: 'ok', conns: 0, logins: 0, socks: new Set() };
  f.server = net.createServer((s) => {
    f.conns++;
    f.socks.add(s);
    s.on('close', () => f.socks.delete(s));
    s.on('error', () => {});
    s.setEncoding('utf8');
    const mode = f.mode; // a connection keeps the mode it was accepted in, like a hung process would
    if (mode === 'silent') return;
    s.write('Asterisk Call Manager/9.0.0\r\n');
    let buf = '';
    s.on('data', (d) => {
      buf += d;
      for (let i; (i = buf.indexOf('\r\n\r\n')) >= 0; ) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 4);
        const id = /^ActionID: (.*)$/m.exec(block)?.[1];
        const action = /^Action: (.*)$/m.exec(block)?.[1];
        if (action === 'Login') {
          f.logins++;
          s.write(`Response: Success\r\nActionID: ${id}\r\nMessage: Authentication accepted\r\n\r\n`);
        } else if (f.mode !== 'deaf' && action !== 'Slow') {
          s.write(`Response: Success\r\nActionID: ${id}\r\nPing: Pong\r\n\r\n`);
        }
      }
    });
  });
  f.listen = () => new Promise((r) => f.server.listen(0, '127.0.0.1', () => r(f.server.address().port)));
  f.close = () => {
    for (const s of f.socks) s.destroy();
    return new Promise((r) => f.server.close(r));
  };
  return f;
}

const until = async (fn, ms, what) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.fail(`timed out waiting for ${what}`);
};

async function rig(t, mode, opts = {}) {
  const ast = fakeAsterisk();
  ast.mode = mode;
  const port = await ast.listen();
  const ami = new AMIClient({ host: '127.0.0.1', port, username: 'u', secret: 's', timeoutMs: 150, ...opts });
  t.after(async () => {
    ami.stop();
    await ast.close();
  });
  ami.start();
  return { ast, ami };
}

test('logs in, answers an action, and logs in again after Asterisk drops the connection', async (t) => {
  const { ast, ami } = await rig(t, 'ok');
  await until(() => ami.connected, 2000, 'the first login');
  assert.match((await ami.send({ Action: 'Ping' })).headers.Ping, /Pong/);
  for (const s of ast.socks) s.destroy();
  await until(() => !ami.connected, 2000, 'the drop to be noticed');
  await until(() => ami.connected, 4000, 'the second login');
  assert.equal(ast.logins, 2);
});

test('a connection that Asterisk accepts but never greets is given up on and tried again', async (t) => {
  const { ast, ami } = await rig(t, 'silent');
  // Without a time limit on the greeting the client sat on this one connection forever.
  await until(() => ast.conns >= 2, 4000, 'a second connection attempt');
  assert.equal(ami.connected, false);
  assert.match(ami.lastError, /not answering/i);
  ast.mode = 'ok'; // Asterisk is back
  await until(() => ami.connected, 6000, 'the login once Asterisk answers again');
});

test('a logged-in connection that stops answering is dropped, so the client can log in again', async (t) => {
  const { ast, ami } = await rig(t, 'ok');
  await until(() => ami.connected, 2000, 'the first login');
  let drops = 0;
  ami.on('disconnected', () => drops++);
  ast.mode = 'deaf';
  // The dashboard polls all the time; do the same. Every one of these times out.
  const poll = setInterval(() => ami.send({ Action: 'Ping' }).catch(() => {}), 50);
  t.after(() => clearInterval(poll));
  await until(() => drops === 1, 4000, 'the stuck connection to be dropped');
  ast.mode = 'ok';
  await until(() => ami.connected, 6000, 'the login on a fresh connection');
  assert.match((await ami.send({ Action: 'Ping' })).headers.Ping, /Pong/);
});

test('one slow action does not drop a connection that is still answering others', async (t) => {
  const { ami } = await rig(t, 'ok');
  await until(() => ami.connected, 2000, 'the login');
  let drops = 0;
  ami.on('disconnected', () => drops++);
  // "Slow" is never answered; pings sent meanwhile are.
  const slow = ami.send({ Action: 'Slow' }).catch((e) => e);
  for (let i = 0; i < 12; i++) {
    await ami.send({ Action: 'Ping' });
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.match((await slow).message, /timeout waiting for Slow/);
  assert.equal(drops, 0);
  assert.equal(ami.connected, true);
});

test('tells why it is retrying, once per attempt', async (t) => {
  const { ami } = await rig(t, 'silent');
  const seen = [];
  ami.on('retry', (r) => seen.push(r));
  await until(() => seen.length >= 1, 4000, 'a retry notice');
  assert.match(seen[0].error, /not answering/i);
  assert.ok(seen[0].inMs >= 1000);
});

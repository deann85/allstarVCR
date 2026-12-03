'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('events');
const { LiveListener, CONTEXT } = require('../src/listener');

/** A browser WebSocket stand-in: records what the server sends it. */
function fakeWs() {
  const ws = new EventEmitter();
  ws.readyState = 1;
  ws.sent = [];
  ws.send = (d) => ws.sent.push(JSON.parse(d));
  ws.last = () => ws.sent[ws.sent.length - 1]?.data;
  return ws;
}

/** A listener whose call is "live", with an AMI that records PlayDTMF actions. */
function liveListener({ settings } = {}) {
  const actions = [];
  const ami = {
    connected: true,
    command: async (c) => {
      if (c === 'core show channels concise') {
        return [
          `Local/L123456Q55@${CONTEXT}-00000001;1!!!1!Up!AudioSocket!x!0!!!3!10!!1.1`,
          `Local/L123456Q55@${CONTEXT}-00000001;2!${CONTEXT}!L123456Q55!2!Up!Rpt!123456,P,09955!0!!!3!10!!1.2`,
          'SIP/other-1!default!s!1!Up!Dial!x!0!!!3!10!!2.1',
        ].join('\n');
      }
      return '';
    },
    send: async (a) => {
      actions.push(a);
      return { headers: { Response: 'Success' } };
    },
  };
  const l = new LiveListener({ ami, cfg: { localNode: '123456', listen: { port: 0, host: '127.0.0.1', idleHangupSec: 0 } }, settings });
  l._start = async () => {};
  l.state = 'live';
  l.sock = { destroy() {} };
  l.callId = '123456Q55';
  return { l, actions };
}
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

test('push to talk keys with *99 on the Rpt leg, sends the microphone audio, unkeys with #', async () => {
  const { l, actions } = liveListener();
  const ws = fakeWs();
  l.addTalker(ws, 'admin');
  await l.pttOn(ws);
  assert.deepStrictEqual(
    actions.map((a) => [a.Action, a.Digit, a.Receive, a.Channel.endsWith(';2')]),
    [
      ['PlayDTMF', '*', 'true', true],
      ['PlayDTMF', '9', 'true', true],
      ['PlayDTMF', '9', 'true', true],
    ]
  );
  assert.strictEqual(ws.last().keyed, true);
  assert.strictEqual(ws.last().mine, true);
  // Silence until there's a 120 ms cushion, then the microphone audio in 20 ms frames.
  ws.emit('message', Buffer.alloc(960, 7), true);
  assert.ok(l._txFrame(320).equals(Buffer.alloc(320)));
  ws.emit('message', Buffer.alloc(1600, 7), true);
  assert.ok(l._txFrame(320).equals(Buffer.alloc(320, 7)));
  // Release: what's queued still goes out, then #.
  ws.emit('message', JSON.stringify({ type: 'ptt', on: false }), false);
  for (let i = 0; i < 10; i++) l._txFrame(320);
  await tick(20);
  assert.strictEqual(actions[actions.length - 1].Digit, '#');
  assert.strictEqual(l.talker, null);
  l.close();
});

test('one talker at a time; a disconnect unkeys at once; the time-out timer cuts off', async () => {
  let max = 30;
  const { l, actions } = liveListener({ settings: () => ({ listen: { idleHangupSec: 0 }, talk: { enabled: true, maxSeconds: max } }) });
  const a = fakeWs();
  const b = fakeWs();
  l.addTalker(a);
  l.addTalker(b);
  await l.pttOn(a);
  await l.pttOn(b);
  assert.match(b.last().error, /Someone else is talking/);
  a.emit('close');
  await tick(20);
  assert.strictEqual(l.talker, null);
  assert.strictEqual(actions[actions.length - 1].Digit, '#');
  max = 0.5;
  await l.pttOn(b);
  assert.strictEqual(l.talker, b);
  await tick(300);
  assert.strictEqual(l.talker, null);
  assert.match(b.sent.map((m) => m.data.error).filter(Boolean).pop(), /time limit/);
  l.close();
});

test('nothing is sent while not keyed, Talk off in Settings refuses, audio from others is ignored', async () => {
  const { l } = liveListener({ settings: () => ({ listen: { idleHangupSec: 0 }, talk: { enabled: false, maxSeconds: 180 } }) });
  const ws = fakeWs();
  l.addTalker(ws);
  ws.emit('message', Buffer.alloc(3200, 9), true);
  assert.ok(l._txFrame(320).equals(Buffer.alloc(320)));
  await l.pttOn(ws);
  assert.match(ws.last().error, /turned off/);
  assert.strictEqual(l.talker, null);
  l.close();
});

test('PlayDTMF unknown (ASL3 does not load app_senddtmf): the module is loaded, then it keys', async () => {
  const { l, actions } = liveListener();
  let loaded = false;
  const send = l.ami.send;
  l.ami.send = async (a) => {
    if (a.Action === 'ModuleLoad') {
      actions.push(a);
      loaded = a.Module === 'app_senddtmf.so';
      return { headers: { Response: 'Success' } };
    }
    if (a.Action === 'PlayDTMF' && !loaded) return { headers: { Response: 'Error', Message: 'Invalid/unknown command: PlayDTMF. Use Action: ListCommands to show available commands.' } };
    return send(a);
  };
  const ws = fakeWs();
  l.addTalker(ws);
  await l.pttOn(ws);
  assert.strictEqual(ws.last().keyed, true, JSON.stringify(ws.last()));
  assert.deepStrictEqual(
    actions.map((a) => a.Action + (a.Digit || a.Module)),
    ['ModuleLoadapp_senddtmf.so', 'PlayDTMF*', 'PlayDTMF9', 'PlayDTMF9']
  );
  l.close();
});

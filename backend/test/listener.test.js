'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('events');
const { LiveListener, FrameParser, frame, uuidFromBytes, fakeAsterisk, KIND, CONTEXT } = require('../src/listener');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('FrameParser reassembles frames split across chunks', () => {
  const p = new FrameParser();
  const a = frame(KIND.AUDIO, Buffer.from([1, 2, 3, 4]));
  const b = frame(KIND.HANGUP);
  const all = Buffer.concat([a, b]);
  assert.deepStrictEqual(p.push(all.subarray(0, 2)), []);
  const got = [...p.push(all.subarray(2, 5)), ...p.push(all.subarray(5))];
  assert.strictEqual(got.length, 2);
  assert.strictEqual(got[0].kind, KIND.AUDIO);
  assert.deepStrictEqual([...got[0].payload], [1, 2, 3, 4]);
  assert.strictEqual(got[1].kind, KIND.HANGUP);
  assert.strictEqual(got[1].payload.length, 0);
});

test('uuidFromBytes formats 16 bytes as a UUID', () => {
  const u = '0f8fad5b-d9cb-469f-a165-70867728950e';
  assert.strictEqual(uuidFromBytes(Buffer.from(u.replace(/-/g, ''), 'hex')), u);
});

// A fake AMI that behaves like Asterisk: Originate with AudioSocket connects back to the listener.
function fakeAmi({ loaded = true } = {}) {
  const ami = { connected: true, sent: [], commands: [], calls: new Map(), modules: new Set(loaded ? ['res_audiosocket.so', 'app_audiosocket.so'] : []) };
  ami.command = async (c) => {
    ami.commands.push(c);
    if (c.startsWith('core show application AudioSocket')) return ami.modules.has('app_audiosocket.so') ? "  -= Info about Application 'AudioSocket' =-" : 'Your application(s) is (are) not registered';
    if (c.startsWith('module show like audiosocket')) return [...ami.modules].join('\n');
    if (c.startsWith('dialplan show')) return ami.commands.filter((x) => x.startsWith('dialplan add')).join('\n');
    return '';
  };
  ami.send = async (f) => {
    ami.sent.push(f);
    if (f.Action === 'ModuleLoad') {
      // Like Asterisk: the app fails unless the resource module is already loaded.
      if (f.Module === 'app_audiosocket.so' && !ami.modules.has('res_audiosocket.so')) return { headers: { Response: 'Error', Message: 'Could not load module.' } };
      ami.modules.add(f.Module);
    }
    if (f.Action === 'Originate') {
      const [uuid, hostport] = f.Data.split(',');
      const [host, port] = hostport.split(':');
      ami.calls.set(f.Channel, fakeAsterisk(host, Number(port), uuid));
    }
    if (f.Action === 'Hangup') for (const s of ami.calls.values()) s.destroy();
    return { headers: { Response: 'Success' } };
  };
  return ami;
}

function fakeWs() {
  const ws = new EventEmitter();
  ws.readyState = 1;
  ws.bufferedAmount = 0;
  ws.audio = [];
  ws.info = [];
  ws.send = (data, opts) => (opts?.binary ? ws.audio.push(data) : ws.info.push(JSON.parse(data)));
  return ws;
}

test('streams node audio to listeners and hangs up after the last one leaves', async (t) => {
  const ami = fakeAmi();
  const cfg = { localNode: '409181', listen: { host: '127.0.0.1', port: 0, idleHangupSec: 0 } };
  const l = new LiveListener({ ami, cfg });
  l.listen();
  await new Promise((r) => l.server.once('listening', r));
  l.port = l.server.address().port;
  t.after(() => l.close());

  const ws = fakeWs();
  l.addClient(ws);
  for (let i = 0; i < 50 && l.state !== 'live'; i++) await sleep(20);
  assert.strictEqual(l.state, 'live');
  await sleep(200);

  // The call goes through Rpt phone mode on our node, and AudioSocket points back at us.
  // Its own app_rpt link name (099 + the call's digits), so it can't knock a recording off (or vice versa)
  assert.ok(ami.commands.some((c) => c.includes('Rpt(409181,P,099${EXTEN:8})') && c.includes(CONTEXT)));
  const orig = ami.sent.find((f) => f.Action === 'Originate');
  assert.match(orig.Channel, new RegExp(`^Local/L\\w+@${CONTEXT}/n$`));
  assert.strictEqual(orig.Application, 'AudioSocket');
  assert.ok(!ami.sent.some((f) => /DTMF|PlayDTMF/i.test(f.Action)), 'never sends DTMF (cannot key the transmitter)');

  assert.ok(ws.audio.length >= 5, `got ${ws.audio.length} audio frames`);
  assert.strictEqual(ws.audio[0].length, 320); // 20 ms of 16-bit 8 kHz mono
  assert.ok(ws.info.some((m) => m.type === 'listen' && m.data.state === 'live'));

  // A second listener shares the same call.
  const ws2 = fakeWs();
  l.addClient(ws2);
  await sleep(100);
  assert.strictEqual(ami.sent.filter((f) => f.Action === 'Originate').length, 1);
  assert.ok(ws2.audio.length > 0);

  ws.emit('close');
  ws2.emit('close');
  await sleep(100);
  assert.ok(ami.sent.some((f) => f.Action === 'Hangup'));
  assert.strictEqual(l.state, 'idle');
});

test('loads res_audiosocket before app_audiosocket when Asterisk has neither (ASL3 default)', async (t) => {
  const ami = fakeAmi({ loaded: false });
  const cfg = { localNode: '409181', listen: { host: '127.0.0.1', port: 0, idleHangupSec: 0 } };
  const l = new LiveListener({ ami, cfg });
  l.listen();
  await new Promise((r) => l.server.once('listening', r));
  l.port = l.server.address().port;
  t.after(() => l.close());
  const ws = fakeWs();
  l.addClient(ws);
  for (let i = 0; i < 50 && l.state !== 'live'; i++) await sleep(20);
  assert.strictEqual(l.state, 'live', l.error);
  assert.deepStrictEqual(
    ami.sent.filter((f) => f.Action === 'ModuleLoad').map((f) => f.Module),
    ['res_audiosocket.so', 'app_audiosocket.so']
  );
  ws.emit('close');
  await sleep(50);
});

test('a connection with the wrong UUID is refused', async (t) => {
  const ami = fakeAmi();
  const cfg = { localNode: '2000', listen: { host: '127.0.0.1', port: 0, idleHangupSec: 0 } };
  const l = new LiveListener({ ami, cfg });
  l.listen();
  await new Promise((r) => l.server.once('listening', r));
  l.uuid = '0f8fad5b-d9cb-469f-a165-70867728950e';
  const s = fakeAsterisk('127.0.0.1', l.server.address().port, '11111111-2222-3333-4444-555555555555');
  t.after(() => {
    s.destroy();
    l.close();
  });
  await sleep(150);
  assert.strictEqual(l.state, 'idle');
  assert.strictEqual(l.sock, null);
});

test('a browser that reconnects while the call is hanging up still gets audio', async (t) => {
  const ami = fakeAmi();
  const cfg = { localNode: '409181', listen: { host: '127.0.0.1', port: 0, idleHangupSec: 0 } };
  const l = new LiveListener({ ami, cfg });
  l.listen();
  await new Promise((r) => l.server.once('listening', r));
  l.port = l.server.address().port;
  t.after(() => l.close());

  const ws = fakeWs();
  l.addClient(ws);
  for (let i = 0; i < 50 && l.state !== 'live'; i++) await sleep(20);
  assert.strictEqual(l.state, 'live');

  // The last listener leaves; make the Hangup slow so a new browser arrives in the middle of it.
  const send = ami.send;
  let hangingUp = false;
  ami.send = async (f) => {
    if (f.Action === 'Hangup') {
      hangingUp = true;
      await sleep(150);
    }
    return send(f);
  };
  ws.emit('close');
  for (let i = 0; i < 50 && !hangingUp; i++) await sleep(5);
  assert.ok(hangingUp && l.state === 'live', 'the hangup is in progress');
  const ws2 = fakeWs();
  l.addClient(ws2); // sees the old "live" state
  for (let i = 0; i < 100 && !(l.state === 'live' && ws2.audio.length); i++) await sleep(20);
  assert.strictEqual(l.state, 'live');
  assert.ok(ws2.audio.length > 0, 'the new listener hears audio');
  assert.strictEqual(ami.sent.filter((f) => f.Action === 'Originate').length, 2);
  ws2.emit('close');
});

'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('events');
const { DvFeed, mix, PREBUFFER } = require('../src/dv-feed');

function fakeGet() {
  const calls = [];
  const get = (opts, cb) => {
    const req = new EventEmitter();
    req.destroyed = false;
    req.destroy = () => { req.destroyed = true; };
    const res = new EventEmitter();
    res.statusCode = 200;
    res.resume = () => {};
    calls.push({ opts, req, res });
    setImmediate(() => cb(res));
    return req;
  };
  return { get, calls };
}
const tone = (n, v = 1000) => { const b = Buffer.alloc(n); for (let i = 0; i < n; i += 2) b.writeInt16LE(v, i); return b; };

test('one hamVCR connection feeds every stream its own copy; closed when none wants it', async () => {
  const { get, calls } = fakeGet();
  const f = new DvFeed({ port: () => 8073, get });
  const a = f.open();
  const b = f.open();
  await new Promise((r) => setImmediate(r));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].opts.path, '/api/live');
  assert.equal(calls[0].opts.port, 8073);
  calls[0].res.emit('data', tone(PREBUFFER + 640));
  assert.equal(a.read(320).readInt16LE(0), 1000);
  assert.equal(b.read(320).readInt16LE(0), 1000, 'the second stream gets the same audio, not what is left');
  a.close();
  assert.equal(calls[0].req.destroyed, false);
  b.close();
  assert.equal(calls[0].req.destroyed, true);
  calls[0].res.emit('end'); // the old connection closing must not start a new one
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(calls.length, 1);
});

test('a short head start after quiet; silence while nobody talks', async () => {
  const { get, calls } = fakeGet();
  const f = new DvFeed({ port: () => 1, get });
  const r = f.open();
  await new Promise((x) => setImmediate(x));
  assert.equal(r.read(320).readInt16LE(0), 0);
  calls[0].res.emit('data', tone(320));
  assert.equal(r.read(320).readInt16LE(0), 0, 'waits for the head start');
  calls[0].res.emit('data', tone(PREBUFFER));
  assert.equal(r.read(320).readInt16LE(0), 1000);
  r.close();
});

test('reconnects when hamVCR goes away', async () => {
  const { get, calls } = fakeGet();
  const f = new DvFeed({ port: () => 1, get, retryMs: 10 });
  const r = f.open();
  await new Promise((x) => setImmediate(x));
  calls[0].res.emit('end');
  await new Promise((x) => setTimeout(x, 40));
  assert.equal(calls.length, 2);
  r.close();
});

test('mix adds and clips', () => {
  const m = mix(tone(4, 30000), tone(4, 10000));
  assert.equal(m.readInt16LE(0), 32767);
  assert.equal(mix(tone(2, 100), tone(2, -40)).readInt16LE(0), 60);
});

'use strict';
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { Recorder } = require('../src/recorder');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function setup({ targetNode = '2000', graceSec = 0.05 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rec-test-'));
  const control = new EventEmitter();
  const store = { data: { recordings: [], settings: { recordings: { keepDays: 0 } } }, save() {} };
  const cfg = { dataDir: dir, recordSpoolDir: dir, recordDropGraceSec: graceSec, localNode: '123456', timezone: 'America/Chicago' };
  const recorder = new Recorder({ ami: { connected: true }, control, store, cfg });
  const rec = { id: 'r1', startedAt: new Date().toISOString(), maxMinutes: 60, status: 'recording', targetNode, talkers: [] };
  store.data.recordings.push(rec);
  recorder._track(rec);
  const stops = [];
  recorder.stop = async (id, reason) => stops.push([id, reason]);
  const status = (nodes, extra = {}) =>
    control.emit('status', { amiConnected: true, amiError: null, rxKeyed: false, connections: nodes.map((n) => ({ node: n, keyed: false })), ...extra });
  const done = () => {
    clearTimeout(recorder.active.get('r1')?.watchdog);
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return { recorder, status, stops, done };
}

test('stops when the target node drops for longer than the grace period', async () => {
  const t = setup();
  t.status(['2000', '27339']);
  t.status(['27339']); // dropped
  assert.strictEqual(t.stops.length, 0, 'not before the grace period');
  await sleep(80);
  t.status(['27339']);
  assert.deepStrictEqual(t.stops, [['r1', 'node 2000 dropped']]);
  t.status([]); // no double stop
  assert.strictEqual(t.stops.length, 1);
  t.done();
});

test('a brief blip that reconnects within the grace period does not stop', async () => {
  const t = setup({ graceSec: 0.2 });
  t.status(['2000']);
  t.status([]);
  await sleep(50);
  t.status(['2000']); // back
  await sleep(200);
  t.status(['2000']);
  assert.strictEqual(t.stops.length, 0);
  t.done();
});

test('does not stop before the node was ever linked', async () => {
  const t = setup();
  t.status([]);
  await sleep(80);
  t.status([]);
  assert.strictEqual(t.stops.length, 0);
  t.done();
});

test('losing AMI is not treated as a drop', async () => {
  const t = setup();
  t.status(['2000']);
  t.status([], { amiConnected: false });
  await sleep(80);
  t.status([], { amiConnected: false });
  t.status([], { amiConnected: true, amiError: 'AMI timeout' });
  assert.strictEqual(t.stops.length, 0);
  t.done();
});

test('recordings without a target node ignore link changes', async () => {
  const t = setup({ targetNode: '' });
  t.status(['2000']);
  t.status([]);
  await sleep(80);
  t.status([]);
  assert.strictEqual(t.stops.length, 0);
  t.done();
});

'use strict';
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { Nodes, parseLocalNodes } = require('../src/nodes');
const { NodeControl } = require('../src/node-control');
const { Scheduler } = require('../src/scheduler');
const { Recorder, CONTEXT } = require('../src/recorder');
const { ListenerPool } = require('../src/listener');
const { NodeManager } = require('../src/node-manager');
const { MockAMI } = require('../src/mock-ami');

const MAIN = '409181';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const memStore = (data = {}) => ({ data: { settings: {}, schedules: [], nets: [], history: [], recordings: [], ...data }, save() {} });
const baseCfg = (over = {}) => ({
  localNode: MAIN,
  timezone: 'America/Chicago',
  commandMode: 'cmd',
  dtmf: { connect: '*3', monitor: '*2', disconnect: '*1', disconnectAll: '*76' },
  dtmfSuffix: '#',
  ami: { mock: true },
  pollMs: 1000,
  ...over,
});
const nodedb = { lookup: () => null };

// ---------------------------------------------------------------- registry

test('node list: main first, spares from db.json and EXTRA_NODES, no duplicates', () => {
  const store = memStore({ settings: { extraNodes: [{ number: '612345', label: 'Club nets' }, { number: MAIN }] } });
  const nodes = new Nodes({ cfg: baseCfg({ extraNodes: '612346, 612345,abc' }), store });
  assert.deepStrictEqual(nodes.numbers(), [MAIN, '612345', '612346']);
  assert.deepStrictEqual(nodes.spares(), ['612345', '612346']);
  assert.ok(nodes.isLocal('612346') && !nodes.isSpare(MAIN));
  assert.strictEqual(nodes.label('612345'), 'Club nets');
  assert.strictEqual(nodes.label('612346'), 'Recorder 2');
  assert.strictEqual(nodes.list().find((n) => n.number === '612346').fromEnv, true);
  assert.strictEqual(nodes.add('612345'), false, 'already there');
  assert.ok(nodes.add('612347'));
  assert.ok(nodes.remove('612347'));
  assert.deepStrictEqual(parseLocalNodes('\nNode\n----\n409181\n612345\n'), [MAIN, '612345']);
});

test('a renamed EXTRA_NODES node still belongs to the settings file', (t) => {
  const { dir, cfg, nodes, mgr } = managerRig();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  cfg.extraNodes = '612346';
  assert.ok(nodes.setLabel('612346', 'Club recorder'));
  assert.strictEqual(nodes.label('612346'), 'Club recorder');
  assert.strictEqual(nodes.list().find((n) => n.number === '612346').fromEnv, true);
  assert.throws(() => mgr.remove('612346'), /EXTRA_NODES/);
});

test('a single-node install has no spares and the same status shape as before', async () => {
  const cfg = baseCfg();
  const ami = new MockAMI(cfg);
  ami.connected = true;
  const store = memStore();
  const control = new NodeControl({ ami, cfg, nodedb, nodes: new Nodes({ cfg, store }) });
  await control.poll();
  assert.strictEqual(control.status.localNode, MAIN);
  assert.strictEqual(control.status.amiConnected, true);
  assert.deepStrictEqual(Object.keys(control.status.nodes), [MAIN]);
});

// ---------------------------------------------------------------- polling + commands

function rigControl() {
  const cfg = baseCfg();
  const ami = new MockAMI(cfg);
  ami.connected = true;
  const store = memStore({ settings: { extraNodes: [{ number: '612345' }, { number: '612346' }] } });
  const nodes = new Nodes({ cfg, store });
  const control = new NodeControl({ ami, cfg, nodedb, nodes });
  return { cfg, ami, store, nodes, control };
}

test('every local node is polled; links are kept apart per node', async () => {
  const { control } = rigControl();
  await control.connect('2560', 'transceive');
  await control.connect('27339', 'transceive', '612345'); // spare: forced to monitor
  await control.poll();
  const st = control.status;
  assert.deepStrictEqual(Object.keys(st.nodes), [MAIN, '612345', '612346']);
  assert.deepStrictEqual(st.connections.map((c) => c.node), ['2560'], 'top level is still the main node');
  assert.deepStrictEqual(control.statusOf('612345').connections.map((c) => [c.node, c.modeCode]), [['27339', 'R']]);
  assert.deepStrictEqual(control.statusOf('612346').connections, []);
  assert.strictEqual(control.statusOf('612345').localNode, '612345');
});

test('spare nodes only monitor; own nodes and unknown local nodes are refused', async () => {
  const { control } = rigControl();
  assert.strictEqual(control.linkCommand('monitor', '2560', '612345'), 'rpt cmd 612345 ilink 2 2560');
  assert.strictEqual(control.linkCommand('transceive', '2560'), `rpt cmd ${MAIN} ilink 3 2560`);
  const sent = [];
  control.exec = async (c) => sent.push(c);
  await control.connect('2560', 'transceive', '612345');
  assert.deepStrictEqual(sent, ['rpt cmd 612345 ilink 2 2560']);
  await assert.rejects(control.connect('612346', 'monitor'), /own nodes/);
  await assert.rejects(control.connect('2560', 'monitor', '555555'), /not one of this station's nodes/);
});

test('discover() reads the nodes Asterisk runs', async () => {
  const { control, nodes } = rigControl();
  await control.poll(); // XStat on each node makes the mock "have" it
  await control.discover();
  assert.deepStrictEqual(nodes.asterisk, [MAIN, '612345', '612346']);
  assert.strictEqual(nodes.list().every((n) => n.inAsterisk), true);
});

// ---------------------------------------------------------------- scheduler

function rigScheduler({ schedules, spareLinks = {}, mainLinks = [], scheduleLinks } = {}) {
  const sent = [];
  const conns = { [MAIN]: mainLinks, 612345: spareLinks['612345'] || [], 612346: spareLinks['612346'] || [] };
  const st = (n) => ({ amiConnected: true, amiError: null, localNode: n, connections: conns[n].map((x) => ({ node: x, modeCode: n === MAIN ? 'T' : 'R' })) });
  const store = memStore({ schedules, scheduleLinks, settings: { extraNodes: [{ number: '612345' }, { number: '612346' }] } });
  const cfg = baseCfg();
  const nodes = new Nodes({ cfg, store });
  const control = {
    nodes,
    main: MAIN,
    get status() {
      return st(MAIN);
    },
    statusOf: (n) => st(String(n || MAIN)),
    async connect(target, mode, local) {
      sent.push(`connect ${target} ${mode} on ${local}`);
      conns[local].push(target);
      return '';
    },
    async disconnect(target, local) {
      sent.push(`disconnect ${target} on ${local}`);
      conns[local] = conns[local].filter((x) => x !== target);
      return '';
    },
  };
  const scheduler = new Scheduler({ store, control, cfg });
  scheduler.recorder = { list: store.data.recordings, stopForSchedule: async () => {} };
  return { sent, store, scheduler, conns };
}
const sch = (over) => ({ label: 'Net', mode: 'transceive', connect: '19:00', disconnect: '20:00', oneTime: false, days: [1], enabled: true, ...over });

test('"any free recording node" takes a free spare, then frees it on disconnect', async () => {
  const { sent, store, scheduler } = rigScheduler({
    schedules: [sch({ id: 'a', node: '2560', localNode: 'spare' }), sch({ id: 'b', node: '27339', localNode: 'spare' })],
    mainLinks: ['1111'], // main node busy with something else
  });
  const r1 = await scheduler.fire('a', 'connect', 'manual');
  assert.strictEqual(r1.localNode, '612345');
  const r2 = await scheduler.fire('b', 'connect', 'manual');
  assert.strictEqual(r2.localNode, '612346', 'second net goes to the other spare: both record at once');
  assert.deepStrictEqual(store.data.spareAssign, { a: '612345', b: '612346' });
  assert.deepStrictEqual(sent, ['connect 2560 monitor on 612345', 'connect 27339 monitor on 612346']);
  assert.strictEqual(await scheduler.recordingNode(store.data.schedules[0]), '612345');
  await scheduler.fire('a', 'disconnect', 'manual');
  assert.deepStrictEqual(sent.at(-1), 'disconnect 2560 on 612345');
  assert.deepStrictEqual(store.data.spareAssign, { b: '612346' });
  assert.deepStrictEqual(store.data.scheduleLinks, { 612345: {}, 612346: { 27339: 'b' } });
});

test('a reserved spare is not handed out twice before its link shows up', async () => {
  const { scheduler } = rigScheduler({ schedules: [] });
  const a = scheduler.reserveSpare('listen:a');
  const b = scheduler.reserveSpare('record:b');
  const c = scheduler.reserveSpare('listen:c');
  assert.deepStrictEqual([a, b, c], ['612345', '612346', null], 'two requests at the same moment get different nodes');
  scheduler.releaseSpare(a, 'record:b'); // only the owner can release
  assert.strictEqual(scheduler.pickSpare(), null);
  scheduler.releaseSpare(a, 'listen:a'); // e.g. its connect failed
  assert.strictEqual(scheduler.pickSpare(), '612345');
});

test('"any free recording node" skips a spare that Play or Record now is linking', async () => {
  const { sent, scheduler } = rigScheduler({ schedules: [sch({ id: 'a', node: '2560', localNode: 'spare' })] });
  scheduler.reserveSpare('listen:x');
  const r = await scheduler.fire('a', 'connect', 'manual');
  assert.strictEqual(r.localNode, '612346');
  assert.deepStrictEqual(sent, ['connect 2560 monitor on 612346']);
});

test('no free spare: the connect fails clearly and nothing is sent', async () => {
  const { sent, store, scheduler } = rigScheduler({
    schedules: [sch({ id: 'a', node: '2560', localNode: 'spare' })],
    spareLinks: { 612345: ['1000'], 612346: [] },
  });
  store.data.recordings.push({ status: 'recording', node: '612346' }); // busy recording
  const r = await scheduler.fire('a', 'connect', 'manual');
  assert.strictEqual(r.ok, false);
  assert.match(r.message, /No recording node is free/);
  assert.deepStrictEqual(sent, []);
  assert.deepStrictEqual(store.data.spareAssign, {});
});

test('drop-before-connect only touches the schedule\'s own local node', async () => {
  const { sent, scheduler } = rigScheduler({
    schedules: [sch({ id: 'a', node: '2560', localNode: '612345' }), sch({ id: 'b', node: '3000' })],
    mainLinks: ['4000'],
    spareLinks: { 612345: ['5000'] },
    scheduleLinks: { [MAIN]: { 4000: 'x' }, 612345: { 5000: 'y' } },
  });
  await scheduler.preDrop('a');
  assert.deepStrictEqual(sent, ['disconnect 5000 on 612345'], 'main node link 4000 stays up');
  await scheduler.preDrop('b');
  assert.deepStrictEqual(sent, ['disconnect 5000 on 612345', `disconnect 4000 on ${MAIN}`]);
  const spareOnly = await scheduler.preDrop('a');
  assert.deepStrictEqual(spareOnly.dropped, []);
});

test('a record-only schedule records from whichever node has the net linked', async () => {
  const { scheduler } = rigScheduler({ schedules: [sch({ id: 'a', node: '2560', recordOnly: true })], spareLinks: { 612346: ['2560'] } });
  assert.strictEqual(await scheduler.recordingNode(scheduler.store.data.schedules[0]), '612346');
});

test('a schedule on a removed spare node falls back to the main node', () => {
  const { scheduler } = rigScheduler({ schedules: [] });
  assert.strictEqual(scheduler.localFor({ id: 'z', localNode: '777777' }), MAIN);
  assert.strictEqual(scheduler.localFor({ id: 'z', localNode: '' }), MAIN);
  assert.strictEqual(scheduler.localFor({ id: 'z', localNode: 'spare' }), null, 'no spare assigned yet');
});

// ---------------------------------------------------------------- recorder

function recorderRig() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mn-rec-'));
  const cfg = baseCfg({ dataDir: dir, recordSpoolDir: dir, recordDropGraceSec: 0.05, lameBin: 'false-lame-missing' });
  const ami = new MockAMI(cfg);
  ami.connected = true;
  const control = new EventEmitter();
  control.isLocal = (n) => [MAIN, '612345'].includes(String(n));
  const store = memStore();
  const recorder = new Recorder({ ami, control, store, cfg });
  return { dir, ami, control, store, recorder };
}

test('recording on a spare node runs Rpt(<spare>,P) with its own extension', async (t) => {
  const { dir, ami, recorder } = recorderRig();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const rec = await recorder.start({ label: 'Two', localNode: '612345', targetNode: '2560' });
  assert.strictEqual(rec.node, '612345');
  assert.match(rec.exten, /^R612345Q\d+$/);
  assert.ok(ami.dialplan.includes('_R612345Q.,2,Rpt(612345,P,098${EXTEN:8})'));
  assert.ok(ami.calls.has(`Local/${rec.exten}@${CONTEXT}`));
  await recorder.stop(rec.id, 'test');
  await assert.rejects(recorder.start({ localNode: '999999' }), /not one of this station's nodes/);
});

test('talker timeline and drop detection follow the recording\'s own node', async (t) => {
  const { dir, control, store, recorder } = recorderRig();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const rec = { id: 'r1', node: '612345', targetNode: '2560', startedAt: new Date(Date.now() - 5000).toISOString(), maxMinutes: 60, status: 'recording', talkers: [] };
  store.data.recordings.push(rec);
  recorder._track(rec);
  const stops = [];
  recorder.stop = async (id, reason) => stops.push(reason);
  const status = (spareConns, mainConns = []) =>
    control.emit('status', {
      amiConnected: true,
      connections: mainConns,
      nodes: {
        [MAIN]: { amiConnected: true, connections: mainConns },
        612345: { amiConnected: true, connections: spareConns },
      },
    });
  status([{ node: '2560', keyed: true, callsign: 'W1AW' }], [{ node: '9999', keyed: true }]);
  await sleep(1000);
  status([{ node: '2560', keyed: false }], [{ node: '2560', keyed: false }]);
  assert.deepStrictEqual(rec.talkers.map((x) => x.node), ['2560'], 'main node talker 9999 is not in this recording');
  status([], [{ node: '2560' }]); // gone from the spare (still on main: irrelevant)
  await sleep(80);
  status([], [{ node: '2560' }]);
  assert.deepStrictEqual(stops, ['node 2560 dropped']);
  clearTimeout(recorder.active.get('r1')?.watchdog);
});

// ---------------------------------------------------------------- listening

test('each local node gets its own listener and audio port', (t) => {
  const cfg = baseCfg({ listen: { host: '127.0.0.1', port: 0, idleHangupSec: 0 } });
  const pool = new ListenerPool({ ami: {}, cfg });
  // Don't open sockets for this check.
  pool.get = function (node) {
    node = String(node || cfg.localNode);
    if (!this.byNode.has(node)) this.byNode.set(node, { node, port: node === MAIN ? cfg.listen.port : this.nextPort++, clients: new Set() });
    return this.byNode.get(node);
  };
  t.after(() => pool.byNode.clear());
  assert.strictEqual(pool.get().node, MAIN);
  assert.strictEqual(pool.get('612345').port, 1);
  assert.strictEqual(pool.get('612346').port, 2);
  assert.strictEqual(pool.get('612345').port, 1, 'reused');
  assert.strictEqual(pool.listeners, 0);
});

// ---------------------------------------------------------------- node manager

function managerRig({ mock = true, helper = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mn-mgr-'));
  const unit = path.join(dir, 'allstarvcr-node.path');
  if (helper) fs.writeFileSync(unit, '');
  const cfg = baseCfg({ dataDir: dir, ami: { mock }, nodeHelperUnit: unit });
  const store = memStore();
  const nodes = new Nodes({ cfg, store });
  const conns = {};
  const st = {}; // per-node overrides of the polled status
  const control = { statusOf: (n) => ({ amiConnected: true, amiError: null, rxKeyed: false, txKeyed: false, connections: conns[n] || [], ...st[n] }), discover: async () => null };
  const recorder = { list: store.data.recordings };
  const changes = [];
  const mgr = new NodeManager({ cfg, store, nodes, control, recorder, listeners: () => 0, onChange: () => changes.push(1), onSchedulesChanged: () => changes.push('s') });
  return { dir, cfg, store, nodes, conns, st, recorder, mgr, changes };
}

test('adding a node: checks the input, then the node appears and Asterisk needs a restart', async (t) => {
  const { dir, store, nodes, mgr } = managerRig();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.throws(() => mgr.add({ number: '12', password: 'abcdef' }), /4 to 7 digits/);
  assert.throws(() => mgr.add({ number: MAIN, password: 'abcdef' }), /already set up/);
  assert.throws(() => mgr.add({ number: '612345', password: '' }), /node password/);
  mgr.add({ number: '612345', password: 'Secret99' });
  assert.deepStrictEqual(mgr.info.busy, { action: 'add', number: '612345' });
  assert.throws(() => mgr.add({ number: '612346', password: 'Secret99' }), /still being made/);
  await sleep(1700);
  assert.deepStrictEqual(nodes.spares(), ['612345']);
  assert.strictEqual(mgr.info.restartNeeded, true);
  assert.strictEqual(store.data.settings.nodeSetup.lastResult.ok, true);
  mgr.add({ number: '1500', password: '' }); // private nodes need no password
  await sleep(1700);
  assert.deepStrictEqual(nodes.spares(), ['612345', '1500']);
});

test('a node on the same AllStarLink server can reuse a registered node\'s password', (t) => {
  const { dir, mgr } = managerRig({ mock: false, helper: true });
  t.after(() => {
    mgr.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  // The main node (409181) is registered; 409182 is next to it, so the helper copies its password.
  mgr.add({ number: '409182', password: '', sameAs: MAIN });
  const req = JSON.parse(fs.readFileSync(path.join(dir, 'node-request.json'), 'utf8'));
  assert.deepStrictEqual([req.action, req.number, req.password, req.sameAs], ['add', '409182', '', MAIN]);
});

test('reusing a password needs a registered node of this station; a typed password wins', (t) => {
  const { dir, mgr } = managerRig({ mock: false, helper: true });
  t.after(() => {
    mgr.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  assert.throws(() => mgr.add({ number: '409182', password: '', sameAs: '2560' }), /not a registered node of this station/);
  assert.throws(() => mgr.add({ number: '409182', password: '', sameAs: '1500' }), /not a registered node of this station/);
  assert.throws(() => mgr.add({ number: '409182', password: '' }), /node password/);
  mgr.add({ number: '409182', password: 'Other123', sameAs: MAIN });
  const req = JSON.parse(fs.readFileSync(path.join(dir, 'node-request.json'), 'utf8'));
  assert.deepStrictEqual([req.password, req.sameAs], ['Other123', ''], 'a typed password is used as is');
});

test('the request file is private and the helper\'s result is picked up', async (t) => {
  const { dir, nodes, mgr } = managerRig({ mock: false, helper: true });
  t.after(() => {
    mgr.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  mgr.add({ number: '612345', password: 'Secret99' });
  const reqFile = path.join(dir, 'node-request.json');
  const req = JSON.parse(fs.readFileSync(reqFile, 'utf8'));
  assert.deepStrictEqual([req.action, req.number, req.password], ['add', '612345', 'Secret99']);
  if (process.platform !== 'win32') assert.strictEqual(fs.statSync(reqFile).mode & 0o777, 0o600);
  // What bin/node-manage.sh does:
  fs.unlinkSync(reqFile);
  fs.writeFileSync(path.join(dir, 'node-result.json'), JSON.stringify({ id: req.id, action: 'add', number: '612345', ok: true, message: 'Node 612345 was added.' }));
  await sleep(1300);
  assert.strictEqual(mgr.info.busy, null);
  assert.deepStrictEqual(nodes.spares(), ['612345']);
});

test('without the helper installed, adding a node explains what to do', (t) => {
  const { dir, mgr } = managerRig({ mock: false, helper: false });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.strictEqual(mgr.info.helperInstalled, false);
  assert.throws(() => mgr.add({ number: '612345', password: 'Secret99' }), /asl-menu/);
});

test('Asterisk restarts only when nothing is going on', (t) => {
  const { dir, store, conns, recorder, mgr } = managerRig();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const now = new Date('2026-11-30T15:00:00Z'); // 09:00 in Chicago
  assert.strictEqual(mgr.idleReason(now), '');
  conns[MAIN] = [{ node: '2560' }];
  assert.match(mgr.idleReason(now), /linked to 2560/);
  conns[MAIN] = [];
  recorder.list.push({ status: 'recording', node: MAIN });
  assert.match(mgr.idleReason(now), /recording/);
  recorder.list.length = 0;
  store.data.schedules.push(sch({ id: 'a', label: 'Morning net', node: '2560', connect: '09:10', disconnect: '10:00', days: [1] }));
  assert.match(mgr.idleReason(now), /Morning net/);
});

test('no automatic restart without reliable status, or during a local conversation', (t) => {
  const { dir, nodes, st, mgr } = managerRig();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const now = new Date('2026-11-30T15:00:00Z');
  // AMI down: every node looks unlinked, but that says nothing about the links.
  st[MAIN] = { amiConnected: false, amiError: 'Connecting to AMI...', connections: [] };
  assert.match(mgr.idleReason(now), /waiting for node 409181's status/);
  // A failed poll on a connected AMI is no better.
  st[MAIN] = { amiError: 'XStat: timeout' };
  assert.match(mgr.idleReason(now), /waiting for node 409181/);
  st[MAIN] = { rxKeyed: true };
  assert.match(mgr.idleReason(now), /node 409181 is receiving/);
  st[MAIN] = { txKeyed: true };
  assert.match(mgr.idleReason(now), /node 409181 is transmitting/);
  delete st[MAIN];
  // A node added but not loaded yet has no status: that's expected, not a reason to wait.
  nodes.add('612345');
  nodes.asterisk = [MAIN];
  st['612345'] = { amiError: 'XStat: error (is node 612345 defined in rpt.conf?)' };
  assert.strictEqual(mgr.idleReason(now), '');
});

test('a removed spare that is still linked keeps the restart waiting', async (t) => {
  const { dir, nodes, conns, mgr } = managerRig();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const now = new Date('2026-11-30T15:00:00Z');
  nodes.add('612345');
  conns['612345'] = [{ node: '2560' }];
  mgr.remove('612345');
  await sleep(1700);
  assert.deepStrictEqual(nodes.spares(), []);
  assert.deepStrictEqual(nodes.retiring(), ['612345']);
  assert.match(mgr.idleReason(now), /node 612345 is linked to 2560/);
  conns['612345'] = [];
  assert.strictEqual(mgr.idleReason(now), '');
  nodes.clearRetiring([MAIN]); // after the restart Asterisk no longer runs it
  assert.deepStrictEqual(nodes.retiring(), []);
});

test('a node change in flight when the dashboard restarts is finished afterwards', async (t) => {
  const first = managerRig({ mock: false, helper: true });
  t.after(() => fs.rmSync(first.dir, { recursive: true, force: true }));
  first.mgr.add({ number: '612345', password: 'Secret99' });
  const reqFile = path.join(first.dir, 'node-request.json');
  const req = JSON.parse(fs.readFileSync(reqFile, 'utf8'));
  assert.deepStrictEqual(first.store.data.settings.nodeSetup.inFlight, { id: req.id, action: 'add', number: '612345', at: req.at });
  assert.ok(!JSON.stringify(first.store.data).includes('Secret99'), 'the password is never stored in db.json');
  first.mgr.stop(); // the dashboard stops...
  // ...the helper does its work meanwhile...
  fs.unlinkSync(reqFile);
  fs.writeFileSync(path.join(first.dir, 'node-result.json'), JSON.stringify({ id: req.id, action: 'add', number: '612345', ok: true, message: 'Node 612345 was added.' }));
  // ...and a new dashboard starts on the same data.
  const nodes = new Nodes({ cfg: first.cfg, store: first.store });
  const mgr = new NodeManager({ cfg: first.cfg, store: first.store, nodes, control: { statusOf: () => ({}), discover: async () => null }, recorder: first.recorder, listeners: () => 0 });
  mgr.start();
  t.after(() => mgr.stop());
  assert.deepStrictEqual(mgr.info.busy, { action: 'add', number: '612345' });
  await sleep(1300);
  assert.strictEqual(mgr.info.busy, null);
  assert.deepStrictEqual(nodes.spares(), ['612345']);
  assert.strictEqual(mgr.info.restartNeeded, true);
  assert.strictEqual(first.store.data.settings.nodeSetup.inFlight, undefined);
});

test('removing a spare moves its schedules to another recording node or the main node', async (t) => {
  const { dir, store, nodes, mgr, changes } = managerRig();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  nodes.add('612345');
  nodes.add('612346');
  store.data.schedules.push(sch({ id: 'a', node: '2560', localNode: '612345' }));
  store.data.spareAssign = { b: '612345' };
  assert.throws(() => mgr.remove(MAIN), /main node/);
  mgr.remove('612345');
  await sleep(1700);
  assert.deepStrictEqual(nodes.spares(), ['612346']);
  assert.strictEqual(store.data.schedules[0].localNode, 'spare');
  assert.deepStrictEqual(store.data.spareAssign, {});
  assert.ok(changes.includes('s'));
  mgr.remove('612346');
  await sleep(1700);
  assert.strictEqual(store.data.schedules[0].localNode, '', 'no recording nodes left: back to the main node');
});

// ---------------------------------------------------------------- hidden connected nodes

test('hidden links: hide, list, unhide (stored in db.json; a local spare can be hidden too)', () => {
  const store = memStore({ settings: { extraNodes: [{ number: '612345' }] } });
  const nodes = new Nodes({ cfg: baseCfg(), store });
  assert.deepStrictEqual(nodes.hiddenLinks(), []);
  assert.strictEqual(nodes.hideLink('1977'), true);
  assert.strictEqual(nodes.hideLink('696179'), true);
  assert.strictEqual(nodes.hideLink('1977'), true); // idempotent, no duplicate
  assert.deepStrictEqual(nodes.hiddenLinks(), ['1977', '696179']);
  assert.strictEqual(nodes.isHiddenLink('1977'), true);
  assert.strictEqual(nodes.isHiddenLink('409180'), false);
  assert.deepStrictEqual(store.data.settings.hiddenLinks, ['1977', '696179']);
  // a bad number is refused; the main node can never be hidden
  assert.strictEqual(nodes.hideLink('abc'), false);
  assert.strictEqual(nodes.hideLink(MAIN), false);
  // a local spare/hub node CAN be hidden (it stays registered and local, just out of the list)
  assert.strictEqual(nodes.hideLink('612345'), true);
  assert.ok(nodes.hiddenLinks().includes('612345'));
  assert.strictEqual(nodes.isHiddenLink('612345'), true);
  assert.strictEqual(nodes.isLocal('612345'), true); // still a registered spare, still streamable
  // the main node is never reported hidden, even if it somehow lands in the stored list
  store.data.settings.hiddenLinks.push(MAIN);
  assert.ok(!nodes.hiddenLinks().includes(MAIN));
  nodes.unhideLink('1977');
  assert.ok(!nodes.hiddenLinks().includes('1977'));
  assert.ok(nodes.hiddenLinks().includes('696179'));
});

test('hidden links: HIDDEN_LINKS in the environment is honored too', () => {
  const nodes = new Nodes({ cfg: baseCfg({ hiddenLinks: '1977, 696179 ,bad' }), store: memStore() });
  assert.deepStrictEqual(nodes.hiddenLinks(), ['1977', '696179']);
  assert.strictEqual(nodes.isHiddenLink('696179'), true);
});

// ---------------------------------------------------------------- node roles (recorder / bridge)

test('node roles: a spare can be a bridge; default recorder; stays local + streamable', () => {
  const store = memStore({ settings: { extraNodes: [{ number: '696179' }, { number: '612345' }] } });
  const nodes = new Nodes({ cfg: baseCfg(), store });
  // defaults
  assert.strictEqual(nodes.roleOf(MAIN), 'main');
  assert.strictEqual(nodes.roleOf('696179'), 'recorder');
  assert.strictEqual(nodes.roleOf('999999'), null); // not a spare, no role
  assert.deepStrictEqual(nodes.recorders(), ['696179', '612345']);
  assert.deepStrictEqual(nodes.bridges(), []);
  // make one a bridge
  assert.strictEqual(nodes.setRole('696179', 'bridge'), true);
  assert.strictEqual(nodes.isBridge('696179'), true);
  assert.deepStrictEqual(nodes.bridges(), ['696179']);
  assert.deepStrictEqual(nodes.recorders(), ['612345']);
  assert.strictEqual(nodes.isLocal('696179'), true); // still local -> still streamable
  assert.strictEqual(nodes.isSpare('696179'), true);
  assert.strictEqual(store.data.settings.extraNodes.find((x) => x.number === '696179').role, 'bridge');
  // a bridge can still be hidden from the list (1.1.32), and that is independent of its role
  assert.strictEqual(nodes.hideLink('696179'), true);
  assert.strictEqual(nodes.isHiddenLink('696179'), true);
  // the main node and non-spares can't take a role
  assert.strictEqual(nodes.setRole(MAIN, 'bridge'), false);
  assert.strictEqual(nodes.setRole('999999', 'bridge'), false);
  // back to recorder clears the flag
  assert.strictEqual(nodes.setRole('696179', 'recorder'), true);
  assert.strictEqual(nodes.isBridge('696179'), false);
  assert.ok(!('role' in store.data.settings.extraNodes.find((x) => x.number === '696179')));
  // list() carries the role
  const list = nodes.list();
  assert.strictEqual(list.find((n) => n.number === MAIN).role, 'main');
  assert.strictEqual(list.find((n) => n.number === '612345').role, 'recorder');
});

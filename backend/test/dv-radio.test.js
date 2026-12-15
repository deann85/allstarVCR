'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { DvRadio, USRP_PORT } = require('../src/dv-radio');

function setup({ asterisk = ['450270'], station = ['450270'], hamvcrOld = false } = {}) {
  const node = { rxKeyed: false, txKeyed: false };
  let busy = '';
  const calls = { air: [], exec: [], helper: [] };
  const air = { enabled: false, port: 0 };
  const links = [];
  const nm = {
    saved: { lastResult: null, restartNeeded: false },
    pending: null,
    dvRadio(on, number) { calls.helper.push([on, number]); this.saved.lastResult = { action: 'dv-radio', number, ok: true, message: 'ok' }; this.saved.restartNeeded = true; },
  };
  const r = new DvRadio({
    store: { data: { settings: {} }, save() {} },
    nodes: { numbers: () => station, asterisk },
    control: {
      main: '450270',
      statusOf: () => ({ amiConnected: true, connections: links, ...node }),
      linkCommand: (a, t, n) => `${a} ${t} ${n}`,
      exec: async (c) => { calls.exec.push(c); if (c.startsWith('localMonitor')) links.push({ node: c.split(' ')[1] }); },
    },
    nodeManager: nm,
    hamvcr: {
      air: async (set) => {
        if (hamvcrOld) throw new Error("This hamVCR can't play on the radio yet: update it");
        if (set) { calls.air.push(set); Object.assign(air, set.enabled ? set : { enabled: false, port: 0 }); }
        return { ...air };
      },
    },
    busy: () => busy,
  });
  return { r, calls, nm, air, links, asterisk, node, setBusy: (b) => { busy = b; } };
}

test('off until turned on; on: private node 1999, hamVCR sends to the USRP port', async () => {
  const { r, calls } = setup();
  assert.equal(r.view().enabled, false);
  assert.equal(r.linkNode(), '');
  await r.check();
  assert.deepEqual(calls.exec, []);
  const v = await r.enable();
  assert.equal(v.enabled, true);
  assert.equal(v.node, '1999');
  assert.deepEqual(calls.helper, [[true, '1999']]);
  assert.deepEqual(calls.air, [{ enabled: true, port: USRP_PORT }]);
  assert.equal(r.linkNode(), '1999');
  assert.equal(v.waitingForRestart, true);
});

test('links only after the restart, in local monitor mode, and relinks if dropped', async () => {
  const { r, calls, nm, asterisk, links } = setup();
  await r.enable();
  await r.check();
  assert.deepEqual(calls.exec, [], 'no link before Asterisk runs the new node');
  nm.saved.restartNeeded = false;
  asterisk.push('1999');
  await r.check();
  assert.deepEqual(calls.exec, ['localMonitor 1999 450270']);
  assert.equal(r.view().linked, true);
  links.length = 0; // someone pressed "disconnect all"
  r.lastLinkTry = 0;
  await r.check();
  assert.deepEqual(calls.exec, ['localMonitor 1999 450270', 'localMonitor 1999 450270']);
});

test('a main node numbered 1999 (ASL3 default) gets 1998; old hamVCR is refused clearly', async () => {
  const { r } = setup({ asterisk: ['1999'], station: ['1999'] });
  assert.equal((await r.enable()).node, '1998');
  await assert.rejects(setup({ hamvcrOld: true }).r.enable(), /update it/);
});

test('off: hamVCR stops, the link drops and the node is removed', async () => {
  const { r, calls } = setup();
  await r.enable();
  const v = await r.disable();
  assert.equal(v.enabled, false);
  assert.deepEqual(calls.helper.at(-1), [false, '1999']);
  assert.deepEqual(calls.air.at(-1), { enabled: false });
  assert.equal(calls.exec.at(-1), 'disconnect 1999 450270');
  assert.equal(r.linkNode(), '');
});

test('the USRP port is where chan_usrp listens (USRP/127.0.0.1:34001:32001)', () => {
  assert.equal(USRP_PORT, 32001);
});

test('pauses while the main node records or carries a scheduled net; the link stays up', async () => {
  const { r, calls, nm, asterisk, air, setBusy } = setup();
  await r.enable();
  nm.saved.restartNeeded = false;
  asterisk.push('1999');
  await r.check();
  assert.equal(air.enabled, true);
  setBusy('allstarVCR is recording on this node');
  await r.check();
  assert.equal(air.enabled, false, 'hamVCR stopped');
  assert.equal(r.view().paused, 'allstarVCR is recording on this node');
  assert.ok(!calls.exec.some((c) => c.startsWith('disconnect')), 'never unlinked to pause (no announcements)');
  setBusy('');
  await r.check();
  assert.equal(air.enabled, true);
  assert.equal(air.port, 32001);
  assert.equal(r.view().paused, '');
  assert.equal(calls.exec.filter((c) => c.startsWith('localMonitor')).length, 1, 'linked once only');
});

test('turned on during a recording: hamVCR waits', async () => {
  const { r, calls, setBusy } = setup();
  setBusy('a schedule has a net linked on this node');
  await r.enable();
  assert.deepEqual(calls.air, []);
});

test('relinks only when nobody is talking (app_rpt announces every link)', async () => {
  const { r, calls, nm, asterisk, links, node } = setup();
  await r.enable();
  nm.saved.restartNeeded = false;
  asterisk.push('1999');
  node.rxKeyed = true;
  await r.check();
  assert.deepEqual(calls.exec, [], 'not while the radio hears someone');
  node.rxKeyed = false;
  links.push({ node: '2000', keyed: false, secsSinceKeyed: 3 });
  await r.check();
  assert.deepEqual(calls.exec, [], 'not right after a link talked');
  links[0].secsSinceKeyed = 60;
  await r.check();
  assert.deepEqual(calls.exec, ['localMonitor 1999 450270']);
});

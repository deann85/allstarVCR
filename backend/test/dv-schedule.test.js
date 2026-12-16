'use strict';
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const dv = require('../src/dv-schedule');
const { HamvcrClient } = require('../src/hamvcr-client');
const { Scheduler } = require('../src/scheduler');

const base = { connect: '19:00', disconnect: '20:30', days: [2] };

test('sanitize: each network needs its own target, and a label is made up', () => {
  const d = dv.sanitize({ ...base, mode: 'dmr', tg: '31665' });
  assert.strictEqual(d.mode, 'DMR');
  assert.strictEqual(d.tg, 31665);
  assert.strictEqual(d.label, 'DMR talkgroup 31665');
  assert.strictEqual(dv.sanitize({ ...base, mode: 'YSF', room: 'REDBUD-LINK', label: 'Redbud net' }).label, 'Redbud net');
  assert.strictEqual(dv.sanitize({ ...base, mode: 'M17', host: 'm17.example.net', module: 'c' }).module, 'C');
  assert.strictEqual(dv.sanitize({ ...base, mode: 'M17', host: 'm17.example.net', module: 'C' }).port, 17000);
  assert.throws(() => dv.sanitize({ ...base, mode: 'TETRA' }), /Pick/);
  const ds = dv.sanitize({ ...base, mode: 'dstar', reflector: 'xlx307', module: 'd' });
  assert.deepStrictEqual([ds.reflector, ds.module, ds.label], ['XLX307', 'D', 'D-STAR XLX307 D']);
  assert.deepStrictEqual(dv.tuneBody({ id: 'z', ...ds }), { id: 'z', label: 'D-STAR XLX307 D', mode: 'DSTAR', minutes: 95, by: 'allstarVCR', reflector: 'XLX307', module: 'D' });
  assert.throws(() => dv.sanitize({ ...base, mode: 'DSTAR', reflector: 'ABC123', module: 'C' }), /D-STAR reflector/);
  assert.throws(() => dv.sanitize({ ...base, mode: 'DSTAR', reflector: 'REF001', module: '' }), /D-STAR module/);
  assert.throws(() => dv.sanitize({ ...base, mode: 'DMR' }), /Talkgroup/);
  assert.throws(() => dv.sanitize({ ...base, mode: 'YSF', room: 'a\nb' }), /Fusion room/);
  assert.throws(() => dv.sanitize({ ...base, mode: 'M17', host: 'x;rm -rf', module: 'A' }), /M17 reflector/);
  assert.throws(() => dv.sanitize({ ...base, mode: 'P25', reflector: 10200, disconnect: '' }), /end time/);
  assert.throws(() => dv.sanitize({ ...base, mode: 'P25', reflector: 10200, disconnect: '19:00' }), /differ/);
});

test('tuneBody: runs to the end time plus a margin, also across midnight and from a manual start', () => {
  const d = { id: 'x', ...dv.sanitize({ ...base, mode: 'NXDN', reflector: 65000 }) };
  assert.deepStrictEqual(dv.tuneBody(d), { id: 'x', label: 'NXDN reflector 65000', mode: 'NXDN', minutes: 95, by: 'allstarVCR', reflector: 65000 });
  assert.strictEqual(dv.minutes({ connect: '23:30', disconnect: '00:15' }), 45);
  assert.strictEqual(dv.tuneBody(d, { from: 20 * 60 }).minutes, 35); // started by hand at 20:00
});

/** A stand-in for hamVCR's /api/tune (same answers as recorder/tune.mjs). */
async function fakeHamvcr({ failApply = false } = {}) {
  const calls = [];
  let tune = null;
  let applied = null;
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const send = (code, j) => res.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(j));
      if (req.headers.authorization !== 'Bearer ' + 'k'.repeat(64)) return send(401, { error: 'Not allowed: send the hamVCR API token.' });
      calls.push(`${req.method} ${req.url}`);
      if (req.method === 'POST') {
        const b = JSON.parse(body);
        tune = { ...b, at: Date.now() };
        setTimeout(() => (applied = { ok: !failApply, tune: b.id, message: failApply ? 'Could not tune: DMR ID' : `Tuned for ${b.label}`, at: Date.now() }), 30);
        return send(202, { ok: true, tune });
      }
      if (req.method === 'DELETE') {
        tune = null;
        return send(200, { ok: true, message: "Back to the owner's settings" });
      }
      send(200, { tune, applied });
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { calls, srv, port: srv.address().port };
}

test('HamvcrClient: tunes, waits for hamVCR to confirm, and releases', async () => {
  const h = await fakeHamvcr();
  const c = new HamvcrClient({ dataDir: '/nonexistent' }, { port: h.port, token: 'k'.repeat(64) });
  const r = await c.tune({ id: 's1', label: 'Tuesday net', mode: 'DMR', tg: 31665, minutes: 60 }, { pollMs: 20, waitMs: 2000 });
  assert.deepStrictEqual(r, { ok: true, message: 'Tuned for Tuesday net' });
  assert.deepStrictEqual(await c.release('s1'), { ok: true, message: "Back to the owner's settings" });
  assert.deepStrictEqual(h.calls.filter((x) => !x.startsWith('GET')), ['POST /api/tune', 'DELETE /api/tune?id=s1']);
  await assert.rejects(new HamvcrClient({}, { port: h.port, token: 'z'.repeat(64) }).status(), /token/);
  h.srv.close();
  await assert.rejects(new HamvcrClient({ dataDir: '/nonexistent' }, { port: h.port }).status(), /Add-ons/);
});

test('HamvcrClient: a tune hamVCR could not apply is reported as failed', async () => {
  const h = await fakeHamvcr({ failApply: true });
  const c = new HamvcrClient({}, { port: h.port, token: 'k'.repeat(64) });
  assert.deepStrictEqual(await c.tune({ id: 's1', label: 'x', mode: 'DMR', tg: 9, minutes: 5 }, { pollMs: 20, waitMs: 2000 }), { ok: false, message: 'Could not tune: DMR ID' });
  h.srv.close();
});

test('scheduler: fires digital voice schedules through hamVCR and logs them', async () => {
  const d = { id: 'd1', ...dv.sanitize({ ...base, mode: 'YSF', room: 'REDBUD-LINK', oneTime: true, date: '2099-12-15', days: undefined }) };
  const store = { data: { schedules: [], history: [], settings: {}, dvSchedules: [d] }, save() {} };
  const sc = new Scheduler({ store, control: { status: {} }, cfg: { timezone: 'America/Chicago' } });
  const sent = [];
  sc.hamvcr = {
    tune: async (b) => (sent.push(['tune', b.id, b.mode, b.room]), { ok: true, message: 'Tuned' }),
    release: async (id) => (sent.push(['release', id]), { ok: true, message: 'Back' }),
  };
  const armed = await sc.apply();
  assert.strictEqual(armed.armed, 2); // start + end
  assert.deepStrictEqual(await sc.fireDv('d1', 'connect', 'manual'), { ok: true, message: 'Tuned' });
  await sc.fireDv('d1', 'disconnect', 'cron');
  assert.deepStrictEqual(sent, [['tune', 'd1', 'YSF', 'REDBUD-LINK'], ['release', 'd1']]);
  assert.strictEqual(d.enabled, false); // one-time: done after its end
  assert.deepStrictEqual(store.data.history.map((h) => [h.kind, h.action, h.network, h.ok]), [
    ['dv', 'disconnect', 'Fusion room REDBUD-LINK', true],
    ['dv', 'connect', 'Fusion room REDBUD-LINK', true],
  ]);
  sc.hamvcr = null;
  assert.strictEqual((await sc.fireDv('d1', 'connect')).ok, false);
  sc._stopTasks();
  sc.maint?.stop();
});

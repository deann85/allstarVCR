'use strict';
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const { RadioSetup, parseSettings, parseStats, moduleRequest, PRESETS } = require('../src/radio');

test('reads the driver settings line and the receive statistics', () => {
  const s = parseSettings('500,450,0,0,0,0,1,0,4,0,2,3,620,999,999,999\n');
  assert.strictEqual(s.txmixaset, 500);
  assert.strictEqual(s.rxcdtype, 4);
  assert.strictEqual(s.rxondelay, 2);
  assert.strictEqual(s.rxmixerset, 620);
  assert.strictEqual(parseSettings('Invalid Command'), null);
  const st = parseStats('RxAudioStats: Pk -12.7  Avg Pwr -31  Min -45  Max -20  dBFS  ClipCnt 2\n');
  assert.deepStrictEqual(st, { peak: -12.7, avg: -31, min: -45, max: -20, clips: 2 });
});

/** A RadioSetup whose Asterisk is a script: records commands, answers like chan_simpleusb. */
function fakeRadio({ devices = '409181,409182' } = {}) {
  const r = new RadioSetup({ ami: { connected: true }, cfg: { localNode: '409181', dataDir: os.tmpdir(), asteriskBin: '/nonexistent' }, nodes: {} });
  r.sent = [];
  r._cli = async (cmd) => {
    r.sent.push(cmd);
    if (cmd.endsWith('menu-support 1')) return `${devices}\n`;
    if (cmd.endsWith('menu-support 0+4')) return '500,500,0,0,0,0,0,0,3,0,0,0,500,999,999,999\n';
    if (cmd.endsWith('menu-support j')) return 'Saved radio tuning settings to simpleusb.conf\n';
    if (cmd.endsWith('menu-support Y')) return 'RxAudioStats: Pk -14.0  Avg Pwr -30  Min -50  Max -22  dBFS  ClipCnt 0\n';
    return 'ok\n';
  };
  return r;
}

test('settings change through the driver commands, for the right device, then save', async () => {
  const r = fakeRadio();
  await r.apply('409181', { rxmixerset: 640, rxcdtype: 4, deemphasis: true, invertptt: 0, bogus: 1 }, { save: true });
  const sent = r.sent.filter((c) => !c.endsWith('menu-support 1') && !c.endsWith('0+4'));
  assert.deepStrictEqual(sent.slice(0, 6), [
    'susb active 409181',
    'susb tune menu-support c640',
    'susb tune menu-support r4',
    'susb tune menu-support o1',
    'susb tune menu-support q0',
    'susb tune menu-support j',
  ]);
});

test('out-of-range values and parallel-port choices are refused, nothing is sent', async () => {
  const r = fakeRadio();
  await assert.rejects(r.apply('409181', { rxmixerset: 1200 }), /0 to 999/);
  await assert.rejects(r.apply('409181', { rxcdtype: 5 }), /not a valid choice/);
  assert.ok(!r.sent.some((c) => /menu-support [cr]/.test(c)));
});

test('a node without a SimpleUSB device says so', async () => {
  const r = fakeRadio({ devices: '409182' });
  const i = await r.info('409181');
  assert.strictEqual(i.driver, null);
  await assert.rejects(r.apply('409181', { rxmixerset: 500 }), /no SimpleUSB radio interface/);
});

test('the test tone needs asterisk -rx and is rate limited', async () => {
  const r = fakeRadio();
  r._cli = async (cmd, o = {}) => {
    if (o.needRx) return 'Keying Transmitter and sending 1000 Hz tone for 5 seconds...\n';
    return cmd.endsWith('menu-support 1') ? '409181\n' : 'ok\n';
  };
  assert.deepStrictEqual(await r.testTone('409181', 520), { ok: true, seconds: 5 });
  await assert.rejects(r.testTone('409181', 520), /Wait a few seconds/);
  await assert.rejects(new RadioSetup({ ami: {}, cfg: { dataDir: os.tmpdir(), asteriskBin: '/x' }, nodes: {} }).testTone('1', 2000), /0 to 999/);
});

test('radio module requests: amateur frequencies, listed tones, a serial port', () => {
  const ok = moduleRequest({ port: '/dev/ttyUSB0', frequency: '443.4', bw: 1, squelch: 3, toneType: 'ctcss', tone: 100, tail: true });
  assert.deepStrictEqual(ok, { port: '/dev/ttyUSB0', frequency: '443.4000', bw: 1, squelch: 3, ctcss: '100.0', dcs: null, tail: true });
  assert.strictEqual(moduleRequest({ port: '/dev/ttyUSB0', frequency: 446.1, squelch: 1, toneType: 'dcs', tone: '023i' }).dcs, '023I');
  assert.throws(() => moduleRequest({ port: '/dev/ttyUSB0', frequency: 462.5625, squelch: 3 }), /144-148 or 420-450/);
  assert.throws(() => moduleRequest({ port: '/dev/sda', frequency: 443.4, squelch: 3 }), /serial port/);
  assert.throws(() => moduleRequest({ port: '/dev/ttyUSB0', frequency: 443.4, squelch: 3, toneType: 'ctcss', tone: 101 }), /CTCSS/);
  assert.throws(() => moduleRequest({ port: '/dev/ttyUSB0', frequency: 443.4, squelch: 9 }), /Squelch/);
});

test('the HotSpotRadio-USB preset leaves emphasis to the radio module', () => {
  const p = PRESETS.hotspotradio;
  assert.strictEqual(p.module, 'sa818');
  assert.strictEqual(p.settings.preemphasis, 0);
  assert.strictEqual(p.settings.deemphasis, 0);
  assert.strictEqual(p.settings.rxsdtype, 0);
});

test('every radio preset: ground-to-transmit PTT, active-low COS, no CTCSS line, PL filter on', () => {
  for (const [k, p] of Object.entries(PRESETS).filter(([, p]) => !p.radioless)) {
    assert.strictEqual(p.settings.invertptt, 0, `${k} invertptt`);
    assert.strictEqual(p.settings.rxcdtype, 4, `${k} carrierfrom usbinvert`);
    assert.strictEqual(p.settings.rxsdtype, 0, `${k} ctcssfrom no`);
    assert.strictEqual(p.settings.plfilter, 1, `${k} plfilter`);
    assert.strictEqual(p.settings.rxboost, 0, `${k} rxboost`);
  }
  assert.deepStrictEqual(PRESETS.hotspotradio.levels, { rxmixerset: 560, txmixaset: 920, txmixbset: 0 });
});

test('check radio: interface answers, settings compared with the preset, COS stuck on is flagged', async () => {
  const r = fakeRadio();
  r.statusOf = () => ({ rxKeyed: true });
  const c = await r.check('409181', 'hotspotradio');
  const by = Object.fromEntries(c.steps.map((s) => [s.id, s]));
  assert.strictEqual(by.usb.status, 'ok');
  assert.strictEqual(by['set:invertptt'].status, 'ok');
  assert.strictEqual(by['set:rxcdtype'].status, 'fail'); // the fake driver says carrierfrom usb
  assert.match(by['set:rxcdtype'].detail, /should be usbinvert/);
  assert.strictEqual(by['set:plfilter'].status, 'warn');
  assert.strictEqual(by.cos.status, 'warn');
  assert.strictEqual(by.ptt.status, 'info');
  assert.strictEqual(c.steps[1].id, 'set:invertptt'); // PTT first
  const none = await fakeRadio({ devices: '409182' }).check('409181', 'hotspotradio');
  assert.strictEqual(none.steps[0].status, 'fail');
  const noPreset = await fakeRadio().check('409181', '');
  assert.ok(noPreset.steps.some((s) => s.id === 'preset' && s.status === 'info'));
});

test('no-radio preset: carrier detect off; a node "receiving" without a radio fails the check', async () => {
  const p = PRESETS.none;
  assert.strictEqual(p.radioless, true);
  assert.deepStrictEqual(p.settings, { rxcdtype: 0, rxsdtype: 0, invertptt: 0, preemphasis: 0, deemphasis: 0, plfilter: 0, rxboost: 0 });
  const r = fakeRadio(); // the fake driver has carrierfrom usb
  r.statusOf = () => ({ rxKeyed: true });
  const c = await r.check('409181', 'none');
  const by = Object.fromEntries(c.steps.map((s) => [s.id, s]));
  assert.strictEqual(by['set:rxcdtype'].status, 'fail');
  assert.match(by['set:rxcdtype'].detail, /floats/);
  assert.strictEqual(by.cos.status, 'fail');
  assert.strictEqual(by.ptt.label, 'Transmitter');
  assert.ok(!c.moduleCheck);
});

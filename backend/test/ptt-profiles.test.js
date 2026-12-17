'use strict';
/**
 * Speakerphone profiles (frontend/src/lib/ptt-profiles.js, plain ESM): each speakerphone keeps its own
 * PTT button, talk mode, speaker, microphone and serial port, with a name the user can edit.
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { pathToFileURL } = require('url');

let m;
test.before(async () => {
  m = await import(pathToFileURL(path.join(__dirname, '../../frontend/src/lib/ptt-profiles.js')).href);
});
const mem = (init = {}) => {
  const d = { ...init };
  return { getItem: (k) => (k in d ? d[k] : null), setItem: (k, v) => (d[k] = String(v)), removeItem: (k) => delete d[k], d };
};
const SERIAL = { kind: 'serial', id: 'serial:+PTT=P', downMsg: '+PTT=P', upMsg: '+PTT=R', label: 'Bluetooth serial button', mode: 'hold' };
const HID = { kind: 'hid', id: 'hid:2972:13:1:0:1', vendorId: 2972, productId: 13, product: 'Anker PowerConf S3', label: 'Anker PowerConf S3: report 1, byte 0, bit 0', mode: 'hold' };

test('nothing saved: no profiles', () => {
  assert.deepStrictEqual(m.loadProfiles(mem()), { active: null, list: [], edited: {}, deleted: [] });
});

test('an older single paired button (1.1.21-1.1.23) becomes the first profile, with the chosen speaker and mic', () => {
  const s = mem({ pttButton: JSON.stringify(SERIAL), audioOutput: 'out-q2l', audioInput: 'in-q2l' });
  const st = m.loadProfiles(s);
  assert.strictEqual(st.list.length, 1);
  assert.strictEqual(st.active, st.list[0].id);
  assert.deepStrictEqual(st.list[0].button, SERIAL);
  assert.strictEqual(st.list[0].name, 'Bluetooth speaker mic');
  assert.deepStrictEqual(st.list[0].output, { id: 'out-q2l', label: '' });
  m.saveProfiles(s, st);
  assert.deepStrictEqual(m.loadProfiles(s), st, 'saved and read back the same');
  assert.deepStrictEqual(JSON.parse(s.d.pttButton), SERIAL, 'the older key still holds the active button');
});

test('pairing makes a new profile named after the speakerphone, and names never clash', () => {
  const st = { active: null, list: [] };
  const a = m.saveFromPairing(st, { button: SERIAL, output: { id: 'o1', label: 'Headset (TID-MIC-Q2L Hands-Free)' }, input: { id: 'i1', label: 'Headset (TID-MIC-Q2L Hands-Free)' }, port: { index: 1, info: {} }, browser: 'bPC1' });
  assert.strictEqual(a.name, 'TID-MIC-Q2L');
  assert.deepStrictEqual(m.portFor(a, 'bPC1'), { index: 1, info: {} }, 'the port is kept for this computer');
  assert.strictEqual(m.portFor(a, 'bLAPTOP'), null, 'another computer has its own');
  const b = m.saveFromPairing(st, { button: SERIAL, output: { id: 'o2', label: 'Headset (TID-MIC-Q2L Hands-Free)' } });
  assert.strictEqual(b.name, 'TID-MIC-Q2L 2');
  const c = m.saveFromPairing(st, { button: HID, output: { id: 'o3', label: 'Speaker 1' } });
  assert.strictEqual(c.name, 'Anker PowerConf S3', 'numbered names (no microphone permission yet) are not used');
  assert.strictEqual(st.active, c.id);
  assert.deepStrictEqual(c.ports, {}, 'only a serial button has a port');
});

test('re-pairing a profile changes its button and keeps its name', () => {
  const st = { active: null, list: [] };
  const a = m.saveFromPairing(st, { button: HID, output: { id: 'o', label: 'Anker PowerConf S3' } });
  m.renameProfile(st, a.id, '  Shack   desk  ');
  const again = m.saveFromPairing(st, { target: a.id, button: { ...HID, id: 'hid:2972:13:1:0:2', mode: 'toggle' } });
  assert.strictEqual(again, a);
  assert.strictEqual(st.list.length, 1);
  assert.strictEqual(a.name, 'Shack desk');
  assert.strictEqual(a.button.mode, 'toggle');
});

test('renaming: trimmed, at most 40 characters, an empty name keeps the old one', () => {
  const st = { active: null, list: [] };
  const a = m.saveFromPairing(st, { button: HID });
  assert.strictEqual(m.renameProfile(st, a.id, ''), 'Anker PowerConf S3');
  assert.strictEqual(m.renameProfile(st, a.id, 'x'.repeat(60)).length, 40);
});

test('switching, updating the active one, deleting', () => {
  const st = { active: null, list: [] };
  const a = m.saveFromPairing(st, { button: SERIAL });
  const b = m.saveFromPairing(st, { button: HID });
  assert.strictEqual(m.activateProfile(st, a.id), a);
  assert.strictEqual(m.updateActive(st, { mode: 'toggle', output: { id: 'o9', label: 'X' } }), true);
  assert.strictEqual(a.button.mode, 'toggle');
  assert.strictEqual(b.button.mode, 'hold', 'the other profile is untouched');
  assert.strictEqual(m.updateActive(st, { mode: 'toggle', output: { id: 'o9', label: 'X' } }), false, 'no change: nothing to save');
  assert.strictEqual(m.activateProfile(st, 'nope'), a, 'an unknown id changes nothing');
  m.removeProfile(st, a.id);
  assert.strictEqual(st.active, null);
  assert.deepStrictEqual(st.list.map((p) => p.id), [b.id]);
});

test('devices: same id, else the same name (ids change when browser data is cleared), else keep the id', () => {
  const list = [{ id: 'new-id', label: 'Headset (TID-MIC-Q2L Hands-Free)' }, { id: 'x', label: 'Speakers (Realtek(R) Audio)' }];
  assert.strictEqual(m.pickDevice({ id: 'x', label: 'Speakers (Realtek(R) Audio)' }, list), 'x');
  assert.strictEqual(m.pickDevice({ id: 'old-id', label: 'Headset (TID-MIC-Q2L Hands-Free)' }, list), 'new-id');
  assert.strictEqual(m.pickDevice({ id: 'gone', label: 'Unplugged thing' }, list), 'gone');
  assert.strictEqual(m.pickDevice({ id: '', label: '' }, list), '');
});

test("ports: the profile's own port first, then the mic's other port, then the rest", () => {
  const bt = { bluetoothServiceClassId: '00001101-0000-1000-8000-00805f9b34fb' };
  const usb = { usbVendorId: 0x1a86, usbProductId: 0x7523 };
  assert.deepStrictEqual(m.portOrder([bt, bt], { index: 1, info: bt }), [1, 0], 'COM10/COM11: the one that carried the button first');
  assert.deepStrictEqual(m.portOrder([usb, bt, bt], { index: 2, info: bt }), [2, 1, 0]);
  assert.deepStrictEqual(m.portOrder([bt, bt], null), [0, 1], 'no port remembered: as before');
  assert.deepStrictEqual(m.portOrder([bt], { index: 3, info: bt }), [0], 'a port that is no longer allowed: the look-alike is tried');
  assert.deepStrictEqual(m.portOrder([usb, bt], { index: 0, info: bt }), [1, 0], 'the list changed under it: same-looking port first');
});

test('a damaged saved value does not break the page', () => {
  assert.deepStrictEqual(m.loadProfiles(mem({ pttProfiles: '{oops' })), { active: null, list: [], edited: {}, deleted: [] });
  const st = m.loadProfiles(mem({ pttProfiles: JSON.stringify({ active: 'gone', list: [{ id: 'a', name: '', button: SERIAL }, { id: 'b' }] }) }));
  assert.strictEqual(st.list.length, 1);
  assert.strictEqual(st.active, null);
  assert.strictEqual(st.list[0].name, 'Bluetooth serial button');
});

test('no changes waiting here: the node\'s list is used, and one deleted elsewhere is gone here too', () => {
  const st = { active: 'a', list: [{ id: 'a', name: 'Old', button: SERIAL, output: {}, input: {}, ports: {} }], edited: {}, deleted: [] };
  assert.strictEqual(m.fromNodeList(st, [{ id: 'a', name: 'Shack mic', button: SERIAL }, { id: 'z', name: 'Anker', button: HID }], 'b1'), 'same');
  assert.deepStrictEqual(st.list.map((p) => p.name), ['Shack mic', 'Anker']);
  assert.strictEqual(st.active, 'a');
  assert.strictEqual(m.fromNodeList(st, [{ id: 'z', name: 'Anker', button: HID }], 'b1'), 'same');
  assert.strictEqual(st.active, null, 'deleted on another computer: none in use here');
  m.fromNodeList(st, [], 'b1');
  assert.deepStrictEqual(st.list, [], 'all deleted elsewhere: not brought back');
  assert.strictEqual(m.fromNodeList(st, 'garbage', 'b1'), 'keep');
});

test('changes waiting here are merged into the node\'s list, never sent over it', () => {
  // this computer: a 1.1.23 paired button (new), a rename of "a", "d" deleted; meanwhile the laptop added "q" and set its port on "a"
  const st = { active: 'a', edited: {}, deleted: [], list: [
    { id: 'a', name: 'A', button: SERIAL, output: {}, input: {}, ports: { b1: { index: 1, info: {} } } },
    { id: 'd', name: 'D', button: HID, output: {}, input: {}, ports: {} },
    { id: 'n', name: 'F8 key', button: { kind: 'key', id: 'key:F8', label: 'F8 key', mode: 'hold' }, output: {}, input: {}, ports: {}, local: true },
  ] };
  assert.strictEqual(m.hasChanges(st), true, 'a new one is a change');
  m.renameProfile(st, 'a', 'Shack mic');
  m.removeProfile(st, 'd');
  assert.strictEqual(m.fromNodeList(st, [], 'b1'), 'changes', 'nothing replaced while changes wait');
  const snap = m.changesNow(st);
  const node = [
    { id: 'a', name: 'A', button: SERIAL, ports: { bLaptop: { index: 0, info: {} } } },
    { id: 'd', name: 'D', button: HID },
    { id: 'q', name: 'Added on the laptop', button: HID },
  ];
  const out = m.mergeChanges(st, node, 'b1');
  assert.deepStrictEqual(out.map((p) => p.name), ['Shack mic', 'Added on the laptop', 'F8 key']);
  assert.deepStrictEqual(out[0].ports, { bLaptop: { index: 0, info: {} }, b1: { index: 1, info: {} } }, 'both computers\' ports kept');
  m.renameProfile(st, 'a', 'Renamed again meanwhile');
  m.changesSent(st, snap, out.map((p) => p.id));
  assert.deepStrictEqual(Object.keys(st.edited), ['a'], 'a change made while sending stays waiting');
  assert.strictEqual(st.list.find((p) => p.id === 'n').local, undefined, 'the new one is on the node now');
  m.changesSent(st, m.changesNow(st), []);
  assert.strictEqual(m.hasChanges(st), false, 'nothing left: no endless re-sending');
  assert.deepStrictEqual(st.deleted, []);
});

test('deleting one that never reached the node needs no word to the node', () => {
  const st = { active: null, list: [], edited: {}, deleted: [] };
  const p = m.saveFromPairing(st, { button: HID });
  m.removeProfile(st, p.id);
  assert.deepStrictEqual(st.deleted, []);
  assert.strictEqual(m.hasChanges(st), false);
});

test('an older local copy with one "port" keeps it as this browser\'s port', () => {
  const s = mem({ pttProfiles: JSON.stringify({ active: 'a', list: [{ id: 'a', name: 'Q2L', button: SERIAL, port: { index: 1, info: {} } }] }), pttBrowser: 'bThisPC1' });
  const st = m.loadProfiles(s);
  assert.deepStrictEqual(st.list[0].ports, { bThisPC1: { index: 1, info: {} } });
  assert.strictEqual('port' in st.list[0], false);
});

test('node side: what a browser sends is cleaned and kept small', () => {
  const clean = require('../src/ptt-profiles').clean;
  const out = clean([
    { id: 'a', name: '  Shack\u0007   mic ', button: { ...SERIAL, evil: '<script>' }, output: { id: 'o', label: 'X' }, ports: { b1: { index: 1, info: { bluetoothServiceClassId: 'x', junk: 1 } }, 'bad key!': { index: 0 } }, extra: 'dropped' },
    { id: 'a', name: 'duplicate id', button: SERIAL },
    { id: 'b', name: 'no button' },
    { id: '../x', name: 'bad id', button: SERIAL },
    { id: 'c', name: '', button: { kind: 'laser', id: 'x' } },
  ]);
  assert.strictEqual(out.length, 1);
  assert.strictEqual(out[0].name, 'Shack mic');
  assert.strictEqual(out[0].button.evil, undefined);
  assert.strictEqual(out[0].extra, undefined);
  assert.deepStrictEqual(out[0].ports, { b1: { index: 1, info: { bluetoothServiceClassId: 'x' } } });
  assert.strictEqual(clean(Array.from({ length: 50 }, (_, i) => ({ id: `p${i}`, button: HID }))).length, 30, 'at most 30');
  assert.throws(() => clean('nope'), /list/);
});

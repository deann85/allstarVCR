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
  assert.deepStrictEqual(m.loadProfiles(mem()), { active: null, list: [] });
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
  const a = m.saveFromPairing(st, { button: SERIAL, output: { id: 'o1', label: 'Headset (TID-MIC-Q2L Hands-Free)' }, input: { id: 'i1', label: 'Headset (TID-MIC-Q2L Hands-Free)' }, port: { index: 1, info: {} } });
  assert.strictEqual(a.name, 'TID-MIC-Q2L');
  assert.deepStrictEqual(a.port, { index: 1, info: {} });
  const b = m.saveFromPairing(st, { button: SERIAL, output: { id: 'o2', label: 'Headset (TID-MIC-Q2L Hands-Free)' } });
  assert.strictEqual(b.name, 'TID-MIC-Q2L 2');
  const c = m.saveFromPairing(st, { button: HID, output: { id: 'o3', label: 'Speaker 1' } });
  assert.strictEqual(c.name, 'Anker PowerConf S3', 'numbered names (no microphone permission yet) are not used');
  assert.strictEqual(st.active, c.id);
  assert.strictEqual(c.port, null, 'only a serial button has a port');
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
  assert.deepStrictEqual(m.loadProfiles(mem({ pttProfiles: '{oops' })), { active: null, list: [] });
  const st = m.loadProfiles(mem({ pttProfiles: JSON.stringify({ active: 'gone', list: [{ id: 'a', name: '', button: SERIAL }, { id: 'b' }] }) }));
  assert.strictEqual(st.list.length, 1);
  assert.strictEqual(st.active, null);
  assert.strictEqual(st.list[0].name, 'Bluetooth serial button');
});

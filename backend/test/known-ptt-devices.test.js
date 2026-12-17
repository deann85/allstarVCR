'use strict';
/**
 * Known ham-radio PTT mic recognition (frontend/src/lib/known-ptt-devices.js, plain ESM): matchDevice
 * spots a popular speaker mic from the names the browser can see (a WebHID productName, audio labels).
 * Names are the ones the devices advertise ("B02PTT-1234", "BS-50", "TID-MIC-Q2L").
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { pathToFileURL } = require('url');

let m;
test.before(async () => {
  m = await import(pathToFileURL(path.join(__dirname, '../../frontend/src/lib/known-ptt-devices.js')).href);
});

test('INRICO B01/B02 from its advertised Bluetooth-LE button name', () => {
  assert.equal(m.matchDevice(['B02PTT-1234']).id, 'inrico-b0x');
  assert.equal(m.matchDevice(['b02ptt-5']).id, 'inrico-b0x'); // case-insensitive
  assert.equal(m.matchDevice(['Headset (INRICO B01)']).id, 'inrico-b0x');
  assert.equal(m.matchDevice(['INRICO B02']).id, 'inrico-b0x');
  assert.equal(m.matchDevice(['B02PTT-9']).channel, 'ble-hid');
  assert.equal(m.matchDevice(['B02PTT-9']).mode, 'hold');
});

test('BTECH BS-50 by name', () => {
  assert.equal(m.matchDevice(['BS-50']).id, 'btech-bs50');
  assert.equal(m.matchDevice(['BS50']).id, 'btech-bs50');
  assert.equal(m.matchDevice(['Speakers (BTECH BS-50)']).id, 'btech-bs50');
});

test('TIDRADIO TID-MIC by name (serial mic)', () => {
  assert.equal(m.matchDevice(['TID-MIC-Q2L']).id, 'tidradio-tid-mic');
  assert.equal(m.matchDevice(['Headset (TID-MIC-Q2L Hands-Free)']).id, 'tidradio-tid-mic');
  assert.equal(m.matchDevice(['TIDMIC-ab']).id, 'tidradio-tid-mic');
  assert.equal(m.matchDevice(['TID-MIC-Q2L']).channel, 'serial');
});

test('AirPods -> media key, toggle', () => {
  const d = m.matchDevice(['AirPods Pro']);
  assert.equal(d.id, 'airpods');
  assert.equal(d.channel, 'media');
  assert.equal(d.mode, 'toggle');
});

test('phone-call (HFP) buttons are marked as unreadable', () => {
  assert.equal(m.matchDevice(['Pryme BTH-600']).works, false);
  assert.equal(m.matchDevice(['BT-PTT-Z']).works, false);
  assert.equal(m.matchDevice(['BlueParrot B450-XT']).works, false);
  assert.equal(m.matchDevice(['Headset (Pryme)']).channel, 'hfp');
});

test('unknown devices and the computer\'s own sound match nothing', () => {
  assert.equal(m.matchDevice(['Speakers (Realtek(R) Audio)']), null);
  assert.equal(m.matchDevice(['Jabra SPEAK 510 USB']), null);
  assert.equal(m.matchDevice(['Microphone 1']), null);
  assert.equal(m.matchDevice([]), null);
  assert.equal(m.matchDevice([undefined, '', '   ']), null);
  assert.equal(m.matchDevice(undefined), null);
});

test('accepts {label} objects as well as strings, any order', () => {
  assert.equal(m.matchDevice([{ label: 'Speakers (Realtek)' }, { label: 'B02PTT-7' }]).id, 'inrico-b0x');
  assert.equal(m.matchDevice(['nothing here', 'BS-50']).id, 'btech-bs50');
});

test('the on-page reference lists the recognised mics plus the generic categories', () => {
  const ids = m.PTT_REFERENCE.map((d) => d.id);
  for (const id of ['inrico-b0x', 'btech-bs50', 'tidradio-tid-mic', 'airpods', 'pryme', 'blueparrot']) assert.ok(ids.includes(id), `reference missing ${id}`);
  assert.ok(ids.includes('wireless-zello'), 'reference missing the generic Zello-mic entry');
  // every entry a person reads has the fields the page shows
  for (const d of m.PTT_REFERENCE) {
    assert.ok(d.name && d.channel && d.blurb && d.tip, `entry ${d.id} is missing a field`);
    assert.ok(['hold', 'toggle'].includes(d.mode), `entry ${d.id} has an odd mode`);
  }
});

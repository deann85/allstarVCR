'use strict';
/**
 * Speakerphone auto-match (frontend/src/lib/speakerphone-match.js, plain ESM): picking a speakerphone's
 * speaker also picks its microphone and the other way round; the computer's own sound is never paired.
 * Device names are the ones Chrome shows on Windows, macOS and Linux.
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { pathToFileURL } = require('url');

let m;
test.before(async () => {
  m = await import(pathToFileURL(path.join(__dirname, '../../frontend/src/lib/speakerphone-match.js')).href);
});

// Windows 11, Chrome: laptop sound, a USB speakerphone and a Bluetooth speakerphone (music + call halves)
const WIN_OUT = [
  { id: 'default', label: 'Default - Speakers (Realtek(R) Audio)', group: 'g-rt' },
  { id: 'communications', label: 'Communications - Headset (Anker PowerConf S3)', group: 'g-bt' },
  { id: 'o-rt', label: 'Speakers (Realtek(R) Audio)', group: 'g-rt' },
  { id: 'o-hdmi', label: 'LG ULTRAGEAR (NVIDIA High Definition Audio)', group: 'g-nv' },
  { id: 'o-jabra', label: 'Speakers (Jabra SPEAK 510 USB)', group: 'g-jabra' },
  { id: 'o-bt-call', label: 'Headset (Anker PowerConf S3)', group: 'g-bt' },
  { id: 'o-bt-music', label: 'Headphones (Anker PowerConf S3 Stereo)', group: 'g-bt2' },
];
const WIN_IN = [
  { id: 'default', label: 'Default - Microphone Array (Realtek(R) Audio)', group: 'g-rt' },
  { id: 'i-rt', label: 'Microphone Array (Realtek(R) Audio)', group: 'g-rt' },
  { id: 'i-jabra', label: 'Microphone (Jabra SPEAK 510 USB)', group: 'g-jabra' },
  { id: 'i-bt', label: 'Headset (Anker PowerConf S3)', group: 'g-bt' },
];

test('USB speakerphone: its speaker picks its microphone and the other way round', () => {
  assert.strictEqual(m.partnerOf('o-jabra', WIN_OUT, WIN_IN).id, 'i-jabra');
  assert.strictEqual(m.partnerOf('i-jabra', WIN_IN, WIN_OUT).id, 'o-jabra');
});

test('Bluetooth speakerphone: the microphone picks the call (hands-free) speaker, not the music one', () => {
  assert.strictEqual(m.partnerOf('i-bt', WIN_IN, WIN_OUT).id, 'o-bt-call');
  assert.strictEqual(m.partnerOf('o-bt-call', WIN_OUT, WIN_IN).id, 'i-bt');
});

test('Bluetooth music speaker (A2DP, no microphone in its group) still finds the gadget microphone by name', () => {
  assert.strictEqual(m.partnerOf('o-bt-music', WIN_OUT, WIN_IN).id, 'i-bt');
});

test("the computer's own sound and the browser's default entries are never paired", () => {
  assert.strictEqual(m.partnerOf('o-rt', WIN_OUT, WIN_IN), null);
  assert.strictEqual(m.partnerOf('i-rt', WIN_IN, WIN_OUT), null);
  assert.strictEqual(m.partnerOf('o-hdmi', WIN_OUT, WIN_IN), null);
  assert.strictEqual(m.partnerOf('default', WIN_OUT, WIN_IN), null);
  assert.strictEqual(m.partnerOf('communications', WIN_OUT, WIN_IN), null);
  assert.strictEqual(m.partnerOf('', WIN_OUT, WIN_IN), null);
  assert.strictEqual(m.partnerOf('gone', WIN_OUT, WIN_IN), null);
});

test('macOS: the same name on both halves', () => {
  const out = [{ id: 'o-mb', label: 'MacBook Pro Speakers', group: 'a' }, { id: 'o-j', label: 'Jabra SPEAK 410 USB', group: 'b' }];
  const inp = [{ id: 'i-mb', label: 'MacBook Pro Microphone', group: 'a' }, { id: 'i-j', label: 'Jabra SPEAK 410 USB', group: 'b' }];
  assert.strictEqual(m.partnerOf('o-j', out, inp).id, 'i-j');
  assert.strictEqual(m.partnerOf('i-mb', inp, out), null);
});

test('Linux (PulseAudio/PipeWire names): same group only, different wording', () => {
  const out = [{ id: 'o1', label: 'Poly Sync 20 Analog Stereo', group: 'p' }, { id: 'o2', label: 'Built-in Audio Analog Stereo', group: 'b' }];
  const inp = [{ id: 'i1', label: 'Poly Sync 20 Mono', group: 'p' }, { id: 'i2', label: 'Built-in Audio Analog Stereo', group: 'b' }];
  assert.strictEqual(m.partnerOf('o1', out, inp).id, 'i1');
  assert.strictEqual(m.partnerOf('o2', out, inp), null);
});

test('no partner when nothing matches (a plain USB speaker with no microphone)', () => {
  const out = [{ id: 'o', label: 'Speakers (Logitech USB Speaker)', group: 'x' }];
  const inp = [{ id: 'i', label: 'Microphone (Blue Yeti)', group: 'y' }];
  assert.strictEqual(m.partnerOf('o', out, inp), null);
  assert.strictEqual(m.partnerOf('i', inp, out), null);
});

test('after pairing a button: a USB report names the speakerphone, so both halves are picked', () => {
  const c = m.choiceAfterPairing({ kind: 'hid', product: 'Jabra SPEAK 510 USB' }, { output: '', input: '', outputs: WIN_OUT, inputs: WIN_IN });
  assert.deepStrictEqual(c, { output: 'o-jabra', input: 'i-jabra' });
});

test('after pairing a media button (no name): the half already picked brings the other one', () => {
  const both = (output, input) => m.choiceAfterPairing({ kind: 'media', id: 'media:play' }, { output, input, outputs: WIN_OUT, inputs: WIN_IN });
  assert.deepStrictEqual(both('o-bt-call', ''), { output: 'o-bt-call', input: 'i-bt' });
  assert.deepStrictEqual(both('', 'i-jabra'), { output: 'o-jabra', input: 'i-jabra' });
  assert.deepStrictEqual(both('o-rt', 'i-rt'), { output: '', input: '' }); // laptop sound: left as it is
  assert.deepStrictEqual(both('', ''), { output: '', input: '' });
});

test('stripRole keeps the gadget name only', () => {
  assert.strictEqual(m.stripRole('Microphone (Jabra SPEAK 510 USB)'), 'jabra speak 510 usb');
  assert.strictEqual(m.stripRole('Headset Earphone (Poly Voyager)'), 'poly voyager');
});

/**
 * Known ham-radio speaker mics and PTT buttons.
 *
 * allstarVCR's pairing (lib/ptt-button.js) already LEARNS whatever a button sends — a key, a media
 * button (AVRCP), a raw HID report, or a Bluetooth serial message — so a mic doesn't need to be in this
 * list to work. The list is here so the dashboard can RECOGNISE a popular mic by the name the computer
 * sees for it and give the right advice: how it reaches the browser, whether hold-to-talk works, what to
 * watch out for, and a ready-made profile name. It also powers the "Known mics" reference on the page.
 *
 * Recognition is by name only (the strings the browser can see without the user telling us anything):
 *   - a WebHID device's productName (Chrome/Edge on a computer): a Bluetooth-LE PTT button usually shows
 *     up here under the name it advertises, e.g. "B02PTT-1234", "BS-50", "TID-MIC-Q2L";
 *   - the speaker/microphone labels from enumerateDevices ("Headset (INRICO B01)"...);
 *   - the label a learned button already carries.
 * Bluetooth serial ports carry no usable name in the browser, so a serial-only mic is recognised from its
 * audio label when it has one, and otherwise just works through the generic serial flow.
 *
 * Plain ESM, no Vue, so backend/test/known-ptt-devices.test.js can run it under node.
 *
 * channel: how the button reaches a computer browser —
 *   'ble-hid'  a Bluetooth-LE button; on a computer, picked once through WebHID (Chrome/Edge)
 *   'serial'   a Bluetooth serial (SPP) link; pick its COM port once (Chrome/Edge)
 *   'media'    a media key (play/pause) over AVRCP; reaches the page only while it is playing sound
 *   'hfp'      the button rides the phone-call (hands-free) channel and never reaches a program — audio
 *              only, no usable PTT
 * mode: the talk mode that suits it ('hold' or 'toggle'); works: false marks one whose button can't be read.
 */

export const KNOWN_PTT = [
  {
    id: 'inrico-b0x',
    name: 'INRICO B01 / B02',
    match: /\bB02PTT\b|\binrico\b/i,
    channel: 'ble-hid',
    mode: 'hold',
    works: true,
    blurb: 'Bluetooth-LE push-to-talk button (the B01 is a speaker mic, the B02 is the button on its own). Both advertise as “B02PTT-…”.',
    tip: 'Pair it in the computer’s own Bluetooth settings first, then, on Chrome or Edge, pick it below so the browser can read its button. Hold to talk. It talks to one app at a time — if nothing is heard, close any other PTT app (e.g. Zello) that may have grabbed it.',
  },
  {
    id: 'btech-bs50',
    name: 'BTECH BS-50',
    match: /\bBS-?50\b/i,
    channel: 'ble-hid',
    mode: 'hold',
    works: true,
    blurb: 'Bluetooth-LE speaker mic. Shows up as “BS-50”.',
    tip: 'Pair it in Bluetooth settings, then pick it below on Chrome or Edge. Hold to talk. Heads-up: on some units the “let go” can be missed when the button is held for more than a second, which can leave it keyed — the node’s own time-out stops it, and press-on/press-off (toggle) mode avoids relying on the release.',
  },
  {
    id: 'tidradio-tid-mic',
    name: 'TIDRADIO TID-MIC',
    match: /\bTID-?MIC\b/i,
    channel: 'serial',
    mode: 'hold',
    works: true,
    blurb: 'Bluetooth speaker mic made for push-to-talk phone apps. Shows up as “TID-MIC-…”.',
    tip: 'Pair it in Bluetooth settings, then pick its Bluetooth serial port below (Chrome or Edge) and press the button. Hold to talk. Windows lists two ports for it — only one carries the button, so if nothing shows up, pick the other one.',
  },
  {
    id: 'airpods',
    name: 'AirPods / earbuds with a centre button',
    match: /\bairpods\b/i,
    channel: 'media',
    mode: 'toggle',
    works: true,
    blurb: 'A stem press or the earbud’s centre button sends play/pause.',
    tip: 'This arrives as a media (play/pause) button, which reaches the page only while it is playing sound — turn Talk on (it turns Listen on too), then it works. It only sends a tap, so it’s press-on / press-off (toggle).',
  },
  {
    id: 'pryme',
    name: 'Pryme BTH-600 / BT-PTT-Z',
    match: /\bpryme\b|\bBTH-?600\b|\bBT-?PTT-?Z\b/i,
    channel: 'hfp',
    mode: 'toggle',
    works: false,
    blurb: 'Bluetooth PTT headset/button that sends its button over the phone-call (hands-free) channel.',
    tip: 'Its audio works, but the button rides the phone-call Bluetooth channel and never reaches a program, so it can’t key the transmitter here. Use the space bar, the on-screen TX button, or a button that shows up as a media key, a USB/HID device, or a serial mic instead.',
  },
  {
    id: 'blueparrot',
    name: 'BlueParrot headset',
    match: /\bblue\s?parrot\b/i,
    channel: 'hfp',
    mode: 'toggle',
    works: false,
    blurb: 'Bluetooth headset whose button uses the phone-call (hands-free) channel.',
    tip: 'Its audio works, but its button rides the phone-call Bluetooth channel and isn’t passed to a program, so it can’t key the transmitter here. Use the space bar, the on-screen TX button, or a media-key / USB / serial PTT instead.',
  },
];

/** Devices that don't advertise a recognisable name but are worth listing in the reference (no auto-match). */
export const GENERIC_PTT = [
  {
    id: 'wireless-zello',
    name: 'Generic “Zello” wireless PTT mics (Retevis and others)',
    channel: 'serial',
    mode: 'hold',
    works: true,
    blurb: 'Bluetooth speaker mics sold for push-to-talk phone apps.',
    tip: 'Most send their button over a Bluetooth serial link — pick the mic’s port below on Chrome or Edge and press the button to learn it. A few send a media key instead; if the serial port shows nothing, just press the button with this page in front.',
  },
  {
    id: 'bt-keyboard-pedal',
    name: 'Bluetooth keyboard key, clicker, or foot pedal',
    channel: 'key',
    mode: 'hold',
    works: true,
    blurb: 'A presentation clicker, a Bluetooth keyboard key, or a USB/Bluetooth foot switch.',
    tip: 'These send a plain key, so just press it with this page in front and allstarVCR learns it. A foot switch that reports when you let go can hold to talk; a clicker that only taps is press-on / press-off.',
  },
];

const clean = (s) => String(s || '').trim();

/**
 * The known mic that matches any of the given names, or null.
 * @param {(string|{label?:string}|undefined)[]} names  strings and/or {label} objects to test (HID
 *   productName, audio device labels, a learned button's product/label). Order doesn't matter.
 */
export function matchDevice(names) {
  const strs = (Array.isArray(names) ? names : [names]).map((n) => (n && typeof n === 'object' ? clean(n.label) : clean(n))).filter(Boolean);
  if (!strs.length) return null;
  for (const d of KNOWN_PTT) if (strs.some((s) => d.match.test(s))) return d;
  return null;
}

/** Everything to list in the on-page reference, recognised mics first. */
export const PTT_REFERENCE = [...KNOWN_PTT, ...GENERIC_PTT];

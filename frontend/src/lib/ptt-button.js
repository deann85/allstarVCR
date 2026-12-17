/**
 * A speakerphone's (or any gadget's) PTT button for Talk. Remembered in this browser only.
 *
 * Buttons on Bluetooth and USB speakerphones reach a web page in one of three ways, and which one
 * depends on the gadget, the computer and the browser, so the button is paired by pressing it (the
 * PTT page, views/PttButton.vue) instead of being guessed:
 *   key    a keyboard event: media keys (Play/Pause, Next...), F13-F24, or a plain key
 *   media  a Media Session action: play/pause, stop, next/previous, hang up, mute microphone
 *          (a Bluetooth speaker mic's button usually arrives as one of these: AVRCP. A computer's
 *          browser only passes them to a page that is playing sound, see keyAnchor below)
 *   hid    a raw HID input report over WebHID (Chrome and Edge on computers, after the user picks the
 *          device once): the byte and bit that change when it is pressed
 *   serial a short message over the gadget's Bluetooth serial link (Web Serial: Chrome and Edge on
 *          computers, after the user picks its COM port once). Speaker mics made for push-to-talk
 *          phone apps work this way: one message when pressed, usually another when let go
 *
 * In use, the button keys Talk exactly like the space bar or the on-screen TX button (talk.js
 * setPressing), with the same rules: only while Talk is on and this page is showing.
 * Hold mode: transmit while held (needs a button that reports its release).
 * Toggle mode: press to start, press again to stop (for buttons that only send a tap). The node's own
 * time-out still ends a transmission that is never stopped.
 */
import { reactive, watch } from 'vue';
import { talk, setPressing, holdKey } from './talk';
import { setMediaHook } from './media-keys';
import { useSpeakerphoneOf, devices, setOutput, setInput } from './audio-devices';
import { loadProfiles, saveProfiles, activeProfile, saveFromPairing, renameProfile as renameP, removeProfile, activateProfile, updateActive, pickDevice, portOrder, browserId, portFor, fromNodeList, hasChanges, mergeChanges, changesNow, changesSent } from './ptt-profiles';
import { api } from './api';
import { live } from './live';
import { matchDevice } from './known-ptt-devices';

const PAIR_SECONDS = 30;
const TAP_MS = 150; // a press shorter than this is a tap: the button doesn't report a real release

// Speakerphone profiles (lib/ptt-profiles.js): one per speakerphone / speaker mic, each with its own
// button, talk mode, speaker, microphone and serial port, saved automatically on the node (this browser
// keeps a copy to start with, and which one is in use on this computer).
const BID = browserId(localStorage);
const firstProfiles = loadProfiles(localStorage);

export const ptt = reactive({
  prof: firstProfiles, // { active, list }
  map: activeProfile(firstProfiles)?.button || null, // the active profile's button: { kind, id, label, mode: 'hold'|'toggle', ...details } or null
  pairTarget: null, // pairing for this profile's id (re-pair), or null (a new profile)
  onNode: 'checking', // 'saved' (the node has them) | 'saving' | 'offline' (not saved on the node yet: tried again) | 'checking'
  pairing: false,
  pairLeft: 0, // seconds left to press it
  candidate: null, // what pairing heard: { kind, id, label, presses, released, tap, ...details }
  down: false, // the paired button is pressed now (the test light)
  heard: '', // the last thing heard while pairing, for the page
  hid: {
    supported: typeof navigator !== 'undefined' && Boolean(navigator.hid) && typeof window !== 'undefined' && window.isSecureContext,
    device: null, // { name, vendorId, productId }
    error: '',
    reports: 0,
  },
  serial: {
    supported: typeof navigator !== 'undefined' && Boolean(navigator.serial) && typeof window !== 'undefined' && window.isSecureContext,
    open: false,
    error: '',
    messages: 0,
    index: -1, // which allowed port is open (its place in navigator.serial.getPorts())
    count: 0, // how many ports this browser is allowed to open
  },
  mediaSupported: typeof navigator !== 'undefined' && Boolean(navigator.mediaSession),
  recognized: null, // a known ham-radio speaker mic matched by name (lib/known-ptt-devices.js), or null
  raw: [], // while pairing: everything the browser received, newest last (shown on the page, sent to the node's log)
});

// ------------------------------------------------------------ what the browser really received
// A speakerphone whose button isn't heard is impossible to help with blind, so pairing keeps a plain
// list of every key, media button and HID report that arrived, shows it, and sends it to the node's
// log when pairing ends (POST /api/ptt-diag).
let rawStart = 0;
function raw(what, detail = '') {
  if (!ptt.pairing) return;
  if (ptt.raw.length >= 60) ptt.raw.shift();
  ptt.raw.push({ t: Math.round(performance.now() - rawStart), what, detail: String(detail).slice(0, 120) });
}
function sendRaw(result) {
  const nav = typeof navigator !== 'undefined' ? navigator : {};
  api
    .post('/ptt-diag', {
      result,
      events: ptt.raw.map((r) => `${r.t} ${r.what} ${r.detail}`.trim()),
      secure: typeof window !== 'undefined' && window.isSecureContext,
      focus: typeof document !== 'undefined' && document.hasFocus(),
      hid: ptt.hid.supported ? (ptt.hid.device ? `${ptt.hid.device.name} (${ptt.hid.reports} reports)` : 'no device picked') : 'not available',
      serial: ptt.serial.supported ? (ptt.serial.open ? `open (${ptt.serial.messages} messages)` : ptt.serial.error || 'no port open') : 'not available',
      media: ptt.mediaSupported,
      anchor: anchor ? (anchor.paused ? 'paused' : 'playing') : 'none',
      ua: nav.userAgent || '',
    })
    .catch(() => {});
}

// ------------------------------------------------------------ profiles on the node
let pushTimer = null;
let pushing = false;
let pushAgain = false;
/** Sends the list to the node (shortly after the last change, so typing a name isn't many saves). */
function pushSoon(ms = 400) {
  ptt.onNode = 'saving';
  saveProfiles(localStorage, ptt.prof); // the changes are kept here until the node has them (sent on the next load if the page closes now)
  clearTimeout(pushTimer);
  pushTimer = setTimeout(push, ms);
}
async function push() {
  pushTimer = null;
  if (pushing) return void (pushAgain = true);
  pushing = true;
  try {
    // the node's list as it is now (another computer may have changed it), with this browser's changes made to it
    const snap = changesNow(ptt.prof);
    const now = await api.get('/ptt-profiles');
    const sent = mergeChanges(ptt.prof, now?.list, BID);
    const r = await api.put('/ptt-profiles', { list: sent });
    changesSent(ptt.prof, snap, sent.map((p) => p.id));
    if (Array.isArray(r?.list)) adopt(r.list); // what the node kept (cleaned); changes made meanwhile stay waiting
    saveProfiles(localStorage, ptt.prof);
    ptt.onNode = hasChanges(ptt.prof) ? 'saving' : 'saved';
  } catch {
    ptt.onNode = 'offline'; // kept in this browser meanwhile; tried again below
    clearTimeout(pushTimer);
    pushTimer = setTimeout(push, 15000);
  }
  pushing = false;
  if (pushAgain) {
    pushAgain = false;
    push();
  }
}
/** The node's list: used here, the profile in use on this computer kept in use. */
function adopt(list) {
  const before = ptt.map?.id;
  const r = fromNodeList(ptt.prof, list, BID);
  if (r === 'changes' && !pushTimer && !pushing) pushSoon(0); // changes waiting here (older paired button, set up offline, made just before closing): send them
  ptt.map = activeProfile(ptt.prof)?.button || null;
  saveProfiles(localStorage, ptt.prof);
  if (before !== ptt.map?.id && !ptt.pairing) {
    // changed on another computer (re-paired or deleted): use what the node has now
    if (talk.pressing) setPressing(false);
    closeSerial().then(() => (ptt.map?.kind === 'serial' ? reopenSerial() : ptt.map?.kind === 'hid' ? reopenHid() : null));
    mediaNeeded();
  }
}
async function fromNode() {
  if (pushTimer || pushing) return; // our own change is on its way: the node's answer to it will do
  if (hasChanges(ptt.prof)) return push(); // changed here but the node never got it (page closed at once, node down, older settings): send now
  try {
    const r = await api.get('/ptt-profiles');
    if (!pushTimer && !pushing) adopt(r?.list);
    if (ptt.onNode === 'checking' || ptt.onNode === 'offline') ptt.onNode = pushTimer || pushing ? 'saving' : 'saved';
  } catch {
    if (ptt.onNode === 'checking') ptt.onNode = 'offline';
  }
}
const save = () => pushSoon();
// Not on the Scene page (the stream/TV picture): it has no login, so an authed request there would make
// the browser pop its sign-in box over the stream. The Scene never needs a PTT button.
if (typeof window !== 'undefined' && location.pathname !== '/scene') {
  // first load, and whenever another computer changes them (the node says so over the live socket)
  watch(() => live.rev.pttProfiles, fromNode);
  fromNode();
}

const devOf = (id, list) => ({ id: id || '', label: (list.find((d) => d.id === id) || {}).label || '' });
let applying = false;
/** The active profile's speaker and microphone, picked again (by id, or by name if the id changed). */
function applyDevices(p) {
  if (!p) return;
  applying = true;
  const out = pickDevice(p.output, devices.outputs);
  const inp = pickDevice(p.input, devices.inputs);
  setOutput(out, { pair: false }); // '' = the computer's default: a profile saved that way gets it back too
  setInput(inp, { pair: false });
  applying = false;
}
// a speaker or microphone picked on the page belongs to the active profile (saved automatically)
watch(
  () => [devices.output, devices.input, devices.outputs.length, devices.inputs.length],
  () => {
    if (applying || !activeProfile(ptt.prof)) return;
    const p = activeProfile(ptt.prof);
    // names arrive later than ids: fill in a saved device's name without counting it as a new choice
    const out = devOf(devices.output, devices.outputs);
    const inp = devOf(devices.input, devices.inputs);
    if (!out.label && out.id === p.output.id) out.label = p.output.label;
    if (!inp.label && inp.id === p.input.id) inp.label = p.input.label;
    if (updateActive(ptt.prof, { output: out, input: inp })) save();
  }
);

// ------------------------------------------------------------ recognise a known ham-radio mic
// Only names the browser can see on its own (a WebHID device's name, the audio devices' labels, what a
// learned button already carries) — nothing the user has to tell us. Drives the tip shown while pairing
// and the profile's first name. See lib/known-ptt-devices.js.
function recoNames() {
  const out = [];
  if (ptt.hid.device?.name) out.push(ptt.hid.device.name);
  if (ptt.candidate?.product) out.push(ptt.candidate.product);
  if (ptt.candidate?.label) out.push(ptt.candidate.label);
  if (ptt.map?.product) out.push(ptt.map.product);
  for (const d of devices.outputs) out.push(d.label);
  for (const d of devices.inputs) out.push(d.label);
  return out;
}
function updateRecognized() {
  ptt.recognized = matchDevice(recoNames());
}
watch(() => [ptt.hid.device?.name, ptt.candidate?.id, ptt.map?.id, devices.outputs.length, devices.inputs.length, devices.named], updateRecognized, { immediate: true });

// ------------------------------------------------------------ names people recognise
const KEY_NAMES = {
  MediaPlayPause: 'Play/Pause key',
  MediaPlay: 'Play key',
  MediaPause: 'Pause key',
  MediaStop: 'Stop key',
  MediaTrackNext: 'Next track key',
  MediaTrackPrevious: 'Previous track key',
  AudioVolumeMute: 'Mute key',
  AudioVolumeUp: 'Volume up key',
  AudioVolumeDown: 'Volume down key',
  MicrophoneToggle: 'Microphone mute key',
  Space: 'Space bar',
  Enter: 'Enter key',
};
const MEDIA_NAMES = {
  playpause: 'Play/Pause button (Media Session)',
  stop: 'Stop button (Media Session)',
  nexttrack: 'Next track button (Media Session)',
  previoustrack: 'Previous track button (Media Session)',
  togglemicrophone: 'Microphone mute button (Media Session)',
  hangup: 'Hang-up button (Media Session)',
};
function keyLabel(code, key) {
  return KEY_NAMES[code] || KEY_NAMES[key] || (/^F\d+$/.test(code) ? `${code} key` : `Key "${key || code}"${code && code !== key ? ` (${code})` : ''}`);
}

// ------------------------------------------------------------ one place every source reports to
let pairTimer = null;
let downAt = 0;

/** A button went down (true) or up (false). d = details to remember if this one gets paired. */
function signal(d, down) {
  if (ptt.pairing) return learn(d, down);
  if (!ptt.map || d.id !== ptt.map.id) return false;
  if (down === ptt.down && d.kind !== 'media') return true;
  ptt.down = down;
  if (d.kind === 'media') setTimeout(() => (ptt.down = false), 300); // a tap: flash the test light
  if (!talk.armed || document.hidden) return true; // same rule as the space bar: only on a showing page
  if (ptt.map.mode === 'toggle' || d.kind === 'media') {
    if (down) setPressing(!talk.pressing);
  } else holdKey(down); // hold: a flickering release only unkeys after talk.js's grace period
  return true;
}

function learn(d, down) {
  ptt.heard = `${down ? 'Pressed' : 'Released'}: ${d.label}`;
  const c = ptt.candidate;
  if (down) {
    downAt = performance.now();
    if (c && c.id === d.id) c.presses += 1;
    else ptt.candidate = { ...d, presses: 1, released: false, tap: d.kind === 'media' };
  } else if (c && c.id === d.id) {
    c.released = true;
    c.tap = performance.now() - downAt < TAP_MS; // went up at once: it only sends taps
  }
  return true;
}

// ------------------------------------------------------------ keyboard (media keys, F-keys, others)
const NOT_TEXT = /^(checkbox|radio|button|submit|reset|range|color|file|image)$/i;
const typing = (t) =>
  t && (t.isContentEditable || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || (t.tagName === 'INPUT' && !NOT_TEXT.test(t.type)));
const SPECIAL = /^(Media|Audio|Microphone|F\d+$|Launch|Browser)/; // never typed into a text box

function onKey(e, down) {
  raw(down ? 'keydown' : 'keyup', `key=${e.key} code=${e.code}${e.repeat ? ' repeat' : ''}`);
  if (e.key === 'Tab' || e.key === 'Escape' || /^(Shift|Control|Alt|Meta)/.test(e.key)) return;
  const id = `key:${e.code || e.key}`;
  if (!ptt.pairing) {
    if (!ptt.map || ptt.map.id !== id) return;
    if (ptt.map.code === 'Space') return; // talk.js already handles the space bar
    if (!SPECIAL.test(e.code || e.key) && typing(e.target)) return;
  }
  e.preventDefault();
  if (down && e.repeat) return;
  signal({ kind: 'key', id, code: e.code, key: e.key, label: keyLabel(e.code, e.key) }, down);
}
if (typeof window !== 'undefined') {
  window.addEventListener('beforeinput', (e) => raw('typed', `${e.inputType} ${e.data ?? ''}`), true);
  window.addEventListener('keydown', (e) => onKey(e, true), true);
  window.addEventListener('keyup', (e) => onKey(e, false), true);
  // a held button must never stay keyed when the page goes away (talk.js unkeys Talk itself)
  window.addEventListener('blur', () => (ptt.down = false));
}

// ------------------------------------------------------------ Media Session actions
// play / pause / stop belong to Listen (phones' lock screen); it asks media-keys.js first, so the
// PTT button can take them while Talk is on. The others are only ours, and only while needed.
const OWN_ACTIONS = ['nexttrack', 'previoustrack', 'seekbackward', 'seekforward', 'togglemicrophone', 'hangup'];
const mediaId = (a) => (a === 'play' || a === 'pause' ? 'playpause' : a);
function onMedia(action) {
  raw('media', action);
  const a = mediaId(action);
  const d = { kind: 'media', id: `media:${a}`, action: a, label: MEDIA_NAMES[a] || `${a} (Media Session)` };
  if (!ptt.pairing && !(ptt.map?.kind === 'media' && ptt.map.id === d.id && talk.armed)) return false;
  return signal(d, true);
}
// A Bluetooth speaker mic's button reaches a computer as a media key (AVRCP), and Chrome / Edge only
// pass media keys to a page that is playing sound through a media element. Listen uses Web Audio on
// computers, so while a media button is wanted a silent loop plays to make this page the one that
// gets them. (Browsers ignore clips under 5 seconds for this, hence 10 s.) It needs a click first:
// "Pair the PTT button" and turning Talk on both are one.
let anchor = null;
function silentWav(seconds = 10, rate = 8000) {
  const n = seconds * rate;
  const b = new Uint8Array(44 + n).fill(0x80, 44); // 8-bit mono PCM, 0x80 = silence
  const v = new DataView(b.buffer);
  const tag = (o, t) => [...t].forEach((ch, i) => (b[o + i] = ch.charCodeAt(0)));
  tag(0, 'RIFF');
  v.setUint32(4, 36 + n, true);
  tag(8, 'WAVEfmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, rate, true);
  v.setUint32(28, rate, true);
  v.setUint16(32, 1, true);
  v.setUint16(34, 8, true);
  tag(36, 'data');
  v.setUint32(40, n, true);
  return URL.createObjectURL(new Blob([b], { type: 'audio/wav' }));
}
function keyAnchor(on) {
  if (typeof Audio === 'undefined') return;
  if (!on) {
    if (anchor) anchor.pause();
    return;
  }
  if (!anchor) {
    anchor = new Audio(silentWav());
    anchor.loop = true;
    // a media button nobody handles makes the browser pause or resume the clip itself: worth knowing
    anchor.addEventListener('pause', () => raw('silent clip', 'paused'));
    anchor.addEventListener('playing', () => raw('silent clip', 'playing'));
  }
  anchor.play().catch((e) => raw('silent clip', `did not start: ${e.message}`)); // no click yet: the next pairing / Talk click starts it
  try {
    navigator.mediaSession.playbackState = 'playing';
  } catch {
    /* not supported */
  }
}

let ownInstalled = false;
function mediaNeeded() {
  const want = ptt.pairing || (ptt.map?.kind === 'media' && talk.armed);
  setMediaHook(want ? onMedia : null);
  const ms = ptt.mediaSupported && navigator.mediaSession;
  if (ms) keyAnchor(want && !ms.metadata); // not when Listen's own player (phones) already holds the media keys
  if (!ms || want === ownInstalled) return;
  for (const a of OWN_ACTIONS) {
    try {
      ms.setActionHandler(a, want ? () => onMedia(a) : null);
    } catch {
      /* this browser doesn't have that action */
    }
  }
  // with nothing playing (computers: Listen uses Web Audio) the browser only sends play / pause to a
  // page whose own handlers are set; set them while pairing and take them off again afterwards
  for (const a of ['play', 'pause', 'stop']) {
    try {
      if (want && !ms.metadata) ms.setActionHandler(a, () => onMedia(a));
      else if (!want && !ms.metadata) ms.setActionHandler(a, null);
    } catch {
      /* not supported */
    }
  }
  ownInstalled = want;
}

// ------------------------------------------------------------ WebHID (computers, Chrome / Edge)
let hidDev = null;
const lastReport = new Map(); // reportId -> bytes

function onReport(e) {
  ptt.hid.reports += 1;
  const bytes = new Uint8Array(e.data.buffer, e.data.byteOffset, e.data.byteLength).slice();
  raw('hid', `report ${e.reportId}: ${[...bytes.slice(0, 12)].map((b) => b.toString(16).padStart(2, '0')).join(' ')}`);
  const prev = lastReport.get(e.reportId) || new Uint8Array(bytes.length);
  lastReport.set(e.reportId, bytes);
  const dev = e.device;
  if (ptt.pairing) {
    // the first bit that changed: pressed = its new value
    for (let i = 0; i < bytes.length; i++) {
      const x = bytes[i] ^ (prev[i] || 0);
      if (!x) continue;
      const mask = x & -x;
      const on = bytes[i] & mask ? 1 : 0;
      const c = ptt.candidate;
      const id = `hid:${dev.vendorId}:${dev.productId}:${e.reportId}:${i}:${mask}`;
      // a known bit going back to rest is the release
      const down = c?.id === id ? on === c.on : true;
      signal({ kind: 'hid', id, vendorId: dev.vendorId, productId: dev.productId, product: dev.productName, reportId: e.reportId, byte: i, mask, on: c?.id === id ? c.on : on, label: `${dev.productName || 'HID device'}: report ${e.reportId}, byte ${i}, bit ${Math.log2(mask)}` }, down);
      return;
    }
    return;
  }
  const m = ptt.map;
  if (m?.kind !== 'hid' || m.vendorId !== dev.vendorId || m.productId !== dev.productId || m.reportId !== e.reportId) return;
  const down = ((bytes[m.byte] & m.mask) ? 1 : 0) === m.on;
  signal({ kind: 'hid', id: m.id, label: m.label }, down);
}
async function openHid(dev) {
  try {
    if (!dev.opened) await dev.open();
    if (hidDev && hidDev !== dev) hidDev.removeEventListener('inputreport', onReport);
    hidDev = dev;
    lastReport.clear();
    dev.addEventListener('inputreport', onReport);
    ptt.hid.device = { name: dev.productName || 'HID device', vendorId: dev.vendorId, productId: dev.productId };
    ptt.hid.error = '';
    ptt.hid.reports = 0;
    return true;
  } catch (e) {
    ptt.hid.error = `Couldn't open ${dev.productName || 'the device'}: ${e.message}`;
    return false;
  }
}
/** Shows the browser's device picker (needs a click). */
export async function connectHid() {
  if (!ptt.hid.supported) return false;
  try {
    const [dev] = await navigator.hid.requestDevice({ filters: [] });
    return dev ? openHid(dev) : false;
  } catch (e) {
    ptt.hid.error = e.message;
    return false;
  }
}
/** A device paired before: reopen it without asking (the browser remembers the permission). */
async function reopenHid() {
  if (!ptt.hid.supported || ptt.map?.kind !== 'hid') return;
  const devs = await navigator.hid.getDevices().catch(() => []);
  const d = devs.find((x) => x.vendorId === ptt.map.vendorId && x.productId === ptt.map.productId);
  if (d) await openHid(d);
}
if (ptt.hid.supported) {
  navigator.hid.addEventListener('connect', () => reopenHid());
  navigator.hid.addEventListener('disconnect', (e) => {
    if (e.device === hidDev) {
      hidDev = null;
      ptt.hid.device = null;
      ptt.down = false;
      if (talk.pressing && ptt.map?.kind === 'hid') setPressing(false); // unplugged mid-transmission: unkey
    }
  });
  reopenHid();
}

// ------------------------------------------------------------ Bluetooth serial (computers, Chrome / Edge)
// The speaker mic shows up as a COM port ("Standard Serial over Bluetooth link" on Windows, usually two
// of them: only the outgoing one carries the button). Whatever it sends when the button goes down is
// learned as "pressed"; a different message that follows is "let go". Nothing is ever written to it.
let serPort = null;
let serReader = null;
let serBuf = [];
let serFlush = null;
let serRetry = null;

function serialName(bytes) {
  const text = String.fromCharCode(...bytes).trim();
  if (text && /^[\x20-\x7e]+$/.test(text)) return text.slice(0, 40);
  return bytes.slice(0, 16).map((b) => b.toString(16).padStart(2, '0')).join(' ');
}
function onSerialMessage(bytes) {
  if (!bytes.length) return;
  ptt.serial.messages += 1;
  const msg = serialName(bytes);
  raw('serial', msg);
  const label = 'Bluetooth serial button';
  if (ptt.pairing) {
    const c = ptt.candidate?.kind === 'serial' ? ptt.candidate : null;
    if (!c || msg === c.downMsg) return signal({ kind: 'serial', id: `serial:${msg}`, downMsg: msg, upMsg: '', label }, true);
    if (!c.upMsg) c.upMsg = msg;
    if (msg !== c.upMsg) return;
    signal({ kind: 'serial', id: c.id, label }, false);
    c.tap = false; // its own "let go" message: a real release however quick the press was
    return;
  }
  const m = ptt.map;
  if (m?.kind !== 'serial') return;
  if (msg === m.downMsg) {
    signal({ kind: 'serial', id: m.id, label }, true);
    // the button came in on this port: it is the one to open first on this computer from now on
    if (serPort && ptt.serial.index >= 0 && portFor(activeProfile(ptt.prof), BID)?.index !== ptt.serial.index) {
      if (updateActive(ptt.prof, { port: { index: ptt.serial.index, info: serPort.getInfo?.() || {} }, browser: BID })) save();
    }
    if (!m.upMsg) setTimeout(() => signal({ kind: 'serial', id: m.id, label }, false), 300); // tap only: ready for the next press
  } else if (m.upMsg && msg === m.upMsg) signal({ kind: 'serial', id: m.id, label }, false);
}
function onSerialBytes(chunk) {
  // messages end with a line break on most mics; ones that don't are taken as whatever arrived together
  clearTimeout(serFlush);
  for (const b of chunk) {
    if (b === 10 || b === 13) {
      onSerialMessage(serBuf);
      serBuf = [];
    } else if (serBuf.length < 64) serBuf.push(b);
  }
  if (serBuf.length)
    serFlush = setTimeout(() => {
      onSerialMessage(serBuf);
      serBuf = [];
    }, 80);
}
async function closeSerial() {
  const [r, p] = [serReader, serPort];
  serReader = serPort = null;
  ptt.serial.open = false;
  ptt.serial.index = -1;
  try {
    if (r) await r.cancel();
  } catch {
    /* already gone */
  }
  try {
    if (p) await p.close();
  } catch {
    /* already closed */
  }
}
async function openSerial(port, index) {
  await closeSerial();
  if (index === undefined) {
    const all = await navigator.serial.getPorts().catch(() => []);
    index = all.indexOf(port);
    ptt.serial.count = all.length;
  }
  try {
    await port.open({ baudRate: 9600 });
  } catch (e) {
    ptt.serial.error = `Couldn't open that port: ${e.message}`;
    raw('serial', `did not open: ${e.message}`);
    return false;
  }
  serPort = port;
  serBuf = [];
  ptt.serial.index = index;
  ptt.serial.open = true;
  ptt.serial.error = '';
  ptt.serial.messages = 0;
  raw('serial', 'port open');
  const reader = (serReader = port.readable.getReader());
  (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value) onSerialBytes(value);
      }
    } catch (e) {
      if (serPort === port) ptt.serial.error = `The speaker mic's serial link dropped: ${e.message}`;
    }
    if (serPort !== port) return; // closed on purpose
    // the mic was switched off or went out of range: never stay keyed
    serPort = serReader = null;
    ptt.serial.open = false;
    ptt.down = false;
    if (talk.pressing && ptt.map?.kind === 'serial') setPressing(false);
    try {
      reader.releaseLock();
      await port.close();
    } catch {
      /* already closed */
    }
  })();
  return true;
}
/** Shows the browser's port picker (needs a click). */
export async function connectSerial() {
  if (!ptt.serial.supported) return false;
  try {
    return await openSerial(await navigator.serial.requestPort());
  } catch (e) {
    if (e.name !== 'NotFoundError') ptt.serial.error = e.message; // NotFoundError = the picker was cancelled
    return false;
  }
}
/** A port allowed before: reopen it without asking, and keep trying while the mic is off. */
async function reopenSerial() {
  if (!ptt.serial.supported || ptt.map?.kind !== 'serial' || serPort || ptt.pairing) return;
  const ports = await navigator.serial.getPorts().catch(() => []);
  ptt.serial.count = ports.length;
  const quiet = ptt.serial.error;
  // the profile's own port first (the one its button came in on), then the mic's other port, then the rest
  const order = portOrder(ports.map((p) => p.getInfo?.() || {}), portFor(activeProfile(ptt.prof), BID));
  for (const i of order) if (await openSerial(ports[i], i)) return;
  if (quiet) ptt.serial.error = quiet;
}
if (ptt.serial.supported) {
  serRetry = setInterval(reopenSerial, 10000);
  reopenSerial();
}

// ------------------------------------------------------------ pairing
/** target: a profile id to re-pair its button, or nothing for a new profile (a click event counts as nothing). */
export function startPairing(target) {
  ptt.pairTarget = typeof target === 'string' && ptt.prof.list.some((p) => p.id === target) ? target : null;
  ptt.pairing = true;
  ptt.raw = [];
  rawStart = performance.now();
  ptt.candidate = null;
  ptt.heard = '';
  ptt.pairLeft = PAIR_SECONDS;
  if (talk.pressing) setPressing(false);
  clearInterval(pairTimer);
  pairTimer = setInterval(() => {
    ptt.pairLeft -= 1;
    if (ptt.pairLeft <= 0) stopPairing();
  }, 1000);
  mediaNeeded();
}
export function stopPairing(result) {
  clearInterval(pairTimer);
  if (ptt.pairing) sendRaw(typeof result === 'string' ? result : ptt.candidate ? `heard ${ptt.candidate.label}` : 'nothing heard');
  ptt.pairing = false;
  mediaNeeded();
}
/** Keep what pairing heard. mode: 'hold' or 'toggle' (a tap-only button is always toggle). */
export function confirmPairing(mode) {
  const c = ptt.candidate;
  if (!c) return false;
  const { presses, ...keep } = c;
  const button = { ...keep, mode: !canHold(c) ? 'toggle' : mode === 'toggle' ? 'toggle' : 'hold' };
  applying = true;
  const sp = useSpeakerphoneOf(button); // the speakerphone's own speaker and microphone go with its button
  applying = false;
  const p = saveFromPairing(ptt.prof, {
    target: ptt.pairTarget,
    button,
    output: sp?.output ? devOf(sp.output, devices.outputs) : devOf(devices.output, devices.outputs),
    input: sp?.input ? devOf(sp.input, devices.inputs) : devOf(devices.input, devices.inputs),
    // name it after the speakerphone when its button came from it (not a plain keyboard key, e.g. a foot switch)
    named: sp?.output && !(button.kind === 'key' && !/^(Media|Audio|Microphone)/.test(button.code || button.key)) ? devOf(sp.output, devices.outputs) : null,
    // a recognised ham-radio mic gives the profile a name people know ("INRICO B02"), ahead of a generic speaker label
    nameHint: ptt.recognized ? ptt.recognized.name : '',
    port: button.kind === 'serial' && ptt.serial.index >= 0 ? { index: ptt.serial.index, info: serPort?.getInfo?.() || {} } : null,
    browser: BID,
  });
  ptt.map = p.button;
  save();
  if (button.kind !== 'serial') closeSerial(); // the previous speaker mic's port is not needed now
  stopPairing();
  ptt.candidate = null;
  ptt.pairTarget = null;
  return true;
}
export function setMode(mode) {
  if (!ptt.map) return;
  ptt.map.mode = mode === 'toggle' ? 'toggle' : 'hold';
  updateActive(ptt.prof, { mode: ptt.map.mode });
  save();
}
/** Removes the active profile (its button is no longer used). */
export function forgetButton() {
  if (ptt.prof.active) removeProfile(ptt.prof, ptt.prof.active);
  useProfile(null);
}
/** Deletes a profile; deleting the active one leaves no button paired until another profile is picked. */
export function deleteProfile(id) {
  if (id === ptt.prof.active) return forgetButton();
  removeProfile(ptt.prof, id);
  save();
}
export function renameProfile(id, name) {
  const n = renameP(ptt.prof, id, name);
  save();
  return n;
}
/** Switches to a saved speakerphone: its button, talk mode, speaker, microphone and port. null = none. */
export async function useProfile(id) {
  if (talk.pressing) setPressing(false);
  ptt.down = false;
  const p = activateProfile(ptt.prof, id);
  ptt.map = p ? p.button : null;
  save();
  applyDevices(p);
  await closeSerial();
  ptt.serial.error = '';
  mediaNeeded();
  if (p?.button.kind === 'hid') reopenHid();
  if (p?.button.kind === 'serial') reopenSerial();
  return p;
}
/**
 * The speaker mic's other port: closes this one, opens the next allowed one and remembers it for this
 * profile (Windows gives one Bluetooth mic two COM ports; only one carries the button).
 */
export async function useOtherPort() {
  if (!ptt.serial.supported) return false;
  const ports = await navigator.serial.getPorts().catch(() => []);
  ptt.serial.count = ports.length;
  if (ports.length < 2) return false;
  const from = ptt.serial.index;
  await closeSerial();
  for (let k = 1; k <= ports.length; k++) {
    const i = (Math.max(from, 0) + k) % ports.length;
    if (i === from) continue;
    if (await openSerial(ports[i], i)) {
      if (updateActive(ptt.prof, { port: { index: i, info: ports[i].getInfo?.() || {} }, browser: BID })) save();
      return true;
    }
  }
  return false;
}
/** Can this button do hold-to-talk? (it reports a real release) */
export const canHold = (m) => Boolean(m) && m.kind !== 'media' && !m.tap && m.released !== false;

watch(
  () => talk.armed,
  () => mediaNeeded()
);

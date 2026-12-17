/**
 * Speakerphone profiles (views/PttButton.vue, lib/ptt-button.js): each speakerphone or speaker mic the
 * user sets up keeps its own paired PTT button, its talk mode, its speaker and microphone, and (for a
 * Bluetooth speaker mic) the exact serial port its button came in on. Each has a name the user can edit.
 *
 * Saved on the node (GET/PUT /api/ptt-profiles, backend/src/ptt-profiles.js), so every computer that opens
 * the dashboard sees the same speakerphones. This browser keeps a copy (localStorage 'pttProfiles') to start
 * with before the node answers, plus two things that are this computer's own: which profile is in use here
 * ('active'), and its browser id ('pttBrowser') that keys the serial port remembered on this computer.
 *
 * Plain ESM with no Vue, so backend/test/ptt-profiles.test.js can run it under node.
 *
 * profile: { id, name, button, output: { id, label }, input: { id, label }, ports: { [browserId]: { index, info } }, saved }
 *   button: what pairing learned (see ptt-button.js: kind, id, label, mode, ...)
 *   ports[browserId].index: the port's place in navigator.serial.getPorts() in that browser when it was paired
 *   (getInfo() can't tell a mic's two Bluetooth COM ports apart, so the place in the browser's list of allowed
 *   ports is kept; another computer has its own list, hence one entry per browser)
 */
export const PROFILES_KEY = 'pttProfiles';
export const OLD_BUTTON_KEY = 'pttButton'; // 1.1.21 - 1.1.23: one paired button, no profiles
export const BROWSER_KEY = 'pttBrowser';

/** This browser's own id (random, made once): keys the serial port remembered on this computer. */
export function browserId(storage) {
  let b = storage.getItem(BROWSER_KEY);
  if (!b || !/^[A-Za-z0-9_-]{6,40}$/.test(b)) {
    b = `b${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    storage.setItem(BROWSER_KEY, b);
  }
  return b;
}
export const portFor = (p, bid) => (p && p.ports && p.ports[bid]) || null;
const NAME_MAX = 40;

const clean = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const dev = (d) => (d && (d.id || d.label) ? { id: String(d.id || ''), label: clean(d.label) } : { id: '', label: '' });
const newId = () => `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

function valid(p) {
  return p && typeof p.id === 'string' && p.button && p.button.kind && p.button.id;
}

/** Reads the profiles; moves an older single paired button (and the chosen speaker/mic) into a first profile. */
export function loadProfiles(storage) {
  let st = null;
  try {
    st = JSON.parse(storage.getItem(PROFILES_KEY) || 'null');
  } catch {
    st = null;
  }
  if (st && Array.isArray(st.list)) {
    const bid = browserId(storage);
    const list = st.list.filter(valid).map((p) => fromNode(p, bid));
    const active = list.some((p) => p.id === st.active) ? st.active : null;
    const edited = st.edited && typeof st.edited === 'object' && !Array.isArray(st.edited) ? st.edited : {};
    return { active, list, edited, deleted: Array.isArray(st.deleted) ? st.deleted : [] };
  }
  let old = null;
  try {
    old = JSON.parse(storage.getItem(OLD_BUTTON_KEY) || 'null');
  } catch {
    old = null;
  }
  if (!old || !old.kind || !old.id) return { active: null, list: [], edited: {}, deleted: [] };
  const p = {
    id: newId(),
    name: defaultName(old, null, []),
    button: old,
    output: dev({ id: storage.getItem('audioOutput') || '' }),
    input: dev({ id: storage.getItem('audioInput') || '' }),
    ports: {},
    saved: Date.now(),
    local: true, // not on the node yet (the node drops this mark when it keeps it)
  };
  return { active: p.id, list: [p], edited: {}, deleted: [] };
}

// a profile as kept (node or the local copy); an older local copy's single "port" becomes this browser's
function fromNode(p, bid) {
  const ports = p.ports && typeof p.ports === 'object' ? { ...p.ports } : {};
  if (p.port && bid && !ports[bid]) ports[bid] = p.port;
  const { port, ...rest } = p;
  return { ...rest, name: clean(p.name).slice(0, NAME_MAX) || clean(p.button.label) || 'Speakerphone', output: dev(p.output), input: dev(p.input), ports };
}

// ------------------------------------------------------------ changes made here, not on the node yet
// Several computers share the node's list, so this browser never sends a stale list over it: it keeps what
// it changed (edited: id -> a change number; deleted: ids; new ones carry local: true), and to save it reads
// the node's list again and makes just those changes to it (mergeChanges). Kept in localStorage until the
// node has them, so a change made just before the page closed, or while the node was down, still gets there.
let seq = 0;
export const hasChanges = (st) => Object.keys(st.edited || {}).length > 0 || (st.deleted || []).length > 0 || st.list.some((p) => p.local);
function markEdited(st, id) {
  st.edited = { ...(st.edited || {}), [id]: Date.now() * 1000 + (seq++ % 1000) };
}
/** What to clear once the node has the changes (snapshot taken before sending). */
export const changesNow = (st) => ({ edited: { ...(st.edited || {}) }, deleted: [...(st.deleted || [])] });
/** The node has the changes in snap and the profiles in sent (ids): forget them (one changed again meanwhile stays marked). */
export function changesSent(st, snap, sent = []) {
  const ids = new Set(sent);
  st.list = st.list.map((p) => {
    if (!p.local || !ids.has(p.id)) return p;
    const { local, ...rest } = p;
    return rest;
  });
  const e = { ...(st.edited || {}) };
  for (const [id, n] of Object.entries(snap.edited)) if (e[id] === n) delete e[id];
  st.edited = e;
  st.deleted = (st.deleted || []).filter((id) => !snap.deleted.includes(id));
}
/** The node's list with this browser's changes made to it: what to send. */
export function mergeChanges(st, list, bid) {
  const node = (Array.isArray(list) ? list : []).filter(valid).map((p) => fromNode(p, bid));
  const del = new Set(st.deleted || []);
  const edited = st.edited || {};
  const mine = new Map(st.list.map((p) => [p.id, p]));
  const out = [];
  for (const n of node) {
    if (del.has(n.id)) continue;
    const m = mine.get(n.id);
    if (m && edited[n.id]) {
      // this computer's change wins, but other computers' ports stay (this one's own port is this one's)
      const ports = { ...(n.ports || {}), ...(m.ports || {}) };
      if (!(m.ports || {})[bid]) delete ports[bid];
      out.push({ ...m, ports });
    } else out.push(n);
  }
  for (const m of st.list) if (m.local && !del.has(m.id) && !node.some((n) => n.id === m.id)) out.push(m);
  st.list = out;
  if (!st.list.some((p) => p.id === st.active)) st.active = null;
  return out;
}

/**
 * The node's list arrived (first load, or another computer changed it). With no changes waiting here the
 * node's is used ('same'); the profile in use here stays in use if it is still there. With changes waiting,
 * nothing is replaced: 'changes' (the caller sends them, merged into the node's list).
 */
export function fromNodeList(st, list, bid) {
  if (!Array.isArray(list)) return 'keep';
  if (hasChanges(st)) return 'changes';
  st.list = list.filter(valid).map((p) => fromNode(p, bid));
  if (!st.list.some((p) => p.id === st.active)) st.active = null;
  return 'same';
}

export function saveProfiles(storage, st) {
  storage.setItem(PROFILES_KEY, JSON.stringify({ active: st.active, list: st.list, edited: st.edited || {}, deleted: st.deleted || [] }));
  const a = activeProfile(st);
  // the older key keeps the active button, so going back to an older allstarVCR still finds it
  if (a) storage.setItem(OLD_BUTTON_KEY, JSON.stringify(a.button));
  else storage.removeItem(OLD_BUTTON_KEY);
}

export const activeProfile = (st) => st.list.find((p) => p.id === st.active) || null;

/**
 * A first name for a new profile: the speakerphone's own name when its speaker is known
 * ("Headset (TID-MIC-Q2L Hands-Free)" -> "TID-MIC-Q2L", which keeps the exact unit), else a recognised
 * ham-radio mic's name from hint ("INRICO B01 / B02", for a button with no audio of its own), else what
 * its button is. Never the same as another.
 */
export function defaultName(button, output, list, hint) {
  let base = '';
  const l = clean(output?.label);
  if (l && !/^(speaker|microphone) \d+$/i.test(l) && !/realtek|default|communications/i.test(l)) {
    const inner = /\(([^()]+)\)\s*$/.exec(l);
    base = clean((inner ? inner[1] : l).replace(/\b(hands-?free|stereo|headset|headphones|speakers?|microphone|bluetooth|audio)\b/gi, '').replace(/[()]/g, ''));
  }
  if (!base) base = clean(hint); // a recognised mic (no usable speaker label, e.g. a button-only PTT)
  if (!base) base = button?.kind === 'serial' ? 'Bluetooth speaker mic' : clean(button?.product) || clean(button?.label) || 'Speakerphone';
  base = base.slice(0, NAME_MAX - 3);
  const taken = new Set(list.map((p) => p.name.toLowerCase()));
  if (!taken.has(base.toLowerCase())) return base;
  for (let n = 2; ; n++) if (!taken.has(`${base} ${n}`.toLowerCase())) return `${base} ${n}`;
}

/**
 * Pairing was confirmed (named: see below). target: a profile id to re-pair ("Pair a different button" on that profile), or
 * null for a new profile. Returns the profile, now active.
 */
export function saveFromPairing(st, { target = null, button, output = null, input = null, port = null, browser = '', named = undefined, nameHint = '' }) {
  let p = target ? st.list.find((x) => x.id === target) : null;
  if (p) {
    p.button = button;
    if (output) p.output = dev(output);
    if (input) p.input = dev(input);
    p.ports = { ...(p.ports || {}) };
    if (button.kind === 'serial' && port && browser) p.ports[browser] = port;
    else if (browser) delete p.ports[browser];
    p.saved = Date.now();
    markEdited(st, p.id);
  } else {
    // named: the speakerphone the button was matched to (its name makes a good profile name); by default the speaker in use
    p = { local: true, id: newId(), name: defaultName(button, named === undefined ? output : named, st.list, nameHint), button, output: dev(output), input: dev(input), ports: button.kind === 'serial' && port && browser ? { [browser]: port } : {}, saved: Date.now() };
    st.list.push(p);
  }
  st.active = p.id;
  return p;
}

/** The new name, or the old one when the new one is empty. Returns the name in use. */
export function renameProfile(st, id, name) {
  const p = st.list.find((x) => x.id === id);
  if (!p) return '';
  const n = clean(name).slice(0, NAME_MAX);
  if (n) p.name = n;
  p.saved = Date.now();
  markEdited(st, id);
  return p.name;
}

export function removeProfile(st, id) {
  const p = st.list.find((x) => x.id === id);
  if (p && !p.local) st.deleted = [...new Set([...(st.deleted || []), id])]; // one never on the node needs no word to it
  const { [id]: gone, ...rest } = st.edited || {};
  st.edited = rest;
  st.list = st.list.filter((x) => x.id !== id);
  if (st.active === id) st.active = null;
}

export function activateProfile(st, id) {
  if (id === null || st.list.some((p) => p.id === id)) st.active = id;
  return activeProfile(st);
}

/** Keeps the active profile's speaker / microphone / talk mode / port up to date (saved automatically). */
export function updateActive(st, patch) {
  const p = activeProfile(st);
  if (!p) return false;
  let changed = false;
  if (patch.output !== undefined && JSON.stringify(dev(patch.output)) !== JSON.stringify(p.output)) (p.output = dev(patch.output)), (changed = true);
  if (patch.input !== undefined && JSON.stringify(dev(patch.input)) !== JSON.stringify(p.input)) (p.input = dev(patch.input)), (changed = true);
  if (patch.mode && p.button.mode !== patch.mode) (p.button = { ...p.button, mode: patch.mode }), (changed = true);
  if (patch.port !== undefined && patch.browser && JSON.stringify(patch.port) !== JSON.stringify(portFor(p, patch.browser))) {
    p.ports = { ...(p.ports || {}), [patch.browser]: patch.port };
    changed = true;
  }
  if (changed) {
    p.saved = Date.now();
    markEdited(st, p.id);
  }
  return changed;
}

/**
 * Which device id to use for a saved { id, label } among the devices plugged in now: the same id, else
 * one with the same name (ids can change after a browser's data is cleared), else the saved id (it comes
 * back when plugged in; until then the default is used). '' = the default.
 */
export function pickDevice(saved, list) {
  if (!saved || (!saved.id && !saved.label)) return '';
  if (!list?.length || list.some((d) => d.id === saved.id)) return saved.id;
  const byName = saved.label && list.find((d) => clean(d.label) === saved.label);
  return byName ? byName.id : saved.id;
}

const sameInfo = (a, b) => JSON.stringify(a || {}) === JSON.stringify(b || {});
/**
 * The order to try the allowed serial ports in (indexes into navigator.serial.getPorts()): the profile's
 * own port first, then the others that look the same (the mic's second port), then the rest.
 * infos: getInfo() of each allowed port.
 */
export function portOrder(infos, port) {
  const all = infos.map((_, i) => i);
  if (!port || !Number.isInteger(port.index)) return all;
  const first = port.index < infos.length && sameInfo(infos[port.index], port.info) ? [port.index] : [];
  const alike = all.filter((i) => !first.includes(i) && sameInfo(infos[i], port.info));
  const rest = all.filter((i) => !first.includes(i) && !alike.includes(i));
  return [...first, ...alike, ...rest];
}

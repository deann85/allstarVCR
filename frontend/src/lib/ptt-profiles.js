/**
 * Speakerphone profiles (views/PttButton.vue, lib/ptt-button.js): each speakerphone or speaker mic the
 * user sets up keeps its own paired PTT button, its talk mode, its speaker and microphone, and (for a
 * Bluetooth speaker mic) the exact serial port its button came in on. Saved automatically in this
 * browser (localStorage), like everything else on that page, because the browser's own permission
 * for a USB/Bluetooth device or serial port is per browser too. Each profile has a name the user can edit.
 *
 * Plain ESM with no Vue, so backend/test/ptt-profiles.test.js can run it under node.
 *
 * Stored under 'pttProfiles': { active: id | null, list: [profile] }
 * profile: { id, name, button, output: { id, label }, input: { id, label }, port: { index, info } | null, saved }
 *   button: what pairing learned (see ptt-button.js: kind, id, label, mode, ...)
 *   port.index: the port's place in navigator.serial.getPorts() when it was paired (getInfo() can't tell
 *   a mic's two Bluetooth COM ports apart, so the place in the browser's list of allowed ports is kept)
 */
export const PROFILES_KEY = 'pttProfiles';
export const OLD_BUTTON_KEY = 'pttButton'; // 1.1.21 - 1.1.23: one paired button, no profiles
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
    const list = st.list.filter(valid).map((p) => ({ ...p, name: clean(p.name).slice(0, NAME_MAX) || clean(p.button.label) || 'Speakerphone', output: dev(p.output), input: dev(p.input), port: p.port || null }));
    const active = list.some((p) => p.id === st.active) ? st.active : null;
    return { active, list };
  }
  let old = null;
  try {
    old = JSON.parse(storage.getItem(OLD_BUTTON_KEY) || 'null');
  } catch {
    old = null;
  }
  if (!old || !old.kind || !old.id) return { active: null, list: [] };
  const p = {
    id: newId(),
    name: defaultName(old, null, []),
    button: old,
    output: dev({ id: storage.getItem('audioOutput') || '' }),
    input: dev({ id: storage.getItem('audioInput') || '' }),
    port: null,
    saved: Date.now(),
  };
  return { active: p.id, list: [p] };
}

export function saveProfiles(storage, st) {
  storage.setItem(PROFILES_KEY, JSON.stringify({ active: st.active, list: st.list }));
  const a = activeProfile(st);
  // the older key keeps the active button, so going back to an older allstarVCR still finds it
  if (a) storage.setItem(OLD_BUTTON_KEY, JSON.stringify(a.button));
  else storage.removeItem(OLD_BUTTON_KEY);
}

export const activeProfile = (st) => st.list.find((p) => p.id === st.active) || null;

/**
 * A first name for a new profile: the speakerphone's own name when its speaker is known
 * ("Headset (TID-MIC-Q2L Hands-Free)" -> "TID-MIC-Q2L"), else what its button is. Never the same as another.
 */
export function defaultName(button, output, list) {
  let base = '';
  const l = clean(output?.label);
  if (l && !/^(speaker|microphone) \d+$/i.test(l) && !/realtek|default|communications/i.test(l)) {
    const inner = /\(([^()]+)\)\s*$/.exec(l);
    base = clean((inner ? inner[1] : l).replace(/\b(hands-?free|stereo|headset|headphones|speakers?|microphone|bluetooth|audio)\b/gi, '').replace(/[()]/g, ''));
  }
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
export function saveFromPairing(st, { target = null, button, output = null, input = null, port = null, named = undefined }) {
  let p = target ? st.list.find((x) => x.id === target) : null;
  if (p) {
    p.button = button;
    if (output) p.output = dev(output);
    if (input) p.input = dev(input);
    p.port = button.kind === 'serial' ? port : null;
    p.saved = Date.now();
  } else {
    // named: the speakerphone the button was matched to (its name makes a good profile name); by default the speaker in use
    p = { id: newId(), name: defaultName(button, named === undefined ? output : named, st.list), button, output: dev(output), input: dev(input), port: button.kind === 'serial' ? port : null, saved: Date.now() };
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
  return p.name;
}

export function removeProfile(st, id) {
  st.list = st.list.filter((p) => p.id !== id);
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
  if (patch.port !== undefined && JSON.stringify(patch.port) !== JSON.stringify(p.port)) (p.port = patch.port), (changed = true);
  if (changed) p.saved = Date.now();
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

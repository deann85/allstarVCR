'use strict';
/**
 * Screen choices kept on the node (store.data.uiPrefs), so clearing a browser's cache, or opening the
 * dashboard on another computer or phone, doesn't lose them: the theme and custom themes, 12/24-hour
 * clock, Net Guide and Map views, how Favorites, Recordings and the Scheduler are shown, the
 * Announcements voice and the radio preset picked per node. frontend/src/lib/node-prefs.js keeps a copy
 * in each browser so the page starts in the right colours, and sends only what changed.
 *
 * Things that belong to one computer stay in that browser and never come here: its speaker and
 * microphone, Listen volume, tap-to-talk, the Terminal login name, and "use a different theme on this
 * browser only".
 *
 * merge() takes what a browser sent and keeps only known names with small, well-formed values.
 */
const MAX_CUSTOM = 40;
const MAX_LIST = 200;

const str = (v, max) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, max) : undefined);
const bool = (v) => (typeof v === 'boolean' ? v : undefined);
const oneOf = (list) => (v) => (list.includes(v) ? v : undefined);
const word = (re) => (v) => (typeof v === 'string' && re.test(v) ? v : undefined);
const int = (min, max) => (v) => (Number.isInteger(v) && v >= min && v <= max ? v : undefined);
const strList = (max) => (v) => (Array.isArray(v) ? [...new Set(v.map((x) => str(x, max)).filter(Boolean))].slice(0, MAX_LIST) : undefined);

// A custom theme's recipe: the frontend cleans it fully (theme-build.js cleanRecipe) before using it.
// Here it only has to be small: known names, short plain values, and "over" as shade -> colour.
const SHADES = ['50', '100', '200', '300', '400', '500', '600', '700', '800', '900', '950'];
const RECIPE_KEYS = ['light', 'neutral', 'tint', 'tintAmount', 'page', 'panel', 'accent', 'second', 'font', 'radius', 'scale', 'dim'];
const scalar = (v) => (typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v)) || v === null ? v : str(v, 40));
function recipe(r) {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return {};
  const out = {};
  for (const k of RECIPE_KEYS) if (scalar(r[k]) !== undefined) out[k] = scalar(r[k]);
  if (r.over && typeof r.over === 'object') {
    out.over = {};
    for (const [s, hex] of Object.entries(r.over).slice(0, 11)) if (SHADES.includes(s) && /^#[0-9a-f]{6}$/i.test(hex)) out.over[s] = hex.toLowerCase();
  }
  return out;
}
function customThemes(v) {
  if (!Array.isArray(v)) return undefined;
  const seen = new Set();
  const out = [];
  for (const c of v) {
    const id = word(/^[A-Za-z0-9_-]{1,40}$/)(c?.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, name: str(c.name, 40) || 'My theme', recipe: recipe(c.recipe) });
    if (out.length >= MAX_CUSTOM) break;
  }
  return out;
}
function coverage(v) {
  if (!v || typeof v !== 'object') return undefined;
  const out = {};
  if (v.zone === 'node' || v.zone === 'UTC') out.zone = v.zone;
  if (int(1, 31)(v.span) !== undefined) out.span = v.span;
  for (const k of ['onlyProblems', 'countAll', 'suggest']) if (typeof v[k] === 'boolean') out[k] = v[k];
  return out;
}
function radioPreset(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const out = {};
  for (const [node, key] of Object.entries(v).slice(0, 20)) if (/^\d{1,7}$/.test(node) && str(key, 60) !== undefined) out[node] = str(key, 60);
  return out;
}

/** Each name a browser may store, and how its value is checked. */
const FIELDS = {
  theme: word(/^(system|[a-z0-9-]{1,30}|custom:[A-Za-z0-9_-]{1,40})$/),
  themeChosen: bool,
  customThemes,
  h24: bool,
  guideView: oneOf(['day', 'month']),
  guideSource: oneOf(['all', 'mine', 'qso1']),
  guideMonthWeekly: bool,
  guideFavOnly: bool,
  guideActiveOnly: bool,
  mapView: oneOf(['map', 'web']),
  mapLabels: word(/^[a-z]{1,12}$/),
  favView: oneOf(['cards', 'list']),
  favCollapsed: strList(80),
  favColor: word(/^[a-z]{0,20}$/),
  recCollapsed: strList(120),
  schedulerView: oneOf(['list', 'coverage']),
  coverage,
  annVoice: word(/^[A-Za-z0-9_.-]{1,60}$/),
  annSpeaker: int(0, 2000),
  radioPreset,
};
const NAMES = Object.keys(FIELDS);

/**
 * The node's choices with `set` laid over them. Names not listed, and values that don't pass, are left
 * out; a null value removes that choice. Throws (400) on something that isn't an object at all.
 */
function merge(current, set) {
  if (!set || typeof set !== 'object' || Array.isArray(set)) {
    const e = new Error('set must be an object of screen choices');
    e.status = 400;
    throw e;
  }
  const out = { ...(current || {}) };
  for (const [k, v] of Object.entries(set)) {
    if (!NAMES.includes(k)) continue;
    if (v === null) {
      delete out[k];
      continue;
    }
    const c = FIELDS[k](v);
    if (c !== undefined) out[k] = c;
  }
  return out;
}

module.exports = { merge, NAMES };

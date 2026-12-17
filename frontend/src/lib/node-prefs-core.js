/**
 * The plain part of lib/node-prefs.js (no Vue, no page), so it can be tested with node --test:
 * which screen choices the node keeps, and how the node's and this browser's are put together.
 */
/** The choices the node keeps: the same names as backend/src/ui-prefs.js. */
export const SHARED = [
  'theme', 'themeChosen', 'customThemes', 'h24',
  'guideView', 'guideSource', 'guideMonthWeekly', 'guideFavOnly', 'guideActiveOnly',
  'mapView', 'mapLabels', 'favView', 'favCollapsed', 'favColor', 'recCollapsed',
  'schedulerView', 'coverage', 'annVoice', 'annSpeaker', 'radioPreset',
];
export const THEME_ONLY_HERE = ['theme', 'themeChosen'];
export const json = (v) => JSON.stringify(v === undefined ? null : v);
export const same = (a, b) => json(a) === json(b);
export const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

/** The choices this browser shares with the node right now. */
export const sharedKeys = (p) => (p.themeHere ? SHARED.filter((k) => !THEME_ONLY_HERE.includes(k)) : SHARED);

/** Lays the node's choices over `p`, leaving the ones changed here and not yet sent. */
export function applyNode(p, node, dirty, keys) {
  for (const k of keys) {
    if (dirty.has(k) || !(k in node)) continue;
    if (!same(p[k], node[k])) p[k] = clone(node[k]);
  }
}

/** The choices in `p` that differ from what the node last had. */
export const changedFrom = (p, node, keys) => keys.filter((k) => !same(p[k], node[k]));


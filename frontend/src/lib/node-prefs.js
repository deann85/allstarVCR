/**
 * Screen choices kept on the node (GET/PUT /api/ui-prefs, backend/src/ui-prefs.js), so a cleared browser
 * cache, another computer or a phone opens the dashboard with the same theme, clock and views.
 *
 * `prefs` (ct.js) stays the one place the pages read and change; this browser still keeps a copy in
 * localStorage so the page starts in the right colours before the node answers. On top of that:
 *   - on load, and whenever the node says its choices changed, the node's choices are laid over this
 *     browser's, except the ones changed here that the node doesn't have yet ("dirty");
 *   - a choice changed here is sent on its own a moment later (only what changed, so two computers
 *     changing different things don't undo each other); if the node can't be reached it's kept and
 *     sent on the next load;
 *   - the first browser to open a node that has never saved any (an update from an older version)
 *     hands over its own, so nobody loses the look they had.
 * "Use a different theme on this browser only" (prefs.themeHere) keeps the theme out of all this.
 */
import { watch } from 'vue';
import { api } from './api';
import { live } from './live';
import { prefs } from './ct';

import { SHARED, THEME_ONLY_HERE, same, clone, json, sharedKeys, applyNode, changedFrom } from './node-prefs-core.js';

const DIRTY_KEY = 'asl-prefs-dirty';

// ------------------------------------------------------------ in the page

const sync = { node: null, dirty: new Set(), timer: null, state: 'starting' };
export { sync as nodePrefsState };

const loadDirty = () => {
  try {
    return new Set(JSON.parse(localStorage.getItem(DIRTY_KEY) || '[]').filter((k) => SHARED.includes(k)));
  } catch {
    return new Set();
  }
};
const saveDirty = () => {
  try {
    if (sync.dirty.size) localStorage.setItem(DIRTY_KEY, JSON.stringify([...sync.dirty]));
    else localStorage.removeItem(DIRTY_KEY);
  } catch {
    /* storage unavailable */
  }
};

/** True when prefs[k] is what the node has (so it wasn't picked by hand here). */
export function fromNode(k) {
  return Boolean(sync.node) && !prefs.themeHere && k in sync.node && same(prefs[k], sync.node[k]);
}

async function push() {
  clearTimeout(sync.timer);
  const keys = [...sync.dirty].filter((k) => sharedKeys(prefs).includes(k));
  if (!keys.length) return;
  const set = {};
  for (const k of keys) set[k] = k in prefs ? clone(prefs[k]) : null;
  try {
    const r = await api.put('/ui-prefs', { set });
    sync.node = r.prefs || {};
    sync.state = 'saved';
    // Done with each one that hasn't been changed again while it was on its way.
    for (const k of keys) if (same(prefs[k], set[k])) sync.dirty.delete(k);
    saveDirty();
    if (sync.dirty.size) schedule();
  } catch {
    sync.state = 'offline';
    sync.timer = setTimeout(push, 15000);
  }
}
const schedule = () => {
  clearTimeout(sync.timer);
  sync.timer = setTimeout(push, 400);
};

async function pull() {
  try {
    const r = await api.get('/ui-prefs');
    const keys = sharedKeys(prefs);
    if (!r.saved) for (const k of keys) if (k in prefs) sync.dirty.add(k); // first time: this browser's look goes to the node
    sync.node = r.prefs || {};
    applyNode(prefs, sync.node, sync.dirty, keys);
    sync.state = 'saved';
    saveDirty();
    if (sync.dirty.size) push();
  } catch {
    // The node didn't answer: keep this browser's copy, and treat changes from now on as new.
    if (!sync.node) {
      sync.node = {};
      for (const k of sharedKeys(prefs)) if (k in prefs) sync.node[k] = clone(prefs[k]);
    }
    sync.state = 'offline';
  }
}

let started = false;
/** Called once the dashboard (not the Scene page) starts. */
export function startNodePrefs() {
  if (started) return;
  started = true;
  sync.dirty = loadDirty();
  pull();
  // Something changed here: note it and send it shortly.
  watch(
    () => [Boolean(prefs.themeHere), sharedKeys(prefs).map((k) => json(prefs[k])).join('\n')],
    ([here], [wasHere]) => {
      if (!sync.node) return; // not heard from the node yet: its choices come first
      if (here !== wasHere) return; // "this browser only" switched: not a change of theme (see below)
      for (const k of changedFrom(prefs, sync.node, sharedKeys(prefs))) sync.dirty.add(k);
      saveDirty();
      if (sync.dirty.size) schedule();
    }
  );
  // Another computer changed something, or the page reconnected (after a restore, too).
  watch(() => live.rev.uiPrefs, () => pull());
  // Back from "this browser only": the node's theme again.
  watch(
    () => prefs.themeHere,
    (here) => {
      if (here) for (const k of THEME_ONLY_HERE) sync.dirty.delete(k);
      saveDirty();
      if (!here) pull();
    }
  );
}

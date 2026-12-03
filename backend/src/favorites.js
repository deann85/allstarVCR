'use strict';
/**
 * Favorites (speed dial): order, color tags and optional folders.
 *
 * The order of store.data.favorites IS the order shown. Each favorite may carry
 *   color:  one of COLORS ('' = none)
 *   folder: a folder name ('' = not in a folder)
 * store.data.favoriteFolders is the ordered list of folder names, so a folder keeps its place
 * (and exists) even while it is empty. Folders are optional: with none, the list is flat.
 */
const v = require('./validate');

const COLORS = ['red', 'orange', 'yellow', 'green', 'teal', 'blue', 'purple', 'pink', 'gray'];
const MAX_FOLDERS = 50;

const color = (c) => (COLORS.includes(c) ? c : '');
const folderName = (s, required = false) => v.text(s, 40, required, 'Folder name');
const same = (a, b) => a.toLowerCase() === b.toLowerCase();

/** Every folder a favorite uses is in the folder list (once, case-insensitive), and favorites use the list's spelling. */
function normalize(data) {
  const out = [];
  for (const n of [...(data.favoriteFolders || []), ...data.favorites.map((f) => f.folder || '')]) {
    if (n && !out.some((o) => same(o, n))) out.push(n);
  }
  data.favoriteFolders = out.slice(0, MAX_FOLDERS);
  for (const f of data.favorites) {
    const match = f.folder ? data.favoriteFolders.find((o) => same(o, f.folder)) : '';
    f.folder = match || '';
  }
}

/**
 * Re-orders favorites: `items` is [{ id, folder }] in the new order (folder optional; given = moved).
 * Favorites not listed (e.g. added meanwhile in another browser) keep their relative order at the end.
 * `folders` (optional) is the new folder order.
 */
function reorder(data, items, folders) {
  if (!Array.isArray(items)) throw new v.HttpError(400, 'items must be a list');
  const byId = new Map(data.favorites.map((f) => [f.id, f]));
  const seen = new Set();
  const next = [];
  for (const it of items) {
    const f = byId.get(it?.id);
    if (!f || seen.has(f.id)) continue;
    seen.add(f.id);
    if (it.folder !== undefined) f.folder = folderName(it.folder);
    next.push(f);
  }
  for (const f of data.favorites) if (!seen.has(f.id)) next.push(f);
  data.favorites = next;
  if (folders !== undefined) setFolders(data, folders, false);
  normalize(data);
}

/**
 * Sets the folder list (create, reorder, delete). Favorites in a folder that is no longer listed
 * go back to "no folder" unless `keepUsed`.
 */
function setFolders(data, folders, keepUsed = false) {
  if (!Array.isArray(folders)) throw new v.HttpError(400, 'folders must be a list');
  const list = [];
  for (const raw of folders) {
    const n = folderName(raw);
    if (n && !list.some((o) => same(o, n))) list.push(n);
  }
  if (list.length > MAX_FOLDERS) throw new v.HttpError(400, `At most ${MAX_FOLDERS} folders`);
  data.favoriteFolders = list;
  if (!keepUsed) for (const f of data.favorites) if (f.folder && !list.some((o) => same(o, f.folder))) f.folder = '';
  normalize(data);
}

/** Renames a folder (or merges it into an existing one with that name). */
function renameFolder(data, from, to) {
  from = folderName(from, true);
  to = folderName(to, true);
  const i = (data.favoriteFolders || []).findIndex((o) => same(o, from));
  if (i < 0) throw new v.HttpError(404, `No folder named "${from}"`);
  const existing = data.favoriteFolders.findIndex((o, j) => j !== i && same(o, to));
  if (existing >= 0) {
    to = data.favoriteFolders[existing];
    data.favoriteFolders.splice(i, 1);
  } else data.favoriteFolders[i] = to;
  for (const f of data.favorites) if (f.folder && same(f.folder, from)) f.folder = to;
  normalize(data);
}

/** Optional names for the colors (a legend, e.g. red = "Emergency"): { red: 'Emergency', ... }. */
function colorNames(body) {
  const out = {};
  for (const c of COLORS) {
    const n = v.text(body?.[c], 30);
    if (n) out[c] = n;
  }
  return out;
}

module.exports = { COLORS, color, folderName, normalize, reorder, setFolders, renameFolder, colorNames };

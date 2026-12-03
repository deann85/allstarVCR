/**
 * The station's favorites (speed dial), shared by every page: the Favorites panel on the Dashboard
 * and the star next to a node elsewhere (connected nodes, Quick Connect, a net's details).
 *
 * Favorites keep the order the user gives them. Each may have a color tag and, optionally, a folder.
 */
import { reactive, watch } from 'vue';
import { api } from './api';
import { live } from './live';
import { attempt } from './toast';

export const favorites = reactive({ list: [], folders: [], colorNames: {}, loaded: false });

/** The color tags, in palette order. Hex values are fixed (not themed) so a color means the same everywhere. */
export const FAV_COLORS = [
  { key: 'red', name: 'Red', hex: '#ef4444' },
  { key: 'orange', name: 'Orange', hex: '#f97316' },
  { key: 'yellow', name: 'Yellow', hex: '#eab308' },
  { key: 'green', name: 'Green', hex: '#22c55e' },
  { key: 'teal', name: 'Teal', hex: '#14b8a6' },
  { key: 'blue', name: 'Blue', hex: '#3b82f6' },
  { key: 'purple', name: 'Purple', hex: '#a855f7' },
  { key: 'pink', name: 'Pink', hex: '#ec4899' },
  { key: 'gray', name: 'Gray', hex: '#9ca3af' },
];
export const colorHex = (key) => FAV_COLORS.find((c) => c.key === key)?.hex || '';
/** "Red" or the station's name for it ("Red · Emergency"). */
export const colorLabel = (key) => {
  const c = FAV_COLORS.find((x) => x.key === key);
  if (!c) return 'No color';
  const n = favorites.colorNames[key];
  return n ? `${c.name} · ${n}` : c.name;
};

let loading = null;
export function loadFavorites() {
  loading ||= Promise.all([api.get('/favorites'), api.get('/favorites/meta').catch(() => null)])
    .then(([l, meta]) => {
      favorites.list = l;
      if (meta) {
        favorites.folders = meta.folders || [];
        favorites.colorNames = meta.colorNames || {};
      }
      favorites.loaded = true;
    })
    .catch(() => {})
    .finally(() => (loading = null));
  return loading;
}
watch(() => live.rev.favorites, loadFavorites);

export const favoriteOf = (node) => favorites.list.find((f) => f.node === String(node));

/** Adds the node (label: up to 40 characters), or removes it if it is already a favorite. */
export async function toggleFavorite(node, label = '') {
  node = String(node);
  const f = favoriteOf(node);
  const r = f
    ? await attempt(() => api.del(`/favorites/${f.id}`), `Removed ${node} from favorites`)
    : await attempt(() => api.post('/favorites', { node, label: String(label || '').trim().slice(0, 40) }), `Added ${node} to favorites`);
  await loadFavorites();
  return r;
}

const apply = (r) => {
  if (r?.favorites) favorites.list = r.favorites;
  if (r?.folders) favorites.folders = r.folders;
  return r;
};

/**
 * Saves a new order. `items`: [{ id, folder }] in display order. The list changes at once on screen
 * (so a drag doesn't jump back), then the server's answer replaces it.
 */
export async function saveOrder(items, folders, msg = '') {
  const byId = new Map(favorites.list.map((f) => [f.id, f]));
  favorites.list = items.map((it) => ({ ...byId.get(it.id), folder: it.folder ?? byId.get(it.id)?.folder ?? '' })).filter((f) => f.id);
  if (folders) favorites.folders = folders;
  const r = await attempt(() => api.post('/favorites/order', { items, folders }), msg || undefined);
  if (r) apply(r);
  else await loadFavorites();
  return r;
}

export async function setFolders(folders, msg) {
  const r = await attempt(() => api.put('/favorites/folders', { folders }), msg);
  return apply(r) || (await loadFavorites(), null);
}

export async function renameFolder(from, to) {
  const r = await attempt(() => api.post('/favorites/folders/rename', { from, to }), `Folder renamed to "${to}"`);
  return apply(r) || (await loadFavorites(), null);
}

export async function updateFavorite(f, patch, msg) {
  const r = await attempt(() => api.put(`/favorites/${f.id}`, patch), msg);
  await loadFavorites();
  return r;
}

export async function setColorNames(names) {
  const r = await attempt(() => api.put('/favorites/colors', { names }), 'Color names saved');
  if (r) favorites.colorNames = r;
  return r;
}

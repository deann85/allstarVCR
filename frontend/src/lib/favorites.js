/**
 * The station's favorites (speed dial), shared by every page: the Favorites panel on the Dashboard
 * and the star next to a node elsewhere (connected nodes, Quick Connect, a net's details).
 */
import { reactive, watch } from 'vue';
import { api } from './api';
import { live } from './live';
import { attempt } from './toast';

export const favorites = reactive({ list: [], loaded: false });

let loading = null;
export function loadFavorites() {
  loading ||= api
    .get('/favorites')
    .then((l) => {
      favorites.list = l;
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

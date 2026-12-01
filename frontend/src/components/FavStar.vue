<script setup>
/** A star that adds a node to the favorites (speed dial), or removes it. */
import { computed, onMounted } from 'vue';
import { favorites, favoriteOf, loadFavorites, toggleFavorite } from '../lib/favorites';

const props = defineProps({
  node: { type: [String, Number], required: true },
  label: { type: String, default: '' }, // used when adding (e.g. the net's name or the callsign)
  size: { type: String, default: 'md' },
});
onMounted(() => favorites.loaded || loadFavorites());
const on = computed(() => Boolean(favoriteOf(props.node)));
let busy = false;
async function click() {
  if (busy) return;
  busy = true;
  try {
    await toggleFavorite(props.node, props.label);
  } finally {
    busy = false;
  }
}
</script>

<template>
  <button
    type="button"
    class="inline-flex shrink-0 items-center justify-center rounded leading-none transition hover:scale-110 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
    :class="[on ? 'text-amber-400' : 'text-zinc-500 hover:text-amber-300', size === 'lg' ? 'text-xl' : 'text-base']"
    :title="on ? `Remove ${node} from favorites` : `Add ${node} to favorites`"
    :aria-label="on ? `Remove ${node} from favorites` : `Add ${node} to favorites`"
    :aria-pressed="on"
    @click.stop="click"
  >
    {{ on ? '★' : '☆' }}
  </button>
</template>

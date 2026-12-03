<script setup>
/**
 * Favorites · Speed Dial (Dashboard). Favorites show in the order the user set (Organize), as cards
 * or a compact list. Color tags and folders are optional; with folders, favorites not in one come
 * first and each folder can be collapsed. Search and the color filter help with long lists.
 * View, collapsed folders and filter are remembered per browser.
 */
import { ref, reactive, computed, onMounted, watch } from 'vue';
import { api } from '../lib/api';
import { live } from '../lib/live';
import { attempt } from '../lib/toast';
import { favorites, loadFavorites, FAV_COLORS, colorLabel } from '../lib/favorites';
import FavCard from './FavCard.vue';
import FavOrganizer from './FavOrganizer.vue';

onMounted(loadFavorites);

const stored = (k, d) => {
  try {
    return JSON.parse(localStorage.getItem(k)) ?? d;
  } catch {
    return d;
  }
};
const keep = (k, v) => {
  try {
    localStorage.setItem(k, JSON.stringify(v));
  } catch {
    /* storage unavailable */
  }
};

const organizing = ref(false);
const view = ref(stored('fav-view', 'cards')); // 'cards' | 'list'
watch(view, (v) => keep('fav-view', v));
const collapsed = ref(new Set(stored('fav-collapsed', [])));
function toggleFolder(name) {
  const c = new Set(collapsed.value);
  c.has(name) ? c.delete(name) : c.add(name);
  collapsed.value = c;
  keep('fav-collapsed', [...c]);
}

// --- filter
const search = ref('');
const colorFilter = ref(stored('fav-color', ''));
watch(colorFilter, (v) => keep('fav-color', v));
const usedColors = computed(() => FAV_COLORS.filter((c) => favorites.list.some((f) => f.color === c.key)));
watch(usedColors, (u) => {
  if (colorFilter.value && !u.some((c) => c.key === colorFilter.value)) colorFilter.value = '';
});
const filtering = computed(() => Boolean(search.value.trim() || colorFilter.value));
function matches(f) {
  if (colorFilter.value && f.color !== colorFilter.value) return false;
  const q = search.value.trim().toLowerCase();
  if (!q) return true;
  const st = live.favStats[f.node] || {};
  return [f.node, f.label, f.folder, st.callsign, st.description, st.location].some((x) => String(x || '').toLowerCase().includes(q));
}

const groups = computed(() => {
  const list = favorites.list.filter(matches);
  const out = [{ folder: '', items: list.filter((f) => !f.folder) }];
  for (const name of favorites.folders) out.push({ folder: name, items: list.filter((f) => f.folder === name) });
  return out.filter((g) => g.items.length || (g.folder && !filtering.value));
});
const shown = computed(() => groups.value.reduce((n, g) => n + g.items.length, 0));
const isOpen = (g) => !g.folder || filtering.value || !collapsed.value.has(g.folder);

// --- add
const form = reactive({ node: '', label: '', folder: '' });
async function add() {
  const r = await attempt(() => api.post('/favorites', { ...form }), 'Favorite added');
  if (r) {
    form.node = '';
    form.label = '';
    loadFavorites();
  }
}
const gridCls = 'grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-6';
</script>

<template>
  <section class="panel p-4">
    <div class="panel-title">
      <span>Favorites · Speed Dial <span v-if="favorites.list.length" class="normal-case tracking-normal text-zinc-600">({{ favorites.list.length }})</span></span>
      <div v-if="!organizing" class="flex items-center gap-1 normal-case tracking-normal">
        <div class="flex overflow-hidden rounded-md border border-zinc-700" role="group" aria-label="View">
          <button class="px-2 py-0.5 text-xs" :class="view === 'cards' ? 'bg-zinc-700 text-zinc-100' : 'text-zinc-400 hover:bg-zinc-800'" :aria-pressed="view === 'cards'" title="Cards" @click="view = 'cards'">▦ Cards</button>
          <button class="px-2 py-0.5 text-xs" :class="view === 'list' ? 'bg-zinc-700 text-zinc-100' : 'text-zinc-400 hover:bg-zinc-800'" :aria-pressed="view === 'list'" title="Compact list" @click="view = 'list'">☰ List</button>
        </div>
        <button class="btn btn-ghost btn-xs" :disabled="!favorites.list.length" title="Move, sort, color and group your favorites" @click="organizing = true">⇅ Organize</button>
      </div>
    </div>

    <FavOrganizer v-if="organizing" @done="organizing = false" />

    <template v-else>
      <!-- search + color filter (only when there's something to filter) -->
      <div v-if="favorites.list.length > 6 || usedColors.length" class="mb-3 flex flex-wrap items-center gap-2">
        <input
          v-if="favorites.list.length > 6"
          v-model="search"
          type="search"
          class="input w-56 py-1 text-xs"
          placeholder="Find a favorite (node, name, call…)"
          aria-label="Find a favorite"
        />
        <div v-if="usedColors.length" class="flex flex-wrap items-center gap-1" role="group" aria-label="Show only one color">
          <button class="pill py-0.5" :class="!colorFilter ? 'pill-on' : 'pill-off'" :aria-pressed="!colorFilter" @click="colorFilter = ''">All</button>
          <button
            v-for="c in usedColors"
            :key="c.key"
            class="pill flex items-center gap-1 py-0.5"
            :class="colorFilter === c.key ? 'border-zinc-300 bg-zinc-700 text-zinc-100' : 'pill-off'"
            :title="`Show only ${colorLabel(c.key)}`"
            :aria-pressed="colorFilter === c.key"
            @click="colorFilter = colorFilter === c.key ? '' : c.key"
          >
            <i class="h-2.5 w-2.5 rounded-full" :style="{ background: c.hex }"></i>
            <span>{{ favorites.colorNames[c.key] || c.name }}</span>
          </button>
        </div>
        <span v-if="filtering" class="text-xs text-zinc-500">{{ shown }} of {{ favorites.list.length }}</span>
      </div>

      <div v-for="g in groups" :key="'g:' + g.folder" :class="g.folder ? 'mt-4' : ''">
        <button
          v-if="g.folder"
          type="button"
          class="mb-2 flex w-full items-center gap-2 border-b border-zinc-800 pb-1 text-left"
          :aria-expanded="isOpen(g)"
          @click="toggleFolder(g.folder)"
        >
          <span class="w-3 text-xs text-zinc-500">{{ isOpen(g) ? '▾' : '▸' }}</span>
          <span class="text-sm font-semibold text-zinc-200">{{ g.folder }}</span>
          <span class="text-xs text-zinc-600">{{ g.items.length }}</span>
          <span v-if="!isOpen(g)" class="ml-1 flex gap-0.5">
            <i v-for="c in [...new Set(g.items.map((f) => f.color).filter(Boolean))]" :key="c" class="h-2 w-2 rounded-full" :style="{ background: FAV_COLORS.find((x) => x.key === c)?.hex }"></i>
          </span>
          <span v-if="live.status?.connections?.some((c) => g.items.some((f) => f.node === c.node))" class="badge ml-auto bg-amber-500/20 text-amber-300">linked</span>
        </button>
        <template v-if="isOpen(g)">
          <p v-if="!g.items.length" class="mb-2 text-xs text-zinc-600">Empty. Use Organize to move favorites here.</p>
          <div v-else-if="view === 'cards'" :class="gridCls">
            <FavCard v-for="f in g.items" :key="f.id" :f="f" />
          </div>
          <div v-else class="flex flex-col gap-1">
            <FavCard v-for="f in g.items" :key="f.id" :f="f" compact />
          </div>
        </template>
      </div>
      <p v-if="filtering && !shown" class="py-3 text-sm text-zinc-500">No favorites match.</p>

      <form
        class="mt-3 flex flex-wrap items-end gap-2 rounded-lg border border-dashed border-zinc-700 p-3"
        @submit.prevent="add"
      >
        <div class="label w-full">Add favorite</div>
        <input v-model="form.node" class="input w-28 font-mono" inputmode="numeric" placeholder="Node #" aria-label="Node number" />
        <input v-model="form.label" class="input w-48 flex-1" placeholder="Label (e.g. WIN System)" maxlength="40" aria-label="Label" />
        <select v-if="favorites.folders.length" v-model="form.folder" class="input w-40" aria-label="Folder">
          <option value="">No folder</option>
          <option v-for="n in favorites.folders" :key="n" :value="n">{{ n }}</option>
        </select>
        <button class="btn btn-primary btn-xs h-9" :disabled="!/^\d{3,7}$/.test(form.node)">+ Add</button>
      </form>
      <p class="mt-3 text-[11px] text-zinc-600">
        Tip: click ✎ to rename, the dot to pick a color<template v-if="favorites.folders.length"> or folder</template>, and <b>Organize</b> to drag favorites into order, sort them or make folders.
        Click the ☆ next to a node (Connected Nodes, Quick Connect, or a net in the Net Guide) to add it here.
        <template v-if="!live.config?.amiMock">Online/keyed status from stats.allstarlink.org, refreshed every 2 minutes.</template>
      </p>
    </template>
  </section>
</template>

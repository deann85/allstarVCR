<script setup>
/**
 * Organize mode for the speed dial: drag favorites into order (mouse or touch, by the ⠿ handle),
 * or use ↑/↓; sort them; give them colors; optionally put them in folders.
 *
 * Everything is one list of rows. With folders, the rows are: a fixed "Not in a folder" header, its
 * favorites, then each folder's header and favorites. Moving a favorite past a header moves it into
 * that folder, so dragging between folders is the same as dragging within one.
 */
import { ref, computed, watch, onUnmounted, nextTick } from 'vue';
import { live } from '../lib/live';
import { attempt } from '../lib/toast';
import { api } from '../lib/api';
import {
  favorites,
  FAV_COLORS,
  colorHex,
  colorLabel,
  saveOrder,
  setFolders,
  renameFolder,
  updateFavorite,
  setColorNames,
  loadFavorites,
} from '../lib/favorites';
import FavMenu from './FavMenu.vue';

const emit = defineEmits(['done']);

function buildRows() {
  const out = [];
  const folders = favorites.folders;
  if (folders.length) out.push({ type: 'head', key: 'h:', folder: '', fixed: true });
  for (const f of favorites.list) if (!f.folder) out.push({ type: 'fav', key: f.id, f });
  for (const name of folders) {
    out.push({ type: 'head', key: 'h:' + name, folder: name });
    for (const f of favorites.list) if (f.folder === name) out.push({ type: 'fav', key: f.id, f });
  }
  return out;
}
const rows = ref(buildRows());
const dragging = ref(null); // key of the row being dragged
watch(
  () => [favorites.list, favorites.folders],
  () => {
    if (!dragging.value) rows.value = buildRows();
  },
  { deep: true }
);
const minIdx = computed(() => (favorites.folders.length ? 1 : 0));

/** Turns the rows back into { items, folders } and saves. */
function commit(list = rows.value, msg = '') {
  let folder = '';
  const items = [];
  const folders = [];
  for (const r of list) {
    if (r.type === 'head') {
      folder = r.folder;
      if (folder) folders.push(folder);
    } else items.push({ id: r.f.id, folder });
  }
  return saveOrder(items, folders, msg);
}

function moveRow(i, delta) {
  const j = i + delta;
  if (j < minIdx.value || j >= rows.value.length) return;
  const list = [...rows.value];
  const [r] = list.splice(i, 1);
  list.splice(j, 0, r);
  rows.value = list;
  commit(list);
  nextTick(() => document.querySelector(`[data-move="${r.key}:${delta}"]`)?.focus());
}
// --- drag (pointer events: works with mouse, pen and touch)
let dragFrom = -1;
let lastY = 0;
let scroller = 0;
function onDown(e, i) {
  if (e.button !== undefined && e.button !== 0) return;
  e.preventDefault();
  e.currentTarget.setPointerCapture?.(e.pointerId);
  dragging.value = rows.value[i].key;
  dragFrom = i;
  lastY = e.clientY;
  scroller = requestAnimationFrame(autoScroll);
}
function onMove(e) {
  if (!dragging.value) return;
  lastY = e.clientY;
  overAt(e.clientX, e.clientY);
}
function overAt(x, y) {
  const el = document.elementFromPoint(x, y)?.closest('[data-org-row]');
  if (!el) return;
  let to = Number(el.dataset.orgRow);
  const from = rows.value.findIndex((r) => r.key === dragging.value);
  if (to === from || from < 0) return;
  to = Math.max(minIdx.value, to);
  const list = [...rows.value];
  const [r] = list.splice(from, 1);
  list.splice(to, 0, r);
  rows.value = list;
}
function autoScroll() {
  if (!dragging.value) return;
  const edge = 70;
  const h = window.innerHeight;
  const dy = lastY < edge ? -(edge - lastY) / 4 : lastY > h - edge ? (lastY - (h - edge)) / 4 : 0;
  if (dy) window.scrollBy(0, dy);
  scroller = requestAnimationFrame(autoScroll);
}
function onUp() {
  if (!dragging.value) return;
  const moved = rows.value.findIndex((r) => r.key === dragging.value) !== dragFrom;
  dragging.value = null;
  cancelAnimationFrame(scroller);
  if (moved) commit();
}
onUnmounted(() => cancelAnimationFrame(scroller));

// --- sorting (within each folder; folders keep their place)
const SORTS = {
  node: { label: 'Node number', key: (f) => Number(f.node) },
  name: { label: 'Name A–Z', key: (f) => (f.label || live.favStats[f.node]?.callsign || '~' + f.node).toLowerCase() },
  color: { label: 'Color', key: (f) => { const i = FAV_COLORS.findIndex((c) => c.key === f.color); return i < 0 ? 99 : i; } },
  online: { label: 'Online first', key: (f) => { const s = live.favStats[f.node] || {}; return s.online === true ? 0 : s.online === false ? 2 : 1; } },
  newest: { label: 'Newest added first', key: (f) => -Date.parse(f.createdAt || 0) || 0 },
  oldest: { label: 'Oldest added first', key: (f) => Date.parse(f.createdAt || 0) || 0 },
};
const sortBy = ref('');
function applySort(k) {
  sortBy.value = '';
  const s = SORTS[k];
  if (!s) return;
  const cmp = (a, b) => {
    const x = s.key(a.f);
    const y = s.key(b.f);
    return x < y ? -1 : x > y ? 1 : Number(a.f.node) - Number(b.f.node);
  };
  const out = [];
  let group = [];
  const flush = () => {
    out.push(...group.sort(cmp));
    group = [];
  };
  for (const r of rows.value) {
    if (r.type === 'head') {
      flush();
      out.push(r);
    } else group.push(r);
  }
  flush();
  rows.value = out;
  commit(out, `Sorted by ${s.label.toLowerCase()}`);
}
function sortFoldersAZ() {
  setFolders([...favorites.folders].sort((a, b) => a.localeCompare(b)), 'Folders sorted A–Z');
}

// --- folders
const newFolder = ref('');
async function addFolder() {
  const n = newFolder.value.trim();
  if (!n) return;
  if (favorites.folders.some((o) => o.toLowerCase() === n.toLowerCase())) {
    newFolder.value = '';
    return;
  }
  if (await setFolders([...favorites.folders, n], `Folder "${n}" added: drag favorites into it`)) newFolder.value = '';
}
function moveFolder(name, delta) {
  const list = [...favorites.folders];
  const i = list.indexOf(name);
  const j = i + delta;
  if (i < 0 || j < 0 || j >= list.length) return;
  [list[i], list[j]] = [list[j], list[i]];
  setFolders(list);
}
function deleteFolder(name) {
  const n = favorites.list.filter((f) => f.folder === name).length;
  if (n && !confirm(`Delete the folder "${name}"? Its ${n} favorite${n === 1 ? '' : 's'} stay, just not in a folder.`)) return;
  setFolders(
    favorites.folders.filter((o) => o !== name),
    `Folder "${name}" deleted`
  );
}
function onRenameFolder(from, e) {
  const to = e.target.value.trim();
  if (!to || to === from) {
    e.target.value = from;
    return;
  }
  renameFolder(from, to);
}
const count = (name) => favorites.list.filter((f) => (f.folder || '') === name).length;

// --- per-favorite
const menuFor = ref(null);
const remove = async (f) => {
  if (await attempt(() => api.del(`/favorites/${f.id}`), `Removed ${f.node}`)) loadFavorites();
};
const rename = (f, value) => {
  const label = String(value ?? '').trim().slice(0, 40);
  if (label !== (f.label || '')) updateFavorite(f, { label });
};
function setFolderOf(i, folder) {
  const list = [...rows.value];
  const [r] = list.splice(i, 1);
  // to the end of that folder's group
  let at = list.length;
  const h = list.findIndex((x) => x.type === 'head' && x.folder === folder);
  if (h >= 0) {
    at = h + 1;
    while (at < list.length && list[at].type === 'fav') at++;
  }
  list.splice(at, 0, r);
  rows.value = list;
  commit(list, folder ? `Moved ${r.f.node} to "${folder}"` : `${r.f.node} is no longer in a folder`);
}

// --- color names (a legend)
const showNames = ref(false);
const names = ref({});
watch(showNames, (on) => on && (names.value = { ...favorites.colorNames }));
const saveNames = () => setColorNames(names.value);
</script>

<template>
  <div @pointermove="onMove" @pointerup="onUp" @pointercancel="onUp">
    <!-- toolbar -->
    <div class="mb-3 flex flex-wrap items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-950/60 p-2">
      <select v-model="sortBy" class="input w-auto py-1 text-xs" aria-label="Sort favorites" @change="applySort(sortBy)">
        <option value="">Sort by…</option>
        <option v-for="(s, k) in SORTS" :key="k" :value="k">{{ s.label }}</option>
      </select>
      <button v-if="favorites.folders.length > 1" class="btn btn-xs" @click="sortFoldersAZ">Folders A–Z</button>
      <form class="flex items-center gap-1" @submit.prevent="addFolder">
        <input v-model="newFolder" class="input w-40 py-1 text-xs" maxlength="40" placeholder="New folder name" aria-label="New folder name" />
        <button class="btn btn-xs" :disabled="!newFolder.trim()">+ Folder</button>
      </form>
      <button class="btn btn-xs" :aria-expanded="showNames" @click="showNames = !showNames">Name colors</button>
      <button class="btn btn-xs btn-primary ml-auto" @click="emit('done')">Done</button>
    </div>

    <div v-if="showNames" class="mb-3 rounded-lg border border-zinc-800 bg-zinc-950/60 p-3">
      <p class="mb-2 text-xs text-zinc-500">Give colors a meaning (optional), e.g. red = “Emergency”, blue = “Weekly nets”. Shown when you hover a color and in the color filter.</p>
      <form class="grid gap-2 sm:grid-cols-2 lg:grid-cols-3" @submit.prevent="saveNames">
        <label v-for="c in FAV_COLORS" :key="c.key" class="flex items-center gap-2">
          <span class="h-4 w-4 shrink-0 rounded-full" :style="{ background: c.hex }"></span>
          <span class="w-14 shrink-0 text-xs text-zinc-400">{{ c.name }}</span>
          <input v-model="names[c.key]" class="input py-1 text-xs" maxlength="30" placeholder="(no name)" />
        </label>
        <div class="flex items-end sm:col-span-2 lg:col-span-3"><button class="btn btn-xs btn-primary">Save color names</button></div>
      </form>
    </div>

    <p class="mb-2 text-[11px] text-zinc-500">
      Drag a favorite by <b>⠿</b> (or use ↑ ↓) to move it<template v-if="favorites.folders.length">; drag it under another folder's heading to move it there</template>. Click the dot to pick a color.
      <template v-if="!favorites.folders.length">Folders are optional: add one above if you'd like to group favorites.</template>
    </p>

    <ol class="flex flex-col gap-1" :class="dragging ? 'select-none' : ''">
      <li
        v-for="(r, i) in rows"
        :key="r.key"
        :data-org-row="i"
        class="relative"
      >
        <!-- folder heading -->
        <div v-if="r.type === 'head'" class="mt-2 flex items-center gap-2 border-b border-zinc-700 px-1 pb-1">
          <span v-if="r.fixed" class="text-xs font-semibold uppercase tracking-wider text-zinc-500">Not in a folder</span>
          <input
            v-else
            :value="r.folder"
            class="input w-48 border-transparent bg-transparent px-1 py-0.5 text-sm font-semibold text-zinc-100 hover:border-zinc-700"
            maxlength="40"
            :aria-label="`Folder name ${r.folder}`"
            title="Click to rename"
            @change="onRenameFolder(r.folder, $event)"
            @keydown.enter="$event.target.blur()"
          />
          <span class="text-xs text-zinc-600">{{ count(r.folder) }}</span>
          <template v-if="!r.fixed">
            <span class="ml-auto"></span>
            <button class="btn btn-ghost btn-xs px-1.5" :disabled="favorites.folders.indexOf(r.folder) === 0" :aria-label="`Move folder ${r.folder} up`" title="Move folder up" @click="moveFolder(r.folder, -1)">▲</button>
            <button class="btn btn-ghost btn-xs px-1.5" :disabled="favorites.folders.indexOf(r.folder) === favorites.folders.length - 1" :aria-label="`Move folder ${r.folder} down`" title="Move folder down" @click="moveFolder(r.folder, 1)">▼</button>
            <button class="btn btn-ghost btn-xs px-1.5 text-red-400" :aria-label="`Delete folder ${r.folder}`" title="Delete folder (keeps its favorites)" @click="deleteFolder(r.folder)">Delete</button>
          </template>
        </div>

        <!-- favorite -->
        <div
          v-else
          class="flex flex-wrap items-center gap-2 rounded-md border bg-zinc-950/80 py-1 pl-1 pr-1.5 sm:flex-nowrap"
          :class="dragging === r.key ? 'border-amber-400 bg-amber-500/10 shadow-lg' : 'border-zinc-800'"
          :style="colorHex(r.f.color) ? { boxShadow: `inset 4px 0 0 ${colorHex(r.f.color)}` } : null"
        >
          <span
            class="cursor-grab touch-none select-none px-2 py-1 text-lg leading-none text-zinc-500 hover:text-zinc-200 active:cursor-grabbing"
            title="Drag to move"
            aria-hidden="true"
            @pointerdown="onDown($event, i)"
          >
            ⠿
          </span>
          <div class="flex flex-col">
            <button class="px-1 text-[10px] leading-none text-zinc-500 hover:text-zinc-100 disabled:opacity-30" :data-move="`${r.key}:-1`" :disabled="i <= minIdx" :aria-label="`Move ${r.f.node} up`" title="Move up" @click="moveRow(i, -1)">▲</button>
            <button class="px-1 text-[10px] leading-none text-zinc-500 hover:text-zinc-100 disabled:opacity-30" :data-move="`${r.key}:1`" :disabled="i >= rows.length - 1" :aria-label="`Move ${r.f.node} down`" title="Move down" @click="moveRow(i, 1)">▼</button>
          </div>
          <div class="relative">
            <button
              type="button"
              class="h-5 w-5 rounded-full border border-zinc-600"
              :style="colorHex(r.f.color) ? { background: colorHex(r.f.color), borderColor: colorHex(r.f.color) } : null"
              :title="`Color: ${colorLabel(r.f.color)}`"
              :aria-label="`Color for node ${r.f.node}: ${colorLabel(r.f.color)}`"
              @click="menuFor = menuFor === r.key ? null : r.key"
            ></button>
            <FavMenu v-if="menuFor === r.key" :f="r.f" at="left-0 top-7" @close="menuFor = null" />
          </div>
          <span class="w-16 shrink-0 font-mono text-sm font-bold text-zinc-100">{{ r.f.node }}</span>
          <input
            :value="r.f.label"
            class="input min-w-0 flex-1 px-2 py-1 text-xs"
            maxlength="40"
            :placeholder="live.favStats[r.f.node]?.callsign || 'Name'"
            :aria-label="`Name for node ${r.f.node}`"
            @change="rename(r.f, $event.target.value)"
            @keydown.enter="$event.target.blur()"
          />
          <select
            v-if="favorites.folders.length"
            class="input w-36 py-1 text-xs"
            :value="r.f.folder || ''"
            :aria-label="`Folder for ${r.f.node}`"
            @change="setFolderOf(i, $event.target.value)"
          >
            <option value="">No folder</option>
            <option v-for="n in favorites.folders" :key="n" :value="n">{{ n }}</option>
          </select>
          <button class="btn btn-xs btn-danger px-2" :aria-label="`Remove ${r.f.node} from favorites`" title="Remove from favorites" @click="remove(r.f)">✕</button>
        </div>
      </li>
      <li v-if="!favorites.list.length" class="p-3 text-sm text-zinc-500">No favorites yet.</li>
    </ol>
  </div>
</template>

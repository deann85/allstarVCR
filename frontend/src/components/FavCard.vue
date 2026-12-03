<script setup>
/**
 * One favorite on the speed dial: a card, or a one-line row (`compact`). The color dot opens a small
 * menu to pick the color tag and, when the station uses folders, the folder.
 */
import { ref, computed, nextTick } from 'vue';
import { live } from '../lib/live';
import { nodeActions } from '../lib/node-actions';
import { colorHex, colorLabel, updateFavorite } from '../lib/favorites';
import FavMenu from './FavMenu.vue';

const props = defineProps({
  f: { type: Object, required: true },
  compact: Boolean,
});

const st = computed(() => live.favStats[props.f.node] || {});
const link = computed(() => (live.status?.connections || []).find((c) => c.node === props.f.node));
const keyed = computed(() => Boolean(link.value?.keyed || st.value.keyed));
const hex = computed(() => colorHex(props.f.color));
const name = computed(() => props.f.label || st.value.callsign || 'Node ' + props.f.node);

const menu = ref(false);

// --- rename in place (Enter saves, Esc cancels; empty = the node's callsign)
const renaming = ref(false);
const draft = ref('');
const renameInput = ref(null);
async function startRename() {
  menu.value = false;
  renaming.value = true;
  draft.value = props.f.label || '';
  await nextTick();
  renameInput.value?.focus();
  renameInput.value?.select();
}
async function saveRename() {
  const label = draft.value.trim().slice(0, 40);
  if (label !== (props.f.label || '')) {
    const r = await updateFavorite(props.f, { label }, label ? `Renamed ${props.f.node} to "${label}"` : `Name cleared for ${props.f.node}`);
    if (!r) return;
  }
  renaming.value = false;
}

</script>

<template>
  <!-- one-line row -->
  <div
    v-if="compact"
    class="relative flex items-center gap-2 rounded-md border bg-zinc-950/70 py-1.5 pl-3 pr-1.5 transition"
    :class="keyed ? 'border-red-500/80' : link ? 'border-amber-500/70' : 'border-zinc-800'"
    :style="hex ? { boxShadow: `inset 4px 0 0 ${hex}` } : null"
  >
    <span
      class="h-2 w-2 shrink-0 rounded-full"
      :class="st.online === true ? 'bg-emerald-400' : st.online === false ? 'bg-zinc-600' : 'bg-zinc-800'"
      :title="st.private ? 'private' : st.online === true ? 'online' : st.online === false ? 'offline' : 'status unknown'"
    ></span>
    <span class="w-16 shrink-0 font-mono text-sm font-bold text-zinc-100">{{ f.node }}</span>
    <form v-if="renaming" class="flex min-w-0 flex-1 items-center gap-1" @submit.prevent="saveRename">
      <input ref="renameInput" v-model="draft" class="input min-w-0 flex-1 px-2 py-0.5 text-xs" maxlength="40" :placeholder="st.callsign || 'Name'" :aria-label="`Name for node ${f.node}`" @keydown.esc.prevent="renaming = false" />
      <button type="submit" class="btn btn-xs btn-primary px-2" title="Save (Enter)" :aria-label="`Save name for node ${f.node}`">✓</button>
    </form>
    <button v-else type="button" class="min-w-0 flex-1 truncate text-left text-sm text-amber-300 hover:underline" :title="`Rename ${f.node}`" @click="startRename">
      {{ name }}
      <span class="text-xs text-zinc-500">{{ st.description || st.location }}</span>
    </button>
    <span v-if="keyed" class="badge animate-pulse bg-red-600 text-white">keyed</span>
    <span v-else-if="link" class="badge bg-amber-500/20 text-amber-300">{{ link.mode }}</span>
    <button type="button" class="h-5 w-5 shrink-0 rounded-full border border-zinc-600" :style="hex ? { background: hex, borderColor: hex } : null" :title="`Color: ${colorLabel(f.color)} (click to change)`" :aria-label="`Color and folder for node ${f.node}`" @click="menu = !menu"></button>
    <button class="btn btn-xs btn-green px-2" title="Connect (transceive)" @click="nodeActions.connect(f.node, 'transceive')">Connect</button>
    <button class="btn btn-xs btn-sky px-2" title="Monitor only" @click="nodeActions.connect(f.node, 'monitor')">Mon</button>
    <button class="btn btn-xs px-2" :disabled="!link" title="Disconnect" @click="nodeActions.disconnect(f.node)">Drop</button>
    <FavMenu v-if="menu" :f="f" at="right-2 top-full mt-1" @close="menu = false" />
  </div>

  <!-- card -->
  <div
    v-else
    class="relative flex flex-col gap-2 rounded-lg border bg-zinc-950/70 p-3 transition"
    :class="keyed ? 'border-red-500/80 shadow-glow-red' : link ? 'border-amber-500/70 shadow-glow-amber' : 'border-zinc-800'"
    :style="hex ? { boxShadow: `inset 0 4px 0 ${hex}` } : null"
  >
    <div class="flex items-start justify-between gap-2">
      <div class="min-w-0">
        <div class="flex items-center gap-2">
          <span class="font-mono text-xl font-bold tracking-wider text-zinc-100">{{ f.node }}</span>
          <button
            type="button"
            class="h-4 w-4 shrink-0 rounded-full border border-zinc-600 transition hover:scale-110 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
            :style="hex ? { background: hex, borderColor: hex } : null"
            :title="`Color: ${colorLabel(f.color)} (click to change)`"
            :aria-label="`Color and folder for node ${f.node}`"
            @click="menu = !menu"
          ></button>
        </div>
        <form v-if="renaming" class="mt-1 flex items-center gap-1" @submit.prevent="saveRename">
          <input ref="renameInput" v-model="draft" class="input min-w-0 flex-1 px-2 py-1 text-xs" maxlength="40" :placeholder="st.callsign || 'Name'" :aria-label="`Name for node ${f.node}`" @keydown.esc.prevent="renaming = false" />
          <button type="submit" class="btn btn-xs btn-primary px-2" :aria-label="`Save name for node ${f.node}`" title="Save (Enter)">✓</button>
          <button type="button" class="btn btn-xs px-2" :aria-label="`Cancel renaming node ${f.node}`" title="Cancel (Esc)" @click="renaming = false">✕</button>
        </form>
        <div v-else class="flex min-w-0 items-center gap-1">
          <span class="truncate text-sm font-medium text-amber-300">{{ name }}</span>
          <button
            type="button"
            class="shrink-0 rounded px-1 text-xs leading-none text-zinc-500 transition hover:text-amber-300 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
            :title="`Rename ${f.node}`"
            :aria-label="`Rename node ${f.node}`"
            @click="startRename"
          >
            ✎
          </button>
        </div>
      </div>
      <div class="flex shrink-0 flex-col items-end gap-1">
        <span v-if="st.private" class="badge bg-zinc-800 text-zinc-500">private</span>
        <span v-else-if="st.online === true" class="badge bg-emerald-500/15 text-emerald-400"><i class="h-1.5 w-1.5 rounded-full bg-emerald-400"></i>online</span>
        <span v-else-if="st.online === false" class="badge bg-zinc-800 text-zinc-500">offline</span>
        <span v-else class="badge bg-zinc-800 text-zinc-600">—</span>
        <span v-if="keyed" class="badge animate-pulse bg-red-600 text-white">keyed</span>
        <span v-if="link" class="badge bg-amber-500/20 text-amber-300">{{ link.mode }}</span>
      </div>
    </div>
    <div class="truncate text-xs text-zinc-500" :title="st.description">
      <span class="font-mono text-zinc-400">{{ st.callsign }}</span>
      {{ st.description || st.location }}
      <span v-if="st.links" class="text-zinc-600"> · {{ st.links }} links</span>
    </div>
    <div class="mt-auto grid grid-cols-3 gap-1">
      <button class="btn btn-xs btn-green" title="Connect (transceive)" @click="nodeActions.connect(f.node, 'transceive')">Connect</button>
      <button class="btn btn-xs btn-sky" title="Monitor only" @click="nodeActions.connect(f.node, 'monitor')">Monitor</button>
      <button class="btn btn-xs" :disabled="!link" title="Disconnect" @click="nodeActions.disconnect(f.node)">Drop</button>
    </div>
    <FavMenu v-if="menu" :f="f" at="left-2 top-10" @close="menu = false" />
  </div>
</template>

<script setup>
/**
 * Inline room picker for the Digital voice schedule form: hamVCR's lists of Fusion rooms, P25/NXDN
 * and D-STAR reflectors, M17 reflectors and DMR talkgroups (BrandMeister, TGIF), with search.
 * Emits pick(row) with { id, name, desc, host, port }. Needs hamVCR 0.1.6+.
 */
import { ref, computed, watch } from 'vue';
import { api } from '../lib/api';

const props = defineProps({ mode: { type: String, required: true } });
const emit = defineEmits(['pick', 'close']);

const TABS = {
  DMR: [['DMR-BM', 'BrandMeister'], ['DMR-TGIF', 'TGIF']],
  YSF: [['YSF', 'Fusion rooms']],
  P25: [['P25', 'P25 reflectors']],
  NXDN: [['NXDN', 'NXDN reflectors']],
  DSTAR: [['DSTAR', 'D-STAR reflectors']],
  M17: [['M17', 'M17 reflectors']],
};
const SHOW = 200;
const tabs = computed(() => TABS[props.mode] || []);
const list = ref('');
const data = ref(null);
const error = ref('');
const q = ref('');
const cache = new Map();

async function load(k) {
  list.value = k;
  data.value = null;
  error.value = '';
  try {
    if (!cache.has(k)) cache.set(k, api.get(`/addons/hamvcr/rooms?list=${encodeURIComponent(k)}`));
    const d = await cache.get(k);
    if (list.value === k) data.value = d;
  } catch (e) {
    cache.delete(k);
    if (list.value === k) error.value = e.message;
  }
}
watch(
  () => props.mode,
  () => {
    q.value = '';
    if (tabs.value.length) load(tabs.value[0][0]);
  },
  { immediate: true }
);

const hits = computed(() => {
  const items = data.value?.items || [];
  const s = q.value.trim().toLowerCase();
  return s ? items.filter((r) => `${r.name} ${r.desc} ${r.host}`.toLowerCase().includes(s)) : items;
});
const updated = computed(() => (data.value?.updated ? new Date(data.value.updated).toLocaleDateString() : ''));
</script>

<template>
  <div class="rounded-lg border border-zinc-700 bg-zinc-950/70 p-3">
    <div class="flex flex-wrap items-center gap-2">
      <button
        v-for="[k, label] in tabs.length > 1 ? tabs : []"
        :key="k"
        type="button"
        class="pill"
        :class="list === k ? 'pill-on' : 'pill-off'"
        @click="load(k)"
      >
        {{ label }}
      </button>
      <input v-model="q" type="search" class="input min-w-[10rem] flex-1 py-1.5 text-sm" placeholder="Search name, number or description" aria-label="Search rooms" />
      <span v-if="data" class="font-mono text-xs text-zinc-500">{{ hits.length.toLocaleString() }} / {{ data.items.length.toLocaleString() }}</span>
      <button type="button" class="btn btn-ghost btn-xs" @click="emit('close')">Close</button>
    </div>

    <p v-if="error" class="mt-2 text-sm text-red-300">{{ error }}</p>
    <p v-else-if="!data" class="mt-2 text-sm text-zinc-500">Loading the list from hamVCR…</p>
    <template v-else>
      <p v-if="data.note" class="mt-2 text-xs text-amber-300">{{ data.note }}</p>
      <ul class="mt-2 max-h-72 divide-y divide-zinc-800 overflow-y-auto rounded-md border border-zinc-800" role="list">
        <li v-for="r in hits.slice(0, SHOW)" :key="r.id">
          <button type="button" class="flex w-full items-baseline gap-3 px-3 py-1.5 text-left text-sm hover:bg-amber-500/10 focus:bg-amber-500/10 focus:outline-none" @click="emit('pick', r)">
            <span class="w-28 shrink-0 font-mono font-semibold text-amber-300">{{ r.name }}</span>
            <span class="min-w-0 flex-1 truncate text-zinc-300">{{ r.desc }}</span>
            <span v-if="r.host" class="hidden shrink-0 font-mono text-xs text-zinc-500 sm:inline">{{ r.host }}{{ r.port ? ':' + r.port : '' }}</span>
          </button>
        </li>
        <li v-if="hits.length > SHOW" class="px-3 py-2 text-xs text-zinc-500">{{ (hits.length - SHOW).toLocaleString() }} more: type to narrow the list.</li>
        <li v-if="!hits.length" class="px-3 py-2 text-xs text-zinc-500">Nothing matches.</li>
      </ul>
      <p class="mt-1 text-[11px] text-zinc-500">From hamVCR{{ updated ? `, updated ${updated}` : '' }}.</p>
    </template>
  </div>
</template>

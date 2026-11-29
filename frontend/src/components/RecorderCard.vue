<script setup>
import { ref, computed, onMounted } from 'vue';
import { api } from '../lib/api';
import { live } from '../lib/live';
import { attempt } from '../lib/toast';
import { fmtDuration } from '../lib/ct';
import { useRecordings, elapsed } from '../lib/recordings';

const { recordings, now, load } = useRecordings();
const active = computed(() => recordings.value.filter((r) => r.status === 'recording'));
const label = ref('');
const maxMinutes = ref(180);
const busy = ref(false);
// Default length limit comes from Settings (Recorder).
onMounted(async () => {
  const m = (await api.get('/settings').catch(() => null))?.values?.recorder?.maxMinutes;
  if (m) maxMinutes.value = m;
});
const lengthOptions = computed(() => [...new Set([30, 60, 90, 120, 180, 240, maxMinutes.value])].sort((a, b) => a - b));

async function start() {
  busy.value = true;
  const r = await attempt(() => api.post('/recordings/start', { label: label.value, maxMinutes: maxMinutes.value }), 'Recording started');
  busy.value = false;
  if (r) {
    label.value = '';
    load();
  }
}
async function stop(rec) {
  busy.value = true;
  await attempt(() => api.post(`/recordings/${rec.id}/stop`), 'Recording saved');
  busy.value = false;
  load();
}
</script>

<template>
  <section class="panel p-4" :class="active.length && 'border-red-600/70 shadow-glow-red'">
    <div class="panel-title">
      <span>Net Recorder</span>
      <router-link to="/recordings" class="normal-case tracking-normal text-amber-400 hover:underline">Recordings →</router-link>
    </div>

    <div v-for="r in active" :key="r.id" class="mb-3 flex items-center gap-3 rounded-lg border border-red-700/60 bg-red-950/30 px-3 py-2">
      <span class="h-3 w-3 shrink-0 animate-pulse rounded-full bg-red-500"></span>
      <div class="min-w-0 flex-1">
        <div class="truncate text-sm font-semibold text-red-200">{{ r.label }}</div>
        <div class="font-mono text-xs text-red-300/80">
          REC {{ fmtDuration(elapsed(r, now)) }} · {{ r.talkers.length }} transmissions · stops by itself after {{ r.maxMinutes }} min<template
            v-if="r.targetNode"
          > or if node {{ r.targetNode }} drops</template>
        </div>
      </div>
      <button class="btn btn-danger btn-xs" :disabled="busy" @click="stop(r)">■ Stop</button>
    </div>

    <form class="flex flex-wrap items-center gap-2" @submit.prevent="start">
      <input v-model="label" class="input min-w-[10rem] flex-1 py-1.5" placeholder="Label (e.g. Tuesday Tech Net)" maxlength="80" />
      <select v-model.number="maxMinutes" class="input w-auto py-1.5" aria-label="Maximum length" title="Safety limit: stops automatically after this long">
        <option v-for="m in lengthOptions" :key="m" :value="m">max {{ m }} min</option>
      </select>
      <button class="btn border-red-700 bg-red-700 text-white hover:bg-red-600" :disabled="busy || !live.status?.amiConnected">● Record</button>
    </form>
    <p class="mt-2 text-[11px] text-zinc-500">
      Records only while running, listen-only: it captures what node {{ live.config?.localNode }} hears and transmits, and never keys the transmitter.
    </p>
  </section>
</template>

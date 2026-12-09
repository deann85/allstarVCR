<script setup>
/**
 * The Dashboard's weather card: current conditions (the station's own weather station when one is
 * set up and reporting, otherwise the National Weather Service), any alert, and the next two
 * forecast periods. Settings → Weather turns it off.
 */
import { ref, computed, onMounted, onUnmounted } from 'vue';
import { api } from '../lib/api';

const on = ref(false);
const w = ref(null);
const error = ref('');
let timer = null;

async function load() {
  const r = await api.get('/weather').catch(() => null);
  if (!r) return;
  w.value = r.weather;
  error.value = r.error || '';
}
onMounted(async () => {
  const s = await api.get('/settings').catch(() => null);
  on.value = s?.values?.weather?.card !== false;
  if (!on.value) return;
  load();
  timer = setInterval(load, 5 * 60e3);
});
onUnmounted(() => clearInterval(timer));

const now = computed(() => w.value?.now || null);
const temp = computed(() => now.value?.tempF ?? w.value?.forecast?.[0]?.temp ?? null);
const sky = computed(() => now.value?.text || w.value?.forecast?.[0]?.short || '');
const source = computed(() => (now.value?.own ? now.value.station : now.value?.station ? `NWS · ${now.value.station}` : 'NWS'));
</script>

<template>
  <section v-if="on" class="panel p-4">
    <div class="panel-title">
      <span>Weather</span>
      <span v-if="w?.place" class="truncate normal-case tracking-normal text-zinc-500">{{ w.place }}</span>
    </div>
    <template v-if="w">
      <div v-if="w.alerts?.length" class="mb-3 rounded-md border border-red-700/60 bg-red-950/30 px-3 py-2 text-sm text-red-200">
        ⚠ {{ w.alerts[0].event }}<span v-if="w.alerts.length > 1" class="text-red-300/70"> +{{ w.alerts.length - 1 }} more</span>
      </div>
      <div class="flex items-baseline gap-3">
        <div class="text-4xl font-semibold text-zinc-100">{{ temp ?? '--' }}<span class="text-xl text-zinc-400">°F</span></div>
        <div class="min-w-0 text-sm text-zinc-300">
          <div class="truncate">{{ sky }}</div>
          <div v-if="now?.feelsF != null && now.feelsF !== now.tempF" class="text-xs text-zinc-500">Feels {{ now.feelsF }}°</div>
        </div>
      </div>
      <div v-if="now" class="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 text-xs text-zinc-400">
        <span v-if="now.windMph != null" class="col-span-2">Wind {{ now.windDir }} {{ now.windMph }} mph<template v-if="now.gustMph"> · gusts {{ now.gustMph }}</template></span>
        <span v-if="now.humidity != null">Humidity {{ now.humidity }}%</span>
        <span v-if="now.rainTodayIn != null">Rain today {{ now.rainTodayIn.toFixed(2) }}″</span>
        <span v-if="now.pressureInHg != null">{{ now.pressureInHg.toFixed(2) }} inHg</span>
      </div>
      <div v-if="w.forecast?.length" class="mt-3 grid grid-cols-2 gap-2">
        <div v-for="p in w.forecast.slice(0, 2)" :key="p.name" class="rounded-md border border-zinc-800 px-2 py-1.5">
          <div class="text-xs text-zinc-500">{{ p.name }}</div>
          <div class="text-sm text-zinc-200">
            <span :class="p.isDay ? 'text-amber-300' : 'text-sky-300'">{{ p.temp }}°</span> <span class="text-xs text-zinc-400">{{ p.short }}</span>
          </div>
          <div v-if="p.rain" class="text-xs text-sky-400">{{ p.rain }}% rain</div>
        </div>
      </div>
      <div class="mt-2 text-[11px] text-zinc-600">Now: {{ source }}</div>
    </template>
    <p v-else-if="error" class="text-sm text-zinc-400">
      {{ error }}<template v-if="/Map page/.test(error)">: <router-link to="/map" class="text-amber-400 hover:underline">Map</router-link></template>. (Settings → Weather hides this card.)
    </p>
    <p v-else class="text-sm text-zinc-500">Loading the weather…</p>
  </section>
</template>

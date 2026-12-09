<script setup>
/**
 * Settings → Weather: the Dashboard's weather card, and a weather station of your own (console
 * upload or APRS) whose readings replace the NWS conditions on the card and the weather picture.
 */
import { ref, onMounted } from 'vue';
import { api } from '../lib/api';
import { attempt } from '../lib/toast';
import WeatherStation from '../components/WeatherStation.vue';
import AprsPresence from '../components/AprsPresence.vue';

const card = ref(null);
onMounted(async () => {
  const s = await api.get('/settings').catch(() => null);
  card.value = s?.values?.weather?.card !== false;
});
async function saveCard(on) {
  const r = await attempt(() => api.put('/settings', { weather: { card: on } }), on ? 'The weather card is on the Dashboard' : 'Weather card hidden');
  if (!r) card.value = !on;
}
</script>

<template>
  <div class="space-y-4">
    <section class="panel space-y-3 p-4">
      <div>
        <h2 class="font-semibold text-zinc-100">Weather</h2>
        <p class="mt-1 max-w-3xl text-xs text-zinc-400">
          The weather comes from the National Weather Service for your station's place (set it on the
          <router-link to="/map" class="text-amber-400 hover:underline">Map</router-link> page): current conditions from the nearest official
          station, the forecast, alerts and the radar. A weather station of your own (below) replaces the current conditions. It shows on the
          Dashboard's weather card and on the weather picture (<router-link to="/settings/streaming" class="text-amber-400 hover:underline">Streaming</router-link>,
          <router-link to="/settings/tv" class="text-amber-400 hover:underline">TV Station</router-link>).
        </p>
      </div>
      <label v-if="card !== null" class="flex items-center gap-2 text-sm text-zinc-300">
        <input v-model="card" type="checkbox" @change="saveCard(card)" /> Weather card on the Dashboard
      </label>
    </section>
    <WeatherStation />
    <AprsPresence />
  </div>
</template>

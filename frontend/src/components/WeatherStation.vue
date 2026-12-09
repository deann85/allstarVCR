<script setup>
/**
 * Weather station settings (Streaming → Weather picture): a station's console uploading to this
 * node, or an APRS weather station by callsign. Its readings replace the NWS "current conditions"
 * on the picture (backend/src/wx-station.js).
 */
import { ref, computed, onMounted, onUnmounted } from 'vue';
import { api } from '../lib/api';
import { attempt, toast } from '../lib/toast';

const st = ref(null);
const form = ref({ type: 'none', name: '', aprsCall: '' });
let timer = null;

async function load(first = false) {
  const r = await api.get('/wx-station').catch(() => null);
  if (!r) return;
  st.value = r;
  if (first) form.value = { type: r.type, name: r.name, aprsCall: r.aprsCall };
}
onMounted(() => {
  load(true);
  timer = setInterval(load, 15000);
});
onUnmounted(() => clearInterval(timer));

async function save() {
  const r = await attempt(() => api.put('/wx-station', form.value), 'Saved');
  if (r) st.value = r;
}
async function newKey() {
  if (!confirm('Make a new upload address? The console must then be set to the new path.')) return;
  const r = await attempt(() => api.post('/wx-station/key'), 'New address made');
  if (r) st.value = r;
}
function copy(text) {
  navigator.clipboard?.writeText(text).then(() => toast('Copied'), () => toast(text));
}

const host = computed(() => st.value?.addresses?.[0] || location.hostname);
const ago = computed(() => {
  const at = st.value?.last?.receivedAt;
  if (!at) return '';
  const m = Math.round((Date.now() - Date.parse(at)) / 60000);
  return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : `${Math.round(m / 60)} h ago`;
});
const saved = computed(() => st.value && form.value.type === st.value.type);
</script>

<template>
  <div v-if="st" class="space-y-3 rounded-md border border-zinc-800 bg-zinc-900/50 p-3 text-xs">
    <div>
      <h3 class="text-sm font-semibold text-zinc-100">Weather station</h3>
      <p class="mt-1 max-w-3xl text-zinc-400">
        Show your own weather station's readings (or any APRS weather station's) instead of the National Weather Service's nearest
        official station. The forecast, alerts and radar still come from the NWS. Outside the US the station is the weather.
      </p>
    </div>
    <div class="grid gap-3 sm:grid-cols-3">
      <label class="block"
        ><span class="label">Station</span
        ><select v-model="form.type" class="input mt-1">
          <option value="none">None (NWS conditions)</option>
          <option value="upload">My station's console uploads to this node</option>
          <option value="aprs">An APRS weather station</option>
        </select></label
      >
      <label v-if="form.type === 'aprs'" class="block"
        ><span class="label">APRS callsign</span><input v-model="form.aprsCall" class="input mt-1 uppercase" placeholder="N0CALL-13" maxlength="12"
      /></label>
      <label v-if="form.type !== 'none'" class="block"
        ><span class="label">Name on the picture</span><input v-model="form.name" class="input mt-1" placeholder="Club station" maxlength="40"
      /></label>
    </div>
    <button class="btn btn-primary btn-xs" @click="save">Save</button>

    <div v-if="saved && st.type === 'upload' && st.uploadPath" class="space-y-2 rounded-md border border-zinc-800 p-3 text-zinc-300">
      <p>
        In the console's settings (Ecowitt: the WS View Plus / Ecowitt app → Weather Services → <b>Customized</b>; Ambient:
        awnet → <b>Custom Server</b>), turn the custom upload on and enter:
      </p>
      <table class="font-mono">
        <tbody>
          <tr><td class="pr-4 text-zinc-500">Protocol</td><td>Ecowitt (or Wunderground; Ambient consoles have their own)</td></tr>
          <tr><td class="pr-4 text-zinc-500">Server / IP</td><td>{{ host }}</td></tr>
          <tr><td class="pr-4 text-zinc-500">Port</td><td>{{ st.port }}</td></tr>
          <tr>
            <td class="pr-4 text-zinc-500">Path</td>
            <td>
              {{ st.uploadPath }} <button class="btn btn-ghost btn-xs" @click="copy(st.uploadPath)">Copy</button>
              <span class="font-sans text-zinc-500"> (Wunderground or Ambient: {{ st.uploadPath }}? with the question mark)</span>
            </td>
          </tr>
          <tr><td class="pr-4 text-zinc-500">Interval</td><td>60 seconds</td></tr>
        </tbody>
      </table>
      <p class="text-zinc-500">
        The console must be on the same network as this node. The path is the password (the console has no login): keep it to
        yourself, or <button class="text-amber-400 hover:underline" @click="newKey">make a new one</button>.
        <template v-if="!st.addresses?.length"> This node's local address wasn't found: use the address you reach the dashboard at, as a number (not a .local name).</template>
      </p>
    </div>
    <p v-if="saved && st.type === 'aprs'" class="text-zinc-500">
      Weather stations send every 5 to 15 minutes, so the first reading can take that long. Find stations near you on aprs.fi (the
      ones with a blue weather icon).
    </p>

    <div v-if="saved && st.type !== 'none'" class="rounded-md border border-zinc-800 p-3">
      <div class="text-zinc-400">
        <template v-if="st.last">
          Last reading {{ ago }}<template v-if="!st.fresh"> (too old: the picture shows the NWS conditions until a new one comes)</template>:
        </template>
        <template v-else>No reading yet.</template>
        <span v-if="st.status" class="text-zinc-500"> {{ st.status }}</span>
      </div>
      <div v-if="st.last" class="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-sm text-zinc-200">
        <span v-if="st.last.tempF != null">{{ st.last.tempF }}°F</span>
        <span v-if="st.last.feelsF != null && st.last.feelsF !== st.last.tempF">feels {{ st.last.feelsF }}°</span>
        <span v-if="st.last.humidity != null">{{ st.last.humidity }}% humidity</span>
        <span v-if="st.last.windMph != null">wind {{ st.last.windDir }} {{ st.last.windMph }} mph<template v-if="st.last.gustMph"> gusting {{ st.last.gustMph }}</template></span>
        <span v-if="st.last.pressureInHg != null">{{ st.last.pressureInHg.toFixed(2) }} inHg</span>
        <span v-if="st.last.rainTodayIn != null">{{ st.last.rainTodayIn.toFixed(2) }}″ rain today</span>
        <span v-if="st.last.uv != null">UV {{ st.last.uv }}</span>
      </div>
    </div>
  </div>
</template>

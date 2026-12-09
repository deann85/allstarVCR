<script setup>
/**
 * Settings → Weather → On APRS: list this node on APRS as an AllStar node (symbol A0, with its
 * frequency), and/or send the station's own weather station's readings, so both show on aprs.fi.
 * Posted to APRS-IS under the operator's callsign with an SSID each (backend/src/wx-station.js).
 */
import { ref, computed, onMounted, onUnmounted } from 'vue';
import { api } from '../lib/api';
import { attempt } from '../lib/toast';
import { live } from '../lib/live';

const st = ref(null);
const f = ref(null);
const showPos = ref(false);
let timer = null;

function fill(r) {
  const a = r.aprs;
  f.value = {
    call: a.call || live.config?.callsign || '',
    passcode: '',
    lat: a.lat ?? '',
    lon: a.lon ?? '',
    node: { on: a.node.on, ssid: a.node.ssid, freq: a.node.freq, tone: a.node.tone, offset: a.node.offset },
    wx: { on: a.wx.on, ssid: a.wx.ssid },
  };
  showPos.value = a.lat != null;
}
async function load(first = false) {
  const r = await api.get('/wx-station').catch(() => null);
  if (!r) return;
  st.value = r;
  if (first) fill(r);
}
onMounted(() => {
  load(true);
  timer = setInterval(load, 20000);
});
onUnmounted(() => clearInterval(timer));

async function save() {
  const body = { ...f.value, lat: showPos.value ? f.value.lat : '', lon: showPos.value ? f.value.lon : '' };
  const r = await attempt(() => api.put('/wx-station', { aprs: body }), 'Saved');
  if (r) {
    st.value = r;
    f.value.passcode = '';
  }
}

const node = computed(() => live.config?.localNode || '');
const canWx = computed(() => st.value?.type === 'upload');
const home = computed(() => st.value?.home);
const preview = computed(() => {
  const n = f.value?.node;
  if (!n) return '';
  const parts = [];
  if (n.freq) parts.push(`${Number(n.freq).toFixed(3)}MHz`);
  if (n.freq && n.tone) parts.push(`T${String(Math.round(Number(n.tone))).padStart(3, '0')}`);
  if (n.freq && n.offset) {
    const o = Math.round(Number(n.offset) * 100);
    parts.push(`${o < 0 ? '-' : '+'}${String(Math.abs(o)).padStart(3, '0')}`);
  }
  parts.push(`AllStar ${node.value}`);
  return parts.join(' ');
});
const aprsLink = (ssid) => `https://aprs.fi/info/a/${encodeURIComponent(`${f.value.call}-${ssid}`)}`;
</script>

<template>
  <section v-if="f" class="panel space-y-3 p-4 text-xs">
    <div>
      <h3 class="text-sm font-semibold text-zinc-100">On APRS (aprs.fi)</h3>
      <p class="mt-1 max-w-3xl text-zinc-400">
        Put this node on the APRS map as an AllStar node, and send your weather station's readings, so both show on
        <a href="https://aprs.fi" target="_blank" rel="noopener" class="text-amber-400 hover:underline">aprs.fi</a> and in APRS apps. They go to APRS over the
        internet (APRS-IS) under your callsign, each with its own SSID; nothing is transmitted on the air. Your exact position becomes public.
      </p>
    </div>

    <div class="grid gap-3 sm:grid-cols-3">
      <label class="block"><span class="label">Your callsign</span><input v-model="f.call" class="input mt-1 uppercase" placeholder="N0CALL" maxlength="7" /></label>
      <label class="block"
        ><span class="label">APRS-IS passcode</span
        ><input v-model="f.passcode" class="input mt-1" inputmode="numeric" maxlength="5" :placeholder="st.aprs.hasPasscode ? 'saved (type to change)' : 'the number your APRS app uses'"
      /></label>
      <div class="self-end text-zinc-500">
        Position:
        <template v-if="!showPos">{{ home ? `the Map page's place (${home.lat.toFixed(4)}, ${home.lon.toFixed(4)})` : 'not set on the Map page' }}</template>
        <button class="ml-1 text-amber-400 hover:underline" @click="showPos = !showPos">{{ showPos ? 'use the Map page\'s place' : 'enter one' }}</button>
      </div>
      <template v-if="showPos">
        <label class="block"><span class="label">Latitude</span><input v-model="f.lat" class="input mt-1" placeholder="36.1627" /></label>
        <label class="block"><span class="label">Longitude</span><input v-model="f.lon" class="input mt-1" placeholder="-86.7816" /></label>
      </template>
    </div>

    <div class="space-y-2 rounded-md border border-zinc-800 p-3">
      <label class="flex items-center gap-2 text-sm text-zinc-200"><input v-model="f.node.on" type="checkbox" /> List this node as an AllStar node</label>
      <div v-if="f.node.on" class="grid gap-3 sm:grid-cols-4">
        <label class="block"><span class="label">SSID</span><input v-model.number="f.node.ssid" type="number" min="1" max="15" class="input mt-1" /></label>
        <label class="block"><span class="label">Frequency (MHz)</span><input v-model="f.node.freq" class="input mt-1" placeholder="146.520 (if it has a radio)" /></label>
        <label class="block"><span class="label">Tone (Hz)</span><input v-model="f.node.tone" class="input mt-1" placeholder="100.0" :disabled="!f.node.freq" /></label>
        <label class="block"><span class="label">Offset (MHz)</span><input v-model="f.node.offset" class="input mt-1" placeholder="-0.600" :disabled="!f.node.freq" /></label>
      </div>
      <p v-if="f.node.on" class="text-zinc-500">
        Shows as <span class="font-mono text-zinc-300">{{ f.call || 'N0CALL' }}-{{ f.node.ssid }}</span> with the AllStar node symbol and
        "<span class="font-mono text-zinc-300">{{ preview }}</span>", every 30 minutes.
        <template v-if="st.aprs.node.status">{{ " " + st.aprs.node.status }}<template v-if="st.aprs.node.on && f.call"> · <a :href="aprsLink(f.node.ssid)" target="_blank" rel="noopener" class="text-amber-400 hover:underline">on aprs.fi</a></template>.</template>
      </p>
    </div>

    <div class="space-y-2 rounded-md border border-zinc-800 p-3">
      <label class="flex items-center gap-2 text-sm" :class="canWx ? 'text-zinc-200' : 'text-zinc-500'"
        ><input v-model="f.wx.on" type="checkbox" :disabled="!canWx && !f.wx.on" /> Send my weather station's readings</label
      >
      <p v-if="!canWx" class="text-zinc-500">For your own station: choose "My station's console uploads to this node" above first. (An APRS station is on APRS already.)</p>
      <div v-if="f.wx.on" class="grid gap-3 sm:grid-cols-4">
        <label class="block"><span class="label">SSID</span><input v-model.number="f.wx.ssid" type="number" min="1" max="15" class="input mt-1" /></label>
      </div>
      <p v-if="f.wx.on" class="text-zinc-500">
        Shows as <span class="font-mono text-zinc-300">{{ f.call || 'N0CALL' }}-{{ f.wx.ssid }}</span> with the weather symbol, every 10 minutes while the console reports.
        <template v-if="st.aprs.wx.status">{{ " " + st.aprs.wx.status }}<template v-if="st.aprs.wx.on && f.call"> · <a :href="aprsLink(f.wx.ssid)" target="_blank" rel="noopener" class="text-amber-400 hover:underline">on aprs.fi</a></template>.</template>
      </p>
    </div>

    <button class="btn btn-primary btn-xs" @click="save">Save</button>
  </section>
</template>

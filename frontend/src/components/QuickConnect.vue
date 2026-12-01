<script setup>
import { ref, computed, watch } from 'vue';
import { api } from '../lib/api';
import { live } from '../lib/live';
import { nodeActions } from '../lib/node-actions';
import FavStar from './FavStar.vue';

const target = ref('');
const info = ref(null);
const busy = ref(false);
const confirmAll = ref(false);
let lookupTimer;
let confirmTimer;

const valid = computed(() => /^\d{3,7}$/.test(target.value) && target.value !== live.config?.localNode);
const d = computed(() => live.config?.dtmf || { connect: '*3', monitor: '*2', disconnect: '*1', disconnectAll: '*76' });

watch(target, (v) => {
  clearTimeout(lookupTimer);
  info.value = null;
  if (/^\d{4,7}$/.test(v)) {
    lookupTimer = setTimeout(async () => {
      try {
        const r = await api.get(`/lookup/${v}`);
        if (target.value === v) info.value = r;
      } catch {
        /* ignore */
      }
    }, 450);
  }
});

const onInput = (e) => (target.value = e.target.value.replace(/\D/g, '').slice(0, 7));

async function run(fn) {
  busy.value = true;
  try {
    await fn();
  } finally {
    busy.value = false;
  }
}
const connect = (mode) => valid.value && run(() => nodeActions.connect(target.value, mode));
const disconnect = () => valid.value && run(() => nodeActions.disconnect(target.value));
function disconnectAll() {
  if (!confirmAll.value) {
    confirmAll.value = true;
    clearTimeout(confirmTimer);
    confirmTimer = setTimeout(() => (confirmAll.value = false), 3500);
    return;
  }
  confirmAll.value = false;
  run(() => nodeActions.disconnectAll());
}
</script>

<template>
  <section class="panel p-4">
    <div class="panel-title">
      <span>Quick Connect</span>
      <span class="font-mono normal-case tracking-normal text-zinc-600">via {{ live.config?.commandMode === 'fun' ? 'rpt fun' : 'rpt cmd ilink' }}</span>
    </div>
    <div class="flex flex-col gap-3 lg:flex-row lg:items-center">
      <div class="relative flex items-center gap-2 lg:w-64">
        <input
          :value="target"
          class="input py-3 font-mono text-2xl tracking-[0.2em]"
          inputmode="numeric"
          placeholder="Node #"
          aria-label="Target node number"
          @input="onInput"
          @keydown.enter="connect('transceive')"
        />
        <FavStar
          v-if="valid"
          :node="target"
          :label="[info?.callsign || info?.stats?.callsign, info?.description || info?.stats?.description].filter(Boolean).join(' ')"
          size="lg"
        />
      </div>
      <div class="grid flex-1 grid-cols-2 gap-2 sm:grid-cols-4">
        <button class="btn btn-green py-3" :disabled="!valid || busy" @click="connect('transceive')">
          Connect <span class="font-mono text-xs opacity-75">{{ d.connect }}</span>
        </button>
        <button class="btn btn-sky py-3" :disabled="!valid || busy" @click="connect('monitor')">
          Monitor <span class="font-mono text-xs opacity-75">{{ d.monitor }}</span>
        </button>
        <button class="btn py-3" :disabled="!valid || busy" @click="disconnect">
          Disconnect <span class="font-mono text-xs opacity-60">{{ d.disconnect }}</span>
        </button>
        <button class="btn btn-danger py-3" :class="confirmAll && 'animate-pulse ring-2 ring-red-400'" :disabled="busy" @click="disconnectAll">
          {{ confirmAll ? 'Confirm?' : 'Disconnect All' }} <span class="font-mono text-xs opacity-75">{{ d.disconnectAll }}</span>
        </button>
      </div>
    </div>
    <div class="mt-2 h-5 truncate text-xs">
      <template v-if="info">
        <span class="font-mono font-semibold text-amber-300">{{ info.callsign || info.stats?.callsign || 'Unknown' }}</span>
        <span class="text-zinc-400"> · {{ info.description || info.stats?.description || 'no description' }}</span>
        <span v-if="info.location || info.stats?.location" class="text-zinc-500"> · {{ info.location || info.stats?.location }}</span>
        <span v-if="info.stats?.online === true" class="ml-2 badge bg-emerald-500/15 text-emerald-400">online</span>
        <span v-else-if="info.stats?.online === false" class="ml-2 badge bg-zinc-700 text-zinc-400">offline</span>
      </template>
      <span v-else-if="target === live.config?.localNode" class="text-amber-500">That's this node.</span>
    </div>
  </section>
</template>

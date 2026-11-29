<script setup>
import { ref, computed, onMounted, onUnmounted, watch } from 'vue';
import { api } from '../lib/api';
import { live } from '../lib/live';
import { attempt } from '../lib/toast';

/**
 * Settings -> AllStarLink registration: HTTP (the ASL3 default) or IAX. IAX keeps a connection open
 * through the provider's NAT, which T-Mobile Home Internet and other cellular / CGNAT connections need
 * before other nodes can connect. Switched by bin/asl-regmode.sh through the root helper.
 */
const v = ref(null);
let timer = null;
let changedAt = 0;
const load = async () => {
  v.value = await api.get('/registration').catch(() => v.value);
};
onMounted(() => {
  load();
  // While switching, and for a minute after (the new registration takes a moment), refresh.
  timer = setInterval(() => (v.value?.busy || Date.now() - changedAt < 60e3) && load(), 3000);
});
onUnmounted(() => clearInterval(timer));
watch(() => live.rev.nodes, load);

const iax = computed(() => v.value?.mode === 'iax');
const busy = computed(() => Boolean(v.value?.busy));

async function toggle() {
  if (!v.value || busy.value || v.value.otherBusy) return;
  const mode = iax.value ? 'http' : 'iax';
  const r = await attempt(() => api.put('/registration', { mode }), null);
  if (r) {
    v.value = r;
    changedAt = Date.now();
  }
}
</script>

<template>
  <section class="panel p-4">
    <div class="panel-title">
      <span>AllStarLink registration</span>
      <span class="font-sans text-xs normal-case tracking-normal text-zinc-500">how other nodes find this one</span>
    </div>
    <div v-if="!v" class="text-sm text-zinc-500">Loading…</div>
    <template v-else>
      <div class="flex items-start gap-3">
        <button
          type="button"
          role="switch"
          :aria-checked="iax"
          aria-label="Register over IAX (T-Mobile and other CGNAT connections)"
          class="relative mt-0.5 h-6 w-11 shrink-0 rounded-full border transition-colors disabled:opacity-50"
          :class="iax ? 'border-amber-500 bg-amber-500' : 'border-zinc-600 bg-zinc-800'"
          :disabled="busy || v.otherBusy || !v.helperInstalled"
          @click="toggle"
        >
          <span class="absolute top-0.5 h-4 w-4 rounded-full bg-zinc-950 transition-all" :class="iax ? 'left-6' : 'left-0.5 bg-zinc-300'"></span>
        </button>
        <div class="text-sm">
          <div class="text-zinc-100">
            Register over IAX <span class="text-zinc-500">(T-Mobile Home Internet and other cellular / CGNAT connections)</span>
          </div>
          <p class="mt-1 text-xs text-zinc-400">
            AllStarLink normally registers nodes over HTTP. On T-Mobile Home Internet, many other cellular connections and some
            CGNAT providers, other nodes then can't connect to yours. IAX registration keeps a connection open through the
            provider's network so they can. Leave it off if connections already work: AllStarLink plans to retire IAX
            registration at some point.
          </p>
        </div>
      </div>

      <div v-if="busy" class="mt-3 flex items-center gap-2 text-sm text-amber-300">
        <span class="h-2 w-2 animate-pulse rounded-full bg-amber-400"></span>
        Switching to {{ v.busy.mode === 'iax' ? 'IAX' : 'HTTP' }} registration…
      </div>
      <ul v-else-if="iax && v.iax.length" class="mt-3 space-y-1 text-sm">
        <li v-for="r in v.iax" :key="r.node" class="flex flex-wrap items-center gap-x-3">
          <span class="h-2 w-2 rounded-full" :class="/^Registered/i.test(r.state) ? 'bg-emerald-400' : 'bg-amber-400'"></span>
          <span class="w-20 font-mono text-amber-400">{{ r.node }}</span>
          <span :class="/^Registered/i.test(r.state) ? 'text-zinc-300' : 'text-amber-300'">{{ r.state }}</span>
          <span v-if="r.perceived && r.perceived !== '<Unregistered>'" class="text-xs text-zinc-500">seen as {{ r.perceived }}</span>
        </li>
      </ul>
      <p v-if="v.lastResult && !busy" class="mt-2 text-xs" :class="v.lastResult.ok ? 'text-zinc-500' : 'text-red-400'">
        {{ v.lastResult.ok ? '' : 'Last attempt failed: ' }}{{ v.lastResult.message }}
      </p>
      <p v-if="!v.helperInstalled" class="mt-2 text-xs text-zinc-500">This installation can't change it by itself yet. Update allstarVCR first.</p>
    </template>
  </section>
</template>

<script setup>
/**
 * The Dashboard's Digital voice card: what the hamVCR add-on (Settings -> Add-ons) is connected to
 * right now (DMR, Fusion, P25, NXDN, D-STAR or M17), whether the link is up, who is talking and who
 * was heard last. Only shown when hamVCR is installed. Read from hamVCR over HTTP every few seconds.
 */
import { ref, computed, onMounted, onUnmounted } from 'vue';
import { api } from '../lib/api';
import { prefs, fmtStamp } from '../lib/ct';

const s = ref(null);
const now = ref(Date.now());
let timer = null;

async function load() {
  if (document.hidden) return;
  const r = await api.get('/addons/hamvcr/live').catch(() => null);
  if (r) s.value = r;
  now.value = Date.now();
}
onMounted(() => {
  load();
  timer = setInterval(load, 5000);
});
onUnmounted(() => clearInterval(timer));

const link = computed(() => (s.value ? `http://${location.hostname}:${s.value.port}/` : ''));
const LINK = {
  online: { text: 'Linked', led: 'bg-emerald-500 shadow-[0_0_8px] shadow-emerald-500' },
  linking: { text: 'Linking…', led: 'bg-amber-400 animate-pulse' },
  offline: { text: 'Not linked', led: 'bg-red-500' },
  refused: { text: 'Link refused', led: 'bg-red-500' },
  unknown: { text: 'Link state unknown', led: 'bg-amber-400' },
};
const state = computed(() => LINK[s.value?.link] || LINK.unknown);
const ago = (t) => {
  const sec = Math.max(0, Math.round((now.value - t) / 1000));
  if (sec < 60) return 'just now';
  if (sec < 3600) return `${Math.round(sec / 60)} min ago`;
  return fmtStamp(new Date(t).toISOString(), prefs.h24);
};
const who = (x) => (x.name ? `${x.call} (${x.name})` : x.call);
</script>

<template>
  <section v-if="s?.installed" class="panel p-4" :class="s.onAir && 'border-emerald-600/60'">
    <div class="panel-title">
      <span>Digital voice</span>
      <a :href="link" target="_blank" rel="noopener" class="normal-case tracking-normal text-amber-400 hover:underline">Open hamVCR →</a>
    </div>

    <p v-if="!s.reachable" class="text-sm text-red-300">
      hamVCR is not answering{{ s.error ? `: ${s.error}` : '' }}. It may be restarting; check Settings → Add-ons.
    </p>

    <template v-else>
      <div class="flex items-center gap-3" :title="s.linkNote ? `Not linked: ${s.linkNote}` : ''">
        <span class="h-3 w-3 shrink-0 rounded-full" :class="state.led" aria-hidden="true"></span>
        <div class="min-w-0 flex-1">
          <div class="truncate text-sm font-semibold text-zinc-100">
            {{ s.mode }}<template v-if="s.network"> · {{ s.network }}</template>
          </div>
          <div class="text-xs text-zinc-400">
            {{ state.text }}<template v-if="s.talkgroups.length"> · TG {{ s.talkgroups.join(', ') }}</template>
          </div>
        </div>
      </div>
      <p v-if="s.linkNote && s.link !== 'online'" class="mt-2 text-xs text-red-300">{{ s.linkNote }}</p>

      <p v-if="s.tune" class="mt-2 text-xs text-sky-300">
        Scheduled: {{ s.tune.label }}<template v-if="s.tune.until">, until {{ fmtStamp(new Date(s.tune.until).toISOString(), prefs.h24).split(' ').slice(1).join(' ') }}</template>
        · <router-link to="/scheduler" class="text-amber-400 hover:underline">Scheduler</router-link>
      </p>

      <div v-if="s.onAir" class="mt-3 flex items-center gap-2 rounded-lg border border-emerald-700/60 bg-emerald-950/30 px-3 py-2 text-sm">
        <span class="h-2.5 w-2.5 shrink-0 animate-pulse rounded-full bg-emerald-400" aria-hidden="true"></span>
        <span class="min-w-0 flex-1 truncate font-semibold text-emerald-200">{{ who(s.onAir) }}</span>
        <span class="font-mono text-xs text-emerald-300/80">talking<template v-if="s.onAir.tg"> · TG {{ s.onAir.tg }}</template></span>
      </div>
      <p v-else-if="s.lastHeard" class="mt-3 text-xs text-zinc-400">
        Last heard: <span class="font-semibold text-zinc-200">{{ who(s.lastHeard) }}</span>
        <template v-if="s.lastHeard.secs"> · {{ Math.round(s.lastHeard.secs) }} s</template>
        · {{ ago(s.lastHeard.start) }}
      </p>
      <p v-else class="mt-3 text-xs text-zinc-500">Nobody heard yet.</p>
    </template>
  </section>
</template>

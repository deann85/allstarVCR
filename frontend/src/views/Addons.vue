<script setup>
/**
 * Settings → Add-ons: other programs this node can run next to allstarVCR, installed with one
 * button. They are separate programs from their own websites; allstarVCR installs, updates (with the
 * nightly updates) and removes them through the node helper, and links to their own pages.
 *
 * hamVCR (hamvcr.com): records DMR, System Fusion, P25, NXDN and M17 (bin/hamvcr-addon.sh).
 */
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { api } from '../lib/api';
import { attempt } from '../lib/toast';

const hv = ref(null);
const full = ref(true);
const confirmRemove = ref(false);

const busy = computed(() => Boolean(hv.value?.busy));
const installing = computed(() => hv.value?.busy?.action === 'hamvcr-install');
const link = computed(() => (hv.value ? `http://${location.hostname}:${hv.value.port}/` : ''));

let timer;
let wasBusy = false;
const load = async () => {
  try {
    hv.value = await api.get('/addons/hamvcr');
  } catch {
    /* keep the last */
  }
  // Fast while installing (it takes a few minutes), slow otherwise (is hamVCR still running?).
  const nowBusy = busy.value;
  if (nowBusy !== wasBusy || !timer) {
    clearInterval(timer);
    timer = setInterval(load, nowBusy ? 3000 : 20000);
    wasBusy = nowBusy;
  }
};
onMounted(load);
onUnmounted(() => clearInterval(timer));

async function install() {
  const mode = full.value && hv.value?.dvswitchOk ? 'full' : 'm17';
  const r = await attempt(() => api.post('/addons/hamvcr', { mode }), null);
  if (r) hv.value = r;
  load();
}
async function remove() {
  confirmRemove.value = false;
  const r = await attempt(() => api.del('/addons/hamvcr'), null);
  if (r) hv.value = r;
  load();
}
</script>

<template>
  <div class="space-y-4">
    <p class="text-sm text-zinc-400">
      Programs that run next to allstarVCR on this node. Each one is installed with one button, updated with the nightly updates, and has its own page.
    </p>

    <section class="panel p-4">
      <div class="panel-title">
        <span>hamVCR</span>
        <span class="font-sans text-xs normal-case tracking-normal text-zinc-500">record DMR, System Fusion, P25, NXDN, D-STAR and M17</span>
      </div>

      <div v-if="!hv" class="text-sm text-zinc-500">Loading…</div>
      <template v-else>
        <p class="text-sm text-zinc-400">
          Records a digital voice network the way allstarVCR records AllStar: every transmission with the call sign, ready to play back. It listens only;
          it never transmits. Free and open source, from
          <a href="https://hamvcr.com" target="_blank" rel="noopener" class="text-amber-400 hover:underline">hamvcr.com</a>.
        </p>

        <div v-if="busy" class="mt-3 flex items-center gap-2 text-sm text-warn-300" role="status">
          <span class="h-2 w-2 animate-pulse rounded-full bg-warn-400"></span>
          {{ installing ? 'Installing hamVCR. This takes a few minutes (longer on a Raspberry Pi); you can leave this page.' : 'Removing hamVCR…' }}
        </div>

        <div v-else-if="hv.installed" class="mt-3 space-y-3">
          <div class="flex flex-wrap items-center gap-2 text-sm">
            <span class="h-2 w-2 rounded-full" :class="hv.running ? 'bg-emerald-400' : 'bg-red-500'"></span>
            <span v-if="hv.running" class="text-emerald-300">hamVCR {{ hv.version }} is installed and running.</span>
            <span v-else class="text-red-400">hamVCR {{ hv.version }} is installed but not answering. Restarting the node usually fixes it.</span>
          </div>
          <div class="flex flex-wrap gap-2">
            <a :href="link" target="_blank" rel="noopener" class="btn btn-primary">Open hamVCR</a>
            <button v-if="!confirmRemove" class="btn btn-ghost" :disabled="hv.otherBusy" @click="confirmRemove = true">Remove…</button>
          </div>
          <p class="text-xs text-zinc-500">
            Opens on port {{ hv.port }}. The first time, set its password and pick the network and talkgroup to record under hamVCR's Settings.
          </p>
          <div v-if="confirmRemove" class="space-y-3 rounded-lg border border-zinc-700 bg-zinc-950/60 p-4">
            <p class="text-sm text-zinc-300">Remove hamVCR? It stops recording. Its recordings stay on the node (in /var/lib/hamvcr) and come back if you install it again.</p>
            <div class="flex justify-end gap-2">
              <button class="btn btn-ghost" @click="confirmRemove = false">Cancel</button>
              <button class="btn btn-danger" @click="remove">Remove hamVCR</button>
            </div>
          </div>
        </div>

        <template v-else>
          <div v-if="!hv.helperInstalled" class="mt-3 rounded-lg border border-zinc-800 bg-zinc-950/60 p-3 text-sm text-zinc-400">
            This installation can't install add-ons by itself. Update allstarVCR first, or install hamVCR from hamvcr.com.
          </div>
          <div v-else class="mt-3 space-y-3">
            <label class="flex items-start gap-2 text-sm" :class="hv.dvswitchOk ? 'text-zinc-300' : 'text-zinc-500'">
              <input v-model="full" type="checkbox" class="mt-0.5" :disabled="!hv.dvswitchOk" />
              <span>
                Include DMR, System Fusion, P25, NXDN and D-STAR
                <span class="block text-xs text-zinc-500">
                  <template v-if="hv.dvswitchOk">Adds DVSwitch (dvswitch.org). Leave it off to record M17 only.</template>
                  <template v-else>Not available on this system (DVSwitch makes packages for Debian 12 and 13 only). M17 works.</template>
                </span>
              </span>
            </label>
            <button class="btn btn-primary" :disabled="hv.otherBusy" @click="install">Install hamVCR</button>
            <p v-if="hv.otherBusy" class="text-xs text-zinc-500">Waiting for another change on this node to finish.</p>
            <p class="text-xs text-zinc-500">
              Its page opens on port 8073 (allstarVCR keeps its own). It is reached from your home network only, unless you change that in hamVCR.
            </p>
          </div>
        </template>

        <p v-if="hv.lastResult && !busy && (!hv.lastResult.ok || !hv.installed)" class="mt-3 text-xs" :class="hv.lastResult.ok ? 'text-zinc-500' : 'text-red-400'">
          {{ hv.lastResult.ok ? '' : 'Last attempt failed: ' }}{{ hv.lastResult.message }}
        </p>
      </template>
    </section>
  </div>
</template>

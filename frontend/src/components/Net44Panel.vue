<script setup>
import { ref, computed, onMounted, onUnmounted, watch } from 'vue';
import { api } from '../lib/api';
import { live } from '../lib/live';
import { attempt } from '../lib/toast';

/**
 * Settings -> 44Net Connect: a WireGuard tunnel to ARDC's 44Net Connect, for a node behind CGNAT (no
 * port forwarding possible). The node gets a public 44.x.x.x address; only AllStarLink (IAX2) is let
 * in on it. allstarVCR's root helper sets it up with bin/wg44.sh, and undoes it if it doesn't work.
 */
const v = ref(null);
const showForm = ref(false);
const config = ref('');
const privateKey = ref('');
const confirmOff = ref(false);
let timer = null;

const load = async () => {
  v.value = await api.get('/net44').catch(() => v.value);
};
onMounted(() => {
  load();
  timer = setInterval(() => v.value?.busy && load(), 2000);
});
onUnmounted(() => clearInterval(timer));
watch(() => live.rev.nodes, load);

const busy = computed(() => Boolean(v.value?.busy));
const placeholder = computed(() => /PrivateKey\s*=\s*\S*(REPLACE|YOUR)/i.test(config.value));
const looksRight = computed(() => /\[Interface\]/i.test(config.value) && /\[Peer\]/i.test(config.value) && /Address\s*=.*\b44\.\d+\.\d+\.\d+\//i.test(config.value));
const keyOk = computed(() => /^[A-Za-z0-9+/]{43}=$/.test(privateKey.value.trim()));
const canEnable = computed(() => looksRight.value && (!placeholder.value || keyOk.value) && !busy.value && !v.value?.otherBusy);
const verified = computed(() => v.value?.enabled && v.value.publicIp && v.value.publicIp === v.value.address);

async function enable() {
  if (!canEnable.value) return;
  const r = await attempt(() => api.post('/net44', { config: config.value, privateKey: privateKey.value.trim() }), null);
  if (r) {
    v.value = r;
    config.value = '';
    privateKey.value = '';
    showForm.value = false;
  }
}
async function disable() {
  if (!confirmOff.value) {
    confirmOff.value = true;
    setTimeout(() => (confirmOff.value = false), 6000);
    return;
  }
  confirmOff.value = false;
  const r = await attempt(() => api.del('/net44'), null);
  if (r) v.value = r;
}
</script>

<template>
  <section class="panel p-4">
    <div class="panel-title">
      <span>44Net Connect</span>
      <span class="font-sans text-xs normal-case tracking-normal text-zinc-500">a public address for nodes behind CGNAT</span>
    </div>

    <div v-if="!v" class="text-sm text-zinc-500">Loading…</div>
    <template v-else>
      <!-- status -->
      <div v-if="busy" class="flex items-center gap-2 text-sm text-amber-300">
        <span class="h-2 w-2 animate-pulse rounded-full bg-amber-400"></span>
        {{ v.busy.action === 'wg-enable' ? 'Setting up the tunnel and checking it (up to a few minutes)…' : 'Turning the tunnel off…' }}
      </div>
      <div v-else-if="v.enabled" class="space-y-1 text-sm">
        <div class="flex flex-wrap items-center gap-2">
          <span class="h-2 w-2 rounded-full" :class="v.up ? 'bg-emerald-400' : 'bg-red-500'"></span>
          <span class="text-zinc-200">On:</span>
          <span class="font-mono text-amber-400">{{ v.address }}</span>
          <span v-if="!v.up" class="text-red-400">(the tunnel is down)</span>
        </div>
        <div v-if="verified" class="text-zinc-400">The internet sees this node at <span class="font-mono">{{ v.publicIp }}</span>, so other AllStar nodes can connect to it.</div>
        <div v-else-if="v.publicIp" class="text-amber-400">The internet sees this node at <span class="font-mono">{{ v.publicIp }}</span>, not its 44Net address.</div>
        <div class="text-xs text-zinc-500">Only AllStarLink (IAX2) is allowed in on the 44Net address; this dashboard, Cockpit and SSH stay on your local network.</div>
      </div>
      <p v-else class="text-sm text-zinc-400">
        Off. If your internet provider uses CGNAT (you can't forward ports, so other nodes can't connect to yours), a free
        <a href="https://connect.44net.cloud/" target="_blank" rel="noopener" class="text-amber-400 hover:underline">44Net Connect</a>
        tunnel from ARDC gives this node its own public 44.x.x.x address.
      </p>
      <p v-if="v.lastResult && !busy" class="mt-2 text-xs" :class="v.lastResult.ok ? 'text-zinc-500' : 'text-red-400'">
        {{ v.lastResult.ok ? 'Last change:' : 'Last attempt failed:' }} {{ v.lastResult.message }}
      </p>

      <!-- actions -->
      <div v-if="!v.helperInstalled" class="mt-3 rounded-lg border border-zinc-800 bg-zinc-950/60 p-3 text-sm text-zinc-400">
        This installation can't set up the tunnel by itself yet. Update allstarVCR first.
      </div>
      <template v-else-if="!busy">
        <div v-if="!showForm" class="mt-3 flex flex-wrap gap-2">
          <button class="btn btn-primary" :disabled="v.otherBusy" @click="showForm = true">
            {{ v.enabled ? 'Replace the tunnel config' : 'Set up 44Net Connect' }}
          </button>
          <button v-if="v.enabled" class="btn" :class="confirmOff ? 'btn-danger' : 'btn-ghost'" @click="disable">
            {{ confirmOff ? 'Click again to turn it off' : 'Turn off' }}
          </button>
        </div>
        <form v-else class="mt-3 space-y-3 rounded-lg border border-zinc-700 bg-zinc-950/60 p-4" @submit.prevent="enable">
          <ol class="list-decimal space-y-1 pl-5 text-sm text-zinc-300">
            <li>
              Sign in at <a href="https://connect.44net.cloud/" target="_blank" rel="noopener" class="text-amber-400 hover:underline">connect.44net.cloud</a>
              (free for licensed hams; your callsign is checked first) and create a WireGuard tunnel.
            </li>
            <li>Copy the <b>private key</b> it shows you (only once) and the tunnel's <b>WireGuard config</b>, and paste them here.</li>
          </ol>
          <label class="block">
            <span class="label">WireGuard config</span>
            <textarea
              v-model="config"
              rows="9"
              spellcheck="false"
              autocomplete="off"
              class="input mt-1 font-mono text-xs"
              placeholder="[Interface]&#10;PrivateKey = REPLACE_WITH_YOUR_PRIVATE_KEY&#10;Address = 44.x.x.x/32&#10;…&#10;[Peer]&#10;…"
            ></textarea>
          </label>
          <p v-if="config && !looksRight" class="text-xs text-amber-400">
            That doesn't look like a 44Net Connect config yet: it needs [Interface] with a 44.x.x.x Address, and [Peer].
          </p>
          <label class="block">
            <span class="label">Private key {{ placeholder ? '' : '(only if the config above doesn\'t have it)' }}</span>
            <input v-model="privateKey" type="password" autocomplete="new-password" class="input mt-1 font-mono" placeholder="44 characters, ending in =" />
          </label>
          <p class="text-xs text-zinc-500">
            All of this node's internet traffic then goes through 44Net (as the portal's config sets up). Only AllStarLink connections
            are let in on the new address. If the tunnel doesn't work, allstarVCR undoes it and nothing changes. Commands in the config
            (PostUp and similar) are refused.
          </p>
          <div class="flex justify-end gap-2">
            <button type="button" class="btn btn-ghost" @click="showForm = false">Cancel</button>
            <button class="btn btn-primary" :disabled="!canEnable">Turn on</button>
          </div>
        </form>
      </template>
    </template>
  </section>
</template>

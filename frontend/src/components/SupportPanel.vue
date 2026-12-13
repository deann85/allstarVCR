<script setup>
import { ref, computed, onMounted } from 'vue';
import { api } from '../lib/api';
import { attempt } from '../lib/toast';
import { support, loadSupport, setSupport } from '../lib/support';

/**
 * Settings -> Remote help: the owner lets the allstarVCR developer log in to this node over SSH for
 * up to 2 hours, through an outgoing tunnel to allstarvcr.com (bin/support-session.sh). Nothing can
 * get in until the owner presses the button; it ends by itself, or with "End now".
 */
const v = computed(() => support.v);
const busy = computed(() => Boolean(v.value?.busy));
const confirmOn = ref(false);
const logName = ref('');
const logText = ref('');

onMounted(loadSupport);

const until = computed(() => (v.value?.expires ? new Date(v.value.expires).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : ''));
const logLabel = (f) => {
  const m = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})-(.+)\.log$/.exec(f);
  return m ? `${new Date(+m[1], m[2] - 1, +m[3], +m[4], +m[5]).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })} · ${m[6]}` : f;
};

async function start() {
  confirmOn.value = false;
  const r = await attempt(() => api.post('/support'), null);
  if (r) setSupport(r);
}
async function stop() {
  const r = await attempt(() => api.del('/support'), null);
  if (r) setSupport(r);
}
async function showLog(f) {
  if (logName.value === f) {
    logName.value = '';
    return;
  }
  const r = await fetch(`/api/support/logs/${encodeURIComponent(f)}`);
  logText.value = r.ok ? await r.text() : 'Could not load this log.';
  logName.value = f;
}
</script>

<template>
  <section class="panel p-4">
    <div class="panel-title">
      <span>Remote help</span>
      <span class="font-sans text-xs normal-case tracking-normal text-zinc-500">let the allstarVCR developer fix things on this node</span>
    </div>

    <div v-if="!v" class="text-sm text-zinc-500">Loading…</div>
    <template v-else>
      <div v-if="busy" class="flex items-center gap-2 text-sm text-warn-300">
        <span class="h-2 w-2 animate-pulse rounded-full bg-warn-400"></span>
        {{ v.busy.action === 'support-start' ? 'Opening the connection (up to a minute)…' : 'Ending remote help…' }}
      </div>

      <div v-else-if="v.active" class="space-y-3">
        <div class="rounded-lg border border-amber-500/40 bg-amber-500/10 p-4">
          <div class="text-sm text-zinc-300">Give the developer this code:</div>
          <div class="mt-1 select-all font-mono text-4xl font-bold tracking-[0.2em] text-amber-400">{{ v.code }}</div>
          <div class="mt-2 flex flex-wrap items-center gap-2 text-sm">
            <span class="h-2 w-2 rounded-full" :class="v.connected ? 'bg-emerald-400 animate-pulse' : v.tunnel === 'up' ? 'bg-amber-400' : 'bg-red-500'"></span>
            <span v-if="v.connected" class="text-emerald-300">The developer is logged in to this node now.</span>
            <span v-else-if="v.tunnel === 'up'" class="text-zinc-300">Waiting for the developer to log in.</span>
            <span v-else class="text-red-400">The connection to allstarvcr.com dropped; it reconnects by itself.</span>
          </div>
          <div class="mt-1 text-xs text-zinc-500">Ends by itself at {{ until }}. Ending it logs the developer out right away.</div>
        </div>
        <button class="btn btn-danger" @click="stop">End remote help now</button>
      </div>

      <div v-else class="space-y-2 text-sm text-zinc-400">
        <p>
          Off. If something on this node needs fixing, you can let the allstarVCR developer log in to it for <b>up to 2 hours</b>. You get a code to give
          them; nobody can log in without it, and only while it is on.
        </p>
        <ul class="list-disc space-y-0.5 pl-5 text-xs text-zinc-500">
          <li>The node connects out to allstarvcr.com, so nothing needs opening on your router.</li>
          <li>The developer gets a temporary login with full (sudo) access, which is deleted when the session ends.</li>
          <li>You see here when they are logged in, and afterwards every command that was typed.</li>
          <li>You can end it at any time; it ends by itself after 2 hours, even if the node loses power.</li>
        </ul>
      </div>

      <p v-if="v.lastResult && !busy && !v.lastResult.ok" class="mt-2 text-xs text-red-400">Last attempt failed: {{ v.lastResult.message }}</p>

      <div v-if="!v.helperInstalled" class="mt-3 rounded-lg border border-zinc-800 bg-zinc-950/60 p-3 text-sm text-zinc-400">
        This installation can't open remote help by itself. Update allstarVCR first.
      </div>
      <div v-else-if="!busy && !v.active" class="mt-3">
        <button v-if="!confirmOn" class="btn btn-primary" :disabled="v.otherBusy" @click="confirmOn = true">Get remote help…</button>
        <div v-else class="space-y-3 rounded-lg border border-zinc-700 bg-zinc-950/60 p-4">
          <p class="text-sm text-zinc-300">
            The allstarVCR developer will be able to log in to this node with full access until you end it, or for 2 hours. You are still the control
            operator of your station. Only do this when you asked for help.
          </p>
          <div class="flex justify-end gap-2">
            <button class="btn btn-ghost" @click="confirmOn = false">Cancel</button>
            <button class="btn btn-primary" @click="start">Turn on remote help</button>
          </div>
        </div>
      </div>

      <div v-if="v.logs?.length" class="mt-4 border-t border-zinc-800 pt-3">
        <div class="label">Past sessions</div>
        <ul class="mt-1 space-y-1 text-sm">
          <li v-for="f in v.logs" :key="f">
            <button class="text-amber-400 hover:underline" @click="showLog(f)">{{ logLabel(f) }}</button>
            <pre v-if="logName === f" class="mt-1 max-h-80 overflow-auto whitespace-pre-wrap rounded bg-zinc-950 p-3 font-mono text-xs text-zinc-300">{{ logText }}</pre>
          </li>
        </ul>
      </div>
    </template>
  </section>
</template>

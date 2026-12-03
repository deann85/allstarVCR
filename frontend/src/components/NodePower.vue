<script setup>
// "Restart Asterisk" and "Reboot node" buttons. Both go through the node helper (root), so a Docker
// install without it gets the commands to type instead. If something would be cut off (a recording,
// listeners, links, a net about to start) the operator is told what and can go ahead anyway.
import { ref, computed, onUnmounted } from 'vue';
import { api } from '../lib/api';
import { toast } from '../lib/toast';
import Modal from './Modal.vue';

const props = defineProps({
  // 'reboot' or 'restart' highlights that button (the Updates box knows which one is needed).
  suggest: { type: String, default: '' },
  compact: Boolean,
});

const ACTIONS = {
  restart: {
    label: 'Restart Asterisk',
    title: 'Restart Asterisk?',
    url: '/system/restart-asterisk',
    what: 'Links drop and the node is off the air for about 20 seconds, then everything reconnects. The dashboard stays up.',
    cmd: 'sudo systemctl restart asterisk',
  },
  reboot: {
    label: 'Reboot node',
    title: 'Reboot the node?',
    url: '/system/reboot',
    what: 'The whole computer restarts. The node is off the air and this page is unreachable for a minute or two; it reloads by itself when the node is back.',
    cmd: 'sudo reboot',
  },
};

const open = ref(''); // which action's confirm is showing
const info = ref(null); // { idle, helperInstalled }
const busy = ref(false);
const err = ref('');
const rebooting = ref(false);
const phase = ref('');
let timer = null;
onUnmounted(() => clearTimeout(timer));

const act = computed(() => ACTIONS[open.value] || null);

async function ask(kind) {
  open.value = kind;
  err.value = '';
  info.value = null;
  info.value = await api.get('/system/power').catch(() => ({ idle: '', helperInstalled: true }));
}

async function go() {
  const kind = open.value;
  busy.value = true;
  err.value = '';
  try {
    await api.post(act.value.url, { force: Boolean(info.value?.idle) });
  } catch (e) {
    busy.value = false;
    if (e.status === 409 && e.data?.busyReason) {
      // Something started since the box opened: show it and let them decide again.
      info.value = { ...info.value, idle: e.data.busyReason };
      return;
    }
    err.value = e.message;
    return;
  }
  busy.value = false;
  open.value = '';
  if (kind === 'reboot') waitForReboot();
  else toast('Asterisk is restarting; links come back in about 20 seconds', 'ok', 6000);
}

// The page can't do anything while the node is down: wait for /api/health to stop answering, then
// to answer again, and reload so everything (status, audio) starts fresh.
function waitForReboot() {
  rebooting.value = true;
  phase.value = 'Shutting down…';
  const started = Date.now();
  let wentDown = false;
  const poll = async () => {
    let up = false;
    try {
      const r = await fetch('/api/health', { cache: 'no-store', signal: AbortSignal.timeout(4000) });
      up = r.ok;
    } catch {
      up = false;
    }
    const secs = Math.round((Date.now() - started) / 1000);
    if (!up) {
      wentDown = true;
      phase.value = `Rebooting… (${secs} s)`;
    }
    // Some boots are quick enough that a poll never sees it down: after 90 s an answer is good enough.
    if (up && (wentDown || secs > 90)) {
      phase.value = 'Back up, reloading…';
      setTimeout(() => location.reload(), 1500);
      return;
    }
    if (secs > 600) {
      phase.value = 'The node has not come back after 10 minutes. Check its power and network, then reload this page.';
      return;
    }
    timer = setTimeout(poll, 3000);
  };
  timer = setTimeout(poll, 3000);
}
</script>

<template>
  <div class="flex flex-wrap items-center gap-2">
    <button
      v-for="(a, k) in ACTIONS"
      :key="k"
      class="btn"
      :class="[compact ? 'btn-xs' : '', suggest === k ? 'btn-primary' : k === 'reboot' ? 'btn-danger' : 'btn-ghost']"
      @click="ask(k)"
    >
      {{ a.label }}
    </button>
  </div>

  <Modal v-if="act" :title="act.title" @close="open = ''">
    <div class="space-y-3 text-sm text-zinc-300">
      <p>{{ act.what }}</p>
      <div v-if="!info" class="text-zinc-500">Checking what the node is doing…</div>
      <template v-else-if="info.helperInstalled === false">
        <p class="text-warn-200">This installation has no node helper, so it can't do this from here. On the node:</p>
        <code class="block rounded bg-zinc-950 px-2 py-1 font-mono text-xs">{{ act.cmd }}</code>
      </template>
      <template v-else>
        <div v-if="info.idle" class="rounded-md border border-warn-600 bg-warn-950/40 p-3 text-warn-200">
          <div class="font-semibold">Something would be cut off</div>
          <div class="mt-1">Right now {{ info.idle }}.</div>
        </div>
        <div v-else class="text-zinc-500">Nothing is going on right now (no links, listeners, recordings or nets starting soon).</div>
        <div v-if="err" class="text-red-400">{{ err }}</div>
        <div class="flex flex-wrap justify-end gap-2 pt-1">
          <button class="btn btn-ghost" @click="open = ''">Cancel</button>
          <button class="btn" :class="info.idle || open === 'reboot' ? 'btn-danger' : 'btn-primary'" :disabled="busy" @click="go">
            {{ busy ? 'Starting…' : info.idle ? `${act.label} anyway` : act.label }}
          </button>
        </div>
      </template>
    </div>
  </Modal>

  <Teleport to="body">
    <div v-if="rebooting" class="fixed inset-0 z-[200] flex items-center justify-center bg-black/85 p-6" role="alertdialog" aria-live="polite">
      <div class="max-w-sm rounded-xl border border-zinc-700 bg-zinc-900 p-6 text-center">
        <div class="text-lg font-semibold text-zinc-100">The node is rebooting</div>
        <div class="mt-2 text-sm text-zinc-400">{{ phase }}</div>
        <div class="mt-3 text-xs text-zinc-500">This page reloads by itself when the node is back.</div>
      </div>
    </div>
  </Teleport>
</template>

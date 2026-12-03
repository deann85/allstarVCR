<script setup>
/**
 * Talk control in the top bar: arm/disarm transmitting from this browser's microphone. While armed,
 * TalkPad (the big push-to-talk button) shows on every page, and the space bar talks on computers.
 */
import { ref, computed } from 'vue';
import { live } from '../lib/live';
import { api } from '../lib/api';
import { attempt } from '../lib/toast';
import { talk, talkSecure, armTalk, disarmTalk } from '../lib/talk';
import Modal from './Modal.vue';

const help = ref(false); // why Talk can't start here
const busy = ref(false);
const cfg = computed(() => live.config || {});
const why = computed(() => {
  if (cfg.value.talk?.needsLogin) return 'login';
  if (cfg.value.talk && !cfg.value.talk.enabled) return 'off';
  if (!talkSecure()) return 'https';
  return '';
});
async function arm() {
  if (why.value) {
    help.value = true;
    return;
  }
  busy.value = true;
  const ok = await armTalk();
  busy.value = false;
  if (!ok) help.value = true;
}
/** Turns on "Use https" and opens this page again over https. */
async function useHttps() {
  busy.value = true;
  const r = await attempt(() => api.put('/settings', { dashboard: { https: true } }), 'https is on: opening the secure address');
  busy.value = false;
  if (r) setTimeout(() => (location.href = `https://${location.host}${location.pathname}${location.search}`), 600);
}
async function turnOn() {
  const r = await attempt(() => api.put('/settings', { talk: { enabled: true } }), 'Talk turned on');
  if (r) help.value = false;
}
const ttl = computed(() =>
  talk.keyed ? 'Transmitting' : talk.state === 'ready' ? 'Talk is armed: hold Space (or the button) to transmit' : talk.error || 'Connecting to the node…'
);
</script>

<template>
  <button
    v-if="!talk.armed"
    class="btn btn-ghost btn-xs"
    :disabled="busy || !live.status?.amiConnected"
    title="Transmit from this browser's microphone: arm it, then hold Space (or the on-screen button) to talk"
    @click="arm"
  >
    🎙 Talk
  </button>
  <div
    v-else
    class="flex items-center gap-2 rounded-md border px-2 py-1"
    :class="talk.keyed ? 'border-red-500 bg-red-600/25' : 'border-red-700/70 bg-red-500/10'"
    :title="ttl"
  >
    <span class="h-2 w-2 shrink-0 rounded-full" :class="talk.keyed ? 'animate-pulse bg-red-500' : talk.state === 'ready' ? 'bg-red-400' : 'animate-pulse bg-warn-400'"></span>
    <span class="font-mono text-[11px] text-red-200">{{ talk.keyed ? 'TX' : 'TX armed' }}</span>
    <span class="hidden text-[10px] text-red-300/70 lg:inline">hold Space</span>
    <div class="hidden h-1.5 w-10 overflow-hidden rounded bg-zinc-800 sm:block" aria-hidden="true">
      <div class="h-full bg-red-400 transition-[width] duration-100" :style="{ width: `${Math.min(100, Math.round(talk.level * 140))}%` }"></div>
    </div>
    <button class="rounded px-1.5 text-xs text-red-200 hover:bg-red-500/20" title="Turn Talk off (microphone off)" aria-label="Turn Talk off" @click="disarmTalk()">✕</button>
  </div>

  <Modal v-if="help" title="Talk from this browser" @close="help = false">
    <div class="space-y-3 text-sm text-zinc-300">
      <template v-if="why === 'login'">
        <p>Talking keys your transmitter, so it only works when the dashboard has a login.</p>
        <p class="text-zinc-400">
          Add <code class="font-mono">DASHBOARD_ADMIN_USER</code> and <code class="font-mono">DASHBOARD_ADMIN_PASSWORD</code> (8 characters or more) to
          <code class="font-mono">/opt/allstarvcr/.env</code> on the node, then restart allstarVCR (<code class="font-mono">sudo systemctl restart allstarvcr</code>).
        </p>
      </template>
      <template v-else-if="why === 'off'">
        <p>Talk is turned off in Settings.</p>
        <button class="btn btn-primary btn-xs" @click="turnOn">Turn Talk on</button>
      </template>
      <template v-else-if="why === 'https'">
        <p>Browsers only let a web page use the microphone over a secure (<b>https://</b>) address. This page is on http.</p>
        <template v-if="cfg.httpsAvailable">
          <p>
            Turn on https for the dashboard. It uses your node's own certificate, so each computer or phone shows a warning once
            (<i>"Your connection is not private"</i>): choose <b>Advanced → Proceed</b>. After that the microphone works.
          </p>
          <button class="btn btn-primary btn-xs" :disabled="busy" @click="useHttps">Use https and reopen</button>
        </template>
        <p v-else class="text-zinc-400">This node couldn't make a certificate (openssl is missing). Install it with <code class="font-mono">sudo apt install openssl</code> and restart allstarVCR.</p>
      </template>
      <template v-else>
        <p class="text-red-300">{{ talk.error }}</p>
      </template>
      <p class="text-xs text-zinc-500">You are the control operator: identify as usual when you transmit, and use it like any other radio on your node.</p>
    </div>
  </Modal>
</template>

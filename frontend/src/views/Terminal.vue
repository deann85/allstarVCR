<script setup>
/**
 * Settings -> Terminal: a command line on this node in the browser. The server runs "su -l USER",
 * so it asks for that Linux account's own password; after that it's a normal shell (sudo works).
 * Only from the home network and with a dashboard login (see backend/src/terminal.js).
 */
import { ref, onMounted, onUnmounted, nextTick } from 'vue';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { api } from '../lib/api';

const info = ref(null);
const user = ref(localStorage.getItem('terminal.user') || '');
const state = ref('idle'); // idle | open | closed
const note = ref('');
const box = ref(null);
let term = null;
let fit = null;
let ws = null;
let ro = null;
const enc = new TextEncoder();

onMounted(async () => {
  info.value = await api.get('/terminal').catch((e) => ({ refusal: e.message, users: [] }));
  if (!user.value && info.value.users?.length) user.value = info.value.users.find((u) => u !== 'root') || info.value.users[0];
});

function sendSize() {
  if (ws?.readyState === 1 && term) ws.send(JSON.stringify({ t: 'size', rows: term.rows, cols: term.cols }));
}

async function open() {
  const u = user.value.trim();
  if (!u) return;
  localStorage.setItem('terminal.user', u);
  close();
  state.value = 'open';
  note.value = '';
  await nextTick();
  term = new Terminal({
    cursorBlink: true,
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
    fontSize: 14,
    scrollback: 5000,
    theme: { background: '#0a0a0b', foreground: '#e4e4e7', cursor: '#fbbf24', selectionBackground: '#3f3f46' },
  });
  fit = new FitAddon();
  term.loadAddon(fit);
  term.open(box.value);
  fit.fit();
  term.focus();

  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  ws = new WebSocket(`${proto}://${location.host}/ws/terminal?user=${encodeURIComponent(u)}&rows=${term.rows}&cols=${term.cols}`);
  ws.binaryType = 'arraybuffer';
  ws.onmessage = (e) => {
    if (typeof e.data !== 'string') return term?.write(new Uint8Array(e.data));
    try {
      const m = JSON.parse(e.data);
      if (m.t === 'exit') note.value = m.message || 'Closed.';
    } catch {
      /* not ours */
    }
  };
  ws.onclose = () => {
    state.value = 'closed';
    if (!note.value) note.value = 'The connection closed (turned off, not from your home network, or not logged in to the dashboard).';
    term?.write('\r\n\x1b[33m[disconnected]\x1b[0m\r\n');
  };
  term.onData((d) => ws?.readyState === 1 && ws.send(enc.encode(d)));
  term.onResize(sendSize);
  ro = new ResizeObserver(() => fit?.fit());
  ro.observe(box.value);
}

function close() {
  ro?.disconnect();
  ro = null;
  if (ws) {
    ws.onclose = null;
    ws.close();
    ws = null;
  }
  term?.dispose();
  term = null;
}
onUnmounted(close);
</script>

<template>
  <div class="space-y-4">
    <section class="panel p-4">
      <div class="panel-title"><span>Terminal</span></div>
      <p class="text-sm text-zinc-400">
        A command line on this node, like sitting at its keyboard. Log in as one of the node's Linux accounts with that account's own password;
        <code class="text-zinc-300">sudo</code> works as usual. Type <code class="text-zinc-300">exit</code> to log out. Commands here can change or break
        the node, so take care.
      </p>

      <p v-if="info?.refusal" class="mt-3 rounded-lg border border-amber-700/60 bg-amber-950/30 px-3 py-2 text-sm text-amber-200">
        {{ info.refusal }}
        <router-link v-if="info.enabled === false" to="/settings" class="ml-1 text-amber-400 hover:underline">Settings</router-link>
      </p>

      <form v-else-if="info" class="mt-3 flex flex-wrap items-center gap-2" @submit.prevent="open">
        <label for="term-user" class="text-sm text-zinc-300">Linux user</label>
        <input id="term-user" v-model="user" class="input w-48 py-1.5" list="term-users" autocomplete="username" autocapitalize="off" spellcheck="false" maxlength="32" />
        <datalist id="term-users"><option v-for="u in info.users" :key="u" :value="u" /></datalist>
        <button class="btn btn-primary" :disabled="!user.trim()">{{ state === 'open' ? 'Start again' : 'Open terminal' }}</button>
        <button v-if="state === 'open'" type="button" class="btn" @click="close(); state = 'idle'; note = 'Closed.'">Close</button>
      </form>
      <p v-if="note" class="mt-2 text-sm text-zinc-400">{{ note }}</p>
    </section>

    <div v-show="state !== 'idle'" ref="box" class="h-[70vh] min-h-[20rem] overflow-hidden rounded-xl border border-zinc-800 bg-[#0a0a0b] p-2"></div>
  </div>
</template>

<script setup>
import { ref, reactive, computed, onMounted, watch, nextTick } from 'vue';
import { api } from '../lib/api';
import { live } from '../lib/live';
import { attempt, toast } from '../lib/toast';

const info = ref(null);
const f = reactive({ enabled: false, callsign: '', title: '', days: 7, theme: 'dark', showNode: true, publicUrl: '' });
const dirty = ref(false);
const previewKey = ref(0);
const fmt = ref('html');

async function load() {
  info.value = await api.get('/widget').catch(() => info.value);
  if (info.value && !dirty.value) {
    Object.assign(f, info.value.settings);
    await nextTick(); // the deep watcher fires for this load; it isn't a user edit
    dirty.value = false;
  }
}
onMounted(load);
watch(() => [live.rev.schedules, live.rev.nets], () => previewKey.value++);
watch(f, () => (dirty.value = true), { deep: true });

async function save() {
  const r = await attempt(() => api.put('/widget', { ...f }), 'Widget settings saved');
  if (r) {
    dirty.value = false;
    await load();
    previewKey.value++;
  }
}

const attr = (v) => String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const rawBase = computed(() => (f.publicUrl || (info.value?.publicPort ? `http://YOUR-PUBLIC-ADDRESS:${info.value.publicPort}` : 'http://YOUR-PUBLIC-ADDRESS:8090')).replace(/\/+$/, ''));
const base = computed(() => attr(rawBase.value));
const height = computed(() => (f.days === 14 ? 640 : f.days === 3 ? 320 : 460));
const who = computed(() => attr((f.callsign || info.value?.defaultCallsign || 'My').toUpperCase()));
const iframeCode = computed(
  () =>
    `<iframe src="${base.value}/widget?theme=${f.theme}" width="100%" height="${height.value}" style="border:0;max-width:560px;border-radius:10px" title="${who.value} AllStarLink schedule" loading="lazy"></iframe>`
);
const isHttps = computed(() => rawBase.value.startsWith('https://'));
// A plain link works from an https QRZ page even to an http:// address (navigation isn't blocked).
const linkCode = computed(
  () =>
    `<a href="${base.value}/widget" target="_blank" rel="noopener" style="display:inline-block;padding:10px 16px;background:#f59e0b;color:#111;font-weight:bold;border-radius:8px;text-decoration:none">&#9654; Where to find ${who.value} on AllStarLink this week</a>`
);
const imgCode = computed(() => `<a href="${base.value}/widget"><img src="${base.value}/widget.svg?theme=${f.theme}" alt="${who.value} AllStarLink schedule" style="max-width:100%"></a>`);
const previewSrc = computed(() => `/api/widget/render?format=${fmt.value}&theme=${f.theme}&k=${previewKey.value}`);

async function copy(text) {
  try {
    await navigator.clipboard.writeText(text); // only available on https / localhost
  } catch {
    const t = document.createElement('textarea');
    t.value = text;
    t.style.position = 'fixed';
    t.style.opacity = '0';
    document.body.appendChild(t);
    t.select();
    const ok = document.execCommand('copy');
    t.remove();
    if (!ok) return toast('Copy failed; select the code and copy it manually', 'warn');
  }
  toast('Copied', 'ok');
}
</script>

<template>
  <section class="panel p-4">
    <div class="panel-title">
      <span>Public widget · QRZ page</span>
      <span v-if="info" class="normal-case tracking-normal" :class="info.publicListening && f.enabled ? 'text-emerald-400' : 'text-zinc-500'">
        {{ !info.publicPort ? 'public listener off' : !info.publicListening ? 'listener not running' : f.enabled ? `live on port ${info.publicPort}` : 'turned off' }}
      </span>
    </div>

    <form class="space-y-3 text-sm" @submit.prevent="save">
      <label class="flex items-center gap-3">
        <button type="button" class="switch" :class="f.enabled && 'switch-on'" role="switch" :aria-checked="f.enabled" @click="f.enabled = !f.enabled">
          <span class="switch-knob"></span>
        </button>
        <span>Publish my schedule</span>
      </label>
      <div class="grid gap-2 sm:grid-cols-[8rem_1fr]">
        <label>
          <span class="label">Callsign</span>
          <input v-model="f.callsign" class="input mt-1 font-mono uppercase" :placeholder="info?.defaultCallsign || 'N0CALL'" maxlength="12" />
        </label>
        <label>
          <span class="label">Title (optional)</span>
          <input v-model="f.title" class="input mt-1" placeholder="Catch me on these nets this week" maxlength="80" />
        </label>
      </div>
      <div class="flex flex-wrap items-center gap-3">
        <label class="flex items-center gap-2">
          <span class="label">Show</span>
          <select v-model.number="f.days" class="input w-auto py-1">
            <option :value="3">3 days</option>
            <option :value="7">7 days</option>
            <option :value="14">14 days</option>
          </select>
        </label>
        <label class="flex items-center gap-2">
          <span class="label">Theme</span>
          <select v-model="f.theme" class="input w-auto py-1">
            <option value="dark">Dark</option>
            <option value="light">Light</option>
          </select>
        </label>
        <label class="flex items-center gap-1.5 text-xs text-zinc-300">
          <input v-model="f.showNode" type="checkbox" class="accent-amber-500" /> show my node number
        </label>
      </div>
      <label class="block">
        <span class="label">Public address (how the internet reaches the widget port)</span>
        <input v-model.trim="f.publicUrl" class="input mt-1 font-mono text-xs" placeholder="http://YOUR-PUBLIC-IP:8090" maxlength="200" />
        <span class="mt-1 block text-[11px] text-zinc-500">
          Your home's public IP (or a dynamic-DNS name) plus :{{ info?.publicPort || 8090 }}, as reachable from the internet.
        </span>
      </label>
      <div class="flex justify-end">
        <button class="btn btn-primary btn-xs" :disabled="!dirty">Save widget settings</button>
      </div>
    </form>

    <div v-if="info && !info.publicPort" class="mt-3 rounded-md border border-amber-700/60 bg-amber-950/30 p-3 text-xs leading-relaxed text-amber-100">
      <b>To make the widget reachable from QRZ:</b>
      <ol class="ml-4 mt-1 list-decimal space-y-0.5">
        <li>Add <code class="font-mono">PUBLIC_WIDGET_PORT=8090</code> to <code class="font-mono">.env</code> and re-run the installer.</li>
        <li>On your router, forward TCP port <b>8090</b> to this node. <b>Never forward 8080</b>: that's the dashboard, which can key your radio.</li>
        <li>Enter your public IP or hostname above (a free dynamic-DNS name works), turn on "Publish", and paste the code below into QRZ.</li>
      </ol>
    </div>

    <div class="mt-4">
      <div class="mb-1 flex items-center justify-between">
        <span class="label">Preview</span>
        <div class="flex overflow-hidden rounded-md border border-zinc-700 text-xs">
          <button class="px-2 py-0.5" :class="fmt === 'html' ? 'bg-amber-500 text-zinc-950' : 'text-zinc-400'" @click="fmt = 'html'">iframe</button>
          <button class="px-2 py-0.5" :class="fmt === 'svg' ? 'bg-amber-500 text-zinc-950' : 'text-zinc-400'" @click="fmt = 'svg'">image</button>
        </div>
      </div>
      <iframe
        v-if="fmt === 'html'"
        :key="previewSrc"
        :src="previewSrc"
        class="w-full rounded-lg border border-zinc-800"
        :style="{ height: `${height}px` }"
        title="Widget preview"
      ></iframe>
      <img v-else :key="previewSrc" :src="previewSrc" alt="Widget image preview" class="max-w-full rounded-lg" />
      <p v-if="dirty" class="mt-1 text-[11px] text-amber-400">Save to see your changes in the preview.</p>
    </div>

    <div class="mt-4 space-y-3">
      <div v-if="!isHttps" class="rounded-md border border-zinc-700 bg-zinc-950/60 p-2 text-[11px] leading-relaxed text-zinc-400">
        Your address is <b>http://</b>. On QRZ (an https site) use the <b>link</b>: visitors click through to your schedule page. Browsers block
        http iframes and images inside https pages, so the embedded versions only work once you have an https address.
      </div>
      <div>
        <div class="mb-1 flex items-center justify-between">
          <span class="label">QRZ code · link button{{ isHttps ? '' : ' (recommended for http)' }}</span>
          <button class="btn btn-xs" @click="copy(linkCode)">Copy</button>
        </div>
        <pre class="overflow-x-auto whitespace-pre-wrap break-all rounded-md border border-zinc-800 bg-black/60 p-2 font-mono text-[11px] text-amber-300">{{ linkCode }}</pre>
        <div class="mt-1 rounded-md bg-white p-3" v-html="linkCode"></div>
      </div>
      <div :class="!isHttps && 'opacity-60'">
        <div class="mb-1 flex items-center justify-between">
          <span class="label">QRZ code · embedded iframe{{ isHttps ? ' (recommended)' : ' (needs https)' }}</span>
          <button class="btn btn-xs" @click="copy(iframeCode)">Copy</button>
        </div>
        <pre class="overflow-x-auto whitespace-pre-wrap break-all rounded-md border border-zinc-800 bg-black/60 p-2 font-mono text-[11px] text-emerald-300">{{ iframeCode }}</pre>
      </div>
      <div :class="!isHttps && 'opacity-60'">
        <div class="mb-1 flex items-center justify-between">
          <span class="label">Image version{{ isHttps ? " (if the iframe won't show)" : ' (needs https)' }}</span>
          <button class="btn btn-xs" @click="copy(imgCode)">Copy</button>
        </div>
        <pre class="overflow-x-auto whitespace-pre-wrap break-all rounded-md border border-zinc-800 bg-black/60 p-2 font-mono text-[11px] text-sky-300">{{ imgCode }}</pre>
      </div>
      <p class="text-[11px] leading-relaxed text-zinc-500">
        On QRZ: Edit Biography → switch the editor to <b>HTML source</b> mode → paste → Save. The schedule page refreshes itself every few
        minutes, shows visitors their own local time, and lists only schedules marked ◉ public (never recordings or record-only sessions).
      </p>
    </div>
  </section>
</template>

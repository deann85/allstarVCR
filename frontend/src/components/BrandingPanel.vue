<script setup>
import { ref, onMounted, watch } from 'vue';
import { api } from '../lib/api';
import { live } from '../lib/live';
import { attempt, toast } from '../lib/toast';

/**
 * Club branding: import a branding pack (.aslpack) made for your club, and the logo, name and colours
 * show on the dashboard, the YouTube picture, the weather/nets Scene and the public schedule widget.
 */
const st = ref(null); // { active, signedOnly, trustedKeys }
const file = ref(null);
const confirm = ref(false);
const load = async () => {
  st.value = await api.get('/branding').catch(() => st.value);
};
onMounted(load);
watch(() => live.config?.branding?.rev, load);

async function pick(e) {
  const f = e.target.files?.[0];
  e.target.value = '';
  if (!f) return;
  if (f.size > 6 * 1024 * 1024) return toast('That file is larger than 6 MB: it is not a branding pack', 'error');
  const ok = await attempt(async () => {
    const res = await fetch('/api/branding/import', { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: f });
    const body = await res.json().catch(() => null);
    if (!res.ok) throw new Error(body?.error || `${res.status} ${res.statusText}`);
    return body;
  }, 'Branding applied');
  if (ok) st.value = ok;
}
const code = ref('');
const applying = ref(false);
async function useCode() {
  const c = code.value.trim();
  if (!c) return;
  applying.value = true;
  const r = await attempt(() => api.post('/branding/code', { code: c }), 'Club look applied');
  applying.value = false;
  if (r) {
    st.value = r;
    code.value = '';
  }
}
async function remove() {
  confirm.value = false;
  const r = await attempt(() => api.del('/branding'), 'Back to the standard look');
  if (r) st.value = r;
}
</script>

<template>
  <section class="panel p-4">
    <h2 class="panel-title">Club branding</h2>
    <p class="max-w-3xl text-sm text-zinc-400">
      A branding pack puts your club's logo, name and colours on this dashboard, on the YouTube and TV picture, and on the public
      schedule widget. Packs are made for your club and signed, so a node only accepts a genuine one.
    </p>
    <div v-if="st?.active" class="mt-3 flex flex-wrap items-center gap-4 rounded-lg border border-zinc-800 bg-zinc-950 p-3">
      <img :src="st.active.logo" :alt="st.active.name" class="h-14 max-w-[8rem] object-contain" />
      <div class="min-w-0 flex-1">
        <div class="font-semibold text-zinc-100">{{ st.active.name }}</div>
        <div v-if="st.active.tagline" class="text-xs text-zinc-400">{{ st.active.tagline }}</div>
        <div class="mt-1 flex gap-1.5" aria-label="Pack colours">
          <span v-for="(c, k) in { accent: st.active.colors.accent, second: st.active.colors.second, page: st.active.colors.page, panel: st.active.colors.panel }" :key="k" :title="k" class="h-4 w-4 rounded-full border border-zinc-700" :style="{ background: c }"></span>
        </div>
        <div class="mt-1 text-[11px] text-zinc-500">
          <template v-if="st.active.code">Club code {{ st.active.code.toUpperCase() }} · </template><template v-if="st.active.issuedTo">Made for {{ st.active.issuedTo }} · </template>
          <span :class="st.active.signedBy ? 'text-emerald-400' : 'text-warn-300'">{{ st.active.signedBy ? `signed (${st.active.signedBy})` : 'not signed' }}</span>
        </div>
      </div>
      <button v-if="!confirm" class="btn btn-ghost btn-xs" @click="confirm = true">Remove</button>
      <template v-else>
        <span class="text-xs text-zinc-400">Go back to the standard look?</span>
        <button class="btn btn-danger btn-xs" @click="remove">Remove</button>
        <button class="btn btn-ghost btn-xs" @click="confirm = false">Keep</button>
      </template>
    </div>
    <form class="mt-3 flex flex-wrap items-end gap-2" @submit.prevent="useCode">
      <label class="block">
        <span class="label block">Club code</span>
        <input v-model="code" class="input mt-1 w-44 font-mono uppercase" placeholder="e.g. ERVARC" maxlength="32" autocomplete="off" autocapitalize="characters" spellcheck="false" />
      </label>
      <button class="btn btn-primary" :disabled="applying || !code.trim()">{{ applying ? 'Getting it…' : 'Apply' }}</button>
      <span class="max-w-md text-xs text-zinc-500">Type your club's code to get its logo, name and colours from the allstarVCR server.</span>
    </form>
    <div class="mt-3 flex flex-wrap items-center gap-3">
      <button class="btn btn-primary btn-xs" @click="file.click()">{{ st?.active ? 'Import a different pack' : 'Import a branding pack' }}</button>
      <span class="text-xs text-zinc-500">Or choose a file ending in .aslpack. Importing replaces any branding already in use.</span>
    </div>
    <input ref="file" type="file" accept=".aslpack,application/json" class="hidden" @change="pick" />
  </section>
</template>

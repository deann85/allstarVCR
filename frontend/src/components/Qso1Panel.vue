<script setup>
import { ref, onMounted, watch } from 'vue';
import { api } from '../lib/api';
import { live } from '../lib/live';
import { attempt } from '../lib/toast';
import { fmtStamp, prefs, tz } from '../lib/ct';

const st = ref(null);
const busy = ref(false);
const confirmRemove = ref(false);

const load = async () => (st.value = await api.get('/qso1').catch(() => st.value));
onMounted(load);
watch(() => live.rev.nets, load);

async function run(fn, ok) {
  busy.value = true;
  const r = await attempt(fn, ok);
  busy.value = false;
  if (r && typeof r === 'object' && 'enabled' in r) st.value = r;
  else load();
}
const toggle = () => run(() => api.put('/qso1', { enabled: !st.value.enabled }), st.value.enabled ? 'Daily QSO1 sync off' : 'Daily QSO1 sync on');
const syncNow = () => run(() => api.post('/qso1/sync'), 'QSO1 nets updated');
const unhide = () => run(() => api.post('/qso1/unhide'), 'Deleted nets will return on the next sync');
function remove() {
  if (!confirmRemove.value) {
    confirmRemove.value = true;
    setTimeout(() => (confirmRemove.value = false), 4000);
    return;
  }
  confirmRemove.value = false;
  run(() => api.del('/qso1'), 'Imported QSO1 nets removed');
}
</script>

<template>
  <div v-if="st" class="space-y-4 text-sm">
    <p class="text-zinc-300">
      Imports the AllStarLink net directory from
      <a :href="st.source" target="_blank" rel="noopener" class="text-amber-400 hover:underline">QSO One (qso1.net)</a>, used with the site owner's
      permission. Times are converted to {{ tz.name }}, and monthly nets get their upcoming dates. At QSO One's request, nodes don't load
      qso1.net themselves: allstarVCR keeps a copy, refreshed every hour, and your node fetches that.
    </p>

    <label class="flex items-center gap-3">
      <button type="button" class="switch" :class="st.enabled && 'switch-on'" role="switch" :aria-checked="st.enabled" :disabled="busy" @click="toggle">
        <span class="switch-knob"></span>
      </button>
      <span>Sync automatically every day (3:30 AM {{ tz.abbr }})</span>
    </label>

    <div class="grid grid-cols-3 gap-2 text-center">
      <div class="rounded-lg border border-zinc-800 bg-zinc-950/60 p-2">
        <div class="font-mono text-xl font-bold text-amber-400">{{ st.synced }}</div>
        <div class="label">synced nets</div>
      </div>
      <div class="rounded-lg border border-zinc-800 bg-zinc-950/60 p-2">
        <div class="font-mono text-xl font-bold text-zinc-200">{{ st.edited }}</div>
        <div class="label">edited by you</div>
      </div>
      <div class="rounded-lg border border-zinc-800 bg-zinc-950/60 p-2">
        <div class="font-mono text-xl font-bold text-zinc-200">{{ st.hiddenCount }}</div>
        <div class="label">deleted by you</div>
      </div>
    </div>

    <div class="rounded-lg border border-zinc-800 bg-zinc-950/60 p-3 text-xs">
      <div v-if="!st.lastResult" class="text-zinc-500">Never synced.</div>
      <template v-else-if="st.lastResult.ok">
        <div class="text-emerald-400">Last sync {{ fmtStamp(st.lastResult.at, prefs.h24) }} {{ tz.abbr }} ({{ st.lastResult.trigger }})</div>
        <div class="mt-1 text-zinc-400">
          {{ st.lastResult.fetched }} nets listed · {{ st.lastResult.imported }} schedules imported
          <span v-if="st.lastResult.retuned"> · {{ st.lastResult.retuned }} Auto-Tune schedules re-timed</span>
        </div>
        <div class="mt-1 text-zinc-500">
          Skipped: {{ st.lastResult.skipped.inactive }} marked inactive, {{ st.lastResult.skipped.oneTime }} one-time events without a date,
          {{ st.lastResult.skipped.unsupported }} with an unsupported schedule<template v-if="st.lastResult.skipped.duplicate">,
          {{ st.lastResult.skipped.duplicate }} duplicate listings merged</template>.
        </div>
      </template>
      <div v-else class="text-red-400">Last sync failed {{ fmtStamp(st.lastResult.at, prefs.h24) }} {{ tz.abbr }}: {{ st.lastResult.error }}</div>
    </div>

    <p class="text-xs text-zinc-500">
      Editing an imported net keeps your version and stops it syncing. Deleting one keeps it deleted. Auto-Tune schedules made from imported nets
      follow time changes automatically.
    </p>

    <div class="flex flex-wrap gap-2 border-t border-zinc-800 pt-4">
      <button class="btn btn-primary" :disabled="busy" @click="syncNow">{{ busy ? 'Syncing…' : 'Sync now' }}</button>
      <button v-if="st.hiddenCount" class="btn" :disabled="busy" @click="unhide">Restore deleted ({{ st.hiddenCount }})</button>
      <div class="flex-1"></div>
      <button v-if="st.synced" class="btn" :class="confirmRemove ? 'btn-danger' : 'hover:border-red-700'" :disabled="busy" @click="remove">
        {{ confirmRemove ? 'Click again to remove' : 'Remove imported nets' }}
      </button>
    </div>
  </div>
  <div v-else class="text-sm text-zinc-500">Loading…</div>
</template>

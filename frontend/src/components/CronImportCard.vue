<script setup>
/**
 * The node's own cron jobs that link nets, moved into the scheduler (bin/cron-import.sh): what was
 * imported, what was left running and why, and Undo. Without an import: the button to do one.
 */
import { ref, computed, onMounted, onUnmounted, watch } from 'vue';
import { api } from '../lib/api';
import { live } from '../lib/live';
import { attempt } from '../lib/toast';

const v = ref(null);
const showLines = ref(false);
const asking = ref(false);
let poll = null;

async function load() {
  v.value = await api.get('/cron-import').catch(() => v.value);
  clearTimeout(poll);
  if (v.value?.busy) poll = setTimeout(load, 2000);
}
onMounted(load);
onUnmounted(() => clearTimeout(poll));
watch(() => [live.rev.schedules, live.rev.settings, live.rev.nodes], load);

const imp = computed(() => v.value?.import || null);
const show = computed(() => imp.value && !imp.value.dismissed);
const kept = computed(() => (imp.value?.lines || []).filter((l) => l.status === 'kept'));
const off = computed(() => (imp.value?.lines || []).filter((l) => l.status === 'imported'));
const made = computed(() => imp.value?.scheduleIds?.length || 0);
const failed = computed(() => v.value?.lastResult && !v.value.lastResult.ok ? v.value.lastResult.message : '');

const run = () => {
  asking.value = false;
  return attempt(() => api.post('/cron-import'), 'Looking at the crontab...').then(load);
};
const undo = () => attempt(() => api.post('/cron-import/undo'), 'Switching the cron lines back on...').then(load);
const dismiss = () => attempt(() => api.post('/cron-import/dismiss')).then(load);
</script>

<template>
  <section v-if="v?.busy" class="panel flex items-center gap-3 p-4 text-sm text-zinc-300">
    <span class="h-2 w-2 animate-pulse rounded-full bg-amber-400"></span>
    {{ v.busy === 'cron-import' ? 'Reading the crontab and moving its net links into the scheduler...' : 'Switching the cron lines back on...' }}
  </section>

  <section v-else-if="show && imp.status === 'imported'" class="panel border-emerald-900/60 p-4">
    <div class="flex flex-wrap items-start justify-between gap-3">
      <div class="max-w-3xl text-sm">
        <div class="font-semibold text-zinc-100">
          <template v-if="made">Moved {{ made }} net link{{ made === 1 ? '' : 's' }} from this node's crontab into the scheduler</template>
          <template v-else-if="off.length || imp.already.length">This node's cron net links are now handled by the scheduler</template>
          <template v-else>No cron jobs that link nets were found</template>
        </div>
        <p v-if="off.length" class="mt-1 text-zinc-400">
          They're marked <span class="badge bg-zinc-700/60 text-zinc-300">from cron</span> below. The {{ off.length }} cron line{{ off.length === 1 ? ' that did this is' : 's that did this are' }}
          switched off (commented out, and the crontab was backed up), so cron and the scheduler don't both link nets. Edit the schedules like any
          other; give them a name.
        </p>
        <p v-if="imp.already.length" class="mt-1 text-zinc-400">Already scheduled here, so not added twice: {{ imp.already.join(', ') }}.</p>
        <p v-if="imp.tzNote" class="mt-1 text-amber-300">{{ imp.tzNote }}</p>
        <p v-if="imp.skipped.length" class="mt-1 text-red-300">
          Switched off but could not be made into schedules: {{ imp.skipped.join('; ') }}. Use Undo to turn the cron lines back on.
        </p>
        <p v-if="kept.length" class="mt-1 text-zinc-400">
          {{ kept.length }} cron line{{ kept.length === 1 ? ' was' : 's were' }} left running, because {{ kept.length === 1 ? 'it does' : 'they do' }} more than link a net at set times.
          <button class="text-amber-400 hover:underline" @click="showLines = !showLines">{{ showLines ? 'Hide' : 'Show' }} the lines</button>
        </p>
        <ul v-if="showLines" class="mt-2 space-y-1.5 rounded-md border border-zinc-800 bg-zinc-950/60 p-3 text-xs">
          <li v-for="l in imp.lines" :key="`${l.source}:${l.lineNo}`">
            <span class="badge mr-1.5" :class="l.status === 'imported' ? 'bg-emerald-500/15 text-emerald-300' : 'bg-zinc-700/60 text-zinc-300'">{{ l.status === 'imported' ? 'switched off' : 'still running' }}</span>
            <code class="break-all text-zinc-300">{{ l.raw }}</code>
            <div v-if="l.reason" class="ml-1 mt-0.5 text-zinc-500">{{ l.reason }}</div>
          </li>
        </ul>
      </div>
      <div class="flex shrink-0 gap-2">
        <button v-if="off.length" class="btn btn-xs" title="Switch the cron lines back on and remove the schedules made from them" @click="undo">Undo</button>
        <button class="btn btn-primary btn-xs" @click="dismiss">OK</button>
      </div>
    </div>
  </section>

  <section v-else-if="show && imp.status === 'undone'" class="panel flex flex-wrap items-center justify-between gap-3 p-4 text-sm">
    <span class="text-zinc-300">Undone: the cron lines run again, and the schedules made from them were removed.</span>
    <button class="btn btn-xs" @click="dismiss">OK</button>
  </section>

  <div v-else-if="v?.helperInstalled" class="flex flex-wrap items-center gap-2 text-xs text-zinc-500">
    <span v-if="failed" class="text-red-300">{{ failed }}</span>
    <span v-else>Also linking nets with cron jobs on this node (asterisk -rx "rpt fun ...")?</span>
    <button class="text-amber-400 hover:underline" @click="asking = true">Import cron jobs</button>
  </div>

  <div v-if="asking" class="panel space-y-3 p-4 text-sm text-zinc-300">
    <p>
      This reads the node's crontabs and turns the lines that link or unlink nets at set times into schedules here. Those cron lines are then switched
      off (commented out; each crontab is backed up first), so cron and the scheduler never both link nets. Lines that do anything else keep running.
      You can undo it.
    </p>
    <div class="flex gap-2">
      <button class="btn btn-primary btn-xs" @click="run">Import cron jobs</button>
      <button class="btn btn-xs" @click="asking = false">Cancel</button>
    </div>
  </div>
</template>

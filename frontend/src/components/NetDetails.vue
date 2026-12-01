<script setup>
import { ref, computed, watch } from 'vue';
import { api } from '../lib/api';
import { live } from '../lib/live';
import { attempt } from '../lib/toast';
import { nodeActions, spareNodes, linkedOn, statusOf } from '../lib/node-actions';
import { catOf } from '../lib/categories';
import { fromMin, toMin, fmtTime, fmtDate, daysLabel, nextNetDate, netWhen, addDays, prefs, tz } from '../lib/ct';
import { recordState, recordTitle, toggleRecord, toggleSeries } from '../lib/net-record';
import FavStar from './FavStar.vue';

const props = defineProps({
  block: { type: Object, required: true }, // { net, occDate, state }
  schedules: { type: Array, default: () => [] },
  recordings: { type: Array, default: () => [] },
});
const emit = defineEmits(['edit', 'changed']);

const net = computed(() => props.block.net);
const end = computed(() => fromMin(toMin(net.value.start) + net.value.duration));
const cat = computed(() => catOf(net.value.category));
// Which of this station's nodes tunes in ('' = the main node). Only offered when there are spare
// (recording) nodes; starts on the node that already has this net linked, if any.
const spares = computed(() => spareNodes());
const mainNode = computed(() => String(live.config?.localNode || ''));
const fromNode = ref('');
// The local node that has this net linked right now (any of them), and that link.
const linkedNode = computed(() => linkedOn(net.value.node));
const link = computed(() => (linkedNode.value ? (statusOf(linkedNode.value)?.connections || []).find((c) => c.node === net.value.node) : null));
watch(
  () => net.value.node,
  () => {
    const n = linkedOn(net.value.node);
    fromNode.value = n && n !== mainNode.value ? n : '';
  },
  { immediate: true }
);
const fromLabel = (n) => (n && n !== mainNode.value ? ` on node ${n}` : '');
const existing = computed(() => props.schedules.filter((s) => s.netId === net.value.id && s.enabled));

const mode = ref('transceive');
const lead = ref(0);
const autoDisconnect = ref(true);
const record = ref(false);
const busy = ref(false);

// The date a one-time Auto-Tune would target.
const onceDate = computed(() => (props.block.state === 'upcoming' ? props.block.occDate : nextNetDate(net.value)));
const weekly = computed(() => !net.value.dates?.length && net.value.days?.length > 0);
const imported = computed(() => net.value.source?.startsWith('qso1'));
const originText = computed(() => {
  const o = net.value.origin;
  if (!o) return '';
  const [t, tz] = o.split(' ');
  return `${fmtTime(t, prefs.h24)} ${tz.replace(/_/g, ' ')}`;
});

async function autoTune(recurring) {
  busy.value = true;
  let c = toMin(net.value.start) - lead.value;
  let shift = 0;
  if (c < 0) {
    c += 1440;
    shift = -1;
  }
  const body = {
    label: net.value.name,
    node: net.value.node,
    mode: mode.value,
    connect: fromMin(c),
    disconnect: autoDisconnect.value ? end.value : '',
    enabled: true,
    netId: net.value.id,
    netLead: recurring ? lead.value : null,
    record: record.value,
    localNode: fromNode.value,
    oneTime: !recurring,
    days: recurring ? net.value.days.map((d) => (d + 7 + shift) % 7) : [],
    date: recurring ? '' : addDays(onceDate.value, shift),
  };
  const r = await attempt(
    () => api.post('/schedules', body),
    recurring ? `Auto-Tune set: ${net.value.name} every ${netWhen(net.value)}` : `Auto-Tune set for ${fmtDate(onceDate.value, { weekday: 'short', month: 'short', day: 'numeric' })}`
  );
  busy.value = false;
  if (r) emit('changed');
}
const recState = computed(() => recordState(props.block, props.schedules, props.recordings));
const seriesRecording = computed(() => props.schedules.some((s) => s.enabled && s.netId === net.value.id && !s.oneTime && s.record));
const recBusy = ref(false);
async function recAction(fn) {
  recBusy.value = true;
  const r = await fn();
  recBusy.value = false;
  if (r) emit('changed');
}
const airingLabel = computed(() => {
  if (recState.value === 'recording') return '■ Stop recording';
  if (recState.value === 'once') return `● Recording ${fmtDate(props.block.occDate, { weekday: 'short', month: 'short', day: 'numeric' })}: cancel`;
  if (props.block.state === 'live') return '● Record now (until the net ends)';
  return `● Record this airing · ${fmtDate(props.block.occDate, { weekday: 'short', month: 'short', day: 'numeric' })}`;
});

async function cancelAutoTune(s) {
  if (await attempt(() => api.del(`/schedules/${s.id}`), 'Auto-Tune removed')) emit('changed');
}
</script>

<template>
  <div class="space-y-5">
    <div>
      <div class="flex items-center gap-2">
        <span class="h-2.5 w-2.5 rounded-full" :class="cat.dot"></span>
        <span class="text-xs uppercase tracking-wider text-zinc-400">{{ cat.label }}</span>
        <span v-if="block.state === 'live'" class="badge animate-pulse bg-red-600 text-white">● on air</span>
        <span v-else-if="block.state === 'past'" class="badge bg-zinc-800 text-zinc-500">ended</span>
        <span v-if="imported" class="badge bg-violet-500/20 text-violet-300" :title="net.source === 'qso1-edited' ? 'Imported from QSO1, edited by you' : 'Synced from QSO1'">
          QSO1{{ net.source === 'qso1-edited' ? ' · edited' : '' }}
        </span>
      </div>
      <h3 class="mt-1 text-xl font-bold text-zinc-50">{{ net.name }}</h3>
      <div class="mt-1 font-mono text-sm text-zinc-300">
        {{ fmtTime(net.start, prefs.h24) }} – {{ fmtTime(end, prefs.h24) }} <span class="text-amber-400">{{ tz.abbr }}</span>
        <span class="text-zinc-500"> · {{ net.duration }} min</span>
      </div>
      <div v-if="originText" class="text-xs text-zinc-500">Local time {{ originText }}</div>
      <div class="text-sm text-zinc-400">
        {{ weekly ? 'Weekly' : 'Schedule' }}: {{ netWhen(net) }} <span class="text-zinc-600">·</span> This airing:
        {{ fmtDate(block.occDate, { weekday: 'short', month: 'short', day: 'numeric' }) }}
      </div>
      <a v-if="net.website" :href="net.website" target="_blank" rel="noopener" class="mt-1 inline-block max-w-full truncate text-sm text-amber-400 hover:underline">
        {{ net.website.replace(/^https?:\/\/(www\.)?/, '') }} ↗
      </a>
    </div>

    <dl class="grid grid-cols-2 gap-3 rounded-lg border border-zinc-800 bg-zinc-950/60 p-3 text-sm">
      <div>
        <dt class="label">Node</dt>
        <dd class="flex items-center gap-1.5 font-mono text-lg font-bold text-amber-400">
          {{ net.node }}<FavStar v-if="net.node" :node="net.node" :label="net.name" />
        </dd>
      </div>
      <div>
        <dt class="label">Net Control</dt>
        <dd class="font-mono text-lg text-zinc-100">{{ net.netControl || '—' }}</dd>
      </div>
      <div class="col-span-2">
        <dt class="label">Hub / Repeater</dt>
        <dd class="text-zinc-200">{{ net.hub || '—' }} <span v-if="net.hubCallsign" class="font-mono text-zinc-400">({{ net.hubCallsign }})</span></dd>
      </div>
    </dl>

    <p v-if="net.description" class="whitespace-pre-line text-sm leading-relaxed text-zinc-300">{{ net.description }}</p>

    <!-- Tune now -->
    <div class="space-y-2">
      <div class="label">Tune</div>
      <label v-if="spares.length" class="flex flex-wrap items-center gap-2 text-xs text-zinc-400">
        From
        <select v-model="fromNode" class="input w-auto py-1 text-xs">
          <option value="">Main node {{ mainNode }} (your radio)</option>
          <option v-for="n in spares" :key="n.number" :value="n.number">{{ n.label }} · node {{ n.number }}</option>
        </select>
      </label>
      <p v-if="fromNode" class="text-xs text-zinc-500">Recording nodes only listen: Tune / Connect monitors the net from node {{ fromNode }}.</p>
      <div v-if="link" class="rounded-md border border-amber-600/50 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
        Already linked to {{ net.node }}{{ fromLabel(linkedNode) }} ({{ link.mode }}).
      </div>
      <div class="grid grid-cols-3 gap-2">
        <button class="btn btn-green" @click="nodeActions.connect(net.node, 'transceive', fromNode)">Tune / Connect</button>
        <button class="btn btn-sky" @click="nodeActions.connect(net.node, 'monitor', fromNode)">Monitor</button>
        <button class="btn" :disabled="!link" @click="nodeActions.disconnect(net.node, linkedNode === mainNode ? '' : linkedNode)">Disconnect</button>
      </div>
    </div>

    <!-- Record -->
    <div class="space-y-2 rounded-lg border border-red-900/60 bg-red-950/20 p-3">
      <div class="label !text-red-300">Record</div>
      <div class="grid gap-2" :class="weekly ? 'grid-cols-2' : 'grid-cols-1'">
        <button
          class="btn btn-xs py-2"
          :class="recState === 'recording' || recState === 'once' ? 'btn-danger' : 'border-red-800 text-red-200 hover:bg-red-900/50'"
          :disabled="recBusy || (block.state === 'past' && !recState) || recState === 'series'"
          :title="recordTitle(block, recState)"
          @click="recAction(() => toggleRecord(block, schedules, recordings))"
        >
          {{ recState === 'series' ? 'Covered by the weekly recording' : block.state === 'past' ? 'Airing has ended' : airingLabel }}
        </button>
        <button
          v-if="weekly"
          class="btn btn-xs py-2"
          :class="seriesRecording ? 'btn-danger' : 'border-red-800 text-red-200 hover:bg-red-900/50'"
          :disabled="recBusy"
          @click="recAction(() => toggleSeries(net, schedules))"
        >
          {{ seriesRecording ? '∞ Recording every week: turn off' : `∞ Record every week · ${daysLabel(net.days)}` }}
        </button>
      </div>
      <p class="text-[11px] text-zinc-500">
        Recording is listen-only. If you aren't already tuned to this net, it connects in monitor mode for the recording.
      </p>
    </div>

    <!-- Auto-tune -->
    <div class="space-y-3 rounded-lg border border-violet-800/50 bg-violet-950/20 p-3">
      <div class="label !text-violet-300">Auto-Tune (schedule connect)</div>
      <p v-if="spares.length" class="text-xs text-zinc-500">From {{ fromNode ? `recording node ${fromNode} (monitor only)` : `the main node ${mainNode}` }}: change it under Tune above.</p>
      <div class="flex flex-wrap items-center gap-2 text-xs">
        <button class="pill" :class="mode === 'transceive' ? 'pill-on' : 'pill-off'" @click="mode = 'transceive'">Transceive</button>
        <button class="pill" :class="mode === 'monitor' ? 'pill-on' : 'pill-off'" @click="mode = 'monitor'">Monitor</button>
        <select v-model.number="lead" class="input w-auto py-1 text-xs" aria-label="Connect early">
          <option :value="0">at start</option>
          <option :value="2">2 min early</option>
          <option :value="5">5 min early</option>
          <option :value="10">10 min early</option>
          <option :value="15">15 min early</option>
        </select>
        <label class="flex items-center gap-1.5 text-zinc-300"><input v-model="autoDisconnect" type="checkbox" class="accent-amber-500" /> disconnect at end</label>
        <label class="flex items-center gap-1.5 text-red-300"><input v-model="record" type="checkbox" class="accent-red-500" /> ● record</label>
      </div>
      <div class="grid gap-2" :class="weekly ? 'grid-cols-2' : 'grid-cols-1'">
        <button class="btn btn-xs py-2" :disabled="busy || !onceDate" @click="autoTune(false)">
          Once · {{ onceDate ? fmtDate(onceDate, { weekday: 'short', month: 'short', day: 'numeric' }) : '—' }}
        </button>
        <button v-if="weekly" class="btn btn-xs border-violet-600 bg-violet-700 py-2 hover:bg-violet-600" :disabled="busy" @click="autoTune(true)">
          Every week · {{ daysLabel(net.days) }}
        </button>
      </div>
      <p v-if="!weekly" class="text-[11px] text-zinc-500">Monthly nets can be auto-tuned one date at a time.</p>
      <ul v-if="existing.length" class="space-y-1">
        <li v-for="s in existing" :key="s.id" class="flex items-center justify-between rounded bg-zinc-900/80 px-2 py-1 text-xs">
          <span>
            <span class="text-violet-300">✓</span>
            {{ s.oneTime ? `Once ${s.date}` : daysLabel(s.days) }} · {{ fmtTime(s.connect, prefs.h24) }}{{ s.disconnect ? `–${fmtTime(s.disconnect, prefs.h24)}` : '' }}
            · {{ s.mode }}
          </span>
          <button class="btn btn-ghost btn-xs" @click="cancelAutoTune(s)">Remove</button>
        </li>
      </ul>
    </div>

    <div class="flex justify-end">
      <button class="btn btn-xs" @click="emit('edit', net)">Edit net</button>
    </div>
  </div>
</template>

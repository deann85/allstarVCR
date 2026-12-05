<script setup>
import { ref, reactive, computed, watch, onMounted, onUnmounted } from 'vue';
import { api } from '../lib/api';
import { live } from '../lib/live';
import { attempt } from '../lib/toast';
import { addDays, fmtDate, prefs, tz } from '../lib/ct';
import { catOf } from '../lib/categories';
import { autoTuneBody } from '../lib/net-schedule';
import { toBlocks, dayCoverage, candidates, suggestFor, summarize, fmtSpan, partsIn, hhmm, gapPrefill, MIN } from '../lib/coverage';

const props = defineProps({ schedules: { type: Array, default: () => [] } });
const emit = defineEmits(['edit', 'add']);

// ---- options (remembered in this browser)
const KEY = 'asl-coverage';
const saved = (() => {
  try {
    return JSON.parse(localStorage.getItem(KEY) || '{}');
  } catch {
    return {};
  }
})();
const opt = reactive({ zone: 'node', span: 7, onlyProblems: false, countAll: false, suggest: true, ...saved });
watch(opt, () => localStorage.setItem(KEY, JSON.stringify(opt)), { deep: true });

const viewTz = computed(() => (opt.zone === 'UTC' ? 'UTC' : tz.id));
const today = ref(partsIn(viewTz.value, Date.now()).date);

// ---- data: one request for the whole window
const data = ref(null);
const nets = ref([]);
const error = ref('');
const loading = ref(false);
async function load() {
  loading.value = true;
  today.value = partsIn(viewTz.value, Date.now()).date;
  const from = today.value;
  const to = addDays(from, opt.span - 1);
  try {
    const [cal, n] = await Promise.all([api.get(`/calendar?from=${from}&to=${to}&tz=${opt.zone === 'UTC' ? 'UTC' : 'node'}&nets=1`), api.get('/nets')]);
    data.value = cal;
    nets.value = n;
    fit.value = new Map(); // schedules or nets changed: check again (the gaps that are open now)
    for (const k of open.value) checkFits(suggestionsByGap.value.get(k) || []);
    error.value = '';
  } catch (e) {
    error.value = e.message;
  }
  loading.value = false;
}
onMounted(load);
watch(() => [opt.zone, opt.span], load);
watch(() => [live.rev.schedules, live.rev.nets], load);
let timer;
onMounted(() => {
  // The date rolls over: start the window at the new today.
  timer = setInterval(() => partsIn(viewTz.value, Date.now()).date !== today.value && load(), 60e3);
});
onUnmounted(() => clearInterval(timer));

// ---- coverage
const blocks = computed(() => toBlocks(data.value?.occurrences));
const days = computed(() => (data.value?.days || []).map((d) => dayCoverage(d, blocks.value, { countAll: opt.countAll })));
const summary = computed(() => summarize(days.value));
const shown = computed(() => (opt.onlyProblems ? days.value.filter((d) => d.gaps.length || d.overlaps.length) : days.value));
const cands = computed(() => (opt.suggest ? candidates(data.value?.nets, props.schedules, data.value?.occurrences) : []));
const netById = computed(() => new Map(nets.value.map((n) => [n.id, n])));
const sourceDown = computed(() => opt.suggest && data.value && !(data.value.nets || []).length);

// ---- drawing helpers
const pct = (d, t) => `${(((t - d.s0) / (d.e0 - d.s0)) * 100).toFixed(3)}%`;
const wid = (d, s, e) => `${(((e - s) / (d.e0 - d.s0)) * 100).toFixed(3)}%`;
const LANE = 30;
const ticks = (d) => {
  // Every 3 hours by the clock (a DST day has 23 or 25 of them).
  const out = [];
  for (let t = d.s0; t <= d.e0; t += 15 * MIN) {
    const p = partsIn(viewTz.value, t);
    if (t === d.e0) out.push({ t, label: '24' });
    else if (p.mi === 0 && p.h % 3 === 0 && !out.some((x) => x.label === String(p.h).padStart(2, '0'))) out.push({ t, label: String(p.h).padStart(2, '0') });
  }
  return out;
};
const range = (d, x) => `${hhmm(viewTz.value, x.s)}–${hhmm(viewTz.value, x.e, d.e0)}`;
const dayLabel = (date) => fmtDate(date, { weekday: 'short', month: 'short', day: 'numeric' });
const blockTitle = (d, b) => `${b.label} · node ${b.node} · ${hhmm(viewTz.value, b.cs)}–${hhmm(viewTz.value, b.ce, d.e0)}${b.carried ? '' : ' · not carried on your node (recording node or record-only)'}${b.openEnd ? ' · no disconnect time set' : ''}`;
const catDot = (c) => catOf(c)?.dot || 'bg-zinc-500';

// ---- gaps: suggestions and adding
const open = ref(new Set());
const gapKey = (d, g) => `${d.date}:${g.s}`;
function toggleOpen(k) {
  const s = new Set(open.value);
  s.has(k) ? s.delete(k) : (s.add(k), checkFits(suggestionsByGap.value.get(k) || []));
  open.value = s;
}
const suggestionsByGap = computed(() => {
  const out = new Map();
  if (!opt.suggest) return out;
  for (const d of days.value) for (const g of d.gaps) out.set(gapKey(d, g), suggestFor(g, cands.value, d.counted));
  return out;
});
function addHere(g) {
  emit('add', { ...gapPrefill(g, data.value?.nodeTz || tz.id), viewZone: viewTz.value });
}
const adding = ref('');
/** A Net Guide net that repeats every week (it can be added weekly, or for just the one day). */
const isWeekly = (c) => {
  const net = netById.value.get(c.netId);
  return Boolean(net && !net.dates?.length && net.days?.length);
};
const bodyFor = (c, weekly) => autoTuneBody(netById.value.get(c.netId), { recurring: weekly, onceDate: partsIn(data.value?.nodeTz || tz.id, c.s).date });
async function addNet(c, weekly) {
  const net = netById.value.get(c.netId);
  if (!net) return;
  adding.value = c.netId + c.startAt + weekly;
  const r = await attempt(() => api.post('/schedules', bodyFor(c, weekly)), weekly ? `${net.name} added: every week` : `${net.name} added for that day`);
  adding.value = '';
  if (r) load();
}

// "Fits" in a gap only looks at that day; added every week the net runs on its other days too. Ask the
// server's own overlap check (the one that runs on save, 4 weeks ahead) before saying it fits every week.
const fit = ref(new Map()); // netId -> 'checking' | { overlap: [...] } | { error }
async function checkFits(list) {
  const todo = [...new Map(list.filter((c) => isWeekly(c) && !fit.value.has(c.netId)).map((c) => [c.netId, c])).values()];
  if (!todo.length) return;
  fit.value = new Map([...fit.value, ...todo.map((c) => [c.netId, 'checking'])]);
  const r = await api.post('/schedules/overlaps', { drafts: todo.map((c) => bodyFor(c, true)) }).catch(() => null);
  fit.value = new Map([...fit.value, ...todo.map((c, i) => [c.netId, r?.[i] || { error: 'could not check' }])]);
}
const weeklyNote = (c) => {
  const f = fit.value.get(c.netId);
  if (!f || f === 'checking') return { cls: 'text-zinc-500', text: 'checking its other days…' };
  if (f.error) return { cls: 'text-zinc-500', text: '' };
  if (!f.overlap.length) return { cls: 'bg-emerald-500/15 text-emerald-300', text: 'every week: no overlaps' };
  const mins = f.overlap.reduce((t, o) => t + o.minutes, 0);
  return { cls: 'bg-warn-500/15 text-warn-300', text: `every week: overlaps ${f.overlap.map((o) => o.label).join(', ')} on other days (${fmtSpan(mins * MIN)} in 4 weeks)`, clash: true };
};

// ---- overlaps: sit one session out (weekly schedules) or cancel it (one-time)
const schedById = computed(() => new Map(props.schedules.map((s) => [s.id, s])));
const busy = ref('');
async function setSkip(scheduleId, date, on) {
  const s = schedById.value.get(scheduleId);
  if (!s) return;
  const skipDates = on ? [...new Set([...(s.skipDates || []), date])] : (s.skipDates || []).filter((d) => d !== date);
  busy.value = scheduleId + date;
  const r = await attempt(() => api.put(`/schedules/${s.id}`, { skipDates }), on ? `${s.label} skipped on ${dayLabel(date)}` : `${s.label} back on for ${dayLabel(date)}`);
  busy.value = '';
  if (r) load();
}
async function cancelOnce(w) {
  if (!window.confirm(`Delete the one-time schedule "${w.label}" on ${dayLabel(w.date)}?`)) return;
  busy.value = w.scheduleId + w.date;
  const r = await attempt(() => api.del(`/schedules/${w.scheduleId}`), `${w.label} deleted`);
  busy.value = '';
  if (r) load();
}
</script>

<template>
  <div class="space-y-4">
    <!-- options -->
    <div class="flex flex-wrap items-end gap-x-5 gap-y-3">
      <label class="block">
        <span class="label">Days in time zone</span>
        <select v-model="opt.zone" class="input mt-1 w-auto">
          <option value="node">Node time ({{ tz.id }})</option>
          <option value="UTC">UTC</option>
        </select>
      </label>
      <label class="block">
        <span class="label">Show</span>
        <select v-model.number="opt.span" class="input mt-1 w-auto">
          <option :value="7">Next 7 days</option>
          <option :value="14">Next 14 days</option>
          <option :value="28">Next 28 days</option>
          <option :value="42">Next 42 days</option>
        </select>
      </label>
      <label class="flex items-center gap-2 text-sm text-zinc-300"><input v-model="opt.onlyProblems" type="checkbox" /> Only days with gaps or overlaps</label>
      <label class="flex items-center gap-2 text-sm text-zinc-300" title="Schedules on a recording node, or record-only, don't put audio on your node"
        ><input v-model="opt.countAll" type="checkbox" /> Count nets not carried on your node</label
      >
      <label class="flex items-center gap-2 text-sm text-zinc-300"><input v-model="opt.suggest" type="checkbox" /> Suggest Net Guide nets for gaps</label>
    </div>

    <div v-if="error" class="panel px-4 py-3 text-sm text-red-300">Couldn't load the schedule: {{ error }}</div>

    <!-- summary -->
    <section v-if="data" class="panel flex flex-wrap items-center gap-x-6 gap-y-2 px-4 py-3">
      <div v-if="summary.withGaps" class="font-semibold text-amber-400">
        {{ summary.withGaps }} of {{ summary.days }} days have gaps · {{ fmtSpan(summary.uncovered) }} with no net
      </div>
      <div v-else class="font-semibold text-emerald-400">✓ Every day covered</div>
      <div class="text-sm text-zinc-500">
        {{ summary.covered }} of {{ summary.days }} days fully covered<template v-if="summary.overlaps"> · {{ summary.overlaps }} overlap{{ summary.overlaps === 1 ? '' : 's' }}</template>
      </div>
      <div class="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-zinc-400 sm:ml-auto">
        <span class="flex items-center gap-1.5"><i class="cov-key cov-net"></i>Net on your node</span>
        <span class="flex items-center gap-1.5"><i class="cov-key cov-net cov-dashed"></i>Not carried</span>
        <span class="flex items-center gap-1.5"><i class="cov-key cov-gap"></i>Gap: nothing playing</span>
        <span class="flex items-center gap-1.5"><i class="cov-key cov-over"></i>Overlap</span>
      </div>
      <div v-if="sourceDown" class="w-full text-xs text-amber-300">No Net Guide nets to suggest. Turn on the QSO1 import on the Net Guide page, or add nets there.</div>
      <div v-if="opt.zone === 'UTC'" class="w-full text-xs text-zinc-500">Days run midnight to midnight UTC. New schedules are still saved in node time ({{ tz.id }}).</div>
    </section>

    <!-- days -->
    <section v-for="d in shown" :key="d.date" class="panel px-4 py-3">
      <div class="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1">
        <span class="font-semibold text-zinc-100">{{ dayLabel(d.date) }}</span>
        <span v-if="d.date === today" class="text-xs text-zinc-500">today</span>
        <span v-if="!d.gaps.length" class="badge font-sans normal-case tracking-normal bg-emerald-500/15 text-emerald-300">✓ Covered {{ fmtSpan(d.e0 - d.s0) }}</span>
        <span v-else class="badge font-sans normal-case tracking-normal border border-amber-500/50 bg-amber-500/10 text-amber-300">
          {{ d.gaps.length }} gap{{ d.gaps.length === 1 ? '' : 's' }} · {{ fmtSpan(d.uncovered) }} uncovered
        </span>
        <span v-if="d.overlaps.length" class="badge font-sans normal-case tracking-normal bg-red-500/15 text-red-300">{{ d.overlaps.length }} overlap{{ d.overlaps.length === 1 ? '' : 's' }}</span>
        <span v-if="d.e0 - d.s0 !== 864e5" class="text-xs text-zinc-500">({{ fmtSpan(d.e0 - d.s0) }} day: clock change)</span>
      </div>

      <!-- timeline -->
      <div class="relative w-full overflow-hidden rounded-md border border-zinc-800 bg-zinc-950/60" :style="{ height: `${d.lanes * LANE + 4}px` }">
        <button
          v-for="g in d.gaps"
          :key="'g' + g.s"
          class="cov-gap absolute inset-y-0"
          :style="{ left: pct(d, g.s), width: wid(d, g.s, g.e) }"
          :title="`Gap ${range(d, g)}: click to add a net here`"
          @click="addHere(g)"
        ></button>
        <button
          v-for="b in d.items"
          :key="b.id"
          class="cov-net absolute truncate px-1.5 text-left text-xs leading-[26px]"
          :class="[!b.counts && 'cov-dashed', b.openEnd && 'cov-open']"
          :style="{ left: pct(d, b.cs), width: wid(d, b.cs, b.ce), top: `${2 + b.lane * LANE}px`, height: `${LANE - 4}px` }"
          :title="blockTitle(d, b)"
          @click="emit('edit', b.scheduleId)"
        >
          {{ b.label }}
        </button>
        <div v-for="o in d.overlaps" :key="'o' + o.s" class="cov-over pointer-events-none absolute inset-y-0" :style="{ left: pct(d, o.s), width: wid(d, o.s, o.e) }"></div>
      </div>
      <div class="relative mt-1 h-4 text-[10px] font-mono text-zinc-500">
        <span v-for="t in ticks(d)" :key="t.t" class="absolute -translate-x-1/2 first:translate-x-0 last:-translate-x-full" :style="{ left: pct(d, t.t) }">{{ t.label }}</span>
      </div>

      <!-- gaps and overlaps -->
      <ul class="mt-2 space-y-1.5 text-sm">
        <li v-for="o in d.overlaps" :key="'ol' + o.s" class="flex flex-wrap items-baseline gap-x-2">
          <span class="font-semibold text-red-400">Overlap</span>
          <span class="font-mono text-zinc-200">{{ range(d, o) }}</span>
          <span class="text-zinc-500">({{ fmtSpan(o.e - o.s) }})</span>
          <span class="text-zinc-400">{{ o.names.join(' + ') }}</span>
          <template v-for="w in o.who" :key="w.scheduleId + w.date">
            <button v-if="!w.oneTime" class="text-red-300 hover:underline disabled:opacity-50" :disabled="Boolean(busy)" :title="`${w.label} stays scheduled on its other days`" @click="setSkip(w.scheduleId, w.date, true)">
              Skip {{ w.label }} on {{ dayLabel(w.date) }}
            </button>
            <button v-else class="text-red-300 hover:underline disabled:opacity-50" :disabled="Boolean(busy)" @click="cancelOnce(w)">Cancel {{ w.label }}</button>
          </template>
        </li>
        <li v-for="b in d.skipped" :key="'sk' + b.id" class="flex flex-wrap items-baseline gap-x-2">
          <span class="font-semibold text-zinc-400">Skipped</span>
          <span class="font-mono text-zinc-500 line-through">{{ hhmm(viewTz, b.s) }}–{{ hhmm(viewTz, b.e) }}</span>
          <span class="text-zinc-400">{{ b.label }}</span>
          <button class="text-sky-300 hover:underline disabled:opacity-50" :disabled="Boolean(busy)" @click="setSkip(b.scheduleId, b.date, false)">Undo</button>
        </li>
        <li v-for="g in d.gaps" :key="'gl' + g.s">
          <div class="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span class="font-semibold text-amber-400">Gap</span>
            <span class="font-mono text-zinc-200">{{ range(d, g) }}</span>
            <span class="text-zinc-500">({{ fmtSpan(g.e - g.s) }})</span>
            <button class="text-amber-400 hover:underline" @click="addHere(g)">+ Add a net here</button>
            <button
              v-if="opt.suggest && suggestionsByGap.get(gapKey(d, g))?.length"
              class="badge font-sans normal-case tracking-normal border border-sky-500/50 bg-sky-500/10 text-sky-300 hover:bg-sky-500/20"
              :aria-expanded="open.has(gapKey(d, g))"
              @click="toggleOpen(gapKey(d, g))"
            >
              {{ suggestionsByGap.get(gapKey(d, g)).length }} Net Guide net{{ suggestionsByGap.get(gapKey(d, g)).length === 1 ? '' : 's' }} fit
              {{ open.has(gapKey(d, g)) ? '▴' : '▾' }}
            </button>
          </div>
          <ul v-if="open.has(gapKey(d, g))" class="mt-1.5 divide-y divide-zinc-800/80 rounded-md border border-zinc-800 bg-zinc-950/40">
            <li v-for="c in suggestionsByGap.get(gapKey(d, g))" :key="c.netId + c.startAt" class="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2">
              <span class="h-2 w-2 shrink-0 rounded-full" :class="catDot(c.category)"></span>
              <span class="min-w-[10rem] flex-1 font-semibold text-zinc-100">{{ c.name }}</span>
              <span class="font-mono text-xs text-zinc-300">{{ hhmm(viewTz, c.s) }}–{{ hhmm(viewTz, c.e) }}</span>
              <span class="font-mono text-xs text-zinc-500">node {{ c.node }}</span>
              <span class="text-xs text-zinc-500">{{ catOf(c.category)?.label || c.category }}</span>
              <span v-if="!c.clash" class="badge font-sans normal-case tracking-normal bg-emerald-500/15 text-emerald-300">fits {{ isWeekly(c) ? 'this day' : '' }} · {{ c.fill }} min</span>
              <span v-else class="badge font-sans normal-case tracking-normal bg-red-500/15 text-red-300">overlaps {{ c.clashWith.join(', ') }} ({{ c.clash }} min)</span>
              <span v-if="isWeekly(c) && weeklyNote(c).text" class="badge font-sans normal-case tracking-normal" :class="weeklyNote(c).cls">{{ weeklyNote(c).text }}</span>
              <span class="flex gap-1.5">
                <button v-if="isWeekly(c)" class="btn btn-xs" :class="weeklyNote(c).clash ? 'btn-ghost' : 'btn-primary'" :disabled="Boolean(adding)" @click="addNet(c, true)">{{ adding === c.netId + c.startAt + true ? 'Adding…' : 'Add every week' }}</button>
                <button class="btn btn-xs" :class="isWeekly(c) && !weeklyNote(c).clash ? 'btn-ghost' : 'btn-primary'" :disabled="Boolean(adding)" @click="addNet(c, false)">{{ adding === c.netId + c.startAt + false ? 'Adding…' : isWeekly(c) ? 'This day only' : 'Add' }}</button>
              </span>
            </li>
          </ul>
        </li>
      </ul>

      <details v-if="d.items.length" class="mt-2 text-sm">
        <summary class="cursor-pointer text-zinc-500">{{ d.items.length }} net{{ d.items.length === 1 ? '' : 's' }} this day</summary>
        <ul class="mt-1 space-y-0.5">
          <li v-for="b in d.items" :key="'l' + b.id">
            <button class="text-left hover:underline" :class="b.counts ? 'text-zinc-300' : 'text-zinc-500'" @click="emit('edit', b.scheduleId)">
              <span class="font-mono">{{ hhmm(viewTz, b.cs) }}–{{ hhmm(viewTz, b.ce, d.e0) }}</span> {{ b.label }}
              <span class="font-mono text-xs text-zinc-500">node {{ b.node }}</span><span v-if="!b.carried" class="text-xs"> · not carried</span>
            </button>
          </li>
        </ul>
      </details>
    </section>
    <div v-if="data && !shown.length" class="panel px-4 py-8 text-center text-sm text-zinc-500">No days with gaps or overlaps in this window.</div>
    <p class="text-xs text-zinc-500">
      Suggestions come from your Net Guide, including the AllStarLink net list by
      <a href="https://qso1.net/nets/allstarlink" target="_blank" rel="noopener" class="text-zinc-400 underline">QSO One</a>.
    </p>
  </div>
</template>

<style scoped>
.cov-net {
  border-radius: 4px;
  border: 1px solid rgb(var(--c-emerald-500) / 0.8);
  background: rgb(var(--c-emerald-600) / 0.35);
  color: rgb(var(--c-zinc-100));
}
.cov-net:hover {
  background: rgb(var(--c-emerald-600) / 0.55);
}
.cov-dashed {
  border-style: dashed;
  border-color: rgb(var(--c-zinc-500));
  background: rgb(var(--c-zinc-800) / 0.5);
  color: rgb(var(--c-zinc-400));
}
.cov-open {
  border-right-style: dotted;
}
.cov-gap {
  background: repeating-linear-gradient(135deg, rgb(var(--c-amber-500) / 0.45) 0 6px, transparent 6px 12px);
  cursor: pointer;
}
.cov-gap:hover {
  background: repeating-linear-gradient(135deg, rgb(var(--c-amber-500) / 0.7) 0 6px, transparent 6px 12px);
}
.cov-over {
  background: rgb(var(--c-red-500) / 0.35);
  border-left: 2px solid rgb(var(--c-red-500));
  border-right: 2px solid rgb(var(--c-red-500));
}
.cov-key {
  display: inline-block;
  width: 1.4rem;
  height: 0.8rem;
  border-radius: 3px;
}
.cov-key.cov-gap {
  cursor: default;
}
</style>

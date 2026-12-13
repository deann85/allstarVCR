<script setup>
import { ref, computed, onMounted, onUnmounted, watch, nextTick } from 'vue';
import { api } from '../lib/api';
import { live } from '../lib/live';
import { attempt, toast } from '../lib/toast';
import { ctParts, toMin, fromMin, fmtTime, addDays, dowOf, dayIndex, fmtDate, prefs, occursOn, tz } from '../lib/ct';
import { CATEGORIES, catOf } from '../lib/categories';
import Modal from '../components/Modal.vue';
import NetEditor from '../components/NetEditor.vue';
import NetDetails from '../components/NetDetails.vue';
import Qso1Panel from '../components/Qso1Panel.vue';
import RecDot from '../components/RecDot.vue';
import PlayNetButton from '../components/PlayNetButton.vue';
import { useRecordings } from '../lib/recordings';
import { branding } from '../lib/branding';

// Grid geometry
const SLOT_W = 150; // px per 30 minutes
const SLOTS = 48;
const ROW_H = 72;
const LEFT_W = 232;
const HEAD_H = 44;
const PX_PER_MIN = SLOT_W / 30;

const nets = ref([]);
const schedules = ref([]);
const now = ref(ctParts());
const viewDate = ref(now.value.date);
const selected = ref(null);
const editing = ref(null);
const importing = ref(null);
const scroller = ref(null);
const fileInput = ref(null);
const showQso1 = ref(false);
const favorites = ref([]);
const { recordings, load: loadRecordings } = useRecordings();
const refresh = () => {
  load();
  loadRecordings();
};

// Filters (source / active-only / favorites persist per browser)
const search = ref('');
if (!('guideSource' in prefs)) prefs.guideSource = 'all';
if (!('guideActiveOnly' in prefs)) prefs.guideActiveOnly = true;
if (!('guideFavOnly' in prefs)) prefs.guideFavOnly = false;
const SOURCES = [
  { v: 'all', l: 'All' },
  { v: 'mine', l: 'Mine' },
  { v: 'qso1', l: 'QSO1' },
];

async function load() {
  try {
    const [n, s, f] = await Promise.all([api.get('/nets'), api.get('/schedules'), api.get('/favorites')]);
    nets.value = n;
    schedules.value = s;
    favorites.value = f;
  } catch (e) {
    toast(e.message, 'error');
  }
}
let timer;
onMounted(async () => {
  await load();
  timer = setInterval(() => (now.value = ctParts()), 10e3);
  nextTick(scrollToFocus);
});
onUnmounted(() => clearInterval(timer));
watch(() => [live.rev.nets, live.rev.schedules, live.rev.favorites], load);

const favNodes = computed(() => new Set(favorites.value.map((f) => f.node)));
const hasQso1 = computed(() => nets.value.some((n) => n.source?.startsWith('qso1')));
const visibleNets = computed(() => {
  const q = search.value.trim().toLowerCase();
  return nets.value.filter((n) => {
    if (prefs.guideSource === 'mine' && n.source?.startsWith('qso1')) return false;
    if (prefs.guideSource === 'qso1' && !n.source?.startsWith('qso1')) return false;
    if (prefs.guideFavOnly && !favNodes.value.has(n.node)) return false;
    if (q && !`${n.name} ${n.node} ${n.hub} ${n.hubCallsign} ${n.netControl}`.toLowerCase().includes(q)) return false;
    return true;
  });
});

const isToday = computed(() => viewDate.value === now.value.date);
const nowMin = computed(() => now.value.h * 60 + now.value.mi + now.value.s / 60);
const nowAbs = computed(() => dayIndex(now.value.date) * 1440 + nowMin.value);

/** Net occurrences that overlap the given local date, including spill-over from the previous evening. */
function occurrencesFor(date) {
  const prev = addDays(date, -1);
  const out = [];
  for (const net of visibleNets.value) {
    const s = toMin(net.start);
    const e = s + net.duration;
    if (occursOn(net, date)) out.push({ net, occDate: date, from: s, to: Math.min(e, 1440), cont: e > 1440 });
    if (e > 1440 && occursOn(net, prev)) out.push({ net, occDate: prev, from: 0, to: e - 1440, spill: true });
  }
  for (const o of out) {
    const start = dayIndex(o.occDate) * 1440 + toMin(o.net.start);
    const n = nowAbs.value;
    o.state = n >= start + o.net.duration ? 'past' : n >= start ? 'live' : 'upcoming';
    o.key = `${o.net.id}-${o.occDate}`;
  }
  return out;
}

const blocks = computed(() => occurrencesFor(viewDate.value));
const channels = computed(() => {
  const map = new Map();
  const source = prefs.guideActiveOnly ? blocks.value.map((b) => b.net) : visibleNets.value;
  for (const n of source) {
    const c = map.get(n.node) || { node: n.node, hub: '', callsign: '' };
    c.hub ||= n.hub;
    c.netName ||= n.name;
    c.callsign ||= n.hubCallsign;
    map.set(n.node, c);
  }
  return [...map.values()].sort((a, b) => Number(a.node) - Number(b.node));
});
const byNode = computed(() => {
  const m = {};
  for (const b of blocks.value) (m[b.net.node] ||= []).push(b);
  return m;
});
const linked = computed(() => new Map((live.status?.connections || []).map((c) => [c.node, c])));
const tunedNets = computed(() => new Set(schedules.value.filter((s) => s.enabled && s.netId).map((s) => s.netId)));

const todayOcc = computed(() => occurrencesFor(now.value.date).sort((a, b) => a.from - b.from));
const onAirAll = computed(() => todayOcc.value.filter((o) => o.state === 'live'));
const onAir = computed(() => onAirAll.value.slice(0, 6));
const upNext = computed(() => {
  const list = todayOcc.value.filter((o) => o.state === 'upcoming' && !o.spill);
  if (list.length < 3) list.push(...occurrencesFor(addDays(now.value.date, 1)).filter((o) => !o.spill).sort((a, b) => a.from - b.from));
  return list.slice(0, 4);
});

const weekStrip = computed(() => Array.from({ length: 7 }, (_, i) => addDays(now.value.date, i)));
const slotLabel = (i) => fmtTime(fromMin(i * 30), prefs.h24);
const gridBg = `repeating-linear-gradient(to right, rgb(var(--c-zinc-700) / .55) 0 1px, transparent 1px ${SLOT_W}px), repeating-linear-gradient(to right, transparent 0 ${SLOT_W / 2}px, rgb(var(--c-zinc-800) / .6) ${SLOT_W / 2}px ${SLOT_W / 2 + 1}px, transparent ${SLOT_W / 2 + 1}px ${SLOT_W}px)`;

function scrollToFocus() {
  const el = scroller.value;
  if (!el) return;
  let min = 18 * 60; // evening prime time for nets
  if (isToday.value) min = nowMin.value - 45;
  else if (blocks.value.length) min = Math.min(...blocks.value.map((b) => b.from)) - 30;
  el.scrollTo({ left: Math.max(0, min * PX_PER_MIN), behavior: 'smooth' });
}
watch(viewDate, () => nextTick(scrollToFocus));

// ---------------------------------------------------------------- month view
// A calendar of the month: by default only nets on specific dates (monthly nets such as "2nd Tuesday",
// one-offs), which the day grid makes easy to miss; weekly nets can be added with a checkbox.
if (!('guideView' in prefs)) prefs.guideView = 'day';
if (!('guideMonthWeekly' in prefs)) prefs.guideMonthWeekly = false;
const isMonth = computed(() => prefs.guideView === 'month');
const month = ref(now.value.date.slice(0, 7)); // 'YYYY-MM'
const MONTH_MAX = 4; // nets listed per day cell; the rest behind "+N more"
const monthLabel = computed(() => fmtDate(`${month.value}-01`, { month: 'long', year: 'numeric' }));
const monthCells = computed(() => {
  const first = `${month.value}-01`;
  const [y, m] = month.value.split('-').map(Number);
  const days = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const lead = dowOf(first); // weeks start on Sunday
  return Array.from({ length: Math.ceil((lead + days) / 7) * 7 }, (_, i) => {
    const date = addDays(first, i - lead);
    const items = occurrencesFor(date)
      .filter((o) => !o.spill && (prefs.guideMonthWeekly || o.net.dates?.length))
      .sort((a, b) => a.from - b.from || a.net.name.localeCompare(b.net.name));
    return { date, inMonth: date.slice(0, 7) === month.value, items };
  });
});
const monthTotal = computed(() => monthCells.value.filter((c) => c.inMonth).reduce((n, c) => n + c.items.length, 0));
// Monthly nets from QSO1 carry their dates for the next few months only (re-synced daily).
const datesKnownUntil = computed(() => {
  let last = '';
  for (const n of visibleNets.value) for (const d of n.dates || []) if (d > last) last = d;
  return last;
});
function shiftMonth(n) {
  const [y, m] = month.value.split('-').map(Number);
  month.value = new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 7);
}
const thisMonth = () => (month.value = now.value.date.slice(0, 7));
function openDay(date) {
  viewDate.value = date;
  prefs.guideView = 'day';
}
function setView(v) {
  if (v === 'month') month.value = viewDate.value.slice(0, 7);
  prefs.guideView = v;
}
watch(isMonth, (m) => !m && nextTick(scrollToFocus));

const shift = (n) => (viewDate.value = addDays(viewDate.value, n));
const goToday = () => {
  if (viewDate.value === now.value.date) scrollToFocus();
  viewDate.value = now.value.date;
};

const blankNet = () => ({
  name: '',
  netControl: '',
  description: '',
  node: '',
  hub: '',
  hubCallsign: '',
  days: [dowOf(viewDate.value)],
  dates: [],
  website: "",
  start: '19:00',
  duration: 60,
  category: 'general',
});
async function saveNet(n) {
  const r = n.id ? await attempt(() => api.put(`/nets/${n.id}`, n), 'Net saved') : await attempt(() => api.post('/nets', n), 'Net added');
  if (r) {
    editing.value = null;
    selected.value = null;
    load();
  }
}
async function removeNet(id) {
  if (await attempt(() => api.del(`/nets/${id}`), 'Net deleted')) {
    editing.value = null;
    selected.value = null;
    load();
  }
}
function openEditor(net) {
  selected.value = null;
  editing.value = JSON.parse(JSON.stringify(net));
}

// --- import / export
const exportNets = () => (window.location.href = '/api/nets-export');
function onFile(e) {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const j = JSON.parse(reader.result);
      const list = Array.isArray(j) ? j : j.nets;
      if (!Array.isArray(list)) throw new Error('File has no "nets" array');
      importing.value = { name: file.name, nets: list };
    } catch (err) {
      toast(`Import failed: ${err.message}`, 'error');
    }
  };
  reader.readAsText(file);
}
async function doImport(replace) {
  const r = await attempt(() => api.post('/nets-import', { nets: importing.value.nets, replace }));
  if (r) {
    toast(`Imported ${r.imported} nets${r.errors.length ? `, ${r.errors.length} skipped` : ''}`, r.errors.length ? 'warn' : 'ok', 8000);
    if (r.errors.length) console.warn('Import errors', r.errors);
    importing.value = null;
    load();
  }
}
</script>

<template>
  <div class="space-y-4">
    <!-- Club banner (branding pack) -->
    <div v-if="branding" class="panel flex flex-wrap items-center gap-4 border-t-4 border-t-amber-500 p-4">
      <img :src="branding.logo" :alt="branding.name" class="h-16 max-w-[10rem] object-contain" />
      <div class="min-w-0 flex-1">
        <div class="text-xl font-bold text-zinc-100">{{ branding.name }} <span class="font-normal text-amber-400">Net Guide</span></div>
        <div v-if="branding.tagline" class="text-sm text-zinc-400">{{ branding.tagline }}</div>
      </div>
      <a v-if="branding.website" :href="branding.website" target="_blank" rel="noopener" class="text-sm text-amber-400 hover:underline">{{ branding.website.replace(/^https?:\/\//, '') }}</a>
    </div>

    <!-- Toolbar -->
    <div class="flex flex-wrap items-center gap-3">
      <h1 class="mr-1 text-lg font-semibold text-zinc-100">Net Guide</h1>
      <div class="flex overflow-hidden rounded-md border border-zinc-700 text-xs" role="tablist" aria-label="Guide view">
        <button
          v-for="v in [{ v: 'day', l: 'Day' }, { v: 'month', l: 'Month' }]"
          :key="v.v"
          role="tab"
          :aria-selected="prefs.guideView === v.v"
          class="px-3 py-1.5 font-semibold"
          :class="prefs.guideView === v.v ? 'bg-amber-500 text-zinc-950' : 'text-zinc-400 hover:bg-zinc-800'"
          @click="setView(v.v)"
        >
          {{ v.l }}
        </button>
      </div>
      <template v-if="isMonth">
        <div class="flex items-center gap-1 rounded-lg border border-zinc-800 bg-zinc-900/60 p-1">
          <button class="btn btn-ghost btn-xs" aria-label="Previous month" title="Previous month" @click="shiftMonth(-1)">
            <svg viewBox="0 0 10 16" class="h-3.5 w-2.5" aria-hidden="true"><path d="M8 2 L2 8 L8 14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" /></svg>
          </button>
          <span class="min-w-[9rem] text-center text-sm font-semibold text-zinc-100">{{ monthLabel }}</span>
          <button class="btn btn-ghost btn-xs" aria-label="Next month" title="Next month" @click="shiftMonth(1)">
            <svg viewBox="0 0 10 16" class="h-3.5 w-2.5" aria-hidden="true"><path d="M2 2 L8 8 L2 14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" /></svg>
          </button>
        </div>
        <button v-if="month !== now.date.slice(0, 7)" class="btn btn-xs" @click="thisMonth">This month</button>
      </template>
      <div v-else class="flex items-center gap-1 rounded-lg border border-zinc-800 bg-zinc-900/60 p-1">
        <button class="btn btn-ghost btn-xs" aria-label="Previous day" title="Previous day" @click="shift(-1)">
          <svg viewBox="0 0 10 16" class="h-3.5 w-2.5" aria-hidden="true"><path d="M8 2 L2 8 L8 14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" /></svg>
        </button>
        <button
          v-for="d in weekStrip"
          :key="d"
          class="hidden rounded-md px-2.5 py-1 text-center text-xs leading-tight transition sm:block"
          :class="d === viewDate ? 'bg-amber-500 text-zinc-950' : 'text-zinc-400 hover:bg-zinc-800'"
          @click="viewDate = d"
        >
          <div class="font-semibold">{{ d === now.date ? 'Today' : fmtDate(d, { weekday: 'short' }) }}</div>
          <div class="font-mono text-[10px] opacity-75">{{ fmtDate(d, { month: 'numeric', day: 'numeric' }) }}</div>
        </button>
        <button class="btn btn-ghost btn-xs" aria-label="Next day" title="Next day" @click="shift(1)">
          <svg viewBox="0 0 10 16" class="h-3.5 w-2.5" aria-hidden="true"><path d="M2 2 L8 8 L2 14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" /></svg>
        </button>
      </div>
      <template v-if="!isMonth">
        <button v-if="!isToday" class="btn btn-xs" @click="goToday">Back to today</button>
        <div class="font-mono text-sm text-zinc-300">{{ fmtDate(viewDate) }} <span class="text-amber-400">{{ tz.abbr }}</span></div>
      </template>
      <div class="ml-auto flex flex-wrap gap-2">
        <button class="btn btn-xs border-violet-700 text-violet-200 hover:bg-violet-900/50" @click="showQso1 = true">QSO1 Directory</button>
        <button class="btn btn-xs" @click="exportNets">Export JSON</button>
        <button class="btn btn-xs" @click="fileInput.click()">Import JSON</button>
        <input ref="fileInput" type="file" accept="application/json,.json" class="hidden" @change="onFile" />
        <button class="btn btn-primary btn-xs" @click="editing = blankNet()">+ Add Net</button>
      </div>
    </div>

    <!-- Filters -->
    <div class="flex flex-wrap items-center gap-2">
      <input v-model="search" class="input w-64 py-1.5" type="search" placeholder="Search net, node, hub, NCS…" aria-label="Search nets" />
      <div class="flex overflow-hidden rounded-md border border-zinc-700 text-xs">
        <button
          v-for="s in SOURCES"
          :key="s.v"
          class="px-3 py-1.5 font-semibold"
          :class="prefs.guideSource === s.v ? 'bg-amber-500 text-zinc-950' : 'text-zinc-400 hover:bg-zinc-800'"
          @click="prefs.guideSource = s.v"
        >
          {{ s.l }}
        </button>
      </div>
      <label v-if="!isMonth" class="flex items-center gap-1.5 text-xs text-zinc-300">
        <input v-model="prefs.guideActiveOnly" type="checkbox" class="accent-amber-500" /> Only channels with nets this day
      </label>
      <label v-else class="flex items-center gap-1.5 text-xs text-zinc-300">
        <input v-model="prefs.guideMonthWeekly" type="checkbox" class="accent-amber-500" /> Weekly nets too
      </label>
      <label class="flex items-center gap-1.5 text-xs text-zinc-300">
        <input v-model="prefs.guideFavOnly" type="checkbox" class="accent-amber-500" /> Favorites only
      </label>
      <span v-if="!isMonth" class="ml-auto font-mono text-xs text-zinc-500">{{ channels.length }} channels · {{ blocks.length }} nets this day</span>
      <span v-else class="ml-auto font-mono text-xs text-zinc-500">
        {{ monthTotal }} {{ prefs.guideMonthWeekly ? 'nets' : 'monthly / special-date nets' }} in {{ monthLabel }}
      </span>
    </div>

    <!-- On air / Up next -->
    <div class="grid grid-cols-1 gap-3 md:grid-cols-2">
      <div class="panel p-3">
        <div class="panel-title !mb-2"><span class="text-red-400">● On the Air Now</span></div>
        <div v-if="!onAir.length" class="text-sm text-zinc-500">No nets in progress.</div>
        <div v-for="o in onAir" :key="o.key" class="flex w-full items-center gap-3 rounded-md px-2 py-1.5 hover:bg-zinc-800/60">
          <PlayNetButton v-if="o.net.node" :node="o.net.node" />
          <RecDot size="md" :block="o" :schedules="schedules" :recordings="recordings" @changed="refresh" />
          <button class="flex min-w-0 flex-1 items-center gap-3 text-left" @click="selected = o">
            <span class="flex-1 truncate font-medium text-zinc-100">{{ o.net.name }}</span>
            <span class="font-mono text-sm text-amber-300">{{ o.net.node }}</span>
            <span class="font-mono text-xs text-zinc-500">until {{ fmtTime(fromMin(toMin(o.net.start) + o.net.duration), prefs.h24) }}</span>
          </button>
        </div>
        <div v-if="onAirAll.length > onAir.length" class="px-2 pt-1 text-xs text-zinc-500">+{{ onAirAll.length - onAir.length }} more on the air (see the guide below)</div>
      </div>
      <div class="panel p-3">
        <div class="panel-title !mb-2"><span>Up Next</span></div>
        <div v-if="!upNext.length" class="text-sm text-zinc-500">Nothing else scheduled today.</div>
        <div v-for="o in upNext" :key="o.key" class="flex w-full items-center gap-3 rounded-md px-2 py-1.5 hover:bg-zinc-800/60">
          <PlayNetButton v-if="o.net.node" :node="o.net.node" />
          <RecDot size="md" :block="o" :schedules="schedules" :recordings="recordings" @changed="refresh" />
          <button class="flex min-w-0 flex-1 items-center gap-3 text-left" @click="selected = o">
            <span class="h-2 w-2 shrink-0 rounded-full" :class="catOf(o.net.category).dot"></span>
            <span class="w-20 font-mono text-xs text-zinc-400">
              {{ o.occDate !== now.date ? 'Tmrw ' : '' }}{{ fmtTime(o.net.start, prefs.h24) }}
            </span>
            <span class="flex-1 truncate font-medium text-zinc-100">{{ o.net.name }}</span>
            <span v-if="tunedNets.has(o.net.id)" class="badge bg-violet-500/20 text-violet-300">auto</span>
            <span class="font-mono text-sm text-amber-300">{{ o.net.node }}</span>
          </button>
        </div>
      </div>
    </div>

    <!-- Month calendar -->
    <div v-if="isMonth" class="guide-scroll overflow-x-auto rounded-xl border border-zinc-800 bg-zinc-950">
      <div class="grid min-w-[46rem] grid-cols-7">
        <div
          v-for="d in ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']"
          :key="d"
          class="border-b border-zinc-800 bg-zinc-900 px-2 py-1.5 text-center text-xs font-semibold uppercase tracking-wide text-zinc-400"
        >
          {{ d }}
        </div>
        <div
          v-for="c in monthCells"
          :key="c.date"
          class="min-h-[7.5rem] border-b border-r border-zinc-800/80 p-1.5"
          :class="[c.inMonth ? '' : 'bg-zinc-900/40 opacity-50', c.date === now.date ? 'bg-amber-500/5 ring-1 ring-inset ring-amber-500/60' : '']"
        >
          <button
            class="mb-1 rounded px-1 font-mono text-xs hover:bg-zinc-800"
            :class="c.date === now.date ? 'font-bold text-amber-400' : 'text-zinc-400'"
            :title="`Open ${fmtDate(c.date)} in the day guide`"
            @click="openDay(c.date)"
          >
            {{ Number(c.date.slice(8)) }}
          </button>
          <button
            v-for="o in c.items.slice(0, MONTH_MAX)"
            :key="o.key"
            class="flex w-full items-center gap-1.5 rounded px-1 py-0.5 text-left text-xs hover:bg-zinc-800"
            :class="o.state === 'past' ? 'opacity-50' : ''"
            :title="`${fmtTime(o.net.start, prefs.h24)} ${o.net.name} (node ${o.net.node})`"
            @click="selected = o"
          >
            <span class="h-1.5 w-1.5 shrink-0 rounded-full" :class="o.state === 'live' ? 'bg-red-500' : catOf(o.net.category).dot"></span>
            <span class="shrink-0 font-mono text-[10px] text-zinc-500">{{ fmtTime(o.net.start, prefs.h24) }}</span>
            <span class="truncate text-zinc-200">{{ o.net.name }}</span>
          </button>
          <button v-if="c.items.length > MONTH_MAX" class="px-1 text-[11px] text-amber-400 hover:underline" @click="openDay(c.date)">
            +{{ c.items.length - MONTH_MAX }} more
          </button>
        </div>
      </div>
    </div>
    <p v-if="isMonth" class="text-xs text-zinc-500">
      Click a net for details, or a day number for that day's guide.
      <template v-if="!prefs.guideMonthWeekly">Weekly nets are left out so monthly ones stand out; tick "Weekly nets too" to see everything.</template>
      <template v-if="datesKnownUntil && datesKnownUntil < `${month}-31`">
        Monthly nets are known through {{ fmtDate(datesKnownUntil, { month: 'short', day: 'numeric', year: 'numeric' }) }} (the QSO1 sync adds later dates as they come up).
      </template>
    </p>

    <!-- Guide grid -->
    <div v-if="!isMonth" ref="scroller" class="guide-scroll relative max-h-[68vh] overflow-auto rounded-xl border border-zinc-800 bg-zinc-950">
      <div class="relative" :style="{ width: `${LEFT_W + SLOTS * SLOT_W}px` }">
        <!-- header row (sticky top) -->
        <div class="sticky top-0 z-30 flex border-b border-zinc-700 bg-zinc-900" :style="{ height: `${HEAD_H}px` }">
          <div
            class="sticky left-0 z-40 flex shrink-0 items-center justify-between border-r border-zinc-700 bg-zinc-900 px-3"
            :style="{ width: `${LEFT_W}px` }"
          >
            <span class="label">Channel</span>
            <span class="font-mono text-[11px] font-bold text-amber-400">{{ now.zone || tz.abbr }}</span>
          </div>
          <div
            v-for="i in SLOTS"
            :key="i"
            class="flex shrink-0 items-center border-l border-zinc-800 px-2 font-mono text-xs"
            :class="(i - 1) % 2 === 0 ? 'text-zinc-200' : 'text-zinc-500'"
            :style="{ width: `${SLOT_W}px` }"
          >
            {{ slotLabel(i - 1) }}
          </div>
          <!-- current-time marker in header -->
          <div
            v-if="isToday"
            class="pointer-events-none absolute bottom-0 z-[35] -translate-x-1/2 rounded-t bg-red-500 px-1.5 py-0.5 font-mono text-[10px] font-bold text-white"
            :style="{ left: `${LEFT_W + nowMin * PX_PER_MIN}px` }"
          >
            {{ fmtTime(fromMin(nowMin), prefs.h24) }}
          </div>
        </div>

        <!-- channel rows -->
        <div v-for="ch in channels" :key="ch.node" class="flex border-b border-zinc-800/80" :style="{ height: `${ROW_H}px` }">
          <div
            class="sticky left-0 z-20 flex shrink-0 flex-col justify-center border-r border-zinc-700 bg-zinc-900 px-3"
            :style="{ width: `${LEFT_W}px` }"
          >
            <div class="flex items-center gap-2">
              <PlayNetButton :node="ch.node" size="sm" />
              <span class="font-mono text-base font-bold tracking-wider text-amber-400">{{ ch.node }}</span>
              <span v-if="linked.get(ch.node)" class="badge bg-emerald-500/20 text-emerald-300" :title="`Linked: ${linked.get(ch.node).mode}`">
                {{ linked.get(ch.node).keyed ? '● TX' : 'linked' }}
              </span>
            </div>
            <div class="truncate text-sm text-zinc-200">{{ ch.hub || ch.callsign || ch.netName || '—' }}</div>
            <div class="font-mono text-[11px] text-zinc-500">{{ ch.callsign }}</div>
          </div>
          <div class="relative shrink-0" :style="{ width: `${SLOTS * SLOT_W}px`, backgroundImage: gridBg }">
            <div
              v-for="b in byNode[ch.node] || []"
              :key="b.key"
              role="button"
              tabindex="0"
              class="absolute bottom-1.5 top-1.5 z-10 cursor-pointer overflow-clip rounded-md border-l-4 px-2.5 py-1 text-left shadow-md transition focus:outline-none focus:ring-2 focus:ring-amber-400"
              :class="[catOf(b.net.category).block, b.state === 'past' && 'opacity-40 saturate-50', b.state === 'live' && 'ring-2 ring-red-500/80']"
              :style="{ left: `${b.from * PX_PER_MIN + 2}px`, width: `${Math.max(24, (b.to - b.from) * PX_PER_MIN - 4)}px` }"
              :title="`${b.net.name} · ${fmtTime(b.net.start, prefs.h24)} · ${b.net.duration} min`"
              @click="selected = b"
              @keydown.enter="selected = b"
            >
              <!-- sticky label: stays readable when the block's start is scrolled under the channel column -->
              <div class="sticky w-fit max-w-full" :style="{ left: `${LEFT_W + 10}px` }">
                <div class="flex items-center gap-1.5">
                  <RecDot v-if="!b.spill" :block="b" :schedules="schedules" :recordings="recordings" @changed="refresh" />
                  <span v-if="b.state === 'live'" class="badge shrink-0 animate-pulse bg-red-600 px-1 text-white">live</span>
                  <span v-if="tunedNets.has(b.net.id)" class="badge shrink-0 bg-black/40 px-1 text-violet-200" title="Auto-Tune scheduled">auto</span>
                  <span class="truncate text-sm font-semibold text-white">{{ b.spill ? '… ' : '' }}{{ b.net.name }}{{ b.cont ? ' …' : '' }}</span>
                </div>
                <div class="truncate font-mono text-[11px] text-white/70">
                  {{ fmtTime(b.net.start, prefs.h24) }}–{{ fmtTime(fromMin(toMin(b.net.start) + b.net.duration), prefs.h24) }}
                  <span v-if="b.net.netControl"> · NCS {{ b.net.netControl }}</span>
                </div>
              </div>
            </div>
          </div>
        </div>

        <div v-if="!channels.length" class="sticky left-0 px-6 py-16 text-center text-zinc-500" :style="{ width: 'min(100vw - 3rem, 48rem)' }">
          <template v-if="nets.length">No nets match these filters on this day.</template>
          <template v-else>
            No nets in the guide yet.
            <button class="ml-1 text-amber-400 hover:underline" @click="editing = blankNet()">Add a net</button>,
            <button class="text-violet-300 hover:underline" @click="showQso1 = true">sync the QSO1 directory</button>, or import a JSON file.
          </template>
        </div>

        <!-- current-time line (below sticky column and header, above blocks) -->
        <div
          v-if="isToday && channels.length"
          class="pointer-events-none absolute bottom-0 z-[15] w-0.5 bg-red-500 shadow-glow-red"
          :style="{ left: `${LEFT_W + nowMin * PX_PER_MIN - 1}px`, top: `${HEAD_H}px` }"
        ></div>
      </div>
    </div>

    <!-- Legend -->
    <div class="flex flex-wrap gap-x-4 gap-y-1 text-xs text-zinc-400">
      <span v-for="(c, id) in CATEGORIES" :key="id" class="flex items-center gap-1.5">
        <span class="h-2.5 w-2.5 rounded-sm" :class="c.dot"></span>{{ c.label }}
      </span>
      <span v-if="hasQso1" class="ml-auto text-zinc-500">
        Net listings from <a href="https://qso1.net/nets/allstarlink" target="_blank" rel="noopener" class="text-violet-300 hover:underline">QSO One</a>,
        used with permission.
      </span>
    </div>

    <Modal v-if="showQso1" title="QSO1 Net Directory" @close="showQso1 = false">
      <Qso1Panel />
    </Modal>

    <Modal v-if="selected" drawer :title="selected.net.name" @close="selected = null">
      <NetDetails :block="selected" :schedules="schedules" :recordings="recordings" @edit="openEditor" @changed="refresh" />
    </Modal>
    <Modal v-if="editing" wide :title="editing.id ? 'Edit Net' : 'Add Net'" @close="editing = null">
      <NetEditor :initial="editing" @save="saveNet" @remove="removeNet" @cancel="editing = null" />
    </Modal>
    <Modal v-if="importing" title="Import Nets" @close="importing = null">
      <p class="text-sm text-zinc-300">
        <span class="font-mono text-amber-300">{{ importing.name }}</span> contains <b>{{ importing.nets.length }}</b> nets.
      </p>
      <p class="mt-2 text-xs text-zinc-500">
        Merge adds them and updates nets with the same id. Replace deletes all current nets first. Entries that don't validate are skipped.
      </p>
      <div class="mt-5 flex justify-end gap-2">
        <button class="btn btn-ghost" @click="importing = null">Cancel</button>
        <button class="btn btn-danger" @click="doImport(true)">Replace all</button>
        <button class="btn btn-primary" @click="doImport(false)">Merge</button>
      </div>
    </Modal>
  </div>
</template>

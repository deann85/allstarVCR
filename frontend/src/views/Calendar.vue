<script setup>
import { ref, computed, onMounted, onUnmounted, watch } from 'vue';
import { api } from '../lib/api';
import { live } from '../lib/live';
import { attempt } from '../lib/toast';
import { ctParts, toMin, fmtTime, fmtDate, addDays, prefs, tz } from '../lib/ct';
import { catOf } from '../lib/categories';
import Modal from '../components/Modal.vue';
import WidgetPanel from '../components/WidgetPanel.vue';

const DAYS = 7;
const HOUR_H = 44;
const occ = ref([]);
const now = ref(ctParts());
const selected = ref(null);
let timer;

async function load() {
  try {
    occ.value = (await api.get(`/calendar?days=${DAYS}`)).occurrences;
  } catch {
    /* keep last */
  }
}
onMounted(() => {
  load();
  timer = setInterval(() => {
    now.value = ctParts();
    load();
  }, 60e3);
});
onUnmounted(() => clearInterval(timer));
watch(() => [live.rev.schedules, live.rev.nets, live.rev.dvSchedules], load);

const dates = computed(() => Array.from({ length: DAYS }, (_, i) => addDays(now.value.date, i)));

/** Per-day drawable segments; overnight sessions are split at midnight. */
const segments = computed(() => {
  const byDay = Object.fromEntries(dates.value.map((d) => [d, []]));
  for (const o of occ.value) {
    const s = toMin(o.start);
    const open = !o.end; // no disconnect time: draw one hour, faded
    const e = open ? s + 60 : toMin(o.end);
    if (o.endDate && o.endDate !== o.date) {
      if (byDay[o.date]) byDay[o.date].push({ o, from: s, to: 1440, cont: true });
      if (byDay[o.endDate]) byDay[o.endDate].push({ o, from: 0, to: e, spill: true });
    } else if (byDay[o.date]) byDay[o.date].push({ o, from: s, to: Math.min(e, 1440), open });
  }
  // lanes for overlapping sessions
  for (const list of Object.values(byDay)) {
    list.sort((a, b) => a.from - b.from || b.to - a.to);
    const laneEnds = [];
    for (const seg of list) {
      let lane = laneEnds.findIndex((end) => end <= seg.from);
      if (lane < 0) lane = laneEnds.length;
      laneEnds[lane] = seg.to;
      seg.lane = lane;
    }
    for (const seg of list) seg.lanes = Math.max(1, ...list.filter((x) => x.from < seg.to && x.to > seg.from).map((x) => x.lane + 1));
  }
  return byDay;
});

const hourRange = computed(() => {
  let lo = 6 * 60;
  let hi = 24 * 60;
  for (const list of Object.values(segments.value)) for (const s of list) lo = Math.min(lo, s.from);
  return [Math.floor(lo / 60), Math.ceil(hi / 60)];
});
const hours = computed(() => Array.from({ length: hourRange.value[1] - hourRange.value[0] }, (_, i) => hourRange.value[0] + i));
const topPx = (min) => ((min - hourRange.value[0] * 60) / 60) * HOUR_H;
const nowMin = computed(() => now.value.h * 60 + now.value.mi);

const byDayList = computed(() => dates.value.map((d) => ({ date: d, items: occ.value.filter((o) => o.date === d) })));
const counts = computed(() => ({
  total: occ.value.filter((o) => o.state !== 'past').length,
  pub: occ.value.filter((o) => o.state !== 'past' && o.public && !o.recordOnly).length,
}));

function blockCls(o) {
  if (o.kind === 'dv') return 'border-violet-400/80 bg-violet-900/70';
  if (o.recordOnly) return 'border-red-500/80 bg-red-950/60 border-dashed';
  return o.mode === 'monitor' ? 'border-sky-400/80 bg-sky-900/70' : 'border-emerald-400/80 bg-emerald-900/70';
}
const range = (o) => `${fmtTime(o.start, prefs.h24)}${o.end ? `–${fmtTime(o.end, prefs.h24)}` : ' →'}`;
const title = (o) => o.net?.name || o.label;
/** Where it is: "node 2560", or for a digital voice (hamVCR) net its room or talkgroup. */
const where = (o) => (o.kind === 'dv' ? o.dv.target : `node ${o.node}`);
const how = (o) => (o.kind === 'dv' ? 'digital voice (hamVCR)' : o.recordOnly ? 'record only' : o.mode);

async function patch(o, body, msg) {
  const r = await attempt(() => api.put(`/${o.kind === 'dv' ? 'dvSchedules' : 'schedules'}/${o.scheduleId}`, body), msg);
  if (r) {
    await load();
    selected.value = occ.value.find((x) => x.id === o.id) || null;
  }
}
</script>

<template>
  <div class="space-y-4">
    <div class="flex flex-wrap items-end justify-between gap-3">
      <div>
        <h1 class="text-lg font-semibold text-zinc-100">Calendar</h1>
        <p class="text-sm text-zinc-500">
          Your AllStar and digital voice schedules for the next 7 days ({{ tz.name }}) · {{ counts.total }} sessions, {{ counts.pub }} on your public widget
        </p>
      </div>
      <div class="flex flex-wrap items-center gap-3 text-xs text-zinc-400">
        <span class="flex items-center gap-1.5"><i class="h-3 w-3 rounded-sm border border-emerald-400 bg-emerald-900"></i>Transceive</span>
        <span class="flex items-center gap-1.5"><i class="h-3 w-3 rounded-sm border border-sky-400 bg-sky-900"></i>Monitor</span>
        <span class="flex items-center gap-1.5"><i class="h-3 w-3 rounded-sm border border-dashed border-red-500 bg-red-950"></i>Record only</span>
        <span class="flex items-center gap-1.5"><i class="h-3 w-3 rounded-sm border border-violet-400 bg-violet-900"></i>Digital voice</span>
        <span class="flex items-center gap-1.5"><b class="text-red-400">●</b> Recorded</span>
        <span class="flex items-center gap-1.5"><b class="text-amber-400">◉</b> On public widget</span>
      </div>
    </div>

    <!-- Week grid -->
    <section class="panel overflow-x-auto">
      <div class="min-w-[880px]">
        <div class="sticky top-0 z-20 grid grid-cols-[3.5rem_repeat(7,minmax(0,1fr))] border-b border-zinc-800 bg-zinc-900">
          <div></div>
          <div
            v-for="d in dates"
            :key="d"
            class="border-l border-zinc-800 px-2 py-2 text-center"
            :class="d === now.date ? 'text-amber-400' : 'text-zinc-300'"
          >
            <div class="text-xs font-semibold uppercase tracking-wider">{{ d === now.date ? 'Today' : fmtDate(d, { weekday: 'short' }) }}</div>
            <div class="font-mono text-[11px] opacity-70">{{ fmtDate(d, { month: 'short', day: 'numeric' }) }}</div>
          </div>
        </div>
        <div class="relative grid grid-cols-[3.5rem_repeat(7,minmax(0,1fr))]">
          <!-- hour labels -->
          <div>
            <div v-for="h in hours" :key="h" class="pr-2 text-right font-mono text-[10px] text-zinc-500" :style="{ height: `${HOUR_H}px` }">
              <span class="relative -top-1.5">{{ fmtTime(`${String(h).padStart(2, '0')}:00`, prefs.h24) }}</span>
            </div>
          </div>
          <!-- day columns -->
          <div
            v-for="d in dates"
            :key="d"
            class="relative border-l border-zinc-800"
            :class="d === now.date && 'bg-amber-500/[0.03]'"
            :style="{
              height: `${hours.length * HOUR_H}px`,
              backgroundImage: `repeating-linear-gradient(to bottom, rgb(var(--c-zinc-700) / .45) 0 1px, transparent 1px ${HOUR_H}px)`,
            }"
          >
            <button
              v-for="(s, i) in segments[d]"
              :key="i"
              class="absolute overflow-hidden rounded-md border-l-4 px-1.5 py-0.5 text-left text-[11px] leading-tight shadow transition hover:brightness-125 focus:outline-none focus:ring-2 focus:ring-amber-400"
              :class="[blockCls(s.o), s.o.state === 'past' && 'opacity-40', s.o.state === 'live' && 'ring-2 ring-red-500/80', s.open && 'opacity-70']"
              :style="{
                top: `${topPx(s.from) + 1}px`,
                height: `${Math.max(18, ((s.to - s.from) / 60) * HOUR_H - 2)}px`,
                left: `calc(${(s.lane / s.lanes) * 100}% + 2px)`,
                width: `calc(${100 / s.lanes}% - 4px)`,
              }"
              :title="`${title(s.o)} · ${range(s.o)} · ${where(s.o)}`"
              @click="selected = s.o"
            >
              <div class="flex items-center gap-1">
                <span v-if="s.o.state === 'live'" class="badge animate-pulse bg-red-600 px-1 text-white">live</span>
                <b v-if="s.o.record" class="text-red-400">●</b>
                <b v-if="s.o.public && !s.o.recordOnly" class="text-amber-400" title="On public widget">◉</b>
                <span class="truncate font-semibold text-white">{{ s.spill ? '… ' : '' }}{{ title(s.o) }}</span>
              </div>
              <div class="truncate font-mono text-[10px] text-white/70">{{ range(s.o) }} · {{ s.o.kind === 'dv' ? s.o.dv.short : s.o.node }}</div>
            </button>
            <div
              v-if="d === now.date && nowMin >= hourRange[0] * 60"
              class="pointer-events-none absolute left-0 right-0 z-10 h-0.5 bg-red-500 shadow-glow-red"
              :style="{ top: `${topPx(nowMin)}px` }"
            ></div>
          </div>
        </div>
      </div>
    </section>

    <div class="grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(0,32rem)]">
      <!-- Agenda -->
      <section class="panel p-4">
        <div class="panel-title"><span>Agenda</span></div>
        <div v-if="!occ.length" class="py-6 text-center text-sm text-zinc-500">
          Nothing scheduled this week. Use <router-link to="/guide" class="text-amber-400 hover:underline">Auto-Tune in the Net Guide</router-link> or the
          <router-link to="/scheduler" class="text-amber-400 hover:underline">Scheduler</router-link>.
        </div>
        <div v-for="g in byDayList" :key="g.date">
          <template v-if="g.items.length">
            <div class="mt-3 text-[11px] font-bold uppercase tracking-widest" :class="g.date === now.date ? 'text-amber-400' : 'text-zinc-500'">
              {{ g.date === now.date ? 'Today' : fmtDate(g.date, { weekday: 'long', month: 'short', day: 'numeric' }) }}
            </div>
            <button
              v-for="o in g.items"
              :key="o.id"
              class="mt-1.5 flex w-full items-center gap-3 rounded-md border border-zinc-800 bg-zinc-950/60 px-3 py-2 text-left hover:border-zinc-600"
              :class="o.state === 'past' && 'opacity-50'"
              @click="selected = o"
            >
              <span class="h-8 w-1 shrink-0 rounded" :class="o.kind === 'dv' ? 'bg-violet-400' : o.recordOnly ? 'bg-red-500' : o.mode === 'monitor' ? 'bg-sky-400' : 'bg-emerald-400'"></span>
              <span class="w-36 shrink-0 font-mono text-xs text-zinc-300">{{ range(o) }}<sup v-if="o.endDate && o.endDate !== o.date" class="text-amber-400"> +1</sup></span>
              <span class="min-w-0 flex-1">
                <span class="block truncate font-medium text-zinc-100">{{ title(o) }}</span>
                <span class="block font-mono text-xs text-zinc-500">{{ where(o) }} · {{ how(o) }}</span>
              </span>
              <span v-if="o.state === 'live'" class="badge animate-pulse bg-red-600 text-white">live</span>
              <span v-if="o.record" class="badge bg-red-600/20 text-red-300">● rec</span>
              <span v-if="o.public && !o.recordOnly" class="badge bg-amber-500/15 text-amber-300">public</span>
            </button>
          </template>
        </div>
      </section>

      <WidgetPanel />
    </div>

    <!-- Details -->
    <Modal v-if="selected" :title="title(selected)" @close="selected = null">
      <div class="space-y-4 text-sm">
        <div>
          <div class="font-mono text-zinc-200">
            {{ fmtDate(selected.date, { weekday: 'long', month: 'short', day: 'numeric' }) }} · {{ range(selected) }} <span class="text-amber-400">{{ tz.abbr }}</span>
          </div>
          <div v-if="selected.kind === 'dv'" class="mt-1 text-zinc-400">
            Digital voice: hamVCR tunes to <span class="font-mono text-violet-300">{{ selected.dv.target }}</span> and records it.
          </div>
          <div v-else class="mt-1 text-zinc-400">
            Node <span class="font-mono text-amber-300">{{ selected.node }}</span> ·
            {{ selected.recordOnly ? 'record only (another schedule connects)' : selected.mode === 'monitor' ? 'monitor' : 'transceive' }}
            <span v-if="!selected.end"> · stays connected (no disconnect time)</span>
          </div>
          <div v-if="selected.net" class="mt-1 flex items-center gap-2 text-zinc-400">
            <i class="h-2.5 w-2.5 rounded-full" :class="catOf(selected.net.category).dot"></i>
            {{ selected.net.hub || 'Net' }}<span v-if="selected.net.netControl"> · NCS {{ selected.net.netControl }}</span>
            <a v-if="selected.net.website" :href="selected.net.website" target="_blank" rel="noopener" class="text-amber-400 hover:underline">website ↗</a>
          </div>
        </div>

        <label class="flex items-center justify-between gap-3 rounded-lg border border-zinc-800 bg-zinc-950/60 p-3" :class="selected.recordOnly && 'opacity-50'">
          <span>
            <span class="font-semibold text-amber-300">◉ Show on public widget</span>
            <span class="block text-xs text-zinc-500">{{ selected.recordOnly ? 'Record-only sessions are never shown publicly.' : 'Applies to every airing of this schedule, here and in the TV station guide.' }}</span>
          </span>
          <button
            type="button"
            class="switch"
            :class="selected.public && !selected.recordOnly && 'switch-on'"
            :disabled="selected.recordOnly"
            role="switch"
            :aria-checked="selected.public"
            @click="patch(selected, { public: !selected.public }, selected.public ? 'Hidden from public widget' : 'Shown on public widget')"
          >
            <span class="switch-knob"></span>
          </button>
        </label>

        <label v-if="selected.kind !== 'dv'" class="flex items-center justify-between gap-3 rounded-lg border border-zinc-800 bg-zinc-950/60 p-3" :class="selected.recordOnly && 'opacity-50'">
          <span>
            <span class="font-semibold text-red-300">● Record</span>
            <span class="block text-xs text-zinc-500">Listen-only recording while connected.</span>
          </span>
          <button
            type="button"
            class="switch"
            :class="selected.record && 'switch-on'"
            :disabled="selected.recordOnly"
            role="switch"
            :aria-checked="selected.record"
            @click="patch(selected, { record: !selected.record }, selected.record ? 'Recording off' : 'Will record')"
          >
            <span class="switch-knob"></span>
          </button>
        </label>

        <div class="flex justify-end">
          <router-link to="/scheduler" class="btn btn-xs">Edit in Scheduler →</router-link>
        </div>
      </div>
    </Modal>
  </div>
</template>

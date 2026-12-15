<script setup>
import { ref, computed, onMounted, watch } from 'vue';
import { api } from '../lib/api';
import { live } from '../lib/live';
import { attempt, toast } from '../lib/toast';
import { DAYS, fmtTime, fmtDate, fmtStamp, toMin, prefs, ctParts, tz, pad } from '../lib/ct';
import Modal from '../components/Modal.vue';
import ScheduleForm from '../components/ScheduleForm.vue';
import AnnounceScheduleForm from '../components/AnnounceScheduleForm.vue';
import DvScheduleForm from '../components/DvScheduleForm.vue';
import CronImportCard from '../components/CronImportCard.vue';
import CoverageView from '../components/CoverageView.vue';

// List or Coverage (gaps and overlaps over the coming days), remembered in this browser.
const view = ref(localStorage.getItem('asl-scheduler-view') === 'coverage' ? 'coverage' : 'list');
watch(view, (v) => localStorage.setItem('asl-scheduler-view', v));

const schedules = ref([]);
const editing = ref(null);
const confirmDel = ref(null);

async function load() {
  schedules.value = await api.get('/schedules').catch(() => schedules.value);
}

// Empty nets: schedules whose recordings keep coming up with no net heard (the server counts them).
const flagged = computed(() => schedules.value.filter((s) => s.flagged));
const missTip = (s) =>
  `${s.missStreak} empty in a row, ${s.missTotal} in all. ` +
  (s.lastHeardAt ? `Net last heard ${fmtStamp(s.lastHeardAt, prefs.h24)}.` : 'Not heard since this was turned on.');
const dismissMisses = (s) => attempt(() => api.post(`/schedules/${s.id}/clear-misses`), `${s.label}: flag dismissed`).then(load);
onMounted(load);
watch(() => live.rev.schedules, load);

// ------------------------------------------------------------------ announcement schedules
const announces = ref([]);
const library = ref([]);
const editingAnn = ref(null);
async function loadAnn() {
  [announces.value, library.value] = await Promise.all([
    api.get('/announceSchedules').catch(() => announces.value),
    api.get('/announcements').catch(() => library.value),
  ]);
}
onMounted(loadAnn);
watch(() => [live.rev.announceSchedules, live.rev.announcements], loadAnn);
const titleOf = (id) => library.value.find((a) => a.id === id)?.title || '(deleted announcement)';
const sortedAnn = computed(() => [...announces.value].sort((a, b) => Number(b.enabled) - Number(a.enabled) || toMin(a.time) - toMin(b.time)));
const blankAnn = () => ({ label: '', announcementId: library.value[0]?.id || '', localNode: '', mode: 'local', time: '19:00', repeatEvery: 0, repeatUntil: '', days: [1, 2, 3, 4, 5], oneTime: false, date: ctParts().date, enabled: true });
async function saveAnn(draft) {
  const r = draft.id
    ? await attempt(() => api.put(`/announceSchedules/${draft.id}`, draft), 'Schedule updated')
    : await attempt(() => api.post('/announceSchedules', draft), 'Announcement scheduled');
  if (r) {
    editingAnn.value = null;
    loadAnn();
  }
}
const toggleAnn = (s) => attempt(() => api.put(`/announceSchedules/${s.id}`, { enabled: !s.enabled }), `${s.label} ${s.enabled ? 'disabled' : 'enabled'}`).then(loadAnn);
const runAnn = (s) => attempt(() => api.post(`/announceSchedules/${s.id}/run`)).then((r) => r && toast(r.message, r.ok ? 'ok' : 'warn'));
function removeAnn(s) {
  if (confirmDel.value !== s.id) {
    confirmDel.value = s.id;
    setTimeout(() => confirmDel.value === s.id && (confirmDel.value = null), 3500);
    return;
  }
  confirmDel.value = null;
  attempt(() => api.del(`/announceSchedules/${s.id}`), 'Schedule deleted').then(loadAnn);
}
const everyLabel = (m) => (m < 60 ? `${m} min` : `${m / 60} h`);

// ------------------------------------------------------------------ digital voice schedules (hamVCR add-on)
const dvs = ref([]);
const hamvcr = ref(null); // Settings -> Add-ons state: offered once hamVCR is installed
const dvNow = ref(null); // what hamVCR is tuned to right now
const editingDv = ref(null);
async function loadDv() {
  [dvs.value, hamvcr.value] = await Promise.all([api.get('/dvSchedules').catch(() => dvs.value), api.get('/addons/hamvcr').catch(() => hamvcr.value)]);
  dvNow.value = hamvcr.value?.installed ? await api.get('/dvSchedules-status').catch(() => null) : null;
}
onMounted(loadDv);
watch(() => live.rev.dvSchedules, loadDv);
// The schedule's own end time (hamVCR is told a few minutes more, so it ends by itself if we can't tell it).
const dvEnd = computed(() => {
  const t = dvNow.value?.tune;
  const sch = t && dvs.value.find((x) => x.id === t.id);
  return sch ? fmtTime(sch.disconnect, prefs.h24) : t ? new Date(t.until).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : '';
});
const sortedDv = computed(() => [...dvs.value].sort((a, b) => Number(b.enabled) - Number(a.enabled) || toMin(a.connect) - toMin(b.connect)));
const blankDv = () => ({ label: '', mode: 'DMR', tg: '', connect: '19:00', disconnect: '20:00', days: [2], oneTime: false, date: ctParts().date, enabled: true });
async function saveDv(draft) {
  const r = draft.id
    ? await attempt(() => api.put(`/dvSchedules/${draft.id}`, draft), 'Schedule updated')
    : await attempt(() => api.post('/dvSchedules', draft), 'Digital voice schedule created');
  if (r) {
    editingDv.value = null;
    loadDv();
  }
}
const toggleDv = (s) => attempt(() => api.put(`/dvSchedules/${s.id}`, { enabled: !s.enabled }), `${s.label} ${s.enabled ? 'disabled' : 'enabled'}`).then(loadDv);
const dvBusy = ref('');
async function runDv(s, action) {
  dvBusy.value = s.id;
  const r = await attempt(() => api.post(`/dvSchedules/${s.id}/run`, { action }));
  dvBusy.value = '';
  if (r) toast(r.message, r.ok ? 'ok' : 'warn');
  loadDv();
}
function removeDv(s) {
  if (confirmDel.value !== s.id) {
    confirmDel.value = s.id;
    setTimeout(() => confirmDel.value === s.id && (confirmDel.value = null), 3500);
    return;
  }
  confirmDel.value = null;
  attempt(() => api.del(`/dvSchedules/${s.id}`), 'Schedule deleted').then(loadDv);
}

const sorted = computed(() =>
  [...schedules.value].sort((a, b) => Number(b.enabled) - Number(a.enabled) || toMin(a.connect) - toMin(b.connect))
);

const blank = () => ({
  label: '',
  node: '',
  mode: 'transceive',
  connect: '19:00',
  disconnect: '20:00',
  days: [1, 2, 3, 4, 5],
  oneTime: false,
  date: ctParts().date,
  enabled: true,
});

function editById(id) {
  const s = schedules.value.find((x) => x.id === id);
  if (s) editing.value = JSON.parse(JSON.stringify(s));
}
/** From a gap in the Coverage view: a weekly schedule at that time, the node still to be picked. */
function addForGap(p) {
  editing.value = { ...blank(), days: p.days, connect: p.connect, disconnect: p.disconnect };
}

async function save(draft) {
  const r = draft.id
    ? await attempt(() => api.put(`/schedules/${draft.id}`, draft), 'Schedule updated')
    : await attempt(() => api.post('/schedules', draft), 'Schedule created');
  if (r) {
    editing.value = null;
    load();
  }
}
// Days a weekly schedule sits out (set from the Coverage view), today and later.
const skipsAhead = (s) => (s.oneTime ? [] : (s.skipDates || []).filter((d) => d >= todayCT()));
const todayCT = () => {
  const p = ctParts();
  return `${p.y}-${pad(p.mo)}-${pad(p.d)}`;
};
const toggle = (s) => attempt(() => api.put(`/schedules/${s.id}`, { enabled: !s.enabled }), `${s.label} ${s.enabled ? 'disabled' : 'enabled'}`).then(load);
const toggleRecord = (s) =>
  attempt(() => api.put(`/schedules/${s.id}`, { record: !s.record }), s.record ? `${s.label}: recording off` : `${s.label}: will record when it connects`).then(load);
const run = (s, action) => attempt(() => api.post(`/schedules/${s.id}/run`, { action }), `${action} ${s.node} sent`);
function remove(s) {
  if (confirmDel.value !== s.id) {
    confirmDel.value = s.id;
    setTimeout(() => confirmDel.value === s.id && (confirmDel.value = null), 3500);
    return;
  }
  confirmDel.value = null;
  attempt(() => api.del(`/schedules/${s.id}`), 'Schedule deleted').then(load);
}

const clearHistory = () => attempt(() => api.del('/history'));

const actionCls = (a) =>
  ({ connect: 'text-emerald-400', disconnect: 'text-red-400', expired: 'text-zinc-500', announce: 'text-amber-400', 'announce-skip': 'text-zinc-400' })[a] || 'text-sky-400';
</script>

<template>
  <div class="space-y-4">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <div>
        <h1 class="text-lg font-semibold text-zinc-100">Connection Scheduler</h1>
        <p class="text-sm text-zinc-500">Automatically link and unlink nodes, and play announcements, on a schedule. All times are {{ tz.name }} ({{ tz.id }}).</p>
      </div>
      <div class="flex gap-2">
        <button v-if="hamvcr?.installed" class="btn" @click="editingDv = blankDv()">+ Digital voice</button>
        <button class="btn" @click="editingAnn = blankAnn()">+ Announcement</button>
        <button class="btn btn-primary" @click="editing = blank()">+ New Schedule</button>
      </div>
    </div>

    <CronImportCard />

    <div class="flex flex-wrap items-center gap-2" role="tablist">
      <button class="btn btn-xs" :class="view === 'list' && 'border-amber-500 text-amber-300'" role="tab" :aria-selected="view === 'list'" @click="view = 'list'">List</button>
      <button class="btn btn-xs" :class="view === 'coverage' && 'border-amber-500 text-amber-300'" role="tab" :aria-selected="view === 'coverage'" @click="view = 'coverage'">
        Coverage
      </button>
      <span class="text-sm text-zinc-500">{{ schedules.length }} schedule{{ schedules.length === 1 ? '' : 's' }}</span>
    </div>

    <section v-if="flagged.length" class="panel border-amber-600/40 px-4 py-3" aria-labelledby="replacements-title">
      <h2 id="replacements-title" class="text-sm font-semibold text-amber-300">Possible replacements: no net heard</h2>
      <p class="mt-1 text-sm text-zinc-400">
        These schedules recorded several times in a row without hearing a net. The net may have moved, changed node or ended. Edit the schedule,
        or dismiss this if the net is just taking a break.
      </p>
      <ul class="mt-2 divide-y divide-zinc-800/80">
        <li v-for="s in flagged" :key="s.id" class="flex flex-wrap items-center gap-x-4 gap-y-2 py-2">
          <div class="min-w-[12rem] flex-1">
            <span class="font-semibold text-zinc-100">{{ s.label }}</span>
            <span class="ml-2 font-mono text-sm text-amber-300">{{ s.node }}</span>
            <div class="text-sm text-zinc-400">{{ missTip(s) }}</div>
          </div>
          <button class="btn btn-xs" @click="editById(s.id)">Edit</button>
          <button class="btn btn-xs" @click="dismissMisses(s)">Dismiss</button>
        </li>
      </ul>
    </section>

    <CoverageView v-if="view === 'coverage'" :schedules="schedules" @edit="editById" @add="addForGap" />

    <!-- Schedule list -->
    <section v-else class="panel overflow-hidden">
      <div class="panel-title px-4 pt-4"><span>Schedules</span><span class="font-mono normal-case tracking-normal text-zinc-500">{{ schedules.filter((s) => s.enabled).length }} active</span></div>
      <div v-if="!schedules.length" class="px-4 pb-8 pt-4 text-center text-sm text-zinc-500">
        No schedules yet. Create one here, or use <router-link to="/guide" class="text-amber-400 hover:underline">Auto-Tune</router-link> in the Net Guide.
      </div>
      <ul class="divide-y divide-zinc-800/80">
        <li v-for="s in sorted" :key="s.id" class="flex flex-wrap items-center gap-x-5 gap-y-3 px-4 py-3" :class="!s.enabled && 'opacity-50'">
          <button class="switch" :class="s.enabled && 'switch-on'" role="switch" :aria-checked="s.enabled" :title="s.enabled ? 'Disable' : 'Enable'" @click="toggle(s)">
            <span class="switch-knob"></span>
          </button>
          <div class="min-w-[12rem] flex-1">
            <div class="flex items-center gap-2">
              <span class="font-semibold text-zinc-100">{{ s.label }}</span>
              <span class="badge" :class="s.mode === 'monitor' ? 'bg-sky-500/15 text-sky-300' : 'bg-emerald-500/15 text-emerald-300'">
                {{ s.mode === 'monitor' ? 'Monitor' : 'Transceive' }}
              </span>
              <span v-if="s.netId" class="badge bg-violet-500/15 text-violet-300" title="Created from the Net Guide">auto-tune</span>
              <span v-if="s.fromCron" class="badge bg-zinc-700/60 text-zinc-300" title="Moved here from the node's crontab">from cron</span>
              <span v-if="s.recordOnly" class="badge bg-red-600/20 text-red-300" title="Only records; another schedule tunes the net">record only</span>
              <span v-if="s.missStreak" class="badge bg-amber-600/25 text-amber-200" :title="missTip(s)">no net ×{{ s.missStreak }}</span>
              <span v-if="s.localNode" class="badge bg-amber-500/15 text-amber-300" title="Links one of your recording nodes, not the main node">
                {{ s.localNode === 'spare' ? 'any recording node' : `on node ${s.localNode}` }}
              </span>
            </div>
            <div class="font-mono text-sm text-amber-300">
              {{ s.node }}
              <span v-if="s.completedAt" class="ml-2 font-sans text-xs text-zinc-500">completed</span>
              <span v-if="skipsAhead(s).length" class="ml-2 font-sans text-xs text-zinc-400" title="Set in Coverage: the schedule sits out these days">
                skips {{ skipsAhead(s).map((d) => fmtDate(d, { weekday: 'short', month: 'short', day: 'numeric' })).join(', ') }}
              </span>
            </div>
          </div>
          <div class="font-mono text-sm">
            <span class="text-emerald-400">{{ fmtTime(s.connect, prefs.h24) }}</span>
            <template v-if="s.disconnect">
              <span class="text-zinc-600"> → </span><span class="text-red-400">{{ fmtTime(s.disconnect, prefs.h24) }}</span>
              <sup v-if="toMin(s.disconnect) <= toMin(s.connect)" class="text-amber-400">+1</sup>
            </template>
            <span v-else class="text-zinc-600"> → stay</span>
            <span class="ml-1 text-[10px] text-amber-500">{{ tz.abbr }}</span>
          </div>
          <div class="flex gap-1">
            <template v-if="!s.oneTime">
              <span
                v-for="d in DAYS"
                :key="d.v"
                class="w-8 rounded py-0.5 text-center text-[10px] font-bold"
                :class="s.days.includes(d.v) ? 'bg-amber-500/90 text-zinc-950' : 'bg-zinc-800 text-zinc-600'"
              >{{ d.l }}</span>
            </template>
            <span v-else class="badge bg-zinc-800 py-1 text-zinc-300">Once · {{ fmtDate(s.date, { weekday: 'short', month: 'short', day: 'numeric' }) }}</span>
          </div>
          <div class="ml-auto flex gap-1">
            <button
              class="btn btn-xs"
              :class="s.record ? 'border-red-500 bg-red-600 text-white hover:bg-red-500' : 'border-zinc-700 text-zinc-400 hover:border-red-600 hover:text-red-300'"
              :disabled="s.recordOnly"
              :aria-pressed="Boolean(s.record)"
              :title="s.recordOnly ? 'Record-only schedule (delete it to cancel)' : s.record ? 'Recording on: click to turn off' : 'Record each time this schedule connects'"
              @click="toggleRecord(s)"
            >
              ● Rec
            </button>
            <template v-if="!s.recordOnly">
              <button class="btn btn-ghost btn-xs" title="Connect now" @click="run(s, 'connect')">
                <svg viewBox="0 0 10 10" class="h-2.5 w-2.5" aria-hidden="true"><path d="M1 0.5 L9.5 5 L1 9.5 Z" fill="currentColor" /></svg>
                Run
              </button>
              <button v-if="s.disconnect" class="btn btn-ghost btn-xs" title="Disconnect now" @click="run(s, 'disconnect')">■ Stop</button>
            </template>
            <button class="btn btn-xs" @click="editing = { ...s }">Edit</button>
            <button class="btn btn-xs" :class="confirmDel === s.id ? 'btn-danger animate-pulse' : 'hover:border-red-700'" @click="remove(s)">
              {{ confirmDel === s.id ? 'Confirm' : 'Delete' }}
            </button>
          </div>
        </li>
      </ul>
    </section>

    <!-- Announcement schedules -->
    <section v-if="announces.length" class="panel overflow-hidden">
      <div class="panel-title px-4 pt-4"><span>Announcements</span><span class="font-mono normal-case tracking-normal text-zinc-500">{{ announces.filter((s) => s.enabled).length }} active</span></div>
      <ul class="divide-y divide-zinc-800/80">
        <li v-for="s in sortedAnn" :key="s.id" class="flex flex-wrap items-center gap-x-5 gap-y-3 px-4 py-3" :class="!s.enabled && 'opacity-50'">
          <button class="switch" :class="s.enabled && 'switch-on'" role="switch" :aria-checked="s.enabled" :title="s.enabled ? 'Disable' : 'Enable'" @click="toggleAnn(s)">
            <span class="switch-knob"></span>
          </button>
          <div class="min-w-[12rem] flex-1">
            <div class="flex flex-wrap items-center gap-2">
              <span class="font-semibold text-zinc-100">{{ s.label }}</span>
              <span class="badge" :class="s.mode === 'global' ? 'bg-amber-500/15 text-amber-300' : 'bg-zinc-700/60 text-zinc-300'">{{ s.mode === 'global' ? 'Node + links' : 'This node' }}</span>
              <span v-if="s.localNode" class="badge bg-amber-500/15 text-amber-300">on node {{ s.localNode }}</span>
            </div>
            <div class="text-sm text-zinc-400">Plays “{{ titleOf(s.announcementId) }}”<span v-if="s.completedAt" class="ml-2 text-xs text-zinc-500">completed</span></div>
          </div>
          <div class="font-mono text-sm">
            <span class="text-amber-400">{{ fmtTime(s.time, prefs.h24) }}</span>
            <template v-if="s.repeatEvery">
              <span class="text-zinc-500"> every {{ everyLabel(s.repeatEvery) }} → </span><span class="text-amber-400">{{ fmtTime(s.repeatUntil, prefs.h24) }}</span>
            </template>
            <span class="ml-1 text-[10px] text-amber-500">{{ tz.abbr }}</span>
          </div>
          <div class="flex gap-1">
            <template v-if="!s.oneTime">
              <span
                v-for="d in DAYS"
                :key="d.v"
                class="w-8 rounded py-0.5 text-center text-[10px] font-bold"
                :class="s.days.includes(d.v) ? 'bg-amber-500/90 text-zinc-950' : 'bg-zinc-800 text-zinc-600'"
              >{{ d.l }}</span>
            </template>
            <span v-else class="badge bg-zinc-800 py-1 text-zinc-300">Once · {{ fmtDate(s.date, { weekday: 'short', month: 'short', day: 'numeric' }) }}</span>
          </div>
          <div class="ml-auto flex gap-1">
            <button class="btn btn-ghost btn-xs" title="Play it on the air now" @click="runAnn(s)">
              <svg viewBox="0 0 10 10" class="h-2.5 w-2.5" aria-hidden="true"><path d="M1 0.5 L9.5 5 L1 9.5 Z" fill="currentColor" /></svg>
              Play now
            </button>
            <button class="btn btn-xs" @click="editingAnn = { ...s }">Edit</button>
            <button class="btn btn-xs" :class="confirmDel === s.id ? 'btn-danger animate-pulse' : 'hover:border-red-700'" @click="removeAnn(s)">
              {{ confirmDel === s.id ? 'Confirm' : 'Delete' }}
            </button>
          </div>
        </li>
      </ul>
    </section>

    <section v-if="dvs.length || hamvcr?.installed" class="panel overflow-hidden" aria-labelledby="dv-title">
      <div class="panel-title px-4 pt-4">
        <span id="dv-title">Digital voice · hamVCR</span>
        <span class="font-mono normal-case tracking-normal text-zinc-500">{{ dvs.filter((s) => s.enabled).length }} active</span>
      </div>
      <p class="px-4 text-sm text-zinc-400">
        <template v-if="!hamvcr?.installed">hamVCR is not installed, so these don't run. Install it under <router-link to="/settings/addons" class="text-amber-400 underline">Settings → Add-ons</router-link>.</template>
        <template v-else-if="dvNow?.tune">Recording now: <b class="text-zinc-200">{{ dvNow.tune.label }}</b> until {{ dvEnd }}.</template>
        <template v-else-if="dvNow && !dvNow.reachable" ><span class="text-red-400">{{ dvNow.error }}</span></template>
        <template v-else>hamVCR is on its own setting. Schedules here switch it to a net's talkgroup, room or reflector, then back.</template>
      
      </p>
      <p class="px-4 pt-2 text-xs text-zinc-500">
        These show with your AllStar nets on the <router-link to="/calendar" class="text-amber-400 hover:underline">Calendar</router-link>, in the
        TV station's net guide and on your public widget (each schedule's "Show it" switch). To hear them on your YouTube or Broadcastify
        stream, set that stream's <b class="text-zinc-300">Digital voice</b> to "During digital voice schedules" in
        <router-link to="/settings/streaming" class="text-amber-400 hover:underline">Settings → Streaming</router-link>. Nothing is transmitted.
      </p>
      <p v-if="!dvs.length" class="px-4 pb-4 pt-2 text-sm text-zinc-500">No digital voice schedules yet: <button class="text-amber-400 underline" @click="editingDv = blankDv()">add one</button>.</p>
      <ul class="mt-2 divide-y divide-zinc-800/80">
        <li v-for="s in sortedDv" :key="s.id" class="flex flex-wrap items-center gap-x-5 gap-y-3 px-4 py-3" :class="!s.enabled && 'opacity-50'">
          <button class="switch" :class="s.enabled && 'switch-on'" role="switch" :aria-checked="s.enabled" :title="s.enabled ? 'Disable' : 'Enable'" @click="toggleDv(s)">
            <span class="switch-knob"></span>
          </button>
          <div class="min-w-[12rem] flex-1">
            <div class="flex flex-wrap items-center gap-2">
              <span class="font-semibold text-zinc-100">{{ s.label }}</span>
              <span class="badge bg-sky-500/15 text-sky-300">{{ s.mode === 'YSF' ? 'Fusion' : s.mode === 'DSTAR' ? 'D-STAR' : s.mode }}</span>
              <span v-if="dvNow?.tune?.id === s.id" class="badge bg-red-500/15 text-red-300">● recording</span>
            </div>
            <div v-if="s.network !== s.label || s.completedAt" class="text-sm text-zinc-400">{{ s.network !== s.label ? s.network : '' }}<span v-if="s.completedAt" class="ml-2 text-xs text-zinc-500">completed</span></div>
          </div>
          <div class="font-mono text-sm">
            <span class="text-amber-400">{{ fmtTime(s.connect, prefs.h24) }}</span><span class="text-zinc-500"> → </span><span class="text-amber-400">{{ fmtTime(s.disconnect, prefs.h24) }}</span>
            <span class="ml-1 text-[10px] text-amber-500">{{ tz.abbr }}</span>
          </div>
          <div class="flex gap-1">
            <template v-if="!s.oneTime">
              <span
                v-for="d in DAYS"
                :key="d.v"
                class="w-8 rounded py-0.5 text-center text-[10px] font-bold"
                :class="s.days.includes(d.v) ? 'bg-amber-500/90 text-zinc-950' : 'bg-zinc-800 text-zinc-600'"
              >{{ d.l }}</span>
            </template>
            <span v-else class="badge bg-zinc-800 py-1 text-zinc-300">Once · {{ fmtDate(s.date, { weekday: 'short', month: 'short', day: 'numeric' }) }}</span>
          </div>
          <div class="ml-auto flex gap-1">
            <button v-if="dvNow?.tune?.id === s.id" class="btn btn-ghost btn-xs" :disabled="dvBusy === s.id" @click="runDv(s, 'disconnect')">Stop now</button>
            <button v-else class="btn btn-ghost btn-xs" :disabled="dvBusy === s.id || !hamvcr?.installed" title="Switch hamVCR to it now, until its end time" @click="runDv(s, 'connect')">
              {{ dvBusy === s.id ? 'Tuning…' : 'Start now' }}
            </button>
            <button class="btn btn-xs" @click="editingDv = { ...s }">Edit</button>
            <button class="btn btn-xs" :class="confirmDel === s.id ? 'btn-danger animate-pulse' : 'hover:border-red-700'" @click="removeDv(s)">
              {{ confirmDel === s.id ? 'Confirm' : 'Delete' }}
            </button>
          </div>
        </li>
      </ul>
    </section>

    <!-- History -->
    <section class="panel overflow-hidden">
      <div class="panel-title px-4 pt-4">
        <span>Execution History</span>
        <button v-if="live.history.length" class="btn btn-ghost btn-xs normal-case tracking-normal" @click="clearHistory">Clear</button>
      </div>
      <div class="max-h-96 overflow-auto">
        <table class="w-full min-w-[640px] text-xs">
          <thead class="sticky top-0 bg-zinc-900 text-left uppercase tracking-wider text-zinc-500">
            <tr class="border-y border-zinc-800">
              <th class="px-4 py-2">Time ({{ tz.abbr }})</th>
              <th class="px-4 py-2">Schedule</th>
              <th class="px-4 py-2">Action</th>
              <th class="px-4 py-2">Result</th>
              <th class="px-4 py-2">Source</th>
              <th class="px-4 py-2">Detail</th>
            </tr>
          </thead>
          <tbody class="font-mono">
            <tr v-if="!live.history.length">
              <td colspan="6" class="px-4 py-6 text-center font-sans text-zinc-500">Nothing has run yet.</td>
            </tr>
            <tr v-for="h in live.history" :key="h.id" class="border-b border-zinc-800/60">
              <td class="whitespace-nowrap px-4 py-1.5 text-zinc-400">{{ fmtStamp(h.ts, prefs.h24) }}</td>
              <td class="px-4 py-1.5 font-sans text-zinc-200">{{ h.label || '—' }} <span v-if="h.node" class="font-mono text-amber-300/80">{{ h.node }}</span><span v-else-if="h.kind === 'dv' && h.network !== h.label" class="text-sky-300/80">{{ h.network }}</span></td>
              <td class="px-4 py-1.5" :class="actionCls(h.action)">{{ h.action }}</td>
              <td class="px-4 py-1.5"><span :class="h.ok ? 'text-emerald-400' : 'text-red-400'">{{ h.ok ? 'OK' : 'FAIL' }}</span></td>
              <td class="px-4 py-1.5 text-zinc-500">{{ h.source }}</td>
              <td class="max-w-md truncate px-4 py-1.5 text-zinc-500" :title="h.message">{{ h.message }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <Modal v-if="editingAnn" :title="editingAnn.id ? 'Edit Announcement Schedule' : 'Schedule an Announcement'" @close="editingAnn = null">
      <AnnounceScheduleForm :initial="editingAnn" :announcements="library" @save="saveAnn" @cancel="editingAnn = null" />
    </Modal>
    <Modal v-if="editingDv" :title="editingDv.id ? 'Edit Digital Voice Schedule' : 'New Digital Voice Schedule'" @close="editingDv = null">
      <DvScheduleForm :initial="editingDv" @save="saveDv" @cancel="editingDv = null" />
    </Modal>
    <Modal v-if="editing" :title="editing.id ? 'Edit Schedule' : 'New Schedule'" @close="editing = null">
      <ScheduleForm :initial="editing" @save="save" @cancel="editing = null" />
    </Modal>
  </div>
</template>

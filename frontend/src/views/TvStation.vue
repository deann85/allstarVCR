<script setup>
/**
 * TV Station: run the Scene stream like a small TV station. A control room (preview, take a lower
 * third, start a break, play an ad or program now, slates), sponsor ads (in the breaks and as a
 * banner over the guide), programs at set times or when a net starts, lower thirds and the ticker,
 * the picture (720p/1080p, graphics chip), the library of pictures and videos, and the as-run log.
 * See backend/src/tv.js.
 */
import { ref, computed, onMounted, onUnmounted, watch } from 'vue';
import { api } from '../lib/api';
import { attempt, toast } from '../lib/toast';
import { daysLabel, fmtTime, prefs, addDays, ctParts, tz } from '../lib/ct';
import DayPicker from '../components/DayPicker.vue';
import Modal from '../components/Modal.vue';
import SceneMedia from '../components/SceneMedia.vue';

const TABS = [
  { id: 'control', label: 'Control room' },
  { id: 'ads', label: 'Ads' },
  { id: 'programs', label: 'Programs' },
  { id: 'screen', label: 'On screen' },
  { id: 'weather', label: 'Weather' },
  { id: 'psk', label: 'PSK Reporter' },
  { id: 'picture', label: 'Picture' },
  { id: 'library', label: 'Library' },
  { id: 'log', label: 'As-run log' },
];
const tab = ref(new URLSearchParams(location.search).get('tab') || 'control');
const v = ref(null); // GET /api/tv
const scene = ref(null); // GET /api/scene (key, settings)
const library = ref([]);
const setup = ref(null);

async function load() {
  v.value = await api.get('/tv').catch(() => v.value);
}
async function loadLibrary() {
  library.value = (await api.get('/scene/media').catch(() => null)) || library.value;
}
let timer = null;
onMounted(async () => {
  await Promise.all([load(), loadLibrary(), api.get('/scene').then((x) => (scene.value = x)).catch(() => {})]);
  loadLog();
  timer = setInterval(() => {
    load();
    if (tab.value === 'control') loadRecent();
    if (setup.value?.busy) api.get('/nodes').then((n) => (setup.value = n.setup)).catch(() => {});
  }, 4000);
  loadRecent();
});
onUnmounted(() => clearInterval(timer));

const S = computed(() => v.value?.settings);
const mediaById = computed(() => new Map(library.value.map((m) => [m.id, m])));
const mediaName = (id) => mediaById.value.get(id)?.name || '(deleted)';
const mmss = (s) => (s >= 3600 ? `${Math.floor(s / 3600)}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:${String(Math.round(s % 60)).padStart(2, '0')}` : `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`);
const lengthOf = (m) => (!m ? 0 : m.kind === 'image' ? m.seconds || scene.value?.settings?.fullFor || 20 : m.seconds || m.duration || 30);
function windowText(w) {
  const parts = [];
  if (w.startDate || w.endDate) parts.push(`${w.startDate || '…'} to ${w.endDate || '…'}`);
  parts.push(w.days?.length && w.days.length < 7 ? daysLabel(w.days) : 'Every day');
  if (w.from && w.to) parts.push(`${fmtTime(w.from, prefs.h24)}–${fmtTime(w.to, prefs.h24)}`);
  return parts.join(' · ');
}

async function saveSettings(patch) {
  const r = await attempt(() => api.put('/tv/settings', patch), 'Saved');
  if (r) v.value = r;
}

// ------------------------------------------------------------ control room
// Weather tab: these live in the picture's own settings (PUT /api/scene, the whole set at once).
const wxForm = ref(null);
watch(scene, (x) => x && !wxForm.value && (wxForm.value = { ...x.settings }), { immediate: true });
const wxChanged = computed(() => wxForm.value && scene.value && JSON.stringify(wxForm.value) !== JSON.stringify(scene.value.settings));
async function saveWeather() {
  const r = await attempt(() => api.put('/scene', wxForm.value), 'Saved');
  if (r) {
    scene.value = { ...scene.value, settings: r };
    wxForm.value = { ...r };
  }
}
const previewUrl = computed(() => (scene.value?.key ? `/scene?k=${scene.value.key}` : ''));
const quick = ref({ line1: '', line2: '' });
const slateText = ref({ text: 'We’ll be right back', sub: '' });
const SLATES = ['We’ll be right back', 'Technical difficulties: please stand by', 'The net starts soon', 'Thanks for watching'];
const cue = (b, msg) => attempt(() => api.post('/tv/cue', b), msg);
async function take() {
  if (!quick.value.line1.trim()) return toast('Type the top line first', 'error');
  await cue({ type: 'third', ...quick.value }, 'Lower third on the air');
}
async function slate(on) {
  const r = await attempt(() => api.post('/tv/slate', on ? slateText.value : { off: true }), on ? 'Slate up' : 'Slate down');
  if (r) v.value = { ...v.value, slate: r.slate };
}
const recent = ref([]);
async function loadRecent() {
  recent.value = ((await api.get('/tv/asrun').catch(() => null)) || []).slice(0, 12);
}
const onAirProgram = computed(() => v.value?.onAir?.program || null);

// ------------------------------------------------------------ ads, programs, lower thirds: one editor
const editing = ref(null); // { kind, form }
const BLANK = {
  ads: () => ({ name: '', sponsor: '', mediaId: '', placement: 'break', startDate: '', endDate: '', days: [], from: '', to: '', maxPerHour: 0, weight: 1, enabled: true }),
  programs: () => ({ name: '', mediaIds: [], when: 'time', time: '19:00', date: '', days: [], scheduleId: '', enabled: true }),
  thirds: () => ({ line1: '', line2: '', every: 15, startDate: '', endDate: '', days: [], from: '', to: '', enabled: true }),
};
const TITLE = { ads: 'ad', programs: 'program', thirds: 'lower third' };
function startNew(kind) {
  editing.value = { kind, form: BLANK[kind]() };
}
function startEdit(kind, it) {
  editing.value = { kind, form: JSON.parse(JSON.stringify(it)) };
}
async function saveItem() {
  const { kind, form } = editing.value;
  const r = await attempt(() => (form.id ? api.put(`/tv/${kind}/${form.id}`, form) : api.post(`/tv/${kind}`, form)), 'Saved');
  if (r) {
    editing.value = null;
    load();
  }
}
async function toggle(kind, it) {
  await attempt(() => api.put(`/tv/${kind}/${it.id}`, { enabled: !it.enabled }));
  load();
}
const confirmDel = ref('');
async function removeItem(kind, it) {
  if (await attempt(() => api.del(`/tv/${kind}/${it.id}`), 'Deleted')) load();
  confirmDel.value = '';
}
const programLength = (p) => p.mediaIds.reduce((t, id) => t + lengthOf(mediaById.value.get(id)), 0);
function moveItem(list, i, d) {
  const j = i + d;
  if (j < 0 || j >= list.length) return;
  [list[i], list[j]] = [list[j], list[i]];
}
const pickMedia = ref('');
function addToProgram() {
  if (pickMedia.value) editing.value.form.mediaIds.push(pickMedia.value);
  pickMedia.value = '';
}

// Upload straight from the ad or program form (kept out of the breaks' rotation).
const upload = ref(null);
const fileInput = ref(null);
function pickUpload() {
  fileInput.value.value = '';
  fileInput.value.click();
}
function uploaded(e) {
  const file = e.target.files?.[0];
  if (!file) return;
  const name = file.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim();
  upload.value = { pct: 0 };
  const x = new XMLHttpRequest();
  x.open('POST', `/api/scene/media?breaks=0&name=${encodeURIComponent(name)}`);
  x.setRequestHeader('Content-Type', file.type || 'application/octet-stream');
  x.upload.onprogress = (ev) => ev.lengthComputable && (upload.value = { pct: Math.round((ev.loaded / ev.total) * 100) });
  x.onload = async () => {
    upload.value = null;
    let r = null;
    try {
      r = JSON.parse(x.responseText);
    } catch {
      /* not json */
    }
    if (x.status >= 300) return toast(r?.error || `${x.status} ${x.statusText}`, 'error');
    await loadLibrary();
    const f = editing.value?.form;
    if (f && editing.value.kind === 'ads') f.mediaId = r.id;
    else if (f) f.mediaIds.push(r.id);
    toast(`${file.name} added`);
  };
  x.onerror = () => {
    upload.value = null;
    toast('The upload failed', 'error');
  };
  x.send(file);
}

// ------------------------------------------------------------ on screen: ticker items
const newTicker = ref('');
function addTicker() {
  const t = newTicker.value.trim();
  if (!t) return;
  saveSettings({ ticker: { items: [...S.value.ticker.items, { text: t, on: true }] } });
  newTicker.value = '';
}
const setTickerItems = (items) => saveSettings({ ticker: { items } });

// ------------------------------------------------------------ picture
const out = ref(null);
const editOut = () => (out.value = { ...S.value.output });
const outChanged = computed(() => out.value && JSON.stringify(out.value) !== JSON.stringify(S.value?.output));
async function saveOutput() {
  await saveSettings({ output: out.value });
  out.value = null;
}
const checking = ref(false);
async function checkHw() {
  checking.value = true;
  const r = await attempt(() => api.post('/tv/hw-check'));
  checking.value = false;
  if (r) v.value = { ...v.value, hw: r };
}
async function gpuAccess() {
  const r = await attempt(() => api.post('/tv/gpu-access'), 'Setting up the graphics chip: the dashboard restarts in a minute or two');
  if (r) setup.value = r.setup;
}
const KBPS = [
  { v: 2500, l: '2.5 Mbit/s (720p)' },
  { v: 4500, l: '4.5 Mbit/s (1080p, YouTube’s low end)' },
  { v: 6000, l: '6 Mbit/s (1080p, recommended for 30 fps)' },
  { v: 8000, l: '8 Mbit/s (1080p, best; needs a fast upload)' },
];

// ------------------------------------------------------------ as-run log
const today = () => ctParts().date;
const q = ref({ from: addDays(today(), -6), to: today(), sponsor: '', kind: '' });
const log = ref([]);
async function loadLog() {
  const p = new URLSearchParams(Object.entries(q.value).filter(([, x]) => x));
  log.value = (await api.get(`/tv/asrun?${p}`).catch(() => null)) || [];
}
const csvUrl = computed(() => `/api/tv/asrun.csv?${new URLSearchParams(Object.entries(q.value).filter(([, x]) => x))}`);
const sponsors = computed(() => [...new Set((v.value?.ads || []).map((a) => a.sponsor).filter(Boolean))].sort());
const KIND = { ad: 'Ad', program: 'Program', break: 'Break', third: 'Lower third', slate: 'Slate' };
// In the node's time zone, like the rest of the dashboard.
const stamp = (iso) => new Date(iso).toLocaleString('en-US', { timeZone: tz.id, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit', hour12: !prefs.h24 });
const adCounts = computed(() => {
  const by = new Map();
  for (const r of log.value) if (r.kind === 'ad') by.set(r.name + '|' + (r.sponsor || ''), { name: r.name, sponsor: r.sponsor, placement: r.placement, n: (by.get(r.name + '|' + (r.sponsor || ''))?.n || 0) + 1 });
  return [...by.values()].sort((a, b) => b.n - a.n);
});
</script>

<template>
  <div v-if="!v || !S" class="text-sm text-zinc-500">Loading…</div>
  <div v-else class="space-y-4">
    <div class="flex flex-wrap items-center gap-3">
      <div class="min-w-0 flex-1">
        <h1 class="text-lg font-semibold text-zinc-100">TV Station</h1>
        <p class="max-w-3xl text-xs text-zinc-400">
          Run the weather picture stream (Streaming page) like a small TV station: sponsor ads, programs at set times, lower thirds, a
          news ticker and slates, in 1080p on a PC. Everything here shows on every stream that uses the weather picture.
        </p>
      </div>
    </div>
    <div v-if="!v.pc" class="rounded-md border border-warn-700/60 bg-warn-950/30 p-3 text-xs text-warn-200">
      This node is a Raspberry Pi. The TV station works, but keep the picture at 720p and 15 frames a second, and keep videos short: a Pi has little room to spare. A PC (x86) node does all of this at 1080p.
    </div>
    <nav class="flex flex-wrap gap-1 border-b border-zinc-800 pb-2">
      <button v-for="t in TABS" :key="t.id" class="navlink" :class="tab === t.id ? 'navlink-active' : ''" @click="tab = t.id; t.id === 'log' && loadLog()">{{ t.label }}</button>
    </nav>

    <!-- ============================================================ control room -->
    <div v-if="tab === 'control'" class="grid gap-4 lg:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]">
      <section class="panel space-y-3 p-4">
        <div class="flex flex-wrap items-center gap-2">
          <h2 class="font-semibold text-zinc-100">Preview</h2>
          <span v-if="v.slate" class="badge bg-red-500/20 text-red-200">Slate up</span>
          <span v-if="onAirProgram" class="badge bg-amber-500/20 text-amber-200">Program: {{ onAirProgram.name }}</span>
          <span class="flex-1"></span>
          <span class="text-xs text-zinc-500">
            <template v-if="v.onAir?.screen">Stream picture {{ v.onAir.screen }}<template v-if="v.onAir.encoders?.length">, encoded on the {{ v.onAir.encoders.includes('cpu') ? 'processor' : 'graphics chip' }}</template></template>
            <template v-else>No stream is showing the picture right now</template>
          </span>
        </div>
        <div class="relative aspect-video overflow-hidden rounded-md border border-zinc-800 bg-black">
          <iframe v-if="previewUrl" :src="previewUrl" class="absolute inset-0 h-full w-full" title="Preview of the stream picture"></iframe>
        </div>
        <p class="text-[11px] text-zinc-500">The preview runs on its own: what it shows is close to the stream, not the same frame (the stream picks its own ads and pictures). Buttons below reach both.</p>
        <div class="flex flex-wrap gap-2">
          <button class="btn btn-primary btn-xs" @click="cue({ type: 'break' }, 'Break starting')">Start a break now</button>
          <button class="btn btn-ghost btn-xs" @click="cue({ type: 'skip' }, 'Skipped')">Skip what's on</button>
          <button class="btn btn-ghost btn-xs" @click="cue({ type: 'clear' }, 'Lower thirds cleared')">Clear lower thirds</button>
        </div>
      </section>

      <div class="space-y-4">
        <section class="panel space-y-2 p-4">
          <h2 class="font-semibold text-zinc-100">Lower third</h2>
          <input v-model="quick.line1" class="input" maxlength="70" placeholder="Top line, e.g. KO4DDG · Jason" @keydown.enter="take" />
          <input v-model="quick.line2" class="input" maxlength="90" placeholder="Second line, e.g. Net control" @keydown.enter="take" />
          <div class="flex flex-wrap items-center gap-2">
            <button class="btn btn-primary btn-xs" @click="take">Take</button>
            <span class="text-xs text-zinc-500">Or one of yours:</span>
            <button v-for="t in v.thirds" :key="t.id" class="btn btn-ghost btn-xs" @click="cue({ type: 'third', line1: t.line1, line2: t.line2 }, 'Lower third on the air')">{{ t.line1 }}</button>
          </div>
        </section>
        <section class="panel space-y-2 p-4">
          <h2 class="font-semibold text-zinc-100">Slate</h2>
          <div class="flex flex-wrap gap-1.5">
            <button v-for="t in SLATES" :key="t" class="pill" :class="slateText.text === t ? 'pill-on' : 'pill-off'" @click="slateText.text = t">{{ t }}</button>
          </div>
          <input v-model="slateText.text" class="input" maxlength="60" placeholder="Big text" />
          <input v-model="slateText.sub" class="input" maxlength="90" placeholder="Small text (optional), e.g. Back at 7:30" />
          <div class="flex gap-2">
            <button class="btn btn-primary btn-xs" @click="slate(true)">{{ v.slate ? 'Change' : 'Put it up' }}</button>
            <button class="btn btn-ghost btn-xs" :disabled="!v.slate" @click="slate(false)">Take it down</button>
          </div>
        </section>
        <section class="panel space-y-2 p-4">
          <h2 class="font-semibold text-zinc-100">Play now</h2>
          <div v-if="!v.ads.length && !v.programs.length" class="text-xs text-zinc-500">Add ads or programs in their tabs.</div>
          <div class="flex flex-wrap gap-1.5">
            <button v-for="a in v.ads.filter((x) => x.placement === 'break')" :key="a.id" class="btn btn-ghost btn-xs" @click="cue({ type: 'ad', id: a.id }, `${a.name} playing`)">▶ {{ a.name }}<span class="text-zinc-500">&nbsp;ad</span></button>
            <button v-for="p in v.programs" :key="p.id" class="btn btn-ghost btn-xs" @click="cue({ type: 'program', id: p.id }, `${p.name} starting`)">▶ {{ p.name }}<span class="text-zinc-500">&nbsp;program</span></button>
          </div>
        </section>
        <section class="panel p-4">
          <h2 class="mb-2 font-semibold text-zinc-100">On the air lately</h2>
          <div v-if="!recent.length" class="text-xs text-zinc-500">Nothing yet. The log fills while a stream shows the picture.</div>
          <ul class="space-y-1 text-xs">
            <li v-for="(r, i) in recent" :key="i" class="flex gap-2">
              <span class="w-24 shrink-0 tabular-nums text-zinc-500">{{ stamp(r.t).split(', ').pop() }}</span>
              <span class="w-20 shrink-0 text-zinc-400">{{ KIND[r.kind] }}</span>
              <span class="min-w-0 truncate text-zinc-200">{{ r.name || r.media }}<span v-if="r.sponsor" class="text-zinc-500"> · {{ r.sponsor }}</span></span>
            </li>
          </ul>
        </section>
      </div>
    </div>

    <!-- ============================================================ ads -->
    <div v-else-if="tab === 'ads'" class="space-y-3">
      <section class="panel space-y-3 p-4">
        <div class="flex flex-wrap items-center gap-2">
          <h2 class="flex-1 font-semibold text-zinc-100">Sponsor ads</h2>
          <button class="btn btn-primary btn-xs" @click="startNew('ads')">+ New ad</button>
        </div>
        <p class="text-xs text-zinc-400">
          <b class="text-zinc-300">In the breaks:</b> full screen at the start of each break, before the radar or your picture.
          <b class="text-zinc-300">Banner:</b> a box over the right half of the forecast while the schedule is showing, taking turns with the other banners.
          Each ad runs only on its dates, days and hours, and at most its plays an hour. Every play goes in the as-run log, for your sponsors.
        </p>
        <div class="grid gap-3 sm:grid-cols-3">
          <label class="block"><span class="label">Ads in each break (most)</span><input :value="S.breaks.adsPerBreak" type="number" min="0" max="6" class="input mt-1" @change="saveSettings({ breaks: { adsPerBreak: Number($event.target.value) } })" /></label>
          <label class="flex items-center gap-2 self-end pb-2 text-sm text-zinc-300"><input type="checkbox" :checked="S.banner.on" @change="saveSettings({ banner: { on: $event.target.checked } })" /> Show banner ads</label>
          <label class="block"><span class="label">Each banner for (s)</span><input :value="S.banner.seconds" type="number" min="5" max="120" class="input mt-1" @change="saveSettings({ banner: { seconds: Number($event.target.value) } })" /></label>
        </div>
        <div v-if="!v.ads.length" class="rounded-md border border-dashed border-zinc-700 p-4 text-center text-xs text-zinc-500">No ads yet.</div>
        <ul v-else class="divide-y divide-zinc-800 rounded-md border border-zinc-800">
          <li v-for="a in v.ads" :key="a.id" class="flex flex-wrap items-center gap-3 p-2" :class="a.enabled ? '' : 'opacity-60'">
            <div class="min-w-[12rem] flex-1">
              <div class="text-sm font-semibold text-zinc-100">{{ a.name }}<span v-if="a.sponsor" class="font-normal text-zinc-400"> · {{ a.sponsor }}</span></div>
              <div class="text-xs text-zinc-500">{{ a.placement === 'banner' ? 'Banner' : 'In the breaks' }} · {{ mediaName(a.mediaId) }} · {{ windowText(a) }}<template v-if="a.maxPerHour"> · at most {{ a.maxPerHour }} an hour</template><template v-if="a.weight > 1"> · weight {{ a.weight }}</template></div>
            </div>
            <label class="flex items-center gap-1.5 text-xs text-zinc-300"><input type="checkbox" :checked="a.enabled" @change="toggle('ads', a)" /> On</label>
            <button class="btn btn-ghost btn-xs" @click="startEdit('ads', a)">Edit</button>
            <button v-if="confirmDel !== a.id" class="btn btn-ghost btn-xs text-zinc-500" @click="confirmDel = a.id">Delete</button>
            <template v-else><button class="btn btn-danger btn-xs" @click="removeItem('ads', a)">Delete</button><button class="btn btn-ghost btn-xs" @click="confirmDel = ''">Keep</button></template>
          </li>
        </ul>
      </section>
    </div>

    <!-- ============================================================ programs -->
    <div v-else-if="tab === 'programs'" class="space-y-3">
      <section class="panel space-y-3 p-4">
        <div class="flex flex-wrap items-center gap-2">
          <h2 class="flex-1 font-semibold text-zinc-100">Programs</h2>
          <button class="btn btn-primary btn-xs" @click="startNew('programs')">+ New program</button>
        </div>
        <p class="text-xs text-zinc-400">
          A video, or a playlist of pictures and videos, that takes over the whole picture at a set time, or when a net starts (an intro
          bumper). The breaks wait while it plays. A TV or a stream that joins late picks it up part way, like real TV.
        </p>
        <div v-if="!v.programs.length" class="rounded-md border border-dashed border-zinc-700 p-4 text-center text-xs text-zinc-500">No programs yet.</div>
        <ul v-else class="divide-y divide-zinc-800 rounded-md border border-zinc-800">
          <li v-for="p in v.programs" :key="p.id" class="flex flex-wrap items-center gap-3 p-2" :class="p.enabled ? '' : 'opacity-60'">
            <div class="min-w-[12rem] flex-1">
              <div class="text-sm font-semibold text-zinc-100">{{ p.name }} <span v-if="onAirProgram?.id === p.id" class="badge bg-red-500/20 text-red-200">on the air</span></div>
              <div class="text-xs text-zinc-500">
                <template v-if="p.when === 'net'">When {{ p.scheduleId ? v.schedules.find((s) => s.id === p.scheduleId)?.label || 'a net' : 'any net' }} starts</template>
                <template v-else>{{ p.date || (p.days.length && p.days.length < 7 ? daysLabel(p.days) : 'Every day') }} at {{ fmtTime(p.time, prefs.h24) }}</template>
                · {{ p.mediaIds.length }} item{{ p.mediaIds.length === 1 ? '' : 's' }}, {{ mmss(programLength(p)) }}
              </div>
            </div>
            <label class="flex items-center gap-1.5 text-xs text-zinc-300"><input type="checkbox" :checked="p.enabled" @change="toggle('programs', p)" /> On</label>
            <button class="btn btn-ghost btn-xs" @click="startEdit('programs', p)">Edit</button>
            <button v-if="confirmDel !== p.id" class="btn btn-ghost btn-xs text-zinc-500" @click="confirmDel = p.id">Delete</button>
            <template v-else><button class="btn btn-danger btn-xs" @click="removeItem('programs', p)">Delete</button><button class="btn btn-ghost btn-xs" @click="confirmDel = ''">Keep</button></template>
          </li>
        </ul>
      </section>
    </div>

    <!-- ============================================================ on screen -->
    <div v-else-if="tab === 'screen'" class="grid gap-4 lg:grid-cols-2">
      <section class="panel space-y-3 p-4">
        <h2 class="font-semibold text-zinc-100">Lower thirds</h2>
        <p class="text-xs text-zinc-400">A name strip that slides in at the bottom left for a few seconds.</p>
        <label class="flex items-center gap-2 text-sm text-zinc-300"><input type="checkbox" :checked="S.thirds.talker" @change="saveSettings({ thirds: { talker: $event.target.checked } })" /> Who is talking (their call sign, once every 10 minutes)</label>
        <label class="flex items-center gap-2 text-sm text-zinc-300"><input type="checkbox" :checked="S.thirds.net" @change="saveSettings({ thirds: { net: $event.target.checked } })" /> The net and its net control when a net starts</label>
        <div class="grid gap-3 sm:grid-cols-2">
          <label class="block"><span class="label">During a net, again every (min, 0 = no)</span><input :value="S.thirds.netEvery" type="number" min="0" max="120" class="input mt-1" @change="saveSettings({ thirds: { netEvery: Number($event.target.value) } })" /></label>
          <label class="block"><span class="label">Each one stays (s)</span><input :value="S.thirds.seconds" type="number" min="4" max="30" class="input mt-1" @change="saveSettings({ thirds: { seconds: Number($event.target.value) } })" /></label>
        </div>
        <div class="flex items-center gap-2 border-t border-zinc-800 pt-3">
          <h3 class="flex-1 text-sm font-semibold text-zinc-200">Your own</h3>
          <button class="btn btn-primary btn-xs" @click="startNew('thirds')">+ New</button>
        </div>
        <div v-if="!v.thirds.length" class="text-xs text-zinc-500">For example "Elk River Valley ARC · Meets Saturdays at 9", every 20 minutes. Or keep some for the Take buttons in the control room (every 0).</div>
        <ul class="divide-y divide-zinc-800">
          <li v-for="t in v.thirds" :key="t.id" class="flex flex-wrap items-center gap-2 py-2" :class="t.enabled ? '' : 'opacity-60'">
            <div class="min-w-0 flex-1">
              <div class="truncate text-sm text-zinc-100">{{ t.line1 }}<span v-if="t.line2" class="text-zinc-400"> · {{ t.line2 }}</span></div>
              <div class="text-xs text-zinc-500">{{ t.every ? `Every ${t.every} min · ${windowText(t)}` : 'Only from the control room' }}</div>
            </div>
            <label class="flex items-center gap-1.5 text-xs text-zinc-300"><input type="checkbox" :checked="t.enabled" @change="toggle('thirds', t)" /> On</label>
            <button class="btn btn-ghost btn-xs" @click="startEdit('thirds', t)">Edit</button>
            <button v-if="confirmDel !== t.id" class="btn btn-ghost btn-xs text-zinc-500" @click="confirmDel = t.id">Delete</button>
            <template v-else><button class="btn btn-danger btn-xs" @click="removeItem('thirds', t)">Delete</button><button class="btn btn-ghost btn-xs" @click="confirmDel = ''">Keep</button></template>
          </li>
        </ul>
      </section>

      <div class="space-y-4">
        <section class="panel space-y-3 p-4">
          <h2 class="font-semibold text-zinc-100">News ticker</h2>
          <label class="flex items-center gap-2 text-sm text-zinc-300"><input type="checkbox" :checked="S.ticker.on" @change="saveSettings({ ticker: { on: $event.target.checked } })" /> Show a crawl along the bottom</label>
          <div class="grid gap-2 sm:grid-cols-2">
            <label class="flex items-center gap-2 text-sm text-zinc-300"><input type="checkbox" :checked="S.ticker.alerts" @change="saveSettings({ ticker: { alerts: $event.target.checked } })" /> Weather alerts</label>
            <label class="flex items-center gap-2 text-sm text-zinc-300"><input type="checkbox" :checked="S.ticker.nextNet" @change="saveSettings({ ticker: { nextNet: $event.target.checked } })" /> The net on now and the next one</label>
            <label class="flex items-center gap-2 text-sm text-zinc-300"><input type="checkbox" :checked="S.ticker.sponsors" @change="saveSettings({ ticker: { sponsors: $event.target.checked } })" /> Thanks to the sponsors</label>
            <label class="block"><span class="label">Speed</span><select :value="S.ticker.speed" class="input mt-1" @change="saveSettings({ ticker: { speed: Number($event.target.value) } })"><option :value="60">Slow</option><option :value="90">Normal</option><option :value="140">Fast</option></select></label>
          </div>
          <ul class="space-y-1">
            <li v-for="(it, i) in S.ticker.items" :key="it.id" class="flex items-center gap-2">
              <input type="checkbox" :checked="it.on" title="Show this one" @change="setTickerItems(S.ticker.items.map((x, j) => (j === i ? { ...x, on: $event.target.checked } : x)))" />
              <input :value="it.text" class="input flex-1 py-1 text-sm" maxlength="200" @change="setTickerItems(S.ticker.items.map((x, j) => (j === i ? { ...x, text: $event.target.value } : x)))" />
              <button class="btn btn-ghost btn-xs text-zinc-500" @click="setTickerItems(S.ticker.items.filter((_, j) => j !== i))">✕</button>
            </li>
          </ul>
          <div class="flex gap-2">
            <input v-model="newTicker" class="input flex-1 py-1 text-sm" maxlength="200" placeholder="A message, e.g. Field Day is June 27-28 at the fairgrounds" @keydown.enter="addTicker" />
            <button class="btn btn-primary btn-xs" @click="addTicker">Add</button>
          </div>
        </section>
        <section class="panel space-y-3 p-4">
          <h2 class="font-semibold text-zinc-100">Station bug</h2>
          <p class="text-xs text-zinc-400">Your club logo (from the branding pack) or call sign in a corner, over pictures, videos and programs.</p>
          <div class="grid gap-3 sm:grid-cols-3">
            <label class="flex items-center gap-2 self-end pb-2 text-sm text-zinc-300"><input type="checkbox" :checked="S.bug.on" @change="saveSettings({ bug: { on: $event.target.checked } })" /> Show it</label>
            <label class="block"><span class="label">Corner</span><select :value="S.bug.corner" class="input mt-1" @change="saveSettings({ bug: { corner: $event.target.value } })"><option value="tr">Top right</option><option value="tl">Top left</option><option value="br">Bottom right</option><option value="bl">Bottom left</option></select></label>
            <label class="block"><span class="label">See-through ({{ S.bug.opacity }}%)</span><input :value="S.bug.opacity" type="range" min="15" max="100" class="mt-2 w-full" @change="saveSettings({ bug: { opacity: Number($event.target.value) } })" /></label>
          </div>
        </section>
      </div>
    </div>

    <!-- ============================================================ weather -->
    <section v-else-if="tab === 'weather'" class="panel space-y-4 p-4">
      <h2 class="font-semibold text-zinc-100">Weather</h2>
      <p class="max-w-3xl text-xs text-zinc-400">
        What the picture shows for the weather. The top half shows the forecast for your station's place, or a region's cities without any
        exact place. In the breaks, the radar takes turns with your pictures; the regional weather map and the national radar come up on their
        own, every so many minutes. From the National Weather Service; the lower 48 states only.
      </p>
      <div v-if="!wxForm" class="text-sm text-zinc-500">Loading…</div>
      <template v-else>
        <div class="grid gap-3 sm:grid-cols-3">
          <label class="flex items-center gap-2 self-end pb-2 text-sm text-zinc-300"><input v-model="wxForm.weather" type="checkbox" /> Show the weather</label>
          <label class="block"
            ><span class="label">Weather for</span
            ><select v-model="wxForm.wxArea" class="input mt-1" :disabled="!wxForm.weather">
              <option value="local">This station's place (Map page)</option>
              <option value="region">A region (no exact place shown)</option>
            </select></label
          >
          <label class="block"
            ><span class="label">Region</span
            ><select v-model="wxForm.region" class="input mt-1" :disabled="!wxForm.weather">
              <option value="auto">{{ scene.autoRegion ? `Around this station (${scene.autoRegion})` : 'Around this station (set its place on the Map page)' }}</option>
              <option v-for="r in scene.regions || []" :key="r.id" :value="r.id">{{ r.name }}</option>
              <option value="all">All regions, taking turns (a national feed)</option>
            </select></label
          >
        </div>
        <p v-if="wxForm.region === 'all'" class="max-w-3xl rounded-md border border-zinc-800 bg-zinc-900/50 p-3 text-xs text-zinc-400">
          Every region takes its turn: {{ wxForm.wxArea === 'region' ? "the top half moves to the next region's cities every few seconds (below), the radar break covers the whole country, and " : '' }}each
          time the regional weather map comes up it shows the next region. Turn on the national radar too for a full national feed. The first
          time round, a map may show only the newest radar picture while the rest loads: the picture keeps within the radar service's limit
          of requests a minute, and once seen the radar is kept for the next time round.
        </p>
        <div class="divide-y divide-zinc-800 rounded-md border border-zinc-800" :class="wxForm.weather ? '' : 'opacity-50'">
          <div class="flex flex-wrap items-center gap-3 p-3">
            <label class="flex min-w-[14rem] flex-1 items-center gap-2 text-sm text-zinc-200"><input v-model="wxForm.radar" type="checkbox" :disabled="!wxForm.weather" /> Radar</label>
            <span class="text-xs text-zinc-500">{{ wxForm.wxArea !== 'region' ? 'Around your place' : wxForm.region === 'all' ? 'Over the whole country' : 'Over the region' }}, taking turns with your pictures in the breaks</span>
          </div>
          <div class="flex flex-wrap items-center gap-3 p-3">
            <label class="flex min-w-[14rem] flex-1 items-center gap-2 text-sm text-zinc-200"><input v-model="wxForm.regional" type="checkbox" :disabled="!wxForm.weather" /> Regional weather map</label>
            <label class="flex items-center gap-2 text-xs text-zinc-400">every <input v-model.number="wxForm.regionalEvery" type="number" min="1" max="240" class="input w-20 py-1" :disabled="!wxForm.weather || !wxForm.regional" /> minutes</label>
          </div>
          <div class="flex flex-wrap items-center gap-3 p-3">
            <label class="flex min-w-[14rem] flex-1 items-center gap-2 text-sm text-zinc-200"><input v-model="wxForm.national" type="checkbox" :disabled="!wxForm.weather" /> National radar</label>
            <label class="flex items-center gap-2 text-xs text-zinc-400">every <input v-model.number="wxForm.nationalEvery" type="number" min="1" max="240" class="input w-20 py-1" :disabled="!wxForm.weather || !wxForm.national" /> minutes</label>
          </div>
          <div v-if="wxForm.region === 'all' && wxForm.wxArea === 'region'" class="flex flex-wrap items-center gap-3 p-3">
            <span class="min-w-[14rem] flex-1 text-sm text-zinc-200">Top half: next region every</span>
            <label class="flex items-center gap-2 text-xs text-zinc-400"><input v-model.number="wxForm.areaHold" type="number" min="5" max="120" class="input w-20 py-1" /> seconds</label>
          </div>
          <div class="flex flex-wrap items-center gap-3 p-3">
            <span class="min-w-[14rem] flex-1 text-sm text-zinc-200">Each map stays on for</span>
            <label class="flex items-center gap-2 text-xs text-zinc-400"><input v-model.number="wxForm.fullFor" type="number" min="10" max="120" class="input w-20 py-1" /> seconds (also your pictures)</label>
          </div>
        </div>
        <div class="flex flex-wrap items-center gap-2">
          <button class="btn btn-primary btn-xs" :disabled="!wxChanged" @click="saveWeather">Save</button>
          <button v-if="wxChanged" class="btn btn-ghost btn-xs" @click="wxForm = { ...scene.settings }">Undo</button>
          <a v-if="previewUrl" :href="`${previewUrl}&show=regional`" target="_blank" class="btn btn-ghost btn-xs">Preview the regional map</a>
          <a v-if="previewUrl" :href="`${previewUrl}&show=national`" target="_blank" class="btn btn-ghost btn-xs">Preview the national radar</a>
        </div>
        <p class="text-xs text-zinc-500">
          A map that is due comes up after the schedule has shown for at least a minute, so every 1 minute means about as often as it can.
          The schedule's own time between breaks is under Streaming → Weather picture (1 minute or more). A weather station of your own:
          <router-link to="/settings/weather" class="text-amber-400 hover:underline">Settings → Weather</router-link>.
        </p>
      </template>
    </section>

    <!-- ============================================================ PSK Reporter -->
    <section v-else-if="tab === 'psk'" class="panel space-y-4 p-4">
      <h2 class="font-semibold text-zinc-100">PSK Reporter</h2>
      <p class="max-w-3xl text-xs text-zinc-400">
        A full-screen map in the breaks of where a call sign's digital signals (FT8, FT4, WSPR, JS8 and more) are being heard, with a line to
        every station that heard it, coloured by its signal report, and the latest reports beside it. From PSK Reporter's public reports
        (pskreporter.info): allstarVCR only reads them, at most once every 5 minutes, and only while the picture is running with this on.
        Nothing shows when nobody has reported the call in that time.
      </p>
      <div v-if="!wxForm" class="text-sm text-zinc-500">Loading…</div>
      <template v-else>
        <div class="divide-y divide-zinc-800 rounded-md border border-zinc-800">
          <div class="flex flex-wrap items-center gap-3 p-3">
            <label class="flex min-w-[14rem] flex-1 items-center gap-2 text-sm text-zinc-200"><input v-model="wxForm.psk" type="checkbox" /> Show the PSK Reporter map</label>
            <label class="flex items-center gap-2 text-xs text-zinc-400">every <input v-model.number="wxForm.pskEvery" type="number" min="1" max="240" class="input w-20 py-1" :disabled="!wxForm.psk" /> minutes</label>
          </div>
          <div class="flex flex-wrap items-center gap-3 p-3">
            <label class="block min-w-[14rem] flex-1"
              ><span class="label">Call sign</span
              ><input v-model="wxForm.pskCall" class="input mt-1 font-mono uppercase" maxlength="12" :placeholder="scene?.callsign || 'Your station call sign'" :disabled="!wxForm.psk" spellcheck="false" autocomplete="off"
            /></label>
            <label class="block"
              ><span class="label">Reports from the</span
              ><select v-model.number="wxForm.pskSpan" class="input mt-1" :disabled="!wxForm.psk">
                <option :value="15">last 15 minutes</option>
                <option :value="60">last hour</option>
                <option :value="360">last 6 hours</option>
                <option :value="1440">last 24 hours</option>
              </select></label
            >
          </div>
          <p class="p-3 text-xs text-zinc-500">Leave the call sign blank for this station's own. The map stays on for the same time as the weather maps (Weather tab).</p>
        </div>
        <div class="flex flex-wrap items-center gap-2">
          <button class="btn btn-primary btn-xs" :disabled="!wxChanged" @click="saveWeather">Save</button>
          <button v-if="wxChanged" class="btn btn-ghost btn-xs" @click="wxForm = { ...scene.settings }">Undo</button>
          <a v-if="previewUrl" :href="`${previewUrl}&show=psk`" target="_blank" class="btn btn-ghost btn-xs">Preview the map</a>
        </div>
      </template>
    </section>

    <!-- ============================================================ picture -->
    <section v-else-if="tab === 'picture'" class="panel space-y-4 p-4">
      <h2 class="font-semibold text-zinc-100">Picture</h2>
      <p class="max-w-3xl text-xs text-zinc-400">
        The size and smoothness of the weather picture stream. 1080p at 30 frames a second looks like TV, and needs a PC and about
        6 Mbit/s of upload. The graphics chip (Intel, AMD or NVIDIA) does the encoding when allstarVCR may use it, leaving the
        processor free. Saving restarts the streams that show the picture (a few seconds off the air).
      </p>
      <div class="grid gap-3 sm:grid-cols-4">
        <label class="block"><span class="label">Size</span><select :value="(out || S.output).size" class="input mt-1" @change="(out ||= { ...S.output }), (out.size = $event.target.value)"><option value="1080">1920×1080 (1080p)</option><option value="720">1280×720 (720p)</option></select></label>
        <label class="block"><span class="label">Frames a second</span><select :value="(out || S.output).fps" class="input mt-1" @change="(out ||= { ...S.output }), (out.fps = Number($event.target.value))"><option :value="30">30 (smooth)</option><option :value="15">15 (light)</option></select></label>
        <label class="block"><span class="label">Video bitrate</span><select :value="(out || S.output).kbps" class="input mt-1" @change="(out ||= { ...S.output }), (out.kbps = Number($event.target.value))"><option v-for="k in KBPS" :key="k.v" :value="k.v">{{ k.l }}</option><option v-if="!KBPS.some((k) => k.v === (out || S.output).kbps)" :value="(out || S.output).kbps">{{ (out || S.output).kbps }} kbit/s</option></select></label>
        <label class="flex items-center gap-2 self-end pb-2 text-sm text-zinc-300"><input type="checkbox" :checked="(out || S.output).hw" @change="(out ||= { ...S.output }), (out.hw = $event.target.checked)" /> Use the graphics chip</label>
      </div>
      <div v-if="!v.pc && (out || S.output).size === '1080'" class="text-xs text-warn-300">A Raspberry Pi can't encode 1080p fast enough: viewers would see buffering.</div>
      <div class="flex flex-wrap items-center gap-2">
        <button class="btn btn-primary btn-xs" :disabled="!outChanged" @click="saveOutput">Save</button>
        <button v-if="outChanged" class="btn btn-ghost btn-xs" @click="out = null">Undo</button>
      </div>
      <div class="rounded-md border border-zinc-800 p-3 text-sm">
        <div class="flex flex-wrap items-center gap-2">
          <span class="text-zinc-300">Graphics chip:</span>
          <span v-if="!v.hw" class="text-zinc-500">not checked yet</span>
          <span v-else :class="v.hw.kind ? 'text-emerald-300' : 'text-zinc-400'">{{ v.hw.kind ? `ready, ${v.hw.why}` : v.hw.why }}</span>
          <span class="flex-1"></span>
          <button class="btn btn-ghost btn-xs" :disabled="checking" @click="checkHw">{{ checking ? 'Checking…' : 'Check' }}</button>
          <button v-if="v.hw?.access" class="btn btn-primary btn-xs" :disabled="!!setup?.busy" @click="gpuAccess">{{ setup?.busy ? 'Setting up…' : 'Allow allstarVCR to use it' }}</button>
        </div>
        <p v-if="v.hw?.access" class="mt-1 text-xs text-zinc-500">Adds allstarVCR to the computer's video groups and installs the Intel/AMD video drivers, then restarts the dashboard.</p>
      </div>
    </section>

    <!-- ============================================================ library -->
    <section v-else-if="tab === 'library'" class="panel p-4">
      <SceneMedia :full-for="scene?.settings?.fullFor || 20" :limits="v.limits" @changed="library = $event" />
    </section>

    <!-- ============================================================ as-run log -->
    <section v-else-if="tab === 'log'" class="panel space-y-3 p-4">
      <h2 class="font-semibold text-zinc-100">As-run log</h2>
      <p class="text-xs text-zinc-400">Everything that went on the air on the stream, with the time: proof of play for your sponsors. Kept for a year.</p>
      <div class="flex flex-wrap items-end gap-2">
        <label class="block"><span class="label">From</span><input v-model="q.from" type="date" class="input mt-1" /></label>
        <label class="block"><span class="label">To</span><input v-model="q.to" type="date" class="input mt-1" /></label>
        <label class="block"><span class="label">Sponsor</span><select v-model="q.sponsor" class="input mt-1"><option value="">All</option><option v-for="s in sponsors" :key="s" :value="s">{{ s }}</option></select></label>
        <label class="block"><span class="label">What</span><select v-model="q.kind" class="input mt-1"><option value="">Everything</option><option v-for="(l, k) in KIND" :key="k" :value="k">{{ l }}s</option></select></label>
        <button class="btn btn-primary btn-xs mb-1" @click="loadLog">Show</button>
        <a :href="csvUrl" class="btn btn-ghost btn-xs mb-1">Download CSV</a>
      </div>
      <div v-if="adCounts.length" class="rounded-md border border-zinc-800 p-3">
        <div class="mb-1 text-xs font-semibold uppercase tracking-wide text-zinc-400">Ad plays in this range</div>
        <ul class="grid gap-1 text-sm sm:grid-cols-2">
          <li v-for="c in adCounts" :key="c.name + c.sponsor" class="flex gap-2"><b class="w-12 text-right tabular-nums text-amber-300">{{ c.n }}</b><span class="text-zinc-200">{{ c.name }}</span><span class="text-zinc-500">{{ c.sponsor }} · {{ c.placement === 'banner' ? 'banner' : 'break' }}</span></li>
        </ul>
      </div>
      <div v-if="!log.length" class="text-xs text-zinc-500">Nothing in this range.</div>
      <div v-else class="max-h-[60vh] overflow-auto rounded-md border border-zinc-800">
        <table class="w-full text-left text-xs">
          <thead class="sticky top-0 bg-zinc-900 text-zinc-400"><tr><th class="p-2">When</th><th class="p-2">What</th><th class="p-2">Name</th><th class="p-2">Sponsor</th><th class="p-2">Picture or video</th></tr></thead>
          <tbody class="divide-y divide-zinc-800">
            <tr v-for="(r, i) in log.slice(0, 1000)" :key="i">
              <td class="whitespace-nowrap p-2 tabular-nums text-zinc-400">{{ stamp(r.t) }}</td>
              <td class="p-2 text-zinc-300">{{ KIND[r.kind] }}<template v-if="r.kind === 'ad'"> ({{ r.placement === 'banner' ? 'banner' : 'break' }})</template></td>
              <td class="p-2 text-zinc-100">{{ r.name }}</td>
              <td class="p-2 text-zinc-300">{{ r.sponsor }}</td>
              <td class="p-2 text-zinc-400">{{ r.media }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <!-- ============================================================ the editor -->
    <Modal v-if="editing" :title="`${editing.form.id ? 'Edit' : 'New'} ${TITLE[editing.kind]}`" wide @close="editing = null">
      <div class="space-y-3 text-sm">
        <template v-if="editing.kind === 'ads'">
          <div class="grid gap-3 sm:grid-cols-2">
            <label class="block"><span class="label">Name</span><input v-model="editing.form.name" class="input mt-1" maxlength="60" placeholder="Spring sale 30 s" /></label>
            <label class="block"><span class="label">Sponsor</span><input v-model="editing.form.sponsor" class="input mt-1" maxlength="60" list="tv-sponsors" placeholder="Who it is for" /></label>
          </div>
          <datalist id="tv-sponsors"><option v-for="s in sponsors" :key="s" :value="s" /></datalist>
          <div class="flex flex-wrap gap-2">
            <button class="pill" :class="editing.form.placement === 'break' ? 'pill-on' : 'pill-off'" @click="editing.form.placement = 'break'">In the breaks (full screen)</button>
            <button class="pill" :class="editing.form.placement === 'banner' ? 'pill-on' : 'pill-off'" @click="editing.form.placement = 'banner'">Banner over the guide</button>
          </div>
          <div class="flex flex-wrap items-end gap-2">
            <label class="block min-w-[14rem] flex-1"><span class="label">Picture or video</span>
              <select v-model="editing.form.mediaId" class="input mt-1"><option value="">Pick one…</option><option v-for="m in library" :key="m.id" :value="m.id">{{ m.name }} ({{ m.kind === 'video' ? `video${m.duration ? `, ${mmss(m.duration)}` : ''}${m.sound ? ', sound' : ''}` : 'picture' }})</option></select>
            </label>
            <button class="btn btn-ghost btn-xs mb-1" :disabled="Boolean(upload)" @click="pickUpload">{{ upload ? `Uploading ${upload.pct}%…` : 'Upload a new one' }}</button>
          </div>
          <p class="text-xs text-zinc-500">{{ editing.form.placement === 'banner' ? 'A banner is about 2.8:2 (wide box); a 16:9 picture fits with a blurred edge. Videos play without sound.' : 'A 1920×1080 picture or video fits best. Tick Sound on a video in the Library to put its sound on the stream.' }}</p>
        </template>

        <template v-else-if="editing.kind === 'programs'">
          <label class="block"><span class="label">Name</span><input v-model="editing.form.name" class="input mt-1" maxlength="60" placeholder="Tech Talk replay" /></label>
          <div>
            <span class="label">Plays, in this order ({{ mmss(programLength(editing.form)) }})</span>
            <ul class="mt-1 divide-y divide-zinc-800 rounded-md border border-zinc-800">
              <li v-for="(id, i) in editing.form.mediaIds" :key="i + id" class="flex items-center gap-2 p-1.5 text-sm">
                <span class="flex-1 truncate text-zinc-200">{{ mediaName(id) }}</span>
                <span class="text-xs tabular-nums text-zinc-500">{{ mmss(lengthOf(mediaById.get(id))) }}</span>
                <button class="btn btn-ghost btn-xs" :disabled="i === 0" @click="moveItem(editing.form.mediaIds, i, -1)">↑</button>
                <button class="btn btn-ghost btn-xs" :disabled="i === editing.form.mediaIds.length - 1" @click="moveItem(editing.form.mediaIds, i, 1)">↓</button>
                <button class="btn btn-ghost btn-xs text-zinc-500" @click="editing.form.mediaIds.splice(i, 1)">✕</button>
              </li>
              <li v-if="!editing.form.mediaIds.length" class="p-2 text-xs text-zinc-500">Nothing yet.</li>
            </ul>
            <div class="mt-2 flex flex-wrap gap-2">
              <select v-model="pickMedia" class="input flex-1 py-1" @change="addToProgram"><option value="">Add from the library…</option><option v-for="m in library" :key="m.id" :value="m.id">{{ m.name }} ({{ m.kind === 'video' ? `video${m.duration ? `, ${mmss(m.duration)}` : ''}` : 'picture' }})</option></select>
              <button class="btn btn-ghost btn-xs" :disabled="Boolean(upload)" @click="pickUpload">{{ upload ? `Uploading ${upload.pct}%…` : 'Upload a new one' }}</button>
            </div>
          </div>
          <div class="flex flex-wrap gap-2">
            <button class="pill" :class="editing.form.when === 'time' ? 'pill-on' : 'pill-off'" @click="editing.form.when = 'time'">At a set time</button>
            <button class="pill" :class="editing.form.when === 'net' ? 'pill-on' : 'pill-off'" @click="editing.form.when = 'net'">When a net starts</button>
          </div>
          <template v-if="editing.form.when === 'time'">
            <div class="grid gap-3 sm:grid-cols-2">
              <label class="block"><span class="label">Starts at</span><input v-model="editing.form.time" type="time" class="input mt-1" /></label>
              <label class="block"><span class="label">One day only (leave empty to repeat)</span><input v-model="editing.form.date" type="date" class="input mt-1" /></label>
            </div>
            <div v-if="!editing.form.date"><span class="label">Days (none = every day)</span><DayPicker v-model="editing.form.days" class="mt-1" /></div>
          </template>
          <label v-else class="block"><span class="label">Which net</span>
            <select v-model="editing.form.scheduleId" class="input mt-1"><option value="">Any net</option><option v-for="s in v.schedules" :key="s.id" :value="s.id">{{ s.label }}</option></select>
          </label>
        </template>

        <template v-else>
          <label class="block"><span class="label">Top line</span><input v-model="editing.form.line1" class="input mt-1" maxlength="70" placeholder="Elk River Valley ARC" /></label>
          <label class="block"><span class="label">Second line</span><input v-model="editing.form.line2" class="input mt-1" maxlength="90" placeholder="Meets the first Saturday, 9 AM" /></label>
          <label class="block"><span class="label">Show it every (min; 0 = only from the control room)</span><input v-model.number="editing.form.every" type="number" min="0" max="240" class="input mt-1 w-32" /></label>
        </template>

        <template v-if="editing.kind === 'ads' || (editing.kind === 'thirds' && editing.form.every)">
          <div class="grid gap-3 border-t border-zinc-800 pt-3 sm:grid-cols-2">
            <label class="block"><span class="label">First day (optional)</span><input v-model="editing.form.startDate" type="date" class="input mt-1" /></label>
            <label class="block"><span class="label">Last day (optional)</span><input v-model="editing.form.endDate" type="date" class="input mt-1" /></label>
            <label class="block"><span class="label">From (optional)</span><input v-model="editing.form.from" type="time" class="input mt-1" /></label>
            <label class="block"><span class="label">Until</span><input v-model="editing.form.to" type="time" class="input mt-1" /></label>
          </div>
          <div><span class="label">Days (none = every day)</span><DayPicker v-model="editing.form.days" class="mt-1" /></div>
        </template>
        <div v-if="editing.kind === 'ads'" class="grid gap-3 sm:grid-cols-2">
          <label class="block"><span class="label">At most an hour (0 = no limit)</span><input v-model.number="editing.form.maxPerHour" type="number" min="0" max="60" class="input mt-1" /></label>
          <label class="block"><span class="label">Weight (2 = twice as often as a 1)</span><input v-model.number="editing.form.weight" type="number" min="1" max="10" class="input mt-1" /></label>
        </div>
        <label class="flex items-center gap-2 text-zinc-300"><input v-model="editing.form.enabled" type="checkbox" /> On</label>
        <div class="flex justify-end gap-2 border-t border-zinc-800 pt-3">
          <button class="btn btn-ghost btn-sm" @click="editing = null">Cancel</button>
          <button class="btn btn-primary btn-sm" @click="saveItem">Save</button>
        </div>
      </div>
    </Modal>
    <input ref="fileInput" type="file" accept="image/png,image/jpeg,image/webp,image/gif,video/mp4,video/webm" class="hidden" @change="uploaded" />
  </div>
</template>

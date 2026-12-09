<script setup>
/**
 * The operator's pictures and videos for the Scene's full-screen breaks (taking turns with the radar):
 * upload (or download from a YouTube link), name, order, on/off, how long. See backend/src/scene-media.js
 * and backend/src/youtube.js.
 */
import { ref, computed, onMounted, onUnmounted } from 'vue';
import { api } from '../lib/api';
import { attempt, toast } from '../lib/toast';

const props = defineProps({ fullFor: { type: Number, default: 20 }, limits: { type: Object, default: null } });
const emit = defineEmits(['changed']);
const items = ref([]);
const fileInput = ref(null);
const upload = ref(null); // { name, pct }

async function load() {
  items.value = (await api.get('/scene/media').catch(() => null)) || [];
  emit('changed', items.value);
}
defineExpose({ load });
const mmss = (s) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`;
onMounted(load);

const ACCEPT = 'image/png,image/jpeg,image/webp,image/gif,video/mp4,video/webm';
const MAX = computed(() => props.limits?.file || 200 * 1024 * 1024);
const maxText = computed(() => props.limits?.fileText || '200 MB');
const fileUrl = (m) => `/api/scene/media/${m.id}/file`;
const sizeOf = (b) => (b >= 1048576 ? `${(b / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`);

function pick() {
  fileInput.value.value = '';
  fileInput.value.click();
}
async function picked(e) {
  for (const file of [...(e.target.files || [])]) {
    if (file.size > MAX.value) {
      toast(`${file.name} is larger than ${maxText.value}`, 'error');
      continue;
    }
    const ok = await send(file);
    if (!ok) break;
  }
  load();
}
/** XMLHttpRequest, not fetch: it reports upload progress (a video can take a while). */
function send(file) {
  const name = file.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim();
  upload.value = { name: file.name, pct: 0 };
  return new Promise((resolve) => {
    const x = new XMLHttpRequest();
    x.open('POST', `/api/scene/media?name=${encodeURIComponent(name)}`);
    x.setRequestHeader('Content-Type', file.type || 'application/octet-stream');
    x.upload.onprogress = (ev) => ev.lengthComputable && (upload.value = { name: file.name, pct: Math.round((ev.loaded / ev.total) * 100) });
    x.onload = () => {
      upload.value = null;
      if (x.status >= 200 && x.status < 300) {
        toast(`${file.name} added`);
        resolve(true);
      } else {
        let msg = `${x.status} ${x.statusText}`;
        try {
          msg = JSON.parse(x.responseText).error || msg;
        } catch {
          /* not json */
        }
        toast(`${file.name}: ${msg}`, 'error');
        resolve(false);
      }
    };
    x.onerror = () => {
      upload.value = null;
      toast(`${file.name}: the upload failed`, 'error');
      resolve(false);
    };
    x.send(file);
  });
}

async function save(m, patch) {
  const r = await attempt(() => api.put(`/scene/media/${m.id}`, patch));
  if (r) Object.assign(m, r);
}
async function move(i, d) {
  const list = [...items.value];
  const j = i + d;
  if (j < 0 || j >= list.length) return;
  [list[i], list[j]] = [list[j], list[i]];
  items.value = list;
  await attempt(() => api.put('/scene/media/order', { ids: list.map((m) => m.id) }));
}
// ------------------------------------------------------------ from a YouTube link
const ytUrl = ref('');
const ytJobs = ref([]);
const ytBusy = ref(false);
let ytTimer = null;
const ytActive = (j) => !['done', 'failed', 'cancelled'].includes(j.state);
async function ytPoll() {
  clearTimeout(ytTimer);
  const before = new Set(ytJobs.value.filter((j) => j.state === 'done').map((j) => j.id));
  ytJobs.value = (await api.get('/scene/media/youtube').catch(() => null)) || ytJobs.value;
  const finished = ytJobs.value.filter((j) => j.state === 'done' && !before.has(j.id));
  if (finished.length) {
    finished.forEach((j) => toast(`${j.name} added from YouTube`));
    load();
  }
  if (ytJobs.value.some(ytActive)) ytTimer = setTimeout(ytPoll, 1500);
}
onMounted(ytPoll);
onUnmounted(() => clearTimeout(ytTimer));
async function ytAdd() {
  const url = ytUrl.value.trim();
  if (!url) return;
  ytBusy.value = true;
  const r = await attempt(() => api.post('/scene/media/youtube', { url }));
  ytBusy.value = false;
  if (r) {
    ytUrl.value = '';
    ytPoll();
  }
}
async function ytCancel(j) {
  if (await attempt(() => api.del(`/scene/media/youtube/${j.id}`))) ytPoll();
}
const ytStatus = (j) =>
  ({
    queued: 'Waiting for the one before it',
    preparing: j.step || 'Starting',
    downloading: `${j.step || 'Downloading'} ${j.pct}%`,
    saving: j.step || 'Adding it to the library',
    done: 'Added to the library',
    cancelled: 'Cancelled',
    failed: j.error || 'Failed',
  })[j.state] || j.state;

const confirmDel = ref('');
async function remove(m) {
  const uses = (await api.get(`/tv/media-uses/${m.id}`).catch(() => null))?.uses || [];
  if (uses.length && !window.confirm(`${m.name} is used by ${uses.join(', ')}. Delete it and take it out of those?`)) return (confirmDel.value = '');
  if (await attempt(() => api.del(`/scene/media/${m.id}`), `${m.name} deleted`)) load();
  confirmDel.value = '';
}
</script>

<template>
  <div class="space-y-2 border-t border-zinc-800 pt-3">
    <div class="flex flex-wrap items-center gap-2">
      <h3 class="font-semibold text-zinc-200">Your pictures and videos</h3>
      <span class="text-xs text-zinc-500">For the breaks, ads and programs.</span>
      <span class="flex-1"></span>
      <button class="btn btn-primary btn-xs" :disabled="Boolean(upload)" @click="pick">{{ upload ? `Uploading ${upload.pct}%…` : '+ Add pictures or videos' }}</button>
    </div>
    <p class="text-xs text-zinc-500">
      PNG, JPEG, WebP or GIF pictures; MP4 (H.264) or WebM videos, up to {{ maxText }} each and {{ limits?.totalText || '1 GB' }} in all. 1920×1080 or
      1280×720 looks best. A video plays once through unless you give it a time; then it loops for that long. Tick Sound to put a video's own
      sound on the stream (your node's audio is turned down under it, and back up when a station talks). These files are not in backups.
    </p>
    <form class="flex flex-wrap items-center gap-2" @submit.prevent="ytAdd">
      <input v-model="ytUrl" type="url" inputmode="url" class="input min-w-[16rem] flex-1 py-1 text-sm" placeholder="Paste a YouTube link: https://www.youtube.com/watch?v=… or https://youtu.be/…" />
      <button class="btn btn-primary btn-xs" :disabled="ytBusy || !ytUrl.trim()">{{ ytBusy ? 'Adding…' : '+ Add from YouTube' }}</button>
    </form>
    <p class="text-xs text-zinc-500">
      The video is downloaded to this node as an MP4 (up to {{ limits?.file > 1073741824 ? '1080p' : '720p' }}) and kept in the library, so it plays
      smoothly with no YouTube ads. The downloader (yt-dlp) comes with allstarVCR and is updated with it. Only add videos you may rebroadcast (your
      own, your club's, or with the owner's permission): YouTube and other sites can take down a stream that carries someone else's video.
    </p>
    <ul v-if="ytJobs.length" class="space-y-1">
      <li v-for="j in ytJobs" :key="j.id" class="rounded-md border border-zinc-800 p-2 text-xs">
        <div class="flex flex-wrap items-center gap-2">
          <span class="badge" :class="j.state === 'failed' ? 'bg-red-500/20 text-red-200' : j.state === 'done' ? 'bg-emerald-500/20 text-emerald-200' : 'bg-zinc-700/50 text-zinc-300'">YouTube</span>
          <span class="min-w-0 flex-1 truncate text-zinc-200" :title="j.url">{{ j.name || j.title || j.url }}</span>
          <span :class="j.state === 'failed' ? 'text-red-300' : 'text-zinc-400'">{{ ytStatus(j) }}</span>
          <button class="btn btn-ghost btn-xs text-zinc-500" @click="ytCancel(j)">{{ ytActive(j) ? 'Cancel' : '✕' }}</button>
        </div>
        <div v-if="j.state === 'downloading'" class="mt-1 h-1 overflow-hidden rounded bg-zinc-800"><div class="h-full bg-amber-500 transition-all" :style="{ width: j.pct + '%' }"></div></div>
      </li>
    </ul>
    <div v-if="upload" class="h-1.5 overflow-hidden rounded bg-zinc-800"><div class="h-full bg-amber-500 transition-all" :style="{ width: upload.pct + '%' }"></div></div>
    <div v-if="!items.length" class="rounded-md border border-dashed border-zinc-700 p-4 text-center text-xs text-zinc-500">None yet: the breaks show only the radar.</div>
    <ul v-else class="divide-y divide-zinc-800 rounded-md border border-zinc-800">
      <li v-for="(m, i) in items" :key="m.id" class="flex flex-wrap items-center gap-3 p-2" :class="m.enabled ? '' : 'opacity-60'">
        <div class="h-[54px] w-24 shrink-0 overflow-hidden rounded bg-black">
          <img v-if="m.kind === 'image'" :src="fileUrl(m)" alt="" class="h-full w-full object-contain" loading="lazy" />
          <video v-else :src="fileUrl(m) + '#t=1'" preload="metadata" muted class="h-full w-full object-contain"></video>
        </div>
        <div class="min-w-[10rem] flex-1">
          <input :value="m.name" class="input py-1 text-sm" maxlength="60" @change="save(m, { name: $event.target.value })" />
          <div class="mt-0.5 text-xs text-zinc-500">{{ m.kind === 'video' ? 'Video' : 'Picture' }}<template v-if="m.duration"> · {{ mmss(m.duration) }}</template> · {{ sizeOf(m.size) }}<template v-if="m.source?.type === 'youtube'"> · from <a :href="m.source.url" target="_blank" rel="noopener noreferrer" class="text-amber-400 hover:underline" :title="m.source.title">YouTube</a></template></div>
        </div>
        <label class="block text-xs">
          <span class="text-zinc-400">{{ m.kind === 'video' ? 'Loop for (s)' : 'Show for (s)' }}</span>
          <input
            :value="m.seconds ?? ''"
            type="number"
            min="3"
            max="600"
            class="input mt-0.5 w-24 py-1"
            :placeholder="m.kind === 'video' ? 'once' : String(props.fullFor)"
            @change="save(m, { seconds: $event.target.value === '' ? null : Number($event.target.value) })"
          />
        </label>
        <label class="flex items-center gap-1.5 text-xs text-zinc-300" title="Shown in the full-screen breaks, taking turns with the radar"><input type="checkbox" :checked="m.enabled" @change="save(m, { enabled: $event.target.checked })" /> In breaks</label>
        <label v-if="m.kind === 'video'" class="flex items-center gap-1.5 text-xs text-zinc-300" title="The video's own sound goes out on the stream"><input type="checkbox" :checked="m.sound" @change="save(m, { sound: $event.target.checked })" /> Sound</label>
        <div class="flex items-center gap-1">
          <button class="btn btn-ghost btn-xs" :disabled="i === 0" title="Earlier" @click="move(i, -1)">↑</button>
          <button class="btn btn-ghost btn-xs" :disabled="i === items.length - 1" title="Later" @click="move(i, 1)">↓</button>
          <button v-if="confirmDel !== m.id" class="btn btn-ghost btn-xs text-zinc-500" @click="confirmDel = m.id">Delete</button>
          <template v-else>
            <button class="btn btn-danger btn-xs" @click="remove(m)">Delete</button>
            <button class="btn btn-ghost btn-xs" @click="confirmDel = ''">Keep</button>
          </template>
        </div>
      </li>
    </ul>
    <input ref="fileInput" type="file" :accept="ACCEPT" multiple class="hidden" @change="picked" />
  </div>
</template>

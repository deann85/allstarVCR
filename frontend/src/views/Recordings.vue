<script setup>
import { ref, computed, watch } from 'vue';
import { api } from '../lib/api';
import { attempt } from '../lib/toast';
import { fmtDuration, fmtStamp, prefs, tz } from '../lib/ct';
import { useRecordings, elapsed, fmtBytes, nodeColor } from '../lib/recordings';
import RecorderCard from '../components/RecorderCard.vue';
import RecStorage from '../components/RecStorage.vue';
import FolderArt from '../components/FolderArt.vue';
import Modal from '../components/Modal.vue';
import RecWave from '../components/RecWave.vue';
import { useRecPlayer } from '../lib/rec-player';

const { recordings, settings, storage, folderInfo, now, load } = useRecordings();
const selectedId = ref(null);
// One player for the page: list cards, the waveform, the talker timeline and the transmission list
// all play and seek through it (see lib/rec-player.js).
const p = useRecPlayer();
const rate = p.rate;
// Where the selected recording is (0 when another one, or none, is loaded).
const t = computed(() => (p.playingId.value && p.playingId.value === selectedId.value ? p.pos.value : 0));
// Playing a recording from the list shows its details too.
watch(p.playingId, (id) => id && (selectedId.value = id));
const confirmDel = ref(null);
const renaming = ref(null);

const selected = computed(() => recordings.value.find((r) => r.id === selectedId.value) || null);
watch(recordings, (list) => {
  if (!selected.value) selectedId.value = list.find((r) => r.status === 'ready')?.id || null;
});
const dur = computed(() => selected.value?.durationSec || 1);
const talkers = computed(() => selected.value?.talkers || []);
const totalTalk = computed(() => talkers.value.reduce((a, s) => a + (s.end - s.start), 0));
// Every transmission came through one node (typically the net's hub): its node and callsign say
// nothing about who was talking, so say it once instead of on every row.
const oneSource = computed(() => {
  const l = talkers.value;
  if (l.length < 2 || l.some((s) => s.node !== l[0].node)) return null;
  return { node: l[0].node, callsign: l.find((s) => s.callsign)?.callsign || '' };
});
const current = computed(() => talkers.value.find((s) => t.value >= s.start && t.value < s.end));

function seek(sec) {
  if (selected.value) p.seekTo(selected.value, Math.max(0, Math.min(sec, dur.value)));
}
function seekBar(e) {
  const r = e.currentTarget.getBoundingClientRect();
  seek(((e.clientX - r.left) / r.width) * dur.value);
}
function jump(dir) {
  const list = talkers.value;
  if (!list.length) return;
  const target = dir > 0 ? list.find((s) => s.start > t.value + 0.5) : [...list].reverse().find((s) => s.start < t.value - 2);
  seek(target ? target.start - 0.3 : dir > 0 ? dur.value : 0);
}

const stop = (r) => attempt(() => api.post(`/recordings/${r.id}/stop`), 'Recording saved').then(load);
function remove(r) {
  if (confirmDel.value !== r.id) {
    confirmDel.value = r.id;
    setTimeout(() => confirmDel.value === r.id && (confirmDel.value = null), 3500);
    return;
  }
  confirmDel.value = null;
  p.unload(r.id);
  if (selectedId.value === r.id) selectedId.value = null;
  attempt(() => api.del(`/recordings/${r.id}`), 'Recording deleted').then(load);
}
async function rename(r, label) {
  renaming.value = null;
  if (label && label !== r.label) await attempt(() => api.put(`/recordings/${r.id}`, { label }));
  load();
}

// --- lock and folders
const toggleLock = (r) => attempt(() => api.put(`/recordings/${r.id}`, { locked: !r.locked }), r.locked ? 'Unlocked' : 'Locked: auto-clean and Delete will leave it alone').then(load);
async function moveTo(r, value) {
  let folder = value;
  if (value === '__new') {
    folder = window.prompt('New folder name:', '')?.trim();
    if (!folder) return load();
  }
  await attempt(() => api.put(`/recordings/${r.id}`, { folder: value === '__auto' ? '' : folder }), value === '__auto' ? 'Back in its automatic folder' : `Moved to ${folder}`);
  load();
}
// Folders: one per net (or the folder you chose), newest activity first; one with a recording running on top.
const folders = computed(() => {
  const m = new Map();
  for (const r of recordings.value) {
    if (!m.has(r.folder)) m.set(r.folder, { name: r.folder, recs: [], size: 0, locked: 0, live: false, latest: '' });
    const f = m.get(r.folder);
    f.recs.push(r);
    f.size += r.sizeBytes || 0;
    if (r.locked) f.locked++;
    if (r.status === 'recording') f.live = true;
    if (r.startedAt > f.latest) f.latest = r.startedAt;
  }
  return [...m.values()].sort((a, b) => b.live - a.live || (a.latest < b.latest ? 1 : -1));
});
// --- USB drive
const usbReady = computed(() => Boolean(storage.value?.location?.ready));
const folderOnUsb = (name) => recordings.value.filter((r) => r.folder === name && r.onUsb && !r.offline && r.status === 'ready').length;
const folderOnNode = (name) => recordings.value.filter((r) => r.folder === name && !r.onUsb && r.status === 'ready').length;
const moveRecs = (body, msg) => attempt(() => api.post('/recordings/move', body), msg).then(load);

// --- folder pictures
const picFor = ref(null); // folder name whose picture dialog is open
const picBusy = ref(false);
const fileInput = ref(null);
/** Crops the chosen picture to a centred square, 256 px, as JPEG: small whatever the camera made. */
function squareJpeg(file) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const side = Math.min(img.naturalWidth, img.naturalHeight);
      const c = document.createElement('canvas');
      c.width = c.height = 256;
      c.getContext('2d').drawImage(img, (img.naturalWidth - side) / 2, (img.naturalHeight - side) / 2, side, side, 0, 0, 256, 256);
      URL.revokeObjectURL(img.src);
      resolve(c.toDataURL('image/jpeg', 0.86));
    };
    img.onerror = () => reject(new Error("That file isn't a picture this browser can open"));
    img.src = URL.createObjectURL(file);
  });
}
async function uploadPic(e) {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (!file || !picFor.value) return;
  picBusy.value = true;
  await attempt(async () => api.post('/recordings/folder-art', { folder: picFor.value, image: await squareJpeg(file) }), 'Folder picture saved');
  picBusy.value = false;
  load();
}
async function resetPic() {
  picBusy.value = true;
  await attempt(() => api.del(`/recordings/folder-art?folder=${encodeURIComponent(picFor.value)}`), 'Back to the generated picture');
  picBusy.value = false;
  load();
}
const folderNames = computed(() => folders.value.map((f) => f.name).sort((a, b) => a.localeCompare(b)));
const collapsed = ref(new Set(JSON.parse(localStorage.getItem('rec-collapsed') || '[]')));
function toggleFolder(name) {
  const c = new Set(collapsed.value);
  c.has(name) ? c.delete(name) : c.add(name);
  collapsed.value = c;
  try {
    localStorage.setItem('rec-collapsed', JSON.stringify([...c]));
  } catch {
    /* storage unavailable */
  }
}

const statusCls = {
  recording: 'bg-red-600 text-white animate-pulse',
  processing: 'bg-warn-500/20 text-warn-300',
  ready: 'bg-emerald-500/15 text-emerald-400',
  failed: 'bg-red-900/60 text-red-300',
  discarded: 'bg-zinc-800 text-zinc-400',
};
</script>

<template>
  <div class="space-y-4">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <div>
        <h1 class="text-lg font-semibold text-zinc-100">Recordings</h1>
        <p class="text-sm text-zinc-500">Recorded only when you start one, or when a schedule set to record runs.</p>
      </div>
    </div>

    <div class="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,24rem)_minmax(0,1fr)]">
      <!-- list -->
      <div class="space-y-4">
        <RecorderCard />
        <RecStorage :storage="storage" :settings="settings" :recordings="recordings" @changed="load" />
        <section class="panel overflow-hidden">
          <div v-if="!recordings.length" class="p-6 text-center text-sm text-zinc-500">No recordings yet.</div>
          <div class="max-h-[70vh] overflow-y-auto">
          <div v-for="f in folders" :key="f.name" class="border-b border-zinc-800 last:border-b-0">
            <div class="sticky top-0 z-10 flex items-center gap-1 bg-zinc-900 pl-3 pr-2 hover:bg-zinc-800/70">
              <button
                type="button"
                class="group relative shrink-0 rounded-md focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
                :title="`Change the picture for ${f.name}`"
                :aria-label="`Folder picture for ${f.name}: change it`"
                @click="picFor = f.name"
              >
                <FolderArt :name="f.name" :category="folderInfo[f.name]?.category" :art="folderInfo[f.name]?.art" :size="40" />
                <span class="absolute inset-0 hidden items-center justify-center rounded-md bg-black/50 text-[10px] font-semibold text-white group-hover:flex">Edit</span>
              </button>
              <button
                type="button"
                class="flex min-w-0 flex-1 items-center gap-2 py-2 pl-2 text-left text-sm"
                :aria-expanded="!collapsed.has(f.name)"
                @click="toggleFolder(f.name)"
              >
                <span class="min-w-0 flex-1">
                  <span class="block truncate font-medium text-zinc-100">{{ f.name }}</span>
                  <span class="block font-mono text-[11px] text-zinc-500">
                    {{ f.recs.length }} recording{{ f.recs.length === 1 ? '' : 's' }}<template v-if="f.locked"> · 🔒{{ f.locked }}</template> · {{ fmtBytes(f.size) }}
                  </span>
                </span>
                <span v-if="f.live" class="badge bg-red-600 text-white">● rec</span>
                <span class="text-zinc-500" aria-hidden="true">{{ collapsed.has(f.name) ? '▸' : '▾' }}</span>
              </button>
            </div>
          <ul v-if="!collapsed.has(f.name)" class="divide-y divide-zinc-800/80">
            <li
              v-for="r in f.recs"
              :key="r.id"
              class="cursor-pointer px-4 py-3 transition"
              :class="[r.id === selectedId ? 'bg-amber-500/10' : 'hover:bg-zinc-800/40', (r.offline || r.status === 'discarded') && 'opacity-60']"
              @click="r.status === 'ready' && (selectedId = r.id)"
            >
              <div class="flex items-center gap-2">
                <span class="badge" :class="statusCls[r.status]">{{ r.status === 'recording' ? '● rec' : r.status }}</span>
                <span class="flex-1 truncate font-medium text-zinc-100">{{ r.label }}</span>
                <span v-if="r.locked" title="Locked: auto-clean and Delete leave it alone" aria-label="Locked">🔒</span>
                <span v-if="r.onUsb" class="badge" :class="r.offline ? 'bg-zinc-800 text-zinc-500' : 'bg-sky-500/15 text-sky-300'" :title="r.offline ? 'On a USB drive that is not connected' : 'On the USB drive'">usb</span>
                <span v-if="r.source === 'schedule'" class="badge bg-violet-500/15 text-violet-300">sched</span>
              </div>
              <div class="mt-1 flex gap-3 font-mono text-xs text-zinc-500">
                <span>{{ fmtStamp(r.startedAt, prefs.h24) }} {{ tz.abbr }}</span>
                <template v-if="r.status === 'discarded'">
                  <span>{{ fmtDuration(r.recordedSec) }} recorded</span>
                  <span>{{ r.soundSec }} s of sound</span>
                </template>
                <template v-else>
                  <span>{{ r.status === 'recording' ? fmtDuration(elapsed(r, now)) : fmtDuration(r.durationSec) }}</span>
                  <span>{{ r.talkers.length }} tx</span>
                  <span>{{ fmtBytes(r.sizeBytes) }}</span>
                </template>
              </div>
              <RecWave v-if="r.status === 'ready' && !r.offline" :rec="r" :p="p" class="mt-2" />
              <div v-if="r.offline" class="mt-1 text-xs text-zinc-500">On a USB drive that isn't connected.</div>
              <div v-if="r.storageNote" class="mt-1 text-xs text-warn-400">{{ r.storageNote }}</div>
              <div v-if="r.spaceWarning" class="mt-1 text-xs text-warn-400">{{ r.spaceWarning }}</div>
              <div v-if="r.status === 'discarded'" class="mt-1 flex items-center gap-2 text-xs text-zinc-400">
                <span class="flex-1">{{ r.discardReason }}. Not kept, so there is nothing to play.</span>
                <button class="btn btn-xs" :class="confirmDel === r.id && 'border-red-500 text-red-300'" @click.stop="remove(r)">
                  {{ confirmDel === r.id ? 'Sure?' : 'Remove' }}
                </button>
              </div>
              <div v-if="r.error" class="mt-1 text-xs text-red-400">{{ r.error }}</div>
              <div v-else-if="r.stopReason?.includes('dropped')" class="mt-1 text-xs text-warn-400">Stopped early: {{ r.stopReason }}</div>
              <div v-else-if="r.status === 'recording' && r.targetNode" class="mt-1 text-xs text-zinc-500">Stops if node {{ r.targetNode }} drops</div>
            </li>
          </ul>
          </div>
          </div>
        </section>
        <Modal v-if="picFor" :title="`Folder · ${picFor}`" @close="picFor = null">
          <div class="flex flex-col items-center gap-4 text-sm">
            <FolderArt :name="picFor" :category="folderInfo[picFor]?.category" :art="folderInfo[picFor]?.art" :size="160" class="shadow-xl" />
            <p class="text-center text-zinc-400">
              <template v-if="folderInfo[picFor]?.art">Your own picture.</template>
              <template v-else>Made from the folder's name and its net's category. Every net gets its own colours.</template>
            </p>
            <input ref="fileInput" type="file" accept="image/jpeg,image/png,image/webp,image/gif" class="hidden" @change="uploadPic" />
            <div class="flex flex-wrap justify-center gap-2">
              <button class="btn btn-primary" :disabled="picBusy" @click="fileInput.click()">{{ folderInfo[picFor]?.art ? 'Upload a different picture' : 'Upload a picture' }}</button>
              <button v-if="folderInfo[picFor]?.art" class="btn" :disabled="picBusy" @click="resetPic">Use the generated picture</button>
              <button class="btn btn-ghost" @click="picFor = null">Done</button>
            </div>
            <p class="text-center text-[11px] text-zinc-500">A club logo or a photo works well. It's cropped to a square and made small, so any size is fine.</p>
            <div v-if="usbReady || folderOnUsb(picFor)" class="w-full border-t border-zinc-800 pt-3 text-center">
              <div class="label">Where this folder's recordings are</div>
              <div class="flex flex-wrap justify-center gap-2">
                <button v-if="usbReady && folderOnNode(picFor)" class="btn btn-sky btn-xs" :disabled="Boolean(storage?.moveJob)" @click="moveRecs({ folder: picFor, to: 'usb' }, 'Moving the folder to the USB drive')">
                  Move {{ folderOnNode(picFor) }} to the USB drive
                </button>
                <button v-if="folderOnUsb(picFor)" class="btn btn-xs" :disabled="Boolean(storage?.moveJob)" @click="moveRecs({ folder: picFor, to: 'node' }, 'Moving the folder to the node')">
                  Move {{ folderOnUsb(picFor) }} to the node
                </button>
              </div>
            </div>
          </div>
        </Modal>
      </div>

      <!-- player -->
      <section class="panel min-w-0 p-4">
        <div v-if="!selected" class="py-16 text-center text-sm text-zinc-500">Select a recording to play it.</div>
        <template v-else>
          <div class="flex flex-wrap items-start gap-3">
            <div class="min-w-0 flex-1">
              <input
                v-if="renaming === selected.id"
                class="input py-1 text-lg font-semibold"
                :value="selected.label"
                autofocus
                @keydown.enter="rename(selected, $event.target.value)"
                @blur="rename(selected, $event.target.value)"
              />
              <h2 v-else class="cursor-text truncate text-lg font-semibold text-zinc-50" title="Click to rename" @click="renaming = selected.id">{{ selected.label }}</h2>
              <div class="font-mono text-xs text-zinc-500">
                {{ fmtStamp(selected.startedAt, prefs.h24) }} {{ tz.abbr }} · node {{ selected.node }} · {{ fmtDuration(selected.durationSec) }} ·
                {{ talkers.length }} transmissions ({{ fmtDuration(totalTalk) }} of talk)
                <template v-if="selected.silenceRemoved">· {{ fmtDuration(selected.silenceRemoved.totalSec) }} of silence removed</template>
              </div>
            </div>
            <button
              class="btn btn-xs"
              :class="selected.locked && 'border-amber-500 text-amber-300'"
              :aria-pressed="selected.locked"
              :title="selected.locked ? 'Locked: auto-clean and Delete leave it alone. Click to unlock.' : 'Lock it so it is never deleted'"
              @click="toggleLock(selected)"
            >
              {{ selected.locked ? '🔒 Locked' : '🔓 Lock' }}
            </button>
            <a class="btn btn-xs" :href="`/api/recordings/${selected.id}/audio?download=1`">Download</a>
            <button
              class="btn btn-xs"
              :class="confirmDel === selected.id ? 'btn-danger' : 'hover:border-red-700'"
              :disabled="selected.locked"
              :title="selected.locked ? 'Unlock it first to delete it' : ''"
              @click="remove(selected)"
            >
              {{ confirmDel === selected.id ? 'Confirm delete' : 'Delete' }}
            </button>
          </div>
          <div class="mt-2 flex flex-wrap items-center gap-x-4 gap-y-2">
          <div class="flex items-center gap-2 text-xs text-zinc-500">
            Stored on
            <span class="text-zinc-300">{{ selected.onUsb ? 'the USB drive' : 'the node' }}</span>
            <button
              v-if="selected.onUsb && !selected.offline"
              class="btn btn-xs"
              :disabled="Boolean(storage?.moveJob)"
              @click="moveRecs({ ids: [selected.id], to: 'node' }, 'Moved to the node')"
            >
              Move to the node
            </button>
            <button
              v-else-if="!selected.onUsb && usbReady"
              class="btn btn-xs"
              :disabled="Boolean(storage?.moveJob)"
              @click="moveRecs({ ids: [selected.id], to: 'usb' }, 'Moving to the USB drive')"
            >
              Move to the USB drive
            </button>
          </div>
          <label class="flex flex-wrap items-center gap-2 text-xs text-zinc-500">
            Folder
            <select class="input w-auto py-1 text-xs" :value="selected.folder" @change="moveTo(selected, $event.target.value)">
              <option v-for="n in folderNames" :key="n" :value="n">{{ n }}</option>
              <option v-if="selected.folderChosen" value="__auto">Back to its automatic folder</option>
              <option value="__new">New folder…</option>
            </select>
          </label>
          </div>
          <p v-if="selected.offline" class="mt-3 rounded-lg border border-zinc-700 bg-zinc-950/60 px-3 py-2 text-sm text-zinc-400">
            This recording is on a USB drive that isn't connected. Plug the drive in and press Connect in the Storage panel to play it.
          </p>

          <RecWave :rec="selected" :p="p" size="lg" class="mt-4" />
          <p v-if="p.error.value && p.playingId.value === selected.id" class="mt-1 text-xs text-red-400">{{ p.error.value }}</p>

          <!-- talker timeline -->
          <div class="mt-4">
            <div class="mb-1 flex items-center justify-between text-[11px] text-zinc-500">
              <span>Talker timeline</span>
              <span class="font-mono">
                <span v-if="current" class="text-zinc-200"><span class="inline-block h-2 w-2 rounded-full" :class="nodeColor(current.node)"></span> {{ current.node }} {{ current.callsign }}</span>
                {{ fmtDuration(t) }} / {{ fmtDuration(dur) }}
              </span>
            </div>
            <div class="relative h-9 cursor-pointer overflow-hidden rounded-md border border-zinc-800 bg-zinc-950" @click="seekBar">
              <div
                v-for="(s, i) in talkers"
                :key="i"
                class="absolute bottom-1 top-1 rounded-sm opacity-80"
                :class="nodeColor(s.node)"
                :style="{ left: `${(s.start / dur) * 100}%`, width: `max(2px, ${((s.end - s.start) / dur) * 100}%)` }"
                :title="`${s.node} ${s.callsign} · ${fmtDuration(s.start)}`"
              ></div>
              <div
                v-for="(c, i) in selected.silenceRemoved?.cuts || []"
                :key="`cut${i}`"
                class="absolute bottom-0 top-0 w-px border-l border-dashed border-zinc-500"
                :style="{ left: `${(c.at / dur) * 100}%` }"
                :title="`${fmtDuration(c.sec)} of silence removed here`"
              ></div>
              <div class="pointer-events-none absolute bottom-0 top-0 w-0.5 bg-red-500" :style="{ left: `${(t / dur) * 100}%` }"></div>
            </div>
          </div>

          <div class="mt-3 flex flex-wrap items-center gap-2">
            <button class="btn btn-xs" :disabled="!talkers.length" @click="jump(-1)">« Previous transmission</button>
            <button class="btn btn-xs" :disabled="!talkers.length" @click="jump(1)">Next transmission »</button>
            <div class="ml-auto flex overflow-hidden rounded-md border border-zinc-700 text-xs">
              <button
                v-for="r in [1, 1.25, 1.5, 2]"
                :key="r"
                class="px-2 py-1 font-mono"
                :class="rate === r ? 'bg-amber-500 text-zinc-950' : 'text-zinc-400 hover:bg-zinc-800'"
                @click="rate = r"
              >
                {{ r }}×
              </button>
            </div>
          </div>

          <!-- transmissions list -->
          <p v-if="oneSource" class="mt-4 rounded-md border border-zinc-800 bg-zinc-950/60 px-3 py-2 text-xs text-zinc-400">
            All {{ talkers.length }} transmissions came through node
            <span class="font-mono text-zinc-200">{{ oneSource.node }}</span><span v-if="oneSource.callsign">
              (<span class="font-mono text-amber-300">{{ oneSource.callsign }}</span>)</span>, most likely the net's hub. AllStarLink doesn't say who
            is talking behind a hub, so the list below shows when each transmission started and how long it was.
          </p>
          <div class="max-h-72 overflow-y-auto rounded-md border border-zinc-800" :class="oneSource ? 'mt-2' : 'mt-4'">
            <table class="w-full text-xs">
              <thead class="sticky top-0 bg-zinc-900 text-left uppercase tracking-wider text-zinc-500">
                <tr>
                  <th class="px-3 py-1.5">At</th>
                  <template v-if="!oneSource">
                    <th class="px-3 py-1.5">Node</th>
                    <th class="px-3 py-1.5">Callsign</th>
                  </template>
                  <th class="px-3 py-1.5 text-right">Length</th>
                </tr>
              </thead>
              <tbody class="font-mono">
                <tr v-if="!talkers.length">
                  <td colspan="4" class="px-3 py-4 text-center font-sans text-zinc-500">No transmissions were logged for this recording.</td>
                </tr>
                <tr
                  v-for="(s, i) in talkers"
                  :key="i"
                  class="cursor-pointer border-t border-zinc-800/60 hover:bg-zinc-800/50"
                  :class="current === s && 'bg-amber-500/10'"
                  @click="seek(s.start - 0.3)"
                >
                  <td class="px-3 py-1 text-zinc-400">{{ fmtDuration(s.start) }}</td>
                  <template v-if="!oneSource">
                    <td class="px-3 py-1"><span class="mr-1.5 inline-block h-2 w-2 rounded-full" :class="nodeColor(s.node)"></span>{{ s.node }}</td>
                    <td class="px-3 py-1 text-amber-300">{{ s.callsign || '—' }}</td>
                  </template>
                  <td class="px-3 py-1 text-right text-zinc-400">{{ Math.round(s.end - s.start) }}s</td>
                </tr>
              </tbody>
            </table>
          </div>
          <p v-if="!oneSource" class="mt-2 text-[11px] text-zinc-600">
            The timeline shows which directly linked node was keyed. On a busy hub, the station behind that node isn't identified.
          </p>
        </template>
      </section>
    </div>
  </div>
</template>

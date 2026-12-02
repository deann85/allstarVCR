<script setup>
/**
 * Recordings page, storage panel: where new recordings are saved (the node, or a USB drive), the
 * USB drives plugged in (connect, use, eject), and moving recordings between the node and a drive.
 * Mounting and ejecting are done as root by the node helper; see backend/src/usb.js.
 */
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { api } from '../lib/api';
import { attempt, toast } from '../lib/toast';
import { live } from '../lib/live';
import { fmtBytes } from '../lib/recordings';

const props = defineProps({ storage: Object, recordings: Array });
const emit = defineEmits(['changed']);

const info = ref(null);
const load = async () => {
  try {
    info.value = await api.get('/usb');
  } catch {
    /* keep the last */
  }
};
let timer;
onMounted(() => {
  load();
  // Drives come and go without the dashboard hearing about it: look every few seconds.
  timer = setInterval(load, 5000);
});
onUnmounted(() => clearInterval(timer));
watch(() => live.rev.recordings, load);
watch(
  () => info.value?.lastResult?.at,
  (at, before) => {
    if (!at || !before) return;
    const r = info.value.lastResult;
    toast(r.message, r.ok ? 'ok' : 'error', r.ok ? 5000 : 9000);
    emit('changed');
  }
);

const s = computed(() => props.storage || {});
const location = computed(() => info.value?.location || s.value.location || null);
const drives = computed(() => info.value?.drives || []);
const busy = computed(() => info.value?.busy || null);
const job = computed(() => s.value.moveJob);
const nameOf = (d) => d.label || d.model || 'USB drive';
const usingDrive = computed(() => drives.value.find((d) => d.uuid === location.value?.uuid) || null);
const onNode = computed(() => (props.recordings || []).filter((r) => r.status === 'ready' && !r.onUsb).length);
const onUsb = computed(() => (props.recordings || []).filter((r) => r.onUsb && !r.offline).length);

const run = async (fn, msg) => {
  await attempt(fn, msg);
  load();
  emit('changed');
};
const connect = (d, use) => run(() => api.post('/usb/mount', { uuid: d.uuid, use }), use ? `Setting up ${nameOf(d)} for recordings…` : `Connecting ${nameOf(d)}…`);
const useNode = () => run(() => api.post('/usb/use', { uuid: null }), 'New recordings are saved on the node');
const useDrive = (d) => run(() => api.post('/usb/use', { uuid: d.uuid }), `New recordings are saved on ${nameOf(d)}`);
function eject(d) {
  const using = location.value?.uuid === d.uuid;
  if (using && !window.confirm(`Eject ${nameOf(d)}? New recordings will be saved on the node until you connect it again.`)) return;
  run(() => api.post('/usb/eject', { uuid: d.uuid }), `Ejecting ${nameOf(d)}…`);
}
const moveAll = (to, d) =>
  run(() => api.post('/recordings/move', { all: true, to, uuid: d?.uuid }), to === 'usb' ? `Moving recordings to ${nameOf(d)}…` : 'Moving recordings to the node…');

const FS = { vfat: 'FAT32', exfat: 'exFAT', ntfs: 'NTFS', ntfs3: 'NTFS', ext4: 'ext4', ext3: 'ext3', ext2: 'ext2' };
</script>

<template>
  <div class="mt-4 border-t border-zinc-800 pt-3 text-sm">
    <div class="flex flex-wrap items-center gap-2">
      <span class="font-medium text-zinc-200">Saving new recordings on</span>
      <span v-if="s.savingTo === 'usb'" class="badge bg-sky-500/15 text-sky-300">USB · {{ location?.label || 'drive' }}</span>
      <span v-else class="badge bg-zinc-800 text-zinc-300">this node</span>
    </div>
    <p v-if="location && s.savingTo !== 'usb'" class="mt-2 rounded-lg border border-warn-500/40 bg-warn-500/10 px-3 py-2 text-xs text-warn-200" role="alert">
      The USB drive {{ location.label || '' }} isn't connected, so recordings are being saved on the node. Plug it in and press Connect.
    </p>
    <p v-if="s.offlineCount" class="mt-2 text-xs text-zinc-500">
      {{ s.offlineCount }} recording{{ s.offlineCount === 1 ? ' is' : 's are' }} on a USB drive that isn't connected. They come back when it is.
    </p>

    <!-- moving -->
    <div v-if="job" class="mt-3 rounded-lg border border-sky-700/50 bg-sky-500/10 px-3 py-2 text-xs text-sky-200" role="status">
      Moving to {{ job.to === 'node' ? 'the node' : 'the USB drive' }}: {{ job.done + job.failed }} of {{ job.total }}
      <span v-if="job.current" class="text-sky-300/80">· {{ job.current }}</span>
      <div class="mt-1.5 h-1.5 overflow-hidden rounded-full bg-zinc-800">
        <div class="h-full bg-sky-500 transition-all" :style="{ width: `${((job.done + job.failed) / (job.total || 1)) * 100}%` }"></div>
      </div>
    </div>
    <p v-else-if="s.lastMove?.failed" class="mt-2 text-xs text-red-400">{{ s.lastMove.failed }} couldn't be moved. {{ s.lastMove.error }}</p>

    <!-- drives -->
    <div class="mt-3 space-y-2">
      <div class="label">USB drives</div>
      <p v-if="info && !info.helperInstalled" class="text-xs text-zinc-500">This installation can't connect drives by itself. Update allstarVCR first.</p>
      <p v-else-if="info && !drives.length" class="text-xs text-zinc-500">
        None plugged in. Plug a USB stick or drive into the node (FAT32, exFAT, NTFS or ext4); it shows up here in a few seconds.
      </p>
      <div v-for="d in drives" :key="d.uuid" class="rounded-lg border border-zinc-800 bg-zinc-950/50 p-3">
        <div class="flex flex-wrap items-center gap-2">
          <span aria-hidden="true">💾</span>
          <span class="font-medium text-zinc-100">{{ nameOf(d) }}</span>
          <span class="text-xs text-zinc-500">{{ FS[d.fstype] || d.fstype }} · {{ fmtBytes(d.sizeBytes) }}</span>
          <span v-if="location?.uuid === d.uuid && d.ready" class="badge ml-auto bg-sky-500/15 text-sky-300">recordings go here</span>
          <span v-else-if="d.ready" class="badge ml-auto bg-emerald-500/15 text-emerald-300">connected</span>
          <span v-else-if="d.mountedAt" class="badge ml-auto bg-zinc-800 text-zinc-400">in use elsewhere</span>
        </div>
        <div v-if="d.ready && d.totalBytes" class="mt-2">
          <div class="h-1.5 overflow-hidden rounded-full bg-zinc-800">
            <div class="h-full bg-sky-500" :style="{ width: `${(1 - d.freeBytes / d.totalBytes) * 100}%` }"></div>
          </div>
          <div class="mt-1 text-[11px] text-zinc-500">{{ fmtBytes(d.freeBytes) }} free · about {{ Math.floor(d.freeBytes / (s.mp3BytesPerHour || 10.8e6)).toLocaleString() }} hours of recordings</div>
        </div>
        <p v-if="d.mountedAt && !d.ours" class="mt-1 text-[11px] text-zinc-500">Mounted at {{ d.mountedAt }} by something else. Connect takes it over.</p>
        <div class="mt-2 flex flex-wrap gap-2">
          <template v-if="!d.ready">
            <button class="btn btn-primary btn-xs" :disabled="Boolean(busy) || info?.otherBusy" @click="connect(d, true)">Use for recordings</button>
            <button class="btn btn-xs" :disabled="Boolean(busy) || info?.otherBusy" @click="connect(d, false)">Connect only</button>
          </template>
          <template v-else>
            <button v-if="location?.uuid !== d.uuid" class="btn btn-primary btn-xs" @click="useDrive(d)">Use for recordings</button>
            <button v-else class="btn btn-xs" @click="useNode">Save on the node instead</button>
            <button v-if="onNode" class="btn btn-sky btn-xs" :disabled="Boolean(job)" @click="moveAll('usb', d)">Move {{ onNode }} from the node here</button>
            <button v-if="onUsb" class="btn btn-xs" :disabled="Boolean(job)" @click="moveAll('node')">Move {{ onUsb }} back to the node</button>
            <button class="btn btn-ghost btn-xs ml-auto hover:text-red-300" :disabled="Boolean(busy) || Boolean(job)" @click="eject(d)">⏏ Eject</button>
          </template>
        </div>
        <p v-if="busy && busy.uuid === d.uuid" class="mt-2 text-xs text-zinc-400">{{ busy.action === 'usb-eject' ? 'Ejecting…' : 'Connecting…' }}</p>
      </div>
      <p class="text-[11px] leading-snug text-zinc-500">
        On the drive everything goes in an <span class="font-mono text-zinc-400">allstarVCR</span> folder:
        <span class="font-mono text-zinc-400">Recordings/&lt;net&gt;/&lt;date time name&gt;.mp3</span>, each with a .json of who talked when, so it reads well on
        any computer. Press Eject before unplugging. A connected drive comes back by itself after a reboot.
      </p>
    </div>
  </div>
</template>

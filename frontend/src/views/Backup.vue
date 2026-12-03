<script setup>
/**
 * Settings → Backup: back the node up to a USB drive (by hand or automatically) or to this computer,
 * and restore a backup. Backups are made and restored as root by the node helper; see
 * backend/src/backup.js for what's in one.
 */
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { api } from '../lib/api';
import { attempt, toast } from '../lib/toast';
import { live } from '../lib/live';
import { fmtBytes } from '../lib/recordings';
import Modal from '../components/Modal.vue';

const info = ref(null);
const loading = ref(true);
const load = async () => {
  try {
    info.value = await api.get('/backups');
  } catch {
    /* keep the last */
  } finally {
    loading.value = false;
  }
};
let timer;
onMounted(() => {
  load();
  timer = setInterval(load, 5000); // drives come and go without the dashboard hearing about it
});
onUnmounted(() => clearInterval(timer));
watch(() => live.rev.backups, load);

const drives = computed(() => info.value?.drives || []);
const ready = computed(() => drives.value.filter((d) => d.ready));
const notConnected = computed(() => drives.value.filter((d) => !d.ready));
const backups = computed(() => info.value?.backups || []);
const busy = computed(() => info.value?.busy || null);
const blocked = computed(() => Boolean(busy.value || info.value?.otherBusy || !info.value?.helperInstalled));
const nameOf = (d) => d.label || d.model || 'USB drive';
const when = (iso) => (iso ? new Date(iso).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '');
const kind = (b) =>
  b.reason === 'auto' ? 'automatic' : b.reason === 'pre-restore' ? 'before restore' : /uploaded/i.test(b.name) ? 'uploaded' : b.reason === 'manual' ? 'by hand' : '';

// ---- results of the helper's work
const wantDownload = ref(false);
watch(
  () => info.value?.lastResult?.at,
  (at, before) => {
    if (!at || !before) return;
    const r = info.value.lastResult;
    toast(r.message, r.ok ? 'ok' : 'error', r.ok ? 6000 : 12000);
    if (r.action === 'backup' && r.ok && wantDownload.value) {
      wantDownload.value = false;
      const b = backups.value.find((x) => x.where === 'node' && x.reason !== 'pre-restore');
      if (b) download(b);
    }
    if (r.action === 'restore' && restoring.value) waitForRestart(true);
  }
);

// ---- back up now
const backupTo = async (dest) => {
  wantDownload.value = dest === 'download';
  await attempt(() => api.post('/backups/now', { dest }), dest === 'download' ? 'Making a backup to download…' : 'Making a backup on the USB drive…');
  load();
};
const connect = async (d) => {
  await attempt(() => api.post('/usb/mount', { uuid: d.uuid }), `Connecting ${nameOf(d)}…`);
  load();
};
const download = (b) => {
  const a = document.createElement('a');
  a.href = `/api/backups/${b.id}/download`;
  a.download = b.name;
  document.body.appendChild(a);
  a.click();
  a.remove();
};
const remove = async (b) => {
  if (!confirm(`Delete the backup from ${when(b.created)} (${b.place})?`)) return;
  await attempt(() => api.del(`/backups/${b.id}`), 'Backup deleted');
  load();
};

// ---- automatic backups
const saveAuto = async (patch) => {
  const r = await attempt(() => api.put('/backups/settings', patch), 'Saved');
  if (r) load();
};
const autoDriveName = computed(() => {
  const u = info.value?.autoDrive;
  if (!u) return '';
  const d = drives.value.find((x) => x.uuid === u);
  return d ? nameOf(d) : 'the USB drive (not plugged in)';
});
const autoProblem = computed(() => {
  if (!info.value || info.value.auto === 'off') return '';
  if (!info.value.autoDrive) return 'Plug in a USB drive and connect it: automatic backups need a drive left in the node.';
  if (!ready.value.some((d) => d.uuid === info.value.autoDrive)) return `${autoDriveName.value} isn't connected, so automatic backups are waiting for it.`;
  return '';
});

// ---- upload
const fileInput = ref(null);
const uploading = ref(false);
async function upload(e) {
  const f = e.target.files?.[0];
  e.target.value = '';
  if (!f) return;
  uploading.value = true;
  try {
    const res = await fetch('/api/backups/upload', { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(f.name) }, body: f });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(j.error || res.statusText);
    toast(`Uploaded ${f.name}`, 'ok');
    await load();
    const b = backups.value.find((x) => x.id === j.id);
    if (b) ask(b);
  } catch (err) {
    toast(err.message, 'error', 9000);
  } finally {
    uploading.value = false;
  }
}

// ---- restore
const picked = ref(null);
const understood = ref(false);
const restoring = ref(false);
const ask = (b) => {
  picked.value = b;
  understood.value = false;
};
async function restore() {
  const b = picked.value;
  const r = await attempt(() => api.post('/backups/restore', { id: b.id, confirm: true }));
  if (!r) return;
  picked.value = null;
  restoring.value = true;
  waitForRestart(false);
}
/** The helper stops the dashboard while it restores: wait for it to go away and come back. */
let waiting = false;
async function waitForRestart(done) {
  if (waiting) return;
  waiting = true;
  const t0 = Date.now();
  let wentAway = done;
  for (;;) {
    await new Promise((r) => setTimeout(r, 2500));
    let up = false;
    try {
      up = (await fetch('/api/health', { cache: 'no-store' })).ok;
    } catch {
      up = false;
    }
    if (!up) wentAway = true;
    if (up && (wentAway || Date.now() - t0 > 120e3)) break;
  }
  location.reload();
}
</script>

<template>
  <div class="space-y-4">
    <section class="panel p-4">
      <div class="panel-title">Backup &amp; restore</div>
      <p class="text-sm text-zinc-400">
        A backup has everything needed to bring this node back on a new SD card or another computer: its AllStarLink settings (node number and password, radio tuning,
        44Net Connect) and the dashboard's settings, favorites, schedules, nets and announcements. Recordings aren't in it (they stay where they're saved).
      </p>
      <p class="mt-2 text-xs text-warn-300">Backups include your node's passwords. Keep the drive or file somewhere safe and don't share it.</p>
      <p v-if="info && !info.helperInstalled" class="mt-2 text-sm text-red-300">This installation can't make backups by itself. Update allstarVCR (sudo apt install allstarvcr).</p>

      <div v-if="info?.lastRestore" class="mt-3 rounded-md border border-emerald-500/30 bg-emerald-500/10 p-3 text-sm text-emerald-200">
        Restored {{ info.lastRestore.summary }} on {{ when(info.lastRestore.at) }}.
        <span class="text-emerald-300/80">How the node was just before is kept as the "before restore" backup below, in case you want it back.</span>
      </div>
      <div v-if="busy" class="mt-3 flex items-center gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 p-3 text-sm text-amber-200" role="status">
        <span class="h-2 w-2 animate-pulse rounded-full bg-amber-400"></span>
        {{ busy.action === 'restore' ? 'Restoring…' : 'Making a backup…' }}
      </div>
    </section>

    <!-- back up now -->
    <section class="panel p-4">
      <div class="panel-title">Back up now</div>
      <div class="flex flex-wrap items-center gap-2">
        <button v-for="d in ready" :key="d.uuid" class="btn btn-primary btn-xs" :disabled="blocked" @click="backupTo(d.uuid)">Back up to {{ nameOf(d) }}</button>
        <button class="btn btn-xs" :disabled="blocked" title="Make a backup and save it on this computer" @click="backupTo('download')">⇩ Download a backup</button>
        <button v-for="d in notConnected" :key="'c' + d.uuid" class="btn btn-ghost btn-xs" :disabled="blocked" @click="connect(d)">Connect {{ nameOf(d) }}</button>
      </div>
      <p v-if="!loading && !drives.length" class="mt-2 text-xs text-zinc-500">No USB drive plugged in. Plug one in to keep backups on it, or download a backup to this computer.</p>
      <p class="mt-2 text-xs text-zinc-500">On a USB drive, backups go in the <span class="font-mono">allstarVCR/Backups</span> folder. A backup is small (usually well under 10 MB).</p>
    </section>

    <!-- automatic -->
    <section v-if="info" class="panel p-4">
      <div class="panel-title">Automatic backups</div>
      <div class="flex flex-wrap items-end gap-3">
        <label class="flex flex-col gap-1 text-sm">
          <span class="label">How often</span>
          <select class="input w-36" :value="info.auto" @change="saveAuto({ auto: $event.target.value })">
            <option value="off">Off</option>
            <option value="daily">Every day</option>
            <option value="weekly">Every week</option>
          </select>
        </label>
        <label v-if="info.auto !== 'off'" class="flex flex-col gap-1 text-sm">
          <span class="label">To</span>
          <select class="input w-56" :value="info.uuid" @change="saveAuto({ uuid: $event.target.value })">
            <option value="">Same drive as recordings</option>
            <option v-for="d in drives" :key="d.uuid" :value="d.uuid">{{ nameOf(d) }}{{ d.ready ? '' : ' (not connected)' }}</option>
          </select>
        </label>
        <label v-if="info.auto !== 'off'" class="flex flex-col gap-1 text-sm">
          <span class="label">Keep the last</span>
          <input class="input w-20" type="number" min="1" max="60" :value="info.keep" @change="saveAuto({ keep: Number($event.target.value) })" />
        </label>
      </div>
      <p v-if="info.auto !== 'off'" class="mt-2 text-xs text-zinc-500">
        Made in the early morning (2–5 am) when nothing is going on<template v-if="autoDriveName">, on {{ autoDriveName }}</template>. Older automatic backups are removed; ones you make by hand are kept.
        <template v-if="info.lastAuto"> Last one: {{ when(info.lastAuto) }}.</template>
      </p>
      <p v-if="autoProblem" class="mt-2 text-xs text-warn-300">{{ autoProblem }}</p>
    </section>

    <!-- list -->
    <section class="panel p-4">
      <div class="panel-title">
        <span>Backups <span v-if="backups.length" class="normal-case tracking-normal text-zinc-600">({{ backups.length }})</span></span>
        <label class="btn btn-ghost btn-xs cursor-pointer normal-case tracking-normal" :class="{ 'pointer-events-none opacity-50': blocked || uploading }">
          {{ uploading ? 'Uploading…' : 'Restore from a file…' }}
          <input ref="fileInput" type="file" accept=".gz,.tgz,application/gzip" class="hidden" @change="upload" />
        </label>
      </div>
      <p v-if="!loading && !backups.length" class="text-sm text-zinc-500">No backups yet<template v-if="notConnected.length"> (connect the USB drive to see the ones on it)</template>.</p>
      <div v-else class="overflow-x-auto">
        <table class="w-full text-sm">
          <thead class="text-left text-xs uppercase tracking-wide text-zinc-500">
            <tr>
              <th class="py-1 pr-3 font-medium">Made</th>
              <th class="py-1 pr-3 font-medium">Node</th>
              <th class="py-1 pr-3 font-medium">Where</th>
              <th class="py-1 pr-3 font-medium">Size</th>
              <th class="py-1 font-medium"><span class="sr-only">Actions</span></th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="b in backups" :key="b.id" class="border-t border-zinc-800">
              <td class="py-2 pr-3">
                <div class="text-zinc-200">{{ when(b.created) }}</div>
                <div class="text-xs text-zinc-500">
                  <span v-if="kind(b)" class="badge mr-1" :class="b.reason === 'pre-restore' ? 'bg-amber-500/15 text-amber-300' : 'bg-zinc-800 text-zinc-400'">{{ kind(b) }}</span>
                  <template v-if="b.version">allstarVCR {{ b.version }}</template>
                  <template v-if="b.host"> · {{ b.host }}</template>
                </div>
              </td>
              <td class="py-2 pr-3 font-mono">{{ b.nodes.join(', ') || '—' }}</td>
              <td class="py-2 pr-3 text-zinc-400">{{ b.place }}</td>
              <td class="py-2 pr-3 text-zinc-400">{{ fmtBytes(b.sizeBytes) }}</td>
              <td class="py-2 text-right whitespace-nowrap">
                <template v-if="b.valid">
                  <button class="btn btn-xs" title="Save this backup on this computer" @click="download(b)">Download</button>
                  <button class="btn btn-xs btn-primary ml-1" :disabled="blocked" @click="ask(b)">Restore…</button>
                </template>
                <span v-else class="text-xs text-red-300">not a backup</span>
                <button class="btn btn-ghost btn-xs ml-1" :aria-label="`Delete the backup from ${when(b.created)}`" title="Delete" @click="remove(b)">✕</button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <Modal v-if="picked" title="Restore this backup?" @close="picked = null">
      <dl class="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
        <dt class="text-zinc-500">Made</dt>
        <dd>{{ when(picked.created) }}</dd>
        <dt class="text-zinc-500">Node</dt>
        <dd class="font-mono">{{ picked.nodes.join(', ') || '—' }}</dd>
        <dt class="text-zinc-500">From</dt>
        <dd>{{ picked.host || 'unknown' }}<template v-if="picked.version">, allstarVCR {{ picked.version }}</template></dd>
        <dt class="text-zinc-500">Where</dt>
        <dd>{{ picked.place }}</dd>
      </dl>
      <ul class="mt-4 list-disc space-y-1 pl-5 text-sm text-zinc-300">
        <li>This node's AllStarLink settings and the dashboard's settings, favorites, schedules and announcements are replaced with the backup's.</li>
        <li>Asterisk and the dashboard restart: links drop and the page reconnects in about a minute.</li>
        <li>How the node is now is saved first as a "before restore" backup, so you can go back.</li>
        <li>Recordings stay as they are.</li>
      </ul>
      <p v-if="picked.nodes.length && live.config?.localNode && !picked.nodes.includes(String(live.config.localNode))" class="mt-3 text-sm text-warn-300">
        This backup is from node {{ picked.nodes.join(', ') }}, not {{ live.config.localNode }}: this node will become node {{ picked.nodes[0] }}.
      </p>
      <label class="mt-4 flex items-center gap-2 text-sm">
        <input v-model="understood" type="checkbox" class="h-4 w-4 accent-amber-500" />
        I understand, restore it
      </label>
      <div class="mt-4 flex justify-end gap-2">
        <button class="btn btn-ghost" @click="picked = null">Cancel</button>
        <button class="btn btn-primary" :disabled="!understood || blocked" @click="restore">Restore</button>
      </div>
    </Modal>

    <div v-if="restoring" class="fixed inset-0 z-[110] flex items-center justify-center bg-black/80 p-6" role="alertdialog" aria-live="assertive">
      <div class="max-w-sm rounded-xl border border-zinc-700 bg-zinc-900 p-6 text-center">
        <div class="mx-auto mb-3 h-3 w-3 animate-pulse rounded-full bg-amber-400"></div>
        <p class="font-semibold text-zinc-100">Restoring the backup…</p>
        <p class="mt-2 text-sm text-zinc-400">The node and the dashboard are restarting. This page reloads by itself when they're back (about a minute).</p>
      </div>
    </div>
  </div>
</template>

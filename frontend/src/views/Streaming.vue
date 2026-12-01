<script setup>
import { ref, computed, onMounted, onUnmounted, watch } from 'vue';
import { api } from '../lib/api';
import { live } from '../lib/live';
import { attempt, toast } from '../lib/toast';
import Modal from '../components/Modal.vue';

/**
 * Streaming: send the node's audio live to Broadcastify, an Icecast server, YouTube, Facebook, Twitch
 * or any RTMP server. Several streams can run at once (one Asterisk call per node feeds them all).
 * A stream that is on stays on, also after a restart, and reconnects by itself.
 */
const v = ref(null); // { streams, presets, bitrates, sampleRates, tools }
const setup = ref(null); // root helper state (installing ffmpeg)
const editing = ref(null); // form object, or null
const confirmDelete = ref(null);
const tick = ref(Date.now());
let timer = null;
let clock = null;

const load = async () => {
  v.value = await api.get('/streams').catch(() => v.value);
};
const loadSetup = async () => {
  setup.value = (await api.get('/nodes').catch(() => null))?.setup || setup.value;
};
onMounted(() => {
  load();
  loadSetup();
  timer = setInterval(() => {
    if (setup.value?.busy) loadSetup().then(load);
  }, 3000);
  clock = setInterval(() => (tick.value = Date.now()), 1000);
});
onUnmounted(() => {
  clearInterval(timer);
  clearInterval(clock);
});
watch(() => live.rev.streams, load);
watch(() => live.rev.nodes, loadSetup);

const nodes = computed(() => live.config?.nodes || []);
// Destinations tried on a real node so far; the rest are marked "untested" (in the picker and on
// each saved stream). Add a destination here once it has been confirmed working.
const TESTED = new Set(['youtube']);
const PRESET_ORDER = ['broadcastify', 'youtube', 'facebook', 'twitch', 'icecast', 'rtmp'];
const HELP = {
  broadcastify:
    'Needs an approved Broadcastify feed. On broadcastify.com open your feed (My Feeds) and its Technicals: copy the Server, Port, Mount and Password here. Broadcastify asks for 16 kbps mono, which is already set.',
  youtube:
    'In YouTube Studio click Create > Go live > Stream and copy the Stream key. The server URL is already filled in. A new channel has to be verified for live streaming, which can take 24 hours.',
  facebook: 'In Facebook Live Producer pick "Streaming software" and copy the Stream key. The server URL is already filled in.',
  twitch: 'In the Twitch Creator Dashboard open Settings > Stream and copy the Primary Stream key.',
  icecast: 'Any Icecast 2 server: its host name, port, mount point and the source password.',
  rtmp: 'Any service that takes an RTMP stream (Restream, Owncast, Kick, your own server): the server URL and the stream key.',
};

const presetOf = (p) => v.value?.presets?.[p] || {};
const isVideo = (s) => s.kind === 'rtmp';
const needFfmpeg = computed(() => v.value?.tools?.ffmpeg === false && (v.value?.streams || []).some(isVideo));
const installing = computed(() => setup.value?.busy?.action === 'install-ffmpeg');
const lastInstall = computed(() => (setup.value?.lastResult?.action === 'install-ffmpeg' ? setup.value.lastResult : null));

const STATE = {
  off: { dot: 'bg-zinc-600', text: 'Off', cls: 'text-zinc-500' },
  starting: { dot: 'bg-amber-400 animate-pulse', text: 'Starting', cls: 'text-amber-300' },
  live: { dot: 'bg-red-500 animate-pulse', text: 'Live', cls: 'text-red-300' },
  retrying: { dot: 'bg-amber-500', text: 'Reconnecting', cls: 'text-amber-300' },
  error: { dot: 'bg-red-700', text: 'Problem', cls: 'text-red-400' },
};
const state = (s) => STATE[s.status?.state] || STATE.off;
function liveFor(s) {
  if (!s.status?.liveSince) return '';
  const sec = Math.max(0, Math.floor((tick.value - Date.parse(s.status.liveSince)) / 1000));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return h ? `${h} h ${m} min` : m ? `${m} min` : `${sec} s`;
}
const target = (s) => (s.kind === 'icecast' ? `${s.host}:${s.port}${s.mount}` : s.url?.replace(/^rtmps?:\/\//, ''));

// ------------------------------------------------------------ add / edit

function startNew(preset) {
  const p = presetOf(preset);
  editing.value = {
    isNew: true,
    preset,
    name: '',
    node: String(live.config?.localNode || ''),
    host: '',
    port: p.port || '',
    mount: '',
    tls: false,
    user: p.user || 'source',
    bitrate: p.bitrate || 32,
    sampleRate: p.sampleRate || 22050,
    public: false,
    description: '',
    url: p.url || '',
    caption: true,
    secret: '',
    hasSecret: false,
    advanced: false,
  };
}
function startEdit(s) {
  editing.value = { ...s, isNew: false, secret: '', advanced: false };
}
const choosing = ref(false);
const form = computed(() => editing.value);
const formKind = computed(() => presetOf(form.value?.preset).kind);

async function save() {
  const f = form.value;
  const body = { ...f };
  delete body.isNew;
  delete body.status;
  delete body.advanced;
  if (!body.secret) delete body.secret;
  const r = await attempt(() => (f.isNew ? api.post('/streams', body) : api.put(`/streams/${f.id}`, body)), f.isNew ? 'Stream added' : 'Stream saved');
  if (r) {
    editing.value = null;
    load();
  }
}

async function toggle(s) {
  const r = await attempt(() => api.post(`/streams/${s.id}/${s.on ? 'off' : 'on'}`), s.on ? 'Stream stopped' : 'Stream starting');
  if (r) load();
}
async function remove(s) {
  confirmDelete.value = null;
  if (await attempt(() => api.del(`/streams/${s.id}`), 'Stream deleted')) load();
}
async function recheck() {
  if (await attempt(() => api.post('/streams/recheck'))) load();
}
async function installFfmpeg() {
  const r = await attempt(() => api.post('/streams/install-ffmpeg'), 'Installing ffmpeg: this can take a few minutes');
  if (r) setup.value = r.setup;
}

// Picture shown on video streams (instead of the default allstarVCR card)
const fileInput = ref(null);
const pictureFor = ref(null);
function pickPicture(s) {
  pictureFor.value = s;
  fileInput.value.value = '';
  fileInput.value.click();
}
async function uploadPicture(e) {
  const file = e.target.files?.[0];
  const s = pictureFor.value;
  if (!file || !s) return;
  if (!/^image\/(png|jpeg)$/.test(file.type)) return toast('Pick a PNG or JPEG picture', 'error');
  if (file.size > 5 * 1024 * 1024) return toast('That picture is larger than 5 MB', 'error');
  const ok = await attempt(async () => {
    const res = await fetch(`/api/streams/${s.id}/image`, { method: 'PUT', headers: { 'Content-Type': file.type }, body: file });
    if (!res.ok) throw new Error((await res.json().catch(() => null))?.error || `${res.status} ${res.statusText}`);
    return true;
  }, 'Picture saved');
  if (ok) load();
}
async function removePicture(s) {
  if (await attempt(() => api.del(`/streams/${s.id}/image`), 'Back to the default picture')) load();
}
</script>

<template>
  <div class="space-y-4">
    <section class="panel p-4">
      <div class="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 class="text-lg font-semibold text-zinc-100">
            Live streaming <span class="badge ml-1 align-middle bg-amber-500/15 text-amber-300">beta</span>
          </h1>
          <p class="mt-1 max-w-3xl text-sm text-zinc-400">
            Send your node's audio live to Broadcastify, YouTube, Facebook, Twitch or any Icecast or RTMP server. Streams listen
            only: they hear what your node hears and can never key your transmitter. A stream that's on stays on, also after a
            restart, and reconnects by itself if the internet drops.
          </p>
          <p class="mt-2 max-w-3xl text-xs text-amber-300/90">
            Beta: so far only YouTube has been tested on a real node. Broadcastify, Facebook, Twitch, Icecast and other RTMP
            servers should work the same way but haven't been tried yet, so they're marked "untested". If one gives you trouble, please let us know.
          </p>
        </div>
        <button class="btn btn-primary" @click="choosing = true">+ Add a stream</button>
      </div>
    </section>

    <div v-if="needFfmpeg" class="panel flex flex-wrap items-center gap-3 border-amber-700/60 bg-amber-950/30 p-4 text-sm">
      <div class="flex-1 text-amber-200">
        <div class="font-semibold">Video streams need ffmpeg</div>
        <div class="text-xs text-amber-200/80">
          YouTube, Facebook and other video sites need a picture with the audio, which ffmpeg makes. It's a one-time install
          (about 100 MB).
        </div>
        <div v-if="lastInstall && !lastInstall.ok" class="mt-1 text-xs text-red-400">Last try: {{ lastInstall.message }}</div>
      </div>
      <button v-if="setup?.helperInstalled" class="btn btn-primary" :disabled="installing || (setup?.busy && !installing)" @click="installFfmpeg">
        {{ installing ? 'Installing…' : 'Install ffmpeg' }}
      </button>
      <div v-else class="text-xs text-amber-200">
        On the node: <code class="font-mono">sudo apt install ffmpeg</code>, then
        <button class="text-amber-400 hover:underline" @click="recheck">check again</button>
      </div>
    </div>

    <div v-if="!v" class="text-sm text-zinc-500">Loading…</div>
    <div v-else-if="!v.streams.length" class="panel p-8 text-center text-sm text-zinc-500">
      No streams yet. <button class="text-amber-400 hover:underline" @click="choosing = true">Add one</button> to put your node
      on Broadcastify or go live on YouTube.
    </div>

    <section v-for="s in v?.streams || []" :key="s.id" class="panel p-4" :class="s.status.state === 'live' ? 'border-red-900/70' : ''">
      <div class="flex flex-wrap items-center gap-3">
        <span class="h-2.5 w-2.5 shrink-0 rounded-full" :class="state(s).dot"></span>
        <div class="min-w-0 flex-1">
          <div class="flex flex-wrap items-baseline gap-x-2">
            <span class="font-semibold text-zinc-100">{{ s.name }}</span>
            <span v-if="!TESTED.has(s.preset)" class="badge bg-amber-500/15 text-amber-300" title="Not tried on a real node yet; please report how it goes">untested</span>
            <span class="text-xs text-zinc-500">{{ s.label }} · node {{ s.node }}</span>
          </div>
          <div class="truncate font-mono text-xs text-zinc-500">{{ target(s) }}</div>
        </div>
        <div class="text-right text-xs">
          <div class="font-semibold" :class="state(s).cls">
            {{ state(s).text }}<span v-if="s.status.state === 'live'" class="font-normal text-zinc-400"> · {{ liveFor(s) }}</span>
          </div>
        </div>
        <button
          type="button"
          role="switch"
          :aria-checked="s.on"
          :aria-label="`${s.on ? 'Stop' : 'Start'} ${s.name}`"
          class="relative h-6 w-11 shrink-0 rounded-full border transition-colors"
          :class="s.on ? 'border-red-500 bg-red-600' : 'border-zinc-600 bg-zinc-800'"
          @click="toggle(s)"
        >
          <span class="absolute top-0.5 h-4 w-4 rounded-full bg-zinc-100 transition-all" :class="s.on ? 'left-6' : 'left-0.5'"></span>
        </button>
      </div>
      <p v-if="s.on && s.status.message && s.status.state !== 'live'" class="mt-2 text-xs" :class="s.status.state === 'error' ? 'text-red-400' : 'text-amber-300'">
        {{ s.status.message }}
      </p>
      <div class="mt-3 flex flex-wrap items-center gap-2 border-t border-zinc-800 pt-3">
        <button class="btn btn-ghost btn-xs" @click="startEdit(s)">Edit</button>
        <template v-if="isVideo(s)">
          <button class="btn btn-ghost btn-xs" @click="pickPicture(s)">{{ s.hasImage ? 'Change picture' : 'Use my own picture' }}</button>
          <button v-if="s.hasImage" class="btn btn-ghost btn-xs" @click="removePicture(s)">Default picture</button>
        </template>
        <span class="flex-1"></span>
        <button v-if="confirmDelete !== s.id" class="btn btn-ghost btn-xs text-zinc-500" @click="confirmDelete = s.id">Delete</button>
        <template v-else>
          <span class="text-xs text-zinc-400">Delete this stream?</span>
          <button class="btn btn-danger btn-xs" @click="remove(s)">Delete</button>
          <button class="btn btn-ghost btn-xs" @click="confirmDelete = null">Keep</button>
        </template>
      </div>
    </section>
    <input ref="fileInput" type="file" accept="image/png,image/jpeg" class="hidden" @change="uploadPicture" />

    <!-- where to? -->
    <Modal v-if="choosing" title="Stream to…" @close="choosing = false">
      <div class="grid gap-2 sm:grid-cols-2">
        <button
          v-for="p in PRESET_ORDER"
          :key="p"
          class="rounded-lg border border-zinc-700 bg-zinc-950 p-3 text-left transition hover:border-amber-500"
          @click="
            choosing = false;
            startNew(p);
          "
        >
          <div class="font-semibold text-zinc-100">
            {{ presetOf(p).label }}
            <span v-if="TESTED.has(p)" class="badge ml-1 bg-emerald-500/15 text-emerald-400">tested</span>
            <span v-else class="badge ml-1 bg-amber-500/15 text-amber-300" title="Not tried on a real node yet">untested</span>
          </div>
          <div class="text-xs text-zinc-500">{{ presetOf(p).kind === 'icecast' ? 'Audio stream' : 'Video stream (audio + picture)' }}</div>
        </button>
      </div>
    </Modal>

    <!-- add / edit -->
    <Modal v-if="form" :title="`${form.isNew ? 'New' : 'Edit'} ${presetOf(form.preset).label} stream`" @close="editing = null">
      <form class="space-y-3 text-sm" @submit.prevent="save">
        <p class="rounded-md border border-zinc-800 bg-zinc-950 p-3 text-xs text-zinc-400">{{ HELP[form.preset] }}</p>
        <label class="block">
          <span class="label">Name</span>
          <input v-model="form.name" class="input mt-1" :placeholder="presetOf(form.preset).label" maxlength="60" />
        </label>
        <label v-if="nodes.length > 1" class="block">
          <span class="label">Audio from node</span>
          <select v-model="form.node" class="input mt-1">
            <option v-for="n in nodes" :key="n.number" :value="String(n.number)">{{ n.number }}{{ n.main ? ' (main)' : '' }}</option>
          </select>
        </label>

        <template v-if="formKind === 'icecast'">
          <div class="grid grid-cols-[1fr_6rem] gap-2">
            <label class="block">
              <span class="label">Server</span>
              <input v-model="form.host" class="input mt-1 font-mono" placeholder="audio9.broadcastify.com" required />
            </label>
            <label class="block">
              <span class="label">Port</span>
              <input v-model.number="form.port" class="input mt-1 font-mono" inputmode="numeric" required />
            </label>
          </div>
          <label class="block">
            <span class="label">Mount point</span>
            <input v-model="form.mount" class="input mt-1 font-mono" placeholder="/abc123xyz" required />
          </label>
          <label class="block">
            <span class="label">Password</span>
            <input
              v-model="form.secret"
              type="password"
              autocomplete="new-password"
              class="input mt-1 font-mono"
              :placeholder="form.hasSecret ? 'Saved (leave empty to keep it)' : ''"
              :required="!form.hasSecret"
            />
          </label>
          <button type="button" class="text-xs text-zinc-500 hover:text-zinc-300" @click="form.advanced = !form.advanced">
            {{ form.advanced ? '▾' : '▸' }} More settings
          </button>
          <div v-if="form.advanced" class="space-y-3 rounded-md border border-zinc-800 p-3">
            <div class="grid grid-cols-3 gap-2">
              <label class="block">
                <span class="label">User</span>
                <input v-model="form.user" class="input mt-1 font-mono" />
              </label>
              <label class="block">
                <span class="label">Bitrate</span>
                <select v-model.number="form.bitrate" class="input mt-1">
                  <option v-for="b in v.bitrates" :key="b" :value="b">{{ b }} kbps</option>
                </select>
              </label>
              <label class="block">
                <span class="label">Sample rate</span>
                <select v-model.number="form.sampleRate" class="input mt-1">
                  <option v-for="r in v.sampleRates" :key="r" :value="r">{{ r / 1000 }} kHz</option>
                </select>
              </label>
            </div>
            <label class="block">
              <span class="label">Description</span>
              <input v-model="form.description" class="input mt-1" maxlength="200" placeholder="Shown by the server's directory" />
            </label>
            <label class="flex items-center gap-2 text-zinc-300"><input v-model="form.tls" type="checkbox" /> Encrypted connection (TLS)</label>
            <label class="flex items-center gap-2 text-zinc-300"><input v-model="form.public" type="checkbox" /> List in the server's public directory</label>
          </div>
        </template>

        <template v-else>
          <label class="block">
            <span class="label">Stream key</span>
            <input
              v-model="form.secret"
              type="password"
              autocomplete="new-password"
              class="input mt-1 font-mono"
              :placeholder="form.hasSecret ? 'Saved (leave empty to keep it)' : ''"
              :required="!form.hasSecret"
            />
          </label>
          <label class="block">
            <span class="label">Server URL</span>
            <input v-model="form.url" class="input mt-1 font-mono" placeholder="rtmp://…" required />
          </label>
          <label class="flex items-center gap-2 text-zinc-300">
            <input v-model="form.caption" type="checkbox" /> Show the station and who's talking under the picture
          </label>
          <p class="text-xs text-zinc-500">
            Viewers see the allstarVCR "Live audio" picture. After saving you can use your own (PNG or JPEG, 16:9 looks best).
          </p>
        </template>

        <div class="flex justify-end gap-2 pt-2">
          <button type="button" class="btn btn-ghost" @click="editing = null">Cancel</button>
          <button class="btn btn-primary">{{ form.isNew ? 'Add stream' : 'Save' }}</button>
        </div>
        <p v-if="form.isNew" class="text-xs text-zinc-500">The stream starts when you turn it on.</p>
      </form>
    </Modal>
  </div>
</template>

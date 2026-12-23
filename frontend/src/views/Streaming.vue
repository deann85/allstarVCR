<script setup>
import { ref, computed, onMounted, onUnmounted, watch } from 'vue';
import { api } from '../lib/api';
import { live } from '../lib/live';
import { attempt, toast } from '../lib/toast';
import SceneMedia from '../components/SceneMedia.vue';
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
// The hamVCR add-on: when installed, a stream can carry its digital voice too.
const hamvcr = ref(null);
api.get('/addons/hamvcr').then((h) => (hamvcr.value = h)).catch(() => {});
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
const PRESET_ORDER = ['broadcastify', 'youtube', 'facebook', 'twitch', 'icecast', 'rtmp', 'tv'];
const HELP = {
  broadcastify:
    'Needs an approved Broadcastify feed. On broadcastify.com open your feed (My Feeds) and its Technicals: copy the Server, Port, Mount and Password here. Broadcastify asks for 16 kbps mono, which is already set.',
  youtube:
    'In YouTube Studio click Create > Go live > Stream and copy the Stream key. The server URL is already filled in. A new channel has to be verified for live streaming, which can take 24 hours.',
  facebook: 'In Facebook Live Producer pick "Streaming software" and copy the Stream key. The server URL is already filled in.',
  twitch: 'In the Twitch Creator Dashboard open Settings > Stream and copy the Primary Stream key.',
  icecast: 'Any Icecast 2 server: its host name, port, mount point and the source password.',
  tv: 'The weather and nets picture, with the audio of your node, as a video stream that a TV, a Chromecast or a player on your network can open. No key needed. After saving, turn it on and use the links shown on the stream.',
  rtmp: 'Any service that takes an RTMP stream (Restream, Owncast, Kick, your own server): the server URL and the stream key.',
};

const presetOf = (p) => v.value?.presets?.[p] || {};
const isVideo = (s) => s.kind === 'rtmp';
const hasCardPicture = (s) => s.kind === 'rtmp' && s.video !== 'scene';
const needFfmpeg = computed(() => v.value?.tools?.ffmpeg === false && (v.value?.streams || []).some(isVideo));
const installing = computed(() => setup.value?.busy?.action === 'install-ffmpeg');
const lastInstall = computed(() => (setup.value?.lastResult?.action === 'install-ffmpeg' ? setup.value.lastResult : null));

const STATE = {
  off: { dot: 'bg-zinc-600', text: 'Off', cls: 'text-zinc-500' },
  starting: { dot: 'bg-warn-400 animate-pulse', text: 'Starting', cls: 'text-warn-300' },
  live: { dot: 'bg-red-500 animate-pulse', text: 'Live', cls: 'text-red-300' },
  retrying: { dot: 'bg-warn-500', text: 'Reconnecting', cls: 'text-warn-300' },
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
const target = (s) => (s.kind === 'hls' ? 'Weather + nets picture for TVs' : s.kind === 'icecast' ? `${s.host}:${s.port}${s.mount}` : s.url?.replace(/^rtmps?:\/\//, ''));

// ------------------------------------------------------------ add / edit

function startNew(preset) {
  const p = presetOf(preset);
  editing.value = {
    isNew: true,
    preset,
    dv: 'off',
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
    video: 'card',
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

// ------------------------------------------------------------ the weather + nets picture
const sc = ref(null); // { settings, tools, key }
const loadScene = async () => {
  sc.value = await api.get('/scene').catch(() => sc.value);
};
onMounted(loadScene);
watch(() => setup.value?.lastResult, loadScene);
const sceneUrl = computed(() => (sc.value ? `${location.origin}/scene?k=${sc.value.key}` : ''));
// Plain http on its own port (a Chromecast or TV can't use the dashboard's https)
const hlsUrl = (s) => (sc.value ? `http://${location.hostname}:${sc.value.hlsPort}/scene-hls/${sc.value.key}/${s.id}/index.m3u8` : '');
const frameAt = ref(0);

// Send it to a TV on the home network: Chromecast and TVs with Chromecast built in (Vizio, Google TV...), and
// other smart TVs that take a video address (DLNA: Samsung, LG...). Still a test.
const tvWay = (t) => (t.kind === 'dlna' ? 'smart TV (DLNA)' : 'Chromecast');
const CAST_READY = true;
const tvs = ref(null); // null: not looked yet
const finding = ref(false);
const casting = ref([]);
const sentTo = ref('');
const viewers = ref([]);
let viewTimer = null;
const pollViewers = async () => {
  const r = await api.get('/cast/viewers').catch(() => null);
  if (r) ((viewers.value = r.viewers), (casting.value = r.playing));
};
onMounted(() => (viewTimer = setInterval(() => casting.value.length && pollViewers(), 4000)));
onUnmounted(() => clearInterval(viewTimer));
async function findTvs() {
  finding.value = true;
  const r = await attempt(() => api.get('/cast/devices'));
  finding.value = false;
  if (r) {
    tvs.value = r.devices;
    casting.value = r.playing;
  }
}
const castingTo = (t) => casting.value.some((c) => c.host === t.host);
async function castTo(s, t) {
  const r = await attempt(() => api.post('/cast/play', { host: t.host, name: t.name, streamId: s.id }), `Sent to ${t.name}`);
  if (r) {
    casting.value = r.playing;
    sentTo.value = r.sent;
    viewers.value = r.viewers;
  }
}
async function stopCast(t) {
  const r = await attempt(() => api.post('/cast/stop', { host: t.host }), 'Stopped');
  if (r) casting.value = r.playing;
}
const sceneOpen = ref(true);
async function saveScene() {
  const r = await attempt(() => api.put('/scene', sc.value.settings), 'Saved');
  if (r) sc.value.settings = r;
}
async function newKey() {
  if (!confirm('Make a new key? The old picture address stops working: TVs and streams using it need the new one.')) return;
  const r = await attempt(() => api.post('/scene/key'), 'New key made');
  if (r) sc.value.key = r.key;
}
async function installBrowser() {
  const r = await attempt(() => api.post('/scene/install-browser'), 'Installing the browser: this can take a few minutes');
  if (r) setup.value = r.setup;
}
const copy = (t) => navigator.clipboard?.writeText(t).then(() => toast('Copied'), () => {});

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
            Live streaming
          </h1>
          <p class="mt-1 max-w-3xl text-sm text-zinc-400">
            Send your node's audio live to Broadcastify, YouTube, Facebook, Twitch or any Icecast or RTMP server. Streams listen
            only: they hear what your node hears and can never key your transmitter. A stream that's on stays on, also after a
            restart, and reconnects by itself if the internet drops.
          </p>
          <p class="mt-2 max-w-3xl text-xs text-warn-300/90">
            Beta: so far only YouTube has been tested on a real node. Broadcastify, Facebook, Twitch, Icecast and other RTMP
            servers should work the same way but haven't been tried yet, so they're marked "untested". If one gives you trouble, please let us know.
          </p>
        </div>
        <button class="btn btn-primary" @click="choosing = true">+ Add a stream</button>
      </div>
    </section>

    <section v-if="hamvcr?.installed" class="panel border-violet-700/50 bg-violet-950/20 p-4 text-sm">
      <h2 class="font-semibold text-violet-200">Digital voice nets on your streams</h2>
      <p class="mt-1 max-w-3xl text-zinc-300">
        Your streams can also carry what hamVCR hears: a Fusion room, DMR talkgroup or other digital net, for example a KCWide net
        next to your AllStar nets. Edit a stream and pick <b>Digital voice (hamVCR)</b>:
      </p>
      <ul class="mt-1 max-w-3xl list-disc pl-5 text-zinc-400">
        <li><b class="text-zinc-200">During digital voice schedules</b>: while a schedule from Scheduler → Digital voice runs, the net is mixed in with your AllStar audio. The rest of the time, AllStar only.</li>
        <li><b class="text-zinc-200">Always</b>: whatever hamVCR is tuned to, all the time.</li>
        <li><b class="text-zinc-200">Off</b> (new and existing streams): AllStar audio only.</li>
      </ul>
      <p class="mt-1 max-w-3xl text-zinc-400">
        Nothing goes out on your radio: it's only added to the stream. (To transmit it on your radio as well, use "Play on the radio" on the
        Dashboard; then streams already hear it through the node and it isn't added twice.) Your digital voice schedules also show on the
        <router-link to="/calendar" class="text-amber-400 hover:underline">Calendar</router-link> and in the Weather picture's net guide.
      </p>
    </section>

    <div v-if="needFfmpeg" class="panel flex flex-wrap items-center gap-3 border-warn-700/60 bg-warn-950/30 p-4 text-sm">
      <div class="flex-1 text-warn-200">
        <div class="font-semibold">Video streams need ffmpeg</div>
        <div class="text-xs text-warn-200/80">
          YouTube, Facebook and other video sites need a picture with the audio, which ffmpeg makes. It's a one-time install
          (about 100 MB).
        </div>
        <div v-if="lastInstall && !lastInstall.ok" class="mt-1 text-xs text-red-400">Last try: {{ lastInstall.message }}</div>
      </div>
      <button v-if="setup?.helperInstalled" class="btn btn-primary" :disabled="installing || (setup?.busy && !installing)" @click="installFfmpeg">
        {{ installing ? 'Installing…' : 'Install ffmpeg' }}
      </button>
      <div v-else class="text-xs text-warn-200">
        On the node: <code class="font-mono">sudo apt install ffmpeg</code>, then
        <button class="text-warn-400 hover:underline" @click="recheck">check again</button>
      </div>
    </div>

    <section v-if="sc" class="panel p-4">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 class="font-semibold text-zinc-100">Weather picture</h2>
          <p class="mt-1 max-w-3xl text-xs text-zinc-400">
            Like a TV guide channel: the forecast for your station's place on the top half, the time and the nets a page at a time on
            the bottom half (the net on the air first). Every few minutes a full-screen break: the radar, and your own pictures and
            videos, taking turns. Pick it as the picture of a YouTube stream, or add a "TV / Chromecast" stream. Your place comes from
            the Map page.
          </p>
        </div>
        <button class="btn btn-ghost btn-xs" @click="sceneOpen = !sceneOpen">{{ sceneOpen ? 'Hide' : 'Settings' }}</button>
      </div>
      <div v-if="!sc.tools.chrome || !sc.tools.xvfb" class="mt-3 flex flex-wrap items-center gap-2 rounded-md border border-warn-700/60 bg-warn-950/30 p-3 text-xs text-warn-200">
        <span class="flex-1">Streaming this picture needs {{ !sc.tools.chrome ? 'Chrome or Chromium' : '' }}{{ !sc.tools.chrome && !sc.tools.xvfb ? ' and ' : '' }}{{ !sc.tools.xvfb ? 'Xvfb' : '' }} on this computer. (Opening the page in a TV's browser needs nothing.)</span>
        <button v-if="setup?.helperInstalled" class="btn btn-primary btn-xs" :disabled="!!setup?.busy" @click="installBrowser">{{ setup?.busy?.action === 'install-scene-browser' ? 'Installing…' : 'Install' }}</button>
        <span v-else>On the node: <code class="font-mono">sudo apt install xvfb chromium</code></span>
      </div>
      <div v-if="sceneOpen" class="mt-3 space-y-3 text-sm">
        <div class="flex flex-wrap items-center gap-2 text-xs">
          <a :href="sceneUrl" target="_blank" class="btn btn-primary btn-xs">Preview</a>
          <button class="btn btn-ghost btn-xs" @click="copy(sceneUrl)">Copy the TV address</button>
          <button class="btn btn-ghost btn-xs" @click="newKey">New key</button>
          <span class="text-zinc-500">Anyone with this address can see the picture (nothing else), so keep it to your network.</span>
        </div>
        <div class="grid gap-3 sm:grid-cols-3">
          <label class="flex items-center gap-2 text-zinc-300"><input v-model="sc.settings.weather" type="checkbox" /> Show the weather</label>
          <label class="flex items-center gap-2 text-zinc-300"><input v-model="sc.settings.radar" type="checkbox" /> Include the full-screen radar</label>
          <label class="flex items-center gap-2 text-zinc-300"><input v-model="sc.settings.utcClock" type="checkbox" /> Show UTC next to the local time</label>
          <label class="block"
            ><span class="label">Schedule shows for (min)</span
            ><input :value="Math.round((sc.settings.guideFor || 300) / 60)" type="number" min="1" max="30" class="input mt-1" @input="sc.settings.guideFor = Number($event.target.value) * 60"
          /></label>
          <label class="block"><span class="label">Radar and pictures for (s)</span><input v-model.number="sc.settings.fullFor" type="number" min="10" max="120" class="input mt-1" /></label>
          <label class="block"><span class="label">Nets: look ahead (days)</span><input v-model.number="sc.settings.netDays" type="number" min="1" max="14" class="input mt-1" /></label>
          <label class="block"><span class="label">Nets shown as</span><select v-model="sc.settings.layout" class="input mt-1"><option value="grid">Time grid (like the Net Guide)</option><option value="cards">Cards (a list)</option></select></label>
          <label class="block"><span class="label">Each page of nets for (s)</span><input v-model.number="sc.settings.pageHold" type="number" min="5" max="60" class="input mt-1" /></label>
        </div>
        <p class="text-xs text-zinc-500">
          Weather for a region instead of your place, the regional weather map and the national radar (each every so many minutes):
          <router-link to="/settings/tv?tab=weather" class="text-amber-400 hover:underline">TV Station → Weather</router-link>.
        </p>
        <button class="btn btn-primary btn-xs" @click="saveScene">Save</button>
        <div class="rounded-md border border-zinc-800 bg-zinc-900/50 p-3 text-xs text-zinc-400">
          Your own weather station instead of the NWS conditions: <router-link to="/settings/weather" class="text-amber-400 hover:underline">Settings → Weather</router-link>.
        </div>
        <div class="rounded-md border border-zinc-800 bg-zinc-900/50 p-3 text-xs text-zinc-400">
          Ads, programs, lower thirds, a news ticker, slates, 1080p and the as-run log: <router-link to="/settings/tv" class="text-amber-400 hover:underline">TV Station</router-link>.
        </div>
        <SceneMedia :full-for="sc.settings.fullFor || 20" />
      </div>
    </section>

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
            <span v-if="!TESTED.has(s.preset)" class="badge bg-warn-500/15 text-warn-300" title="Not tried on a real node yet; please report how it goes">untested</span>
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
      <p v-if="s.on && s.status.message && s.status.state !== 'live'" class="mt-2 text-xs" :class="s.status.state === 'error' ? 'text-red-400' : 'text-warn-300'">
        {{ s.status.message }}
      </p>
      <div v-if="s.status.needs === 'scene-browser'" class="mt-2 flex flex-wrap items-center gap-2 text-xs text-warn-200">
        <span class="flex-1">The weather picture needs Chrome (or Chromium) and Xvfb on this computer.</span>
        <button v-if="setup?.helperInstalled" class="btn btn-primary btn-xs" :disabled="!!setup?.busy" @click="installBrowser">{{ setup?.busy?.action === 'install-scene-browser' ? 'Installing…' : 'Install them' }}</button>
        <span v-else>On the node: <code class="font-mono">sudo apt install xvfb chromium</code>, then <button class="text-warn-400 hover:underline" @click="recheck">check again</button></span>
      </div>
      <div v-if="s.kind === 'hls'" class="mt-3 space-y-1 rounded-md border border-zinc-800 bg-zinc-950 p-3 text-xs text-zinc-400">
        <div>Video address (VLC, Chromecast apps, smart TVs): <code class="select-all break-all font-mono text-zinc-200">{{ hlsUrl(s) }}</code></div>
        <div>
          Page for a TV's web browser (the picture only, no sound; use the video address for sound):
          <a :href="sceneUrl" target="_blank" class="font-mono text-amber-400 hover:underline">{{ sceneUrl }}</a>
        </div>
        <div v-if="s.on">
          <div v-if="sc?.browserError" class="mb-1 break-all font-mono text-[11px] text-warn-300">{{ sc.browserError }}</div>
          <button class="btn btn-ghost btn-xs" @click="frameAt = Date.now(); loadScene()">What the stream is showing</button>
          <img v-if="frameAt" :key="frameAt" :src="`/api/scene/frame.png?t=${frameAt}`" class="mt-2 w-full max-w-md rounded border border-zinc-800" alt="No picture yet: wait a few seconds and try again" />
        </div>
        <div v-if="!s.on" class="text-zinc-500">Turn the stream on first: the video address only works while it is on.</div>
        <div v-else-if="CAST_READY" class="border-t border-zinc-800 pt-2">
          <div class="flex flex-wrap items-center gap-2">
            <span class="text-zinc-300">Show it on a TV on your network <span class="badge bg-amber-500/20 text-amber-300">test</span>:</span>
            <button class="btn btn-primary btn-xs" :disabled="finding" @click="findTvs">{{ finding ? 'Looking…' : tvs ? 'Look again' : 'Find TVs' }}</button>
          </div>
          <div class="mt-1 text-zinc-500">
            Finds a Chromecast, TVs with Chromecast built in (Vizio SmartCast, Google TV and Android TV sets from Sony, TCL, Hisense and others) and
            other smart TVs that play from the network (Samsung, LG and more). A Roku or Fire TV won't be listed: open the video address above in a
            player app on it, such as VLC.
          </div>
          <div v-if="tvs && !tvs.length" class="mt-1 text-warn-300">
            No TVs found. The TV must be switched on and on the same network as this computer (not a guest Wi-Fi). On a Vizio, finish its SmartCast
            setup first; on a Samsung or LG, allow other devices to connect in its network settings. Then look again.
          </div>
          <div v-if="casting.length" class="mt-2 rounded border border-zinc-800 p-2">
            <div>Sent to the TV: <code class="break-all font-mono text-zinc-300">{{ sentTo || casting[0].url?.replace(/\/scene-hls\/[a-f0-9]{32}\//, '/scene-hls/&lt;key&gt;/') }}</code></div>
            <div v-for="c in casting" :key="c.host" class="text-zinc-400">{{ c.name }}: <b :class="c.state === 'PLAYING' ? 'text-emerald-400' : 'text-warn-300'">{{ c.state || 'waiting' }}</b><span v-if="c.idleReason"> ({{ c.idleReason }})</span>
              <div v-for="(l, i) in c.log" :key="i" class="font-mono text-[11px] text-zinc-500">{{ l }}</div></div>
            <div v-if="viewers.length" class="text-emerald-400">The TV is fetching it: <span v-for="w in viewers" :key="w.ip">{{ w.ip }} ({{ w.requests }} requests, {{ w.agoSec }} s ago) </span></div>
            <div v-else class="text-warn-300">Nothing has fetched the stream yet. If this stays so, the TV can't reach this computer at that address (check the address above is the one on your home network, and that no firewall blocks port {{ sentTo?.match(/:(\d+)\//)?.[1] }}).</div>
          </div>
          <ul v-if="tvs?.length" class="mt-2 space-y-1">
            <li v-for="t in tvs" :key="t.host" class="flex items-center gap-2">
              <span class="flex-1 text-zinc-200">{{ t.name }} <span class="text-zinc-500">{{ t.model }} · {{ tvWay(t) }}</span></span>
              <button v-if="!castingTo(t)" class="btn btn-ghost btn-xs" @click="castTo(s, t)">Show on this TV</button>
              <button v-else class="btn btn-danger btn-xs" @click="stopCast(t)">Stop</button>
            </li>
          </ul>
        </div>
      </div>
      <div class="mt-3 flex flex-wrap items-center gap-2 border-t border-zinc-800 pt-3">
        <button class="btn btn-ghost btn-xs" @click="startEdit(s)">Edit</button>
        <template v-if="hasCardPicture(s)">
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
            <span v-else class="badge ml-1 bg-warn-500/15 text-warn-300" title="Not tried on a real node yet">untested</span>
          </div>
          <div class="text-xs text-zinc-500">{{ presetOf(p).kind === 'icecast' ? 'Audio stream' : presetOf(p).kind === 'hls' ? 'For a TV: weather + nets + audio' : 'Video stream (audio + picture)' }}</div>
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

        <label v-if="hamvcr?.installed || (form.dv && form.dv !== 'off')" class="block">
          <span class="label">Digital voice (hamVCR)</span>
          <select v-model="form.dv" class="input mt-1">
            <option value="off">Off: AllStar audio only</option>
            <option value="scheduled">During digital voice schedules (e.g. a Fusion room net)</option>
            <option value="always">Always: whatever hamVCR is tuned to</option>
          </select>
          <span class="mt-1 block text-xs text-zinc-500">Mixed into this stream only. Nothing goes out on your radio (that is "Play on the radio" on the Dashboard).</span>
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

        <template v-else-if="formKind === 'rtmp'">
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
          <label class="block">
            <span class="label">Picture</span>
            <select v-model="form.video" class="input mt-1">
              <option value="card">The allstarVCR card (light: works on any node)</option>
              <option value="scene">Weather, nets, radar and your pictures (needs a PC-class node)</option>
            </select>
          </label>
          <p class="text-xs text-zinc-500">
            <template v-if="form.video === 'scene'">Viewers see the forecast on top and the time and the nets below, with full-screen breaks for the radar and your own pictures and videos. Set it up in "Weather picture" on this page.</template>
            <template v-else>Viewers see the allstarVCR "Live audio" picture. After saving you can use your own (PNG or JPEG, 16:9 looks best).</template>
          </p>
        </template>

        <p v-if="formKind === 'hls'" class="text-xs text-zinc-500">It needs Chrome (or Chromium) and Xvfb, like the weather picture on YouTube.</p>
        <div class="flex justify-end gap-2 pt-2">
          <button type="button" class="btn btn-ghost" @click="editing = null">Cancel</button>
          <button class="btn btn-primary">{{ form.isNew ? 'Add stream' : 'Save' }}</button>
        </div>
        <p v-if="form.isNew" class="text-xs text-zinc-500">The stream starts when you turn it on.</p>
      </form>
    </Modal>
  </div>
</template>

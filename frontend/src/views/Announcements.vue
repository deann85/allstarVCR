<script setup>
import { ref, reactive, computed, onMounted, onUnmounted, watch } from 'vue';
import { api } from '../lib/api';
import { live } from '../lib/live';
import { attempt, toast } from '../lib/toast';
import { fmtStamp, prefs } from '../lib/ct';
import { toWav, uploadAnnouncement } from '../lib/wav';
import { micOpened, micClosed, isPhone } from '../lib/audio-session';
import { talk, disarmTalk } from '../lib/talk';
import { inputConstraint } from '../lib/audio-devices';

/**
 * Announcement library: record from the microphone, import a file, or type text for the node to
 * speak (Piper). Every announcement is stored ready for Asterisk, and can be test-played on the
 * air or scheduled (Scheduler page).
 */
const items = ref([]);
const scripts = ref([]);
const tts = ref(null); // GET /tts
const tab = ref('tts');
const busy = ref(false);
const editing = ref(null); // { id, title, description }
const confirmDel = ref(null);
const showVoices = ref(false);
let ttsTimer = null;

const nodes = computed(() => live.config?.nodes || []);
const play = reactive({ node: String(live.config?.localNode || ''), mode: 'local' });
watch(
  () => live.config?.localNode,
  (n) => n && !play.node && (play.node = String(n))
);

async function load() {
  items.value = await api.get('/announcements').catch(() => items.value);
}
async function loadTts() {
  tts.value = await api.get('/tts').catch(() => tts.value);
  // Poll while something is installing or downloading.
  clearTimeout(ttsTimer);
  if (tts.value?.busy || tts.value?.voices?.some((v) => v.download && !v.download.error)) ttsTimer = setTimeout(loadTts, 2000);
}
onMounted(async () => {
  load();
  loadTts();
  scripts.value = await api.get('/announcements/scripts').catch(() => []);
});
onUnmounted(() => {
  clearTimeout(ttsTimer);
  stopMic();
});
watch(() => live.rev.announcements, load);
watch(() => live.rev.tts, loadTts);
watch(() => live.rev.nodes, loadTts); // the install helper finished

const fmtDur = (s) => {
  const t = Math.round(s || 0);
  return t >= 60 ? `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}` : `${t}s`;
};
const SOURCE = { tts: ['Text to speech', 'bg-violet-500/15 text-violet-300'], mic: ['Recorded', 'bg-red-500/15 text-red-300'], upload: ['Imported', 'bg-sky-500/15 text-sky-300'] };

// ------------------------------------------------------------------ text to speech
const installedVoices = computed(() => (tts.value?.voices || []).filter((v) => v.installed));
const f = reactive({
  title: '',
  text: '',
  voice: prefs.annVoice || 'en_US-amy-low', // the voice and speaker last used: kept on the node
  speed: 1,
  speaker: Number.isInteger(prefs.annSpeaker) ? prefs.annSpeaker : 0,
  script: '',
});
const fields = reactive({ CALL: '', NODE: '', NET: '', DAY: '', TIME: '', CLUB: '' });
watch(
  () => live.config,
  (c) => {
    if (c && !fields.CALL) fields.CALL = c.callsign || '';
    if (c && !fields.NODE) fields.NODE = String(c.localNode || '');
  },
  { immediate: true }
);
watch(installedVoices, (list) => {
  if (list.length && !list.some((v) => v.id === f.voice)) f.voice = list[0].id;
});
watch(() => f.voice, (v, old) => {
  prefs.annVoice = v;
  if (old) f.speaker = 0;
});
watch(() => f.speaker, (n) => (prefs.annSpeaker = n));
const voiceInfo = computed(() => (tts.value?.voices || []).find((v) => v.id === f.voice) || null);
const speakers = computed(() => voiceInfo.value?.speakers || null);
const voiceTag = (v) => [v.gender, v.quality && v.quality !== 'medium' ? `${v.quality.replace('x_', 'extra ')} quality` : '', v.speakers ? `${v.speakers.length} speakers` : ''].filter(Boolean).join(', ');
// Only the station's chosen languages are offered (Voice languages).
const langs = computed(() => tts.value?.languages || ['en']);
const shown = (v) => langs.value.includes(v.family) || v.id === f.voice;
const langNames = computed(() => (tts.value?.allLanguages || []).filter((l) => langs.value.includes(l.code)).map((l) => l.name));
const editLangs = ref(false);
const langDraft = ref([]);
function openLangs() {
  langDraft.value = [...langs.value];
  editLangs.value = true;
}
async function saveLangs() {
  const r = await attempt(() => api.put('/tts/languages', { languages: langDraft.value }), 'Voice languages saved');
  if (r) {
    tts.value = r;
    editLangs.value = false;
  }
}
// Installed voices grouped by language for the picker.
const installedGroups = computed(() => {
  const g = new Map();
  for (const v of installedVoices.value.filter(shown)) {
    if (!g.has(v.language)) g.set(v.language, []);
    g.get(v.language).push(v);
  }
  return [...g];
});

// Try it: a short sample of the chosen voice, not saved.
const trying = ref(false);
let sample = null;
async function tryVoice() {
  const first = (fill(f.text).replace(/\{[A-Z]+\}/g, '').match(/^[^.!?]*[.!?]?/)?.[0] || '').trim().slice(0, 280);
  trying.value = true;
  try {
    const res = await fetch('/api/tts/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ voice: f.voice, speaker: speakers.value ? Number(f.speaker) : undefined, speed: Number(f.speed), text: first }),
    });
    if (!res.ok) throw new Error((await res.json().catch(() => null))?.error || `${res.status} ${res.statusText}`);
    if (sample) URL.revokeObjectURL(sample.src);
    sample = new Audio(URL.createObjectURL(await res.blob()));
    await sample.play();
  } catch (e) {
    toast(e.message, 'error', 7000);
  } finally {
    trying.value = false;
  }
}

// The voice browser: every Piper voice in the chosen languages.
const voiceSearch = ref('');
const browse = computed(() => {
  const q = voiceSearch.value.trim().toLowerCase();
  return (tts.value?.voices || [])
    .filter((v) => langs.value.includes(v.family) && (!q || `${v.label} ${v.language} ${v.gender}`.toLowerCase().includes(q)))
    .sort((a, b) => Number(b.installed) - Number(a.installed) || a.language.localeCompare(b.language) || a.label.localeCompare(b.label));
});
const FIELD_LABELS = { CALL: 'Call sign', NODE: 'Node', NET: 'Net name', DAY: 'Day', TIME: 'Time', CLUB: 'Club' };
const usedFields = computed(() => Object.keys(FIELD_LABELS).filter((k) => f.text.includes(`{${k}}`)));
const fill = (text) => text.replace(/\{([A-Z]+)\}/g, (m, k) => fields[k] || m);
function useScript(id) {
  const s = scripts.value.find((x) => x.id === id);
  if (!s) return;
  f.text = s.text;
  if (!f.title || scripts.value.some((x) => x.title === f.title)) f.title = s.title;
}
const missing = computed(() => (fill(f.text).match(/\{[A-Z]+\}/g) || []).map((m) => FIELD_LABELS[m.slice(1, -1)] || m));

async function speak() {
  busy.value = true;
  const r = await attempt(
    () => api.post('/announcements/tts', { title: f.title, text: fill(f.text), voice: f.voice, speaker: speakers.value ? Number(f.speaker) : undefined, speed: Number(f.speed) }),
    'Announcement created'
  );
  busy.value = false;
  if (r) {
    f.title = '';
    f.script = '';
    load();
  }
}
const installTts = () => attempt(() => api.post('/tts/install'), 'Installing text to speech; this takes a few minutes').then((r) => r && (tts.value = r) && loadTts());
const getVoice = (v) => attempt(() => api.post(`/tts/voices/${v.id}`), `Downloading ${v.label}`).then((r) => r && (tts.value = r) && loadTts());
const dropVoice = (v) => attempt(() => api.del(`/tts/voices/${v.id}`), `${v.label} removed`).then((r) => r && (tts.value = r));
const pct = (d) => (d?.total ? Math.min(100, Math.round((d.received / d.total) * 100)) : 0);

// ------------------------------------------------------------------ microphone
const micOk = typeof navigator !== 'undefined' && Boolean(navigator.mediaDevices?.getUserMedia) && window.isSecureContext;
const mic = reactive({ state: 'idle', secs: 0, url: '', blob: null, title: '' }); // idle | recording | done
let recorder = null;
let stream = null;
let micTimer = null;
/** Closes the microphone (once), so a phone plays sound on the loudspeaker again. */
function closeMic() {
  if (!stream) return;
  stream.getTracks().forEach((t) => t.stop());
  stream = null;
  micClosed();
}
async function startMic() {
  micOpened();
  try {
    const want = { echoCancellation: false, noiseSuppression: true, autoGainControl: true };
    stream = await navigator.mediaDevices.getUserMedia({ audio: inputConstraint(want) }).catch((e) =>
      e.name === 'NotAllowedError' ? Promise.reject(e) : navigator.mediaDevices.getUserMedia({ audio: want })
    );
  } catch (e) {
    micClosed();
    toast(`The microphone could not be opened: ${e.message}`, 'error', 7000);
    return;
  }
  const chunks = [];
  recorder = new MediaRecorder(stream);
  recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data);
  recorder.onstop = () => {
    mic.blob = new Blob(chunks, { type: recorder.mimeType || 'audio/webm' });
    if (mic.url) URL.revokeObjectURL(mic.url);
    mic.url = URL.createObjectURL(mic.blob);
    mic.state = 'done';
    closeMic();
  };
  recorder.start();
  mic.state = 'recording';
  mic.secs = 0;
  micTimer = setInterval(() => {
    mic.secs++;
    if (mic.secs >= 600) stopMic();
  }, 1000);
}
function stopMic() {
  clearInterval(micTimer);
  if (recorder?.state === 'recording') recorder.stop();
  else closeMic();
}
function discardMic() {
  if (mic.url) URL.revokeObjectURL(mic.url);
  Object.assign(mic, { state: 'idle', secs: 0, url: '', blob: null });
}
async function saveMic() {
  busy.value = true;
  const r = await attempt(async () => uploadAnnouncement(await toWav(mic.blob), { title: mic.title || 'Recording', name: 'recording.wav', source: 'mic' }), 'Recording saved');
  busy.value = false;
  if (r) {
    discardMic();
    mic.title = '';
    load();
  }
}

// ------------------------------------------------------------------ import
const imp = reactive({ file: null, title: '' });
function pickFile(e) {
  imp.file = e.target.files?.[0] || null;
  if (imp.file && !imp.title) imp.title = imp.file.name.replace(/\.[^.]+$/, '');
}
async function saveImport() {
  if (!imp.file) return;
  if (imp.file.size > 40e6) return toast('That file is too large (40 MB at most)', 'error');
  busy.value = true;
  // The browser converts what it can play; raw .ulaw / .gsm (and anything it can't) go as they are.
  const raw = /\.(ulaw|ul|gsm)$/i.test(imp.file.name);
  const r = await attempt(async () => {
    let body = imp.file;
    let name = imp.file.name;
    if (!raw) {
      try {
        body = await toWav(imp.file);
        name = name.replace(/\.[^.]+$/, '') + '.wav';
      } catch {
        /* let the node try */
      }
    }
    return uploadAnnouncement(body, { title: imp.title, name, source: 'upload' });
  }, 'Audio imported');
  busy.value = false;
  if (r) {
    imp.file = null;
    imp.title = '';
    document.getElementById('ann-file').value = '';
    load();
  }
}

// ------------------------------------------------------------------ library
const playing = ref('');
async function testPlay(a) {
  playing.value = a.id;
  const r = await attempt(() => api.post(`/announcements/${a.id}/play`, { node: play.node, mode: play.mode }));
  if (r) toast(r.message, r.ok ? 'ok' : 'warn');
  setTimeout(() => playing.value === a.id && (playing.value = ''), Math.max(2, a.durationSec) * 1000);
  if (!r) playing.value = '';
}
async function saveEdit() {
  const e = editing.value;
  const r = await attempt(() => api.put(`/announcements/${e.id}`, { title: e.title, description: e.description }), 'Saved');
  if (r) {
    editing.value = null;
    load();
  }
}
function remove(a) {
  if (confirmDel.value !== a.id) {
    confirmDel.value = a.id;
    setTimeout(() => confirmDel.value === a.id && (confirmDel.value = null), 3500);
    return;
  }
  confirmDel.value = null;
  attempt(() => api.del(`/announcements/${a.id}`), 'Announcement deleted').then(load);
}
</script>

<template>
  <div class="space-y-4">
    <div class="flex flex-wrap items-end justify-between gap-3">
      <div>
        <h1 class="text-lg font-semibold text-zinc-100">Announcements</h1>
        <p class="text-sm text-zinc-500">
          Station IDs, net reminders and bulletins your node plays on the air. Schedule them on the
          <router-link to="/scheduler" class="text-amber-400 hover:underline">Scheduler</router-link> page.
        </p>
      </div>
    </div>

    <!-- New announcement -->
    <section class="panel p-4">
      <div class="mb-3 flex flex-wrap gap-1" role="tablist">
        <button
          v-for="t in [
            ['tts', 'Type it'],
            ['mic', 'Record it'],
            ['file', 'Import a file'],
          ]"
          :key="t[0]"
          class="btn"
          :class="tab === t[0] ? 'btn-primary' : 'btn-ghost'"
          role="tab"
          :aria-selected="tab === t[0]"
          @click="tab = t[0]"
        >
          {{ t[1] }}
        </button>
      </div>

      <!-- Text to speech -->
      <div v-if="tab === 'tts'" class="space-y-3">
        <div v-if="tts && !tts.installed" class="rounded-lg border border-warn-600/40 bg-warn-500/10 p-3 text-sm text-warn-200">
          <template v-if="tts.busy">Installing text to speech (AllStarLink's asl3-tts, about 110 MB). This takes a few minutes…</template>
          <template v-else>
            <p>Text to speech needs AllStarLink's <span class="font-mono">asl3-tts</span> package (the Piper voice engine, about 110 MB). It runs on the node itself, with no online service.</p>
            <p v-if="tts.lastResult && !tts.lastResult.ok" class="mt-1 text-red-300">{{ tts.lastResult.message }}</p>
            <button v-if="tts.helperInstalled" class="btn btn-primary mt-2" :disabled="tts.otherBusy" @click="installTts">Install text to speech</button>
            <p v-else class="mt-1">On the node, run: <span class="font-mono">sudo apt install asl3-tts</span></p>
          </template>
        </div>

        <template v-else-if="tts">
          <div class="grid gap-3 sm:grid-cols-[1fr_14rem]">
            <label class="block">
              <span class="label">Start from an example</span>
              <select v-model="f.script" class="input mt-1" @change="useScript(f.script)">
                <option value="">Write my own…</option>
                <option v-for="s in scripts" :key="s.id" :value="s.id">{{ s.title }}</option>
              </select>
            </label>
            <label class="block">
              <span class="label">Voice</span>
              <select v-model="f.voice" class="input mt-1">
                <optgroup v-for="[lang, list] in installedGroups" :key="lang" :label="lang">
                  <option v-for="v in list" :key="v.id" :value="v.id">{{ v.label }}{{ voiceTag(v) ? ` (${voiceTag(v)})` : '' }}</option>
                </optgroup>
              </select>
            </label>
          </div>
          <div class="flex flex-wrap items-end gap-3">
            <label v-if="speakers" class="block">
              <span class="label">Speaker ({{ speakers.length }} in this voice)</span>
              <div class="mt-1 flex gap-1">
                <select v-model.number="f.speaker" class="input w-auto">
                  <option v-for="(name, i) in speakers" :key="i" :value="i">#{{ i + 1 }} · {{ name }}</option>
                </select>
                <button type="button" class="btn btn-ghost" title="Pick a speaker at random" @click="f.speaker = Math.floor(Math.random() * speakers.length)">Random</button>
              </div>
            </label>
            <button type="button" class="btn" :disabled="trying || busy" title="Hear the first sentence in this voice (not saved)" @click="tryVoice">
              {{ trying ? 'Speaking…' : '▶ Try this voice' }}
            </button>
            <span class="ml-auto self-center text-xs text-zinc-500">
              Voice languages: <span class="text-zinc-300">{{ langNames.join(', ') }}</span>
              <button type="button" class="ml-1 text-amber-400 hover:underline" @click="editLangs ? (editLangs = false) : openLangs()">{{ editLangs ? 'Close' : 'Change' }}</button>
            </span>
          </div>
          <div v-if="editLangs" class="rounded-lg border border-zinc-800 bg-zinc-950/60 p-3">
            <p class="mb-2 text-xs text-zinc-500">Only voices in these languages are offered. Pick the languages you announce in.</p>
            <div class="flex max-h-56 flex-wrap gap-1.5 overflow-y-auto">
              <label
                v-for="l in tts.allLanguages"
                :key="l.code"
                class="flex cursor-pointer items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs"
                :class="langDraft.includes(l.code) ? 'border-amber-500 bg-amber-500/15 text-amber-100' : 'border-zinc-700 text-zinc-400 hover:border-zinc-500'"
              >
                <input v-model="langDraft" type="checkbox" :value="l.code" class="sr-only" />
                {{ l.name }} <span class="opacity-60">{{ l.voices }}</span>
              </label>
            </div>
            <div class="mt-3 flex gap-2">
              <button type="button" class="btn btn-primary" :disabled="!langDraft.length" @click="saveLangs">Save languages</button>
              <button type="button" class="btn btn-ghost" @click="editLangs = false">Cancel</button>
            </div>
          </div>

          <div v-if="usedFields.length" class="grid gap-2 sm:grid-cols-3">
            <label v-for="k in usedFields" :key="k" class="block">
              <span class="label">{{ FIELD_LABELS[k] }}</span>
              <input v-model.trim="fields[k]" class="input mt-1" :class="k === 'CALL' && 'uppercase'" maxlength="60" />
            </label>
          </div>

          <label class="block">
            <span class="label">What it says</span>
            <textarea v-model="f.text" rows="4" class="input mt-1" maxlength="4000" placeholder="This is N0CALL, AllStar node 123456."></textarea>
            <span class="mt-1 block text-xs text-zinc-500">Call signs are read letter by letter and node numbers digit by digit. Use commas and periods for natural pauses.</span>
          </label>

          <div class="grid gap-3 sm:grid-cols-[1fr_12rem_auto] sm:items-end">
            <label class="block">
              <span class="label">Title</span>
              <input v-model="f.title" class="input mt-1" maxlength="80" placeholder="Hourly station ID" />
            </label>
            <label class="block">
              <span class="label">Speed: {{ Number(f.speed).toFixed(2) }}×</span>
              <input v-model="f.speed" type="range" min="0.7" max="1.3" step="0.05" class="mt-3 w-full accent-amber-500" />
            </label>
            <button class="btn btn-primary" :disabled="busy || !f.text.trim() || missing.length > 0" @click="speak">
              {{ busy ? 'Creating…' : 'Create announcement' }}
            </button>
          </div>
          <p v-if="missing.length" class="text-xs text-warn-400">Fill in: {{ missing.join(', ') }}</p>
          <p v-if="busy" class="text-xs text-zinc-500">Speaking it takes a few seconds, or up to a minute for long text on a Pi Zero.</p>

          <div class="border-t border-zinc-800 pt-3">
            <button class="btn btn-ghost btn-xs" :aria-expanded="showVoices" @click="showVoices = !showVoices">{{ showVoices ? '▾' : '▸' }} More voices</button>
            <div v-if="showVoices" class="mt-2 space-y-1">
              <p class="text-xs text-zinc-500">
                {{ browse.length }} free {{ langNames.join(' / ') }} voices from the Piper project, downloaded to the node
                (<button type="button" class="text-amber-400 hover:underline" @click="openLangs">other languages</button>).
                After a download, pick it above and use Try this voice.
                <a :href="tts.samplesUrl" target="_blank" rel="noopener" class="text-amber-400 hover:underline">Hear samples before downloading</a>.
                “High quality” voices sound a little better but are larger and slower on a Pi Zero.
              </p>
              <input v-model="voiceSearch" class="input w-56" placeholder="Search voices" />
              <ul class="max-h-96 divide-y divide-zinc-800/80 overflow-y-auto text-sm">
                <li v-for="v in browse" :key="v.id" class="flex flex-wrap items-center gap-3 py-1.5">
                  <span class="min-w-[10rem] flex-1 text-zinc-200">
                    {{ v.label }}
                    <span class="text-xs text-zinc-500">{{ v.language }}{{ voiceTag(v) ? ` · ${voiceTag(v)}` : '' }}{{ v.sizeMB ? ` · ${v.sizeMB} MB` : '' }}</span>
                  </span>
                  <template v-if="v.download && !v.download.error">
                    <span class="h-1.5 w-32 overflow-hidden rounded bg-zinc-800"><span class="block h-full bg-amber-500" :style="{ width: `${pct(v.download)}%` }"></span></span>
                    <span class="font-mono text-xs text-zinc-400">{{ pct(v.download) }}%</span>
                  </template>
                  <span v-else-if="v.download?.error" class="text-xs text-red-400">{{ v.download.error }}</span>
                  <span v-if="v.installed" class="badge bg-emerald-500/15 text-emerald-300">installed</span>
                  <button v-if="v.installed && v.removable" class="btn btn-ghost btn-xs" @click="dropVoice(v)">Remove</button>
                  <button v-if="!v.installed && !(v.download && !v.download.error)" class="btn btn-xs" @click="getVoice(v)">Download</button>
                </li>
              </ul>
            </div>
          </div>
        </template>
      </div>

      <!-- Microphone -->
      <div v-else-if="tab === 'mic'" class="space-y-3">
        <p v-if="!micOk" class="text-sm text-warn-300">
          The browser only allows the microphone on a secure (https://) page. Open the dashboard with https:// to record here, or record on your phone and use Import a file.
        </p>
        <template v-else>
          <div class="flex flex-wrap items-center gap-3">
            <button v-if="mic.state !== 'recording'" class="btn btn-danger" :disabled="busy" @click="discardMic() || startMic()">● {{ mic.state === 'done' ? 'Record again' : 'Start recording' }}</button>
            <button v-else class="btn btn-primary" @click="stopMic">■ Stop</button>
            <span v-if="mic.state === 'recording'" class="font-mono text-red-400"><span class="animate-pulse">●</span> {{ fmtDur(mic.secs) }}</span>
            <audio v-if="mic.state === 'done'" :src="mic.url" controls class="h-9"></audio>
          </div>
          <p v-if="talk.armed && isPhone()" class="text-xs text-warn-300">
            Talk is on, so this phone plays sound through the earpiece (like a call) while the microphone is open.
            <button class="underline" @click="disarmTalk()">Turn Talk off</button> to hear it on the speaker.
          </p>
          <div v-if="mic.state === 'done'" class="flex flex-wrap items-end gap-3">
            <label class="block min-w-[14rem] flex-1">
              <span class="label">Title</span>
              <input v-model="mic.title" class="input mt-1" maxlength="80" placeholder="Club ID in my own voice" />
            </label>
            <button class="btn btn-primary" :disabled="busy" @click="saveMic">{{ busy ? 'Saving…' : 'Save to library' }}</button>
            <button class="btn btn-ghost" :disabled="busy" @click="discardMic">Discard</button>
          </div>
          <p class="text-xs text-zinc-500">Speak close to the microphone. Silence at the start and end is trimmed, and the level is evened out for the air.</p>
        </template>
      </div>

      <!-- Import -->
      <div v-else class="space-y-3">
        <div class="flex flex-wrap items-end gap-3">
          <label class="block min-w-[14rem] flex-1">
            <span class="label">Audio file</span>
            <input id="ann-file" type="file" accept="audio/*,.wav,.mp3,.ogg,.m4a,.flac,.ulaw,.ul,.gsm" class="input mt-1" @change="pickFile" />
          </label>
          <label class="block min-w-[14rem] flex-1">
            <span class="label">Title</span>
            <input v-model="imp.title" class="input mt-1" maxlength="80" />
          </label>
          <button class="btn btn-primary" :disabled="busy || !imp.file" @click="saveImport">{{ busy ? 'Importing…' : 'Import' }}</button>
        </div>
        <p class="text-xs text-zinc-500">WAV, MP3, OGG, M4A, FLAC, or Asterisk .ulaw / .gsm files, up to 10 minutes. Everything is converted for the node and evened out in level.</p>
      </div>
    </section>

    <!-- Library -->
    <section class="panel overflow-hidden">
      <div class="panel-title flex-wrap gap-2 px-4 pt-4">
        <span>Library</span>
        <div class="flex flex-wrap items-center gap-2 normal-case tracking-normal">
          <span class="text-zinc-500">Test Play on</span>
          <select v-model="play.node" class="input w-auto py-1">
            <option v-for="n in nodes" :key="n.number" :value="n.number">{{ n.label ? `${n.label} · ` : '' }}{{ n.number }}</option>
          </select>
          <select v-model="play.mode" class="input w-auto py-1">
            <option value="local">This node only</option>
            <option value="global">This node and its links</option>
          </select>
        </div>
      </div>
      <div v-if="!items.length" class="px-4 pb-8 pt-4 text-center text-sm text-zinc-500">No announcements yet. Type, record or import one above.</div>
      <ul class="divide-y divide-zinc-800/80">
        <li v-for="a in items" :key="a.id" class="space-y-2 px-4 py-3">
          <div class="flex flex-wrap items-center gap-x-4 gap-y-2">
            <div class="min-w-[12rem] flex-1">
              <div class="flex flex-wrap items-center gap-2">
                <span class="font-semibold text-zinc-100">{{ a.title }}</span>
                <span class="badge" :class="SOURCE[a.source]?.[1]">{{ SOURCE[a.source]?.[0] || a.source }}</span>
                <span class="font-mono text-xs text-zinc-400">{{ fmtDur(a.durationSec) }}</span>
              </div>
              <div v-if="a.description" class="text-xs text-zinc-400">{{ a.description }}</div>
              <div class="text-[11px] text-zinc-500">
                Added {{ fmtStamp(a.createdAt, prefs.h24) }}<template v-if="a.lastPlayedAt"> · last played {{ fmtStamp(a.lastPlayedAt, prefs.h24) }}</template>
              </div>
            </div>
            <audio :src="`/api/announcements/${a.id}/audio`" controls preload="none" class="h-9 max-w-full"></audio>
            <div class="flex gap-1">
              <button class="btn btn-primary btn-xs" :disabled="playing === a.id || !play.node" :title="`Play it on the air now on node ${play.node}`" @click="testPlay(a)">
                {{ playing === a.id ? 'On the air…' : '▶ Test Play' }}
              </button>
              <button class="btn btn-xs" @click="editing = { id: a.id, title: a.title, description: a.description || '' }">Edit</button>
              <a class="btn btn-ghost btn-xs" :href="`/api/announcements/${a.id}/audio?download=1`" title="Download">⤓</a>
              <button class="btn btn-xs" :class="confirmDel === a.id ? 'btn-danger animate-pulse' : 'hover:border-red-700'" @click="remove(a)">
                {{ confirmDel === a.id ? 'Confirm' : 'Delete' }}
              </button>
            </div>
          </div>
          <div v-if="editing?.id === a.id" class="grid gap-2 rounded-lg border border-zinc-800 p-3 sm:grid-cols-[1fr_2fr_auto] sm:items-end">
            <label class="block"><span class="label">Title</span><input v-model="editing.title" class="input mt-1" maxlength="80" /></label>
            <label class="block"><span class="label">Description</span><input v-model="editing.description" class="input mt-1" maxlength="300" /></label>
            <div class="flex gap-1">
              <button class="btn btn-primary" :disabled="!editing.title.trim()" @click="saveEdit">Save</button>
              <button class="btn btn-ghost" @click="editing = null">Cancel</button>
            </div>
          </div>
          <details v-if="a.text" class="text-xs text-zinc-500">
            <summary class="cursor-pointer">Text</summary>
            <p class="mt-1 whitespace-pre-wrap text-zinc-400">{{ a.text }}</p>
          </details>
        </li>
      </ul>
    </section>
  </div>
</template>

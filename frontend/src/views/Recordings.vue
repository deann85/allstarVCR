<script setup>
import { ref, computed, watch } from 'vue';
import { api } from '../lib/api';
import { attempt } from '../lib/toast';
import { fmtDuration, fmtStamp, prefs, tz } from '../lib/ct';
import { useRecordings, elapsed, fmtBytes, nodeColor } from '../lib/recordings';
import RecorderCard from '../components/RecorderCard.vue';
import RecWave from '../components/RecWave.vue';
import { useRecPlayer } from '../lib/rec-player';

const { recordings, settings, now, load } = useRecordings();
const selectedId = ref(null);
const skipSilence = ref(false);
// One player for the page: list cards, the waveform, the talker timeline and the transmission list
// all play and seek through it (see lib/rec-player.js).
const p = useRecPlayer({ onTime: skipGaps });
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

function skipGaps(a) {
  if (!skipSilence.value || a.paused || p.playingId.value !== selectedId.value) return;
  const at = a.currentTime;
  if (talkers.value.some((s) => at >= s.start && at < s.end)) return;
  const next = talkers.value.find((s) => s.start > at + 1.5);
  if (next) a.currentTime = Math.max(0, next.start - 0.5);
}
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
const setKeep = (days) => attempt(() => api.put('/recordings-settings', { keepDays: Number(days) }), 'Retention updated').then(load);

const statusCls = {
  recording: 'bg-red-600 text-white animate-pulse',
  processing: 'bg-amber-500/20 text-amber-300',
  ready: 'bg-emerald-500/15 text-emerald-400',
  failed: 'bg-red-900/60 text-red-300',
};
const totalSize = computed(() => recordings.value.reduce((a, r) => a + (r.sizeBytes || 0), 0));
</script>

<template>
  <div class="space-y-4">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <div>
        <h1 class="text-lg font-semibold text-zinc-100">Recordings</h1>
        <p class="text-sm text-zinc-500">Recorded only when you start one, or when a schedule set to record runs.</p>
      </div>
      <label class="flex items-center gap-2 text-xs text-zinc-400">
        Keep recordings
        <select class="input w-auto py-1 text-xs" :value="settings.keepDays" @change="setKeep($event.target.value)">
          <option :value="0">forever</option>
          <option v-for="d in [7, 14, 30, 60, 90, 180, 365]" :key="d" :value="d">{{ d }} days</option>
        </select>
        <span class="font-mono text-zinc-600">{{ fmtBytes(totalSize) }} used</span>
      </label>
    </div>

    <div class="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,24rem)_minmax(0,1fr)]">
      <!-- list -->
      <div class="space-y-4">
        <RecorderCard />
        <section class="panel overflow-hidden">
          <div v-if="!recordings.length" class="p-6 text-center text-sm text-zinc-500">No recordings yet.</div>
          <ul class="max-h-[60vh] divide-y divide-zinc-800/80 overflow-y-auto">
            <li
              v-for="r in recordings"
              :key="r.id"
              class="cursor-pointer px-4 py-3 transition"
              :class="r.id === selectedId ? 'bg-amber-500/10' : 'hover:bg-zinc-800/40'"
              @click="r.status === 'ready' && (selectedId = r.id)"
            >
              <div class="flex items-center gap-2">
                <span class="badge" :class="statusCls[r.status]">{{ r.status === 'recording' ? '● rec' : r.status }}</span>
                <span class="flex-1 truncate font-medium text-zinc-100">{{ r.label }}</span>
                <span v-if="r.source === 'schedule'" class="badge bg-violet-500/15 text-violet-300">sched</span>
              </div>
              <div class="mt-1 flex gap-3 font-mono text-xs text-zinc-500">
                <span>{{ fmtStamp(r.startedAt, prefs.h24) }} {{ tz.abbr }}</span>
                <span>{{ r.status === 'recording' ? fmtDuration(elapsed(r, now)) : fmtDuration(r.durationSec) }}</span>
                <span>{{ r.talkers.length }} tx</span>
                <span>{{ fmtBytes(r.sizeBytes) }}</span>
              </div>
              <RecWave v-if="r.status === 'ready'" :rec="r" :p="p" class="mt-2" />
              <div v-if="r.error" class="mt-1 text-xs text-red-400">{{ r.error }}</div>
              <div v-else-if="r.stopReason?.includes('dropped')" class="mt-1 text-xs text-amber-400">Stopped early: {{ r.stopReason }}</div>
              <div v-else-if="r.status === 'recording' && r.targetNode" class="mt-1 text-xs text-zinc-500">Stops if node {{ r.targetNode }} drops</div>
            </li>
          </ul>
        </section>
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
            <a class="btn btn-xs" :href="`/api/recordings/${selected.id}/audio?download=1`">Download</a>
            <button class="btn btn-xs" :class="confirmDel === selected.id ? 'btn-danger' : 'hover:border-red-700'" @click="remove(selected)">
              {{ confirmDel === selected.id ? 'Confirm delete' : 'Delete' }}
            </button>
          </div>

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
            <label class="flex items-center gap-1.5 text-xs text-zinc-300" title="Jump over gaps between transmissions while playing">
              <input v-model="skipSilence" type="checkbox" class="accent-amber-500" :disabled="!talkers.length" /> Skip gaps
            </label>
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

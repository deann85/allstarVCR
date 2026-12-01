<script setup>
/**
 * A recording's play/pause button and loudness waveform (from GET /api/recordings `wave`): tap or
 * click anywhere on it to play from there; Left/Right arrows seek 10 s. Fills its card's width.
 */
import { computed } from 'vue';
import { clock } from '../lib/rec-player';

const props = defineProps({
  rec: { type: Object, required: true },
  p: { type: Object, required: true }, // useRecPlayer()
  size: { type: String, default: 'md' }, // 'lg' in the player panel
});

const W = 240;
const H = 32;
const QUIET_PCT = 5;
const r = computed(() => props.rec);
const wave = computed(() => r.value.wave);
const loaded = computed(() => props.p.playingId.value === r.value.id);
const playing = computed(() => props.p.isPlaying(r.value));
const progress = computed(() => props.p.progress(r.value));
const total = computed(() => (loaded.value && props.p.len.value) || r.value.durationSec || wave.value?.durationSec || 0);

// All bars as one path (not 240 elements), split at the play position.
function barsPath(bars, from, to) {
  let d = '';
  const bw = W / bars.length;
  const w = Math.max(0.6, bw - 0.4).toFixed(2);
  for (let i = from; i < to; i++) {
    const h = Math.max(1, (bars[i] / 100) * H);
    d += `M${(i * bw).toFixed(2)} ${((H - h) / 2).toFixed(2)}h${w}v${h.toFixed(2)}h-${w}z`;
  }
  return d;
}
const split = computed(() => (wave.value ? Math.round(progress.value * wave.value.bars.length) : 0));
const played = computed(() => (wave.value ? barsPath(wave.value.bars, 0, split.value) : ''));
const rest = computed(() => (wave.value ? barsPath(wave.value.bars, split.value, wave.value.bars.length) : ''));

function seekClick(ev) {
  const box = ev.currentTarget.getBoundingClientRect();
  props.p.seekFrac(r.value, (ev.clientX - box.left) / box.width);
}
function seekKey(ev) {
  if (ev.key !== 'ArrowLeft' && ev.key !== 'ArrowRight') return;
  ev.preventDefault();
  if (!total.value) return;
  const cur = loaded.value ? props.p.pos.value : 0;
  props.p.seekTo(r.value, Math.min(total.value, Math.max(0, cur + (ev.key === 'ArrowRight' ? 10 : -10))));
}
</script>

<template>
  <div class="flex items-center gap-3" @click.stop>
    <button
      type="button"
      class="flex h-11 w-11 shrink-0 items-center justify-center rounded-full border transition"
      :class="playing ? 'border-amber-500 bg-amber-500 text-zinc-950' : 'border-zinc-700 bg-zinc-800 text-zinc-100 hover:border-amber-500'"
      :aria-label="`${playing ? 'Pause' : 'Play'} ${r.label}`"
      @click="p.toggle(r)"
    >
      <svg v-if="playing" class="h-4 w-4" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M6 4h4v16H6zM14 4h4v16h-4z" /></svg>
      <svg v-else class="ml-0.5 h-4 w-4" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M7 4v16l13-8z" /></svg>
    </button>
    <div class="min-w-0 flex-1">
      <svg
        v-if="wave"
        :viewBox="`0 0 ${W} ${H}`"
        preserveAspectRatio="none"
        class="block w-full cursor-pointer touch-manipulation rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
        :class="size === 'lg' ? 'h-14' : 'h-10'"
        role="slider"
        tabindex="0"
        :aria-label="`Position in ${r.label}`"
        aria-valuemin="0"
        aria-valuemax="100"
        :aria-valuenow="Math.round(progress * 100)"
        :aria-valuetext="`${loaded ? `${clock(p.pos.value)} of ${clock(total)}` : `${clock(total)} long`}, ${wave.soundPct}% has sound`"
        @click="seekClick"
        @keydown="seekKey"
      >
        <title>{{ wave.soundPct }}% of the recording has sound</title>
        <path class="text-amber-400" fill="currentColor" :d="played" />
        <path class="text-zinc-500/80" fill="currentColor" :d="rest" />
        <line
          v-if="loaded"
          :x1="progress * W"
          :x2="progress * W"
          y1="0"
          :y2="H"
          class="text-zinc-100"
          stroke="currentColor"
          stroke-width="1"
          vector-effect="non-scaling-stroke"
        />
      </svg>
      <div v-else class="flex w-full items-center rounded bg-zinc-800/50 px-3 text-xs text-zinc-500" :class="size === 'lg' ? 'h-14' : 'h-10'">
        Measuring audio…
      </div>
      <div class="mt-1 flex items-center gap-2 text-xs text-zinc-500">
        <span v-if="wave && wave.soundPct < QUIET_PCT" class="rounded border border-zinc-700 px-1.5 py-0.5" :title="`${wave.soundPct}% of the recording has sound`">Mostly silent</span>
        <span class="ml-auto font-mono">{{ loaded ? `${clock(p.pos.value)} / ${clock(total)}` : clock(total) }}</span>
      </div>
    </div>
  </div>
</template>

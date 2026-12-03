<script setup>
/** The big push-to-talk button, shown on every page while Talk is armed (phones, tablets and mouse). */
import { ref, computed, onUnmounted, watch } from 'vue';
import { talk, setPressing, setLatch } from '../lib/talk';

const now = ref(Date.now());
let t = null;
watch(
  () => talk.keyed,
  (k) => {
    clearInterval(t);
    if (k) t = setInterval(() => (now.value = Date.now()), 250);
  }
);
onUnmounted(() => clearInterval(t));
const secs = computed(() => (talk.keyed && talk.since ? Math.max(0, Math.floor((now.value - talk.since) / 1000)) : 0));
const mmss = (s) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
const label = computed(() => {
  if (talk.othersTalking) return 'Busy';
  if (talk.keyed) return 'Talking';
  if (talk.pressing) return 'Keying…';
  if (talk.state !== 'ready') return 'Connecting…';
  return talk.latch ? 'Tap to talk' : 'Hold to talk';
});

function down(e) {
  e.preventDefault();
  e.currentTarget.setPointerCapture?.(e.pointerId);
  if (talk.latch) setPressing(!talk.pressing);
  else setPressing(true);
}
function up() {
  if (!talk.latch) setPressing(false);
}
</script>

<template>
  <div v-if="talk.armed" class="pointer-events-none fixed inset-x-0 bottom-3 z-[90] flex justify-center px-3" role="region" aria-label="Push to talk">
    <div class="pointer-events-auto flex max-w-md flex-col items-center gap-1.5 rounded-2xl border border-zinc-700 bg-zinc-950/95 px-4 py-3 shadow-2xl backdrop-blur">
      <button
        type="button"
        class="flex h-20 w-20 touch-none select-none flex-col items-center justify-center rounded-full border-4 text-sm font-bold uppercase tracking-wide transition sm:h-16 sm:w-16 sm:text-xs"
        :class="
          talk.keyed
            ? 'scale-105 border-red-300 bg-red-600 text-white shadow-glow-red'
            : talk.othersTalking
              ? 'border-zinc-600 bg-zinc-800 text-zinc-500'
              : talk.state === 'ready'
                ? 'border-red-500 bg-red-900/60 text-red-100 hover:bg-red-800/70'
                : 'border-zinc-600 bg-zinc-800 text-zinc-400'
        "
        :disabled="talk.state !== 'ready' || talk.othersTalking"
        :aria-pressed="talk.pressing"
        aria-label="Push to talk"
        @pointerdown="down"
        @pointerup="up"
        @pointercancel="up"
        @lostpointercapture="up"
        @contextmenu.prevent
      >
        <span>TX</span>
      </button>
      <div class="text-center text-xs" :class="talk.keyed ? 'text-red-200' : 'text-zinc-300'">
        {{ label }}<template v-if="talk.keyed"> · {{ mmss(secs) }} / {{ mmss(talk.maxSeconds) }}</template>
        <span class="hidden text-zinc-500 lg:inline"> · or hold Space</span>
      </div>
      <div class="h-1 w-32 overflow-hidden rounded bg-zinc-800" aria-hidden="true">
        <div class="h-full transition-[width] duration-100" :class="talk.keyed ? 'bg-red-400' : 'bg-zinc-500'" :style="{ width: `${Math.min(100, Math.round(talk.level * 140))}%` }"></div>
      </div>
      <p v-if="talk.keyed && talk.audio" class="text-center text-[11px]" :class="talk.audio.peakDb == null || talk.audio.peakDb < -45 ? 'text-warn-300' : 'text-emerald-300'">
        <template v-if="!talk.audio.received">No microphone audio is reaching the node.</template>
        <template v-else-if="talk.audio.peakDb == null || talk.audio.peakDb < -45">The node gets your audio, but it's silent: check the microphone.</template>
        <template v-else>Node is getting your audio ({{ talk.audio.peakDb }} dBFS)</template>
      </p>
      <p v-if="talk.error" class="max-w-xs text-center text-[11px] text-red-300">{{ talk.error }}</p>
      <p v-else-if="talk.warning" class="max-w-xs text-center text-[11px] text-warn-300">{{ talk.warning }}</p>
      <label class="flex items-center gap-1.5 text-[11px] text-zinc-500">
        <input type="checkbox" class="h-3 w-3 accent-red-500" :checked="talk.latch" @change="setLatch($event.target.checked)" /> Tap on / tap off
      </label>
    </div>
  </div>
</template>

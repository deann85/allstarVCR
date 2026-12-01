<script setup>
import { computed } from 'vue';
import { live } from '../lib/live';
import { listen, startListening, stopListening, setVolume, MAX_VOLUME } from '../lib/listen';

/**
 * Listen control in the top bar, on every page: audio keeps playing when you change pages (it lives
 * in lib/listen.js), so the way to see and stop it goes along. The Dashboard has the full panel.
 */
const short = computed(() => {
  if (listen.state === 'error') return 'Reconnecting';
  if (listen.state !== 'live') return 'Connecting';
  if (listen.target) return `${listen.autoLinked ? 'Monitoring' : 'Linked to'} ${listen.target}`;
  return `Node ${listen.localNode || live.config?.localNode || ''}`;
});
const dot = computed(() =>
  listen.state === 'live' ? 'bg-sky-400 shadow-[0_0_8px_rgb(var(--c-sky-400)/0.8)]' : listen.state === 'error' ? 'bg-red-500 animate-pulse' : 'bg-amber-400 animate-pulse'
);
const full = computed(() => (listen.state === 'error' ? listen.error || 'Reconnecting' : `Listening: ${short.value}`));
</script>

<template>
  <button
    v-if="!listen.on"
    class="btn btn-ghost btn-xs"
    :disabled="!live.status?.amiConnected"
    title="Play the node audio in this browser (listen only, never transmits). Keeps playing on every page."
    @click="startListening()"
  >
    🔊 Listen
  </button>
  <div v-else class="flex items-center gap-2 rounded-md border border-sky-600/70 bg-sky-500/10 px-2 py-1" :title="full">
    <span class="h-2 w-2 shrink-0 rounded-full" :class="dot"></span>
    <span class="max-w-[11rem] truncate font-mono text-[11px] text-sky-200">{{ short }}</span>
    <div class="hidden h-1.5 w-12 overflow-hidden rounded bg-zinc-800 sm:block" aria-hidden="true">
      <div class="h-full bg-sky-400 transition-[width] duration-100" :style="{ width: `${Math.min(100, Math.round(listen.level * 140))}%` }"></div>
    </div>
    <input
      type="range"
      min="0"
      :max="MAX_VOLUME"
      step="0.1"
      class="hidden w-16 accent-sky-400 md:block"
      :value="listen.volume"
      aria-label="Listen volume"
      :title="`Volume ${Math.round(listen.volume * 100)}%`"
      @input="setVolume($event.target.value)"
    />
    <button class="rounded px-1.5 text-xs text-sky-200 hover:bg-sky-500/20" title="Stop listening" aria-label="Stop listening" @click="stopListening()">■</button>
  </div>
</template>

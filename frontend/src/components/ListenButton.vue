<script setup>
import { computed } from 'vue';
import { live } from '../lib/live';
import { listen, startListening, stopListening, setVolume, MAX_VOLUME } from '../lib/listen';

const stateText = computed(() => {
  if (!listen.on) return 'Hear the node here';
  if (listen.state === 'live') {
    const parts = [listen.target ? `Live · ${listen.autoLinked ? 'monitoring' : 'linked to'} ${listen.target}` : 'Live'];
    if (listen.localNode) parts.push(`via node ${listen.localNode}`);
    if (listen.listeners > 1) parts.push(`${listen.listeners} listening`);
    return parts.join(' · ');
  }
  if (listen.state === 'error') return listen.error || 'Error; retrying';
  return 'Connecting…';
});
// Audio state lives in lib/listen.js, so it keeps playing if this panel re-renders.
const toggle = () => (listen.on ? stopListening() : startListening());
</script>

<template>
  <div class="tele min-w-[11rem]" :class="listen.on && listen.state === 'live' && 'border-sky-500 bg-sky-500/10'">
    <div class="label" :class="listen.on && listen.state === 'live' && '!text-sky-300'">Listen</div>
    <div class="flex items-center gap-2">
      <button
        class="btn btn-xs"
        :class="listen.on ? 'btn-sky' : ''"
        :disabled="!listen.on && !live.status?.amiConnected"
        :title="listen.on ? 'Stop listening' : 'Play the node audio in this browser (listen only, never transmits)'"
        @click="toggle"
      >
        {{ listen.on ? '■ Stop' : '🔊 Listen' }}
      </button>
      <div v-if="listen.on" class="h-2 flex-1 overflow-hidden rounded bg-zinc-800" title="Audio level">
        <div class="h-full bg-sky-400 transition-[width] duration-100" :style="{ width: `${Math.min(100, Math.round(listen.level * 140))}%` }"></div>
      </div>
    </div>
    <div class="mt-1 truncate text-[11px]" :class="listen.state === 'error' ? 'text-red-400' : 'text-zinc-500'" :title="stateText">{{ stateText }}</div>
    <div v-if="listen.on" class="mt-1 flex items-center gap-2">
      <input
        type="range"
        min="0"
        :max="MAX_VOLUME"
        step="0.1"
        class="w-full accent-sky-400"
        :value="listen.volume"
        aria-label="Listen volume"
        title="Volume (above 100% boosts quiet audio; a limiter keeps it from distorting)"
        @input="setVolume($event.target.value)"
      />
      <span class="w-9 text-right font-mono text-[10px] text-zinc-400">{{ Math.round(listen.volume * 100) }}%</span>
    </div>
  </div>
</template>

<script setup>
import { computed } from 'vue';
import { live } from '../lib/live';
import { listen, tuneIn, stopListening } from '../lib/listen';

const props = defineProps({
  node: { type: [String, Number], required: true },
  size: { type: String, default: 'md' }, // md | sm
});

const node = computed(() => String(props.node));
const playing = computed(() => listen.on && listen.target === node.value);
const disabled = computed(
  () => !live.status?.amiConnected || node.value === String(live.config?.localNode) || (live.config?.nodes || []).some((n) => n.number === node.value)
);
const title = computed(() =>
  playing.value
    ? `Stop listening to ${node.value}${listen.autoLinked ? ' (and unlink it)' : ''}`
    : `Listen to ${node.value} here: links it in monitor mode (receive only) and plays the audio in this browser`
);
const click = () => (playing.value ? stopListening() : tuneIn(node.value));
</script>

<template>
  <button
    type="button"
    class="flex shrink-0 items-center justify-center rounded-full border transition disabled:cursor-not-allowed disabled:opacity-30"
    :class="[
      size === 'sm' ? 'h-6 w-6 text-[10px]' : 'h-7 w-7 text-xs',
      playing ? 'border-sky-400 bg-sky-500 text-zinc-950 shadow-[0_0_10px_rgb(var(--c-sky-400)/0.6)]' : 'border-zinc-600 bg-zinc-900/80 text-zinc-200 hover:border-sky-400 hover:text-sky-300',
      listen.busy && 'animate-pulse',
    ]"
    :disabled="disabled || listen.busy"
    :title="title"
    :aria-label="title"
    @click.stop="click"
    @keydown.enter.stop
  >
    <!-- Drawn, not the ▶ character: Windows renders that as a blue emoji tile. -->
    <svg v-if="playing" viewBox="0 0 10 10" class="h-[38%] w-[38%]" aria-hidden="true"><rect width="10" height="10" rx="1" fill="currentColor" /></svg>
    <svg v-else viewBox="0 0 10 10" class="ml-[2px] h-[42%] w-[42%]" aria-hidden="true"><path d="M1 0.5 L9.5 5 L1 9.5 Z" fill="currentColor" /></svg>
  </button>
</template>

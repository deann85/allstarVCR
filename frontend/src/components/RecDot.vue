<script setup>
import { ref, computed } from 'vue';
import { recordState, recordTitle, toggleRecord } from '../lib/net-record';

const props = defineProps({
  block: { type: Object, required: true },
  schedules: { type: Array, default: () => [] },
  recordings: { type: Array, default: () => [] },
  size: { type: String, default: 'sm' }, // sm | md
});
const emit = defineEmits(['changed']);
const busy = ref(false);
const state = computed(() => recordState(props.block, props.schedules, props.recordings));

async function click() {
  if (busy.value) return;
  busy.value = true;
  const r = await toggleRecord(props.block, props.schedules, props.recordings);
  busy.value = false;
  if (r) emit('changed');
}
</script>

<template>
  <button
    v-if="block.state !== 'past' || state"
    type="button"
    class="inline-flex shrink-0 items-center justify-center rounded-full border-2 font-bold transition focus:outline-none focus:ring-2 focus:ring-red-400"
    :class="[
      size === 'md' ? 'h-6 w-6 text-[10px]' : 'h-5 w-5 text-[9px]',
      state === 'recording' && 'animate-pulse border-red-400 bg-red-600 text-white shadow-glow-red',
      state === 'once' && 'border-red-400 bg-red-600 text-white',
      state === 'series' && 'border-red-500 bg-red-900/80 text-red-100 ring-2 ring-red-500/50',
      !state && 'border-white/40 bg-black/40 text-white/70 hover:border-red-400 hover:bg-red-600 hover:text-white',
      busy && 'opacity-50',
    ]"
    :title="recordTitle(block, state)"
    :aria-label="recordTitle(block, state)"
    :aria-pressed="Boolean(state)"
    @click.stop="click"
    @keydown.enter.stop
  >
    {{ state === 'series' ? '∞' : '●' }}
  </button>
</template>

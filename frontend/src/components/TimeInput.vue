<script setup>
import { computed } from 'vue';
import { pad, prefs, tz } from '../lib/ct';

const props = defineProps({ modelValue: { type: String, default: '00:00' } });
const emit = defineEmits(['update:modelValue']);

const h = computed(() => Number((props.modelValue || '00:00').split(':')[0]));
const m = computed(() => Number((props.modelValue || '00:00').split(':')[1]));
const h12 = computed(() => h.value % 12 || 12);
const pm = computed(() => h.value >= 12);

const set = (H, M) => emit('update:modelValue', `${pad(H)}:${pad(M)}`);
const set12 = (hh, isPm) => set((hh % 12) + (isPm ? 12 : 0), m.value);
</script>

<template>
  <div class="inline-flex items-center gap-1">
    <select
      v-if="prefs.h24"
      class="input w-auto py-1.5 pr-7 font-mono"
      :value="h"
      aria-label="Hour"
      @change="set(+$event.target.value, m)"
    >
      <option v-for="i in 24" :key="i" :value="i - 1">{{ pad(i - 1) }}</option>
    </select>
    <select v-else class="input w-auto py-1.5 pr-7 font-mono" :value="h12" aria-label="Hour" @change="set12(+$event.target.value, pm)">
      <option v-for="i in 12" :key="i" :value="i">{{ i }}</option>
    </select>
    <span class="font-mono text-zinc-500">:</span>
    <select class="input w-auto py-1.5 pr-7 font-mono" :value="m" aria-label="Minute" @change="set(h, +$event.target.value)">
      <option v-for="i in 60" :key="i" :value="i - 1">{{ pad(i - 1) }}</option>
    </select>
    <div v-if="!prefs.h24" class="ml-1 inline-flex overflow-hidden rounded-md border border-zinc-700 text-xs font-semibold">
      <button type="button" class="px-2 py-1.5" :class="!pm ? 'bg-amber-500 text-zinc-950' : 'text-zinc-400 hover:bg-zinc-800'" @click="set12(h12, false)">AM</button>
      <button type="button" class="px-2 py-1.5" :class="pm ? 'bg-amber-500 text-zinc-950' : 'text-zinc-400 hover:bg-zinc-800'" @click="set12(h12, true)">PM</button>
    </div>
    <span class="ml-1 font-mono text-[11px] font-bold text-amber-400">{{ tz.abbr }}</span>
  </div>
</template>

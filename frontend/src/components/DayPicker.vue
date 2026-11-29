<script setup>
import { DAYS } from '../lib/ct';

const props = defineProps({ modelValue: { type: Array, default: () => [] } });
const emit = defineEmits(['update:modelValue']);

const QUICK = [
  { l: 'Every Day', v: [0, 1, 2, 3, 4, 5, 6] },
  { l: 'Weekdays', v: [1, 2, 3, 4, 5] },
  { l: 'Weekends', v: [0, 6] },
];
const same = (a, b) => [...a].sort().join() === [...b].sort().join();
function toggle(d) {
  const set = new Set(props.modelValue);
  set.has(d) ? set.delete(d) : set.add(d);
  emit('update:modelValue', [...set].sort((a, b) => a - b));
}
</script>

<template>
  <div class="space-y-2">
    <div class="flex flex-wrap gap-1.5">
      <button
        v-for="d in DAYS"
        :key="d.v"
        type="button"
        class="pill w-12"
        :class="modelValue.includes(d.v) ? 'pill-on' : 'pill-off'"
        :aria-pressed="modelValue.includes(d.v)"
        @click="toggle(d.v)"
      >
        {{ d.l }}
      </button>
    </div>
    <div class="flex flex-wrap gap-1.5">
      <button
        v-for="q in QUICK"
        :key="q.l"
        type="button"
        class="rounded-md border px-2 py-0.5 text-[11px] transition"
        :class="same(modelValue, q.v) ? 'border-amber-500/70 text-amber-300' : 'border-zinc-800 text-zinc-500 hover:text-zinc-200'"
        @click="emit('update:modelValue', [...q.v])"
      >
        {{ q.l }}
      </button>
      <button type="button" class="rounded-md border border-zinc-800 px-2 py-0.5 text-[11px] text-zinc-500 hover:text-zinc-200" @click="emit('update:modelValue', [])">
        Clear
      </button>
    </div>
  </div>
</template>

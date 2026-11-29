<script setup>
import { toasts } from '../lib/toast';
const cls = {
  ok: 'border-emerald-600 bg-emerald-950/95 text-emerald-200',
  warn: 'border-amber-500 bg-amber-950/95 text-amber-200',
  error: 'border-red-600 bg-red-950/95 text-red-200',
  info: 'border-zinc-600 bg-zinc-900/95 text-zinc-200',
};
</script>

<template>
  <div class="pointer-events-none fixed bottom-4 right-4 z-[200] flex w-[min(92vw,24rem)] flex-col gap-2">
    <TransitionGroup
      enter-from-class="translate-y-2 opacity-0"
      enter-active-class="transition duration-200"
      leave-to-class="opacity-0"
      leave-active-class="transition duration-300"
    >
      <div v-for="t in toasts" :key="t.id" class="pointer-events-auto rounded-lg border px-4 py-2.5 text-sm shadow-xl" :class="cls[t.kind]">
        {{ t.msg }}
      </div>
    </TransitionGroup>
  </div>
</template>

<script setup>
import { onMounted, onUnmounted } from 'vue';

defineProps({ title: String, wide: Boolean, drawer: Boolean });
const emit = defineEmits(['close']);
const onKey = (e) => e.key === 'Escape' && emit('close');
onMounted(() => window.addEventListener('keydown', onKey));
onUnmounted(() => window.removeEventListener('keydown', onKey));
</script>

<template>
  <Teleport to="body">
    <div class="fixed inset-0 z-[100] flex" :class="drawer ? 'justify-end' : 'items-start justify-center overflow-y-auto p-4 pt-[7vh]'">
      <div class="fixed inset-0 bg-black/70 backdrop-blur-[2px]" @click="emit('close')"></div>
      <div
        class="relative border-zinc-700 bg-zinc-900 shadow-2xl"
        :class="drawer ? 'h-full w-full max-w-md overflow-y-auto border-l' : ['w-full rounded-xl border', wide ? 'max-w-3xl' : 'max-w-lg']"
        role="dialog"
        aria-modal="true"
      >
        <div class="sticky top-0 z-10 flex items-center justify-between gap-3 border-b border-zinc-800 bg-zinc-900 px-5 py-3">
          <h2 class="font-semibold text-zinc-100">{{ title }}</h2>
          <button class="btn btn-ghost btn-xs" aria-label="Close" @click="emit('close')">✕</button>
        </div>
        <div class="p-5"><slot /></div>
      </div>
    </div>
  </Teleport>
</template>

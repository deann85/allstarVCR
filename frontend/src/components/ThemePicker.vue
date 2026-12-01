<script setup>
/**
 * Settings > General > Appearance: each theme as a small preview drawn in its own colours
 * (data-theme on the card gives it that theme's variables). Saved in this browser only.
 */
import { prefs } from '../lib/ct';
import { THEMES } from '../lib/theme';
</script>

<template>
  <section class="panel p-4">
    <div class="panel-title"><span>Appearance</span><span class="normal-case tracking-normal text-zinc-500">this browser only</span></div>
    <div class="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4" role="radiogroup" aria-label="Colour theme">
      <button
        v-for="t in THEMES"
        :key="t.id"
        type="button"
        role="radio"
        :aria-checked="prefs.theme === t.id"
        class="rounded-xl border-2 p-1 text-left transition focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
        :class="prefs.theme === t.id ? 'border-amber-500' : 'border-transparent hover:border-zinc-600'"
        @click="prefs.theme = t.id"
      >
        <!-- a little dashboard in that theme -->
        <div :data-theme="t.id" class="overflow-hidden rounded-lg border border-zinc-800 bg-zinc-950 text-zinc-200">
          <div class="flex items-center gap-1.5 border-b border-zinc-800 px-2 py-1.5">
            <span class="h-1.5 w-1.5 rounded-full bg-emerald-400"></span>
            <span class="font-mono text-[9px] font-bold tracking-widest text-amber-400">N0CALL</span>
            <span class="ml-auto rounded bg-zinc-800 px-1.5 text-[8px] text-amber-400">Guide</span>
          </div>
          <div class="space-y-1.5 p-2">
            <div class="rounded-md border border-zinc-800 bg-zinc-900/60 p-1.5">
              <div class="h-1.5 w-12 rounded bg-zinc-600"></div>
              <div class="mt-1 flex gap-1">
                <span class="h-2 w-6 rounded-sm bg-sky-500/70"></span>
                <span class="h-2 w-9 rounded-sm bg-amber-500/80"></span>
                <span class="h-2 w-4 rounded-sm bg-violet-500/70"></span>
              </div>
            </div>
            <div class="flex gap-1">
              <span class="rounded bg-amber-500 px-1.5 py-0.5 text-[8px] font-semibold text-zinc-950">Connect</span>
              <span class="rounded border border-zinc-700 bg-zinc-800 px-1.5 py-0.5 text-[8px] text-zinc-100">Monitor</span>
            </div>
          </div>
        </div>
        <div class="px-1 pb-0.5 pt-1.5">
          <div class="flex items-center gap-1.5 text-sm font-medium text-zinc-100">
            {{ t.label }}
            <span v-if="prefs.theme === t.id" class="text-amber-400" aria-hidden="true">✓</span>
          </div>
          <div class="text-[11px] leading-snug text-zinc-500">{{ t.note }}</div>
        </div>
      </button>
    </div>
  </section>
</template>

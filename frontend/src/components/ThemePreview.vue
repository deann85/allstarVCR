<script setup>
/**
 * A dashboard drawn in a theme's colours, font and corners, whatever theme the page itself uses:
 * the theme's CSS variables are set on this element only. `full`: a larger, realistic preview
 * (Themes page editor); otherwise a small card picture.
 */
import { computed } from 'vue';
import { themeVars } from '../theme-build';
import { prefs } from '../lib/ct';
import { recipeOf } from '../lib/theme';

const props = defineProps({ recipe: { type: Object, required: true }, full: Boolean, callsign: { type: String, default: 'N0CALL' } });

const style = computed(() => {
  const v = themeVars(props.recipe);
  // Text size: the page's own theme already scales everything, so zoom by the difference.
  const zoom = Number(v['--ui-scale']) / (Number(recipeOf(prefs.theme).scale) || 1);
  return { ...v, fontStretch: v['--font-stretch'], ...(props.full ? { zoom: String(zoom) } : {}) };
});
</script>

<template>
  <!-- small card -->
  <div v-if="!full" :style="style" class="overflow-hidden rounded-lg border border-zinc-800 bg-zinc-950 font-sans text-zinc-200" aria-hidden="true">
    <div class="flex items-center gap-1.5 border-b border-zinc-800 px-2 py-1.5">
      <span class="h-1.5 w-1.5 rounded-full bg-emerald-400"></span>
      <span class="font-mono text-[9px] font-bold tracking-widest text-amber-400">{{ callsign }}</span>
      <span class="ml-auto rounded bg-zinc-800 px-1.5 text-[8px] text-amber-400">Guide</span>
    </div>
    <div class="space-y-1.5 p-2">
      <div class="rounded-md border border-zinc-800 bg-zinc-900/60 p-1.5">
        <div class="text-[8px] font-semibold uppercase tracking-wider text-zinc-400">Connected</div>
        <div class="mt-1 flex gap-1">
          <span class="h-2 w-6 rounded-sm bg-sky-500/70"></span>
          <span class="h-2 w-9 rounded-sm bg-amber-500/80"></span>
          <span class="h-2 w-4 rounded-sm bg-violet-500/70"></span>
        </div>
      </div>
      <div class="flex gap-1">
        <span class="rounded bg-amber-500 px-1.5 py-0.5 text-[8px] font-semibold text-zinc-950">Connect</span>
        <span class="rounded bg-sky-700 px-1.5 py-0.5 text-[8px] text-white">Monitor</span>
      </div>
    </div>
  </div>

  <!-- full preview: the real page parts (.panel, .btn, .navlink...) in this theme -->
  <div v-else :style="style" class="overflow-hidden rounded-xl border border-zinc-800 bg-zinc-950 font-sans text-zinc-200" aria-label="Theme preview">
    <div class="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-zinc-800 bg-zinc-950/85 px-3 py-2">
      <div class="flex items-center gap-2">
        <span class="h-2.5 w-2.5 rounded-full bg-emerald-400 shadow-glow-green"></span>
        <span class="font-mono text-sm font-bold tracking-widest text-amber-400">{{ callsign }}</span>
        <span class="font-mono text-sm tracking-wider text-zinc-300">123456</span>
      </div>
      <nav class="flex flex-wrap gap-1">
        <span class="navlink navlink-active">Dashboard</span>
        <span class="navlink">Net Guide</span>
        <span class="navlink">Themes</span>
      </nav>
      <div class="ml-auto text-right font-mono text-sm text-zinc-100">7:42 PM <span class="text-amber-400">CST</span></div>
    </div>
    <div class="grid gap-3 p-3 md:grid-cols-5">
      <section class="panel p-3 md:col-span-3">
        <div class="panel-title"><span>Connected nodes</span><span class="badge bg-emerald-500/15 text-emerald-300">2 links</span></div>
        <div class="divide-y divide-zinc-800/80 text-sm">
          <div class="flex items-center gap-2 py-2">
            <span class="h-2 w-2 rounded-full bg-red-500 shadow-glow-red"></span>
            <span class="font-mono text-zinc-100">2000</span>
            <span class="text-zinc-400">WB6NIL</span>
            <span class="badge bg-red-500/15 text-red-300">talking</span>
            <span class="ml-auto text-xs text-zinc-500">Transceive · 0:42:10</span>
          </div>
          <div class="flex items-center gap-2 py-2">
            <span class="h-2 w-2 rounded-full bg-zinc-600"></span>
            <span class="font-mono text-zinc-100">3000</span>
            <span class="text-zinc-400">K1ABC</span>
            <span class="badge bg-sky-500/15 text-sky-300">monitor</span>
            <span class="ml-auto text-xs text-zinc-500">heard 4 min ago</span>
          </div>
        </div>
        <div class="mt-3 flex flex-wrap gap-2">
          <span class="btn btn-green btn-xs">Connect</span>
          <span class="btn btn-sky btn-xs">Monitor</span>
          <span class="btn btn-xs">Favorites</span>
          <span class="btn btn-danger btn-xs">Disconnect</span>
        </div>
      </section>
      <section class="panel space-y-2 p-3 md:col-span-2">
        <div class="panel-title">Quick connect</div>
        <label class="label">Node number</label>
        <div class="input font-mono text-zinc-500">e.g. 27339</div>
        <span class="btn btn-primary btn-xs w-full">Connect</span>
        <p class="rounded-lg border border-warn-500/40 bg-warn-500/10 px-2 py-1.5 text-xs text-warn-200">Reboot needed to finish the update.</p>
        <p class="text-xs text-zinc-500">
          Next net <span class="text-amber-400">Tuesday 8:00 PM</span> ·
          <span class="text-sky-400 underline">details</span>
        </p>
      </section>
    </div>
  </div>
</template>

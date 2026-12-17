<script setup>
/**
 * Themes: pick a built-in theme, or make your own (ThemeEditor) from any of them, with a live
 * preview. Saved on the node (lib/node-prefs.js), so every computer and phone that opens this dashboard
 * gets the same look, unless "this browser only" is ticked here. Themes can be shared as a text code.
 */
import { computed, nextTick, ref } from 'vue';
import ThemePreview from '../components/ThemePreview.vue';
import { branding } from '../lib/branding';
import ThemeEditor from '../components/ThemeEditor.vue';
import { prefs } from '../lib/ct';
import { live } from '../lib/live';
import { toast } from '../lib/toast';
import { THEMES, RECIPES, GROUPS, recipeOf, shareCode, readShareCode } from '../lib/theme';

const clubOn = computed(() => Boolean(branding.value && !prefs.themeChosen));
// Choosing a theme by hand (even the one already selected) means it is kept over the club's colours.
const choose = (id) => {
  prefs.theme = id;
  prefs.themeChosen = true;
};
const callsign = computed(() => live.config?.callsign || 'N0CALL');
const groups = GROUPS.map((g) => ({ ...g, themes: THEMES.filter((t) => t.group === g.id) }));
const current = computed(() => {
  const c = prefs.customThemes.find((x) => `custom:${x.id}` === prefs.theme);
  return c ? c.name : THEMES.find((t) => t.id === prefs.theme)?.label || 'Dark';
});

// --- editor: { id (null = new), name, recipe }
const editing = ref(null);
const editorEl = ref(null);
async function openEditor(e) {
  editing.value = e;
  await nextTick();
  editorEl.value?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}
const customize = (t) => openEditor({ id: null, name: `My ${t.label}`, recipe: recipeOf(t.id) });
const edit = (c) => openEditor({ id: c.id, name: c.name, recipe: c.recipe });

function onSave({ name, recipe }, use) {
  let id = editing.value.id;
  if (id) {
    Object.assign(prefs.customThemes.find((c) => c.id === id), { name, recipe });
  } else {
    id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    prefs.customThemes.push({ id, name, recipe });
  }
  if (use) prefs.theme = `custom:${id}`;
  editing.value = null;
  toast(use ? `Using "${name}"` : `Saved "${name}"`, 'ok');
}

function remove(c) {
  if (!window.confirm(`Delete the theme "${c.name}"?`)) return;
  if (prefs.theme === `custom:${c.id}`) prefs.theme = 'dark';
  prefs.customThemes = prefs.customThemes.filter((x) => x.id !== c.id);
  if (editing.value?.id === c.id) editing.value = null;
}

async function share(c) {
  const code = shareCode(c.name, c.recipe);
  try {
    await navigator.clipboard.writeText(code);
    toast(`Copied the code for "${c.name}": paste it to a friend`, 'ok');
  } catch {
    window.prompt('Copy this theme code:', code);
  }
}

const importText = ref('');
function importCode() {
  try {
    const { name, recipe } = readShareCode(importText.value);
    importText.value = '';
    openEditor({ id: null, name, recipe });
  } catch (e) {
    toast(e.message, 'error', 6000);
  }
}
</script>

<template>
  <div class="mx-auto max-w-6xl space-y-5">
    <div class="flex flex-wrap items-baseline gap-x-3 gap-y-1">
      <h1 class="text-xl font-bold text-zinc-100">Themes</h1>
      <span class="text-sm text-zinc-500" data-theme-where>Using <span class="text-amber-400">{{ clubOn ? `${branding.name} colours` : current }}</span>.
        {{ prefs.themeHere ? 'Kept in this browser only.' : 'Saved on the node: every computer and phone that opens this dashboard gets it, even after clearing the browser.' }}</span>
    </div>
    <label class="flex items-start gap-2 text-sm text-zinc-400">
      <input v-model="prefs.themeHere" type="checkbox" class="mt-1" />
      <span>Use a different theme on this browser only <span class="text-zinc-500">(for example a bigger text size on one phone). Your own themes are still shared.</span></span>
    </label>

    <div v-if="branding" class="panel flex flex-wrap items-center gap-3 p-3 text-sm">
      <img :src="branding.logo" alt="" class="h-8 max-w-[5rem] object-contain" />
      <span class="flex-1 text-zinc-300">{{ branding.name }} colours {{ clubOn ? 'are in use.' : 'are available.' }}</span>
      <button v-if="!clubOn" class="btn btn-primary btn-xs" @click="prefs.themeChosen = false">Use club colours</button>
      <span v-else class="text-xs text-zinc-500">Pick any theme below to use your own instead.</span>
    </div>

    <div ref="editorEl" class="scroll-mt-24">
      <ThemeEditor
        v-if="editing"
        :key="editing.id || editing.name"
        :name="editing.name"
        :recipe="editing.recipe"
        :is-new="!editing.id"
        @save="onSave"
        @cancel="editing = null"
      />
    </div>

    <!-- your themes -->
    <section class="panel p-4">
      <div class="panel-title">
        <span>Your themes</span>
        <button class="btn btn-xs normal-case tracking-normal" @click="openEditor({ id: null, name: 'My theme', recipe: recipeOf(prefs.theme) })">+ New theme</button>
      </div>
      <p v-if="!prefs.customThemes.length" class="text-sm text-zinc-500">
        None yet. Press <span class="text-zinc-300">Customize</span> on any theme below to make it your own: pick your colours, letters,
        corners and text size, and watch the preview as you go.
      </p>
      <div v-else class="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
        <div
          v-for="c in prefs.customThemes"
          :key="c.id"
          class="rounded-xl border-2 p-1"
          :class="prefs.theme === `custom:${c.id}` ? 'border-amber-500' : 'border-transparent'"
        >
          <button type="button" class="block w-full text-left" :aria-pressed="prefs.theme === `custom:${c.id}`" @click="choose(`custom:${c.id}`)">
            <ThemePreview :recipe="c.recipe" :callsign="callsign" />
            <div class="flex items-center gap-1.5 px-1 pt-1.5 text-sm font-medium text-zinc-100">
              <span class="truncate">{{ c.name }}</span>
              <span v-if="prefs.theme === `custom:${c.id}`" class="text-amber-400" aria-hidden="true">✓</span>
            </div>
          </button>
          <div class="flex flex-wrap gap-x-2 px-1 pb-0.5 text-[11px]">
            <button class="text-sky-400 hover:underline" @click="edit(c)">Edit</button>
            <button class="text-sky-400 hover:underline" @click="share(c)">Share</button>
            <button class="text-red-400 hover:underline" @click="remove(c)">Delete</button>
          </div>
        </div>
      </div>
      <form class="mt-4 flex flex-wrap items-center gap-2" @submit.prevent="importCode">
        <label for="theme-import" class="text-xs text-zinc-500">Got a theme code from someone?</label>
        <input id="theme-import" v-model="importText" class="input max-w-sm flex-1 py-1 font-mono text-xs" placeholder="allstarvcr-theme:…" />
        <button class="btn btn-xs" :disabled="!importText.trim()">Open it</button>
      </form>
    </section>

    <!-- built-in -->
    <section v-for="g in groups" :key="g.id" class="space-y-2">
      <h2 class="text-[11px] font-semibold uppercase tracking-[0.2em] text-zinc-400">{{ g.label }}</h2>
      <div class="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4" role="radiogroup" :aria-label="`${g.label} themes`">
        <div
          v-for="t in g.themes"
          :key="t.id"
          class="rounded-xl border-2 p-1 transition"
          :class="prefs.theme === t.id ? 'border-amber-500' : 'border-transparent hover:border-zinc-700'"
        >
          <button
            type="button"
            role="radio"
            :aria-checked="prefs.theme === t.id"
            class="block w-full text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
            @click="choose(t.id)"
          >
            <ThemePreview :recipe="t.id === 'system' ? recipeOf('system') : RECIPES[t.id]" :callsign="callsign" />
            <div class="px-1 pt-1.5">
              <div class="flex items-center gap-1.5 text-sm font-medium text-zinc-100">
                {{ t.label }}
                <span v-if="prefs.theme === t.id" class="text-amber-400" aria-hidden="true">✓</span>
              </div>
              <div class="text-[11px] leading-snug text-zinc-500">{{ t.note }}</div>
            </div>
          </button>
          <button v-if="t.id !== 'system'" class="px-1 text-[11px] text-sky-400 hover:underline" @click="customize(t)">Customize</button>
        </div>
      </div>
    </section>
  </div>
</template>

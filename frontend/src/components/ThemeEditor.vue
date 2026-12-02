<script setup>
/**
 * Themes page editor: change a theme's colours, font, corners, text size and brightness, with a
 * live preview beside the controls. Works on a copy (`draft`); emits save({ name, recipe }, use).
 */
import { computed, reactive, ref } from 'vue';
import ThemePreview from './ThemePreview.vue';
import { COLORS, GRAYS, HUES, FONTS, HEX, themeVars, readability, cleanRecipe, palette, toHex, mix } from '../theme-build';
import { THEMES, RECIPES } from '../lib/theme';
import { live } from '../lib/live';

const props = defineProps({ name: { type: String, default: '' }, recipe: { type: Object, required: true }, isNew: Boolean });
const emit = defineEmits(['save', 'cancel']);

const draft = reactive({ name: props.name, recipe: cleanRecipe(props.recipe) });
const r = draft.recipe;

const vars = computed(() => themeVars(r));
const issues = computed(() => readability(vars.value));

const swatch = (spec) => (HEX.test(spec) ? spec : COLORS[spec]?.[500] || '#888888');
const hexOf = (spec, shade = 500) => (HEX.test(spec || '') ? spec : toHex(palette(spec || 'amber')[shade]));

/** Start again from a built-in theme (keeps the name). */
const startFrom = ref('');
function loadBuiltIn(id) {
  if (!id) return;
  Object.assign(r, cleanRecipe({ ...RECIPES[id === 'system' ? 'dark' : id] }));
  startFrom.value = '';
}

// Page and panel colours: off = the grays' own shades.
const ownPage = computed({
  get: () => Boolean(r.page),
  set: (on) => {
    r.page = on ? varHex('--c-zinc-950') : null;
    r.panel = null;
  },
});
function setPage(hex) {
  r.page = hex;
  // Panels: a step from the page toward the borders, unless chosen.
  if (!panelChosen.value) r.panel = toHex(mix(hexRgb(hex), vars.value['--c-zinc-800'].split(' ').map(Number), 0.3));
}
const panelChosen = ref(Boolean(props.recipe.panel));
const varHex = (name) => toHex(vars.value[name].split(' ').map(Number));
const hexRgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));

const RADII = [
  { v: 0, label: 'Square' },
  { v: 1, label: 'Normal' },
  { v: 1.8, label: 'Round' },
  { v: 3, label: 'Pill' },
];
const pct = (x) => `${Math.round(x * 100)}%`;

const save = (use) => emit('save', { name: (draft.name || '').trim() || 'My theme', recipe: cleanRecipe(r) }, use);
</script>

<template>
  <section class="panel p-4">
    <div class="panel-title">
      <span>{{ isNew ? 'New theme' : 'Edit theme' }}</span>
      <span class="normal-case tracking-normal text-zinc-500">changes show in the preview; nothing is saved until you press Save</span>
    </div>
    <div class="grid gap-5 lg:grid-cols-[minmax(0,22rem)_minmax(0,1fr)]">
      <!-- controls -->
      <div class="space-y-4 text-sm">
        <div class="grid grid-cols-2 gap-3">
          <div class="col-span-2 sm:col-span-1">
            <label class="label" for="te-name">Name</label>
            <input id="te-name" v-model="draft.name" class="input" maxlength="40" placeholder="My theme" />
          </div>
          <div class="col-span-2 sm:col-span-1">
            <label class="label" for="te-from">Start from</label>
            <select id="te-from" v-model="startFrom" class="input" @change="loadBuiltIn(startFrom)">
              <option value="">Pick a theme…</option>
              <option v-for="t in THEMES.filter((x) => x.id !== 'system')" :key="t.id" :value="t.id">{{ t.label }}</option>
            </select>
          </div>
        </div>

        <fieldset>
          <legend class="label">Background</legend>
          <div class="flex gap-1" role="radiogroup" aria-label="Light or dark">
            <button type="button" class="pill" :class="!r.light ? 'pill-on' : 'border-zinc-700 text-zinc-300'" :aria-checked="!r.light" role="radio" @click="(r.light = false), (r.page = null), (r.panel = null)">Dark</button>
            <button type="button" class="pill" :class="r.light ? 'pill-on' : 'border-zinc-700 text-zinc-300'" :aria-checked="r.light" role="radio" @click="(r.light = true), (r.page = null), (r.panel = null)">Light</button>
          </div>
          <div class="mt-2 flex flex-wrap items-center gap-2">
            <span class="text-xs text-zinc-500">Grays</span>
            <button
              v-for="g in GRAYS"
              :key="g"
              type="button"
              class="h-6 w-6 rounded-full border-2"
              :class="r.neutral === g ? 'border-amber-400' : 'border-zinc-700'"
              :style="{ background: COLORS[g][r.light ? 200 : 700] }"
              :title="g"
              :aria-label="`${g} grays`"
              @click="r.neutral = g"
            ></button>
          </div>
          <div class="mt-2 flex flex-wrap items-center gap-1.5">
            <span class="text-xs text-zinc-500">Tint</span>
            <button type="button" class="pill border-zinc-700 px-2 text-zinc-300" :class="!r.tint && 'pill-on'" @click="(r.tint = null), (r.tintAmount = 0)">none</button>
            <button
              v-for="h in HUES"
              :key="h"
              type="button"
              class="h-5 w-5 rounded-full border-2"
              :class="r.tint === h ? 'border-zinc-100' : 'border-transparent'"
              :style="{ background: swatch(h) }"
              :title="h"
              :aria-label="`${h} tint`"
              @click="(r.tint = h), r.tintAmount || (r.tintAmount = 0.14)"
            ></button>
          </div>
          <label v-if="r.tint" class="mt-2 flex items-center gap-2 text-xs text-zinc-400">
            Tint strength
            <input v-model.number="r.tintAmount" type="range" min="0" max="0.5" step="0.02" class="flex-1 accent-amber-500" />
            <span class="w-9 text-right font-mono">{{ pct(r.tintAmount) }}</span>
          </label>
          <label class="mt-2 flex items-center gap-2 text-xs text-zinc-400">
            <input v-model="ownPage" type="checkbox" class="accent-amber-500" /> My own page colour
            <input v-if="r.page" type="color" :value="r.page" class="h-6 w-10 cursor-pointer rounded border border-zinc-700 bg-transparent" aria-label="Page colour" @input="setPage($event.target.value)" />
            <template v-if="r.page">
              panels
              <input
                type="color"
                :value="r.panel || varHex('--c-zinc-900')"
                class="h-6 w-10 cursor-pointer rounded border border-zinc-700 bg-transparent"
                aria-label="Panel colour"
                @input="(r.panel = $event.target.value), (panelChosen = true)"
              />
            </template>
          </label>
        </fieldset>

        <fieldset v-for="f in [
          { key: 'accent', label: 'Accent', hint: 'callsign, active tab, main buttons' },
          { key: 'second', label: 'Second colour', hint: 'Monitor buttons, links, info' },
        ]" :key="f.key">
          <legend class="label">{{ f.label }} <span class="normal-case tracking-normal text-zinc-500">· {{ f.hint }}</span></legend>
          <div class="flex flex-wrap items-center gap-1.5">
            <button v-if="f.key === 'second'" type="button" class="pill border-zinc-700 px-2 text-zinc-300" :class="!r.second && 'pill-on'" @click="r.second = null">sky (usual)</button>
            <button
              v-for="h in HUES"
              :key="h"
              type="button"
              class="h-6 w-6 rounded-full border-2"
              :class="r[f.key] === h ? 'border-zinc-100' : 'border-transparent'"
              :style="{ background: swatch(h) }"
              :title="h"
              :aria-label="`${f.label}: ${h}`"
              @click="r[f.key] = h"
            ></button>
            <label class="ml-1 flex items-center gap-1 text-xs text-zinc-500" :title="`Any ${f.label.toLowerCase()}`">
              <input
                type="color"
                :value="hexOf(r[f.key] || 'sky')"
                class="h-6 w-10 cursor-pointer rounded border border-zinc-700 bg-transparent"
                :aria-label="`${f.label}: any colour`"
                @input="r[f.key] = $event.target.value"
              />
              any
            </label>
          </div>
        </fieldset>

        <fieldset>
          <legend class="label">Letters</legend>
          <div class="flex flex-wrap gap-1">
            <button
              v-for="(f, k) in FONTS"
              :key="k"
              type="button"
              class="pill"
              :class="r.font === k ? 'pill-on' : 'border-zinc-700 text-zinc-300'"
              :style="{ fontFamily: f.stack, fontStretch: f.stretch || 'normal' }"
              @click="r.font = k"
            >
              {{ f.label }}
            </button>
          </div>
          <label class="mt-2 flex items-center gap-2 text-xs text-zinc-400">
            Text size
            <input v-model.number="r.scale" type="range" min="0.85" max="1.3" step="0.05" class="flex-1 accent-amber-500" />
            <span class="w-9 text-right font-mono">{{ pct(r.scale) }}</span>
          </label>
        </fieldset>

        <fieldset>
          <legend class="label">Corners</legend>
          <div class="flex items-center gap-2 text-xs text-zinc-400">
            <input v-model.number="r.radius" type="range" min="0" max="3" step="0.1" class="flex-1 accent-amber-500" aria-label="Corner roundness" />
          </div>
          <div class="mt-1 flex justify-between text-[11px] text-zinc-500">
            <button v-for="x in RADII" :key="x.v" type="button" class="hover:text-zinc-200" @click="r.radius = x.v">{{ x.label }}</button>
          </div>
        </fieldset>

        <fieldset>
          <legend class="label">Brightness</legend>
          <label class="flex items-center gap-2 text-xs text-zinc-400">
            <input v-model.number="r.dim" type="range" min="0.4" max="1" step="0.02" class="flex-1 accent-amber-500" aria-label="Brightness" />
            <span class="w-9 text-right font-mono">{{ pct(r.dim) }}</span>
          </label>
          <p class="mt-1 text-[11px] text-zinc-500">Turn it down for a dark shack at night.</p>
        </fieldset>
      </div>

      <!-- preview -->
      <div class="min-w-0 space-y-3">
        <div class="label">Preview</div>
        <ThemePreview :recipe="r" full :callsign="live.config?.callsign || 'N0CALL'" />
        <div v-if="issues.length" class="rounded-lg border border-warn-500/40 bg-warn-500/10 px-3 py-2 text-xs text-warn-200" role="status">
          <div class="font-semibold">Readability</div>
          <div v-for="i in issues" :key="i">{{ i }}</div>
        </div>
        <div class="flex flex-wrap gap-2">
          <button class="btn btn-primary" @click="save(true)">Save and use</button>
          <button class="btn" @click="save(false)">Save</button>
          <button class="btn btn-ghost" @click="emit('cancel')">Cancel</button>
        </div>
      </div>
    </div>
  </section>
</template>

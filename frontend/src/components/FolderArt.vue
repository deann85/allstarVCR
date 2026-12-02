<script setup>
/**
 * A recordings folder's picture: the uploaded one, or one drawn from the folder's name (its colours
 * and initials) and its net's category (the icon). The drawn one always looks the same for a name.
 */
import { computed } from 'vue';

const props = defineProps({ name: { type: String, required: true }, category: String, art: String, size: { type: Number, default: 40 } });

// Colour pairs that read well with white on top, in any theme.
const PAIRS = [
  ['#f97316', '#be123c'],
  ['#0ea5e9', '#4f46e5'],
  ['#10b981', '#0e7490'],
  ['#a855f7', '#db2777'],
  ['#eab308', '#c2410c'],
  ['#14b8a6', '#1d4ed8'],
  ['#ef4444', '#7c3aed'],
  ['#22c55e', '#15803d'],
  ['#6366f1', '#0f172a'],
  ['#f43f5e', '#9a3412'],
  ['#06b6d4', '#065f46'],
  ['#8b5cf6', '#1e3a8a'],
];
// Category icons, drawn in a 24x24 box with strokes.
const ICONS = {
  general: 'M12 21V9 M9 21h6 M8 13l4-4 4 4 M6.5 6.5a7.5 7.5 0 0 1 11 0 M4 4a11 11 0 0 1 16 0', // antenna tower
  emergency: 'M12 3 2.5 20h19L12 3z M12 9.5v5 M12 17.2v.3', // warning triangle
  technical: 'M12 8.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7z M12 2.5v3 M12 18.5v3 M2.5 12h3 M18.5 12h3 M5.3 5.3l2.1 2.1 M16.6 16.6l2.1 2.1 M5.3 18.7l2.1-2.1 M16.6 7.4l2.1-2.1', // gear
  traffic: 'M3 6h18v12H3z M3 6l9 7 9-7', // envelope
  social: 'M3 5h12v8H8l-3 3v-3H3z M17 9h4v8h-2v3l-3-3h-6v-2', // speech bubbles
  weather: 'M7 17a4 4 0 0 1 .5-8 5 5 0 0 1 9.6 1.5A3.3 3.3 0 0 1 17 17z M12 13l-2 4h3l-2 4', // cloud with lightning
  swap: 'M3 12V4h8l10 10-8 8L3 12z M7.5 8a.5.5 0 1 0 0 .1', // price tag
  other: 'M12 12v.2 M8.5 8.5a5 5 0 0 0 0 7 M15.5 8.5a5 5 0 0 1 0 7 M5.6 5.6a9 9 0 0 0 0 12.8 M18.4 5.6a9 9 0 0 1 0 12.8', // radio waves
};
const RECORDING = 'M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3z M5.5 11a6.5 6.5 0 0 0 13 0 M12 17.5V21 M8.5 21h7'; // microphone

const hash = computed(() => {
  let h = 2166136261;
  for (const c of props.name) h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0;
  return h;
});
const pair = computed(() => PAIRS[hash.value % PAIRS.length]);
const angle = computed(() => 20 + (hash.value >> 8) % 120);
const icon = computed(() => ICONS[props.category] || (props.name === 'Other recordings' ? RECORDING : ICONS.other));
// "Tuesday Night Net" -> "TNN"; small words are skipped; at most 3 letters.
const initials = computed(() => {
  const words = props.name.split(/[\s\-_/]+/).filter((w) => w && !/^(the|of|and|a|an|net)$/i.test(w));
  const pick = (words.length ? words : props.name.split(/\s+/)).slice(0, 3).map((w) => w[0]);
  return pick.join('').toUpperCase() || '?';
});
const id = computed(() => `fa${hash.value.toString(36)}`);
</script>

<template>
  <img v-if="art" :src="art" :width="size" :height="size" class="shrink-0 rounded-md object-cover" :style="{ width: `${size}px`, height: `${size}px` }" alt="" />
  <svg v-else :width="size" :height="size" viewBox="0 0 48 48" class="shrink-0 rounded-md" aria-hidden="true">
    <defs>
      <linearGradient :id="id" :gradientTransform="`rotate(${angle} .5 .5)`">
        <stop offset="0" :stop-color="pair[0]" />
        <stop offset="1" :stop-color="pair[1]" />
      </linearGradient>
    </defs>
    <rect width="48" height="48" :fill="`url(#${id})`" />
    <circle cx="40" cy="8" r="16" fill="#fff" opacity=".08" />
    <path :d="icon" transform="translate(4 3) scale(1.3)" fill="none" stroke="#fff" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" opacity=".95" />
    <text x="44" y="44.5" text-anchor="end" font-family="ui-sans-serif, system-ui, sans-serif" font-size="10" font-weight="800" fill="#fff" opacity=".9" letter-spacing=".5">
      {{ initials }}
    </text>
  </svg>
</template>

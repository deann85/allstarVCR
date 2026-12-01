import colors from 'tailwindcss/colors';
import plugin from 'tailwindcss/plugin';
import { THEMES, SHADES, PALETTES, RECIPES } from './src/themes.js';

// ---------------------------------------------------------------- themes (see src/themes.js)
// Every colour class the pages use (bg-zinc-900, text-amber-400, ...) reads a CSS variable,
// --c-<palette>-<shade> = "r g b", so opacity modifiers (bg-zinc-900/60) keep working.

const rgb = (hex) => {
  const h = hex.replace('#', '');
  const n = parseInt(h.length === 3 ? h.replace(/./g, '$&$&') : h, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};
const mix = (a, b, t) => a.map((v, i) => Math.round(v + (b[i] - v) * t));
const triple = (c) => c.join(' ');

/** A palette's shades as [r,g,b], from a Tailwind palette name or a { base, tint, amount } mix. */
function palette(spec) {
  if (typeof spec === 'string') return Object.fromEntries(SHADES.map((s) => [s, rgb(colors[spec][s])]));
  const out = {};
  for (const s of SHADES) out[s] = mix(rgb(colors[spec.base][s]), rgb(colors[spec.tint][s === 950 ? 950 : Math.max(s, 400)]), spec.amount);
  return out;
}

// Light backgrounds. Grays: mirror (950 page <-> 50). Colours: light text shades (300/400) turn dark,
// dark tint shades (800-950) turn light, solid button shades (500-700) stay, so white text on them still reads.
const MIRROR = { 50: 950, 100: 900, 200: 800, 300: 700, 400: 600, 500: 500, 600: 400, 700: 300, 800: 200, 900: 100, 950: 50 };
const LIGHT_COLOUR = { 50: 950, 100: 900, 200: 800, 300: 700, 400: 600, 500: 600, 600: 600, 700: 700, 800: 200, 900: 100, 950: 50 };

function themeVars(recipe) {
  const out = {};
  const set = (name, pal, map) => {
    for (const s of SHADES) out[`--c-${name}-${s}`] = triple(pal[map ? map[s] : s]);
  };
  const neutral = palette(recipe.neutral);
  if (recipe.dark950) neutral[950] = rgb(recipe.dark950);
  if (recipe.dark900) neutral[900] = rgb(recipe.dark900);
  set('zinc', neutral, recipe.light ? MIRROR : null);
  set('amber', palette(recipe.accent), recipe.light ? LIGHT_COLOUR : null);
  set('warn', palette('amber'), recipe.light ? LIGHT_COLOUR : null); // warnings: amber in every theme
  for (const p of PALETTES.filter((x) => !['zinc', 'amber', 'warn'].includes(x))) set(p, palette(p), recipe.light ? LIGHT_COLOUR : null);
  out['color-scheme'] = recipe.light ? 'light' : 'dark';
  return out;
}

const themeCss = { ':root': themeVars(RECIPES.dark) };
for (const t of THEMES) {
  if (RECIPES[t.id]) themeCss[`[data-theme="${t.id}"]`] = themeVars(RECIPES[t.id]);
}
// "Match this device": Dark unless the device prefers light.
themeCss['[data-theme="system"]'] = themeVars(RECIPES.dark);
themeCss['@media (prefers-color-scheme: light)'] = { '[data-theme="system"]': themeVars(RECIPES.light) };

const varColors = Object.fromEntries(PALETTES.map((p) => [p, Object.fromEntries(SHADES.map((s) => [s, `rgb(var(--c-${p}-${s}) / <alpha-value>)`]))]));

/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{vue,js}'],
  theme: {
    extend: {
      colors: varColors,
      fontFamily: {
        mono: ['"JetBrains Mono"', '"Fira Code"', '"IBM Plex Mono"', 'ui-monospace', 'SFMono-Regular', 'Menlo', 'Consolas', 'monospace'],
      },
      boxShadow: {
        'glow-green': '0 0 18px -2px rgb(var(--c-emerald-400) / 0.55)',
        'glow-red': '0 0 18px -2px rgb(var(--c-red-500) / 0.6)',
        'glow-amber': '0 0 14px -2px rgb(var(--c-amber-500) / 0.55)',
      },
    },
  },
  plugins: [plugin(({ addBase }) => addBase(themeCss))],
};

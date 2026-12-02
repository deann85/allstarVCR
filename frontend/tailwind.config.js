import plugin from 'tailwindcss/plugin';
import { THEMES, RECIPES } from './src/themes.js';
import { SHADES, PALETTES, themeVars } from './src/theme-build.js';

// ---------------------------------------------------------------- themes (see src/themes.js)
// Every colour class the pages use (bg-zinc-900, text-amber-400, ...) reads a CSS variable,
// --c-<palette>-<shade> = "r g b", so opacity modifiers (bg-zinc-900/60) keep working. Corners,
// the font and the text size are variables too (--r, --font-ui, --ui-scale), so a theme can set them.
// Custom themes (Themes page) set the same variables at run time.

const themeCss = { ':root': themeVars(RECIPES.dark) };
for (const t of THEMES) {
  if (RECIPES[t.id]) themeCss[`[data-theme="${t.id}"]`] = themeVars(RECIPES[t.id]);
}
// "Match this device": Dark unless the device prefers light.
themeCss['[data-theme="system"]'] = themeVars(RECIPES.dark);
themeCss['@media (prefers-color-scheme: light)'] = { '[data-theme="system"]': themeVars(RECIPES.light) };

const varColors = Object.fromEntries(PALETTES.map((p) => [p, Object.fromEntries(SHADES.map((s) => [s, `rgb(var(--c-${p}-${s}) / <alpha-value>)`]))]));
const radius = (rem) => `calc(${rem}rem * var(--r, 1))`;

/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{vue,js}'],
  theme: {
    extend: {
      colors: varColors,
      borderRadius: { sm: radius(0.125), DEFAULT: radius(0.25), md: radius(0.375), lg: radius(0.5), xl: radius(0.75), '2xl': radius(1), '3xl': radius(1.5) },
      fontFamily: {
        sans: ['var(--font-ui)'],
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

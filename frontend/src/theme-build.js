/**
 * Turns a theme recipe (src/themes.js) into the CSS variables the pages read. Plain code with no
 * browser or build-tool imports: tailwind.config.js uses it for the built-in themes at build time,
 * and the Themes page uses it in the browser for custom themes and live previews.
 *
 * Recipe fields (all optional except accent):
 *   light       true: light background (shades are flipped, see below)
 *   neutral     the grays: a palette name (zinc, slate, gray, neutral, stone)
 *   tint        a palette name or #hex the grays lean toward, by tintAmount (0-0.5)
 *   page, panel #hex for the page background (zinc-950) and panels (zinc-900)
 *   over        { shade: #hex } for any other gray shade (e.g. stronger borders)
 *   accent      the accent (amber classes): palette name or #hex
 *   second      the second colour (sky classes: Monitor, links, info): palette name or #hex
 *   font        key of FONTS;  radius  corner scale (0 square .. 3 pill);  scale  text size (0.85-1.3)
 *   dim         overall brightness, 0.4-1 (below 1 for night use)
 */
import { COLORS } from './palettes.js';

export const SHADES = [50, 100, 200, 300, 400, 500, 600, 700, 800, 900, 950];
// The palettes the pages use (see the frontend's class names). 'warn' is for notices and warnings
// (REBOOT NEEDED, "changed", "untested", caution boxes): always amber, whatever the theme's accent.
export const PALETTES = ['zinc', 'amber', 'warn', 'red', 'emerald', 'sky', 'violet', 'pink', 'cyan', 'orange', 'lime'];
export const GRAYS = ['zinc', 'slate', 'gray', 'neutral', 'stone'];
export const HUES = Object.keys(COLORS).filter((n) => !GRAYS.includes(n));
export { COLORS };

export const FONTS = {
  sans: { label: 'Standard', stack: 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif' },
  rounded: { label: 'Rounded', stack: 'ui-rounded, "SF Pro Rounded", Nunito, "Varela Round", "Arial Rounded MT Bold", system-ui, sans-serif' },
  condensed: {
    label: 'Condensed',
    stack: 'Antonio, Oswald, "Bebas Neue", "Roboto Condensed", "Arial Narrow", "Helvetica Neue", system-ui, sans-serif',
    stretch: 'condensed',
  },
  mono: { label: 'Terminal', stack: '"JetBrains Mono", "Fira Code", "IBM Plex Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace' },
  serif: { label: 'Serif', stack: 'ui-serif, Georgia, Cambria, "Times New Roman", serif' },
};

export const HEX = /^#[0-9a-f]{6}$/i;

export const rgb = (hex) => {
  const h = hex.replace('#', '');
  const n = parseInt(h.length === 3 ? h.replace(/./g, '$&$&') : h, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};
export const toHex = (c) => `#${c.map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('')}`;
export const mix = (a, b, t) => a.map((v, i) => Math.round(v + (b[i] - v) * t));
const WHITE = [255, 255, 255];
const BLACK = [0, 0, 0];

// A full set of shades from one colour, which becomes the 500.
const FROM_ONE = { 50: 0.95, 100: 0.88, 200: 0.75, 300: 0.56, 400: 0.3, 500: 0, 600: -0.16, 700: -0.33, 800: -0.5, 900: -0.62, 950: -0.78 };
function fromHex(hex) {
  const c = rgb(hex);
  return Object.fromEntries(SHADES.map((s) => [s, FROM_ONE[s] >= 0 ? mix(c, WHITE, FROM_ONE[s]) : mix(c, BLACK, -FROM_ONE[s])]));
}

/** A palette's shades as [r,g,b]: a palette name, or a #hex. */
export function palette(spec) {
  if (typeof spec === 'string' && HEX.test(spec)) return fromHex(spec);
  const p = COLORS[spec] || COLORS.amber;
  return Object.fromEntries(SHADES.map((s) => [s, rgb(p[s])]));
}

function grays(r) {
  const base = palette(GRAYS.includes(r.neutral) ? r.neutral : 'zinc');
  if (!r.tint || !(r.tintAmount > 0)) return base;
  const t = palette(r.tint);
  const out = {};
  for (const s of SHADES) out[s] = mix(base[s], t[s === 950 ? 950 : Math.max(s, 400)], Math.min(0.6, r.tintAmount));
  return out;
}

// Light backgrounds. Grays: mirror (950 page <-> 50). Colours: light text shades (300/400) turn dark,
// dark tint shades (800-950) turn light, solid button shades (500-700) stay, so white text on them still reads.
const MIRROR = { 50: 950, 100: 900, 200: 800, 300: 700, 400: 600, 500: 500, 600: 400, 700: 300, 800: 200, 900: 100, 950: 50 };
const LIGHT_COLOUR = { 50: 950, 100: 900, 200: 800, 300: 700, 400: 600, 500: 600, 600: 600, 700: 700, 800: 200, 900: 100, 950: 50 };

/** Every CSS variable of a theme: { '--c-zinc-950': 'r g b', ..., '--r': '1', 'color-scheme': 'dark' }. */
export function themeVars(r) {
  const out = {};
  const dim = Math.max(0.4, Math.min(1, Number(r.dim) || 1));
  const finals = {}; // final [r,g,b] by palette, for contrast checks
  const set = (name, pal, map) => {
    finals[name] = {};
    for (const s of SHADES) finals[name][s] = pal[map ? map[s] : s];
  };
  const g = grays(r);
  set('zinc', g, r.light ? MIRROR : null);
  if (r.page && HEX.test(r.page)) finals.zinc[950] = rgb(r.page);
  if (r.panel && HEX.test(r.panel)) finals.zinc[900] = rgb(r.panel);
  for (const [s, hex] of Object.entries(r.over || {})) if (HEX.test(hex) && finals.zinc[s]) finals.zinc[s] = rgb(hex);
  const colour = r.light ? LIGHT_COLOUR : null;
  set('amber', palette(r.accent || 'amber'), colour);
  set('warn', palette('amber'), colour); // warnings: amber in every theme
  for (const p of PALETTES.filter((x) => !['zinc', 'amber', 'warn'].includes(x))) set(p, palette(p === 'sky' && r.second ? r.second : p), colour);
  for (const [name, shades] of Object.entries(finals)) {
    for (const s of SHADES) out[`--c-${name}-${s}`] = shades[s].map((v) => Math.round(v * dim)).join(' ');
  }
  const font = FONTS[r.font] || FONTS.sans;
  out['--font-ui'] = font.stack;
  out['--font-stretch'] = font.stretch || 'normal';
  out['--r'] = String(Math.max(0, Math.min(3, Number(r.radius ?? 1))));
  out['--ui-scale'] = String(Math.max(0.85, Math.min(1.3, Number(r.scale) || 1)));
  out['color-scheme'] = r.light ? 'light' : 'dark';
  return out;
}

/** Contrast ratio (WCAG) of two "r g b" variable values. */
export function contrast(a, b) {
  const lum = (v) => {
    const [R, G, B] = v.split(' ').map((x) => {
      const c = Number(x) / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * R + 0.7152 * G + 0.0722 * B;
  };
  const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m);
  return (x + 0.05) / (y + 0.05);
}

/** Readability problems of a theme's variables, as short sentences ('' when fine). */
export function readability(vars) {
  const bg = vars['--c-zinc-950'];
  const issues = [];
  if (contrast(vars['--c-zinc-200'], bg) < 7) issues.push('Body text is hard to read on this background.');
  if (contrast(vars['--c-amber-400'], bg) < 3) issues.push('Accent text (callsign, active tab) is faint on this background.');
  if (contrast(vars['--c-zinc-500'], bg) < 3) issues.push('Small grey notes are faint.');
  return issues;
}

const pick = (v, list, def) => (list.includes(v) ? v : def);
const colourSpec = (v, def) => (typeof v === 'string' && (HEX.test(v) || COLORS[v]) ? v : def);
const num = (v, lo, hi, def) => (Number.isFinite(Number(v)) && v !== '' && v !== null ? Math.max(lo, Math.min(hi, Number(v))) : def);

/**
 * A safe recipe from anything (a saved or pasted theme): only known fields, palette names or #hex
 * colours, numbers in range. Custom themes go into a <style> element, so nothing else may get through.
 */
export function cleanRecipe(x = {}) {
  const r = {
    light: Boolean(x.light),
    neutral: pick(x.neutral, GRAYS, 'zinc'),
    tint: x.tint ? colourSpec(x.tint, null) : null,
    tintAmount: num(x.tintAmount, 0, 0.5, 0),
    page: typeof x.page === 'string' && HEX.test(x.page) ? x.page.toLowerCase() : null,
    panel: typeof x.panel === 'string' && HEX.test(x.panel) ? x.panel.toLowerCase() : null,
    over: {},
    accent: colourSpec(x.accent, 'amber'),
    second: x.second ? colourSpec(x.second, null) : null,
    font: pick(x.font, Object.keys(FONTS), 'sans'),
    radius: num(x.radius, 0, 3, 1),
    scale: num(x.scale, 0.85, 1.3, 1),
    dim: num(x.dim, 0.4, 1, 1),
  };
  for (const [s, hex] of Object.entries(x.over || {})) if (SHADES.includes(Number(s)) && typeof hex === 'string' && HEX.test(hex)) r.over[s] = hex;
  return r;
}

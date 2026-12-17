/**
 * The theme (Themes page), saved with the other screen choices: on the node (lib/node-prefs.js), with a
 * copy in this browser. Applied as
 * <html data-theme="..."> before the app mounts, so the page never starts in the wrong colours.
 *
 * Built-in themes: CSS made at build time (src/themes.js, tailwind.config.js).
 * Custom themes: prefs.customThemes = [{ id, name, recipe }]; the one in use is written into a
 * <style> element as html[data-theme="custom"] { ...variables }. prefs.theme = 'custom:<id>'.
 */
import { watch } from 'vue';
import { prefs } from './ct';
import { live } from './live';
import { fromNode } from './node-prefs';
import { THEMES, RECIPES, GROUPS } from '../themes';
import { themeVars, cleanRecipe, contrast } from '../theme-build';

export { THEMES, RECIPES, GROUPS };
export const themeOf = (id) => THEMES.find((t) => t.id === id) || THEMES[0];

if (!Array.isArray(prefs.customThemes)) prefs.customThemes = [];

export const customOf = (id) => prefs.customThemes.find((c) => `custom:${c.id}` === id) || null;

const prefersLight = () => Boolean(window.matchMedia?.('(prefers-color-scheme: light)').matches);

/** The recipe behind a theme id (built-in or custom:...). */
export function recipeOf(id) {
  const c = customOf(id);
  if (c) return cleanRecipe(c.recipe);
  if (id === 'system') return RECIPES[prefersLight() ? 'light' : 'dark'];
  return RECIPES[themeOf(id).id] || RECIPES.dark;
}

/** CSS text for a variables object, e.g. for a <style> element. Values come from cleanRecipe only. */
export const cssVars = (vars) =>
  Object.entries(vars)
    .map(([k, v]) => `${k}:${v}`)
    .join(';');

/** The look a branding pack asks for, as a theme recipe (used until this browser picks its own theme). */
export function clubRecipe(b) {
  const k = b?.colors;
  if (!k) return null;
  return cleanRecipe({ light: k.light, accent: k.accent, second: k.second, page: k.page, panel: k.panel, tint: k.page, tintAmount: k.light ? 0.06 : 0.14, over: { 200: k.text, ...readableGreys(k) } });
}

// The small grey notes (labels, table headings, hints) are the first thing a tinted background washes
// out. For each grey shade: the faintest mix of the text colour into the panel colour that is still
// readable (WCAG contrast against the panel it sits on).
const WANT = { 400: 6, 500: 4.6, 600: 3.2 };
const toHex = (c) => `#${c.map((n) => Math.round(n).toString(16).padStart(2, '0')).join('')}`;
const toRgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
function readableGreys(k) {
  const text = toRgb(k.text);
  const panel = toRgb(k.panel);
  const out = {};
  for (const [shade, want] of Object.entries(WANT)) {
    let best = k.text;
    for (let t = 0.05; t <= 0.95; t += 0.025) {
      const c = text.map((n, i) => n + (panel[i] - n) * t);
      if (contrast(c.map(Math.round).join(' '), panel.join(' ')) < want) break;
      best = toHex(c);
    }
    out[shade] = best;
  }
  return out;
}
const clubActive = () => Boolean(live.config?.branding && !prefs.themeChosen);

function apply(id) {
  const root = document.documentElement;
  const club = clubActive() ? clubRecipe(live.config.branding) : null;
  const custom = club ? { recipe: club } : customOf(id);
  let el = document.getElementById('custom-theme');
  if (custom) {
    if (!el) {
      el = document.createElement('style');
      el.id = 'custom-theme';
      document.head.appendChild(el);
    }
    el.textContent = `html[data-theme="custom"]{${cssVars(themeVars(cleanRecipe(custom.recipe)))}}`;
    root.dataset.theme = 'custom';
  } else {
    if (el) el.textContent = '';
    root.dataset.theme = themeOf(id).id;
  }
  // The browser's own bar (phones) follows the page background.
  requestAnimationFrame(() => {
    const bg = getComputedStyle(root).getPropertyValue('--c-zinc-950').trim();
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta && bg) meta.setAttribute('content', `rgb(${bg.split(' ').join(',')})`);
  });
}

export function initTheme() {
  if (String(prefs.theme).startsWith('custom:') && !customOf(prefs.theme)) prefs.theme = 'dark';
  apply(prefs.theme);
  watch(() => [prefs.theme, JSON.stringify(customOf(prefs.theme)), live.config?.branding?.rev, prefs.themeChosen], () => apply(prefs.theme));
  // Picking a theme by hand means this browser keeps it, whatever colours a branding pack asks for.
  let ready = false;
  // A theme that came from the node (picked on another computer) is not a pick by hand here.
  watch(() => prefs.theme, () => ready && !fromNode('theme') && (prefs.themeChosen = true));
  setTimeout(() => (ready = true), 0);
  // "Match this device" follows the device switching between light and dark.
  window.matchMedia?.('(prefers-color-scheme: light)').addEventListener?.('change', () => prefs.theme === 'system' && apply('system'));
}

// ------------------------------------------------------------ sharing

const PREFIX = 'allstarvcr-theme:';

/** A short text code another user can paste on their Themes page. */
export function shareCode(name, recipe) {
  const json = JSON.stringify({ n: String(name || 'Theme').slice(0, 40), r: cleanRecipe(recipe) });
  return PREFIX + btoa(unescape(encodeURIComponent(json)));
}

/** { name, recipe } from a share code, or throws. */
export function readShareCode(code) {
  const s = String(code || '').trim();
  if (!s.startsWith(PREFIX)) throw new Error(`A theme code starts with "${PREFIX}"`);
  let o;
  try {
    o = JSON.parse(decodeURIComponent(escape(atob(s.slice(PREFIX.length)))));
  } catch {
    throw new Error('That theme code is damaged: copy the whole code again.');
  }
  const name = String(o?.n || 'Shared theme').replace(/[\u0000-\u001f]/g, '').slice(0, 40);
  return { name, recipe: cleanRecipe(o?.r) };
}

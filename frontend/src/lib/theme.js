/**
 * The colour theme of this browser (Settings > General > Appearance), saved with the other
 * per-browser preferences. Applied as <html data-theme="..."> before the app mounts, so the page
 * never starts in the wrong colours. The colours themselves: src/themes.js and tailwind.config.js.
 */
import { watch } from 'vue';
import { prefs } from './ct';
import { THEMES } from '../themes';

export { THEMES };
export const themeOf = (id) => THEMES.find((t) => t.id === id) || THEMES[0];

function apply(id) {
  const t = themeOf(id);
  const root = document.documentElement;
  root.dataset.theme = t.id;
  // The browser's own bar (phones) follows the page background.
  requestAnimationFrame(() => {
    const bg = getComputedStyle(root).getPropertyValue('--c-zinc-950').trim();
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta && bg) meta.setAttribute('content', `rgb(${bg.split(' ').join(',')})`);
  });
}

export function initTheme() {
  apply(prefs.theme);
  watch(() => prefs.theme, apply);
  // "Match this device" follows the device switching between light and dark.
  window.matchMedia?.('(prefers-color-scheme: light)').addEventListener?.('change', () => prefs.theme === 'system' && apply('system'));
}

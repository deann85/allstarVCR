/**
 * A club's branding pack (logo, name, colours), delivered with the node's config (live.config.branding).
 * Everything here is cosmetic: the page title, the browser tab icon, the header and the faint picture on panels.
 */
import { watch, computed } from 'vue';
import { live } from './live';
import { prefs } from './ct';

export const branding = computed(() => live.config?.branding || null);

const DEFAULT_ICON = document.querySelector('link[rel="icon"]')?.getAttribute('href') || '';

export function initBranding() {
  watch(
    () => branding.value?.rev,
    () => {
      const link = document.querySelector('link[rel="icon"]');
      if (!link) return;
      const b = branding.value;
      link.setAttribute('href', b ? b.logo : DEFAULT_ICON);
      link.removeAttribute('type');
    },
    { immediate: true }
  );
  // The club's picture shown faintly on every panel (see .panel in style.css). Only while the club's own
  // look is in use: a browser that picked its own theme keeps plain panels.
  watch(
    () => [branding.value?.rev, branding.value?.overlay?.strength, prefs.themeChosen],
    () => {
      const o = branding.value?.overlay;
      const root = document.documentElement.style;
      if (o && !prefs.themeChosen) {
        root.setProperty('--ov-img', `url("${o.url}")`);
        root.setProperty('--ov-cover', String(1 - o.strength / 100));
      } else {
        root.removeProperty('--ov-img');
        root.removeProperty('--ov-cover');
      }
    },
    { immediate: true }
  );
}

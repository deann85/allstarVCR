/**
 * A club's branding pack (logo, name, colours), delivered with the node's config (live.config.branding).
 * Everything here is cosmetic: the page title, the browser tab icon and the header.
 */
import { watch, computed } from 'vue';
import { live } from './live';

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
}

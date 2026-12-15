<script setup>
/** Settings, with the station's setup pages as tabs (kept out of the main menu). */
const tabs = [
  { to: '/settings', label: 'General', exact: true },
  { to: '/settings/announcements', label: 'Announcements' },
  { to: '/settings/streaming', label: 'Streaming', beta: true },
  { to: '/settings/tv', label: 'TV Station', beta: true },
  { to: '/settings/weather', label: 'Weather', beta: true },
  { to: '/settings/radio', label: 'Radio' },
  { to: '/settings/backup', label: 'Backup' },
  { to: '/settings/ptt', label: 'Speakerphone & PTT', beta: true },
  { to: '/settings/addons', label: 'Add-ons' },
  { to: '/settings/terminal', label: 'Terminal' },
];
</script>

<template>
  <div class="space-y-4">
    <nav class="flex flex-wrap gap-1 border-b border-zinc-800 pb-2" aria-label="Settings sections">
      <router-link
        v-for="t in tabs"
        :key="t.to"
        :to="t.to"
        class="navlink"
        :active-class="t.exact ? '' : 'navlink-active'"
        :exact-active-class="'navlink-active'"
      >
        {{ t.label }}
        <span v-if="t.beta" class="badge ml-1 bg-warn-500/15 text-warn-300">beta</span>
      </router-link>
    </nav>
    <router-view />
  </div>
</template>

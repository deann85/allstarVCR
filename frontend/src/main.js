import { createApp } from 'vue';
import { createRouter, createWebHistory } from 'vue-router';
import App from './App.vue';
import Dashboard from './views/Dashboard.vue';
import Scheduler from './views/Scheduler.vue';
import NetMap from './views/NetMap.vue';
import NetGuide from './views/NetGuide.vue';
import Recordings from './views/Recordings.vue';
import Calendar from './views/Calendar.vue';
import Settings from './views/Settings.vue';
import Themes from './views/Themes.vue';
import Streaming from './views/Streaming.vue';
import TvStation from './views/TvStation.vue';
import Radio from './views/Radio.vue';
import Backup from './views/Backup.vue';
import Addons from './views/Addons.vue';
import Announcements from './views/Announcements.vue';
import Weather from './views/Weather.vue';
import SettingsLayout from './views/SettingsLayout.vue';
import { watch } from 'vue';
import { connectLive, live } from './lib/live';
import { setTimeZone } from './lib/ct';
import './style.css';
import { initTheme } from './lib/theme';
import { initBranding } from './lib/branding';
import { startNodePrefs } from './lib/node-prefs';

initTheme();
initBranding();

// The Scene (weather + nets picture for a stream or a TV) is a page of its own: no menu, no login, no socket.
if (location.pathname === '/scene') {
  import('./views/Scene.vue').then(({ default: Scene }) => createApp(Scene).mount('#app'));
} else start();
function start() {
// Theme, clock and views: kept on the node, not only in this browser (lib/node-prefs.js).
startNodePrefs();
const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: '/', component: Dashboard, meta: { title: 'Dashboard' } },
    { path: '/map', component: NetMap, meta: { title: 'Map' } },
    { path: '/scheduler', component: Scheduler, meta: { title: 'Scheduler' } },
    { path: '/guide', component: NetGuide, meta: { title: 'Net Guide' } },
    { path: '/calendar', component: Calendar, meta: { title: 'Calendar' } },
    { path: '/recordings', component: Recordings, meta: { title: 'Recordings' } },
    { path: '/themes', component: Themes, meta: { title: 'Themes' } },
    // Loaded only when opened: the whole user guide is in it.
    { path: '/help', component: () => import('./views/Help.vue'), meta: { title: 'Help' } },
    {
      path: '/settings',
      component: SettingsLayout,
      children: [
        { path: '', component: Settings, meta: { title: 'Settings' } },
        { path: 'announcements', component: Announcements, meta: { title: 'Announcements' } },
        { path: 'streaming', component: Streaming, meta: { title: 'Streaming' } },
        { path: 'tv', component: TvStation, meta: { title: 'TV Station' } },
        { path: 'weather', component: Weather, meta: { title: 'Weather' } },
        { path: 'radio', component: Radio, meta: { title: 'Radio' } },
        { path: 'backup', component: Backup, meta: { title: 'Backup' } },
        { path: 'ptt', component: () => import('./views/PttButton.vue'), meta: { title: 'Speakerphone & PTT' } },
        { path: 'addons', component: Addons, meta: { title: 'Add-ons' } },
        // Loaded only when opened: the terminal library is large.
        { path: 'terminal', component: () => import('./views/Terminal.vue'), meta: { title: 'Terminal' } },
      ],
    },
    // Their old addresses (bookmarks, links in older messages).
    { path: '/streaming', redirect: '/settings/streaming' },
    { path: '/radio', redirect: '/settings/radio' },
    { path: '/backup', redirect: '/settings/backup' },
    { path: '/ptt', redirect: '/settings/ptt' },
    { path: '/announcements', redirect: '/settings/announcements' },
    { path: '/:pathMatch(.*)*', redirect: '/' },
  ],
});
// Page title: "Dashboard · N0CALL 12345" (callsign and node come from the server's settings).
const setTitle = () => {
  const c = live.config;
  const station = c?.branding ? [c.branding.name, c.callsign].filter(Boolean).join(' · ') : c ? [c.callsign, c.localNode].filter(Boolean).join(' ') : '';
  document.title = `${router.currentRoute.value.meta.title || 'Dashboard'} · ${station || 'AllStar Node Dashboard'}`;
};
router.afterEach(setTitle);
watch(() => live.config, setTitle);

connectLive();
// Load the node's timezone before the first render, so no view starts out in the wrong zone.
fetch('/api/config')
  .then((r) => (r.ok ? r.json() : null))
  .then((c) => {
    if (!c) return;
    setTimeZone(c.timezone);
    // Known before the first paint, so a branded node never flashes the stock look.
    live.config ||= c;
  })
  .catch(() => {})
  .finally(() => createApp(App).use(router).mount('#app'));
}

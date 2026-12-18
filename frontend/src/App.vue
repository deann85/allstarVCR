<script setup>
import { ref, computed, onMounted, onUnmounted } from 'vue';
import { live } from './lib/live';
import { ctParts, fmtClock, fmtDate, prefs, tz } from './lib/ct';
import Toasts from './components/Toasts.vue';
import BridgeGuard from './components/BridgeGuard.vue';
import OverlapGuard from './components/OverlapGuard.vue';
import UpdatesStatus from './components/UpdatesStatus.vue';
import HeaderListen from './components/HeaderListen.vue';
import HeaderTalk from './components/HeaderTalk.vue';
import AudioDevices from './components/AudioDevices.vue';
import './lib/ptt-button'; // a paired speakerphone PTT button works on every page
import TalkPad from './components/TalkPad.vue';
import { talk } from './lib/talk';
import { branding } from './lib/branding';
import { support, loadSupport } from './lib/support';

// A one-person pack is often named after the owner's call sign: don't show it twice in the header.
const sameAsCall = (a, b) => Boolean(a && b) && String(a).trim().toUpperCase() === String(b).trim().toUpperCase();

const links = [
  { to: '/', label: 'Dashboard' },
  { to: '/map', label: 'Map' },
  { to: '/scheduler', label: 'Scheduler' },
  { to: '/guide', label: 'Net Guide' },
  { to: '/calendar', label: 'Calendar' },
  { to: '/recordings', label: 'Recordings' },
  { to: '/themes', label: 'Themes' },
  { to: '/settings', label: 'Settings' },
  { to: '/help', label: 'Help' },
];

const now = ref(ctParts());
let t;
onMounted(() => {
  t = setInterval(() => (now.value = ctParts()), 1000);
  loadSupport();
});
onUnmounted(() => clearInterval(t));
const clock = computed(() => fmtClock(now.value, prefs.h24));
const keyed = computed(() => live.status?.txKeyed || live.status?.rxKeyed);
const reload = () => window.location.reload();
const supportUntil = computed(() => (support.v?.expires ? new Date(support.v.expires).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : ''));
</script>

<template>
  <div class="flex min-h-screen flex-col">
    <header class="z-50 border-b border-zinc-800 bg-zinc-950/85 backdrop-blur md:sticky md:top-0">
      <div class="mx-auto flex max-w-[1700px] flex-wrap items-center gap-x-6 gap-y-2 px-4 py-2">
        <router-link to="/" class="flex items-center gap-2.5">
          <span
            class="h-2.5 w-2.5 rounded-full"
            :class="!live.wsConnected ? 'bg-red-500 animate-pulse' : keyed ? 'bg-red-500 shadow-glow-red' : 'bg-emerald-400 shadow-glow-green'"
            :title="live.wsConnected ? 'Live' : 'Reconnecting to server…'"
          ></span>
          <img v-if="branding" :src="branding.logo" :alt="branding.name" class="h-8 max-w-[7rem] object-contain" />
          <span v-if="branding && !sameAsCall(branding.shortName, live.config?.callsign)" class="max-w-[14rem] truncate text-sm font-semibold text-zinc-100" :title="branding.tagline">{{ branding.shortName }}</span>
          <span class="font-mono text-sm font-bold tracking-widest text-amber-400">{{ live.config?.callsign || 'ASL' }}</span>
          <span class="font-mono text-sm tracking-wider text-zinc-300">{{ live.config?.localNode || '——' }}</span>
          <span v-if="live.config?.nodeDescription" class="hidden max-w-[16rem] truncate text-xs text-zinc-500 xl:inline">{{ live.config.nodeDescription }}</span>
        </router-link>
        <nav class="order-last flex w-full flex-wrap gap-1 md:order-none md:w-auto" aria-label="Main">
          <router-link v-for="l in links" :key="l.to" :to="l.to" class="navlink" active-class="navlink-active">{{ l.label }}</router-link>
        </nav>
        <div class="ml-auto flex flex-wrap items-center justify-end gap-x-3 gap-y-1">
          <HeaderListen />
          <HeaderTalk v-if="live.config?.talk" />
          <AudioDevices />
          <UpdatesStatus variant="chip" />
          <span v-if="live.config?.amiMock" class="badge bg-violet-500/20 text-violet-300" title="AMI_MOCK=true: commands are simulated">Simulated AMI</span>
          <button class="btn btn-ghost btn-xs font-mono" title="Toggle 12/24-hour time" @click="prefs.h24 = !prefs.h24">
            {{ prefs.h24 ? '24H' : '12H' }}
          </button>
          <div class="whitespace-nowrap text-right leading-tight">
            <div class="font-mono text-sm text-zinc-100">
              {{ clock }} <span class="text-amber-400">{{ now.zone || tz.abbr }}</span>
            </div>
            <div class="hidden text-[10px] uppercase tracking-wider text-zinc-500 sm:block">{{ fmtDate(now.date, { weekday: 'short', month: 'short', day: 'numeric' }) }} · {{ tz.name }}</div>
          </div>
        </div>
      </div>
      <div v-if="!live.wsConnected" class="bg-red-950/80 px-4 py-1 text-center text-xs text-red-300">
        Lost connection to the dashboard server. Reconnecting…
      </div>
      <div v-else-if="live.updateAvailable" class="flex items-center justify-center gap-3 bg-warn-500 px-4 py-1.5 text-sm font-medium text-zinc-950">
        The dashboard was updated. Reload to get the new version.
        <button class="rounded bg-zinc-950 px-3 py-0.5 text-xs font-semibold text-warn-400 hover:bg-zinc-800" @click="reload">Reload</button>
      </div>
      <router-link
        v-if="support.v?.active"
        to="/settings"
        class="flex items-center justify-center gap-2 bg-amber-500/90 px-4 py-1 text-center text-xs font-medium text-zinc-950 hover:bg-amber-400"
      >
        <span class="h-2 w-2 rounded-full" :class="support.v.connected ? 'animate-pulse bg-red-600' : 'bg-zinc-900'"></span>
        Remote help is on (code {{ support.v.code }}){{ support.v.connected ? ': the developer is logged in now' : '' }}. Ends at {{ supportUntil }}. Settings → Remote help to end it.
      </router-link>
    </header>

    <main class="mx-auto w-full max-w-[1700px] flex-1 px-4 py-4">
      <router-view />
    </main>

    <footer class="border-t border-zinc-900 py-3 text-center text-[11px] text-zinc-600">
      <template v-if="live.config?.callsign">{{ live.config.callsign }} · </template>node {{ live.config?.localNode }}<template v-if="live.config?.nodeLocation"> · {{ live.config.nodeLocation }}</template>
      · <template v-if="branding">{{ branding.name }} · powered by </template>allstarVCR v{{ live.config?.version }} · times shown in {{ tz.name }} ({{ tz.id }})
      <div class="mt-1"><UpdatesStatus variant="footer" /></div>
      <div class="mt-1">With thanks to Joe Oddo, KR4HVS, who inspired this project</div>
    </footer>
    <Toasts />
    <TalkPad />
    <div v-if="talk.armed" class="h-40" aria-hidden="true"></div>
    <BridgeGuard />
    <OverlapGuard />
  </div>
</template>

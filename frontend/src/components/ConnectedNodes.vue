<script setup>
import { computed } from 'vue';
import { live } from '../lib/live';
import { fmtDuration } from '../lib/ct';
import { nodeActions } from '../lib/node-actions';
import FavStar from './FavStar.vue';

// Label for a new favorite: the callsign and what the node is.
const favLabel = (c) => [c.callsign, c.description].filter(Boolean).join(' ').slice(0, 40);

// `hidden` nodes (Settings -> Nodes) are left out of the list; they stay linked and still count elsewhere.
const conns = computed(() => (live.status?.connections || []).filter((c) => !c.hidden));
const modeCls = {
  T: 'bg-emerald-500/15 text-emerald-300 border border-emerald-700/60',
  R: 'bg-sky-500/15 text-sky-300 border border-sky-700/60',
  C: 'bg-amber-500/15 text-amber-300 border border-amber-700/60 animate-pulse',
  L: 'bg-violet-500/15 text-violet-300 border border-violet-700/60',
};
</script>

<template>
  <section class="panel overflow-hidden">
    <div class="panel-title px-4 pt-4">
      <span>Connected Nodes</span>
      <span class="font-mono normal-case tracking-normal text-zinc-500">{{ conns.length }} direct · {{ live.status?.networkCount ?? 0 }} in network</span>
    </div>
    <div class="overflow-x-auto">
      <table class="w-full min-w-[640px] text-sm">
        <thead>
          <tr class="border-y border-zinc-800 bg-zinc-950/60 text-left text-[11px] uppercase tracking-wider text-zinc-500">
            <th class="w-8 px-3 py-2"></th>
            <th class="px-3 py-2">Node</th>
            <th class="px-3 py-2">Callsign</th>
            <th class="px-3 py-2">Description</th>
            <th class="px-3 py-2">Mode</th>
            <th class="px-3 py-2">Dir</th>
            <th class="px-3 py-2 text-right">Connected</th>
            <th class="px-3 py-2 text-right">Last Key</th>
            <th class="px-3 py-2"></th>
          </tr>
        </thead>
        <tbody>
          <tr v-if="!conns.length">
            <td colspan="9" class="px-3 py-8 text-center text-zinc-500">No links. Use Quick Connect or a favorite to connect.</td>
          </tr>
          <tr
            v-for="c in conns"
            :key="c.node"
            class="border-b border-zinc-800/70 transition-colors"
            :class="c.keyed ? 'bg-red-500/10' : 'hover:bg-zinc-800/40'"
          >
            <td class="px-3 py-2">
              <span class="block h-2.5 w-2.5 rounded-full" :class="c.keyed ? 'bg-red-500 shadow-glow-red' : 'bg-zinc-700'" :title="c.keyed ? 'Keyed' : 'Idle'"></span>
            </td>
            <td class="whitespace-nowrap px-3 py-2 font-mono text-base font-bold" :class="c.keyed ? 'text-red-300' : 'text-zinc-100'">
              <FavStar :node="c.node" :label="favLabel(c)" class="mr-1.5 align-[-1px]" />{{ c.node }}
            </td>
            <td class="px-3 py-2 font-mono text-amber-300">{{ c.callsign || '—' }}</td>
            <td class="max-w-[18rem] truncate px-3 py-2 text-zinc-400" :title="[c.description, c.location].filter(Boolean).join(' · ')">
              {{ c.description || '—' }}<span v-if="c.location" class="text-zinc-600"> · {{ c.location }}</span>
            </td>
            <td class="px-3 py-2">
              <span class="badge" :class="modeCls[c.modeCode] || 'bg-zinc-800 text-zinc-400'">{{ c.mode }}</span>
            </td>
            <td class="px-3 py-2 font-mono text-xs text-zinc-500">{{ c.direction }}</td>
            <td class="px-3 py-2 text-right font-mono text-zinc-300">{{ c.elapsedSec != null ? fmtDuration(c.elapsedSec) : c.elapsed }}</td>
            <td class="px-3 py-2 text-right font-mono text-xs text-zinc-500">
              {{ c.keyed ? 'NOW' : c.secsSinceKeyed != null && c.secsSinceKeyed < 864000 ? fmtDuration(c.secsSinceKeyed) : '—' }}
            </td>
            <td class="whitespace-nowrap px-3 py-2 text-right">
              <button
                class="btn btn-ghost btn-xs"
                :title="c.modeCode === 'T' ? 'Switch to monitor' : 'Switch to transceive'"
                @click="nodeActions.connect(c.node, c.modeCode === 'T' ? 'monitor' : 'transceive')"
              >
                {{ c.modeCode === 'T' ? '→ MON' : '→ TX' }}
              </button>
              <button class="btn btn-xs border-red-800 bg-red-900/40 text-red-200 hover:bg-red-800" @click="nodeActions.disconnect(c.node)">Drop</button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </section>
</template>

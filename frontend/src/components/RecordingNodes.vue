<script setup>
import { ref, computed, onMounted, watch } from 'vue';
import { api } from '../lib/api';
import { live } from '../lib/live';
import { spareNodes, statusOf, nodeActions } from '../lib/node-actions';
import { listen, startListening, stopListening } from '../lib/listen';
import { fmtDuration } from '../lib/ct';

// Shown only on stations with spare nodes: one small card per node, split into
// recording nodes and bridges (a bridge feeds a web stream or the net room and
// stays linked, so it is never used as a recording target).
const spares = computed(() => spareNodes());
const recordings = ref([]);
const load = async () => {
  recordings.value = (await api.get('/recordings').catch(() => null))?.recordings || recordings.value;
};
onMounted(load);
watch(() => live.rev.recordings, load);

const cardOf = (n) => {
  const st = statusOf(n.number) || {};
  const rec = recordings.value.find((r) => r.status === 'recording' && r.node === n.number);
  const ok = st.amiConnected && !st.amiError;
  const bridge = n.role === 'bridge';
  return {
    ...n,
    st,
    rec,
    ok,
    bridge,
    conns: st.connections || [],
    state:
      n.inAsterisk === false
        ? 'Waiting for Asterisk to restart'
        : !ok
          ? st.amiError || 'Offline'
          : rec
            ? 'Recording'
            : (st.connections || []).length
              ? 'Linked'
              : bridge
                ? 'Idle'
                : 'Free',
  };
};
const recorderCards = computed(() => spares.value.filter((n) => n.role !== 'bridge').map(cardOf));
const bridgeCards = computed(() => spares.value.filter((n) => n.role === 'bridge').map(cardOf));

const hearing = (n) => listen.on && listen.localNode === n;
const toggleListen = (n) => (hearing(n) ? stopListening() : startListening(n));
</script>

<template>
  <section v-if="recorderCards.length" class="panel p-4">
    <div class="panel-title">
      <span>Recording nodes</span>
      <router-link to="/settings" class="font-sans text-xs normal-case tracking-normal text-zinc-500 hover:text-amber-400">manage</router-link>
    </div>
    <div class="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
      <div
        v-for="c in recorderCards"
        :key="c.number"
        class="rounded-lg border bg-zinc-950/60 p-3"
        :class="c.rec ? 'border-red-700/70' : c.conns.length ? 'border-sky-800/70' : 'border-zinc-800'"
      >
        <div class="flex items-center gap-2">
          <span
            class="h-2.5 w-2.5 shrink-0 rounded-full"
            :class="c.rec ? 'animate-pulse bg-red-500' : !c.ok || c.inAsterisk === false ? 'bg-zinc-600' : c.conns.length ? 'bg-sky-400' : 'bg-emerald-400'"
          ></span>
          <span class="truncate font-semibold text-zinc-100">{{ c.label }}</span>
          <span class="ml-auto font-mono text-sm text-amber-400">{{ c.number }}</span>
        </div>
        <div class="mt-1 text-xs" :class="c.rec ? 'text-red-300' : c.ok ? 'text-zinc-400' : 'text-warn-400'">
          {{ c.state }}<template v-if="c.rec"> · {{ c.rec.label }}</template>
        </div>
        <ul v-if="c.conns.length" class="mt-2 space-y-1">
          <li v-for="l in c.conns" :key="l.node" class="flex items-center gap-2 text-sm">
            <span class="h-2 w-2 shrink-0 rounded-full" :class="l.keyed ? 'bg-red-500' : 'bg-zinc-700'" :title="l.keyed ? 'Talking' : 'Quiet'"></span>
            <span class="font-mono text-zinc-100">{{ l.node }}</span>
            <span class="truncate text-xs text-zinc-500" :title="l.description">{{ l.callsign }} {{ l.description }}</span>
            <span class="ml-auto font-mono text-[11px] text-zinc-500">{{ l.elapsedSec != null ? fmtDuration(l.elapsedSec) : '' }}</span>
            <button
              class="btn btn-xs border-red-800 bg-red-900/40 text-red-200 hover:bg-red-800"
              :disabled="Boolean(c.rec)"
              :title="c.rec ? 'Recording: stop the recording first' : `Unlink ${l.node} from this recording node`"
              @click="nodeActions.disconnect(l.node, c.number)"
            >
              Drop
            </button>
          </li>
        </ul>
        <div class="mt-2 flex justify-end">
          <button class="btn btn-xs" :class="hearing(c.number) && 'btn-sky'" :disabled="!c.ok" @click="toggleListen(c.number)">
            {{ hearing(c.number) ? '■ Stop' : '🔊 Listen' }}
          </button>
        </div>
      </div>
    </div>
  </section>

  <section v-if="bridgeCards.length" class="panel p-4">
    <div class="panel-title">
      <span>Bridges</span>
      <router-link to="/settings" class="font-sans text-xs normal-case tracking-normal text-zinc-500 hover:text-amber-400">manage</router-link>
    </div>
    <p class="-mt-1 mb-3 text-xs text-zinc-500">A bridge feeds a web stream or the net room and stays linked. It is never used for recording.</p>
    <div class="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
      <div
        v-for="c in bridgeCards"
        :key="c.number"
        class="rounded-lg border bg-zinc-950/60 p-3"
        :class="c.conns.length ? 'border-violet-800/70' : 'border-zinc-800'"
      >
        <div class="flex items-center gap-2">
          <span
            class="h-2.5 w-2.5 shrink-0 rounded-full"
            :class="!c.ok || c.inAsterisk === false ? 'bg-zinc-600' : c.conns.length ? 'bg-violet-400' : 'bg-emerald-400'"
          ></span>
          <span class="truncate font-semibold text-zinc-100">{{ c.label }}</span>
          <span class="rounded bg-violet-500/15 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-violet-300">bridge</span>
          <span class="ml-auto font-mono text-sm text-amber-400">{{ c.number }}</span>
        </div>
        <div class="mt-1 text-xs" :class="c.ok ? 'text-zinc-400' : 'text-warn-400'">{{ c.state }}</div>
        <ul v-if="c.conns.length" class="mt-2 space-y-1">
          <li v-for="l in c.conns" :key="l.node" class="flex items-center gap-2 text-sm">
            <span class="h-2 w-2 shrink-0 rounded-full" :class="l.keyed ? 'bg-red-500' : 'bg-zinc-700'" :title="l.keyed ? 'Talking' : 'Quiet'"></span>
            <span class="font-mono text-zinc-100">{{ l.node }}</span>
            <span class="truncate text-xs text-zinc-500" :title="l.description">{{ l.callsign }} {{ l.description }}</span>
            <span class="ml-auto font-mono text-[11px] text-zinc-500">{{ l.elapsedSec != null ? fmtDuration(l.elapsedSec) : '' }}</span>
            <button
              class="btn btn-xs border-red-800 bg-red-900/40 text-red-200 hover:bg-red-800"
              :title="`Unlink ${l.node} from this bridge`"
              @click="nodeActions.disconnect(l.node, c.number)"
            >
              Drop
            </button>
          </li>
        </ul>
        <div class="mt-2 flex justify-end">
          <button class="btn btn-xs" :class="hearing(c.number) && 'btn-sky'" :disabled="!c.ok" @click="toggleListen(c.number)">
            {{ hearing(c.number) ? '■ Stop' : '🔊 Listen' }}
          </button>
        </div>
      </div>
    </div>
  </section>
</template>

<script setup>
import { computed } from 'vue';
import { live } from '../lib/live';
import { fmtDuration } from '../lib/ct';
import ListenButton from './ListenButton.vue';

const s = computed(() => live.status || {});
const amiText = computed(() => {
  if (s.value.amiConnected) return live.config?.amiMock ? 'AMI connected (simulated)' : 'AMI connected';
  return s.value.amiError || 'AMI offline';
});
</script>

<template>
  <section class="panel flex flex-wrap items-stretch gap-3 p-4">
    <div class="min-w-[13rem] flex-1">
      <div class="label">Local Node<template v-if="live.config?.callsign"> · {{ live.config.callsign }}</template></div>
      <div class="font-mono text-4xl font-bold tracking-[0.15em] text-amber-400 drop-shadow">{{ live.config?.localNode ?? '…' }}</div>
      <div v-if="live.config?.nodeDescription || live.config?.nodeLocation" class="mt-0.5 truncate text-xs text-zinc-400">
        {{ [live.config.nodeDescription, live.config.nodeLocation].filter(Boolean).join(' · ') }}
      </div>
      <div class="mt-1.5 flex items-center gap-2 text-xs">
        <span class="h-2 w-2 shrink-0 rounded-full" :class="s.amiConnected && !s.amiError ? 'bg-emerald-400' : 'animate-pulse bg-red-500'"></span>
        <span class="truncate" :class="s.amiConnected && !s.amiError ? 'text-zinc-400' : 'text-red-400'" :title="s.amiError || amiText">
          {{ s.amiError || amiText }}
        </span>
      </div>
    </div>

    <div class="tele" :class="s.rxKeyed && 'tele-rx'">
      <div class="label" :class="s.rxKeyed && '!text-emerald-300'">Receiver</div>
      <div class="font-mono text-2xl font-bold">{{ s.rxKeyed ? 'RX ●' : 'IDLE' }}</div>
    </div>
    <div class="tele" :class="s.txKeyed && 'tele-tx'">
      <div class="label" :class="s.txKeyed && '!text-red-300'">Transmitter</div>
      <div class="font-mono text-2xl font-bold">{{ s.txKeyed ? 'TX ●' : 'IDLE' }}</div>
    </div>
    <ListenButton />
    <div class="tele">
      <div class="label">Links / Network</div>
      <div class="font-mono text-2xl font-bold text-zinc-100">
        {{ s.connections?.length ?? 0 }}<span class="text-zinc-600"> / </span><span class="text-zinc-400">{{ s.networkCount ?? 0 }}</span>
      </div>
    </div>
    <div class="tele">
      <div class="label">Asterisk Uptime</div>
      <div class="font-mono text-lg font-bold text-zinc-100">{{ fmtDuration(s.uptime) }}</div>
    </div>
  </section>
</template>

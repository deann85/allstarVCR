<script setup>
import { computed } from 'vue';
import Modal from './Modal.vue';
import { bridgeAsk, answer } from '../lib/bridge-guard';

const info = computed(() => bridgeAsk.info);
const ago = (s) => (s === null || s === undefined ? '' : s < 60 ? `${s} s ago` : `${Math.round(s / 60)} min ago`);
</script>

<template>
  <Modal v-if="info" :title="info.active ? 'A net looks active' : 'This node is already linked'" @close="answer(null)">
    <div class="space-y-4 text-sm text-zinc-300">
      <p
        class="rounded-lg border px-3 py-2"
        :class="info.active ? 'border-amber-500/50 bg-amber-500/10 text-amber-100' : 'border-zinc-700 bg-zinc-800/60'"
      >
        Node {{ info.localNode }} is linked to:
      </p>
      <ul class="space-y-1">
        <li v-for="l in info.links" :key="l.node" class="flex flex-wrap items-baseline gap-x-2">
          <span class="font-mono text-zinc-100">{{ l.node }}</span>
          <span v-if="l.callsign" class="text-zinc-400">{{ l.callsign }}</span>
          <span v-if="l.description" class="truncate text-zinc-500">{{ l.description }}</span>
          <span v-if="l.keyed" class="font-semibold text-red-400">talking now</span>
          <span v-else-if="ago(l.secsSinceKeyed) && l.secsSinceKeyed < 3600" class="text-zinc-500">last heard {{ ago(l.secsSinceKeyed) }}</span>
        </li>
      </ul>
      <p>
        AllStar passes audio between linked nodes. If you
        {{ info.mode === 'transceive' ? 'connect' : 'monitor' }} <span class="font-mono text-zinc-100">{{ info.node }}</span> now,
        <strong class="text-zinc-100">anything playing on {{ info.node }} goes out on {{ info.links.length > 1 ? 'those links' : 'that link' }}</strong
        ><template v-if="info.mode === 'transceive'">, and their audio goes to {{ info.node }}</template>.
        <template v-if="info.active">Someone talked there in the last 10 minutes, so a net is probably in progress.</template>
      </p>
      <div class="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
        <button class="btn btn-sky" autofocus @click="answer('local')">Listen here only (local monitor)</button>
        <button class="btn btn-ghost" @click="answer(null)">Cancel</button>
        <button class="btn btn-danger sm:ml-auto" @click="answer('anyway')">Link them anyway</button>
      </div>
      <p class="text-xs text-zinc-500">
        Local monitor: {{ info.node }} is heard on node {{ info.localNode }} only and is never passed to the other links. You can't talk to it.
      </p>
    </div>
  </Modal>
</template>

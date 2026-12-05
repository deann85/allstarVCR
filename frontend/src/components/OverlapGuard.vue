<script setup>
import { computed } from 'vue';
import Modal from './Modal.vue';
import { overlapAsk, answerOverlap } from '../lib/overlap-guard';
import { fmtTime, fmtDate, prefs } from '../lib/ct';

const list = computed(() => overlapAsk.list);
const when = (f) => `${fmtDate(f.date, { weekday: 'short', month: 'short', day: 'numeric' })}, ${fmtTime(f.start, prefs.h24)}${f.end ? `–${fmtTime(f.end, prefs.h24)}` : ''}`;
</script>

<template>
  <Modal v-if="list" title="Two nets at the same time" @close="answerOverlap(false)">
    <div class="space-y-4 text-sm text-zinc-300">
      <p class="rounded-lg border border-amber-500/50 bg-amber-500/10 px-3 py-2 text-amber-100">
        <b>{{ overlapAsk.title || 'This schedule' }}</b> would run on your node while another scheduled net is still on. Only one net can be
        linked at a time without their audio mixing.
      </p>
      <ul class="space-y-2">
        <li v-for="o in list" :key="o.scheduleId" class="rounded-lg border border-zinc-800 bg-zinc-900/60 px-3 py-2">
          <div class="font-semibold text-zinc-100">{{ o.label }} <span class="font-mono text-xs text-zinc-500">node {{ o.node }}</span></div>
          <div class="text-xs text-zinc-400">
            Overlaps {{ o.times }} time{{ o.times === 1 ? '' : 's' }} in the next 4 weeks ({{ o.minutes }} min in all). First: {{ when(o.first) }}
          </div>
        </li>
      </ul>
      <div class="flex flex-col gap-2 sm:flex-row">
        <button class="btn btn-primary" autofocus @click="answerOverlap(false)">Don't add it</button>
        <button class="btn btn-danger sm:ml-auto" @click="answerOverlap(true)">Add it anyway</button>
      </div>
    </div>
  </Modal>
</template>

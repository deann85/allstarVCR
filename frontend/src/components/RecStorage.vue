<script setup>
/**
 * Recordings page: disk space (what recordings use, what's free, about how many hours of recording
 * still fit) and the Auto-clean rules. Locked recordings are never cleaned up.
 */
import { computed, ref } from 'vue';
import { api } from '../lib/api';
import { attempt, toast } from '../lib/toast';
import { fmtBytes } from '../lib/recordings';
import UsbStorage from './UsbStorage.vue';

const props = defineProps({ storage: Object, settings: Object, recordings: Array });
const emit = defineEmits(['changed']);

const s = computed(() => props.storage || {});
const pct = (n) => `${Math.max(0, Math.min(100, (n / (s.value.totalBytes || 1)) * 100))}%`;
const otherUsed = computed(() => Math.max(0, (s.value.totalBytes || 0) - (s.value.freeBytes || 0) - (s.value.usedBytes || 0)));

const fmtHours = (h) => {
  if (h === undefined || h === null) return '—';
  if (h < 1) return `${Math.floor(h * 60)} minutes`;
  if (h < 48) return `${h.toFixed(h < 10 ? 1 : 0)} hours`;
  const r = Math.floor(h);
  return `${r.toLocaleString()} hours (about ${Math.round(h / 24).toLocaleString()} days)`;
};
const fmtMin = (m) => (m >= 120 ? `${(m / 60).toFixed(m < 600 ? 1 : 0)} hours` : `${Math.floor(m)} minutes`);

const rules = computed(() => ({ keepDays: props.settings?.keepDays || 0, maxGB: props.settings?.maxGB || 0, minFreeGB: props.settings?.minFreeGB || 0 }));
const autoOn = computed(() => Object.values(rules.value).some(Boolean));
const open = ref(false);

async function setRule(key, value) {
  const r = await attempt(() => api.put('/recordings-settings', { [key]: Number(value) }), 'Auto-clean updated');
  if (r?.pruned) toast(`Auto-clean deleted ${r.pruned} old recording${r.pruned === 1 ? '' : 's'}`, 'warn', 8000);
  emit('changed');
}
const DAYS = [7, 14, 30, 60, 90, 180, 365];
const SIZES = [1, 2, 5, 10, 20, 50, 100];
const FREE = [1, 2, 5, 10, 20];
</script>

<template>
  <section class="panel p-4">
    <div class="panel-title">
      <span>Storage</span>
      <span v-if="s.count" class="normal-case tracking-normal text-zinc-500">
        {{ s.count }} recording{{ s.count === 1 ? '' : 's' }}<template v-if="s.lockedCount"> · {{ s.lockedCount }} locked</template>
      </span>
    </div>

    <p v-if="s.error" class="text-sm text-red-400">{{ s.error }}</p>
    <template v-else-if="s.totalBytes">
      <div class="text-2xl font-semibold text-zinc-100">
        ≈ {{ fmtHours(s.hoursLeft) }}
        <span class="block text-xs font-normal text-zinc-500">
          of recording left {{ s.savingTo === 'usb' ? 'on the USB drive' : 'on the node' }}, at {{ fmtBytes(s.mp3BytesPerHour) }} per hour
        </span>
      </div>

      <div
        class="mt-3 flex h-3 overflow-hidden rounded-full bg-zinc-800"
        role="img"
        :aria-label="`Disk: ${fmtBytes(s.usedBytes)} recordings, ${fmtBytes(otherUsed)} other, ${fmtBytes(s.freeBytes)} free`"
      >
        <div class="bg-amber-500" :style="{ width: pct(s.usedBytes) }" :title="`Recordings: ${fmtBytes(s.usedBytes)}`"></div>
        <div class="bg-zinc-600" :style="{ width: pct(otherUsed) }" :title="`System and other files: ${fmtBytes(otherUsed)}`"></div>
      </div>
      <div class="mt-1.5 flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-zinc-400">
        <span><span class="mr-1 inline-block h-2 w-2 rounded-full bg-amber-500"></span>Recordings {{ fmtBytes(s.usedBytes) || '0' }}</span>
        <span><span class="mr-1 inline-block h-2 w-2 rounded-full bg-zinc-600"></span>{{ s.savingTo === 'usb' ? 'Other files' : 'System and other' }} {{ fmtBytes(otherUsed) }}</span>
        <span><span class="mr-1 inline-block h-2 w-2 rounded-full bg-zinc-800 ring-1 ring-zinc-700"></span>Free {{ fmtBytes(s.freeBytes) }} of {{ fmtBytes(s.totalBytes) }}</span>
      </div>

      <div v-if="s.low" class="mt-3 rounded-lg border border-red-600/50 bg-red-500/10 px-3 py-2 text-xs text-red-200" role="alert">
        <strong>Low disk space.</strong> While a net records, it takes about {{ fmtBytes(s.wavBytesPerHour) }} an hour until it's finished. There's room
        for about {{ fmtMin(s.recordMinutesLeft) }}, less than the {{ fmtMin(s.maxMinutes) }} limit. Delete or download old recordings, or turn on
        Auto-clean.
      </div>
      <p v-else-if="s.sameDisk === false" class="mt-2 text-[11px] text-zinc-500">
        Recordings in progress use a different disk, with {{ fmtBytes(s.spoolFreeBytes) }} free (about {{ fmtMin(s.recordMinutesLeft) }} of recording).
      </p>
    </template>
    <p v-else class="text-sm text-zinc-500">Loading…</p>

    <UsbStorage :storage="storage" :recordings="recordings" @changed="emit('changed')" />

    <!-- auto-clean -->
    <div class="mt-4 border-t border-zinc-800 pt-3">
      <button type="button" class="flex w-full items-center gap-2 text-left text-sm" :aria-expanded="open" @click="open = !open">
        <span class="font-medium text-zinc-200">Auto-clean</span>
        <span class="badge" :class="autoOn ? 'bg-emerald-500/15 text-emerald-300' : 'bg-zinc-800 text-zinc-400'">{{ autoOn ? 'on' : 'off' }}</span>
        <span class="ml-auto text-zinc-500" aria-hidden="true">{{ open ? '▴' : '▾' }}</span>
      </button>
      <div v-if="open" class="mt-3 space-y-3 text-xs text-zinc-400">
        <label class="flex items-center justify-between gap-2">
          Delete recordings older than
          <select class="input w-auto py-1 text-xs" :value="rules.keepDays" @change="setRule('keepDays', $event.target.value)">
            <option :value="0">never</option>
            <option v-for="d in DAYS" :key="d" :value="d">{{ d }} days</option>
          </select>
        </label>
        <label class="flex items-center justify-between gap-2">
          Keep all recordings under
          <select class="input w-auto py-1 text-xs" :value="rules.maxGB" @change="setRule('maxGB', $event.target.value)">
            <option :value="0">no limit</option>
            <option v-for="g in SIZES" :key="g" :value="g">{{ g }} GB</option>
          </select>
        </label>
        <label class="flex items-center justify-between gap-2">
          Always keep this much disk free
          <select class="input w-auto py-1 text-xs" :value="rules.minFreeGB" @change="setRule('minFreeGB', $event.target.value)">
            <option :value="0">off</option>
            <option v-for="g in FREE" :key="g" :value="g">{{ g }} GB</option>
          </select>
        </label>
        <p class="text-[11px] leading-snug text-zinc-500">
          The oldest recordings go first. <span class="text-zinc-300">🔒 Locked recordings are never deleted</span>, and neither is one that's still
          recording. With "keep free" on, old recordings are also cleared to make room before a net starts recording.
        </p>
      </div>
    </div>
  </section>
</template>

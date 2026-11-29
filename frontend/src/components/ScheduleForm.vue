<script setup>
import { reactive, ref, computed } from 'vue';
import { live } from '../lib/live';
import { spareNodes } from '../lib/node-actions';
import { toMin, prefs, ctParts, fmtDate, tz } from '../lib/ct';
import DayPicker from './DayPicker.vue';
import TimeInput from './TimeInput.vue';

const props = defineProps({ initial: { type: Object, required: true } });
const emit = defineEmits(['save', 'cancel']);

const f = reactive(JSON.parse(JSON.stringify(props.initial)));
const autoDisconnect = ref(Boolean(f.disconnect));
if (!f.disconnect) f.disconnect = '20:00';
if (!f.date) f.date = ctParts().date;

const crosses = computed(() => autoDisconnect.value && toMin(f.disconnect) <= toMin(f.connect));
const d = computed(() => live.config?.dtmf || { connect: '*3', monitor: '*2' });

// Which of this station's nodes links: '' main, 'spare' any free recording node, or one spare node.
if (f.localNode === undefined) f.localNode = '';
const spares = computed(() => spareNodes());
const onSpare = computed(() => Boolean(f.localNode));
const needsEnd = computed(() => onSpare.value && !f.recordOnly && !autoDisconnect.value);
const valid = computed(() => /^\d{3,7}$/.test(f.node) && (f.oneTime ? Boolean(f.date) : f.days.length > 0) && !needsEnd.value);

function submit() {
  if (!valid.value) return;
  emit('save', {
    ...f,
    mode: onSpare.value ? 'monitor' : f.mode,
    disconnect: autoDisconnect.value ? f.disconnect : '',
    days: f.oneTime ? [] : f.days,
  });
}
</script>

<template>
  <form class="space-y-5" @submit.prevent="submit">
    <div class="grid gap-3 sm:grid-cols-[9rem_1fr]">
      <label class="block">
        <span class="label">Target Node</span>
        <input v-model.trim="f.node" class="input mt-1 font-mono text-lg tracking-widest" inputmode="numeric" placeholder="2000" required />
      </label>
      <label class="block">
        <span class="label">Friendly Label</span>
        <input v-model="f.label" class="input mt-1" placeholder="WIN System, Local Club Net…" maxlength="60" />
      </label>
    </div>

    <div v-if="spares.length && !f.recordOnly">
      <span class="label">Which of your nodes connects</span>
      <select v-model="f.localNode" class="input mt-1">
        <option value="">Main node {{ live.config?.localNode }} (your radio)</option>
        <option value="spare">Any free recording node (records while the main node is busy)</option>
        <option v-for="n in spares" :key="n.number" :value="n.number">{{ n.label }} · node {{ n.number }}</option>
      </select>
      <div v-if="onSpare" class="mt-1 text-xs text-zinc-500">Recording nodes only listen (monitor). They never transmit into the net.</div>
      <div v-if="needsEnd" class="mt-1 text-xs text-amber-400">Set a disconnect time below, so the recording node is freed when the net ends.</div>
    </div>

    <div v-if="!onSpare">
      <span class="label">Connection Type</span>
      <div class="mt-1 grid grid-cols-2 gap-2">
        <button
          v-for="opt in [
            { v: 'transceive', l: 'Transceive', k: d.connect, on: 'border-emerald-500 bg-emerald-500/15 text-emerald-200' },
            { v: 'monitor', l: 'Monitor Only', k: d.monitor, on: 'border-sky-500 bg-sky-500/15 text-sky-200' },
          ]"
          :key="opt.v"
          type="button"
          class="rounded-lg border px-3 py-2.5 text-left text-sm transition"
          :class="f.mode === opt.v ? opt.on : 'border-zinc-700 text-zinc-400 hover:border-zinc-500'"
          @click="f.mode = opt.v"
        >
          <div class="font-semibold">{{ opt.l }}</div>
          <div class="font-mono text-xs opacity-70">{{ opt.k }}{{ f.node || 'NODE' }}</div>
        </button>
      </div>
    </div>

    <div>
      <div class="flex items-center justify-between">
        <span class="label">Times · {{ tz.id }}</span>
        <button type="button" class="btn btn-ghost btn-xs font-mono" @click="prefs.h24 = !prefs.h24">{{ prefs.h24 ? '24-hour' : 'AM / PM' }}</button>
      </div>
      <div class="mt-2 grid gap-3">
        <div class="rounded-lg border border-zinc-800 bg-zinc-950/60 p-3">
          <div class="mb-1.5 text-xs font-semibold text-emerald-400">Connect at</div>
          <TimeInput v-model="f.connect" />
        </div>
        <div class="rounded-lg border border-zinc-800 bg-zinc-950/60 p-3" :class="!autoDisconnect && 'opacity-60'">
          <label class="mb-1.5 flex items-center gap-2 text-xs font-semibold text-red-400">
            <input v-model="autoDisconnect" type="checkbox" class="accent-amber-500" /> Disconnect at
          </label>
          <TimeInput v-if="autoDisconnect" v-model="f.disconnect" />
          <div v-else class="py-1.5 text-xs text-zinc-500">Stay connected (no automatic disconnect)</div>
          <div v-if="crosses" class="mt-1 text-[11px] text-amber-400">Ends the next day (+1)</div>
        </div>
      </div>
    </div>

    <div>
      <div class="flex items-center gap-2">
        <span class="label mr-2">Repeat</span>
        <button type="button" class="pill" :class="!f.oneTime ? 'pill-on' : 'pill-off'" @click="f.oneTime = false">Weekly</button>
        <button type="button" class="pill" :class="f.oneTime ? 'pill-on' : 'pill-off'" @click="f.oneTime = true">One time</button>
      </div>
      <div class="mt-3">
        <DayPicker v-if="!f.oneTime" v-model="f.days" />
        <div v-else class="flex items-center gap-3">
          <input v-model="f.date" type="date" class="input w-auto font-mono" />
          <span class="text-sm text-zinc-400">{{ f.date ? fmtDate(f.date) : '' }}</span>
        </div>
      </div>
    </div>

    <label class="flex items-start gap-2 rounded-lg border border-zinc-800 bg-zinc-950/60 p-3 text-sm">
      <input v-model="f.record" type="checkbox" class="mt-0.5 accent-red-500" />
      <span>
        <span class="font-semibold text-red-300">● Record this connection</span>
        <span class="block text-xs text-zinc-500">
          Records from the connect time until {{ autoDisconnect ? 'the disconnect time' : 'the 3-hour safety limit (no disconnect time set)' }}.
          Listen-only. Find it under Recordings.
        </span>
      </span>
    </label>

    <label class="flex items-center gap-3">
      <button type="button" class="switch" :class="f.enabled && 'switch-on'" role="switch" :aria-checked="f.enabled" @click="f.enabled = !f.enabled">
        <span class="switch-knob"></span>
      </button>
      <span class="text-sm">{{ f.enabled ? 'Enabled' : 'Disabled' }}</span>
    </label>

    <div class="flex justify-end gap-2 border-t border-zinc-800 pt-4">
      <button type="button" class="btn btn-ghost" @click="emit('cancel')">Cancel</button>
      <button class="btn btn-primary" :disabled="!valid">{{ f.id ? 'Save Changes' : 'Create Schedule' }}</button>
    </div>
  </form>
</template>

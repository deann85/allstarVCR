<script setup>
import { reactive, computed, ref } from 'vue';
import { prefs, ctParts, fmtDate, tz } from '../lib/ct';
import DayPicker from './DayPicker.vue';
import TimeInput from './TimeInput.vue';
import RoomBrowser from './RoomBrowser.vue';

/**
 * A digital voice schedule: at the start time hamVCR (Settings → Add-ons) follows this talkgroup,
 * room, reflector or M17 module and records it; at the end it goes back to its own setting.
 */
const props = defineProps({ initial: { type: Object, required: true } });
const emit = defineEmits(['save', 'cancel']);

const f = reactive(JSON.parse(JSON.stringify(props.initial)));
if (f.public === undefined) f.public = true;
if (!f.date) f.date = ctParts().date;

const MODES = [
  { v: 'DMR', l: 'DMR', k: 'a talkgroup' },
  { v: 'YSF', l: 'System Fusion', k: 'a room' },
  { v: 'P25', l: 'P25', k: 'a reflector' },
  { v: 'NXDN', l: 'NXDN', k: 'a reflector' },
  { v: 'DSTAR', l: 'D-STAR', k: 'a reflector module' },
  { v: 'M17', l: 'M17', k: 'a reflector module' },
];

const target = computed(() => {
  if (f.mode === 'DMR') return Number(f.tg) > 0;
  if (f.mode === 'YSF') return /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,15}$/.test(String(f.room || '').trim());
  if (f.mode === 'P25' || f.mode === 'NXDN') return Number(f.reflector) >= 1 && Number(f.reflector) <= 65535;
  if (f.mode === 'DSTAR') return /^(REF|XRF|DCS|XLX)\d{3}$/i.test(String(f.reflector || '').trim()) && /^[A-Za-z]$/.test(String(f.module || ''));
  if (f.mode === 'M17') return Boolean(String(f.host || '').trim()) && /^[A-Za-z]$/.test(String(f.module || ''));
  return false;
});
// Browse: pick from hamVCR's room lists instead of typing.
const browsing = ref(false);
const BROWSE = { DMR: 'Browse talkgroups', YSF: 'Browse rooms', P25: 'Browse reflectors', NXDN: 'Browse reflectors', DSTAR: 'Browse reflectors', M17: 'Browse reflectors' };
function pick(r) {
  let label = r.name;
  if (f.mode === 'DMR') {
    f.tg = Number(r.id);
    label = `TG ${r.id}${r.desc ? ` ${r.desc.split(' · ')[0]}` : ''}`;
  } else if (f.mode === 'YSF') f.room = r.name;
  else if (f.mode === 'P25' || f.mode === 'NXDN') f.reflector = Number(r.id);
  else if (f.mode === 'DSTAR') {
    f.reflector = r.id;
    if (!f.module) f.module = 'C';
    label = `${r.id} ${f.module}`;
  } else if (f.mode === 'M17') {
    f.host = r.host;
    f.port = r.port || 17000;
    if (!f.module) f.module = 'A';
    label = `${r.name} ${f.module}`;
  }
  if (!String(f.label || '').trim()) f.label = label.slice(0, 60);
  browsing.value = false;
}

const valid = computed(() => target.value && f.connect !== f.disconnect && (f.oneTime ? Boolean(f.date) : f.days.length > 0));

function submit() {
  if (!valid.value) return;
  const keep = { DMR: ['tg'], YSF: ['room'], P25: ['reflector'], NXDN: ['reflector'], DSTAR: ['reflector', 'module'], M17: ['host', 'port', 'module'] }[f.mode];
  const out = { ...f, days: f.oneTime ? [] : f.days };
  for (const k of ['tg', 'room', 'reflector', 'host', 'port', 'module']) if (!keep.includes(k)) delete out[k];
  emit('save', out);
}
</script>

<template>
  <form class="space-y-5" @submit.prevent="submit">
    <div>
      <span class="label">Network</span>
      <div class="mt-1 grid grid-cols-2 gap-2 sm:grid-cols-3">
        <button
          v-for="m in MODES"
          :key="m.v"
          type="button"
          class="rounded-lg border px-3 py-2 text-left text-sm transition"
          :class="f.mode === m.v ? 'border-amber-500 bg-amber-500/15 text-amber-100' : 'border-zinc-700 text-zinc-400 hover:border-zinc-500'"
          :aria-pressed="f.mode === m.v"
          @click="f.mode = m.v"
        >
          <div class="font-semibold">{{ m.l }}</div>
          <div class="text-[11px] opacity-70">{{ m.k }}</div>
        </button>
      </div>
    </div>

    <div class="grid gap-3 sm:grid-cols-2">
      <label v-if="f.mode === 'DMR'" class="block">
        <span class="label">Talkgroup</span>
        <input v-model.number="f.tg" type="number" min="1" class="input mt-1 font-mono" placeholder="31665" required />
      </label>
      <label v-if="f.mode === 'YSF'" class="block">
        <span class="label">Room</span>
        <input v-model="f.room" class="input mt-1 font-mono" placeholder="US-America-Link" maxlength="16" required />
      </label>
      <label v-if="f.mode === 'P25' || f.mode === 'NXDN'" class="block">
        <span class="label">Reflector number</span>
        <input v-model.number="f.reflector" type="number" min="1" max="65535" class="input mt-1 font-mono" :placeholder="f.mode === 'P25' ? '10200' : '65000'" required />
      </label>
      <div v-if="f.mode === 'DSTAR'" class="grid grid-cols-[1fr_6rem] gap-3">
        <label class="block">
          <span class="label">Reflector</span>
          <input v-model="f.reflector" class="input mt-1 font-mono uppercase" placeholder="XLX307" maxlength="6" required />
        </label>
        <label class="block">
          <span class="label">Module</span>
          <input v-model="f.module" class="input mt-1 font-mono uppercase" maxlength="1" placeholder="C" required />
        </label>
      </div>
      <template v-if="f.mode === 'M17'">
        <label class="block">
          <span class="label">Reflector address</span>
          <input v-model="f.host" class="input mt-1 font-mono" placeholder="m17.example.net" required />
        </label>
        <div class="grid grid-cols-2 gap-3">
          <label class="block">
            <span class="label">Module</span>
            <input v-model="f.module" class="input mt-1 font-mono uppercase" maxlength="1" placeholder="A" required />
          </label>
          <label class="block">
            <span class="label">Port</span>
            <input v-model.number="f.port" type="number" min="1" max="65535" class="input mt-1 font-mono" placeholder="17000" />
          </label>
        </div>
      </template>
      <label class="block" :class="f.mode === 'M17' && 'sm:col-span-2'">
        <span class="label">Friendly Label</span>
        <input v-model="f.label" class="input mt-1" placeholder="Tuesday night net" maxlength="60" />
      </label>
    </div>
    <div class="-mt-2">
      <button v-if="!browsing" type="button" class="btn btn-ghost btn-xs" @click="browsing = true">{{ BROWSE[f.mode] }}</button>
      <RoomBrowser v-else :mode="f.mode" @pick="pick" @close="browsing = false" />
    </div>
    <p v-if="f.mode === 'DMR'" class="text-xs text-zinc-500">Uses the DMR server and login set up in hamVCR; only the talkgroup changes.</p>
    <p v-if="f.mode === 'DSTAR'" class="text-xs text-zinc-500">REF reflectors need a call sign registered with a D-STAR gateway; XRF, DCS and XLX take anyone. A USB AMBE stick in hamVCR gives the cleanest audio.</p>

    <div>
      <div class="flex items-center justify-between">
        <span class="label">Time · {{ tz.id }}</span>
        <button type="button" class="btn btn-ghost btn-xs font-mono" @click="prefs.h24 = !prefs.h24">{{ prefs.h24 ? '24-hour' : 'AM / PM' }}</button>
      </div>
      <div class="mt-2 grid gap-3">
        <div class="rounded-lg border border-zinc-800 bg-zinc-950/60 p-3">
          <div class="mb-1.5 text-xs font-semibold text-amber-400">Start recording</div>
          <TimeInput v-model="f.connect" />
        </div>
        <div class="rounded-lg border border-zinc-800 bg-zinc-950/60 p-3">
          <div class="mb-1.5 text-xs font-semibold text-amber-400">Stop, back to hamVCR's own setting</div>
          <TimeInput v-model="f.disconnect" />
        </div>
      </div>
      <p v-if="f.connect === f.disconnect" class="mt-1 text-xs text-warn-400">The end must differ from the start.</p>
    </div>

    <div>
      <div class="flex items-center gap-2">
        <span class="label mr-2">Days</span>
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

    <p class="text-xs text-zinc-500">
      hamVCR has one receiver: while this runs it records only this network. Two schedules at the same time: the one that starts last wins.
    </p>

    <label class="flex items-center gap-3">
      <button type="button" class="switch" :class="f.public && 'switch-on'" role="switch" :aria-checked="f.public" @click="f.public = !f.public">
        <span class="switch-knob"></span>
      </button>
      <span class="text-sm">Show it on the public widget and the TV station's guide <span class="text-zinc-500">(it is always on the Calendar)</span></span>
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

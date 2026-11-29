<script setup>
import { reactive, ref, computed } from 'vue';
import { CATEGORIES } from '../lib/categories';
import { fromMin, toMin, fmtTime, prefs, tz } from '../lib/ct';
import DayPicker from './DayPicker.vue';
import TimeInput from './TimeInput.vue';

const props = defineProps({ initial: { type: Object, required: true } });
const emit = defineEmits(['save', 'remove', 'cancel']);

const f = reactive(JSON.parse(JSON.stringify(props.initial)));
const confirmDel = ref(false);
const DURATIONS = [30, 45, 60, 90, 120];
const ends = computed(() => fromMin(toMin(f.start) + Number(f.duration || 0)));
const crosses = computed(() => toMin(f.start) + Number(f.duration || 0) > 1440);
const datesBased = computed(() => f.dates?.length > 0);
const valid = computed(
  () => f.name?.trim() && /^\d{3,7}$/.test(f.node) && (f.days.length || datesBased.value) && f.duration >= 5 && f.duration <= 720
);

function del() {
  if (!confirmDel.value) {
    confirmDel.value = true;
    return;
  }
  emit('remove', f.id);
}
</script>

<template>
  <form class="space-y-4" @submit.prevent="valid && emit('save', { ...f, duration: Number(f.duration) })">
    <div v-if="f.source === 'qso1'" class="rounded-md border border-violet-700/60 bg-violet-950/40 px-3 py-2 text-xs text-violet-200">
      Synced from QSO1. If you save changes, your version is kept and this net stops updating from QSO1.
    </div>
    <label class="block">
      <span class="label">Net Name</span>
      <input v-model="f.name" class="input mt-1" placeholder="Tuesday Night Tech Net" maxlength="80" required />
    </label>

    <div class="grid gap-3 sm:grid-cols-3">
      <label class="block">
        <span class="label">Node #</span>
        <input v-model.trim="f.node" class="input mt-1 font-mono tracking-wider" inputmode="numeric" placeholder="2000" required />
      </label>
      <label class="block">
        <span class="label">Hub / Repeater Name</span>
        <input v-model="f.hub" class="input mt-1" placeholder="WIN System" maxlength="60" />
      </label>
      <label class="block">
        <span class="label">Hub Callsign</span>
        <input v-model="f.hubCallsign" class="input mt-1 font-mono uppercase" placeholder="W5ABC" maxlength="20" />
      </label>
    </div>

    <div class="grid gap-3 sm:grid-cols-2">
      <label class="block">
        <span class="label">Net Control (NCS)</span>
        <input v-model="f.netControl" class="input mt-1 font-mono uppercase" placeholder="K5XYZ" maxlength="40" />
      </label>
      <label class="block">
        <span class="label">Category</span>
        <select v-model="f.category" class="input mt-1">
          <option v-for="(c, id) in CATEGORIES" :key="id" :value="id">{{ c.label }}</option>
        </select>
      </label>
    </div>

    <div v-if="datesBased">
      <span class="label">Schedule</span>
      <div class="mt-1 text-sm text-zinc-300">{{ f.recurrenceLabel || 'Specific dates' }}</div>
      <div class="mt-1 flex flex-wrap gap-1">
        <span v-for="d in f.dates" :key="d" class="badge bg-zinc-800 py-1 text-zinc-300">{{ d }}</span>
      </div>
    </div>
    <div v-else>
      <span class="label">Days</span>
      <div class="mt-1"><DayPicker v-model="f.days" /></div>
    </div>

    <div class="grid gap-3 sm:grid-cols-2">
      <div>
        <span class="label">Start ({{ tz.abbr }})</span>
        <div class="mt-1"><TimeInput v-model="f.start" /></div>
      </div>
      <div>
        <span class="label">Duration (minutes)</span>
        <div class="mt-1 flex flex-wrap items-center gap-1.5">
          <button
            v-for="d in DURATIONS"
            :key="d"
            type="button"
            class="pill px-2.5"
            :class="Number(f.duration) === d ? 'pill-on' : 'pill-off'"
            @click="f.duration = d"
          >
            {{ d }}
          </button>
          <input v-model.number="f.duration" type="number" min="5" max="720" step="5" class="input w-20 py-1 font-mono" aria-label="Custom duration" />
        </div>
        <div class="mt-1 text-xs text-zinc-500">
          Ends {{ fmtTime(ends, prefs.h24) }} {{ tz.abbr }}<span v-if="crosses" class="text-amber-400"> (next day)</span>
        </div>
      </div>
    </div>

    <label class="block">
      <span class="label">Website</span>
      <input v-model.trim="f.website" class="input mt-1" type="url" placeholder="https://…" maxlength="200" />
    </label>

    <label class="block">
      <span class="label">Description</span>
      <textarea v-model="f.description" rows="3" class="input mt-1" maxlength="600" placeholder="Check-in format, topics, website…"></textarea>
    </label>

    <div class="flex items-center gap-2 border-t border-zinc-800 pt-4">
      <button v-if="f.id" type="button" class="btn btn-xs" :class="confirmDel ? 'btn-danger' : 'hover:border-red-700'" @click="del">
        {{ confirmDel ? 'Click again to delete' : 'Delete net' }}
      </button>
      <div class="flex-1"></div>
      <button type="button" class="btn btn-ghost" @click="emit('cancel')">Cancel</button>
      <button class="btn btn-primary" :disabled="!valid">{{ f.id ? 'Save Net' : 'Add Net' }}</button>
    </div>
  </form>
</template>

<script setup>
import { reactive, ref, computed } from 'vue';
import { live } from '../lib/live';
import { toMin, prefs, ctParts, fmtDate, fmtTime, tz } from '../lib/ct';
import DayPicker from './DayPicker.vue';
import TimeInput from './TimeInput.vue';

/** Plays a library announcement at set times (weekly or once, optionally repeating). */
const props = defineProps({ initial: { type: Object, required: true }, announcements: { type: Array, required: true } });
const emit = defineEmits(['save', 'cancel']);

const f = reactive(JSON.parse(JSON.stringify(props.initial)));
if (!f.date) f.date = ctParts().date;
if (f.localNode === undefined) f.localNode = '';
const repeat = ref(Boolean(f.repeatEvery));
if (!f.repeatEvery) f.repeatEvery = 15;
if (!f.repeatUntil) f.repeatUntil = '21:00';

const nodes = computed(() => live.config?.nodes || []);
const plays = computed(() => {
  if (!repeat.value) return 1;
  const a = toMin(f.time);
  const b = toMin(f.repeatUntil);
  return b > a ? Math.floor((b - a) / Number(f.repeatEvery)) + 1 : 0;
});
const valid = computed(() => Boolean(f.announcementId) && (f.oneTime ? Boolean(f.date) : f.days.length > 0) && (!repeat.value || plays.value > 0));
const chosen = computed(() => props.announcements.find((a) => a.id === f.announcementId));

function submit() {
  if (!valid.value) return;
  emit('save', {
    ...f,
    label: f.label || chosen.value?.title || 'Announcement',
    repeatEvery: repeat.value ? Number(f.repeatEvery) : 0,
    repeatUntil: repeat.value ? f.repeatUntil : '',
    days: f.oneTime ? [] : f.days,
  });
}
</script>

<template>
  <form class="space-y-5" @submit.prevent="submit">
    <div v-if="!announcements.length" class="rounded-lg border border-amber-600/40 bg-amber-500/10 p-3 text-sm text-amber-200">
      Your announcement library is empty. Create one on the
      <router-link to="/settings/announcements" class="underline">Settings → Announcements</router-link> first.
    </div>

    <div class="grid gap-3 sm:grid-cols-2">
      <label class="block">
        <span class="label">Announcement</span>
        <select v-model="f.announcementId" class="input mt-1" required>
          <option value="" disabled>Choose…</option>
          <option v-for="a in announcements" :key="a.id" :value="a.id">{{ a.title }} ({{ Math.round(a.durationSec) }}s)</option>
        </select>
      </label>
      <label class="block">
        <span class="label">Friendly Label</span>
        <input v-model="f.label" class="input mt-1" :placeholder="chosen?.title || 'Hourly station ID'" maxlength="60" />
      </label>
    </div>

    <div class="grid gap-3" :class="nodes.length > 1 && 'sm:grid-cols-[14rem_1fr]'">
      <label v-if="nodes.length > 1" class="block">
        <span class="label">Played by</span>
        <select v-model="f.localNode" class="input mt-1">
          <option value="">Main node {{ live.config?.localNode }}</option>
          <option v-for="n in nodes.filter((x) => String(x.number) !== String(live.config?.localNode))" :key="n.number" :value="n.number">{{ n.label ? `${n.label} · ` : '' }}{{ n.number }}</option>
        </select>
      </label>
      <div>
        <span class="label">Who hears it</span>
        <div class="mt-1 grid grid-cols-2 gap-2">
          <button
            v-for="opt in [
              { v: 'local', l: 'This node only', k: 'localplay: your own transmitter' },
              { v: 'global', l: 'Node and its links', k: 'playback: every connected node too' },
            ]"
            :key="opt.v"
            type="button"
            class="rounded-lg border px-3 py-2 text-left text-sm transition"
            :class="f.mode === opt.v ? 'border-amber-500 bg-amber-500/15 text-amber-100' : 'border-zinc-700 text-zinc-400 hover:border-zinc-500'"
            @click="f.mode = opt.v"
          >
            <div class="font-semibold">{{ opt.l }}</div>
            <div class="text-[11px] opacity-70">{{ opt.k }}</div>
          </button>
        </div>
      </div>
    </div>
    <p v-if="f.mode === 'global'" class="-mt-3 text-xs text-amber-400">Everyone on the linked nodes hears it too. On a big hub or network, only do this with the owner's blessing.</p>

    <div>
      <div class="flex items-center justify-between">
        <span class="label">Time · {{ tz.id }}</span>
        <button type="button" class="btn btn-ghost btn-xs font-mono" @click="prefs.h24 = !prefs.h24">{{ prefs.h24 ? '24-hour' : 'AM / PM' }}</button>
      </div>
      <div class="mt-2 grid gap-3">
        <div class="rounded-lg border border-zinc-800 bg-zinc-950/60 p-3">
          <div class="mb-1.5 text-xs font-semibold text-amber-400">{{ repeat ? 'First play at' : 'Play at' }}</div>
          <TimeInput v-model="f.time" />
        </div>
        <div class="rounded-lg border border-zinc-800 bg-zinc-950/60 p-3" :class="!repeat && 'opacity-60'">
          <label class="mb-1.5 flex items-center gap-2 text-xs font-semibold text-amber-400">
            <input v-model="repeat" type="checkbox" class="accent-amber-500" /> Repeat
          </label>
          <div v-if="repeat" class="flex flex-wrap items-center gap-3 text-sm">
            <span>every</span>
            <select v-model.number="f.repeatEvery" class="input w-auto">
              <option v-for="m in [5, 10, 15, 20, 30, 45, 60, 90, 120, 180, 240]" :key="m" :value="m">{{ m < 60 ? `${m} minutes` : `${m / 60} hour${m === 60 ? '' : 's'}` }}</option>
            </select>
            <span>until</span>
            <TimeInput v-model="f.repeatUntil" />
          </div>
          <div v-else class="py-1.5 text-xs text-zinc-500">Plays once at that time</div>
          <div v-if="repeat" class="mt-1 text-[11px]" :class="plays ? 'text-zinc-500' : 'text-amber-400'">
            {{ plays ? `${plays} plays: ${fmtTime(f.time, prefs.h24)} to ${fmtTime(f.repeatUntil, prefs.h24)}` : 'The end must be later the same day than the first play' }}
          </div>
        </div>
      </div>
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
      It waits for the channel to be quiet before playing, so it never cuts into a conversation (Settings → Scheduled announcements).
    </p>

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

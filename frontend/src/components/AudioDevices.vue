<script setup>
/**
 * Top bar: which speaker Listen plays on and which microphone Talk uses, in this browser
 * (lib/audio-devices.js). Opens as a small panel under the button.
 *
 * With a speakerphone's PTT button paired (lib/ptt-button.js) this is also the speakerphone's on switch:
 * one click turns Listen and Talk on, because the button can only key the transmitter while Talk is on.
 * The panel still opens, to show that it is on, to turn it off, and to change the devices.
 */
import { ref, onMounted, onUnmounted } from 'vue';
import { devices, refreshDevices, allowNames, setOutput, setInput } from '../lib/audio-devices';
import { talk, armTalk, disarmTalk } from '../lib/talk';
import { listen } from '../lib/listen';
import { live } from '../lib/live';
import { ptt } from '../lib/ptt-button';

const open = ref(false);
const root = ref(null);
const asking = ref(false);

const starting = ref(false);
/** Listen and Talk on together. Called straight from a click: the browser only opens the microphone then. */
async function speakerphoneOn() {
  starting.value = true;
  await armTalk();
  starting.value = false;
}
async function toggle() {
  open.value = !open.value;
  if (!open.value) return;
  // a paired speakerphone: opening this turns it on (its button does nothing until Talk is on)
  if (ptt.map && !talk.armed && live.status?.amiConnected) speakerphoneOn();
  await refreshDevices();
}
async function names() {
  asking.value = true;
  await allowNames();
  asking.value = false;
}
const away = (e) => open.value && root.value && !root.value.contains(e.target) && (open.value = false);
const esc = (e) => e.key === 'Escape' && (open.value = false);
onMounted(() => {
  document.addEventListener('pointerdown', away);
  document.addEventListener('keydown', esc);
});
onUnmounted(() => {
  document.removeEventListener('pointerdown', away);
  document.removeEventListener('keydown', esc);
});
</script>

<template>
  <div v-if="devices.canList" ref="root" class="relative">
    <button
      class="btn btn-ghost btn-xs"
      :class="talk.armed && ptt.map ? 'text-emerald-300' : ''"
      :aria-expanded="open"
      aria-haspopup="dialog"
      :title="ptt.map ? (talk.armed ? 'Speakerphone is on' : 'Speakerphone: turn Listen and Talk on, so its button can transmit') : 'Audio devices: the speaker Listen plays on and the microphone Talk uses'"
      aria-label="Audio devices"
      @click="toggle"
    >
      🎧
    </button>
    <div v-if="open" role="dialog" aria-label="Audio devices" class="absolute right-0 z-50 mt-2 w-80 space-y-3 rounded-lg border border-zinc-700 bg-zinc-900 p-3 text-left text-sm shadow-xl">
      <div class="rounded-md border p-2" :class="talk.armed ? 'border-emerald-500/40 bg-emerald-500/10' : 'border-zinc-800 bg-zinc-950/60'" role="status">
        <template v-if="talk.armed">
          <div class="font-semibold text-emerald-200">{{ ptt.map ? 'Speakerphone is on' : 'Listen and Talk are on' }}</div>
          <div class="mt-0.5 text-xs text-zinc-300">
            {{ ptt.map ? (ptt.map.mode === 'toggle' ? 'Press its button to talk, press again to stop.' : 'Hold its button to talk.') : 'Hold the space bar or the on-screen button to talk.' }}
          </div>
          <button class="btn btn-xs mt-2" @click="disarmTalk()">Turn Talk off</button>
        </template>
        <template v-else>
          <div class="text-xs text-zinc-300">
            {{ ptt.map ? 'The speakerphone\'s button only transmits while Talk is on.' : 'Turn Listen and Talk on together to use a speakerphone or headset.' }}
          </div>
          <button class="btn btn-primary btn-xs mt-2" :disabled="starting || !live.status?.amiConnected" @click="speakerphoneOn">
            {{ starting ? 'Starting…' : ptt.map ? 'Turn the speakerphone on' : 'Turn Listen and Talk on' }}
          </button>
          <div v-if="talk.error" class="mt-1 text-xs text-red-300">{{ talk.error }}</div>
        </template>
        <div v-if="talk.armed && !listen.on" class="mt-1 text-xs text-amber-300">Listen is off: you won't hear the node.</div>
      </div>
      <label class="block">
        <span class="label">🔊 Listen plays on</span>
        <select class="input mt-1" :value="devices.output" :disabled="!devices.canPickOutput" @change="setOutput($event.target.value)">
          <option value="">Computer's default speaker</option>
          <option v-for="d in devices.outputs" :key="d.id" :value="d.id">{{ d.label }}</option>
          <option v-if="devices.output && !devices.outputs.some((d) => d.id === devices.output)" :value="devices.output">Unplugged device (default for now)</option>
        </select>
        <span v-if="!devices.canPickOutput" class="mt-1 block text-xs text-zinc-500">This browser always uses the computer's own setting. Chrome and Edge can pick a speaker here.</span>
        <span v-else class="mt-1 block text-xs text-zinc-500">Changes right away, also while listening.</span>
      </label>
      <label class="block">
        <span class="label">🎙 Talk uses</span>
        <select class="input mt-1" :value="devices.input" @change="setInput($event.target.value)">
          <option value="">Computer's default microphone</option>
          <option v-for="d in devices.inputs" :key="d.id" :value="d.id">{{ d.label }}</option>
          <option v-if="devices.input && !devices.inputs.some((d) => d.id === devices.input)" :value="devices.input">Unplugged device (default for now)</option>
        </select>
        <span class="mt-1 block text-xs text-zinc-500">
          {{ talk.armed ? 'Takes effect the next time you turn Talk on.' : 'Also used to record announcements.' }}
        </span>
      </label>
      <div v-if="!devices.named" class="rounded-md border border-zinc-800 bg-zinc-950/60 p-2 text-xs text-zinc-400">
        The browser shows the devices' names once this page may use a microphone.
        <button class="btn btn-xs mt-1" :disabled="asking" @click="names">Show the names</button>
      </div>
      <RouterLink to="/settings/ptt" class="btn btn-xs w-full" @click="open = false">Speakerphone &amp; PTT button…</RouterLink>
      <p class="text-[11px] text-zinc-500">Remembered in this browser only: each computer or phone keeps its own.</p>
    </div>
  </div>
</template>

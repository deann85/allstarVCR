<script setup>
/**
 * Top bar: which speaker Listen plays on and which microphone Talk uses, in this browser
 * (lib/audio-devices.js). Opens as a small panel under the button.
 */
import { ref, onMounted, onUnmounted } from 'vue';
import { devices, refreshDevices, allowNames, setOutput, setInput } from '../lib/audio-devices';
import { talk } from '../lib/talk';

const open = ref(false);
const root = ref(null);
const asking = ref(false);

async function toggle() {
  open.value = !open.value;
  if (open.value) await refreshDevices();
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
      :aria-expanded="open"
      aria-haspopup="dialog"
      title="Audio devices: the speaker Listen plays on and the microphone Talk uses"
      aria-label="Audio devices"
      @click="toggle"
    >
      🎧
    </button>
    <div v-if="open" role="dialog" aria-label="Audio devices" class="absolute right-0 z-50 mt-2 w-80 space-y-3 rounded-lg border border-zinc-700 bg-zinc-900 p-3 text-left text-sm shadow-xl">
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

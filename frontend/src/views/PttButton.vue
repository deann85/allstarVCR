<script setup>
/**
 * Speakerphone & PTT button: send Listen and Talk through a Bluetooth / USB speakerphone, and pair its
 * PTT button by pressing it (lib/ptt-button.js). Everything here is remembered in this browser only.
 */
import { computed, onMounted, onUnmounted } from 'vue';
import { devices, refreshDevices, allowNames, setOutput, setInput } from '../lib/audio-devices';
import { talk, armTalk } from '../lib/talk';
import { ptt, startPairing, stopPairing, confirmPairing, setMode, forgetButton, connectHid, connectSerial, canHold, useProfile, renameProfile, deleteProfile, useOtherPort } from '../lib/ptt-button';
import { PTT_REFERENCE } from '../lib/known-ptt-devices';

onMounted(refreshDevices);
onUnmounted(() => ptt.pairing && stopPairing());

// a speaker and a microphone with the same name are almost always one speakerphone
const pairs = computed(() =>
  devices.outputs
    .map((o) => ({ out: o, inp: devices.inputs.find((i) => i.label === o.label || stripRole(i.label) === stripRole(o.label)) }))
    .filter((p) => p.inp && !/default|communications/i.test(p.out.label))
);
function stripRole(l) {
  return String(l || '')
    .replace(/\b(speaker|speakers|headphones|microphone|mic|hands-?free|headset|stereo|output|input)\b/gi, '')
    .replace(/[()\s-]+/g, ' ')
    .trim()
    .toLowerCase();
}
const usingBoth = (p) => devices.output === p.out.id && devices.input === p.inp.id;
function useBoth(p) {
  setOutput(p.out.id, { pair: false });
  setInput(p.inp.id, { pair: false });
}

const c = computed(() => ptt.candidate);
const holdPossible = computed(() => c.value && canHold(c.value));
const modeWords = (m) => (m === 'toggle' ? 'Press once to talk, press again to stop' : 'Hold to talk, let go to stop');
const kindWords = { key: 'a key', media: 'a media button', hid: 'a HID report', serial: 'a Bluetooth serial message' };

// a recognised ham-radio mic (lib/known-ptt-devices.js): tip while pairing + recommended talk mode
const reco = computed(() => ptt.recognized);
const channelWords = { 'ble-hid': 'Bluetooth-LE button', serial: 'Bluetooth serial mic', media: 'media-key button', hfp: 'phone-call (hands-free) button', key: 'keyboard-style button' };

// speakerphone profiles (lib/ptt-profiles.js)
const profiles = computed(() => ptt.prof.list);
const active = computed(() => ptt.prof.list.find((p) => p.id === ptt.prof.active) || null);
function rename(p, e) {
  e.target.value = renameProfile(p.id, e.target.value); // an empty name keeps the old one
}
function del(p) {
  if (window.confirm(`Delete the speakerphone "${p.name}"? Its button, speaker and microphone settings are forgotten.`)) deleteProfile(p.id);
}
const summary = (p) => [p.button.label, p.button.mode === 'toggle' ? 'press on / press off' : 'hold to talk', p.output.label && `🔊 ${p.output.label}`].filter(Boolean).join(' · ');
const pairingFor = computed(() => ptt.prof.list.find((p) => p.id === ptt.pairTarget) || null);
</script>

<template>
  <div class="space-y-4">
    <section class="panel p-4">
      <div class="panel-title">Speakerphone &amp; PTT button</div>
      <p class="text-sm text-zinc-400">
        Talk through a Bluetooth or USB speakerphone: the node is heard on it, your voice is picked up by it, and its button keys the transmitter. Pair the speakerphone with
        this computer or phone first (its own Bluetooth settings), then set it up here. Set up as many speakerphones as you like, each with a name you can change: they are saved on the node. A browser still asks once per computer
        for permission to use a USB device or COM port.
      </p>
    </section>

    <!-- speakerphone profiles -->
    <section v-if="profiles.length" class="panel p-4" aria-labelledby="sp-title">
      <div id="sp-title" class="panel-title">Your speakerphones</div>
      <p class="mb-3 text-xs text-zinc-500">
        Each one keeps its own PTT button, talk mode, speaker and microphone{{ ptt.serial.supported ? ', and the port its button comes in on' : '' }}. Saved on the node automatically, so every
        computer you open this dashboard on has them; which one is in use is chosen on each computer. Click a name to rename it.
      </p>
      <p class="mb-2 text-xs" :class="ptt.onNode === 'offline' ? 'text-amber-300' : 'text-zinc-500'" role="status" data-node-state>
        {{ { saved: '✓ Saved on the node', saving: 'Saving on the node…', offline: 'Not saved on the node yet (it can\'t be reached): kept in this browser and tried again', checking: '' }[ptt.onNode] }}
      </p>
      <ul class="space-y-2">
        <li
          v-for="p in profiles"
          :key="p.id"
          class="flex flex-wrap items-center gap-2 rounded-md border p-2"
          :class="p.id === ptt.prof.active ? 'border-emerald-500/40 bg-emerald-500/5' : 'border-zinc-800'"
          :data-profile="p.id"
        >
          <span class="w-5 text-center text-emerald-300" aria-hidden="true">{{ p.id === ptt.prof.active ? '●' : '' }}</span>
          <div class="min-w-0 flex-1">
            <input
              class="input input-name w-full max-w-xs bg-transparent font-semibold"
              :value="p.name"
              maxlength="40"
              :aria-label="`Name of the speakerphone ${p.name}`"
              @change="rename(p, $event)"
              @keydown.enter="$event.target.blur()"
            />
            <div class="mt-0.5 truncate text-xs text-zinc-400">{{ summary(p) }}</div>
          </div>
          <span v-if="p.id === ptt.prof.active" class="text-xs text-emerald-300">In use</span>
          <button v-else class="btn btn-xs" @click="useProfile(p.id)">Use</button>
          <button class="btn btn-ghost btn-xs" :aria-label="`Delete ${p.name}`" @click="del(p)">Delete</button>
        </li>
      </ul>
      <button class="btn btn-xs mt-3" :disabled="ptt.pairing" @click="startPairing()">+ Add another speakerphone</button>
    </section>

    <!-- 1. audio -->
    <section class="panel p-4">
      <div class="panel-title">1 · Sound through the speakerphone<span v-if="active" class="ml-1 font-normal normal-case text-zinc-400">({{ active.name }})</span></div>
      <div v-if="!devices.named" class="mb-3 rounded-md border border-zinc-800 bg-zinc-950/60 p-2 text-sm text-zinc-400">
        The browser shows the devices' names once this page may use a microphone.
        <button class="btn btn-xs ml-1" @click="allowNames">Show the names</button>
      </div>
      <div v-if="pairs.length" class="mb-3 flex flex-wrap gap-2">
        <button v-for="p in pairs" :key="p.out.id" class="btn btn-xs" :class="usingBoth(p) ? 'btn-primary' : ''" :aria-pressed="usingBoth(p)" @click="useBoth(p)">
          {{ usingBoth(p) ? '✓ ' : '' }}Use {{ p.out.label }} for both
        </button>
      </div>
      <div class="grid gap-3 sm:grid-cols-2">
        <label class="flex flex-col gap-1 text-sm">
          <span class="label">🔊 Listen plays on</span>
          <select class="input" :value="devices.output" :disabled="!devices.canPickOutput" @change="setOutput($event.target.value)">
            <option value="">Computer's default speaker</option>
            <option v-for="d in devices.outputs" :key="d.id" :value="d.id">{{ d.label }}</option>
          </select>
          <span v-if="!devices.canPickOutput" class="text-xs text-amber-300">
            This browser can't pick a speaker (Safari, Firefox, and all browsers on iPhone and iPad). Make the speakerphone the computer's or phone's sound output in its own settings instead.
          </span>
        </label>
        <label class="flex flex-col gap-1 text-sm">
          <span class="label">🎙 Talk uses</span>
          <select class="input" :value="devices.input" @change="setInput($event.target.value)">
            <option value="">Computer's default microphone</option>
            <option v-for="d in devices.inputs" :key="d.id" :value="d.id">{{ d.label }}</option>
          </select>
          <span class="text-xs text-zinc-500">{{ talk.armed ? 'Takes effect the next time you turn Talk on.' : 'Used the next time you turn Talk on.' }}</span>
        </label>
      </div>
      <p class="mt-2 text-xs text-zinc-500">
        Bluetooth: when the microphone is in use, most speakerphones switch to "hands-free" sound, which is narrower. That's normal for Bluetooth and fine for a repeater.
      </p>
    </section>

    <!-- 2. PTT button -->
    <section class="panel p-4">
      <div class="panel-title">2 · PTT button<span v-if="active && !ptt.pairing" class="ml-1 font-normal normal-case text-zinc-400">({{ active.name }})</span></div>

      <div v-if="ptt.map && !ptt.pairing" class="space-y-3">
        <div class="flex flex-wrap items-center gap-3">
          <span class="h-4 w-4 rounded-full border-2" :class="ptt.down ? 'border-red-300 bg-red-500' : 'border-zinc-600 bg-zinc-800'" aria-hidden="true"></span>
          <div class="text-sm">
            <div class="font-semibold">{{ ptt.map.label }}</div>
            <div class="text-xs text-zinc-400" role="status">
              {{ ptt.down ? 'Pressed' : 'Not pressed' }} · press it to test{{ talk.armed ? ' (Talk is on: this transmits)' : ' (Talk is off: nothing is sent)' }}
            </div>
          </div>
        </div>
        <div v-if="!talk.armed" class="rounded-md border border-amber-500/30 bg-amber-500/10 p-2 text-sm text-amber-100">
          The button only transmits while Talk is on.
          <button class="btn btn-primary btn-xs ml-1" @click="armTalk()">Turn the speakerphone on</button>
          <span class="mt-1 block text-xs text-zinc-300">Later, the 🎧 button at the top does the same in one click.</span>
          <span v-if="talk.error" class="mt-1 block text-xs text-red-300">{{ talk.error }}</span>
        </div>
        <fieldset class="space-y-1 text-sm">
          <legend class="label mb-1">How it talks</legend>
          <label class="flex items-center gap-2" :class="!canHold(ptt.map) && 'opacity-50'">
            <input type="radio" name="pttmode" value="hold" :checked="ptt.map.mode === 'hold'" :disabled="!canHold(ptt.map)" @change="setMode('hold')" />
            {{ modeWords('hold') }}
          </label>
          <label class="flex items-center gap-2">
            <input type="radio" name="pttmode" value="toggle" :checked="ptt.map.mode === 'toggle'" @change="setMode('toggle')" />
            {{ modeWords('toggle') }}
          </label>
          <p v-if="!canHold(ptt.map)" class="text-xs text-zinc-500">This button only sends a tap (no "let go"), so it can only start and stop.</p>
        </fieldset>
        <p v-if="ptt.map.kind === 'hid' && !ptt.hid.device" class="text-xs text-amber-300">
          {{ ptt.map.product || 'The device' }} isn't connected to this page right now.
          <button class="btn btn-xs ml-1" @click="connectHid">Connect it</button>
        </p>
        <p v-if="ptt.map.kind === 'serial' && !ptt.serial.open" class="text-xs text-amber-300">
          The speaker mic's serial link isn't open right now (is the mic switched on?). It is tried again every few seconds.
          <button class="btn btn-xs ml-1" @click="connectSerial">Pick its port again</button>
        </p>
        <p v-if="ptt.map.kind === 'serial' && ptt.serial.open" class="text-xs text-zinc-400" data-port-line>
          Listening on allowed port {{ ptt.serial.index + 1 }} of {{ ptt.serial.count }}{{ active?.port ? ' (remembered for this speakerphone)' : '' }}.
          <template v-if="ptt.serial.count > 1">
            Button not working after a restart? The mic has two ports:
            <button class="btn btn-xs ml-1" @click="useOtherPort">Use the other port</button>
          </template>
        </p>
        <p v-if="ptt.map.kind === 'media'" class="text-xs text-zinc-500">Media buttons only reach the page while it is playing sound: turn Talk on (it turns Listen on too).</p>
        <div class="flex flex-wrap gap-2">
          <button class="btn btn-xs" @click="startPairing(ptt.prof.active)">Pair a different button</button>
          <button class="btn btn-ghost btn-xs" @click="active ? del(active) : forgetButton()">Delete this speakerphone</button>
        </div>
      </div>

      <div v-else-if="!ptt.pairing" class="space-y-2 text-sm">
        <p class="text-zinc-400">
          Speakerphone buttons reach the browser in different ways (a media key, a call button, or a raw USB/Bluetooth report), so press yours once and allstarVCR learns which it is.
        </p>
        <p v-if="profiles.length" class="text-zinc-400">Or pick one of your speakerphones above.</p>
        <button class="btn btn-primary btn-xs" @click="startPairing()">Pair the PTT button</button>
      </div>

      <!-- pairing -->
      <div v-else class="space-y-3" role="region" aria-label="Pairing the PTT button">
        <p class="text-xs text-zinc-400">{{ pairingFor ? `New button for "${pairingFor.name}".` : 'This makes a new speakerphone: you can rename it afterwards.' }}</p>
        <!-- a known ham-radio mic was spotted by name -->
        <div
          v-if="reco"
          class="rounded-md border p-3 text-sm"
          :class="reco.works === false ? 'border-red-500/40 bg-red-500/10 text-red-100' : 'border-sky-500/40 bg-sky-500/10 text-sky-100'"
          role="status"
          data-reco
        >
          <div class="font-semibold">{{ reco.works === false ? '⚠ ' : '✓ ' }}Looks like a {{ reco.name }} ({{ channelWords[reco.channel] || reco.channel }}).</div>
          <div class="mt-1 text-xs text-zinc-200">{{ reco.tip }}</div>
          <div v-if="reco.works !== false" class="mt-1 text-xs text-zinc-300">Recommended: {{ modeWords(reco.mode) }}.</div>
        </div>
        <div v-if="!c" class="flex items-center gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 p-3 text-sm text-amber-100" role="status">
          <span class="h-2 w-2 animate-pulse rounded-full bg-amber-400"></span>
          Press the PTT button on the speakerphone now… ({{ ptt.pairLeft }} s)
        </div>
        <div v-else class="space-y-2 rounded-md border border-emerald-500/30 bg-emerald-500/10 p-3 text-sm" role="status">
          <div>
            Heard <b>{{ c.label }}</b> ({{ kindWords[c.kind] }}){{ c.presses > 1 ? `, ${c.presses} times` : '' }}.
          </div>
          <div class="text-xs text-zinc-300">
            {{ c.presses > 1 ? 'Same button again: that looks right.' : 'Press it once more to be sure, or confirm below.' }}
            <template v-if="c.kind !== 'media'"> {{ holdPossible ? 'It reports when you let go, so hold-to-talk works.' : c.released ? 'It only sends a quick tap.' : '' }}</template>
          </div>
          <div class="flex flex-wrap gap-2">
            <button v-if="holdPossible" class="btn btn-xs" :class="(!reco || reco.mode !== 'toggle') && 'btn-primary'" @click="confirmPairing('hold')">Yes, that's my PTT · hold to talk</button>
            <button class="btn btn-xs" :class="(!holdPossible || reco?.mode === 'toggle') && 'btn-primary'" @click="confirmPairing('toggle')">Yes, that's my PTT · press on / press off</button>
            <button class="btn btn-ghost btn-xs" @click="startPairing(ptt.pairTarget)">No, try again</button>
          </div>
        </div>
        <p v-if="ptt.heard" class="text-xs text-zinc-500" aria-live="polite">Last heard: {{ ptt.heard }}</p>
        <div class="rounded-md border border-zinc-800 bg-zinc-950/60 p-3 text-xs text-zinc-400">
          <p class="mb-1 font-semibold text-zinc-300">What this browser received</p>
          <p v-if="!ptt.raw.length">Nothing yet. If this stays empty while you press the button, the button is not reaching the browser at all.</p>
          <ul v-else class="max-h-40 space-y-0.5 overflow-y-auto font-mono">
            <li v-for="(r, i) in ptt.raw" :key="i">{{ (r.t / 1000).toFixed(1) }} s · {{ r.what }} {{ r.detail }}</li>
          </ul>
        </div>

        <div class="rounded-md border border-zinc-800 bg-zinc-950/60 p-3 text-xs text-zinc-400">
          <p class="mb-1 font-semibold text-zinc-300">Nothing happens when you press it?</p>
          <ul class="list-disc space-y-1 pl-4">
            <li>Keep this page in front: keys only reach the page that has focus.</li>
            <li v-if="ptt.hid.supported">
              USB speakerphones and some Bluetooth ones send their buttons as a HID report the page can only see once you pick the device:
              <button class="btn btn-xs ml-1" @click="connectHid">Pick the speakerphone…</button>
              <span v-if="ptt.hid.device" class="ml-1 text-emerald-300">Connected: {{ ptt.hid.device.name }}{{ ptt.hid.reports ? ` · ${ptt.hid.reports} reports` : '' }}</span>
              <span v-if="ptt.hid.error" class="ml-1 text-red-300">{{ ptt.hid.error }}</span>
            </li>
            <li v-if="ptt.serial.supported">
              Bluetooth speaker mics made for push-to-talk phone apps send their button over a serial link. Pick the mic's port, then press the button:
              <button class="btn btn-xs ml-1" @click="connectSerial">Pick the Bluetooth serial port…</button>
              <span v-if="ptt.serial.open" class="ml-1 text-emerald-300">Port open{{ ptt.serial.messages ? ` · ${ptt.serial.messages} messages` : ' · nothing received yet' }}</span>
              <span v-if="ptt.serial.error" class="ml-1 text-red-300">{{ ptt.serial.error }}</span>
              <span class="mt-1 block">
                Windows lists two ports for one mic ("Standard Serial over Bluetooth link"). Only one of them carries the button: if nothing shows up above when you press it, pick the other one.
              </span>
            </li>
            <li v-else>Chrome or Edge on a computer can also read the speakerphone's buttons directly (WebHID). This browser can't.</li>
            <li>Some speakerphones keep the call button to themselves (it answers phone calls in the Bluetooth hands-free profile) and never pass it on to any program. Then use the space bar, the on-screen TX button, or a USB foot switch / keyboard button.</li>
          </ul>
        </div>
        <button class="btn btn-ghost btn-xs" @click="stopPairing">Cancel</button>
      </div>

      <!-- reference: known ham-radio speaker mics & PTT buttons -->
      <details class="mt-4 rounded-md border border-zinc-800 bg-zinc-950/60 text-sm" data-known-mics>
        <summary class="cursor-pointer px-3 py-2 font-semibold text-zinc-300">Known ham-radio speaker mics &amp; PTT buttons</summary>
        <div class="space-y-2 px-3 pb-3">
          <p class="text-xs text-zinc-500">
            Any button works once you press it to pair it — it doesn't have to be on this list. These are popular mics allstarVCR recognises by name and already knows how to set up.
          </p>
          <ul class="space-y-2">
            <li v-for="d in PTT_REFERENCE" :key="d.id" class="rounded-md border border-zinc-800 p-2">
              <div class="flex flex-wrap items-center gap-2">
                <span class="font-semibold text-zinc-200">{{ d.name }}</span>
                <span class="rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] uppercase tracking-wide text-zinc-400">{{ channelWords[d.channel] || d.channel }}</span>
                <span
                  class="rounded px-1.5 py-0.5 text-[10px]"
                  :class="d.works === false ? 'bg-red-500/20 text-red-200' : 'bg-emerald-500/20 text-emerald-200'"
                  >{{ d.works === false ? 'button can’t be read' : d.mode === 'toggle' ? 'press on / off' : 'hold to talk' }}</span
                >
              </div>
              <div class="mt-1 text-xs text-zinc-400">{{ d.blurb }} {{ d.tip }}</div>
            </li>
          </ul>
          <p class="text-xs text-zinc-500">
            A button that rides the phone-call (hands-free) Bluetooth channel — some Pryme and BlueParrot headsets — can’t be read by any program; its audio still works, so use the space bar or the on-screen TX button to key.
          </p>
        </div>
      </details>
    </section>
  </div>
</template>

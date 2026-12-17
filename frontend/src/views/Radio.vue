<script setup>
import { ref, reactive, computed, onMounted, onUnmounted, watch } from 'vue';
import { api } from '../lib/api';
import { live } from '../lib/live';
import { attempt, toast } from '../lib/toast';
import { prefs } from '../lib/ct';

/**
 * Radio setup: the USB radio interface (SimpleUSB) and, for HotSpotRadio-USB / SHARI boards, the
 * SA818 radio module. Levels change live while you adjust; Save writes them to the node.
 */
const node = ref(String(live.config?.localNode || ''));
const v = ref(null); // GET /radio
const form = reactive({}); // settings being edited
const saved = ref({}); // what the driver had when loaded (or last saved)
const presetKey = ref('');
const loading = ref(false);
const meter = ref(null); // { receiving, stats }
const toneConfirm = ref(false);
const toneBusy = ref(false);
const showAdvanced = ref(false);
let meterTimer = null;
let helperTimer = null;
let liveTimer = null;

const nodes = computed(() => live.config?.nodes || []);
const settings = computed(() => v.value?.settings || null);
const dirty = computed(() => Object.keys(form).some((k) => form[k] !== saved.value[k]));
const preset = computed(() => v.value?.presets?.[presetKey.value] || null);
const moduleShown = computed(() => preset.value?.module === 'sa818' || Boolean(v.value?.module));

async function load() {
  loading.value = true;
  try {
    v.value = await api.get(`/radio?node=${encodeURIComponent(node.value)}`);
    saved.value = { ...(v.value.settings || {}) };
    for (const k of Object.keys(form)) delete form[k];
    Object.assign(form, saved.value);
    presetKey.value = prefs.radioPreset?.[node.value] || ''; // the interface picked for this node: kept on the node
  } catch (e) {
    toast(e.message, 'error');
  } finally {
    loading.value = false;
  }
}
onMounted(() => {
  load();
  meterTimer = setInterval(pollMeter, 700);
});
onUnmounted(() => {
  clearInterval(meterTimer);
  clearInterval(helperTimer);
});
watch(node, load);

// ------------------------------------------------------------------ receive meter
async function pollMeter() {
  if (document.hidden || !v.value?.driver || !v.value?.hasUsb) return;
  try {
    meter.value = await api.get(`/radio/rx?node=${encodeURIComponent(node.value)}`);
  } catch {
    /* next time */
  }
}
// Peak dBFS on a -40..0 scale. AllStarLink's tune display: 3 kHz deviation ~ -13 dBFS, 5 kHz ~ -9.5.
const peak = computed(() => meter.value?.stats?.peak ?? null);
const meterPct = computed(() => (peak.value == null ? 0 : Math.max(0, Math.min(100, ((peak.value + 40) / 40) * 100))));
const meterZone = computed(() => {
  const p = peak.value;
  if (p == null || !meter.value?.receiving) return { cls: 'bg-zinc-600', text: 'Not receiving' };
  if (p > -9.5) return { cls: 'bg-red-500', text: 'Too loud: lower the receive level' };
  if (p >= -17) return { cls: 'bg-emerald-400', text: 'Good' };
  return { cls: 'bg-warn-400', text: 'Quiet: raise the receive level' };
});
const pos = (db) => `${((db + 40) / 40) * 100}%`;

// ------------------------------------------------------------------ changes
/** Levels apply live (debounced), so you hear and see the effect; Save makes them permanent. */
function liveApply(keys) {
  clearTimeout(liveTimer);
  liveTimer = setTimeout(async () => {
    const changes = {};
    for (const k of keys) changes[k] = form[k];
    try {
      await api.put('/radio', { node: node.value, changes });
    } catch (e) {
      toast(e.message, 'error');
    }
  }, 300);
}
const rememberPreset = () => (prefs.radioPreset = { ...(prefs.radioPreset || {}), [node.value]: presetKey.value });
function applyPreset() {
  if (!preset.value) return;
  Object.assign(form, preset.value.settings);
  rememberPreset();
  toast('Preset filled in. Check it, then Save.', 'ok');
}
function useLevels() {
  const l = preset.value?.levels;
  if (!l) return;
  Object.assign(form, l);
  liveApply(Object.keys(l));
  toast('Suggested levels filled in (live). Fine-tune with the meter and test tone, then Save.', 'ok');
}

// ------------------------------------------------------------------ check radio
const check = ref(null); // POST /radio/check result
const checking = ref(false);
let checkTimer = null;
const ICON = { ok: '✓', warn: '!', fail: '✕', info: 'i', pending: '…' };
const ICON_CLS = {
  ok: 'bg-emerald-500/20 text-emerald-300',
  warn: 'bg-warn-500/20 text-warn-300',
  fail: 'bg-red-500/25 text-red-300',
  info: 'bg-zinc-700 text-zinc-300',
  pending: 'bg-sky-500/20 text-sky-300 animate-pulse',
};
const checkSummary = computed(() => {
  const st = check.value?.steps || [];
  if (st.some((x) => x.status === 'pending')) return { cls: 'text-sky-300', text: 'Still checking the radio module…' };
  if (st.some((x) => x.status === 'fail')) return { cls: 'text-red-300', text: 'Something needs fixing (see below).' };
  if (st.some((x) => x.status === 'warn')) return { cls: 'text-warn-300', text: 'Working, with something to look at.' };
  if (preset.value?.radioless) return { cls: 'text-emerald-300', text: 'Settings are safe for a node without a radio.' };
  return { cls: 'text-emerald-300', text: 'The radio is answering and its settings look right.' };
});
const settingsWrong = computed(() => (check.value?.steps || []).some((x) => x.id.startsWith('set:') && x.status !== 'ok'));
async function runCheck() {
  checking.value = true;
  clearInterval(checkTimer);
  const started = Date.now();
  try {
    check.value = await api.post('/radio/check', { node: node.value, preset: presetKey.value, port: mod.port });
    if (presetKey.value) rememberPreset();
    if (check.value.helper) v.value = { ...v.value, helper: check.value.helper };
  } catch (e) {
    toast(e.message, 'error');
    checking.value = false;
    return;
  }
  const pending = check.value.steps.find((x) => x.status === 'pending');
  if (!pending) {
    checking.value = false;
    return;
  }
  // The module handshake runs in the node helper: wait for its answer (up to ~40 s).
  checkTimer = setInterval(async () => {
    const x = await api.get(`/radio?node=${encodeURIComponent(node.value)}`).catch(() => null);
    const step = check.value?.steps.find((s) => s.id === 'module');
    if (!x || !step) return;
    v.value = { ...v.value, helper: x.helper, serialPorts: x.serialPorts };
    const last = x.helper?.lastCheck;
    const done = !x.helper?.checking && last && Date.parse(last.at) >= started - 1000;
    if (done || Date.now() - started > 40000) {
      clearInterval(checkTimer);
      checking.value = false;
      Object.assign(step, done ? { status: last.ok ? 'ok' : 'fail', detail: last.message } : { status: 'warn', detail: 'No answer from the node helper yet. Try again in a moment.' });
    }
  }, 1500);
}
watch(node, () => {
  check.value = null;
  clearInterval(checkTimer);
  checking.value = false;
});
watch(presetKey, () => (check.value = null));
onUnmounted(() => clearInterval(checkTimer));

async function save() {
  const changes = {};
  for (const k of Object.keys(form)) if (form[k] !== saved.value[k] || ['rxmixerset', 'txmixaset'].includes(k)) changes[k] = form[k];
  const r = await attempt(() => api.put('/radio', { node: node.value, changes, save: true }), 'Saved to the node (simpleusb.conf)');
  if (r) {
    v.value = r;
    saved.value = { ...r.settings };
    Object.assign(form, saved.value);
  }
}
async function revert() {
  const r = await attempt(() => api.put('/radio', { node: node.value, changes: saved.value }), 'Back to the saved settings');
  if (r) Object.assign(form, saved.value);
}
async function testTone() {
  toneConfirm.value = false;
  toneBusy.value = true;
  const r = await attempt(() => api.post('/radio/test-tone', { node: node.value, level: form.txmixaset }), 'Transmitting a 1 kHz test tone for 5 seconds');
  setTimeout(() => (toneBusy.value = false), r ? 5500 : 0);
}

// ------------------------------------------------------------------ SA818 module
const mod = reactive({ port: '', frequency: '', bw: 1, toneType: 'ctcss', tone: 100, squelch: 3, tail: true });
watch(
  () => v.value,
  (x) => {
    if (!x) return;
    if (!mod.port && x.serialPorts?.length) mod.port = x.serialPorts[0];
    const m = x.module;
    if (m && !mod.frequency) {
      Object.assign(mod, {
        frequency: String(Number(m.frequency)),
        bw: m.bw,
        squelch: m.squelch,
        toneType: m.ctcss ? 'ctcss' : m.dcs ? 'dcs' : 'none',
        tone: m.ctcss ? Number(m.ctcss) : m.dcs || 100,
        tail: Boolean(m.tail),
      });
    }
  }
);
const helper = computed(() => v.value?.helper || {});
const programming = computed(() => Boolean(helper.value.busy));
async function programModule() {
  const r = await attempt(() => api.post('/radio/module', { ...mod }), null);
  if (!r) return;
  v.value = { ...v.value, helper: r };
  clearInterval(helperTimer);
  helperTimer = setInterval(async () => {
    const x = await api.get(`/radio?node=${encodeURIComponent(node.value)}`).catch(() => null);
    if (!x) return;
    v.value = { ...v.value, helper: x.helper, module: x.module, serialPorts: x.serialPorts };
    if (!x.helper.busy) {
      clearInterval(helperTimer);
      toast(x.helper.lastResult?.message || 'Done', x.helper.lastResult?.ok ? 'ok' : 'error', 9000);
    }
  }, 2000);
}
async function rescanPorts() {
  const x = await api.get(`/radio?node=${encodeURIComponent(node.value)}`).catch(() => null);
  if (x) {
    v.value = { ...v.value, serialPorts: x.serialPorts };
    if (!x.serialPorts.includes(mod.port)) mod.port = x.serialPorts[0] || '';
  }
}

const sw = (on) => (on ? 'border-amber-500 bg-amber-500' : 'border-zinc-600 bg-zinc-800');
const BOOLS = [
  ['invertptt', 'Invert PTT', 'Only if the radio transmits all the time, or never, when it should.'],
  ['preemphasis', 'Pre-emphasis on transmit', 'For radios fed flat (data port) audio. Off for speaker/mic wiring and SA818 boards.'],
  ['deemphasis', 'De-emphasis on receive', 'For flat/discriminator receive audio. Off for speaker audio and SA818 boards.'],
  ['plfilter', 'Filter out CTCSS tones on receive', 'Removes the low PL tone from what the node passes on.'],
  ['rxboost', 'Receive boost (+20 dB)', 'Only if the receive level is still too low at the top of the slider.'],
];
</script>

<template>
  <div class="space-y-4">
    <section class="panel p-4">
      <div class="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 class="text-lg font-semibold text-zinc-100">Radio</h1>
          <p class="mt-1 max-w-3xl text-sm text-zinc-400">
            Set up the radio connected to your node: the USB interface's signals and audio levels, and on HotSpotRadio-USB or SHARI
            boards the radio's frequency and tone. Levels change live while you adjust. Save keeps them.
          </p>
        </div>
        <label v-if="nodes.length > 1" class="text-xs text-zinc-400">
          Node
          <select v-model="node" class="input mt-1 w-auto py-1.5 text-sm">
            <option v-for="n in nodes" :key="n.number" :value="String(n.number)">{{ n.number }}{{ n.main ? ' (main)' : ' (recording node)' }}</option>
          </select>
        </label>
      </div>
    </section>

    <div v-if="!v" class="text-sm text-zinc-500">{{ loading ? 'Loading…' : '' }}</div>
    <section v-else-if="!v.driver" class="panel p-6 text-sm text-zinc-400">
      Node {{ v.node }} has no USB radio interface (SimpleUSB). That's normal for a hub or a recording node. A node set up as a hotspot or
      repeater gets one: check the node type in <code class="font-mono">sudo asl-menu</code>.
    </section>

    <template v-else>
      <div v-if="!v.hasUsb" class="panel border-warn-700/60 bg-warn-950/30 p-4 text-sm text-warn-200">
        The radio interface isn't connected right now. Plug it in (on a HotSpotRadio-USB, the USB-C plug on its normal side, green light
        flashing), wait a few seconds, then
        <button class="text-warn-400 hover:underline" @click="load">check again</button>.
      </div>

      <!-- preset -->
      <section class="panel p-4">
        <div class="panel-title">Your interface</div>
        <div class="flex flex-wrap items-end gap-2">
          <select v-model="presetKey" class="input w-auto min-w-[18rem] py-1.5 text-sm">
            <option value="">Choose your radio interface (or No radio)…</option>
            <option v-for="(p, k) in v.presets" :key="k" :value="k">{{ p.label }}</option>
          </select>
          <button class="btn btn-xs py-2" :disabled="!preset" @click="applyPreset">Fill in its settings</button>
          <button class="btn btn-xs btn-sky py-2" :disabled="checking" title="Make sure the radio answers and its PTT/COS settings are right" @click="runCheck">
            {{ checking ? 'Checking…' : 'Check radio' }}
          </button>
        </div>
        <p v-if="preset" class="mt-2 text-xs text-zinc-400">
          {{ preset.note }}
          <span v-if="preset.source" class="text-zinc-500">Settings from {{ preset.source }}.</span>
        </p>
        <p v-if="preset?.levels" class="mt-1 flex flex-wrap items-center gap-2 text-xs text-zinc-400">
          Suggested starting levels: receive {{ preset.levels.rxmixerset }}, transmit {{ preset.levels.txmixaset }}<template v-if="preset.levels.txmixbset != null">, transmit B {{ preset.levels.txmixbset }}</template>.
          <button class="text-amber-400 hover:underline" @click="useLevels">Use these</button>
        </p>

        <div v-if="check" class="mt-3 rounded-lg border border-zinc-800 bg-zinc-950/60 p-3" aria-live="polite">
          <div class="mb-2 flex flex-wrap items-center gap-2 text-sm">
            <span class="font-semibold text-zinc-200">Radio check</span>
            <span :class="checkSummary.cls">{{ checkSummary.text }}</span>
            <button v-if="settingsWrong && preset" class="btn btn-xs btn-primary ml-auto" @click="applyPreset">Fill in the right settings</button>
          </div>
          <ul class="space-y-1.5">
            <li v-for="st in check.steps" :key="st.id" class="flex items-start gap-2 text-sm">
              <span class="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full font-mono text-[11px] font-bold" :class="ICON_CLS[st.status]" :aria-label="st.status">{{ ICON[st.status] }}</span>
              <span><span class="text-zinc-200">{{ st.label }}</span> <span class="text-xs text-zinc-400">{{ st.detail }}</span></span>
            </li>
          </ul>
        </div>
      </section>

      <!-- receive -->
      <section class="panel p-4">
        <div class="panel-title">
          <span>Receive</span>
          <span class="flex items-center gap-2 font-sans text-xs normal-case tracking-normal">
            <span class="h-2.5 w-2.5 rounded-full" :class="meter?.receiving ? 'bg-emerald-400 shadow-glow-green' : 'bg-zinc-600'"></span>
            <span :class="meter?.receiving ? 'text-emerald-300' : 'text-zinc-500'">{{ meter?.receiving ? 'Receiving (COS active)' : 'Not receiving' }}</span>
          </span>
        </div>
        <div class="relative h-5 overflow-hidden rounded bg-zinc-800">
          <div class="absolute inset-y-0 left-0 transition-[width] duration-200" :class="meterZone.cls" :style="{ width: `${meterPct}%` }"></div>
          <div class="absolute inset-y-0 w-px bg-emerald-300/80" :style="{ left: pos(-13) }" title="3 kHz deviation"></div>
          <div class="absolute inset-y-0 w-px bg-red-400" :style="{ left: pos(-9.5) }" title="5 kHz deviation"></div>
        </div>
        <div class="relative mt-1 h-3 font-mono text-[10px] text-zinc-500">
          <span class="absolute left-0">−40 dBFS</span>
          <span class="absolute -translate-x-1/2 text-emerald-300/80" :style="{ left: pos(-13) }">▲ 3 kHz</span>
          <span class="absolute -translate-x-1/2 text-red-400" :style="{ left: pos(-9.5) }">▲ 5 kHz</span>
          <span class="absolute right-0">0</span>
        </div>
        <div class="mt-1 text-xs" :class="meter?.receiving ? 'text-zinc-300' : 'text-zinc-500'">
          {{ meterZone.text }}<span v-if="peak != null && meter?.receiving" class="font-mono"> · peak {{ peak.toFixed(1) }} dBFS</span>
          <span v-if="meter?.stats?.clips" class="text-red-400"> · clipping</span>
        </div>
        <label class="mt-3 block text-xs text-zinc-400">
          Receive level <span class="font-mono text-zinc-200">{{ form.rxmixerset }}</span>
          <input v-model.number="form.rxmixerset" type="range" min="0" max="999" class="w-full accent-amber-500" @input="liveApply(['rxmixerset'])" />
        </label>
        <p class="mt-1 text-xs text-zinc-500">
          Key up a handheld on your node's frequency and talk normally. Adjust until the peaks sit in the green, around the 3 kHz mark. Is
          the light green while nobody is transmitting? Change <b>Carrier detect</b> below to the other "usb" setting.
        </p>
      </section>

      <!-- transmit -->
      <section class="panel p-4">
        <div class="panel-title">Transmit</div>
        <label class="block text-xs text-zinc-400">
          Transmit level <span class="font-mono text-zinc-200">{{ form.txmixaset }}</span>
          <input v-model.number="form.txmixaset" type="range" min="0" max="999" class="w-full accent-amber-500" @input="liveApply(['txmixaset'])" />
        </label>
        <p v-if="preset?.radioless" class="mt-2 text-xs text-zinc-500">No radio is connected, so there's no transmitter to test. Talk from the browser still reaches linked nodes.</p>
        <div v-else class="mt-2 flex flex-wrap items-center gap-2">
          <button v-if="!toneConfirm" class="btn btn-xs" :disabled="!v.canTestTone || toneBusy || !v.hasUsb" @click="toneConfirm = true">
            {{ toneBusy ? 'Transmitting…' : 'Send a test tone' }}
          </button>
          <template v-else>
            <span class="text-xs text-warn-200">This keys your transmitter for 5 seconds with a 1 kHz tone. Go ahead?</span>
            <button class="btn btn-xs btn-danger" @click="testTone">Transmit</button>
            <button class="btn btn-ghost btn-xs" @click="toneConfirm = false">Cancel</button>
          </template>
          <span v-if="!v.canTestTone" class="text-xs text-zinc-500">(needs the asterisk command on the node)</span>
        </div>
        <p class="mt-2 text-xs text-zinc-500">
          Listen on another radio: the tone and other stations should sound about as loud as each other. With a deviation meter, aim
          for about 3 kHz. Identify as usual when you test on the air.
        </p>
      </section>

      <!-- signals -->
      <section class="panel p-4">
        <div class="panel-title">Signals and audio options</div>
        <div class="grid gap-3 sm:grid-cols-2">
          <label class="text-xs text-zinc-400">
            Carrier detect (COS) from
            <select v-model.number="form.rxcdtype" class="input mt-1 py-1.5 text-sm">
              <option :value="0">No (no COS line)</option>
              <option :value="3">usb</option>
              <option :value="4">usbinvert</option>
            </select>
          </label>
          <label class="text-xs text-zinc-400">
            CTCSS detect from
            <select v-model.number="form.rxsdtype" class="input mt-1 py-1.5 text-sm">
              <option :value="0">No (most hotspots)</option>
              <option :value="1">usb</option>
              <option :value="2">usbinvert</option>
            </select>
          </label>
        </div>
        <div class="mt-3 grid gap-2 sm:grid-cols-2">
          <div v-for="[k, label, help] in BOOLS" :key="k" class="flex items-start gap-3">
            <button
              type="button"
              role="switch"
              :aria-checked="Boolean(form[k])"
              :aria-label="label"
              class="relative mt-0.5 h-5 w-9 shrink-0 rounded-full border transition-colors"
              :class="sw(form[k])"
              @click="form[k] = form[k] ? 0 : 1"
            >
              <span class="absolute top-0.5 h-3.5 w-3.5 rounded-full bg-zinc-100 transition-all" :class="form[k] ? 'left-[1.1rem]' : 'left-0.5'"></span>
            </button>
            <div class="text-sm">
              <div class="text-zinc-200">{{ label }}</div>
              <div class="text-xs text-zinc-500">{{ help }}</div>
            </div>
          </div>
        </div>
        <button class="mt-3 text-xs text-zinc-500 hover:text-zinc-300" @click="showAdvanced = !showAdvanced">{{ showAdvanced ? '▾' : '▸' }} More</button>
        <div v-if="showAdvanced" class="mt-2 grid gap-3 sm:grid-cols-3">
          <label class="text-xs text-zinc-400">Transmit level B <input v-model.number="form.txmixbset" type="number" min="0" max="999" class="input mt-1 py-1.5" /></label>
          <label class="text-xs text-zinc-400">Receive on delay (frames) <input v-model.number="form.rxondelay" type="number" min="0" max="100" class="input mt-1 py-1.5" /></label>
          <label class="text-xs text-zinc-400">Transmit off delay (frames) <input v-model.number="form.txoffdelay" type="number" min="0" max="100" class="input mt-1 py-1.5" /></label>
        </div>
      </section>

      <div class="sticky bottom-2 z-10 flex flex-wrap items-center justify-end gap-2 rounded-lg border border-zinc-800 bg-zinc-950/90 p-3 backdrop-blur">
        <span class="mr-auto text-xs" :class="dirty ? 'text-warn-300' : 'text-zinc-500'">{{ dirty ? 'Unsaved changes' : 'Saved' }}</span>
        <button class="btn btn-ghost" :disabled="!dirty" @click="revert">Undo changes</button>
        <button class="btn btn-primary" :disabled="!dirty" @click="save">Save to node</button>
      </div>

      <!-- SA818 module -->
      <section v-if="moduleShown" class="panel p-4">
        <div class="panel-title">Radio module (frequency and tone)</div>
        <ol class="mb-3 list-decimal space-y-1 pl-5 text-sm text-zinc-300">
          <li>Unplug the USB-C cable from the HotSpotRadio-USB, turn the plug over to the <b>"Program"</b> side, and plug it back in. Only the blue light is on.</li>
          <li>Pick the serial port that appears (usually <span class="font-mono">/dev/ttyUSB0</span>), enter the settings, and click <b>Program radio</b>.</li>
          <li>Turn the plug back to the normal side: the green light flashes again and the node uses the radio.</li>
        </ol>
        <div class="grid gap-3 sm:grid-cols-3">
          <label class="text-xs text-zinc-400">
            Serial port
            <div class="mt-1 flex gap-1">
              <select v-model="mod.port" class="input py-1.5 font-mono text-sm">
                <option v-if="!v.serialPorts?.length" value="">none found</option>
                <option v-for="p in v.serialPorts" :key="p" :value="p">{{ p }}</option>
              </select>
              <button class="btn btn-xs" title="Look again" @click="rescanPorts">↻</button>
            </div>
          </label>
          <label class="text-xs text-zinc-400">Frequency (MHz) <input v-model="mod.frequency" class="input mt-1 py-1.5 font-mono" placeholder="445.1000" inputmode="decimal" /></label>
          <label class="text-xs text-zinc-400">
            Channel width
            <select v-model.number="mod.bw" class="input mt-1 py-1.5 text-sm"><option :value="1">Wide (25 kHz)</option><option :value="0">Narrow (12.5 kHz)</option></select>
          </label>
          <label class="text-xs text-zinc-400">
            Tone
            <select v-model="mod.toneType" class="input mt-1 py-1.5 text-sm"><option value="none">None</option><option value="ctcss">CTCSS (PL)</option><option value="dcs">DCS</option></select>
          </label>
          <label v-if="mod.toneType === 'ctcss'" class="text-xs text-zinc-400">
            CTCSS tone
            <select v-model.number="mod.tone" class="input mt-1 py-1.5 font-mono text-sm"><option v-for="t in v.ctcss" :key="t" :value="t">{{ t.toFixed(1) }} Hz</option></select>
          </label>
          <label v-else-if="mod.toneType === 'dcs'" class="text-xs text-zinc-400">
            DCS code
            <select v-model="mod.tone" class="input mt-1 py-1.5 font-mono text-sm">
              <template v-for="d in v.dcs" :key="d"><option :value="`${d}N`">{{ d }} N</option><option :value="`${d}I`">{{ d }} I</option></template>
            </select>
          </label>
          <label class="text-xs text-zinc-400">Squelch (0 = open, 8 = tight) <input v-model.number="mod.squelch" type="number" min="0" max="8" class="input mt-1 py-1.5" /></label>
          <label v-if="mod.toneType === 'ctcss'" class="flex items-center gap-2 text-sm text-zinc-300"><input v-model="mod.tail" type="checkbox" /> Reverse burst (no squelch tail)</label>
        </div>
        <div class="mt-3 flex flex-wrap items-center gap-3">
          <button class="btn btn-primary" :disabled="programming || helper.otherBusy || helper.checking || !helper.helperInstalled || !mod.port || !mod.frequency" @click="programModule">
            {{ programming ? 'Programming…' : 'Program radio' }}
          </button>
          <span v-if="helper.lastResult && !programming" class="text-xs" :class="helper.lastResult.ok ? 'text-emerald-300' : 'text-red-400'">{{ helper.lastResult.message }}</span>
        </div>
        <p v-if="v.module" class="mt-2 text-xs text-zinc-500">
          Last programmed {{ new Date(v.module.at).toLocaleString() }}: {{ Number(v.module.frequency).toFixed(4) }} MHz,
          {{ v.module.ctcss ? `CTCSS ${v.module.ctcss} Hz` : v.module.dcs ? `DCS ${v.module.dcs}` : 'no tone' }}, squelch {{ v.module.squelch }}. The module
          can't report its settings back, so this is what was last sent to it.
        </p>
        <p class="mt-2 text-xs text-zinc-500">Only amateur frequencies (144–148, 420–450 MHz) are accepted. Use a frequency you're licensed for and that fits your local band plan.</p>
      </section>
    </template>
  </div>
</template>

<script setup>
import { ref, computed, onMounted, watch } from 'vue';
import { api } from '../lib/api';
import { live } from '../lib/live';
import { attempt } from '../lib/toast';
import { tz } from '../lib/ct';
import NodesPanel from '../components/NodesPanel.vue';
import NodePower from '../components/NodePower.vue';
import Net44Panel from '../components/Net44Panel.vue';
import SupportPanel from '../components/SupportPanel.vue';
import RegistrationPanel from '../components/RegistrationPanel.vue';
import BrandingPanel from '../components/BrandingPanel.vue';

const s = ref(null); // { values, recommended, limits, scopes }
const keepDays = ref(0);
const saving = ref(false);

const load = async () => {
  s.value = await api.get('/settings').catch(() => s.value);
  keepDays.value = (await api.get('/recordings').catch(() => null))?.settings?.keepDays ?? keepDays.value;
};
onMounted(load);
watch(() => live.rev.settings, load);

const mins = (n) => (n === 1 ? '1 minute' : `${n} minutes`);
const secs = (n) => (n === 0 ? 'right away' : n === 1 ? '1 second' : `${n} seconds`);
const scopeLabel = { scheduled: 'Only links made by schedules', all: 'All links (including ones made by hand)' };

// One entry per setting: how to show it. Values, recommendations and limits come from the server.
const SECTIONS = [
  {
    key: 'scheduler',
    title: 'Scheduler',
    fields: [
      {
        key: 'dropBeforeConnect',
        label: 'Disconnect before connecting the next net',
        help: 'Best practice: clear the previous scheduled link before bringing up the next one, so two nets never play over each other.',
        type: 'toggle',
      },
      { key: 'dropLeadMinutes', label: 'How long before', help: 'Gives the old link time to close before the new one connects.', type: 'select', options: [1, 2, 3, 5, 10, 15], fmt: mins, needs: 'dropBeforeConnect' },
      {
        key: 'dropScope',
        label: 'What to disconnect',
        help: 'Links you made by hand usually matter to you (a hub you sit on), so by default they stay up.',
        type: 'select',
        options: ['scheduled', 'all'],
        fmt: (v) => scopeLabel[v],
        needs: 'dropBeforeConnect',
      },
      { key: 'attempts', label: 'Tries for a scheduled connect/disconnect', help: 'A busy or unreachable node is tried again.', type: 'select', options: [1, 2, 3, 4, 5], fmt: (n) => (n === 1 ? 'once' : `${n} times`) },
      { key: 'retryDelaySec', label: 'Wait between tries', type: 'select', options: [5, 10, 20, 30, 60, 120], fmt: secs },
      {
        key: 'verifySec',
        label: 'Try a scheduled connect again if the link is not up after',
        help: 'AllStarLink accepts a connect even when the far node never answers. The link is checked, and the connect is sent again (up to the tries above).',
        type: 'select',
        options: [0, 15, 30, 45, 60, 90, 120],
        fmt: (n) => (n === 0 ? "don't check" : secs(n)),
      },
    ],
  },
  {
    key: 'recorder',
    title: 'Recorder',
    fields: [
      { key: 'maxMinutes', label: 'Default length limit for manual recordings', help: 'A safety stop if you forget. Scheduled recordings end with their schedule.', type: 'select', options: [30, 60, 90, 120, 180, 240, 360, 480, 720], fmt: mins },
      { key: 'startDelaySec', label: 'Start scheduled recordings after the link connects by', help: 'Skips the "connected" announcement at the start of the recording.', type: 'select', options: [0, 2, 4, 6, 10, 15, 30], fmt: secs },
      {
        key: 'trimSilence',
        label: 'Remove silence from recordings',
        help: 'When a recording ends, dead air before the net starts and after it ends is cut (a hub ID in an empty channel counts as dead air), and with the second choice so are long pauses between transmissions. The transmission list moves to match.',
        type: 'select',
        options: ['edges', 'gaps', 'off'],
        fmt: (v) => ({ edges: 'Before and after the net', gaps: 'Also pauses over 6 seconds', off: 'Keep everything' })[v],
      },
      {
        key: 'minNetSoundSec',
        label: 'Discard scheduled recordings with less sound than',
        help: 'Counts seconds of actual sound, not the length of the recording: an hour of dead air with a hub ID is a few seconds of sound. Below this, the recording is not kept (it stays in the list, greyed out, with the reason) and counts as an empty net for its schedule. Recordings you start yourself are always kept.',
        type: 'select',
        options: [0, 30, 60, 90, 120, 180, 240, 300, 420, 600],
        fmt: (n) => (n === 0 ? 'Keep everything' : `${n} seconds of sound`),
      },
      {
        key: 'flagAfterMisses',
        label: 'Flag a schedule after this many empty nets in a row',
        help: 'Shown at the top of the Scheduler as a possible replacement: the net may have moved, changed node or ended. Editing the schedule\'s node or times, or a net heard again, clears it.',
        type: 'select',
        options: [1, 2, 3, 4, 5, 6, 8, 10, 15, 20],
        fmt: (n) => (n === 1 ? 'the first one' : `${n} in a row`),
        needs: 'minNetSoundSec',
      },
    ],
  },
  {
    key: 'listen',
    title: 'Live listening',
    fields: [
      { key: 'idleHangupSec', label: 'Keep the listening connection open after the last listener stops', help: 'A short delay makes switching pages or nets instant.', type: 'select', options: [0, 5, 10, 30, 60, 120, 300], fmt: secs },
    ],
  },
  {
    key: 'talk',
    title: 'Talk from the browser',
    fields: [
      { key: 'enabled', label: 'Allow transmitting from a browser\'s microphone', help: 'The Talk button in the top bar: arm it, then hold Space (or the on-screen button) to transmit. Only works with a dashboard login, and over https.', type: 'toggle' },
      { key: 'maxSeconds', label: 'Cut a transmission off after', help: 'Time-out timer for talking from the browser.', type: 'select', options: [30, 60, 120, 180, 300, 600], fmt: (n) => (n < 60 ? secs(n) : mins(n / 60)), needs: 'enabled' },
    ],
  },
  {
    key: 'terminal',
    title: 'Terminal',
    fields: [
      { key: 'enabled', label: 'Allow the Terminal page', help: 'Settings → Terminal: a command line on this node in the browser. Only from your home network, only with a dashboard login, and it asks for a Linux account\'s own password.', type: 'toggle' },
    ],
  },
  {
    key: 'dashboard',
    title: 'Secure address (https)',
    fields: [
      { key: 'https', label: 'Use https', help: 'Needed for the microphone (Talk). Uses the node\'s own certificate: each computer or phone warns once ("not private"), choose Advanced → Proceed. http:// addresses are sent to https://.', type: 'toggle' },
    ],
  },
  {
    key: 'announce',
    title: 'Scheduled announcements',
    fields: [
      { key: 'quietSec', label: 'Play once the channel has been quiet for', help: 'Nothing received, not transmitting, and no linked node talking, so an announcement never cuts into a conversation.', type: 'select', options: [2, 3, 5, 8, 10, 15, 20, 30], fmt: secs },
      { key: 'maxWaitMin', label: 'Skip the announcement if the channel stays busy for', help: 'A skipped play shows in the Scheduler history.', type: 'select', options: [1, 2, 3, 5, 10, 15, 30], fmt: mins },
    ],
  },
];

const val = (sec, key) => s.value?.values?.[sec]?.[key];
const rec = (sec, key) => s.value?.recommended?.[sec]?.[key];
const isRec = (sec, key) => val(sec, key) === rec(sec, key);
const show = (f, v) => (f.type === 'toggle' ? (v ? 'On' : 'Off') : f.fmt ? f.fmt(v) : String(v));
// Keep a stored value selectable even if it isn't in the usual option list.
const opts = (sec, f) => [...new Set([...f.options, val(sec, f.key)])].filter((x) => x !== undefined).sort((a, b) => (typeof a === 'number' ? a - b : 0));
const changedCount = computed(() => (s.value ? SECTIONS.reduce((n, sec) => n + sec.fields.filter((f) => !isRec(sec.key, f.key)).length, 0) : 0));

async function set(sec, key, value) {
  saving.value = true;
  const r = await attempt(() => api.put('/settings', { [sec]: { [key]: value } }), 'Saved');
  saving.value = false;
  if (r) s.value = r;
  // https switched: open this page on the other address (the old one now redirects anyway).
  if (r && sec === 'dashboard' && key === 'https' && live.config?.https !== 'certificate') {
    const proto = value ? 'https:' : 'http:';
    if (location.protocol !== proto && !/^(localhost|127\.)/.test(location.hostname)) setTimeout(() => (location.href = `${proto}//${location.host}${location.pathname}`), 600);
  }
}
async function resetAll() {
  const patch = {};
  for (const sec of SECTIONS) patch[sec.key] = { ...s.value.recommended[sec.key] };
  const r = await attempt(() => api.put('/settings', patch), 'All settings back to recommended');
  if (r) s.value = r;
}
const setKeep = async (d) => {
  const r = await attempt(() => api.put('/recordings-settings', { keepDays: Number(d) }), 'Saved');
  if (r) keepDays.value = r.settings.keepDays;
};

// Drops this browser's saved login (use it on a shared computer). Changing the dashboard password
// forgets every browser at once.
const forgotten = ref(false);
async function forgetBrowser() {
  if (await attempt(() => api.post('/logout'), 'This browser will ask for the login again after it is closed')) forgotten.value = true;
}
</script>

<template>
  <div class="mx-auto max-w-4xl space-y-4">
    <div class="flex flex-wrap items-center gap-3">
      <h1 class="text-xl font-bold text-zinc-100">Settings</h1>
      <span class="text-sm text-zinc-500">Recommended values are marked. Changes apply right away.</span>
      <button v-if="changedCount" class="btn btn-ghost btn-xs ml-auto" :disabled="saving" @click="resetAll">
        Reset {{ changedCount }} change{{ changedCount === 1 ? '' : 's' }} to recommended
      </button>
    </div>

    <router-link to="/themes" class="panel flex items-center gap-3 p-4 transition hover:border-zinc-600">
      <span class="text-sm text-zinc-300">Colours, letters and text size are on the <span class="text-amber-400">Themes</span> page now, with more themes and your own.</span>
      <span class="ml-auto text-amber-400" aria-hidden="true">→</span>
    </router-link>

    <div v-if="!s" class="panel p-6 text-sm text-zinc-500">Loading…</div>

    <template v-else>
      <BrandingPanel />
      <section v-for="sec in SECTIONS.filter((x) => !(x.key === 'dashboard' && live.config?.https === 'certificate'))" :key="sec.key" class="panel p-4">
        <div class="panel-title">{{ sec.title }}</div>
        <div class="divide-y divide-zinc-800/80">
          <div
            v-for="f in sec.fields"
            :key="f.key"
            class="grid gap-x-6 gap-y-2 py-3 sm:grid-cols-[minmax(0,1fr)_16rem]"
            :class="f.needs && !val(sec.key, f.needs) && 'opacity-40'"
          >
            <div>
              <div class="flex flex-wrap items-center gap-2 text-sm font-medium text-zinc-100">
                {{ f.label }}
                <span v-if="isRec(sec.key, f.key)" class="badge bg-emerald-500/15 text-emerald-400">recommended</span>
                <span v-else class="badge bg-warn-500/15 text-warn-300">changed</span>
              </div>
              <div v-if="f.help" class="mt-0.5 text-xs text-zinc-500">{{ f.help }}</div>
            </div>
            <div class="flex flex-col items-stretch gap-1 sm:items-end">
              <label v-if="f.type === 'toggle'" class="flex cursor-pointer items-center gap-2 text-sm text-zinc-300">
                <input
                  type="checkbox"
                  class="h-4 w-4 accent-amber-500"
                  :checked="val(sec.key, f.key)"
                  :disabled="saving"
                  @change="set(sec.key, f.key, $event.target.checked)"
                />
                {{ val(sec.key, f.key) ? 'On' : 'Off' }}
              </label>
              <select
                v-else
                class="input py-1.5 text-sm"
                :value="val(sec.key, f.key)"
                :disabled="saving || (f.needs && !val(sec.key, f.needs))"
                @change="set(sec.key, f.key, typeof val(sec.key, f.key) === 'number' ? Number($event.target.value) : $event.target.value)"
              >
                <option v-for="o in opts(sec.key, f)" :key="o" :value="o">{{ show(f, o) }}{{ o === rec(sec.key, f.key) ? ' (recommended)' : '' }}</option>
              </select>
              <button v-if="!isRec(sec.key, f.key)" class="self-end text-xs text-amber-400 hover:underline" :disabled="saving" @click="set(sec.key, f.key, rec(sec.key, f.key))">
                Reset to {{ show(f, rec(sec.key, f.key)) }}
              </button>
            </div>
          </div>

          <div v-if="sec.key === 'recorder'" class="grid gap-x-6 gap-y-2 py-3 sm:grid-cols-[minmax(0,1fr)_16rem]">
            <div>
              <div class="text-sm font-medium text-zinc-100">Keep recordings</div>
              <div class="mt-0.5 text-xs text-zinc-500">Older recordings are deleted at 4:15 AM. Same setting as on the Recordings page.</div>
            </div>
            <select class="input py-1.5 text-sm" :value="keepDays" @change="setKeep($event.target.value)">
              <option :value="0">forever</option>
              <option v-for="d in [7, 14, 30, 60, 90, 180, 365]" :key="d" :value="d">{{ d }} days</option>
            </select>
          </div>
        </div>
      </section>

      <NodesPanel />

      <RegistrationPanel />

      <Net44Panel />

      <SupportPanel />

      <section class="panel p-4">
        <div class="panel-title">Station</div>
        <dl class="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-[10rem_minmax(0,1fr)]">
          <dt class="text-zinc-500">Callsign</dt>
          <dd class="font-mono text-zinc-200">{{ live.config?.callsign || '—' }}</dd>
          <dt class="text-zinc-500">Node</dt>
          <dd class="font-mono text-zinc-200">{{ live.config?.localNode }}</dd>
          <dt class="text-zinc-500">Time zone</dt>
          <dd class="text-zinc-200">{{ tz.name }} ({{ live.config?.timezone }})</dd>
          <dt class="text-zinc-500">Version</dt>
          <dd class="font-mono text-zinc-200">allstarVCR {{ live.config?.version }}</dd>
          <dt class="text-zinc-500">Power</dt>
          <dd><NodePower compact /></dd>
          <template v-if="live.config?.authEnabled">
            <dt class="text-zinc-500">This browser</dt>
            <dd class="flex flex-wrap items-center gap-2 text-zinc-200">
              <span>{{ forgotten ? 'Forgotten: you will be asked to log in after closing the browser' : 'Remembered for a year, no login needed' }}</span>
              <button v-if="!forgotten" class="btn btn-ghost btn-xs" @click="forgetBrowser">Forget this browser</button>
            </dd>
          </template>
        </dl>
        <p class="mt-3 text-xs text-zinc-500">
          These come from the node's settings file and need a restart to change: on the node,
          <code class="font-mono">sudo nano /opt/allstarvcr/.env</code> then <code class="font-mono">sudo systemctl restart allstarvcr</code>.
        </p>
      </section>
    </template>
  </div>
</template>

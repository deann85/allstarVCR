<script setup>
import { ref, computed, onMounted, onUnmounted } from 'vue';
import { api } from '../lib/api';
import { attempt, toast } from '../lib/toast';
import { fmtStamp, prefs, tz } from '../lib/ct';
import Modal from './Modal.vue';
import BetaPanel from './BetaPanel.vue';
import NodePower from './NodePower.vue';

const props = defineProps({ variant: { type: String, default: 'footer' } }); // 'footer' | 'chip'
const sys = ref(null);
const open = ref(false);
const updating = ref(false);
let timer;
let fastTimer;

const load = async () => (sys.value = await api.get('/system').catch(() => sys.value));
onMounted(() => {
  load();
  timer = setInterval(load, 10 * 60e3);
});
onUnmounted(() => {
  clearInterval(timer);
  clearInterval(fastTimer);
});

const rel = computed(() => sys.value?.release);
const staleLibs = computed(() => sys.value?.asterisk?.libs || []);
// The node's clock against the update server's: off by 2 minutes or more, schedules run at the wrong
// time and apt refuses new updates. clockSync (timedatectl) says whether network time keeps it right.
const clockOff = computed(() => {
  const s = rel.value?.clockOffSec;
  return s != null && Math.abs(s) >= 120 ? s : null;
});
const fmtOff = (s) => {
  const m = Math.round(Math.abs(s) / 60);
  return `${m >= 120 ? `${Math.round(m / 6) / 10} hours` : `${m} min`} ${s < 0 ? 'slow' : 'fast'}`;
};
const noNtp = computed(() => sys.value?.clockSync && !sys.value.clockSync.ntp);
const fixingClock = ref(false);
async function fixClock() {
  const r = await attempt(() => api.post('/system/time-sync'), 'Setting the clock and turning network time on…');
  if (!r) return;
  fixingClock.value = true;
  // The helper takes a few seconds (a minute or more if it installs the time service), then the
  // dashboard measures the clock again.
  for (const wait of [8, 15, 30, 60, 120]) {
    await new Promise((ok) => setTimeout(ok, wait * 1000));
    await load();
    if (clockOff.value == null && !noNtp.value) break;
  }
  fixingClock.value = false;
}
const attention = computed(() => {
  if (clockOff.value != null) return `Clock ${fmtOff(clockOff.value)}`;
  if (sys.value?.reboot) return 'Reboot needed';
  if (staleLibs.value.length) return 'Restart Asterisk';
  if (['error', 'rolled-back'].includes(sys.value?.dashboard?.result)) return 'Update problem';
  if (rel.value?.available) return `allstarVCR ${rel.value.latest} available`;
  return null;
});

// The update restarts the dashboard: poll until the request is consumed and the run is recorded,
// then reload the page so this tab gets the new interface.
async function updateNow() {
  const startedRun = sys.value?.dashboard?.lastRun;
  const r = await attempt(() => api.post('/update/now'), 'Update started; the dashboard restarts in a minute or two');
  if (!r) return;
  updating.value = true;
  const deadline = Date.now() + 10 * 60e3;
  clearInterval(fastTimer);
  fastTimer = setInterval(async () => {
    await load();
    const d = sys.value?.dashboard;
    if ((d && d.lastRun !== startedRun && !sys.value.release?.requested) || Date.now() > deadline) {
      clearInterval(fastTimer);
      updating.value = false;
      if (d?.result === 'updated') location.reload();
      // Nothing installed: say why, instead of the button just coming back.
      else if (d && d.lastRun !== startedRun) toast(d.betaNote ? `Not updated: ${d.betaNote}.` : `${d.result}: ${d.message}`, d.betaNote || d.result === 'error' ? 'warn' : 'ok');
    }
  }, 5000);
}
const checkNow = async () => {
  await attempt(() => api.post('/update/check'));
  load();
};
// unattended-upgrades logs the host's local time without a zone (assumed to be the node's TIMEZONE)
const osWhen = (s) => (s ? s.slice(5, 16).replace('-', '/') : '');
const dash = computed(() => sys.value?.dashboard);
const footerText = computed(() => {
  if (!sys.value) return '';
  const os = sys.value.os ? `OS checked ${osWhen(sys.value.os.at)}` : 'OS updates: waiting for first run';
  const d = dash.value ? `dashboard ${dash.value.result} ${fmtStamp(dash.value.lastRun, prefs.h24)}` : 'dashboard: waiting for first run';
  return `Security updates · ${os} · ${d}`;
});
const resultCls = { ok: 'text-emerald-400', updated: 'text-emerald-400', skipped: 'text-zinc-400', 'rolled-back': 'text-warn-400', error: 'text-red-400' };
</script>

<template>
  <button
    v-if="props.variant === 'chip' && attention"
    class="badge py-1 text-zinc-950"
    :class="rel?.available && attention.endsWith('available') ? 'bg-sky-400 hover:bg-sky-300' : 'bg-warn-500 hover:bg-warn-400'"
    :title="`${attention}: click for details`"
    @click="open = true"
  >
    ⚠ {{ attention }}
  </button>
  <button v-else-if="props.variant === 'footer' && sys" class="hover:text-zinc-400 hover:underline" @click="open = true">
    {{ footerText }}
  </button>

  <Modal v-if="open" title="Updates" @close="open = false">
    <div v-if="sys" class="space-y-4 text-sm">
      <section v-if="clockOff != null || noNtp" class="rounded-md border border-warn-600 bg-warn-950/30 p-3">
        <div class="font-semibold text-warn-300">
          {{ clockOff != null ? `This node's clock is ${fmtOff(clockOff)}` : 'Network time is off on this node' }}
        </div>
        <p class="mt-1 text-xs text-zinc-300">
          Schedules follow the node's clock, so nets are linked and recorded at the wrong time, and updates are refused
          ("not valid yet"). Network time keeps the clock right by itself.
        </p>
        <button class="btn btn-primary btn-xs mt-2" :disabled="fixingClock" @click="fixClock">
          {{ fixingClock ? 'Fixing the clock…' : 'Fix the clock' }}
        </button>
      </section>
      <section v-if="rel" class="rounded-md border p-3" :class="rel.available ? 'border-sky-600 bg-sky-950/40' : 'border-zinc-800'">
        <div class="flex flex-wrap items-center gap-2">
          <div class="label">allstarVCR</div>
          <span class="font-mono text-zinc-200">{{ rel.current }}</span>
          <span v-if="rel.available" class="font-semibold text-sky-300">→ {{ rel.latest }} available</span>
          <span v-if="rel.available && rel.beta" class="badge bg-violet-500/20 text-violet-200">beta</span>
          <span v-else-if="rel.latest" class="text-emerald-400">up to date</span>
          <button class="btn btn-ghost btn-xs ml-auto" @click="checkNow">Check now</button>
        </div>
        <div v-if="rel.available && rel.notes" class="mt-2 whitespace-pre-line text-xs text-zinc-300">{{ rel.notes }}</div>
        <div v-if="rel.error" class="mt-1 text-xs text-zinc-500">{{ rel.error }}</div>
        <div v-if="dash?.betaNote" class="mt-2 rounded border border-warn-600/60 bg-warn-950/40 p-2 text-xs text-warn-200" role="alert">
          Last update ({{ fmtStamp(dash.lastRun, prefs.h24) }}): {{ dash.betaNote }}.
        </div>
        <div v-if="rel.available" class="mt-3 flex flex-wrap items-center gap-3">
          <button v-if="rel.repoConfigured" class="btn btn-sky btn-xs" :disabled="updating || rel.requested" @click="updateNow">
            {{ updating || rel.requested ? 'Updating…' : 'Update now' }}
          </button>
          <span class="text-xs text-zinc-400">
            <template v-if="!rel.repoConfigured">
              This node isn't connected to the update repository yet. On the node:
              <code class="font-mono">curl -fsSL https://apt.allstarvcr.com/setup.sh | sudo bash</code>
            </template>
            <template v-else>Installs at 4:30 AM automatically (if turned on). Links stay up; the dashboard restarts.</template>
          </span>
        </div>
      </section>
      <BetaPanel @changed="checkNow" />
      <div v-if="sys.reboot" class="rounded-md border border-warn-600 bg-warn-950/40 p-3 text-warn-200">
        <div class="font-semibold">A reboot is needed to finish installing updates</div>
        <div v-if="sys.reboot.packages.length" class="mt-1 font-mono text-xs">{{ sys.reboot.packages.join(', ') }}</div>
        <div class="mt-2 text-xs">Nothing reboots automatically. Reboot when no net is running:</div>
        <div class="mt-2"><NodePower compact suggest="reboot" /></div>
      </div>
      <div v-else-if="staleLibs.length" class="rounded-md border border-warn-600 bg-warn-950/40 p-3 text-warn-200">
        <div class="font-semibold">Asterisk is still running pre-update libraries</div>
        <div class="mt-1 font-mono text-xs">{{ staleLibs.join(', ') }}</div>
        <div class="mt-2 text-xs">
          The fixes take effect when Asterisk restarts. Links drop briefly, so do it between nets.
        </div>
        <div class="mt-2"><NodePower compact suggest="restart" /></div>
      </div>

      <section>
        <div class="label">Operating system (Debian security updates, 4:00 AM)</div>
        <div v-if="!sys.os" class="mt-1 text-zinc-500">No run recorded yet.</div>
        <div v-else class="mt-1 text-zinc-300">
          Last run {{ sys.os.at }} {{ tz.abbr }}:
          <span v-if="sys.os.packages.length" class="text-emerald-400">updated {{ sys.os.packages.join(', ') }}</span>
          <span v-else-if="sys.os.upToDate" class="text-emerald-400">already up to date</span>
          <span v-else class="text-zinc-400">nothing installed</span>
          <div v-for="e in sys.os.errors" :key="e" class="mt-1 font-mono text-xs text-red-400">{{ e }}</div>
        </div>
      </section>

      <section>
        <div class="label">Dashboard (allstarVCR releases, Node.js + packages, 4:30 AM)</div>
        <div v-if="!dash" class="mt-1 text-zinc-500">No run recorded yet. Node.js {{ sys.nodeVersion }}.</div>
        <div v-else class="mt-1 space-y-1 text-zinc-300">
          <div>
            Last run {{ fmtStamp(dash.lastRun, prefs.h24) }} {{ tz.abbr }}: <span :class="resultCls[dash.result]">{{ dash.result }}</span> · {{ dash.message }}
          </div>
          <div class="text-xs text-zinc-500">Running Node.js {{ sys.nodeVersion }}</div>
          <div v-if="dash.lastChange" class="text-xs">
            <div class="text-zinc-400">Last change {{ fmtStamp(dash.lastChange.at, prefs.h24) }}:</div>
            <ul class="ml-4 list-disc font-mono text-zinc-400">
              <li v-for="c in dash.lastChange.changes" :key="c">{{ c }}</li>
            </ul>
          </div>
          <div v-if="dash.audit" class="text-xs" :class="dash.audit.total ? 'text-warn-400' : 'text-emerald-400'">
            {{
              dash.audit.total
                ? `${dash.audit.total} known issue(s) need a major-version upgrade (${dash.audit.high} high, ${dash.audit.critical} critical); these aren't applied automatically`
                : 'No known vulnerabilities in dashboard packages'
            }}
          </div>
        </div>
      </section>

      <p class="border-t border-zinc-800 pt-3 text-xs text-zinc-500">
        What installs automatically: allstarVCR releases from apt.allstarvcr.com (signed), Debian security fixes (never Asterisk/ASL
        packages or other third-party repos), Node.js within the same major version, and npm minor/patch releases. The dashboard is health-checked after updating and rolled back if it
        doesn't come up. Nothing ever reboots on its own.
      </p>
    </div>
  </Modal>
</template>

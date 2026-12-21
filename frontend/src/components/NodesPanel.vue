<script setup>
import { ref, computed, onMounted, onUnmounted, watch } from 'vue';
import { api } from '../lib/api';
import { live } from '../lib/live';
import { attempt } from '../lib/toast';

/**
 * Settings -> Nodes: this station's AllStar nodes. The main node is your radio; recording nodes
 * are extra nodes (no radio) that let allstarVCR record several nets at the same time.
 * Adding or removing one is done by allstarVCR itself (AllStarLink's own setup code); no commands.
 */
const v = ref(null); // { nodes, asterisk, setup }
const adding = ref(false);
const number = ref('');
const password = ref('');
// 'auto': reuse a nearby node's password when the number is close to one (see below);
// 'same' / 'own': the operator chose.
const pwMode = ref('auto');
const confirmRemove = ref(null);
const confirmRestart = ref(false);
let timer = null;

const load = async () => {
  v.value = await api.get('/nodes').catch(() => v.value);
};
onMounted(() => {
  load();
  // While a change is being made, refresh every 2 seconds.
  timer = setInterval(() => v.value?.setup?.busy && load(), 2000);
});
onUnmounted(() => clearInterval(timer));
watch(() => live.rev.nodes, load);

const setup = computed(() => v.value?.setup || {});
const busy = computed(() => Boolean(setup.value.busy));
const spares = computed(() => (v.value?.nodes || []).filter((n) => !n.main));
// Spares split by role: recorders (+ the main node) stay in the top list; bridges get their own
// section at the bottom so a net/stream bridge is not mistaken for a recording node.
const topNodes = computed(() => (v.value?.nodes || []).filter((n) => n.main || n.role !== 'bridge'));
const bridges = computed(() => (v.value?.nodes || []).filter((n) => !n.main && n.role === 'bridge'));
const isPrivate = computed(() => /^\d+$/.test(number.value) && Number(number.value) < 2000);
/**
 * AllStarLink gives every node on the same server the same node password, and nodes requested for
 * one server usually get numbers next to each other (409180, 409181, 409182...). So a new number
 * close to one of this station's registered nodes reuses that node's password (the helper copies it
 * from Asterisk's registration; the browser never sees it). A number far from them is probably on
 * another server with its own password, so it is asked for.
 */
const NEAR = 20;
const validNumber = computed(() => /^[1-9]\d{3,6}$/.test(number.value));
const nearest = computed(() => {
  if (!validNumber.value) return null;
  const n = Number(number.value);
  let best = null;
  for (const x of v.value?.nodes || []) {
    const m = Number(x.number);
    if (m < 2000 || m === n) continue;
    if (!best || Math.abs(m - n) < Math.abs(Number(best) - n)) best = x.number;
  }
  return best;
});
const isNear = computed(() => nearest.value !== null && Math.abs(Number(nearest.value) - Number(number.value)) <= NEAR);
const usesSame = computed(
  () => validNumber.value && !isPrivate.value && nearest.value !== null && (pwMode.value === 'same' || (pwMode.value === 'auto' && isNear.value))
);
watch(number, () => (pwMode.value = 'auto'));
const canAdd = computed(() => validNumber.value && (isPrivate.value || usesSame.value || password.value.trim().length >= 6));
const busyText = computed(() => {
  const b = setup.value.busy;
  if (!b) return '';
  if (b.action === 'add') return `Setting up node ${b.number}…`;
  if (b.action === 'remove') return `Removing node ${b.number}…`;
  if (String(b.action).startsWith('wg-')) return 'Setting up 44Net Connect (see below)…';
  if (b.action === 'regmode') return 'Changing the AllStarLink registration (see below)…';
  return 'Restarting Asterisk… (about 30 seconds)';
});

async function add() {
  if (!canAdd.value) return;
  const body = usesSame.value
    ? { number: number.value.trim(), password: '', sameAs: nearest.value }
    : { number: number.value.trim(), password: password.value.trim() };
  const r = await attempt(() => api.post('/nodes/add', body), null);
  if (r) {
    v.value = r;
    password.value = '';
    number.value = '';
    pwMode.value = 'auto';
    adding.value = false;
  }
}
async function remove(n) {
  if (confirmRemove.value !== n.number) {
    confirmRemove.value = n.number;
    setTimeout(() => confirmRemove.value === n.number && (confirmRemove.value = null), 5000);
    return;
  }
  confirmRemove.value = null;
  const r = await attempt(() => api.del(`/nodes/${n.number}`), null);
  if (r) v.value = r;
}
async function restartNow() {
  if (!confirmRestart.value) {
    confirmRestart.value = true;
    setTimeout(() => (confirmRestart.value = false), 6000);
    return;
  }
  confirmRestart.value = false;
  const r = await attempt(() => api.post('/nodes/restart'), null);
  if (r) v.value = r;
}
async function rename(n, label) {
  if ((label || '') === n.label) return;
  const r = await attempt(() => api.put(`/nodes/${n.number}`, { label }), 'Name saved');
  if (r) v.value = r;
}
async function setRole(n, role) {
  const r = await attempt(
    () => api.put(`/nodes/${n.number}`, { role }),
    role === 'bridge' ? 'Moved to Bridges' : 'Moved to recording nodes'
  );
  if (r) v.value = r;
}

// Hide a connected node from the Connected-nodes list (e.g. a private hub or beacon room that stays
// linked). Cosmetic only: it is still linked and still counts for restart-safety and bridging.
const hideNumber = ref('');
const hiddenLinks = computed(() => v.value?.hiddenLinks || []);
const canHide = computed(() => /^\d{4,7}$/.test(hideNumber.value.trim()));
async function hideLink() {
  if (!canHide.value) return;
  const r = await attempt(() => api.post('/nodes/hidden', { number: hideNumber.value.trim() }), 'Hidden from the list');
  if (r) {
    v.value = r;
    hideNumber.value = '';
  }
}
async function unhideLink(n) {
  const r = await attempt(() => api.del(`/nodes/hidden/${n}`), null);
  if (r) v.value = r;
}
</script>

<template>
  <section class="panel p-4">
    <div class="panel-title">
      <span>Nodes</span>
      <span class="font-sans text-xs normal-case tracking-normal text-zinc-500">record several nets at the same time</span>
    </div>

    <div v-if="!v" class="text-sm text-zinc-500">Loading…</div>
    <template v-else>
      <ul class="divide-y divide-zinc-800/80">
        <li v-for="n in topNodes" :key="n.number" class="flex flex-wrap items-center gap-3 py-3">
          <span class="w-20 font-mono text-lg font-bold text-amber-400">{{ n.number }}</span>
          <div class="min-w-[12rem] flex-1">
            <input
              class="input py-1 text-sm"
              :value="n.label"
              maxlength="40"
              :aria-label="`Name for node ${n.number}`"
              @change="rename(n, $event.target.value)"
            />
            <div class="mt-1 text-xs text-zinc-500">
              <template v-if="n.main">Your main node (your radio). Used for everything you do by hand.</template>
              <template v-else-if="n.inAsterisk === false">Waiting for Asterisk to restart before it can be used.</template>
              <template v-else>Recording node: no radio, only listens. Records a net while other nodes are busy.</template>
            </div>
          </div>
          <span v-if="n.main" class="badge bg-emerald-500/15 text-emerald-300">main</span>
          <template v-else>
            <span v-if="n.inAsterisk === false" class="badge bg-warn-500/15 text-warn-300">not active yet</span>
            <span v-else class="badge bg-sky-500/15 text-sky-300">recording node</span>
            <button
              v-if="n.inAsterisk !== false"
              class="btn btn-xs btn-ghost"
              :disabled="busy"
              title="This node feeds a web stream or the net room, not recordings"
              @click="setRole(n, 'bridge')"
            >
              Use as bridge
            </button>
            <button
              v-if="!n.fromEnv"
              class="btn btn-xs"
              :class="confirmRemove === n.number ? 'btn-danger' : 'btn-ghost'"
              :disabled="busy || !setup.helperInstalled"
              @click="remove(n)"
            >
              {{ confirmRemove === n.number ? 'Click again to remove' : 'Remove' }}
            </button>
          </template>
        </li>
      </ul>

      <!-- Bridges: spare nodes that feed a web stream or the net room (always linked, not recorders). -->
      <div v-if="bridges.length" class="mt-5">
        <div class="panel-title">
          <span>Bridges</span>
          <span class="font-sans text-xs normal-case tracking-normal text-zinc-500">feed a web stream or the net room — not recording nodes</span>
        </div>
        <ul class="divide-y divide-zinc-800/80">
          <li v-for="n in bridges" :key="n.number" class="flex flex-wrap items-center gap-3 py-3">
            <span class="w-20 font-mono text-lg font-bold text-amber-400">{{ n.number }}</span>
            <div class="min-w-[12rem] flex-1">
              <input
                class="input py-1 text-sm"
                :value="n.label"
                maxlength="40"
                :aria-label="`Name for node ${n.number}`"
                @change="rename(n, $event.target.value)"
              />
              <div class="mt-1 text-xs text-zinc-500">
                Bridge: feeds a web stream or the net room and stays linked all the time. Not used for recording.
              </div>
            </div>
            <span class="badge bg-violet-500/15 text-violet-300">bridge</span>
            <button class="btn btn-xs btn-ghost" :disabled="busy" @click="setRole(n, 'recorder')">Use for recording</button>
            <button
              v-if="!n.fromEnv"
              class="btn btn-xs"
              :class="confirmRemove === n.number ? 'btn-danger' : 'btn-ghost'"
              :disabled="busy || !setup.helperInstalled"
              @click="remove(n)"
            >
              {{ confirmRemove === n.number ? 'Click again to remove' : 'Remove' }}
            </button>
          </li>
        </ul>
      </div>

      <!-- progress / result -->
      <div v-if="busy" class="mt-3 flex items-center gap-2 rounded-lg border border-sky-800 bg-sky-950/40 p-3 text-sm text-sky-200">
        <span class="h-2.5 w-2.5 animate-pulse rounded-full bg-sky-400"></span>{{ busyText }}
      </div>
      <div
        v-else-if="setup.lastResult && !setup.lastResult.ok"
        class="mt-3 rounded-lg border border-red-800 bg-red-950/40 p-3 text-sm text-red-200"
      >
        That did not work: {{ setup.lastResult.message }}
      </div>

      <div v-if="setup.restartNeeded && !busy" class="mt-3 rounded-lg border border-warn-700/70 bg-warn-950/30 p-3 text-sm">
        <div class="font-semibold text-warn-200">Almost done: Asterisk needs a restart</div>
        <p class="mt-1 text-zinc-300">
          allstarVCR restarts it by itself as soon as nothing is going on
          <template v-if="setup.waitingFor"> (right now {{ setup.waitingFor }})</template>.
          A restart drops all links for about half a minute.
        </p>
        <button class="btn btn-xs mt-2" :class="confirmRestart ? 'btn-danger' : 'btn-primary'" @click="restartNow">
          {{ confirmRestart ? 'Click again: restart now and drop all links' : 'Restart now' }}
        </button>
      </div>

      <!-- add -->
      <div v-if="!setup.helperInstalled" class="mt-4 rounded-lg border border-zinc-800 bg-zinc-950/60 p-3 text-sm text-zinc-400">
        This installation can't add nodes by itself yet. Update allstarVCR first, or ask someone to add a
        "HUB node w/no radio interface" with <code class="font-mono">sudo asl-menu</code>.
      </div>
      <template v-else>
        <button v-if="!adding" class="btn btn-primary mt-4" :disabled="busy" @click="adding = true">+ Add a recording node</button>
        <form v-else class="mt-4 space-y-4 rounded-lg border border-zinc-700 bg-zinc-950/60 p-4" @submit.prevent="add">
          <div class="text-sm font-semibold text-zinc-100">Add a recording node</div>
          <ol class="list-decimal space-y-2 pl-5 text-sm text-zinc-300">
            <li>
              Get another node number for this station from AllStarLink: sign in at
              <a href="https://www.allstarlink.org/portal/" target="_blank" rel="noopener" class="text-amber-400 hover:underline">allstarlink.org/portal</a>,
              open <b>Node Settings</b>, and request a new node on the same server as your main node
              ({{ live.config?.localNode }}). AllStarLink shows you its number. Nodes on the same server share
              one node password, so you usually don't need to type it again.
            </li>
            <li>Type them here and press <b>Add node</b>. allstarVCR sets everything up for you.</li>
          </ol>
          <div class="grid gap-3 sm:grid-cols-2">
            <label class="block">
              <span class="label">Node number</span>
              <input v-model.trim="number" class="input mt-1 font-mono text-lg tracking-widest" inputmode="numeric" maxlength="7" placeholder="e.g. 612345" autocomplete="off" />
            </label>
            <div v-if="usesSame" class="block">
              <span class="label">Node password</span>
              <div class="mt-1 rounded-md border border-emerald-800/60 bg-emerald-950/30 px-3 py-2 text-sm text-emerald-300">
                Same as node <b class="font-mono">{{ nearest }}</b>
              </div>
              <button type="button" class="mt-1 text-xs text-zinc-400 hover:text-amber-400 hover:underline" @click="pwMode = 'own'">
                Its password is different? Enter it
              </button>
            </div>
            <label v-else class="block">
              <span class="label">Node password</span>
              <input
                v-model="password"
                class="input mt-1 font-mono"
                type="password"
                autocomplete="new-password"
                :disabled="isPrivate"
                :placeholder="isPrivate ? 'not needed' : 'from the AllStarLink portal'"
              />
              <button
                v-if="!isPrivate && validNumber && nearest"
                type="button"
                class="mt-1 text-xs text-zinc-400 hover:text-amber-400 hover:underline"
                @click="pwMode = 'same'"
              >
                Same password as node {{ nearest }}
              </button>
            </label>
          </div>
          <p v-if="usesSame" class="text-xs text-zinc-400">
            AllStarLink gives every node on one server the same node password, so node {{ number }} uses node
            {{ nearest }}'s. allstarVCR copies it from your node's settings.
          </p>
          <p v-else-if="validNumber && !isPrivate && nearest && pwMode === 'auto'" class="text-xs text-warn-400">
            {{ number }} isn't close to your other nodes, so it is probably on a different AllStarLink server with
            its own node password. Copy it from the portal's Node Settings.
          </p>
          <p v-if="isPrivate" class="text-xs text-warn-400">
            Numbers 1000-1999 are private nodes. They need no password, but public nets usually won't accept a link from them.
            To record public nets, use a registered number from the portal.
          </p>
          <div class="flex justify-end gap-2">
            <button type="button" class="btn btn-ghost" @click="adding = false">Cancel</button>
            <button class="btn btn-primary" :disabled="!canAdd || busy">Add node</button>
          </div>
        </form>
      </template>

      <!-- hide connected nodes from the list -->
      <div class="mt-6 border-t border-zinc-800/80 pt-4">
        <div class="text-sm font-semibold text-zinc-100">Hidden connected nodes</div>
        <p class="mt-1 text-xs text-zinc-500">
          Keep a connected node out of the Connected-nodes list &mdash; handy for a private hub or beacon
          room that stays linked all the time. It stays linked and still counts for recording and restarts;
          it just isn't shown.
        </p>
        <ul v-if="hiddenLinks.length" class="mt-3 flex flex-wrap gap-2">
          <li v-for="n in hiddenLinks" :key="n" class="flex items-center gap-2 rounded-md border border-zinc-700 bg-zinc-950/60 px-2.5 py-1">
            <span class="font-mono text-sm text-amber-400">{{ n }}</span>
            <button class="text-zinc-500 hover:text-red-400" :aria-label="`Show node ${n} again`" title="Show again" @click="unhideLink(n)">&times;</button>
          </li>
        </ul>
        <form class="mt-3 flex items-end gap-2" @submit.prevent="hideLink">
          <label class="block">
            <span class="label">Node number to hide</span>
            <input v-model.trim="hideNumber" class="input mt-1 w-40 font-mono tracking-widest" inputmode="numeric" maxlength="7" placeholder="e.g. 1977" autocomplete="off" />
          </label>
          <button class="btn btn-ghost" :disabled="!canHide">Hide</button>
        </form>
      </div>
    </template>
  </section>
</template>

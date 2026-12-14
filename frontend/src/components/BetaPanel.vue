<script setup>
import { ref, computed, onMounted, onUnmounted } from 'vue';
import { api } from '../lib/api';
import { attempt } from '../lib/toast';

/**
 * Updates > Beta testing. A tester pastes the code they were given (one per tester, made with
 * beta-tester.sh on the update server); the node then installs beta builds as well as releases,
 * whichever is newer. The root helper keeps the code in a root-only apt login file.
 */
const emit = defineEmits(['changed']);
const v = ref(null);
const open = ref(false);
const code = ref('');
const confirmLeave = ref(false);
let timer = null;

const load = async () => {
  const was = v.value?.busy;
  v.value = await api.get('/beta').catch(() => v.value);
  if (was && !v.value?.busy) emit('changed');
};
onMounted(() => {
  load();
  timer = setInterval(() => v.value?.busy && load(), 2000);
});
onUnmounted(() => clearInterval(timer));

const busy = computed(() => Boolean(v.value?.busy));
const codeOk = computed(() => /^[a-z0-9]{1,20}(_[0-9]{1,2})?-[a-z2-9]{16}$/.test(code.value.trim().toLowerCase()));

async function join() {
  if (!codeOk.value || busy.value) return;
  const r = await attempt(() => api.post('/beta', { code: code.value.trim().toLowerCase() }), null);
  if (r) {
    v.value = r;
    code.value = '';
  }
}
async function leave() {
  confirmLeave.value = false;
  const r = await attempt(() => api.del('/beta'), null);
  if (r) v.value = r;
}
</script>

<template>
  <section v-if="v" class="rounded-md border p-3" :class="v.joined ? 'border-violet-600/70 bg-violet-950/30' : 'border-zinc-800'">
    <div class="flex flex-wrap items-center gap-2">
      <div class="label" :class="v.joined && '!text-violet-300'">Beta testing</div>
      <span v-if="v.joined" class="badge bg-violet-500/20 text-violet-200">tester {{ v.login }}</span>
      <button v-else-if="!open && !busy" class="ml-auto text-xs text-zinc-400 hover:text-zinc-200" @click="open = true">Have a beta tester code?</button>
    </div>

    <div v-if="busy" class="mt-2 flex items-center gap-2 text-xs text-violet-200">
      <span class="h-2 w-2 animate-pulse rounded-full bg-violet-400"></span>
      {{ v.busy.action === 'beta-join' ? 'Checking the code and turning beta testing on…' : 'Leaving beta testing…' }}
    </div>

    <template v-else-if="v.joined">
      <p class="mt-2 text-xs text-zinc-300">
        This node gets beta builds as well as normal releases, whichever is newer: they install like any update (at 4:30 AM, or
        Update now). When a new release comes out, the node moves to it by itself.
      </p>
      <div class="mt-2 flex flex-wrap items-center gap-2">
        <button v-if="!confirmLeave" class="btn btn-xs" @click="confirmLeave = true">Leave beta testing</button>
        <template v-else>
          <span class="text-xs text-zinc-300">Go back to the current release now?</span>
          <button class="btn btn-xs btn-danger" @click="leave">Leave</button>
          <button class="btn btn-ghost btn-xs" @click="confirmLeave = false">Stay</button>
        </template>
      </div>
    </template>

    <form v-else-if="open" class="mt-2 space-y-2" @submit.prevent="join">
      <p class="text-xs text-zinc-400">
        Beta testers try new features before they're released. Paste the code you were given; it's checked with the update server
        and stored only where the system can read it.
      </p>
      <div class="flex gap-2">
        <input
          v-model="code"
          class="input py-1.5 font-mono text-xs"
          placeholder="yourname-xxxxxxxxxxxxxxxx"
          autocomplete="off"
          spellcheck="false"
          aria-label="Beta tester code"
        />
        <button class="btn btn-xs border-violet-600 bg-violet-700 hover:bg-violet-600" :disabled="!codeOk || !v.helperInstalled || v.otherBusy">Join</button>
      </div>
    </form>

    <p v-if="v.lastResult && !busy" class="mt-2 text-xs" :class="v.lastResult.ok ? 'text-zinc-400' : 'text-red-400'">{{ v.lastResult.message }}</p>
    <p v-if="!v.helperInstalled && (open || v.joined)" class="mt-2 text-xs text-zinc-500">This installation can't do this by itself yet: update allstarVCR first.</p>
  </section>
</template>

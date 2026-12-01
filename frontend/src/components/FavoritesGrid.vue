<script setup>
import { ref, reactive, computed, onMounted } from 'vue';
import { api } from '../lib/api';
import { live } from '../lib/live';
import { attempt } from '../lib/toast';
import { nodeActions } from '../lib/node-actions';
import { favorites, loadFavorites } from '../lib/favorites';

const favs = computed(() => favorites.list);
const editing = ref(false);
const form = reactive({ node: '', label: '' });
onMounted(loadFavorites);

const links = computed(() => new Map((live.status?.connections || []).map((c) => [c.node, c])));

async function add() {
  const r = await attempt(() => api.post('/favorites', { ...form }), 'Favorite added');
  if (r) {
    form.node = '';
    form.label = '';
  }
}
const remove = (f) => attempt(() => api.del(`/favorites/${f.id}`), `Removed ${f.node}`);
const rename = (f, label) => attempt(() => api.put(`/favorites/${f.id}`, { label }));

function cardState(f) {
  const st = live.favStats[f.node] || {};
  const link = links.value.get(f.node);
  return { st, link, keyed: Boolean(link?.keyed || st.keyed) };
}
</script>

<template>
  <section class="panel p-4">
    <div class="panel-title">
      <span>Favorites · Speed Dial</span>
      <button class="btn btn-ghost btn-xs normal-case tracking-normal" @click="editing = !editing">{{ editing ? 'Done' : 'Edit' }}</button>
    </div>

    <div class="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-6">
      <div
        v-for="f in favs"
        :key="f.id"
        class="flex flex-col gap-2 rounded-lg border bg-zinc-950/70 p-3 transition"
        :class="[
          cardState(f).keyed ? 'border-red-500/80 shadow-glow-red' : cardState(f).link ? 'border-amber-500/70 shadow-glow-amber' : 'border-zinc-800',
        ]"
      >
        <div class="flex items-start justify-between gap-2">
          <div class="min-w-0">
            <div class="font-mono text-xl font-bold tracking-wider text-zinc-100">{{ f.node }}</div>
            <input
              v-if="editing"
              :value="f.label"
              class="input mt-1 px-2 py-1 text-xs"
              placeholder="Label"
              @change="rename(f, $event.target.value)"
            />
            <div v-else class="truncate text-sm font-medium text-amber-300">{{ f.label || cardState(f).st.callsign || 'Node ' + f.node }}</div>
          </div>
          <div class="flex shrink-0 flex-col items-end gap-1">
            <span v-if="cardState(f).st.private" class="badge bg-zinc-800 text-zinc-500">private</span>
            <span v-else-if="cardState(f).st.online === true" class="badge bg-emerald-500/15 text-emerald-400"><i class="h-1.5 w-1.5 rounded-full bg-emerald-400"></i>online</span>
            <span v-else-if="cardState(f).st.online === false" class="badge bg-zinc-800 text-zinc-500">offline</span>
            <span v-else class="badge bg-zinc-800 text-zinc-600">—</span>
            <span v-if="cardState(f).keyed" class="badge animate-pulse bg-red-600 text-white">keyed</span>
            <span v-if="cardState(f).link" class="badge bg-amber-500/20 text-amber-300">{{ cardState(f).link.mode }}</span>
          </div>
        </div>
        <div class="truncate text-xs text-zinc-500" :title="cardState(f).st.description">
          <span class="font-mono text-zinc-400">{{ cardState(f).st.callsign }}</span>
          {{ cardState(f).st.description || cardState(f).st.location }}
          <span v-if="cardState(f).st.links" class="text-zinc-600"> · {{ cardState(f).st.links }} links</span>
        </div>
        <div class="mt-auto grid grid-cols-3 gap-1">
          <template v-if="!editing">
            <button class="btn btn-xs btn-green" title="Connect (transceive)" @click="nodeActions.connect(f.node, 'transceive')">Connect</button>
            <button class="btn btn-xs btn-sky" title="Monitor only" @click="nodeActions.connect(f.node, 'monitor')">Monitor</button>
            <button class="btn btn-xs" :disabled="!cardState(f).link" title="Disconnect" @click="nodeActions.disconnect(f.node)">Drop</button>
          </template>
          <button v-else class="btn btn-xs btn-danger col-span-3" @click="remove(f)">Remove</button>
        </div>
      </div>

      <form class="flex flex-col gap-2 rounded-lg border border-dashed border-zinc-700 p-3" @submit.prevent="add">
        <div class="label">Add favorite</div>
        <input v-model="form.node" class="input font-mono" inputmode="numeric" placeholder="Node #" />
        <input v-model="form.label" class="input" placeholder="Label (e.g. WIN System)" maxlength="40" />
        <button class="btn btn-primary btn-xs mt-auto" :disabled="!/^\d{3,7}$/.test(form.node)">+ Add</button>
      </form>
    </div>
    <p class="mt-3 text-[11px] text-zinc-600">
      Tip: click the ☆ next to a node (Connected Nodes, Quick Connect, or a net in the Net Guide) to add it here.
      <template v-if="!live.config?.amiMock">Online/keyed status from stats.allstarlink.org, refreshed every 2 minutes.</template>
    </p>
  </section>
</template>

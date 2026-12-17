<script setup>
/**
 * Help: the user guide, inside the dashboard. Laid out like the Help of a desktop program: Contents, an
 * A to Z Index and Search on the left, the guide on the right. The text is src/help/user-guide.md, the
 * same file the guide page on allstarvcr.com is made from (tools/build-guide-page.mjs); the install
 * steps are left out here, since a node showing this page is already installed.
 * The whole guide is in the program: it works with no internet.
 */
import { computed, nextTick, onMounted, ref } from 'vue';
import md from '../help/user-guide.md?raw';
import { parseGuide, buildIndex, searchGuide } from '../lib/guide';
import { live } from '../lib/live';

const guide = parseGuide(md, 'app');
const chapters = guide.sections.filter((s) => s.level === 2);
const byId = new Map(guide.sections.map((s) => [s.id, s]));
const fullIndex = buildIndex(guide.sections);

const tabs = [
  { id: 'contents', label: 'Contents' },
  { id: 'index', label: 'Index' },
  { id: 'search', label: 'Search' },
];
const tab = ref('contents');
const q = ref('');
const current = ref('');

// Index: typing narrows it to the entries that hold what was typed (in the word or under it).
const index = computed(() => {
  const want = q.value.trim().toLowerCase();
  if (!want) return fullIndex;
  const out = [];
  for (const g of fullIndex) {
    const entries = [];
    for (const e of g.entries) {
      if (e.term.toLowerCase().includes(want)) entries.push(e);
      else {
        const subs = e.subs.filter((s) => s.sub.toLowerCase().includes(want));
        if (subs.length) entries.push({ ...e, subs });
      }
    }
    if (entries.length) out.push({ letter: g.letter, entries });
  }
  return out;
});
const found = computed(() => searchGuide(guide.sections, q.value));
const where = (s) => (s.parent ? byId.get(s.parent)?.title : '');

function go(id, smooth = true) {
  const el = document.getElementById(id);
  if (!el) return;
  current.value = id;
  el.scrollIntoView({ behavior: smooth ? 'smooth' : 'auto', block: 'start' });
  history.replaceState(history.state, '', `#${id}`);
}
function letter(l) {
  document.getElementById(`help-letter-${l}`)?.scrollIntoView({ block: 'start' });
}
const top = () => {
  current.value = '';
  window.scrollTo({ top: 0, behavior: 'smooth' });
  history.replaceState(history.state, '', location.pathname);
};
// A link to one part of the guide (/help#net-guide) opens at that part.
onMounted(() => {
  const id = decodeURIComponent(location.hash.slice(1));
  if (id && byId.has(id)) nextTick(() => go(id, false));
});
</script>

<template>
  <div class="grid items-start gap-4 lg:grid-cols-[19rem_minmax(0,1fr)]">
    <aside class="panel flex max-h-[60vh] flex-col p-3 lg:sticky lg:top-24 lg:max-h-[calc(100vh-7.5rem)]" aria-label="Help topics">
      <div class="mb-2 flex gap-1" role="tablist">
        <button v-for="t in tabs" :key="t.id" role="tab" :aria-selected="tab === t.id" class="pill flex-1" :class="tab === t.id ? 'pill-on' : 'pill-off'" @click="tab = t.id">
          {{ t.label }}
        </button>
      </div>

      <template v-if="tab === 'contents'">
        <nav class="min-h-0 flex-1 overflow-y-auto pr-1 text-sm" aria-label="Contents">
          <div v-for="c in chapters" :key="c.id" class="mb-1">
            <a :href="`#${c.id}`" class="help-link font-semibold" :class="current === c.id ? 'help-link-on' : 'text-zinc-200'" @click.prevent="go(c.id)">{{ c.title }}</a>
            <a v-for="s in c.children" :key="s.id" :href="`#${s.id}`" class="help-link pl-5" :class="current === s.id ? 'help-link-on' : 'text-zinc-400'" @click.prevent="go(s.id)">{{ s.title }}</a>
          </div>
        </nav>
      </template>

      <template v-else-if="tab === 'index'">
        <input v-model="q" type="search" class="input mb-2" placeholder="Type a word to find it" aria-label="Find in the index" />
        <div v-if="!q.trim()" class="mb-2 flex flex-wrap gap-0.5" aria-label="Jump to a letter">
          <button v-for="g in fullIndex" :key="g.letter" class="rounded px-1.5 py-0.5 font-mono text-xs text-zinc-400 hover:bg-zinc-800 hover:text-amber-400" @click="letter(g.letter)">{{ g.letter }}</button>
        </div>
        <nav class="min-h-0 flex-1 overflow-y-auto pr-1 text-sm" aria-label="Index">
          <p v-if="!index.length" class="px-2 py-1 text-zinc-500">Nothing in the index matches. Try Search.</p>
          <section v-for="g in index" :key="g.letter" class="mb-2">
            <h3 :id="`help-letter-${g.letter}`" class="label border-b border-zinc-800 px-2 pb-0.5 text-amber-400">{{ g.letter }}</h3>
            <template v-for="e in g.entries" :key="e.term">
              <a v-if="e.id" :href="`#${e.id}`" class="help-link" :class="current === e.id ? 'help-link-on' : 'text-zinc-300'" @click.prevent="go(e.id)">{{ e.term }}</a>
              <div v-else class="px-2 py-0.5 text-zinc-300">{{ e.term }}</div>
              <a v-for="s in e.subs" :key="s.sub + s.id" :href="`#${s.id}`" class="help-link pl-6" :class="current === s.id ? 'help-link-on' : 'text-zinc-400'" @click.prevent="go(s.id)">{{ s.sub }}</a>
            </template>
          </section>
        </nav>
      </template>

      <template v-else>
        <input v-model="q" type="search" class="input mb-2" placeholder="Search the guide" aria-label="Search the guide" />
        <nav class="min-h-0 flex-1 overflow-y-auto pr-1 text-sm" aria-label="Search results">
          <p v-if="q.trim().length < 2" class="px-2 py-1 text-zinc-500">Type a word or two, such as “record” or “USB drive”.</p>
          <p v-else-if="!found.length" class="px-2 py-1 text-zinc-500">Nothing found. Try another word, or look in the Index.</p>
          <a v-for="s in found" :key="s.id" :href="`#${s.id}`" class="help-link" :class="current === s.id ? 'help-link-on' : 'text-zinc-300'" @click.prevent="go(s.id)">
            {{ s.title }}
            <span v-if="where(s)" class="block text-[11px] text-zinc-500">{{ where(s) }}</span>
          </a>
        </nav>
      </template>
    </aside>

    <article class="panel help-doc min-w-0 p-5 text-sm">
      <header class="mb-4 border-b border-zinc-800 pb-3">
        <h1 class="text-xl font-semibold text-zinc-100">{{ guide.title }}</h1>
        <p class="!my-1 text-xs text-zinc-500">For allstarVCR v{{ live.config?.version }}. This guide is part of the program and updates with it.</p>
      </header>
      <div v-html="guide.intro"></div>
      <template v-for="s in guide.sections" :key="s.id">
        <div v-if="s.level === 2" class="mt-8 flex items-baseline justify-between gap-3 border-b border-zinc-800 pb-1">
          <h2 :id="s.id" class="scroll-mt-28 text-lg font-semibold text-amber-400">{{ s.title }}</h2>
          <button class="shrink-0 text-[11px] text-zinc-500 hover:text-zinc-200" @click="top">↑ Top</button>
        </div>
        <h3 v-else :id="s.id" class="mt-5 scroll-mt-28 text-base font-semibold text-zinc-100">{{ s.title }}</h3>
        <div v-html="s.html"></div>
      </template>
    </article>
  </div>
</template>

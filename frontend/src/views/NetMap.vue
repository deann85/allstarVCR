<script setup>
// The network map: this station and everything linked to it, on the globe ("Map") or as rings
// around the station ("Web", which also shows nodes that have no location). Every colour comes from
// the theme variables, so it follows whichever theme the browser uses.
import { ref, shallowRef, computed, onMounted, onUnmounted, watch, nextTick } from 'vue';
import { api } from '../lib/api';
import { live } from '../lib/live';
import { prefs, fmtDuration } from '../lib/ct';
import { attempt } from '../lib/toast';
import { nodeActions } from '../lib/node-actions';
import { loadGeo, loadDetail, makeProjection, backdrop, arc } from '../lib/net-geo';
import { radialLayout } from '../lib/net-layout';

if (!['map', 'web'].includes(prefs.mapView)) prefs.mapView = 'map';
if (typeof prefs.mapLabels !== 'string') prefs.mapLabels = 'auto';

const data = ref(null);
const error = ref('');
const geo = shallowRef(null); // { d3, topo }
const proj = shallowRef(null);
const art = shallowRef(null); // backdrop paths
const detailOn = ref(false);
const box = ref(null);
const size = ref({ w: 900, h: 520 });
const cam = ref({ k: 1, x: 0, y: 0 }); // screen = base * k + (x, y)
const moved = ref(false); // the user panned or zoomed: stop re-fitting on their own
const selected = ref('');
const locForm = ref(false);
const locText = ref('');
const locBusy = ref(false);

const view = computed(() => prefs.mapView);

// ------------------------------------------------------------ data

let timer = null;
async function load() {
  if (document.hidden) return;
  try {
    data.value = await api.get('/map');
    error.value = '';
  } catch (e) {
    error.value = e.message;
  }
}

onMounted(async () => {
  load();
  timer = setInterval(load, 3000);
  try {
    geo.value = await loadGeo();
  } catch (e) {
    error.value = `The map drawing files could not be loaded (${e.message}). The Web view still works.`;
    if (view.value === 'map') prefs.mapView = 'web';
  }
  measure();
  ro = new ResizeObserver(measure);
  if (box.value) ro.observe(box.value);
});
let ro = null;
onUnmounted(() => {
  clearInterval(timer);
  ro?.disconnect();
  cancelAnimationFrame(anim);
});

// Keyed state arrives over the websocket, so a transmitting link lights up at once.
const keyedNow = computed(() => {
  const s = new Set();
  const all = live.status?.nodes || (live.status ? { main: live.status } : {});
  for (const st of Object.values(all)) for (const c of st?.connections || []) if (c.keyed) s.add(String(c.node));
  return s;
});
const homeKeyed = (h) => {
  const st = live.status?.nodes?.[h.node] || (h.main ? live.status : null);
  return st ? Boolean(st.txKeyed || st.rxKeyed) : h.txKeyed || h.rxKeyed;
};

// ------------------------------------------------------------ geometry

function measure() {
  const r = box.value?.getBoundingClientRect();
  if (!r || !r.width) return;
  size.value = { w: Math.round(r.width), h: Math.round(r.height) };
}

watch([size, geo], () => {
  if (!geo.value) return;
  proj.value = makeProjection(geo.value.d3, size.value.w, size.value.h);
  art.value = backdrop(geo.value, proj.value, detailOn.value);
  if (!moved.value) fit(false);
});

const lonlat = (o) => (o && o.lat != null && o.lon != null ? [o.lon, o.lat] : null);

/** Base position (before pan/zoom) of every node and home in the current view. */
const base = computed(() => {
  const d = data.value;
  const out = new Map();
  if (!d) return out;
  if (view.value === 'map') {
    if (!proj.value) return out;
    for (const o of [...d.homes, ...d.nodes]) {
      const ll = lonlat(o);
      const p = ll && proj.value(ll);
      if (p) out.set(o.node, p);
    }
    return out;
  }
  const lay = radialLayout({ homes: d.homes, nodes: d.nodes, edges: d.edges, size: size.value });
  for (const [k, v] of lay) out.set(k, [v.x, v.y]);
  return out;
});

const scr = (p) => [p[0] * cam.value.k + cam.value.x, p[1] * cam.value.k + cam.value.y];

// ------------------------------------------------------------ camera

let anim = 0;
function goTo(t, animate = true) {
  cancelAnimationFrame(anim);
  if (!animate) {
    cam.value = t;
    return;
  }
  const from = { ...cam.value };
  const t0 = performance.now();
  const step = (now) => {
    const u = Math.min(1, (now - t0) / 450);
    const e = 1 - (1 - u) ** 3;
    // zoom in log space so it feels even
    const k = Math.exp(Math.log(from.k) + (Math.log(t.k) - Math.log(from.k)) * e);
    cam.value = { k, x: from.x + (t.x - from.x) * e, y: from.y + (t.y - from.y) * e };
    if (u < 1) anim = requestAnimationFrame(step);
  };
  anim = requestAnimationFrame(step);
}

/** Frame everything that has a place on the map (or the whole picture, in the Web view). */
function fit(animate = true) {
  const { w, h } = size.value;
  const pts = [...base.value.values()];
  if (!pts.length) return goTo({ k: 1, x: 0, y: 0 }, animate);
  let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [x, y] of pts) {
    x0 = Math.min(x0, x);
    y0 = Math.min(y0, y);
    x1 = Math.max(x1, x);
    y1 = Math.max(y1, y);
  }
  const pad = view.value === 'web' ? 36 : 70;
  const bw = Math.max(x1 - x0, 1);
  const bh = Math.max(y1 - y0, 1);
  const k = Math.min(Math.max(1, Math.min((w - pad * 2) / bw, (h - pad * 2) / bh)), view.value === 'web' ? 3 : pts.length === 1 ? 5 : 40);
  goTo({ k, x: w / 2 - k * ((x0 + x1) / 2), y: h / 2 - k * ((y0 + y1) / 2) }, animate);
}

function zoomAt(factor, cx = size.value.w / 2, cy = size.value.h / 2) {
  moved.value = true;
  cancelAnimationFrame(anim);
  const c = cam.value;
  const k = Math.min(120, Math.max(0.7, c.k * factor));
  const f = k / c.k;
  cam.value = { k, x: cx - (cx - c.x) * f, y: cy - (cy - c.y) * f };
}

// Fit when the first places arrive or the view changes, unless the user has moved the map.
const placed = computed(() => base.value.size);
watch(placed, (n, o) => {
  if (!moved.value && n !== o) fit();
});
watch(view, async () => {
  moved.value = false;
  selected.value = '';
  await nextTick();
  fit(false);
});
// Zoomed far in: fetch the finer coastline once.
watch(
  () => cam.value.k,
  async (k) => {
    if (k > 4 && !detailOn.value && geo.value && view.value === 'map') {
      detailOn.value = true;
      if (await loadDetail()) art.value = backdrop(geo.value, proj.value, true);
    }
  }
);

// ------------------------------------------------------------ pointer: drag, pinch, wheel

const pointers = new Map();
let drag = null;
let pinch = 0;
let wasDrag = false;

function onDown(e) {
  if (e.target.closest('.ui')) return;
  pointers.set(e.pointerId, [e.clientX, e.clientY]);
  drag = { x: e.clientX, y: e.clientY, cx: cam.value.x, cy: cam.value.y, on: false };
  wasDrag = false;
  if (pointers.size === 2) pinch = dist();
}
function dist() {
  const [a, b] = [...pointers.values()];
  return Math.hypot(a[0] - b[0], a[1] - b[1]);
}
function onMove(e) {
  if (!pointers.has(e.pointerId)) return;
  pointers.set(e.pointerId, [e.clientX, e.clientY]);
  const r = box.value.getBoundingClientRect();
  if (pointers.size === 2) {
    const d = dist();
    if (pinch) {
      const [a, b] = [...pointers.values()];
      zoomAt(d / pinch, (a[0] + b[0]) / 2 - r.left, (a[1] + b[1]) / 2 - r.top);
    }
    pinch = d;
    wasDrag = true;
    return;
  }
  if (!drag) return;
  const dx = e.clientX - drag.x;
  const dy = e.clientY - drag.y;
  if (!drag.on && Math.hypot(dx, dy) < 5) return;
  if (!drag.on) {
    drag.on = true;
    wasDrag = true;
    moved.value = true;
    cancelAnimationFrame(anim);
    e.currentTarget.setPointerCapture?.(e.pointerId);
  }
  cam.value = { ...cam.value, x: drag.cx + dx, y: drag.cy + dy };
}
function onUp(e) {
  pointers.delete(e.pointerId);
  if (pointers.size < 2) pinch = 0;
  if (!pointers.size) drag = null;
  setTimeout(() => (wasDrag = false), 0); // the click that ends a drag has been delivered by now
}
function onWheel(e) {
  const r = box.value.getBoundingClientRect();
  zoomAt(Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0016)), e.clientX - r.left, e.clientY - r.top);
}
function onDbl(e) {
  if (e.target.closest('.ui')) return;
  const r = box.value.getBoundingClientRect();
  zoomAt(2, e.clientX - r.left, e.clientY - r.top);
}
function pick(n) {
  if (wasDrag) return;
  selected.value = selected.value === n ? '' : n;
}

// ------------------------------------------------------------ what to draw

const nodeById = computed(() => new Map((data.value?.nodes || []).map((n) => [n.node, n])));
const homeById = computed(() => new Map((data.value?.homes || []).map((n) => [n.node, n])));
const labelOf = (o) => o.callsign || o.node;

const nodeClass = (n) => {
  if (!n.direct) return 'far';
  return { T: 't', R: 'r', L: 'l', C: 'c' }[n.modeCode] || 't';
};

const shapes = computed(() => {
  const d = data.value;
  if (!d) return { edges: [], nodes: [] };
  const mapView = view.value === 'map';
  const edges = [];
  for (const e of d.edges) {
    const a = base.value.get(e.a);
    const b = base.value.get(e.b);
    if (!a || !b) continue;
    let path = '';
    if (mapView) {
      const A = lonlat(homeById.value.get(e.a) || nodeById.value.get(e.a));
      const B = lonlat(homeById.value.get(e.b) || nodeById.value.get(e.b));
      path = A && B && geo.value ? arc(geo.value, proj.value, A, B, size.value.w) : '';
    } else {
      const mx = (a[0] + b[0]) / 2;
      const my = (a[1] + b[1]) / 2;
      const nx = -(b[1] - a[1]) * 0.12;
      const ny = (b[0] - a[0]) * 0.12;
      path = `M${a[0]},${a[1]}Q${mx + nx},${my + ny} ${b[0]},${b[1]}`;
    }
    if (!path) continue;
    const far = nodeById.value.get(e.b);
    const keyed = e.live && keyedNow.value.has(e.b);
    edges.push({
      id: `${e.a}-${e.b}`,
      path,
      cls: [e.live ? 'live' : 'seen', e.live && `m-${e.mode || 'T'}`, keyed && 'keyed', (selected.value === e.a || selected.value === e.b) && 'sel'].filter(Boolean).join(' '),
      far: Boolean(far && !far.direct),
    });
  }
  edges.sort((p, q) => Number(p.cls.includes('live')) - Number(q.cls.includes('live')) || Number(p.cls.includes('keyed')) - Number(q.cls.includes('keyed')));

  const nodes = [];
  for (const n of d.nodes) {
    const p = base.value.get(n.node);
    if (!p) continue;
    const [sx, sy] = scr(p);
    nodes.push({ ...n, sx, sy, home: false, cls: [nodeClass(n), keyedNow.value.has(n.node) && 'keyed', selected.value === n.node && 'sel'].filter(Boolean).join(' '), r: n.direct ? 6 : 3.4 });
  }
  nodes.sort((a, b) => Number(a.direct) - Number(b.direct) || Number(keyedNow.value.has(a.node)) - Number(keyedNow.value.has(b.node)));
  for (const h of d.homes) {
    const p = base.value.get(h.node);
    if (!p) continue;
    const [sx, sy] = scr(p);
    nodes.push({ ...h, sx, sy, home: true, cls: ['home', homeKeyed(h) && 'keyed', selected.value === h.node && 'sel'].filter(Boolean).join(' '), r: 7.5 });
  }
  return { edges, nodes };
});

/** Names next to dots: this station, links and anything transmitting first; others only if they fit. */
const labels = computed(() => {
  const mode = prefs.mapLabels;
  if (mode === 'off') return [];
  const rank = (n) => (n.home ? 0 : selected.value === n.node ? 1 : keyedNow.value.has(n.node) ? 2 : n.direct ? 3 : 4);
  const list = shapes.value.nodes.filter((n) => mode === 'all' || rank(n) <= 3 || (mode === 'auto' && cam.value.k > 4)).sort((a, b) => rank(a) - rank(b));
  const { w, h } = size.value;
  const taken = [];
  const out = [];
  for (const n of list) {
    if (n.sx < -40 || n.sy < -20 || n.sx > w + 40 || n.sy > h + 20) continue;
    const text = labelOf(n);
    const bw = text.length * 6.6 + 6;
    const left = n.sx > w - bw - 24;
    const rect = { x: left ? n.sx - n.r - 5 - bw : n.sx + n.r + 5, y: n.sy - 8, w: bw, h: 16 };
    if (rank(n) > 1 && taken.some((t) => rect.x < t.x + t.w && rect.x + rect.w > t.x && rect.y < t.y + t.h && rect.y + rect.h > t.y)) continue;
    taken.push(rect);
    out.push({ id: n.node, text, x: left ? n.sx - n.r - 5 : n.sx + n.r + 5, y: n.sy + 4, anchor: left ? 'end' : 'start', cls: n.home ? 'home' : n.direct ? 'direct' : '' });
  }
  return out;
});

const unlocated = computed(() => (data.value?.nodes || []).filter((n) => !base.value.has(n.node)));
const sel = computed(() => (selected.value ? nodeById.value.get(selected.value) || homeById.value.get(selected.value) || null : null));
const selIsHome = computed(() => Boolean(sel.value && homeById.value.has(sel.value.node)));
const needLocation = computed(() => view.value === 'map' && data.value && !data.value.homes.some((h) => h.lat != null));
const idle = computed(() => data.value && !data.value.nodes.length);
const directCount = computed(() => (data.value?.nodes || []).filter((n) => n.direct).length);

// ------------------------------------------------------------ actions

async function saveLocation() {
  locBusy.value = true;
  const r = await attempt(() => api.put('/map/location', { value: locText.value }), locText.value.trim() ? 'Location saved' : 'Location cleared');
  locBusy.value = false;
  if (r) {
    data.value = r;
    locForm.value = false;
    moved.value = false;
    await nextTick();
    fit();
  }
}
function openLocation() {
  locText.value = data.value?.typed || '';
  locForm.value = true;
}
const mainHome = computed(() => data.value?.homes?.find((h) => h.main)?.node || '');
const connect = (n, mode) => nodeActions.connect(n.node, mode, mainHome.value);
const drop = (n) => nodeActions.disconnect(n.node, n.via?.[0] || '');
const modeLabel = (n) => ({ T: 'Transceive', R: 'Monitor', L: 'Local monitor', C: 'Connecting' })[n.modeCode] || n.mode;

const summary = computed(() => {
  const d = data.value;
  if (!d) return '';
  const bits = [`${directCount.value} linked directly`, `${d.total} in the network`];
  if (view.value === 'map') bits.push(`${d.located} on the map`);
  return bits.join(' · ');
});
const nodeTitle = (n) => [n.callsign, n.node, n.description, n.location].filter(Boolean).join(' · ');
</script>

<template>
  <div class="mx-auto flex max-w-[1700px] flex-col gap-3 px-4 py-4">
    <div class="flex flex-wrap items-center gap-x-4 gap-y-1">
      <h1 class="text-lg font-semibold text-zinc-100">Network map</h1>
      <div class="ml-auto flex items-center gap-2 sm:order-last">
        <div class="inline-flex overflow-hidden rounded-md border border-zinc-700" role="group" aria-label="View">
          <button
            v-for="v in [['map', 'Map'], ['web', 'Web']]"
            :key="v[0]"
            class="px-3 py-1.5 text-sm font-medium transition"
            :class="view === v[0] ? 'bg-amber-500 text-zinc-950' : 'bg-zinc-900 text-zinc-300 hover:bg-zinc-800'"
            :aria-pressed="view === v[0]"
            @click="prefs.mapView = v[0]"
          >
            {{ v[1] }}
          </button>
        </div>
        <label class="flex items-center gap-1.5 text-xs text-zinc-400 max-sm:hidden">
          Names
          <select v-model="prefs.mapLabels" class="input !w-auto py-1 text-xs">
            <option value="auto">When there's room</option>
            <option value="all">All that fit</option>
            <option value="off">Off</option>
          </select>
        </label>
        <button class="btn btn-xs" title="Where this node is" @click="openLocation"><svg viewBox="0 0 24 24" class="h-3.5 w-3.5" fill="currentColor" aria-hidden="true"><path d="M12 2a7 7 0 0 0-7 7c0 5 7 13 7 13s7-8 7-13a7 7 0 0 0-7-7Zm0 9.5A2.5 2.5 0 1 1 12 6.500a2.5 2.5 0 0 1 0 5Z"/></svg> {{ data?.typed || (data?.homes?.[0]?.source === 'registry' ? 'AllStarLink' : 'Set location') }}</button>
      </div>
      <div class="flex w-full flex-wrap items-center gap-x-4 gap-y-1 sm:w-auto">
        <span class="font-mono text-xs text-zinc-500">{{ summary }}</span>
        <span v-if="data && data.pending && data.lookups" class="flex items-center gap-1.5 text-xs text-sky-300" role="status">
          <span class="h-2 w-2 animate-pulse rounded-full bg-sky-400"></span>Finding where {{ data.pending }} node{{ data.pending === 1 ? ' is' : 's are' }}…
        </span>
      </div>
    </div>

    <p v-if="error" class="rounded-md border border-red-800 bg-red-950/40 px-3 py-2 text-sm text-red-200">{{ error }}</p>

    <div
      ref="box"
      class="map-box panel relative h-[62vh] min-h-[380px] overflow-hidden max-sm:h-[28rem] max-sm:min-h-0"
      @pointerdown="onDown"
      @pointermove="onMove"
      @pointerup="onUp"
      @pointercancel="onUp"
      @wheel.prevent="onWheel"
      @dblclick="onDbl"
    >
      <svg class="absolute inset-0 h-full w-full touch-none select-none" :viewBox="`0 0 ${size.w} ${size.h}`" role="img" :aria-label="`Map of ${data?.total ?? 0} nodes linked to this station`">
        <!-- the world (Map view) -->
        <g v-if="view === 'map' && art" :transform="`translate(${cam.x} ${cam.y}) scale(${cam.k})`">
          <path :d="art.sphere" class="sphere" />
          <path :d="art.graticule" class="grat" />
          <path :d="art.land" class="land" />
          <path :d="art.borders" class="border" />
        </g>
        <!-- rings (Web view) -->
        <g v-if="view === 'web'" class="rings">
          <circle v-for="r in [0.3, 0.6, 0.82]" :key="r" :cx="(size.w / 2) * cam.k + cam.x" :cy="(size.h / 2) * cam.k + cam.y" :r="Math.max(120, Math.min(size.w, size.h) / 2 - 36) * r * cam.k" />
        </g>

        <!-- links -->
        <g :transform="`translate(${cam.x} ${cam.y}) scale(${cam.k})`" class="edges">
          <path v-for="e in shapes.edges" :key="e.id" :d="e.path" class="edge" :class="e.cls" />
        </g>

        <!-- nodes -->
        <g class="nodes">
          <g
            v-for="n in shapes.nodes"
            :key="n.node"
            class="nd"
            :class="n.cls"
            :transform="`translate(${n.sx} ${n.sy})`"
            :tabindex="n.direct || n.home ? 0 : -1"
            role="button"
            :aria-label="nodeTitle(n)"
            @click.stop="pick(n.node)"
            @keydown.enter.prevent="pick(n.node)"
          >
            <circle class="hit" r="13" />
            <template v-if="n.home">
              <circle class="ring a" r="9" />
              <circle class="ring b" r="9" />
            </template>
            <circle class="dot" :r="n.r" />
            <title>{{ nodeTitle(n) }}</title>
          </g>
        </g>

        <g class="names" pointer-events="none">
          <text v-for="l in labels" :key="l.id" :x="l.x" :y="l.y" :text-anchor="l.anchor" class="name" :class="l.cls">{{ l.text }}</text>
        </g>
      </svg>

      <div v-if="!data || (view === 'map' && !art && !error)" class="pointer-events-none absolute inset-0 grid place-items-center text-sm text-zinc-500">Loading the map…</div>

      <!-- no home location yet -->
      <div v-if="needLocation" class="ui absolute left-1/2 top-1/2 w-[min(26rem,92%)] -translate-x-1/2 -translate-y-1/2 rounded-xl border border-amber-600/60 bg-zinc-950/90 p-4 text-sm shadow-2xl backdrop-blur">
        <div class="font-semibold text-amber-300">Where is your node?</div>
        <p class="mt-1 text-zinc-300">
          AllStarLink doesn't have a location for it. Enter a grid square (like <span class="font-mono">EM85</span>) or a latitude and longitude, and it appears here. Linked nodes are placed from their own AllStarLink details.
        </p>
        <form class="mt-3 flex gap-2" @submit.prevent="saveLocation">
          <input v-model="locText" class="input" placeholder="EM85 or 36.16, -86.78" aria-label="Grid square or latitude, longitude" autocomplete="off" />
          <button class="btn btn-primary" :disabled="locBusy || !locText.trim()">Save</button>
        </form>
        <p class="mt-2 text-xs text-zinc-500">Only you see this; it stays on this node. The Web view works without a location.</p>
      </div>

      <div v-else-if="idle" class="pointer-events-none absolute inset-x-0 bottom-16 mx-auto w-fit max-w-[90%] rounded-full border border-zinc-700 bg-zinc-950/80 px-4 py-1.5 text-center text-sm text-zinc-300 backdrop-blur">
        Nothing is linked right now. Connect to a node and the links appear here.
      </div>

      <!-- zoom -->
      <div class="ui absolute right-3 flex flex-col overflow-hidden rounded-md border border-zinc-700 bg-zinc-950/85 backdrop-blur" :class="sel ? 'bottom-3 max-sm:bottom-[13.5rem]' : 'bottom-3'">
        <button class="px-3 py-1.5 text-lg leading-none text-zinc-200 hover:bg-zinc-800" aria-label="Zoom in" @click="zoomAt(1.6)">+</button>
        <button class="border-y border-zinc-800 px-3 py-1.5 text-lg leading-none text-zinc-200 hover:bg-zinc-800" aria-label="Zoom out" @click="zoomAt(1 / 1.6)">−</button>
        <button class="px-3 py-1.5 text-xs text-zinc-300 hover:bg-zinc-800" title="Show everything" @click="moved = false; fit()">Fit</button>
      </div>

      <!-- key -->
      <div v-if="!sel" class="ui pointer-events-none absolute bottom-3 left-3 flex max-w-[70%] flex-wrap gap-x-3 gap-y-1 rounded-md border border-zinc-800 bg-zinc-950/80 px-3 py-1.5 text-[11px] text-zinc-400 backdrop-blur">
        <span class="key home">This node</span>
        <span class="key t">Transceive</span>
        <span class="key r">Monitor</span>
        <span class="key keyed">Transmitting</span>
        <span class="key far">Others in the network</span>
      </div>

      <!-- the picked node -->
      <aside v-if="sel" class="ui absolute right-3 top-3 w-[min(19rem,calc(100%-1.5rem))] max-sm:inset-x-3 max-sm:bottom-3 max-sm:top-auto max-sm:w-auto rounded-xl border border-zinc-700 bg-zinc-950/92 p-3.5 text-sm shadow-2xl backdrop-blur" aria-live="polite">
        <div class="flex items-start justify-between gap-2">
          <div>
            <div class="text-lg font-semibold leading-tight text-zinc-100">{{ sel.callsign || 'Node ' + sel.node }}</div>
            <div class="font-mono text-xs text-zinc-500">node {{ sel.node }}{{ selIsHome ? ' · this station' : '' }}</div>
          </div>
          <button class="btn btn-ghost btn-xs" aria-label="Close" @click="selected = ''">✕</button>
        </div>
        <dl class="mt-2 grid grid-cols-[5.5rem_1fr] gap-x-2 gap-y-0.5 text-xs">
          <template v-if="sel.description"><dt class="text-zinc-500">About</dt><dd class="text-zinc-300">{{ sel.description }}</dd></template>
          <template v-if="sel.location"><dt class="text-zinc-500">Where</dt><dd class="text-zinc-300">{{ sel.location }}</dd></template>
          <template v-if="sel.lat != null"><dt class="text-zinc-500">Position</dt><dd class="font-mono text-zinc-400">{{ sel.lat.toFixed(2) }}, {{ sel.lon.toFixed(2) }}</dd></template>
          <template v-if="!selIsHome && sel.direct">
            <dt class="text-zinc-500">Link</dt><dd class="text-zinc-300">{{ modeLabel(sel) }}{{ sel.dir ? ' · ' + sel.dir : '' }}</dd>
            <dt class="text-zinc-500">Connected</dt><dd class="font-mono text-zinc-300">{{ fmtDuration(sel.elapsedSec) }}</dd>
            <dt class="text-zinc-500">Transmitting</dt>
            <dd :class="keyedNow.has(sel.node) ? 'font-semibold text-red-300' : 'text-zinc-300'">
              {{ keyedNow.has(sel.node) ? 'Right now' : sel.secsSinceKeyed != null && sel.secsSinceKeyed < 864000 ? fmtDuration(sel.secsSinceKeyed) + ' ago' : 'Not since linked' }}
            </dd>
          </template>
          <template v-else-if="!selIsHome"><dt class="text-zinc-500">Link</dt><dd class="text-zinc-300">Reached through the network</dd></template>
          <template v-if="selIsHome"><dt class="text-zinc-500">Status</dt><dd class="text-zinc-300">{{ homeKeyed(sel) ? 'Keyed' : 'Idle' }}</dd></template>
        </dl>
        <div v-if="!selIsHome && sel.public !== false" class="mt-3 flex flex-wrap gap-2">
          <template v-if="sel.direct"><button class="btn btn-xs border-red-800 bg-red-900/40 text-red-200 hover:bg-red-800" @click="drop(sel)">Disconnect</button></template>
          <template v-else>
            <button class="btn btn-xs btn-primary" @click="connect(sel, 'transceive')">Connect</button>
            <button class="btn btn-xs" @click="connect(sel, 'monitor')">Monitor</button>
          </template>
        </div>
      </aside>
    </div>

    <section v-if="unlocated.length" class="panel p-3">
      <div class="panel-title !mb-2">
        <span>{{ view === 'map' ? 'Not on the map' : 'Not drawn' }} ({{ unlocated.length }})</span>
        <button v-if="view === 'map'" class="btn btn-ghost btn-xs normal-case tracking-normal" @click="prefs.mapView = 'web'">See them in the Web view</button>
      </div>
      <div class="flex flex-wrap gap-1.5">
        <button
          v-for="n in unlocated.slice(0, 120)"
          :key="n.node"
          class="rounded-full border px-2.5 py-0.5 font-mono text-xs transition"
          :class="[n.direct ? 'border-emerald-700/70 text-emerald-200' : 'border-zinc-700 text-zinc-300', selected === n.node ? 'bg-zinc-700' : 'hover:bg-zinc-800']"
          :title="nodeTitle(n)"
          @click="selected = selected === n.node ? '' : n.node"
        >
          {{ n.callsign || n.node }}
        </button>
        <span v-if="unlocated.length > 120" class="px-2 py-0.5 text-xs text-zinc-500">and {{ unlocated.length - 120 }} more</span>
      </div>
      <p class="mt-2 text-xs text-zinc-500">
        <template v-if="data && !data.lookups">Node lookups are turned off on this node, so only places you type in are shown.</template>
        <template v-else-if="data && data.pending">Some are still being looked up.</template>
        <template v-else>Private nodes, EchoLink and nodes with no location set on AllStarLink can't be placed on a map.</template>
      </p>
    </section>

    <!-- change the location -->
    <div v-if="locForm" class="fixed inset-0 z-[100] grid place-items-center bg-black/70 p-4" @click.self="locForm = false">
      <form class="w-full max-w-md rounded-xl border border-zinc-700 bg-zinc-900 p-5" @submit.prevent="saveLocation" @keydown.esc="locForm = false">
        <h2 class="font-semibold text-zinc-100">Where is this node?</h2>
        <p class="mt-1 text-sm text-zinc-400">
          Use a grid square (<span class="font-mono">EM85</span> or <span class="font-mono">EM85ab</span>) or a latitude and longitude (<span class="font-mono">36.16, -86.78</span>). A grid square is enough: it keeps your exact address private. Leave it empty to use the location AllStarLink has.
        </p>
        <input v-model="locText" class="input mt-3" placeholder="EM85" aria-label="Grid square or latitude, longitude" autocomplete="off" autofocus />
        <div class="mt-4 flex justify-end gap-2">
          <button type="button" class="btn btn-ghost" @click="locForm = false">Cancel</button>
          <button class="btn btn-primary" :disabled="locBusy">Save</button>
        </div>
      </form>
    </div>
  </div>
</template>

<style scoped>
/* Everything below reads the theme's colour variables (rgb triplets), so every theme restyles the map. */
.map-box {
  background:
    radial-gradient(ellipse at 50% 38%, rgb(var(--c-amber-500) / 0.07), transparent 62%),
    radial-gradient(ellipse at 50% 50%, rgb(var(--c-zinc-900)), rgb(var(--c-zinc-950)) 80%);
  cursor: grab;
}
.map-box:active { cursor: grabbing; }

.sphere { fill: rgb(var(--c-sky-500) / 0.07); stroke: rgb(var(--c-zinc-600) / 0.8); stroke-width: 1; vector-effect: non-scaling-stroke; }
.grat { fill: none; stroke: rgb(var(--c-zinc-700) / 0.35); stroke-width: 0.5; vector-effect: non-scaling-stroke; }
.land { fill: rgb(var(--c-zinc-700) / 0.55); stroke: rgb(var(--c-zinc-400) / 0.45); stroke-width: 0.8; vector-effect: non-scaling-stroke; stroke-linejoin: round; }
.border { fill: none; stroke: rgb(var(--c-zinc-500) / 0.45); stroke-width: 0.6; vector-effect: non-scaling-stroke; stroke-linejoin: round; }
.rings circle { fill: none; stroke: rgb(var(--c-zinc-700) / 0.45); stroke-dasharray: 2 6; }

/* links */
.edge { fill: none; vector-effect: non-scaling-stroke; stroke-linecap: round; }
.edge.seen { stroke: rgb(var(--c-zinc-500) / 0.4); stroke-width: 0.9; }
.edge.live { stroke: rgb(var(--c-emerald-400) / 0.9); stroke-width: 2; filter: drop-shadow(0 0 4px rgb(var(--c-emerald-400) / 0.55)); }
.edge.live.m-R { stroke: rgb(var(--c-sky-400) / 0.9); filter: drop-shadow(0 0 4px rgb(var(--c-sky-400) / 0.55)); }
.edge.live.m-L { stroke: rgb(var(--c-violet-400) / 0.9); filter: drop-shadow(0 0 4px rgb(var(--c-violet-400) / 0.55)); }
.edge.live.m-C { stroke: rgb(var(--c-amber-400) / 0.9); stroke-dasharray: 4 6; }
.edge.keyed { stroke: rgb(var(--c-red-400)); stroke-width: 2.6; stroke-dasharray: 7 7; filter: drop-shadow(0 0 6px rgb(var(--c-red-500) / 0.8)); animation: flow 0.9s linear infinite; }
.edge.sel { stroke-width: 3; stroke-opacity: 1; }
.edge.seen.sel { stroke: rgb(var(--c-amber-400)); }
@keyframes flow { to { stroke-dashoffset: -14; } }

/* nodes */
.nd { cursor: pointer; outline: none; }
.nd .hit { fill: transparent; }
.nd .dot { stroke: rgb(var(--c-zinc-950)); stroke-width: 1.5; transition: r 0.15s; }
.nd:hover .dot, .nd:focus-visible .dot { stroke: rgb(var(--c-zinc-100)); }
.nd.far .dot { fill: rgb(var(--c-zinc-400)); opacity: 0.9; }
.nd.t .dot { fill: rgb(var(--c-emerald-400)); filter: drop-shadow(0 0 5px rgb(var(--c-emerald-400) / 0.8)); }
.nd.r .dot { fill: rgb(var(--c-sky-400)); filter: drop-shadow(0 0 5px rgb(var(--c-sky-400) / 0.8)); }
.nd.l .dot { fill: rgb(var(--c-violet-400)); filter: drop-shadow(0 0 5px rgb(var(--c-violet-400) / 0.8)); }
.nd.c .dot { fill: rgb(var(--c-amber-400)); animation: blink 1s ease-in-out infinite; }
.nd.home .dot { fill: rgb(var(--c-amber-400)); stroke-width: 2; filter: drop-shadow(0 0 7px rgb(var(--c-amber-400) / 0.9)); }
.nd.keyed .dot { fill: rgb(var(--c-red-500)); filter: drop-shadow(0 0 9px rgb(var(--c-red-500))); }
.nd.sel .dot { stroke: rgb(var(--c-zinc-50)); stroke-width: 2.5; }
.ring { fill: none; stroke: rgb(var(--c-amber-400)); stroke-width: 1.5; transform-box: fill-box; transform-origin: center; animation: ping 2.8s ease-out infinite; }
.ring.b { animation-delay: 1.4s; }
.nd.keyed .ring { stroke: rgb(var(--c-red-500)); animation-duration: 1.1s; }
@keyframes ping { 0% { transform: scale(0.8); opacity: 0.85; } 100% { transform: scale(3.2); opacity: 0; } }
@keyframes blink { 50% { opacity: 0.35; } }

.name { font-size: 11px; fill: rgb(var(--c-zinc-300)); paint-order: stroke; stroke: rgb(var(--c-zinc-950)); stroke-width: 3.5px; stroke-linejoin: round; font-weight: 500; }
.name.direct { fill: rgb(var(--c-zinc-100)); font-weight: 600; }
.name.home { fill: rgb(var(--c-amber-300)); font-weight: 700; font-size: 12px; }

.key::before { content: ''; display: inline-block; width: 9px; height: 9px; border-radius: 50%; margin-right: 5px; vertical-align: -1px; background: rgb(var(--c-zinc-400)); }
.key.home::before { background: rgb(var(--c-amber-400)); }
.key.t::before { background: rgb(var(--c-emerald-400)); }
.key.r::before { background: rgb(var(--c-sky-400)); }
.key.keyed::before { background: rgb(var(--c-red-500)); }

@media (prefers-reduced-motion: reduce) {
  .ring, .edge.keyed, .nd.c .dot { animation: none; }
}
</style>

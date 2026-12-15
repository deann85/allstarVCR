<script setup>
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { BUDGET, SPARE, take } from './radarBudget';

/**
 * A full-screen map for the Scene (1280x720): Esri's dark gray base map, the RainViewer radar frames
 * on top, and optionally a pin (the station's place) and city weather labels. Plain 256 px tiles in
 * Web Mercator, so no map library is needed.
 *
 * Either a fixed `center` + `zoom`, or `fit`: the view that fits the cities (with room for their
 * labels). A zoom between two tile zooms is drawn with the next tile zoom, scaled down. Labels are
 * placed one by one (right, left, above, below the city) so they never overlap; a city whose label
 * doesn't fit anywhere is left out.
 *
 * cities: [{ name, lat, lon, side: 'r' | 'l', tempF, text, hiF, loF, short }]
 * detail: 'full' (temperature, sky, high/low) or 'temp' (name and temperature only)
 */
const props = defineProps({
  center: { type: Object, default: null },
  zoom: { type: Number, default: 7 },
  fit: { type: Boolean, default: false },
  frames: { type: Array, default: () => [] },
  frameIdx: { type: Number, default: 0 },
  cities: { type: Array, default: null },
  detail: { type: String, default: 'full' },
  pin: { type: Boolean, default: false },
});

const W = 1280;
const H = 720;
const TOP = 96; // the title box
const MAXZ = 7; // RainViewer's radar tiles stop at zoom 7

/** lat/lon -> pixels in the whole world at zoom 0 (256 px wide) */
function px0(lat, lon) {
  const s = Math.sin((lat * Math.PI) / 180);
  return { x: ((lon + 180) / 360) * 256, y: (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * 256 };
}

// The view: tile zoom Z, scale (<= 1) and the top-left corner in zoom-Z pixels.
const view = computed(() => {
  let cx;
  let cy;
  let zf;
  const pts = (props.cities || []).map((c) => px0(c.lat, c.lon));
  if (props.fit && pts.length > 1) {
    const xs = pts.map((p) => p.x);
    const ys = pts.map((p) => p.y);
    const [x1, x2, y1, y2] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
    // Room for labels: about 200 px each side, the title box on top, 110 px at the bottom.
    zf = Math.log2(Math.min((W - 400) / Math.max(x2 - x1, 1e-6), (H - TOP - 160) / Math.max(y2 - y1, 1e-6)));
    zf = Math.min(MAXZ, Math.max(3, zf));
    cx = (x1 + x2) / 2;
    cy = (y1 + y2) / 2 - (TOP - 60) / 2 / 2 ** zf; // a little lower: the title box takes the top
  } else {
    const c = px0(props.center?.lat ?? 0, props.center?.lon ?? 0);
    [cx, cy, zf] = [c.x, c.y, props.zoom];
  }
  const Z = Math.min(MAXZ, Math.ceil(zf - 1e-9));
  const scale = 2 ** (zf - Z);
  const k = 2 ** Z;
  const vw = W / scale;
  const vh = H / scale;
  return { Z, scale, vw, vh, x0: cx * k - vw / 2, y0: cy * k - vh / 2, k };
});
/** lat/lon -> screen pixels */
function screen(lat, lon) {
  const v = view.value;
  const p = px0(lat, lon);
  return { x: (p.x * v.k - v.x0) * v.scale, y: (p.y * v.k - v.y0) * v.scale };
}

const tiles = computed(() => {
  const { Z, vw, vh, x0, y0 } = view.value;
  const max = 2 ** Z;
  const out = [];
  for (let ty = Math.floor(y0 / 256); ty <= Math.floor((y0 + vh) / 256); ty++)
    for (let tx = Math.floor(x0 / 256); tx <= Math.floor((x0 + vw) / 256); tx++)
      if (ty >= 0 && ty < max) out.push({ tx: ((tx % max) + max) % max, ty, left: tx * 256 - x0, top: ty * 256 - y0 });
  return out;
});
// Esri's dark gray canvas (free for this kind of light use; credited on the picture)
const baseUrl = (t) => `https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/${view.value.Z}/${t.ty}/${t.tx}`;
// The radar comes as 512 px tiles one zoom out: each covers four base-map tiles at the same
// sharpness, so a map needs a quarter of the requests (RainViewer counts requests, radarBudget.js).
const radarTiles = computed(() => {
  const { Z, vw, vh, x0, y0 } = view.value;
  const zr = Math.max(0, Z - 1);
  const size = Z >= 1 ? 512 : 256;
  const max = 2 ** zr;
  const out = [];
  for (let ty = Math.floor(y0 / size); ty <= Math.floor((y0 + vh) / size); ty++)
    for (let tx = Math.floor(x0 / size); tx <= Math.floor((x0 + vw) / size); tx++)
      if (ty >= 0 && ty < max) out.push({ z: zr, size, tx: ((tx % max) + max) % max, ty, left: tx * size - x0, top: ty * size - y0 });
  return out;
});
const tileUrl = (tpl, t) => (t.size === 512 ? tpl.replace('/256/', '/512/') : tpl).replace('{z}', t.z).replace('{x}', t.tx).replace('{y}', t.ty);
// Radar frames are asked for within RainViewer's limit (radarBudget.js): the newest frame first,
// then the ones before it, one at a time while this minute's budget allows. Frames [from .. last] are
// shown; until the older ones are in, the animation waits on the oldest one there is, so a map over
// a new area may show only the newest radar at first and animate on later visits (tiles are cached).
const emit = defineEmits(['frame']);
const from = ref(Infinity);
const frameTiles = (f) => radarTiles.value.map((t) => tileUrl(f.url, t));
function grant() {
  const n = props.frames.length;
  if (!n) return;
  const next = Math.min(from.value, n) - 1;
  // The newest frame may use all of the budget; the older ones (the animation) leave room for the
  // newest frame of the maps that come next.
  if (next >= 0 && take(frameTiles(props.frames[next]), next === n - 1 ? BUDGET : SPARE)) from.value = next;
}
// A new view (the cities came in) or a new list of frames: start again from the newest.
watch(
  () => `${view.value.Z}/${Math.round(view.value.x0)}/${Math.round(view.value.y0)}|${props.frames.map((f) => f.time).join(',')}`,
  () => {
    from.value = Infinity;
    grant();
  },
  { immediate: true },
);
const timer = setInterval(grant, 500);
onBeforeUnmount(() => clearInterval(timer));
const shownIdx = computed(() => (from.value === Infinity ? -1 : Math.max(props.frameIdx, from.value)));
watch(shownIdx, (i) => emit('frame', i), { immediate: true });
const shownFrames = computed(() => (from.value === Infinity ? [] : props.frames.slice(from.value).map((f, j) => ({ f, i: from.value + j }))));

// Text widths, measured with the label fonts (letter-spaced names are measured per letter).
const ctx = typeof document !== 'undefined' ? document.createElement('canvas').getContext('2d') : null;
const FONT = "'DejaVu Sans', 'Segoe UI', system-ui, sans-serif";
function textW(text, px, bold, spacing = 0) {
  if (!ctx) return text.length * px * 0.62;
  ctx.font = `${bold ? '700 ' : ''}${px}px ${FONT}`;
  return ctx.measureText(text).width + spacing * text.length;
}

const labels = computed(() => {
  const full = props.detail === 'full';
  // Kept clear: the clock (bottom right) and the credit line (bottom left) of the Scene.
  const placed = [
    { x: 926, y: 628, w: 354, h: 92 },
    { x: 18, y: 680, w: 306, h: 40 },
  ];
  const out = [];
  const free = (r) =>
    r.x >= 6 && r.y >= TOP && r.x + r.w <= W - 6 && r.y + r.h <= H - 6 && !placed.some((o) => r.x < o.x + o.w + 6 && o.x < r.x + r.w + 6 && r.y < o.y + o.h + 6 && o.y < r.y + r.h + 6);
  for (const c of props.cities || []) {
    const p = screen(c.lat, c.lon);
    const temp = c.tempF ?? c.hiF;
    const sky = c.text || c.short || '';
    const nameW = textW(c.name.toUpperCase(), full ? 16 : 15, true, 1);
    const tempW = textW(`${temp ?? '--'}°`, full ? 33 : 30, true);
    const rowW = full ? tempW + 10 + textW(sky, 15) : tempW;
    const w = Math.ceil(Math.min(full ? 320 : 260, Math.max(nameW, rowW, full ? 110 : 0) + 30));
    const h = full ? 84 : 58;
    const at = {
      r: { x: p.x + 14, y: p.y - 30 },
      l: { x: p.x - 14 - w, y: p.y - 30 },
      a: { x: p.x - w / 2, y: p.y - h - 12 },
      b: { x: p.x - w / 2, y: p.y + 12 },
    };
    const order = c.side === 'l' ? ['l', 'r', 'a', 'b'] : ['r', 'l', 'a', 'b'];
    const dot = { x: p.x - 7, y: p.y - 7, w: 14, h: 14 };
    if (!free(dot)) continue;
    const side = order.find((s) => free({ ...at[s], w, h }));
    if (!side) continue;
    const box = { ...at[side], w, h };
    placed.push(dot, box);
    out.push({ ...c, temp, sky, side, dot: p, box });
  }
  return out;
});
</script>

<template>
  <div class="map">
    <div class="area" :style="{ width: view.vw + 'px', height: view.vh + 'px', transform: `scale(${view.scale})` }">
      <img v-for="t in tiles" :key="`b${view.Z}/${t.tx},${t.ty}`" :src="baseUrl(t)" :style="{ left: t.left + 'px', top: t.top + 'px' }" alt="" />
      <template v-for="{ f, i } in shownFrames" :key="f.time">
        <img v-for="t in radarTiles" v-show="i === shownIdx" :key="`r${f.time}/${t.z}/${t.tx},${t.ty}`" class="rv" :src="tileUrl(f.url, t)" :style="{ left: t.left + 'px', top: t.top + 'px', width: t.size + 'px', height: t.size + 'px' }" alt="" />
      </template>
    </div>
    <div v-if="pin" class="pin" :style="{ left: W / 2 - 8 + 'px', top: H / 2 - 8 + 'px' }"></div>
    <template v-for="c in labels" :key="c.name">
      <i class="dot" :style="{ left: c.dot.x - 6 + 'px', top: c.dot.y - 6 + 'px' }"></i>
      <div class="box" :class="[c.side, detail]" :style="{ left: c.box.x + 'px', top: c.box.y + 'px', width: c.box.w + 'px' }">
        <div class="nm">{{ c.name }}</div>
        <div class="row">
          <b>{{ c.temp ?? '--' }}°</b>
          <span v-if="detail === 'full'" class="sky">{{ c.sky }}</span>
        </div>
        <div v-if="detail === 'full' && (c.hiF != null || c.loF != null)" class="hl">
          <span v-if="c.hiF != null" class="hi">H {{ c.hiF }}°</span><span v-if="c.loF != null" class="lo">L {{ c.loF }}°</span>
        </div>
      </div>
    </template>
  </div>
</template>

<style scoped>
.map { position: absolute; inset: 0; overflow: hidden; background: var(--deep); }
.area { position: absolute; left: 0; top: 0; transform-origin: 0 0; overflow: hidden; }
.area > img { position: absolute; width: 256px; height: 256px; }
.area > img.rv { opacity: 0.8; }
.pin { position: absolute; width: 16px; height: 16px; border-radius: 50%; background: var(--accent); border: 3px solid #fff; box-shadow: 0 0 0 4px rgba(251, 191, 36, 0.35); }
.dot { position: absolute; width: 12px; height: 12px; border-radius: 50%; background: #fff; box-shadow: 0 0 0 3px rgba(5, 7, 11, 0.7); }
.box { position: absolute; box-sizing: border-box; padding: 5px 12px 6px; border-radius: 10px; background: rgba(5, 7, 11, 0.84); border-left: 5px solid var(--accent); white-space: nowrap; overflow: hidden; }
.box.l { border-left: 0; border-right: 5px solid var(--accent); text-align: right; }
.nm { font-size: 16px; font-weight: 700; letter-spacing: 1px; text-transform: uppercase; color: var(--muted); overflow: hidden; text-overflow: ellipsis; }
.row { display: flex; align-items: baseline; gap: 10px; }
.box.l .row { justify-content: flex-end; }
.row b { font-size: 33px; line-height: 1.05; color: #fff; }
.sky { min-width: 0; overflow: hidden; text-overflow: ellipsis; font-size: 15px; color: var(--accent); }
.hl { display: flex; gap: 10px; font-size: 14px; font-weight: 700; }
.box.l .hl { justify-content: flex-end; }
.hi { color: var(--accent); }
.lo { color: var(--second); }
.box.temp { padding: 3px 10px 4px; }
.box.temp .nm { font-size: 15px; }
.box.temp .row b { font-size: 30px; }
</style>

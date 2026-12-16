<script setup>
/**
 * A full-screen break for the Scene (1280x720): where a call sign is being heard, from PSK Reporter
 * (backend/src/pskreporter.js). A world map turned to put the station in the middle, a line to each
 * station that heard it (coloured by the signal report), and on the right the totals and the latest
 * reports. The world outline is the network map's (lib/net-geo.js), loaded with this break only.
 */
import { computed, onMounted, ref, shallowRef } from 'vue';
import { loadGeo, backdrop, arc } from '../lib/net-geo';

const props = defineProps({
  psk: { type: Object, required: true }, // { call, home, reports, updated, span }
  nowMs: { type: Number, default: () => Date.now() },
});

const MAP_W = 880;
const MAP_H = 600;
const geo = shallowRef(null);
onMounted(async () => (geo.value = await loadGeo()));

const home = computed(() => props.psk.home || null);
const reports = computed(() => props.psk.reports || []);
const projection = computed(() => {
  if (!geo.value) return null;
  const { d3 } = geo.value;
  return d3
    .geoNaturalEarth1()
    .rotate([-(home.value?.lon ?? 0), 0])
    .fitExtent([[10, 10], [MAP_W - 10, MAP_H - 10]], { type: 'Sphere' });
});
const back = computed(() => (projection.value ? backdrop(geo.value, projection.value) : null));
const col = (snr) => (snr === null || snr === undefined ? '#94a3b8' : snr >= -5 ? '#34d399' : snr >= -15 ? '#fbbf24' : '#fb7185');
// oldest first, so the newest lines are drawn on top
const lines = computed(() => {
  const p = projection.value;
  if (!p || !home.value) return [];
  const h = [home.value.lon, home.value.lat];
  return reports.value
    .slice()
    .reverse()
    .map((r) => {
      const xy = p([r.lon, r.lat]);
      return { key: r.rx + r.band, d: arc(geo.value, p, h, [r.lon, r.lat], MAP_W), x: xy?.[0], y: xy?.[1], col: col(r.snr), fresh: props.nowMs - r.t < 15 * 60e3 };
    })
    .filter((l) => l.x !== undefined);
});
const homeXY = computed(() => (projection.value && home.value ? projection.value([home.value.lon, home.value.lat]) : null));

const stats = computed(() => {
  const rs = reports.value;
  const far = rs.reduce((a, r) => (r.km != null && (!a || r.km > a.km) ? r : a), null);
  const best = rs.reduce((a, r) => (r.snr != null && (!a || r.snr > a.snr) ? r : a), null);
  return {
    heard: new Set(rs.map((r) => r.rx)).size,
    countries: new Set(rs.map((r) => r.country).filter(Boolean)).size,
    far,
    best,
    bands: [...new Set(rs.map((r) => r.band).filter(Boolean))].slice(0, 6).join(' · '),
  };
});
const latest = computed(() => reports.value.slice(0, 5)); // as many as fit whole above the clock
const kmText = (k) => (k == null ? '' : k >= 10000 ? `${Math.round(k / 1000)}k km` : `${k.toLocaleString('en-US')} km`);
const ago = (t) => {
  const m = Math.max(0, Math.round((props.nowMs - t) / 60e3));
  return m < 1 ? 'now' : m < 60 ? `${m} min ago` : `${Math.floor(m / 60)} h ${m % 60} min ago`;
};
const spanText = computed(() => ({ 15: 'last 15 minutes', 60: 'last hour', 360: 'last 6 hours', 1440: 'last 24 hours' })[props.psk.span] || 'recently');
</script>

<template>
  <div class="psk">
    <svg class="map" :viewBox="`0 0 ${MAP_W} ${MAP_H}`" :width="MAP_W" :height="MAP_H" aria-hidden="true">
      <template v-if="back">
        <path :d="back.sphere" class="sea" />
        <path :d="back.graticule" class="grat" />
        <path :d="back.land" class="land" />
        <path :d="back.borders" class="borders" />
      </template>
      <g v-for="l in lines" :key="l.key">
        <path :d="l.d" class="arc" :class="{ fresh: l.fresh }" :stroke="l.col" />
        <circle :cx="l.x" :cy="l.y" r="5" :fill="l.col" class="dot" />
      </g>
      <g v-if="homeXY">
        <circle :cx="homeXY[0]" :cy="homeXY[1]" r="16" class="halo" />
        <circle :cx="homeXY[0]" :cy="homeXY[1]" r="7" class="home" />
      </g>
    </svg>
    <aside class="side">
      <div class="tiles">
        <div class="tile"><b>{{ stats.heard }}</b><span>stations heard {{ psk.call }}</span></div>
        <div class="tile"><b>{{ stats.countries }}</b><span>countries</span></div>
        <div class="tile"><b>{{ stats.far ? kmText(stats.far.km) : '—' }}</b><span>farthest{{ stats.far ? ' · ' + stats.far.rx : '' }}</span></div>
        <div class="tile"><b>{{ stats.best ? (stats.best.snr > 0 ? '+' : '') + stats.best.snr + ' dB' : '—' }}</b><span>best report{{ stats.best ? ' · ' + stats.best.rx : '' }}</span></div>
      </div>
      <div class="lhead">LATEST REPORTS</div>
      <ul class="list">
        <li v-for="r in latest" :key="r.rx + r.band + r.t">
          <div><b>{{ r.rx }}</b> <small>{{ r.country }}</small></div>
          <div class="m">{{ r.band }} {{ r.mode }} · {{ kmText(r.km) }} · {{ ago(r.t) }}<span class="snr" :style="{ color: col(r.snr) }">{{ r.snr == null ? '' : (r.snr > 0 ? '+' : '') + r.snr + ' dB' }}</span></div>
        </li>
      </ul>
      <div class="foot">{{ stats.bands ? stats.bands + ' · ' : '' }}{{ spanText }}</div>
    </aside>
  </div>
</template>

<style scoped>
.psk { position: absolute; inset: 0; background: radial-gradient(ellipse at 35% 45%, #0f1d33 0%, #070b13 75%); }
.map { position: absolute; left: 0; top: 96px; }
.sea { fill: #0c1728; stroke: #1e2d45; stroke-width: 1; }
.grat { fill: none; stroke: #16243a; stroke-width: 0.6; }
.land { fill: #1f2f47; }
.borders { fill: none; stroke: #0c1728; stroke-width: 0.7; }
.arc { fill: none; stroke-width: 1.6; opacity: 0.55; }
.arc.fresh { stroke-width: 2.4; opacity: 0.95; }
.dot { stroke: #070b13; stroke-width: 1.5; }
.home { fill: var(--accent, #fbbf24); stroke: #070b13; stroke-width: 2; }
.halo { fill: none; stroke: var(--accent, #fbbf24); stroke-width: 2; opacity: 0.5; }
.side { position: absolute; right: 24px; top: 110px; bottom: 92px; width: 352px; display: flex; flex-direction: column; gap: 10px; }
.tiles { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
.tile { background: rgba(15, 23, 42, 0.85); border: 1px solid #23324d; border-radius: 12px; padding: 10px 12px; }
.tile b { display: block; font-size: 30px; color: var(--accent, #fbbf24); font-variant-numeric: tabular-nums; line-height: 1.1; }
.tile span { display: block; font-size: 13px; color: #9fb0c8; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.lhead { margin-top: 6px; font-size: 14px; letter-spacing: 2px; color: #9fb0c8; font-weight: 700; }
.list { list-style: none; margin: 0; padding: 0; flex: 1; overflow: hidden; }
.list li { padding: 5px 4px; border-bottom: 1px solid #1c2940; font-size: 16px; line-height: 1.3; }
.list li b { font-family: ui-monospace, Menlo, monospace; }
.list li small { color: #9fb0c8; font-size: 14px; }
.list .m { font-size: 13px; color: #9fb0c8; display: flex; gap: 6px; }
.list .snr { margin-left: auto; font-weight: 700; font-family: ui-monospace, Menlo, monospace; }
.foot { font-size: 13px; color: #7b8ba3; }
</style>

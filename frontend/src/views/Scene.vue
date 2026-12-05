<script setup>
/**
 * The Scene: weather (and now and then the radar) on the top half, the time and the nets scrolling
 * on the bottom half. Meant for a screen of its own: YouTube (a browser on a virtual screen, see
 * backend/src/scene.js), a TV's browser, a kiosk. No login: the address carries a secret key (?k=).
 * Designed on a 1280x720 stage that is scaled to fill whatever window it is in.
 */
import { ref, computed, onMounted, onUnmounted, watch, nextTick } from 'vue';
import { CATEGORIES } from '../lib/categories';

const params = new URLSearchParams(location.search);
const key = params.get('k') || '';
const forced = ['wx', 'radar'].includes(params.get('show')) ? params.get('show') : ''; // ?show=radar: for previews, no rotation
const data = ref(null);
const failed = ref(false);
const nowMs = ref(Date.now());
const view = ref(forced || 'wx'); // 'wx' | 'radar'
const scale = ref(1);

// ---------------------------------------------------------------- data + clocks
let timers = [];
async function load() {
  try {
    const r = await fetch(`/api/scene/data?k=${encodeURIComponent(key)}`, { cache: 'no-store' });
    if (!r.ok) throw new Error(r.status);
    data.value = await r.json();
    failed.value = false;
  } catch {
    failed.value = true;
  }
}
const fit = () => (scale.value = Math.min(window.innerWidth / 1280, window.innerHeight / 720));
onMounted(() => {
  fit();
  window.addEventListener('resize', fit);
  load();
  timers.push(setInterval(load, 5000), setInterval(() => (nowMs.value = Date.now()), 1000));
  rotate();
});
onUnmounted(() => {
  window.removeEventListener('resize', fit);
  timers.forEach(clearInterval);
  clearTimeout(rotTimer);
  cancelAnimationFrame(raf);
});

const tzId = computed(() => data.value?.tz || undefined);
const fmt = (opts) => new Intl.DateTimeFormat('en-US', { timeZone: tzId.value, ...opts });
const clock = computed(() => fmt({ hour: 'numeric', minute: '2-digit', second: '2-digit' }).format(nowMs.value));
const zone = computed(() => fmt({ timeZoneName: 'short' }).formatToParts(nowMs.value).find((p) => p.type === 'timeZoneName')?.value || '');
const dateLine = computed(() => fmt({ weekday: 'long', month: 'long', day: 'numeric' }).format(nowMs.value));
const dayKey = (ms) => fmt({ year: 'numeric', month: '2-digit', day: '2-digit' }).format(ms);
function when(iso) {
  const t = new Date(iso).getTime();
  const time = fmt({ hour: 'numeric', minute: '2-digit' }).format(t);
  const today = dayKey(nowMs.value);
  if (dayKey(t) === today) return { day: 'Today', time };
  if (dayKey(t) === dayKey(nowMs.value + 86400e3)) return { day: 'Tomorrow', time };
  return { day: fmt({ weekday: 'long' }).format(t), time };
}

// ---------------------------------------------------------------- weather / radar rotation
const wx = computed(() => data.value?.weather || null);
const radarOn = computed(() => Boolean(data.value?.settings?.radar && data.value?.radar?.frames?.length && data.value?.where));
const wet = computed(() => /rain|shower|storm|thunder|snow|sleet|drizzle|flurr/i.test(`${wx.value?.now?.text || ''} ${wx.value?.forecast?.[0]?.short || ''}`));
let rotTimer;
function rotate() {
  clearTimeout(rotTimer);
  if (forced) return;
  const st = data.value?.settings || { radarEvery: 90, radarFor: 30 };
  if (view.value === 'radar') {
    rotTimer = setTimeout(() => ((view.value = 'wx'), rotate()), st.radarFor * 1000);
  } else {
    const every = (wet.value ? Math.max(20, st.radarEvery / 2) : st.radarEvery) * 1000;
    rotTimer = setTimeout(() => {
      if (radarOn.value) view.value = 'radar';
      rotate();
    }, every);
  }
}

// Radar: dark base map + RainViewer frames, drawn with plain tiles around the node's place.
const Z = 7;
const RW = 1280;
const RH = 360;
const radarTiles = computed(() => {
  const w = data.value?.where;
  if (!w) return null;
  const n = 2 ** Z * 256;
  const cx = ((w.lon + 180) / 360) * n;
  const s = Math.sin((w.lat * Math.PI) / 180);
  const cy = (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * n;
  const x0 = cx - RW / 2;
  const y0 = cy - RH / 2;
  const tiles = [];
  for (let ty = Math.floor(y0 / 256); ty <= Math.floor((y0 + RH) / 256); ty++)
    for (let tx = Math.floor(x0 / 256); tx <= Math.floor((x0 + RW) / 256); tx++)
      tiles.push({ tx: ((tx % 2 ** Z) + 2 ** Z) % 2 ** Z, ty, left: tx * 256 - x0, top: ty * 256 - y0 });
  return tiles.filter((t) => t.ty >= 0 && t.ty < 2 ** Z);
});
const frames = computed(() => (data.value?.radar?.frames || []).slice(-8));
const tick0 = ref(0);
const frameIdx = computed(() => Math.min(tick0.value, Math.max(0, frames.value.length - 1)));
const radarTime = computed(() => {
  const f = frames.value[frameIdx.value];
  return f ? fmt({ hour: 'numeric', minute: '2-digit' }).format(f.time * 1000) : '';
});
// Walk through the frames, and rest on the newest one a little longer.
timers.push(setInterval(() => (tick0.value = view.value === 'radar' ? (tick0.value + 1) % (frames.value.length + 3) : 0), 600));
const tileUrl = (tpl, t) => tpl.replace('{z}', Z).replace('{x}', t.tx).replace('{y}', t.ty);
// Esri's dark gray canvas (free for this kind of light use; credited on the picture)
const baseUrl = (t) => `https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/${Z}/${t.ty}/${t.tx}`;

// ---------------------------------------------------------------- the scrolling nets
const nets = computed(() => data.value?.nets || []);
// A colour per kind of net, the same ones the Net Guide uses.
const CAT_COLOR = { general: '#38bdf8', emergency: '#f87171', weather: '#22d3ee', technical: '#a78bfa', traffic: '#fbbf24', social: '#34d399', swap: '#f472b6', other: '#a1a1aa' };
const catLabel = (c) => (CATEGORIES[c]?.label || CATEGORIES.general.label).split(' /')[0];
const clockOf = (ms) => fmt({ hour: 'numeric', minute: '2-digit' }).formatToParts(ms);
function rangeOf(n) {
  const a = clockOf(new Date(n.startAt).getTime());
  const text = (parts, skipPeriod) => parts.filter((p) => !(skipPeriod && p.type === 'dayPeriod')).map((p) => p.value).join('').trim();
  if (!n.endAt) return text(a);
  const b = clockOf(new Date(n.endAt).getTime());
  const same = a.find((p) => p.type === 'dayPeriod')?.value === b.find((p) => p.type === 'dayPeriod')?.value;
  return `${text(a, same)} – ${text(b)}`;
}
function soonOf(n) {
  const m = Math.round((new Date(n.startAt).getTime() - nowMs.value) / 60000);
  if (m <= 0 || m > 180) return '';
  return m < 60 ? `in ${m} min` : `in ${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}`;
}
// ---- the time grid (channels down the side, time across, like the Net Guide)
const GRID_H = 4; // hours shown
const PX_H = 255; // pixels per hour
const CHAN_W = 250;
const gridStart = computed(() => Math.floor((nowMs.value - 30 * 60e3) / 1800e3) * 1800e3);
const nowX = computed(() => ((nowMs.value - gridStart.value) / 3600e3) * PX_H);
const ticks = computed(() =>
  Array.from({ length: GRID_H * 2 + 1 }, (_, i) => {
    const t = gridStart.value + i * 1800e3;
    const parts = clockOf(t);
    const m = parts.find((p) => p.type === 'minute')?.value;
    return { x: i * (PX_H / 2), hour: m === '00', text: m === '00' ? parts.map((p) => p.value).join('') : `:${m}` };
  })
);
const gridRows = computed(() => {
  const end = gridStart.value + GRID_H * 3600e3;
  const by = new Map();
  for (const n of nets.value) {
    const s = new Date(n.startAt).getTime();
    const e = n.endAt ? new Date(n.endAt).getTime() : s + 3600e3;
    if (e <= gridStart.value || s >= end) continue;
    const key = n.node || n.label;
    if (!by.has(key)) by.set(key, { key, node: n.node || '', name: n.hub || n.label, blocks: [] });
    const left = (Math.max(s, gridStart.value) - gridStart.value) / 3600e3 * PX_H;
    const right = (Math.min(e, end) - gridStart.value) / 3600e3 * PX_H;
    by.get(key).blocks.push({
      id: n.id,
      label: n.label,
      range: rangeOf(n),
      color: CAT_COLOR[n.category] || CAT_COLOR.general,
      left,
      width: Math.max(40, right - left - 4),
      live: n.state === 'live',
      cutL: s < gridStart.value,
      cutR: e > end,
    });
  }
  // The channel with a net on the air comes first, so it is in view when the list starts; then by channel number.
  const live = (g) => (g.blocks.some((b) => b.live) ? 0 : 1);
  return [...by.values()].sort((a, b) => live(a) - live(b) || (Number(a.node) || 0) - (Number(b.node) || 0) || a.name.localeCompare(b.name));
});
const useGrid = computed(() => data.value?.settings?.layout !== 'cards' && gridRows.value.length > 0);

// Day headings with the nets under them
const rows = computed(() => {
  const out = [];
  let last = '';
  for (const n of nets.value) {
    const t = new Date(n.startAt).getTime();
    const k = dayKey(t);
    if (k !== last) {
      last = k;
      const w = when(n.startAt).day;
      out.push({ key: `d${k}`, day: `${w} · ${fmt({ weekday: 'long', month: 'long', day: 'numeric' }).format(t)}`.replace(/^(Today|Tomorrow) · \w+, /, '$1 · ') });
    }
    out.push({
      key: n.id,
      label: n.label,
      cat: catLabel(n.category),
      color: CAT_COLOR[n.category] || CAT_COLOR.general,
      hub: n.hub,
      netControl: n.netControl,
      range: rangeOf(n),
      soon: soonOf(n),
      live: n.state === 'live',
    });
  }
  return out;
});
const liveIds = computed(() => new Set(data.value?.onAir?.ids || []));
const list = ref(null);
const listH = ref(0);
let offset = 0;
let last = 0;
let raf = 0;
const repeats = ref(2);
watch(nets, async () => {
  await nextTick();
  const one = list.value?.querySelector('.copy');
  if (!one) return;
  listH.value = one.offsetHeight;
  // Short lists repeat until they fill the window, so the scroll never shows a gap.
  repeats.value = listH.value > 0 ? Math.max(2, Math.ceil(520 / listH.value) + 1) : 2;
});
function tick(ts) {
  const dt = last ? Math.min(0.1, (ts - last) / 1000) : 0;
  last = ts;
  if (listH.value > 0 && list.value) {
    offset = (offset + dt * (data.value?.settings?.scroll || 40)) % listH.value;
    list.value.style.transform = `translateY(${-offset}px)`;
  }
  raf = requestAnimationFrame(tick);
}
onMounted(() => (raf = requestAnimationFrame(tick)));

const brand = computed(() => data.value?.branding || null);
// Colours: the club's, or the standard ones. Everything below paints with these variables.
const mixHex = (a, b, t) => {
  const v = (h, i) => parseInt(h.slice(i, i + 2), 16);
  return `#${[1, 3, 5].map((i) => Math.round(v(a, i) + (v(b, i) - v(a, i)) * t).toString(16).padStart(2, '0')).join('')}`;
};
const palette = computed(() => {
  const k = brand.value?.colors;
  if (!k) return { page: '#0b1220', deep: '#05070b', panel: '#0f1626', accent: '#fbbf24', second: '#7cc4ff', text: '#e8edf5', muted: '#9db4d8', live: '#ef4444', liveDark: '#b91c1c', line: '#16213a', glow: '#17325e' };
  return {
    page: k.page,
    deep: mixHex(k.page, '#000000', 0.45),
    panel: k.panel,
    accent: k.accent,
    second: k.second,
    text: k.text,
    muted: mixHex(k.text, k.page, 0.38),
    live: k.live,
    liveDark: mixHex(k.live, '#000000', 0.3),
    line: mixHex(k.panel, k.text, 0.12),
    glow: mixHex(k.page, k.second, 0.28),
  };
});
const cssVars = computed(() => Object.fromEntries(Object.entries(palette.value).map(([k, v]) => [`--${k}`, v])));
const onAir = computed(() => data.value?.onAir || null);
const talking = computed(() => (data.value?.talking || []).map((t) => t.callsign || t.node).filter(Boolean).join(', '));
</script>

<template>
  <div class="viewport" :style="cssVars">
    <div class="stage" :style="{ transform: `translate(-50%, -50%) scale(${scale})` }">
      <!-- ============ top half: weather / radar ============ -->
      <section class="top">
        <transition name="fade">
          <div v-if="view === 'wx'" key="wx" class="wx">
            <template v-if="wx">
              <div class="now">
                <div class="place">{{ wx.place }}</div>
                <div class="temp">{{ wx.now?.tempF ?? wx.forecast?.[0]?.temp ?? '--' }}<span>°F</span></div>
                <div class="cond">{{ wx.now?.text || wx.forecast?.[0]?.short }}</div>
                <div class="facts">
                  <span v-if="wx.now?.feelsF != null && wx.now.feelsF !== wx.now.tempF">Feels {{ wx.now.feelsF }}°</span>
                  <span v-if="wx.now?.windMph != null">Wind {{ wx.now.windDir }} {{ wx.now.windMph }} mph<template v-if="wx.now.gustMph"> (gusts {{ wx.now.gustMph }})</template></span>
                  <span v-if="wx.now?.humidity != null">Humidity {{ wx.now.humidity }}%</span>
                </div>
              </div>
              <div class="fc">
                <div v-for="p in wx.forecast.slice(0, 4)" :key="p.name" class="day">
                  <div class="dn">{{ p.name }}</div>
                  <div class="dt" :class="p.isDay ? 'hi' : 'lo'">{{ p.temp }}°</div>
                  <div class="ds">{{ p.short }}</div>
                  <div v-if="p.rain" class="dr">{{ p.rain }}% rain</div>
                </div>
              </div>
              <div v-if="wx.alerts?.length" class="alert">⚠ {{ wx.alerts[0].event }}<template v-if="wx.alerts.length > 1"> +{{ wx.alerts.length - 1 }} more</template></div>
            </template>
            <div v-else class="nowx">{{ data?.weatherError || (data?.settings?.weather === false ? '' : 'Loading the weather…') }}</div>
          </div>
          <div v-else key="radar" class="radar">
            <div class="tiles">
              <img v-for="t in radarTiles" :key="`b${t.tx},${t.ty}`" :src="baseUrl(t)" :style="{ left: t.left + 'px', top: t.top + 'px' }" alt="" />
              <template v-for="(f, i) in frames" :key="f.time">
                <img v-for="t in radarTiles" v-show="i === frameIdx" :key="`r${f.time}${t.tx},${t.ty}`" class="rv" :src="tileUrl(f.url, t)" :style="{ left: t.left + 'px', top: t.top + 'px' }" alt="" />
              </template>
              <div class="pin"></div>
            </div>
            <div class="credit">Map © Esri · Radar RainViewer</div>
            <div class="rlabel">RADAR · {{ radarTime }}</div>
            <div class="rtemp" v-if="wx">{{ wx.now?.tempF ?? '--' }}°F <small>{{ wx.now?.text }}</small></div>
          </div>
        </transition>
      </section>

      <!-- ============ bottom half: clock, on air, nets ============ -->
      <section class="bottom">
        <div class="bar" :class="{ branded: brand }">
          <div class="clock">{{ clock }} <small>{{ zone }}</small></div>
          <div class="date" :class="{ branded: brand }">
            <img v-if="brand" :src="brand.logo" alt="" class="blogo" />
            <div>{{ dateLine }}<br /><b>{{ brand ? [brand.shortName, data?.callsign].filter(Boolean).join(' · ') : data?.callsign }}</b></div>
          </div>
          <div class="air" :class="{ on: onAir }">
            <template v-if="onAir"><i></i>ON AIR · {{ onAir.label }}<span v-if="talking" class="who">{{ talking }}</span></template>
            <template v-else-if="talking"><i></i>{{ talking }}</template>
            <template v-else>Nets &amp; schedule</template>
          </div>
        </div>
        <div v-if="useGrid" class="gridhead">
          <div class="gh-chan">CHANNEL <small>{{ zone }}</small></div>
          <div class="gh-time">
            <span v-for="t in ticks" :key="t.x" class="tick" :class="{ hour: t.hour }" :style="{ left: t.x + 'px' }">{{ t.text }}</span>
            <span class="nowtag" :style="{ left: nowX + 'px' }">NOW</span>
          </div>
        </div>
        <div class="scroller" :class="{ grid: useGrid }">
          <div v-if="useGrid" class="nowline" :style="{ left: CHAN_W + nowX + 'px' }"></div>
          <div ref="list" class="list">
            <div v-for="n in repeats" :key="n" class="copy">
              <template v-if="useGrid">
                <div v-for="g in gridRows" :key="`${n}${g.key}`" class="grow">
                  <div class="gchan"><b>{{ g.node }}</b><span>{{ g.name }}</span></div>
                  <div class="glane">
                    <div v-for="b in g.blocks" :key="b.id" class="gblock" :class="{ live: b.live, cutL: b.cutL, cutR: b.cutR }" :style="{ left: b.left + 'px', width: b.width + 'px', '--c': b.color }">
                      <div class="gname"><i v-if="b.live"></i>{{ b.label }}</div>
                      <div class="grange">{{ b.range }}</div>
                    </div>
                  </div>
                </div>
              </template>
              <template v-else v-for="r in rows" :key="`${n}${r.key}`">
                <div v-if="r.day" class="dayhead"><span>{{ r.day }}</span><i></i></div>
                <div v-else class="card" :class="{ live: r.live }" :style="{ '--c': r.color }">
                  <div class="time"><b>{{ r.range }}</b><small v-if="r.soon">{{ r.soon }}</small></div>
                  <div class="info">
                    <div class="nm">{{ r.label }}</div>
                    <div class="sub"><span class="chip">{{ r.cat }}</span><span v-if="r.hub">{{ r.hub }}</span><span v-if="r.netControl">Net control {{ r.netControl }}</span></div>
                  </div>
                  <div v-if="r.live" class="tag">LIVE NOW</div>
                </div>
              </template>
              <div v-if="!useGrid && !rows.length" class="card" style="--c: var(--muted)"><div class="info"><div class="nm">No nets are scheduled in the next days.</div></div></div>
            </div>
          </div>
          <div class="shade top-shade"></div>
          <div class="shade bottom-shade"></div>
        </div>
      </section>
      <div v-if="failed" class="lost">Reconnecting…</div>
    </div>
  </div>
</template>

<style scoped>
.viewport { position: fixed; inset: 0; overflow: hidden; background: var(--deep); font-family: 'DejaVu Sans', 'Segoe UI', system-ui, sans-serif; color: var(--text); }
.stage { position: absolute; left: 50%; top: 50%; width: 1280px; height: 720px; transform-origin: center; background: linear-gradient(180deg, var(--page), var(--deep)); overflow: hidden; }
.top { position: absolute; inset: 0 0 360px 0; overflow: hidden; }
.bottom { position: absolute; inset: 360px 0 0 0; border-top: 3px solid var(--accent); background: var(--page); }

.wx, .radar { position: absolute; inset: 0; }
.wx { display: grid; grid-template-columns: 500px 1fr; gap: 24px; padding: 22px 34px 46px; background: radial-gradient(ellipse at 20% 0%, var(--glow) 0%, transparent 70%); }
.place { font-size: 22px; letter-spacing: 2px; text-transform: uppercase; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.temp { font-size: 118px; line-height: 1.05; font-weight: 700; color: #fff; }
.temp span { font-size: 46px; color: var(--accent); vertical-align: top; margin-left: 4px; }
.cond { font-size: 32px; color: var(--accent); margin-top: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.facts { display: flex; gap: 6px 18px; flex-wrap: wrap; margin-top: 8px; font-size: 19px; color: var(--muted); }
.fc { display: grid; grid-template-columns: repeat(4, 1fr); gap: 12px; align-self: center; }
.day { background: rgba(255, 255, 255, 0.06); border: 1px solid rgba(255, 255, 255, 0.1); border-radius: 14px; padding: 12px 10px; text-align: center; height: 238px; overflow: hidden; }
.dn { font-size: 19px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-weight: 700; color: var(--text); }
.dt { font-size: 52px; font-weight: 700; margin: 4px 0; }
.dt.hi { color: var(--accent); }
.dt.lo { color: var(--second); }
.ds { font-size: 18px; color: var(--text); line-height: 1.25; display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
.dr { margin-top: 8px; font-size: 18px; color: var(--second); }
.alert { position: absolute; left: 0; right: 0; bottom: 0; background: var(--liveDark); color: #fff; font-size: 21px; font-weight: 700; padding: 6px 34px; letter-spacing: 1px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.nowx { grid-column: 1 / -1; align-self: center; text-align: center; font-size: 30px; color: var(--muted); }

.radar { background: var(--deep); }
.tiles { position: absolute; inset: 0; overflow: hidden; }
.tiles img { position: absolute; width: 256px; height: 256px; }
.tiles img.rv { opacity: 0.85; }
.pin { position: absolute; left: 632px; top: 172px; width: 16px; height: 16px; border-radius: 50%; background: var(--accent); border: 3px solid #fff; box-shadow: 0 0 0 4px rgba(251, 191, 36, 0.35); }
.rlabel { position: absolute; left: 16px; top: 14px; background: rgba(5, 7, 11, 0.8); padding: 6px 14px; border-radius: 8px; font-size: 22px; font-weight: 700; letter-spacing: 2px; color: var(--accent); }
.credit { position: absolute; left: 16px; bottom: 8px; font-size: 12px; color: var(--muted); background: rgba(5, 7, 11, 0.6); padding: 2px 8px; border-radius: 4px; }
.rtemp { position: absolute; right: 16px; top: 14px; background: rgba(5, 7, 11, 0.8); padding: 6px 14px; border-radius: 8px; font-size: 34px; font-weight: 700; }
.rtemp small { font-size: 18px; font-weight: 400; color: var(--muted); margin-left: 8px; }

.bar.branded { grid-template-columns: 450px 320px minmax(0, 1fr); }
.bar.branded .air { font-size: 20px; }
.blogo { height: 46px; max-width: 90px; object-fit: contain; flex: none; }
.bar { height: 88px; display: grid; grid-template-columns: 450px 250px minmax(0, 1fr); align-items: center; padding: 0 30px; gap: 20px; background: var(--panel); border-bottom: 1px solid var(--line); }
.clock { font-size: 52px; white-space: nowrap; font-weight: 700; font-variant-numeric: tabular-nums; }
.clock small { font-size: 22px; color: var(--accent); }
.date { display: flex; align-items: center; gap: 12px; font-size: 19px; color: var(--muted); line-height: 1.3; white-space: nowrap; }
.date b { color: var(--accent); letter-spacing: 2px; }
.air { justify-self: end; max-width: 100%; min-width: 0; font-size: 24px; font-weight: 700; color: var(--muted); text-align: right; display: flex; align-items: center; gap: 12px; white-space: nowrap; overflow: hidden; box-sizing: border-box; }
.air.on { color: #fff; background: var(--liveDark); padding: 10px 18px; border-radius: 12px; }
.air > i { flex: none; }
.air i { width: 14px; height: 14px; border-radius: 50%; background: var(--live); box-shadow: 0 0 10px var(--live); animation: pulse 1.2s infinite; }
.air .who { font-weight: 400; font-size: 19px; color: #ffd6d6; overflow: hidden; text-overflow: ellipsis; }
@keyframes pulse { 50% { opacity: 0.25; } }

.scroller { position: absolute; left: 0; right: 0; top: 88px; bottom: 0; overflow: hidden; }
.list { will-change: transform; }
.dayhead { display: flex; align-items: center; gap: 16px; height: 44px; padding: 0 28px; font-size: 19px; font-weight: 700; letter-spacing: 2px; text-transform: uppercase; color: var(--accent); }
.dayhead i { flex: 1; height: 2px; background: linear-gradient(90deg, var(--accent), transparent); opacity: 0.55; }
.card { display: grid; grid-template-columns: 300px minmax(0, 1fr) auto; align-items: center; gap: 20px; height: 78px; margin: 0 24px 9px; padding: 0 22px 0 18px; border-radius: 16px; border: 2px solid color-mix(in srgb, var(--c) 50%, transparent); border-left: 10px solid var(--c); background: linear-gradient(90deg, color-mix(in srgb, var(--c) 26%, var(--page)), color-mix(in srgb, var(--c) 9%, var(--page))); box-shadow: 0 3px 10px rgba(0, 0, 0, 0.35); }
.time b { display: block; font-size: 26px; font-weight: 700; color: var(--text); font-variant-numeric: tabular-nums; white-space: nowrap; }
.time small { display: block; font-size: 17px; color: var(--accent); margin-top: 1px; }
.nm { font-size: 27px; line-height: 1.15; font-weight: 700; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.sub { display: flex; align-items: center; gap: 14px; margin-top: 4px; font-size: 18px; color: var(--muted); white-space: nowrap; overflow: hidden; }
.chip { flex: none; font-size: 14px; font-weight: 700; letter-spacing: 1px; text-transform: uppercase; padding: 2px 10px; border-radius: 999px; color: var(--c); background: color-mix(in srgb, var(--c) 18%, transparent); border: 1px solid color-mix(in srgb, var(--c) 60%, transparent); }
.card.live { border-color: var(--live); border-left-color: var(--live); background: linear-gradient(90deg, color-mix(in srgb, var(--live) 42%, var(--page)), color-mix(in srgb, var(--live) 14%, var(--page))); box-shadow: 0 0 18px color-mix(in srgb, var(--live) 55%, transparent); }
.tag { background: var(--live); color: #fff; font-size: 18px; font-weight: 700; letter-spacing: 1px; padding: 7px 16px; border-radius: 999px; animation: pulse 1.6s infinite; }
/* time grid */
.gridhead { position: absolute; left: 0; right: 0; top: 88px; height: 32px; display: flex; background: var(--panel); border-bottom: 1px solid var(--line); font-size: 15px; z-index: 3; }
.gh-chan { width: 250px; flex: none; padding: 0 16px; line-height: 32px; font-weight: 700; letter-spacing: 2px; color: var(--muted); display: flex; justify-content: space-between; }
.gh-chan small { color: var(--accent); letter-spacing: 0; }
.gh-time { position: relative; flex: 1; overflow: hidden; }
.tick { position: absolute; top: 0; height: 32px; line-height: 32px; padding-left: 8px; border-left: 1px solid var(--line); color: var(--muted); white-space: nowrap; }
.tick.hour { color: var(--text); font-weight: 700; border-left-color: color-mix(in srgb, var(--muted) 60%, transparent); }
.nowtag { position: absolute; top: 5px; transform: translateX(-50%); background: var(--live); color: #fff; font-size: 12px; font-weight: 700; padding: 2px 8px; border-radius: 4px; letter-spacing: 1px; }
.scroller.grid { top: 120px; }
.nowline { position: absolute; top: 0; bottom: 0; width: 3px; margin-left: -1px; background: var(--live); box-shadow: 0 0 10px var(--live); z-index: 2; pointer-events: none; }
.grow { display: flex; height: 62px; border-bottom: 1px solid var(--line); }
.gchan { width: 250px; flex: none; padding: 0 16px; display: flex; flex-direction: column; justify-content: center; background: color-mix(in srgb, var(--panel) 80%, var(--page)); border-right: 1px solid var(--line); }
.gchan b { font: 700 22px/1.1 ui-monospace, Menlo, Consolas, monospace; color: var(--accent); }
.gchan span { font-size: 16px; color: var(--text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.glane { position: relative; flex: 1; background-image: repeating-linear-gradient(90deg, transparent 0, transparent 126px, var(--line) 127px, transparent 128px); }
.gblock { position: absolute; top: 5px; height: 52px; box-sizing: border-box; padding: 4px 10px; border-radius: 10px; border: 2px solid color-mix(in srgb, var(--c) 65%, transparent); background: linear-gradient(180deg, color-mix(in srgb, var(--c) 38%, var(--page)), color-mix(in srgb, var(--c) 20%, var(--page))); overflow: hidden; box-shadow: 0 2px 6px rgba(0, 0, 0, 0.4); }
.gblock.cutL { border-top-left-radius: 0; border-bottom-left-radius: 0; border-left-style: dashed; }
.gblock.cutR { border-top-right-radius: 0; border-bottom-right-radius: 0; border-right-style: dashed; }
.gblock.live { border-color: var(--live); background: linear-gradient(180deg, color-mix(in srgb, var(--live) 55%, var(--page)), color-mix(in srgb, var(--live) 30%, var(--page))); box-shadow: 0 0 14px color-mix(in srgb, var(--live) 60%, transparent); }
.gname { font-size: 19px; font-weight: 700; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; line-height: 1.25; }
.gname i { display: inline-block; width: 11px; height: 11px; border-radius: 50%; background: #fff; margin-right: 8px; animation: pulse 1.2s infinite; }
.grange { font-size: 14px; color: color-mix(in srgb, var(--text) 80%, transparent); white-space: nowrap; }
.shade { position: absolute; left: 0; right: 0; height: 26px; pointer-events: none; }
.top-shade { top: 0; background: linear-gradient(var(--page), transparent); }
.bottom-shade { bottom: 0; height: 40px; background: linear-gradient(transparent, var(--page)); }
.lost { position: absolute; right: 12px; bottom: 8px; font-size: 14px; color: #f87171; }
.fade-enter-active, .fade-leave-active { transition: opacity 0.8s; }
.fade-enter-from, .fade-leave-to { opacity: 0; }
</style>

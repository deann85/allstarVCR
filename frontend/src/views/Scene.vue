<script setup>
/**
 * The Scene: weather (and now and then the radar) on the top half, the time and the nets scrolling
 * on the bottom half. Meant for a screen of its own: YouTube (a browser on a virtual screen, see
 * backend/src/scene.js), a TV's browser, a kiosk. No login: the address carries a secret key (?k=).
 * Designed on a 1280x720 stage that is scaled to fill whatever window it is in.
 */
import { ref, computed, onMounted, onUnmounted, watch, nextTick } from 'vue';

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

const onAir = computed(() => data.value?.onAir || null);
const talking = computed(() => (data.value?.talking || []).map((t) => t.callsign || t.node).filter(Boolean).join(', '));
</script>

<template>
  <div class="viewport">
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
        <div class="bar">
          <div class="clock">{{ clock }} <small>{{ zone }}</small></div>
          <div class="date">{{ dateLine }}<br /><b>{{ data?.callsign }}</b></div>
          <div class="air" :class="{ on: onAir }">
            <template v-if="onAir"><i></i>ON AIR · {{ onAir.label }}<span v-if="talking" class="who">{{ talking }}</span></template>
            <template v-else-if="talking"><i></i>{{ talking }}</template>
            <template v-else>Nets &amp; schedule</template>
          </div>
        </div>
        <div class="scroller">
          <div ref="list" class="list">
            <div v-for="n in repeats" :key="n" class="copy">
              <div v-for="net in nets" :key="`${n}${net.id}`" class="net" :class="{ live: liveIds.has(net.id) }">
                <div class="when"><b>{{ when(net.startAt).day }}</b>{{ when(net.startAt).time }}</div>
                <div class="nm">{{ net.label }}<small v-if="net.hub"> · {{ net.hub }}</small></div>
                <div class="nc">{{ net.netControl ? `Net control ${net.netControl}` : '' }}</div>
                <div v-if="liveIds.has(net.id)" class="tag">LIVE NOW</div>
              </div>
              <div v-if="!nets.length" class="net"><div class="nm">No nets are scheduled in the next days.</div></div>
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
.viewport { position: fixed; inset: 0; overflow: hidden; background: #05070b; font-family: 'DejaVu Sans', 'Segoe UI', system-ui, sans-serif; color: #e8edf5; }
.stage { position: absolute; left: 50%; top: 50%; width: 1280px; height: 720px; transform-origin: center; background: linear-gradient(180deg, #0b1220, #070a12); overflow: hidden; }
.top { position: absolute; inset: 0 0 360px 0; overflow: hidden; }
.bottom { position: absolute; inset: 360px 0 0 0; border-top: 3px solid #f59e0b; background: #090d16; }

.wx, .radar { position: absolute; inset: 0; }
.wx { display: grid; grid-template-columns: 500px 1fr; gap: 24px; padding: 22px 34px 46px; background: radial-gradient(ellipse at 20% 0%, #17325e 0%, transparent 70%); }
.place { font-size: 22px; letter-spacing: 2px; text-transform: uppercase; color: #9db4d8; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.temp { font-size: 118px; line-height: 1.05; font-weight: 700; color: #fff; }
.temp span { font-size: 46px; color: #fbbf24; vertical-align: top; margin-left: 4px; }
.cond { font-size: 32px; color: #fbbf24; margin-top: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.facts { display: flex; gap: 6px 18px; flex-wrap: wrap; margin-top: 8px; font-size: 19px; color: #b7c6df; }
.fc { display: grid; grid-template-columns: repeat(4, 1fr); gap: 12px; align-self: center; }
.day { background: rgba(255, 255, 255, 0.06); border: 1px solid rgba(255, 255, 255, 0.1); border-radius: 14px; padding: 12px 10px; text-align: center; height: 238px; overflow: hidden; }
.dn { font-size: 19px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-weight: 700; color: #cfe0ff; }
.dt { font-size: 52px; font-weight: 700; margin: 4px 0; }
.dt.hi { color: #fbbf24; }
.dt.lo { color: #7cc4ff; }
.ds { font-size: 18px; color: #d3dcee; line-height: 1.25; display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
.dr { margin-top: 8px; font-size: 18px; color: #7cc4ff; }
.alert { position: absolute; left: 0; right: 0; bottom: 0; background: #b91c1c; color: #fff; font-size: 21px; font-weight: 700; padding: 6px 34px; letter-spacing: 1px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.nowx { grid-column: 1 / -1; align-self: center; text-align: center; font-size: 30px; color: #7f93b5; }

.radar { background: #0b0f17; }
.tiles { position: absolute; inset: 0; overflow: hidden; }
.tiles img { position: absolute; width: 256px; height: 256px; }
.tiles img.rv { opacity: 0.85; }
.pin { position: absolute; left: 632px; top: 172px; width: 16px; height: 16px; border-radius: 50%; background: #fbbf24; border: 3px solid #fff; box-shadow: 0 0 0 4px rgba(251, 191, 36, 0.35); }
.rlabel { position: absolute; left: 16px; top: 14px; background: rgba(5, 7, 11, 0.8); padding: 6px 14px; border-radius: 8px; font-size: 22px; font-weight: 700; letter-spacing: 2px; color: #fbbf24; }
.credit { position: absolute; left: 16px; bottom: 8px; font-size: 12px; color: #8aa0c4; background: rgba(5, 7, 11, 0.6); padding: 2px 8px; border-radius: 4px; }
.rtemp { position: absolute; right: 16px; top: 14px; background: rgba(5, 7, 11, 0.8); padding: 6px 14px; border-radius: 8px; font-size: 34px; font-weight: 700; }
.rtemp small { font-size: 18px; font-weight: 400; color: #b7c6df; margin-left: 8px; }

.bar { height: 88px; display: grid; grid-template-columns: 400px 250px minmax(0, 1fr); align-items: center; padding: 0 30px; gap: 20px; background: #0f1626; border-bottom: 1px solid #1e2b45; }
.clock { font-size: 54px; white-space: nowrap; font-weight: 700; font-variant-numeric: tabular-nums; }
.clock small { font-size: 22px; color: #fbbf24; }
.date { font-size: 19px; color: #9db4d8; line-height: 1.3; white-space: nowrap; }
.date b { color: #fbbf24; letter-spacing: 2px; }
.air { justify-self: end; max-width: 100%; min-width: 0; font-size: 24px; font-weight: 700; color: #7f93b5; text-align: right; display: flex; align-items: center; gap: 12px; white-space: nowrap; overflow: hidden; box-sizing: border-box; }
.air.on { color: #fff; background: #b91c1c; padding: 10px 18px; border-radius: 12px; }
.air > i { flex: none; }
.air i { width: 14px; height: 14px; border-radius: 50%; background: #ef4444; box-shadow: 0 0 10px #ef4444; animation: pulse 1.2s infinite; }
.air .who { font-weight: 400; font-size: 19px; color: #ffd6d6; overflow: hidden; text-overflow: ellipsis; }
@keyframes pulse { 50% { opacity: 0.25; } }

.scroller { position: absolute; left: 0; right: 0; top: 88px; bottom: 0; overflow: hidden; }
.list { will-change: transform; }
.net { display: grid; grid-template-columns: 230px 1fr 330px 130px; align-items: center; gap: 16px; height: 62px; padding: 0 34px; border-bottom: 1px solid #16213a; font-size: 26px; }
.when { color: #fbbf24; font-variant-numeric: tabular-nums; }
.when b { display: block; font-size: 17px; font-weight: 400; color: #9db4d8; line-height: 1; margin-bottom: 2px; }
.nm { font-weight: 700; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.nm small { font-weight: 400; color: #8aa0c4; font-size: 20px; }
.nc { color: #9db4d8; font-size: 20px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.net.live { background: linear-gradient(90deg, rgba(185, 28, 28, 0.55), rgba(185, 28, 28, 0.15)); }
.tag { background: #ef4444; color: #fff; font-size: 17px; font-weight: 700; text-align: center; padding: 5px 0; border-radius: 6px; }
.shade { position: absolute; left: 0; right: 0; height: 26px; pointer-events: none; }
.top-shade { top: 0; background: linear-gradient(#090d16, transparent); }
.bottom-shade { bottom: 0; height: 40px; background: linear-gradient(transparent, #090d16); }
.lost { position: absolute; right: 12px; bottom: 8px; font-size: 14px; color: #f87171; }
.fade-enter-active, .fade-leave-active { transition: opacity 0.8s; }
.fade-enter-from, .fade-leave-to { opacity: 0; }
</style>

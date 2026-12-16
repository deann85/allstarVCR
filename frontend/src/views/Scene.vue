<script setup>
/**
 * The Scene, run like an old cable TV guide channel: most of the time the "guide" (weather on the top
 * half, the clock and the nets a page at a time on the bottom half); every few minutes a full-screen
 * break wipes in, the radar and the operator's own pictures and videos taking turns, then wipes back.
 * Meant for a screen of its own: YouTube (a browser on a virtual screen, see backend/src/scene.js),
 * a TV's browser, a kiosk. No login: the address carries a secret key (?k=).
 * Designed on a 1280x720 stage that is scaled to fill whatever window it is in.
 */
import { ref, computed, onMounted, onUnmounted, watch, nextTick } from 'vue';
import { CATEGORIES } from '../lib/categories';
import SceneMap from '../components/SceneMap.vue';
import ScenePsk from '../components/ScenePsk.vue';

const params = new URLSearchParams(location.search);
const key = params.get('k') || '';
// ?show=guide|radar|media pins one segment (previews, screenshots); ?show=media shows the first picture or
// video. The old ?show=wx and ?show=forecast mean the guide.
const SHOWS = { guide: 'guide', wx: 'guide', forecast: 'guide', radar: 'radar', regional: 'regional', national: 'national', media: 'media', psk: 'psk' };
// The full-screen maps (SceneMap): the radar around the station's place (or its region), the regional
// weather map and the national radar; and the PSK Reporter map (ScenePsk), on its own interval like them.
const MAPS = ['radar', 'regional', 'national', 'psk'];
const forced = SHOWS[params.get('show')] || '';
// The stream's own browser (backend/src/scene.js) reports what goes on the air: the as-run log, and a
// video's sound for the stream. A TV's browser or a preview doesn't.
const streamMode = params.get('mode') === 'stream';
const data = ref(null);
const failed = ref(false);
const nowMs = ref(Date.now());
const segment = ref(forced || 'guide'); // 'guide' | 'radar' | 'regional' | 'national' | 'media' | 'program'
const media = ref(null); // the picture or video on screen ({ id, kind, seconds, sound, ad? })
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
  timers.push(setInterval(step, 1000));
  timers.push(setInterval(pollCues, 1000));
});
onUnmounted(() => {
  window.removeEventListener('resize', fit);
  timers.forEach(clearInterval);
});

const tzId = computed(() => data.value?.tz || undefined);
const fmt = (opts) => new Intl.DateTimeFormat('en-US', { timeZone: tzId.value, ...opts });
const clock = computed(() => fmt({ hour: 'numeric', minute: '2-digit', second: '2-digit' }).format(nowMs.value));
// UTC next to it when the station turns that on (24-hour, like a logbook)
const utcOn = computed(() => data.value?.settings?.utcClock === true);
const utc = computed(() => new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).format(nowMs.value));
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

// ---------------------------------------------------------------- the segment cycle
const wx = computed(() => data.value?.weather || null);
const radarOn = computed(() => Boolean(data.value?.settings?.radar && data.value?.radar?.frames?.length && data.value?.where));
// The full-screen breaks take turns: the radar (when it's on and has a picture), then each of the
// operator's pictures and videos in their order, then the radar again...
// "All regions" (a national feed): every region with its cities in, taking turns.
const regionList = computed(() => (data.value?.regions || []).filter((r) => r.cities?.length));
const regional = computed(() => (data.value?.settings?.regional && (regionList.value.length || data.value?.regional?.cities?.length) ? data.value.regional || regionList.value[0] : null));
let mapRegIdx = 0;
const mapRegionId = ref(''); // the region on the regional map now (all regions taking turns)
const shownRegional = computed(() => regionList.value.find((r) => r.id === mapRegionId.value) || data.value?.regional || null);
const national = computed(() => (data.value?.settings?.national && data.value?.national?.cities?.length && data.value?.radar?.frames?.length ? data.value.national : null));
// The guide's top half shows the region's cities instead of one place ("Weather for: a region").
const areaMode = computed(() => data.value?.settings?.wxArea === 'region');
// With all regions taking turns, the top half moves to the next one every areaHold seconds.
const areaIdx = ref(0);
const areaRegion = computed(() => (!areaMode.value ? null : regionList.value.length ? regionList.value[areaIdx.value % regionList.value.length] : data.value?.regional || null));
const areaCities = computed(() => areaRegion.value?.cities || null);
const playlist = computed(() => [...(radarOn.value ? [{ kind: 'radar', id: 'radar' }] : []), ...(data.value?.media || [])]);
// The regional map and the national radar don't take turns: each comes up on its own interval (TV
// Station -> Weather), in the first break after that many minutes, before the break's turn.
const lastShown = { regional: -Infinity, national: -Infinity, psk: -Infinity };
// PSK Reporter: only when there is something to show (no reports in the time span: no break for it)
const pskOn = computed(() => Boolean(data.value?.settings?.psk && data.value?.psk?.reports?.length));
function dueMaps(mark = true) {
  const st = data.value?.settings || {};
  const out = [];
  for (const [k, on, every] of [
    ['regional', regional.value, st.regionalEvery || 15],
    ['national', national.value, st.nationalEvery || 30],
    ['psk', pskOn.value, st.pskEvery || 15],
  ]) {
    if (on && Date.now() - lastShown[k] >= every * 60e3 - 5e3) {
      if (mark) lastShown[k] = Date.now();
      // The regional map with all regions: the next region each time it comes up.
      const region = k === 'regional' && mark && regionList.value.length ? regionList.value[mapRegIdx++ % regionList.value.length] : null;
      out.push({ kind: k, id: k, region });
    }
  }
  return out;
}
const tv = computed(() => data.value?.tv || null);
let fullIdx = 0;
/** Sponsor spots for a break: up to the set number, picked by weight, no ad twice. */
function pickAds(max) {
  const pool = (tv.value?.ads || []).filter((a) => a.placement === 'break');
  const out = [];
  while (out.length < max && pool.length) {
    let r = Math.random() * pool.reduce((t, a) => t + a.weight, 0);
    const i = pool.findIndex((a) => (r -= a.weight) < 0);
    out.push(pool.splice(i < 0 ? 0 : i, 1)[0]);
  }
  return out.map((a) => ({ ...a.media, ad: { id: a.id, name: a.name, sponsor: a.sponsor } }));
}
// What is left of this break: the ads first (a "pod"), then the radar or one of the operator's own.
const queue = [];
function nextBreak(only = null) {
  const list = playlist.value;
  const items = only || [...pickAds(tv.value?.settings?.breaks?.adsPerBreak ?? 0), ...dueMaps(), ...(list.length ? [list[fullIdx++ % list.length]] : [])];
  if (!items.length) return false;
  queue.splice(0, queue.length, ...items);
  playNext();
  return true;
}
function playNext() {
  leaving();
  const it = queue.shift();
  segAge = 0;
  if (!it) return endBreak();
  if (MAPS.includes(it.kind)) {
    if (it.kind === 'regional') mapRegionId.value = it.region?.id || '';
    media.value = null;
    segment.value = it.kind;
    report({ kind: 'break' });
  } else {
    media.value = it;
    segment.value = 'media';
    report({ kind: it.ad ? 'ad' : 'break', id: it.ad?.id, mediaId: it.id, offset: 0 });
  }
}
/** The video going off the screen had its sound on the stream: stop it. */
function leaving() {
  const m = segment.value === 'program' ? progItem.value : segment.value === 'media' ? media.value : null;
  if (m?.kind === 'video' && m.sound) report({ event: 'end', mediaId: m.id });
}
const MAX_VIDEO = 600;
/** How long the current item lasts: pictures and the radar the set time, a video once through (or looped for its time). */
function breakLength(st) {
  if (MAPS.includes(segment.value)) return st.fullFor || 20;
  const m = media.value;
  if (!m) return 0;
  if (m.kind === 'image') return m.seconds || st.fullFor || 20;
  return m.seconds || MAX_VIDEO; // a video without a time ends itself (ended), this is only a safety net
}
/** This picture or video is done: the next one in the break, or back to the guide. */
function itemDone() {
  if (forced || segment.value === 'guide' || segment.value === 'program') return;
  playNext();
}
function endBreak() {
  if (forced || segment.value === 'guide') return;
  leaving();
  queue.length = 0;
  segment.value = 'guide';
  segAge = 0;
}

// ---------------------------------------------------------------- programs (a video or playlist at a set time)
const prog = computed(() => {
  const p = tv.value?.program;
  if (!p) return null;
  return (nowMs.value - Date.parse(p.startAt)) / 1000 < p.length ? p : null;
});
const progItem = ref(null); // { id, kind, sound, loop, length, key, offset }
function followProgram() {
  const p = prog.value;
  if (!p) {
    if (segment.value === 'program') {
      leaving();
      progItem.value = null;
      segment.value = 'guide';
      segAge = 0;
    }
    return;
  }
  const t = (Date.now() - Date.parse(p.startAt)) / 1000;
  let i = p.items.length - 1;
  while (i > 0 && p.items[i].at > t) i--;
  const key = `${p.id}@${p.startAt}#${i}`;
  if (segment.value !== 'program') {
    if (segment.value !== 'guide') leaving();
    queue.length = 0;
    segment.value = 'program';
  }
  if (progItem.value?.key === key) return;
  leaving();
  const it = p.items[i];
  progItem.value = { ...it, key, offset: Math.max(0, t - it.at), name: p.name };
  report({ kind: 'program', id: p.id, mediaId: it.id, offset: progItem.value.offset });
}
/** A program's video picks up where the program is (a page that loaded late, a TV that joined). */
function seekProgram(e) {
  const off = progItem.value?.offset || 0;
  if (off > 1 && Number.isFinite(e.target.duration)) e.target.currentTime = progItem.value.loop ? off % e.target.duration : Math.min(off, e.target.duration - 0.5);
}

// ---------------------------------------------------------------- the control room's cues, the as-run log
let cueN = 0;
const slate = ref(null);
async function pollCues() {
  try {
    const r = await fetch(`/api/scene/cue?k=${encodeURIComponent(key)}&since=${cueN}`, { cache: 'no-store' });
    if (!r.ok) return;
    const c = await r.json();
    if (cueN) for (const x of c.cues) takeCue(x);
    cueN = c.n;
    const was = slate.value?.text;
    slate.value = c.slate;
    if (c.slate && c.slate.text !== was) report({ kind: 'slate', name: [c.slate.text, c.slate.sub].filter(Boolean).join(' · ') });
  } catch {
    /* next second */
  }
}
function takeCue(c) {
  if (c.type === 'third') showThird({ line1: c.line1, line2: c.line2, seconds: c.seconds }, true);
  else if (c.type === 'clear') {
    thirds.length = 0;
    third.value = null;
  } else if (c.type === 'break' && !forced && segment.value === 'guide' && !prog.value) nextBreak() && (segAge = 0);
  else if (c.type === 'ad' && !forced && !prog.value) {
    const a = (tv.value?.ads || []).find((x) => x.id === c.id);
    if (a) nextBreak([{ ...a.media, ad: { id: a.id, name: a.name, sponsor: a.sponsor } }]);
  } else if (c.type === 'skip' && (segment.value === 'media' || MAPS.includes(segment.value))) itemDone();
  // A program started or cut short by hand: it is in the data, fetch it now rather than in 5 s.
  if (c.type === 'program' || c.type === 'skip') load();
}
function report(b) {
  if (!streamMode) return;
  fetch(`/api/scene/played?k=${encodeURIComponent(key)}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ event: 'start', ...b }) }).catch(() => {});
}

// ---------------------------------------------------------------- lower thirds
const third = ref(null); // { line1, line2, seconds } on screen now
const thirds = []; // waiting
let thirdTimer = null;
function showThird(t, now = false) {
  if (now) thirds.unshift(t);
  else if (!thirds.some((x) => x.line1 === t.line1 && x.line2 === t.line2)) thirds.push(t);
  if (now && third.value) {
    clearTimeout(thirdTimer);
    third.value = null;
    thirdTimer = setTimeout(nextThird, 700);
  } else if (!third.value) nextThird();
}
function nextThird() {
  const t = thirds.shift();
  if (!t) return;
  third.value = t;
  report({ kind: 'third', name: [t.line1, t.line2].filter(Boolean).join(' · ') });
  clearTimeout(thirdTimer);
  thirdTimer = setTimeout(() => {
    third.value = null;
    thirdTimer = setTimeout(nextThird, 900); // after the slide out
  }, (t.seconds || tv.value?.settings?.thirds?.seconds || 8) * 1000);
}
const seenTalker = new Map(); // callsign -> when last shown
const netShown = { label: '', at: 0 };
const customShown = new Map(); // id -> when last shown
function autoThirds() {
  const st = tv.value?.settings?.thirds;
  if (!st || forced || slate.value) return;
  const now = Date.now();
  if (st.talker) {
    for (const t of data.value?.talking || []) {
      const who = t.callsign || (t.node ? `Node ${t.node}` : '');
      if (!who || now - (seenTalker.get(who) || 0) < 10 * 60e3) continue;
      seenTalker.set(who, now);
      showThird({ line1: who, line2: [onAir.value ? onAir.value.label : '', t.callsign && t.node && !t.local ? `Node ${t.node}` : ''].filter(Boolean).join(' · ') || 'On the air' });
    }
  }
  const air = onAir.value;
  if (st.net && air) {
    const again = st.netEvery ? now - netShown.at >= st.netEvery * 60e3 : false;
    if (air.label !== netShown.label || again) {
      netShown.label = air.label;
      netShown.at = now;
      showThird({ line1: air.label, line2: [air.netControl ? `Net control ${air.netControl}` : '', air.hub].filter(Boolean).join(' · ') || 'On the air now' });
    }
  } else if (!air) netShown.label = '';
  for (const c of tv.value?.thirds || []) {
    const last = customShown.get(c.id);
    if (last === undefined) customShown.set(c.id, now - c.every * 60e3 + 60e3); // the first one a minute after the page starts
    else if (now - last >= c.every * 60e3) {
      customShown.set(c.id, now);
      showThird({ line1: c.line1, line2: c.line2 });
    }
  }
}

// ---------------------------------------------------------------- banner ads over the guide
const banners = computed(() => (tv.value?.settings?.banner?.on ? (tv.value?.ads || []).filter((a) => a.placement === 'banner') : []));
const banner = ref(null);
let bannerAge = 0;
let bannerIdx = 0;
function rotateBanner(force = false) {
  const list = banners.value;
  if (!list.length) return (banner.value = null);
  if (!force && banner.value && list.some((a) => a.id === banner.value.id) && ++bannerAge < (tv.value.settings.banner.seconds || 15)) return;
  bannerAge = 0;
  const a = list[bannerIdx++ % list.length];
  if (banner.value?.id === a.id && list.length > 1) return rotateBanner(true);
  banner.value = a;
  if (segment.value === 'guide') report({ kind: 'ad', id: a.id, mediaId: a.media.id });
}

// ---------------------------------------------------------------- ticker
const tickerText = computed(() => {
  const t = tv.value?.settings?.ticker;
  if (!t?.on) return '';
  const parts = [...(t.items || [])];
  if (t.alerts) for (const a of wx.value?.alerts || []) parts.unshift(`⚠ ${a.event}${a.headline ? `: ${a.headline}` : ''}`);
  if (t.nextNet) {
    const n = nets.value.find((x) => x.state !== 'live' && new Date(x.startAt).getTime() > nowMs.value);
    if (n) {
      const w = when(n.startAt);
      parts.push(`Next net: ${n.label}, ${w.day} at ${w.time}${n.netControl ? ` (net control ${n.netControl})` : ''}`);
    }
    if (onAir.value) parts.unshift(`On the air now: ${onAir.value.label}`);
  }
  if (t.sponsors && tv.value?.sponsors?.length) parts.push(`Thanks to our sponsors: ${tv.value.sponsors.join(', ')}`);
  return parts.filter(Boolean).join('   •   ');
});
const tickerOn = computed(() => Boolean(tickerText.value));
const tickerBox = ref(null);
const tickerW = ref(0);
watch(tickerText, async () => {
  await nextTick();
  tickerW.value = tickerBox.value?.scrollWidth / 2 || 0;
});
const tickerStyle = computed(() => ({ animationDuration: `${Math.max(10, tickerW.value / (tv.value?.settings?.ticker?.speed || 90))}s` }));
watch(tickerOn, measure);

// ---------------------------------------------------------------- the station bug (logo in a corner)
const bug = computed(() => {
  const b = tv.value?.settings?.bug;
  if (!b?.on || slate.value) return null;
  if (segment.value !== 'media' && segment.value !== 'program') return null;
  return b;
});
// One tick a second drives both the segments and the pages, reading the settings as they are now.
let segAge = 0;
let pageAge = 0;
let areaAge = 0;
function step() {
  const st = data.value?.settings || {};
  segAge++;
  if (!forced) {
    followProgram();
    if (segment.value === 'guide') {
      if (segAge >= (st.guideFor || 300)) {
        nextBreak();
        segAge = 0;
      } else if (segAge >= 60 && dueMaps(false).length) {
        // A map is due before the next break: a short break of its own (the schedule shows at least a minute).
        nextBreak(dueMaps());
        segAge = 0;
      }
    } else if (segment.value !== 'program' && segAge >= breakLength(st)) itemDone();
  }
  if (regionList.value.length > 1 && ++areaAge >= (st.areaHold || 15)) {
    areaAge = 0;
    areaIdx.value = (areaIdx.value + 1) % regionList.value.length;
  }
  autoThirds();
  rotateBanner();
  if (++pageAge >= (st.pageHold || 10)) {
    pageAge = 0;
    nextPage();
  }
}
const mediaUrl = (m) => `/api/scene/media/${m.id}/file?k=${encodeURIComponent(key)}`;
// ?show=media: the first picture or video, once the list is known.
watch(() => data.value?.media, (list) => forced === 'media' && (media.value = list?.find((m) => m.id === media.value?.id) || list?.[0] || null));
// Back on the guide: start the nets again from page one.
watch(segment, (s) => s === 'guide' && restartPages());

// The maps (full screen, SceneMap): RainViewer frames over a dark base map.
const frames = computed(() => (data.value?.radar?.frames || []).slice(-8));
const tick0 = ref(0);
const frameIdx = computed(() => Math.min(tick0.value, Math.max(0, frames.value.length - 1)));
const shownFrame = ref(-1); // the frame SceneMap is showing (it may hold on a newer one, radarBudget.js)
const radarTime = computed(() => {
  const f = frames.value[shownFrame.value];
  return f ? fmt({ hour: 'numeric', minute: '2-digit' }).format(f.time * 1000) : '';
});
// Walk through the frames, and rest on the newest one a little longer.
timers.push(setInterval(() => (tick0.value = MAPS.includes(segment.value) ? (tick0.value + 1) % (frames.value.length + 3) : 0), 600));
// The local radar: around the station's place (zoom 7, with a pin), or over its region.
const radarView = computed(() => {
  const w = data.value?.where;
  return w ? { center: { lat: w.lat, lon: w.lon }, zoom: w.area ? w.zoom : 7, pin: !w.area } : null;
});
const radarPlace = computed(() => (data.value?.where?.area ? data.value.where.name || data.value?.regional?.name || '' : wx.value?.place || ''));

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
    const key = n.channel || n.node || n.label;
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
const rowKeys = computed(() => (useGrid.value ? gridRows.value.map((g) => g.key) : nets.value.map((n) => n.id)).join('|'));
watch([rowKeys, useGrid], measure);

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
      cat: n.kind === 'dv' ? 'Digital voice' : catLabel(n.category),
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
// ---- pages: the list is drawn once and shown a screenful at a time, cut between rows, never repeated
const scroller = ref(null);
const list = ref(null);
const pages = ref([0]); // the top of each page, in px
const ends = ref([0]); // the bottom of the last whole row of each page
const boxH = ref(0);
const page = ref(0);
const instant = ref(false); // no roll animation (the jump back to page one happens while faded out)
const fading = ref(false);
async function measure() {
  await nextTick();
  const box = scroller.value;
  const el = list.value;
  if (!box || !el) return;
  const room = box.clientHeight - 6;
  const kids = [...el.children];
  const out = [0];
  for (let i = 0; i < kids.length; i++) {
    const k = kids[i];
    const start = out[out.length - 1];
    if (k.offsetTop + k.offsetHeight - start > room && k.offsetTop > start) {
      // A day heading never ends a page: it moves to the next page with its first net.
      const prev = kids[i - 1];
      out.push(prev?.classList.contains('dayhead') && prev.offsetTop > start ? prev.offsetTop : k.offsetTop);
    }
  }
  const fin = out.map((top, i) => {
    const next = out[i + 1] ?? Infinity;
    const inside = kids.filter((k) => k.offsetTop >= top && k.offsetTop < next && k.offsetTop + k.offsetHeight - top <= room);
    return inside.length ? Math.max(...inside.map((k) => k.offsetTop + k.offsetHeight)) - top : room;
  });
  boxH.value = box.clientHeight;
  if (fin.join() !== ends.value.join()) ends.value = fin;
  if (out.join() !== pages.value.join()) pages.value = out;
  if (page.value >= out.length) page.value = 0;
}
function nextPage() {
  if (pages.value.length < 2 || segment.value !== 'guide') return;
  if (page.value < pages.value.length - 1) page.value++;
  else {
    // After the last page: fade out, jump to page one, fade in. No rolling backwards.
    fading.value = true;
    setTimeout(() => {
      instant.value = true;
      page.value = 0;
      requestAnimationFrame(() => requestAnimationFrame(() => ((instant.value = false), (fading.value = false))));
    }, 500);
  }
}
function restartPages() {
  instant.value = true;
  page.value = 0;
  pageAge = -1; // page one gets its full time after the wipe
  requestAnimationFrame(() => requestAnimationFrame(() => (instant.value = false)));
}
const pageY = computed(() => pages.value[page.value] || 0);
// Rows of the next page stay hidden below the last whole row (only when there is more than one page).
const clipStyle = computed(() => (pages.value.length > 1 && boxH.value ? { clipPath: `inset(0 0 ${Math.max(0, boxH.value - (ends.value[page.value] ?? boxH.value) - 2)}px 0)` } : {}));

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
  <div class="viewport" :class="{ ticked: tickerOn }" :style="cssVars">
    <div class="stage" :style="{ transform: `translate(-50%, -50%) scale(${scale})` }">
      <!-- ============ top half: the weather ============ -->
      <section class="top">
        <div class="wx">
          <template v-if="areaMode && areaCities">
            <div class="now area-now">
              <div class="place">Regional weather</div>
              <div class="temp">{{ areaRegion.name }}</div>
              <div class="cond">{{ dateLine }}</div>
            </div>
            <div class="acities">
              <div v-for="c in areaCities.slice(0, banner ? 4 : 8)" :key="c.name" class="ac">
                <div class="an">{{ c.name }}</div>
                <div class="at">{{ c.tempF ?? c.hiF ?? '--' }}°</div>
                <div class="as">{{ c.text || c.short }}</div>
                <div class="ahl"><span v-if="c.hiF != null" class="hi">H {{ c.hiF }}°</span><span v-if="c.loF != null" class="lo">L {{ c.loF }}°</span></div>
              </div>
              <div v-if="banner" class="banner" :style="{ gridColumn: '3 / span 2', gridRow: '1 / span 2' }">
                <transition name="fade" mode="out-in">
                  <div :key="banner.id" class="bin">
                    <template v-if="banner.media.kind === 'image'">
                      <img class="mbg" :src="mediaUrl(banner.media)" alt="" />
                      <img class="mfg" :src="mediaUrl(banner.media)" alt="" />
                    </template>
                    <video v-else class="mfg" :src="mediaUrl(banner.media)" autoplay muted loop playsinline></video>
                    <div v-if="banner.sponsor" class="btag">{{ banner.sponsor }}</div>
                  </div>
                </transition>
              </div>
            </div>
          </template>
          <template v-else-if="wx">
            <div class="now">
              <div class="place">{{ wx.place }}<span v-if="wx.now?.own && wx.now.station !== wx.place" class="own"> · {{ wx.now.station }}</span></div>
              <div class="temp">{{ wx.now?.tempF ?? wx.forecast?.[0]?.temp ?? '--' }}<span>°F</span></div>
              <div class="cond">{{ wx.now?.text || wx.forecast?.[0]?.short }}</div>
              <div class="facts">
                <span v-if="wx.now?.feelsF != null && wx.now.feelsF !== wx.now.tempF">Feels {{ wx.now.feelsF }}°</span>
                <span v-if="wx.now?.windMph != null">Wind {{ wx.now.windDir }} {{ wx.now.windMph }} mph<template v-if="wx.now.gustMph"> (gusts {{ wx.now.gustMph }})</template></span>
                <span v-if="wx.now?.humidity != null">Humidity {{ wx.now.humidity }}%</span>
                <span v-if="wx.now?.rainTodayIn">Rain today {{ wx.now.rainTodayIn.toFixed(2) }}″</span>
                <span v-if="wx.now?.pressureInHg != null">{{ wx.now.pressureInHg.toFixed(2) }} inHg</span>
              </div>
            </div>
            <div class="fc">
              <div v-for="p in wx.forecast.slice(0, banner ? 2 : 4)" :key="p.name" class="day">
                <div class="dn">{{ p.name }}</div>
                <div class="dt" :class="p.isDay ? 'hi' : 'lo'">{{ p.temp }}°</div>
                <div class="ds">{{ p.short }}</div>
                <div v-if="p.rain" class="dr">{{ p.rain }}% rain</div>
              </div>
              <div v-if="banner" class="banner" :style="{ gridColumn: '3 / span 2' }">
                <transition name="fade" mode="out-in">
                  <div :key="banner.id" class="bin">
                    <template v-if="banner.media.kind === 'image'">
                      <img class="mbg" :src="mediaUrl(banner.media)" alt="" />
                      <img class="mfg" :src="mediaUrl(banner.media)" alt="" />
                    </template>
                    <video v-else class="mfg" :src="mediaUrl(banner.media)" autoplay muted loop playsinline></video>
                    <div v-if="banner.sponsor" class="btag">{{ banner.sponsor }}</div>
                  </div>
                </transition>
              </div>
            </div>
            <div v-if="wx.alerts?.length" class="alert">⚠ {{ wx.alerts[0].event }}<template v-if="wx.alerts.length > 1"> +{{ wx.alerts.length - 1 }} more</template></div>
          </template>
          <div v-else class="nowx" :class="{ withban: banner }">{{ data?.weatherError || (data?.settings?.weather === false ? '' : 'Loading the weather…') }}</div>
          <div v-if="!wx && banner" class="banner alone">
            <transition name="fade" mode="out-in">
              <div :key="banner.id" class="bin">
                <template v-if="banner.media.kind === 'image'">
                  <img class="mbg" :src="mediaUrl(banner.media)" alt="" />
                  <img class="mfg" :src="mediaUrl(banner.media)" alt="" />
                </template>
                <video v-else class="mfg" :src="mediaUrl(banner.media)" autoplay muted loop playsinline></video>
                <div v-if="banner.sponsor" class="btag">{{ banner.sponsor }}</div>
              </div>
            </transition>
          </div>
        </div>
      </section>

      <!-- ============ bottom half: clock, on air, nets ============ -->
      <section class="bottom" :class="{ ticked: tickerOn }">
        <div class="bar" :class="{ branded: brand, utc: utcOn }">
          <div class="clock">{{ clock }} <small>{{ zone }}</small><span v-if="utcOn" class="utcpart">{{ utc }} <small>UTC</small></span></div>
          <div class="date" :class="{ branded: brand }">
            <img v-if="brand" :src="brand.logo" alt="" class="blogo" />
            <div>{{ dateLine }}<br /><b>{{ brand ? [brand.shortName, data?.callsign].filter((x, i, a) => x && (i === 0 || String(x).trim().toUpperCase() !== String(a[0] || '').trim().toUpperCase())).join(' · ') : data?.callsign }}</b></div>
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
        <div ref="scroller" class="scroller" :class="{ grid: useGrid }" :style="clipStyle">
          <div v-if="useGrid" class="nowline" :style="{ left: CHAN_W + nowX + 'px' }"></div>
          <div ref="list" class="list" :class="{ instant, fading }" :style="{ transform: `translateY(${-pageY}px)` }">
            <template v-if="useGrid">
              <div v-for="g in gridRows" :key="g.key" class="grow">
                <div class="gchan"><b>{{ g.node }}</b><span>{{ g.name }}</span></div>
                <div class="glane">
                  <div v-for="b in g.blocks" :key="b.id" class="gblock" :class="{ live: b.live, cutL: b.cutL, cutR: b.cutR }" :style="{ left: b.left + 'px', width: b.width + 'px', '--c': b.color }">
                    <div class="gname"><i v-if="b.live"></i>{{ b.label }}</div>
                    <div class="grange">{{ b.range }}</div>
                  </div>
                </div>
              </div>
            </template>
            <template v-else v-for="r in rows" :key="r.key">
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
            <div v-if="!useGrid && !rows.length" class="card" style="--c: var(--muted)"><div class="info" style="grid-column: 1 / -1"><div class="nm">No nets are scheduled in the next days.</div></div></div>
          </div>
        </div>
        <div v-if="pages.length > 1" class="pageno">Page {{ page + 1 }} of {{ pages.length }}</div>
      </section>

      <!-- ============ full screen: the radar or a picture / video, wiped in over the guide ============ -->
      <transition name="wipe">
        <div v-if="segment === 'media' && media" :key="'m' + media.id" class="full media">
          <template v-if="media.kind === 'image'">
            <img class="mbg" :src="mediaUrl(media)" alt="" />
            <img class="mfg" :src="mediaUrl(media)" alt="" />
          </template>
          <video v-else class="mfg" :src="mediaUrl(media)" autoplay muted playsinline :loop="Boolean(media.seconds)" @ended="itemDone" @error="itemDone"></video>
          <div v-if="media.ad" class="adtag">{{ media.ad.sponsor ? `Sponsor · ${media.ad.sponsor}` : 'Sponsor' }}</div>
          <div class="rclock"><img v-if="brand && !bug" :src="brand.logo" alt="" class="mlogo" />{{ clock }} <small>{{ zone }}</small><span v-if="utcOn" class="utcpart">{{ utc }} <small>UTC</small></span></div>
        </div>
        <div v-else-if="segment === 'program' && progItem" :key="'p' + progItem.key" class="full media">
          <template v-if="progItem.kind === 'image'">
            <img class="mbg" :src="mediaUrl(progItem)" alt="" />
            <img class="mfg" :src="mediaUrl(progItem)" alt="" />
          </template>
          <video v-else class="mfg" :src="mediaUrl(progItem)" autoplay muted playsinline :loop="progItem.loop" @loadedmetadata="seekProgram"></video>
        </div>
        <div v-else-if="segment === 'radar' && radarView" key="radar" class="full radar">
          <SceneMap :center="radarView.center" :zoom="radarView.zoom" :pin="radarView.pin" :frames="frames" :frame-idx="frameIdx" @frame="shownFrame = $event" />
          <div class="credit">Map © Esri · Radar RainViewer · NWS</div>
          <div class="rlabel"><img v-if="brand" :src="brand.logo" alt="" />RADAR<template v-if="radarTime"> · {{ radarTime }}</template><small v-if="radarPlace">{{ radarPlace }}</small></div>
          <div class="rtemp" v-if="wx && !data?.where?.area">{{ wx.now?.tempF ?? '--' }}°F <small>{{ wx.now?.text }}</small></div>
          <div class="rclock">{{ clock }} <small>{{ zone }}</small><span v-if="utcOn" class="utcpart">{{ utc }} <small>UTC</small></span></div>
        </div>
        <div v-else-if="segment === 'regional' && shownRegional" :key="'regional' + shownRegional.id" class="full radar">
          <SceneMap fit :frames="frames" :frame-idx="frameIdx" @frame="shownFrame = $event" :cities="shownRegional.cities" />
          <div class="credit">Map © Esri · Radar RainViewer · Weather NWS</div>
          <div class="rlabel"><img v-if="brand" :src="brand.logo" alt="" />REGIONAL WEATHER<small>{{ shownRegional.name }}</small></div>
          <div class="rclock">{{ clock }} <small>{{ zone }}</small><span v-if="utcOn" class="utcpart">{{ utc }} <small>UTC</small></span></div>
        </div>
        <div v-else-if="segment === 'psk' && data?.psk" key="psk" class="full radar">
          <ScenePsk :psk="data.psk" :now-ms="nowMs" />
          <div class="credit">Reception reports: PSK Reporter (pskreporter.info) · Map: Natural Earth</div>
          <div class="rlabel"><img v-if="brand" :src="brand.logo" alt="" />WHERE {{ data.psk.call }} IS HEARD</div>
          <div class="rclock">{{ clock }} <small>{{ zone }}</small><span v-if="utcOn" class="utcpart">{{ utc }} <small>UTC</small></span></div>
        </div>
        <div v-else-if="segment === 'national' && data?.national" key="national" class="full radar">
          <SceneMap fit :frames="frames" :frame-idx="frameIdx" @frame="shownFrame = $event" :cities="data.national.cities" detail="temp" />
          <div class="credit">Map © Esri · Radar RainViewer · Weather NWS</div>
          <div class="rlabel"><img v-if="brand" :src="brand.logo" alt="" />NATIONAL RADAR<template v-if="radarTime"> · {{ radarTime }}</template></div>
          <div class="rclock">{{ clock }} <small>{{ zone }}</small><span v-if="utcOn" class="utcpart">{{ utc }} <small>UTC</small></span></div>
        </div>
      </transition>
      <!-- ============ on top of everything: bug, lower third, ticker, slate ============ -->
      <div v-if="bug" class="bug" :class="bug.corner" :style="{ opacity: bug.opacity / 100 }">
        <img v-if="brand" :src="brand.logo" alt="" />
        <b v-else>{{ data?.callsign }}</b>
      </div>
      <transition name="third">
        <div v-if="third && !slate" :key="third.line1 + third.line2" class="third" :class="{ ticked: tickerOn }">
          <img v-if="brand" :src="brand.logo" alt="" class="tlogo" />
          <div class="ttext">
            <div class="t1">{{ third.line1 }}</div>
            <div v-if="third.line2" class="t2">{{ third.line2 }}</div>
          </div>
        </div>
      </transition>
      <div v-if="tickerOn && !slate" class="ticker">
        <div class="tlabel">{{ brand?.shortName || data?.callsign || 'NEWS' }}</div>
        <div class="tview">
          <div :key="tickerText" ref="tickerBox" class="tcrawl" :style="tickerStyle">
            <span>{{ tickerText }}</span><span>{{ tickerText }}</span>
          </div>
        </div>
      </div>
      <transition name="fade">
        <div v-if="slate" class="slate">
          <img v-if="brand" :src="brand.logo" alt="" class="slogo" />
          <div class="stext">{{ slate.text }}</div>
          <div v-if="slate.sub" class="ssub">{{ slate.sub }}</div>
          <div class="sclock">{{ clock }} <small>{{ zone }}</small><span v-if="utcOn" class="utcpart">{{ utc }} <small>UTC</small></span></div>
        </div>
      </transition>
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
.place .own {
  opacity: 0.7;
  font-weight: 400;
}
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
/* "Weather for: a region": the region's cities instead of one place */
.area-now { align-self: center; }
.area-now .temp { font-size: 64px; }
.area-now .cond { font-size: 26px; color: var(--muted); }
.acities { display: grid; grid-template-columns: repeat(4, 1fr); grid-auto-rows: 138px; gap: 12px; align-self: center; }
.ac { background: rgba(255, 255, 255, 0.06); border: 1px solid rgba(255, 255, 255, 0.1); border-radius: 14px; padding: 8px 12px; overflow: hidden; }
.ac .an { font-size: 17px; font-weight: 700; letter-spacing: 1px; text-transform: uppercase; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ac .at { font-size: 46px; line-height: 1.05; font-weight: 700; color: #fff; }
.ac .as { font-size: 16px; color: var(--accent); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ac .ahl { font-size: 15px; font-weight: 700; display: flex; gap: 10px; }
.ac .ahl .hi { color: var(--accent); }
.ac .ahl .lo { color: var(--second); }
.rlabel { position: absolute; left: 24px; top: 22px; display: flex; align-items: center; gap: 14px; background: rgba(5, 7, 11, 0.82); padding: 10px 20px; border-radius: 12px; border-left: 6px solid var(--accent); font-size: 30px; font-weight: 700; letter-spacing: 3px; color: var(--accent); }
.rlabel img { height: 48px; max-width: 90px; object-fit: contain; }
.rlabel small { font-size: 19px; font-weight: 400; letter-spacing: 1px; color: var(--text); }
.rclock { position: absolute; right: 24px; bottom: 22px; background: rgba(5, 7, 11, 0.82); padding: 8px 18px; border-radius: 12px; font-size: 34px; font-weight: 700; font-variant-numeric: tabular-nums; }
.rclock small { font-size: 18px; color: var(--accent); }
.credit { position: absolute; left: 24px; bottom: 14px; font-size: 12px; color: var(--muted); background: rgba(5, 7, 11, 0.6); padding: 2px 8px; border-radius: 4px; }
.rtemp { position: absolute; right: 24px; top: 22px; background: rgba(5, 7, 11, 0.8); padding: 6px 14px; border-radius: 8px; font-size: 34px; font-weight: 700; }
.rtemp small { font-size: 18px; font-weight: 400; color: var(--muted); margin-left: 8px; }

.bar.branded { grid-template-columns: 450px 320px minmax(0, 1fr); }
.bar.branded .air { font-size: 20px; }
.blogo { height: 46px; max-width: 90px; object-fit: contain; flex: none; }
.bar { height: 88px; display: grid; grid-template-columns: 450px 250px minmax(0, 1fr); align-items: center; padding: 0 30px; gap: 20px; background: var(--panel); border-bottom: 1px solid var(--line); }
.clock { font-size: 52px; white-space: nowrap; font-weight: 700; font-variant-numeric: tabular-nums; }
.clock small { font-size: 22px; color: var(--accent); }
/* UTC next to the local time */
.utcpart { margin-left: 14px; padding-left: 14px; border-left: 2px solid var(--line); }
.bar.utc { grid-template-columns: 650px 250px minmax(0, 1fr); }
.bar.utc.branded { grid-template-columns: 650px 300px minmax(0, 1fr); }
.bar.utc .clock { font-size: 40px; }
.bar.utc .clock small { font-size: 19px; }
.date { display: flex; align-items: center; gap: 12px; font-size: 19px; color: var(--muted); line-height: 1.3; white-space: nowrap; }
.date b { color: var(--accent); letter-spacing: 2px; }
.air { justify-self: end; max-width: 100%; min-width: 0; font-size: 24px; font-weight: 700; color: var(--muted); text-align: right; display: flex; align-items: center; gap: 12px; white-space: nowrap; overflow: hidden; box-sizing: border-box; }
.air.on { color: #fff; background: var(--liveDark); padding: 10px 18px; border-radius: 12px; }
.air > i { flex: none; }
.air i { width: 14px; height: 14px; border-radius: 50%; background: var(--live); box-shadow: 0 0 10px var(--live); animation: pulse 1.2s infinite; }
.air .who { font-weight: 400; font-size: 19px; color: #ffd6d6; overflow: hidden; text-overflow: ellipsis; }
@keyframes pulse { 50% { opacity: 0.25; } }

.scroller { position: absolute; left: 0; right: 0; top: 88px; bottom: 0; overflow: hidden; }
.scroller { transition: clip-path 1s cubic-bezier(0.65, 0, 0.35, 1); }
.list { will-change: transform; transition: transform 1s cubic-bezier(0.65, 0, 0.35, 1), opacity 0.5s; }
.list.instant { transition: none; }
.list.fading { opacity: 0; }
.pageno { position: absolute; right: 16px; bottom: 8px; z-index: 4; font-size: 14px; font-weight: 700; letter-spacing: 1px; color: var(--muted); background: color-mix(in srgb, var(--panel) 85%, transparent); padding: 3px 10px; border-radius: 999px; border: 1px solid var(--line); }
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
.lost { position: absolute; left: 12px; bottom: 8px; z-index: 30; font-size: 14px; color: #f87171; }

/* full-screen segments and the slide wipe between them and the guide */
.full { position: absolute; inset: 0; z-index: 20; background: var(--deep); }
.full::before, .full::after { content: ''; position: absolute; top: 0; bottom: 0; width: 14px; background: var(--accent); box-shadow: 0 0 28px var(--accent); display: none; }
.wipe-enter-active::before, .wipe-leave-active::after { display: block; }
.full::before { left: -14px; }
.full::after { right: -14px; }
.wipe-enter-active, .wipe-leave-active { transition: transform 0.8s cubic-bezier(0.65, 0, 0.35, 1); }
.wipe-enter-from { transform: translateX(calc(100% + 14px)); }
.wipe-leave-to { transform: translateX(calc(-100% - 14px)); }

.media { background: #000; }
.mbg { position: absolute; inset: -40px; width: calc(100% + 80px); height: calc(100% + 80px); object-fit: cover; filter: blur(28px) brightness(0.45); }
.mfg { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: contain; }
.rclock { display: flex; align-items: center; gap: 10px; }
.mlogo { height: 40px; max-width: 70px; object-fit: contain; }

/* TV station: banner ads, sponsor tag, bug, lower thirds, ticker, slate */
.banner { position: relative; height: 238px; border-radius: 14px; overflow: hidden; background: #000; border: 1px solid rgba(255, 255, 255, 0.14); }
.bin { position: absolute; inset: 0; }
.bin .mbg { inset: -30px; width: calc(100% + 60px); height: calc(100% + 60px); }
.btag { position: absolute; left: 8px; bottom: 8px; font-size: 13px; font-weight: 700; letter-spacing: 1px; text-transform: uppercase; color: var(--text); background: rgba(5, 7, 11, 0.75); padding: 2px 8px; border-radius: 4px; }
.adtag { position: absolute; left: 24px; top: 22px; font-size: 17px; font-weight: 700; letter-spacing: 2px; text-transform: uppercase; color: var(--text); background: rgba(5, 7, 11, 0.7); padding: 4px 12px; border-radius: 6px; }
.fade-enter-active, .fade-leave-active { transition: opacity 0.6s; }
.fade-enter-from, .fade-leave-to { opacity: 0; }
.bottom.ticked { bottom: 46px; }
.ticked .full .rclock { bottom: 68px; }
.ticked .full .credit { bottom: 60px; }
.banner.alone { position: absolute; right: 34px; top: 40px; width: 560px; height: 280px; }
.nowx.withban { padding-right: 600px; }
.bug { position: absolute; z-index: 26; display: flex; align-items: center; pointer-events: none; }
.bug img { height: 72px; max-width: 150px; object-fit: contain; filter: drop-shadow(0 2px 6px rgba(0, 0, 0, 0.6)); }
.bug b { font-size: 26px; letter-spacing: 3px; color: #fff; text-shadow: 0 2px 6px rgba(0, 0, 0, 0.8); }
.bug.tl { left: 28px; top: 24px; }
.bug.tr { right: 28px; top: 24px; }
.bug.bl { left: 28px; bottom: 70px; }
.bug.br { right: 28px; bottom: 84px; }
.third { position: absolute; z-index: 27; left: 48px; bottom: 40px; max-width: 900px; display: flex; align-items: stretch; box-shadow: 0 6px 24px rgba(0, 0, 0, 0.55); }
.third.ticked { bottom: 76px; }
.tlogo { align-self: stretch; height: auto; width: 104px; object-fit: contain; background: var(--panel); padding: 8px; box-sizing: border-box; border-left: 8px solid var(--accent); }
.ttext { padding: 0; min-width: 0; border-left: 8px solid var(--accent); }
.tlogo + .ttext { border-left: none; }
.t1 { background: var(--page); color: #fff; font-size: 32px; font-weight: 700; padding: 6px 22px 4px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; letter-spacing: 1px; }
.t2 { background: var(--accent); color: var(--deep); font-size: 20px; font-weight: 700; padding: 3px 22px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.third-enter-active, .third-leave-active { transition: transform 0.6s cubic-bezier(0.65, 0, 0.35, 1), opacity 0.6s; }
.third-enter-from, .third-leave-to { transform: translateX(-110%); opacity: 0; }
.ticker { position: absolute; z-index: 25; left: 0; right: 0; bottom: 0; height: 46px; display: flex; background: var(--panel); border-top: 3px solid var(--accent); }
.tlabel { flex: none; display: flex; align-items: center; padding: 0 18px; background: var(--accent); color: var(--deep); font-size: 19px; font-weight: 800; letter-spacing: 2px; text-transform: uppercase; }
.tview { position: relative; flex: 1; overflow: hidden; }
.tcrawl { position: absolute; top: 0; left: 0; height: 43px; line-height: 43px; white-space: nowrap; font-size: 22px; font-weight: 700; color: var(--text); animation: crawl linear infinite; will-change: transform; }
.tcrawl span { padding-right: 120px; }
@keyframes crawl { from { transform: translateX(0); } to { transform: translateX(-50%); } }
.slate { position: absolute; inset: 0; z-index: 40; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 18px; background: radial-gradient(ellipse at 50% 30%, var(--glow), var(--deep) 75%); text-align: center; }
.slogo { height: 170px; max-width: 420px; object-fit: contain; }
.stext { font-size: 64px; font-weight: 800; color: #fff; letter-spacing: 1px; max-width: 1100px; }
.ssub { font-size: 30px; color: var(--accent); max-width: 1100px; }
.sclock { position: absolute; right: 30px; bottom: 24px; font-size: 32px; font-weight: 700; font-variant-numeric: tabular-nums; }
.sclock small { font-size: 18px; color: var(--accent); }
</style>

import { reactive } from 'vue';
import { live } from './live';
import { api } from './api';
import { attempt, toast } from './toast';

/**
 * Live node audio in the browser. The server streams 16-bit 8 kHz mono PCM over /ws/listen
 * (see backend/src/listener.js), uncompressed: it is exactly what AllStarLink carries.
 *
 * Playback is ONE continuous stream: incoming 20 ms frames go into a ring buffer, and a single
 * ScriptProcessor reads it out (resampling if the browser won't run at 8 kHz). Playing each frame
 * as its own sound clicks at every seam, which is heard as crackle. ScriptProcessor rather than
 * AudioWorklet because AudioWorklet only exists on HTTPS pages, and the dashboard is plain HTTP.
 *
 * Chain: stream -> low-pass (removes resampling images above 8 kHz audio's 4 kHz limit)
 *        -> volume (up to 400%: AllStar audio is often quiet) -> limiter (no clipping) -> speakers
 */
const SAMPLE_RATE = 8000;
const START_FILL = 0.2; // seconds buffered before playback (re)starts: rides out network jitter
const MAX_FILL = 0.8; // more queued than this and we skip ahead to stay live
const RING = SAMPLE_RATE * 4; // 4 s ring buffer
export const MAX_VOLUME = 4;

export const listen = reactive({
  on: false,
  state: 'off', // off | connecting | starting | live | error
  error: null,
  listeners: 0,
  level: 0, // 0..1 peak of recent audio, for the meter
  volume: Number(localStorage.getItem('listenVolume2') ?? 2),
  // Which of this station's nodes we hear ('' = the main node). Recording nodes can be heard too.
  localNode: '',
  // Net Guide "play": the node we tuned to, and whether it's an automatic (Play-made) link.
  target: null,
  autoLinked: false,
  hold: null, // the server's id for our claim on that link; handed back when we stop
  busy: false,
});

let ctx = null;
let gain = null;
let proc = null;
let ws = null;
let retryTimer = null;
let levelTimer = null;
let peak = 0;

// Ring buffer of 8 kHz samples. wr/rd are absolute sample counts (rd fractional when resampling).
const ring = new Float32Array(RING);
let wr = 0;
let rd = 0;
let priming = true;
let underruns = 0;

// For troubleshooting from the browser console: listenDebug()
window.listenDebug = () => ({
  contextRate: ctx?.sampleRate ?? null,
  bufferedMs: Math.round(((wr - rd) / SAMPLE_RATE) * 1000),
  underruns,
  received: wr,
});

function push(buf) {
  if (!ctx || buf.byteLength < 2) return;
  const pcm = new Int16Array(buf, 0, buf.byteLength >> 1);
  for (let i = 0; i < pcm.length; i++) {
    const v = pcm[i] / 32768;
    ring[wr % RING] = v;
    wr++;
    const a = v < 0 ? -v : v;
    if (a > peak) peak = a;
  }
  // Fell too far behind (tab was in the background, network burst): jump to near-live.
  if (wr - rd > MAX_FILL * SAMPLE_RATE) rd = wr - START_FILL * SAMPLE_RATE;
}

function pull(e) {
  const out = e.outputBuffer.getChannelData(0);
  if (priming) {
    if (wr - rd < START_FILL * SAMPLE_RATE) return out.fill(0);
    priming = false;
  }
  // The Pi's clock and the sound card's never match exactly. Instead of running dry (a gap) or
  // piling up (delay), play 1% slower or faster to keep the cushion near START_FILL. Inaudible on voice.
  const fill = (wr - rd) / SAMPLE_RATE;
  const trim = fill < START_FILL * 0.5 ? 0.99 : fill > START_FILL * 2 ? 1.01 : 1;
  const step = (SAMPLE_RATE / ctx.sampleRate) * trim; // 1 when the browser runs at 8 kHz
  for (let i = 0; i < out.length; i++) {
    if (wr - rd < 2) {
      // Ran dry (network hiccup): silence, then wait for a fresh cushion instead of stuttering.
      out.fill(0, i);
      priming = true;
      underruns++;
      return;
    }
    const k = Math.floor(rd);
    const f = rd - k;
    const a = ring[k % RING];
    out[i] = a + (ring[(k + 1) % RING] - a) * f; // linear interpolation; the low-pass cleans up after it
    rd += step;
  }
}

function open() {
  clearTimeout(retryTimer);
  listen.state = 'connecting';
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const q = listen.localNode ? `?node=${encodeURIComponent(listen.localNode)}` : '';
  const sock = new WebSocket(`${proto}://${location.host}/ws/listen${q}`);
  ws = sock;
  ws.binaryType = 'arraybuffer';
  ws.onmessage = (e) => {
    if (ws !== sock) return; // an old stream (we switched nodes)
    if (typeof e.data !== 'string') return push(e.data);
    try {
      const { type, data } = JSON.parse(e.data);
      if (type !== 'listen') return;
      listen.state = data.state === 'idle' ? 'starting' : data.state;
      listen.error = data.error;
      listen.listeners = data.listeners;
    } catch {
      /* ignore */
    }
  };
  ws.onclose = () => {
    if (ws !== sock) return;
    ws = null;
    if (!listen.on) return;
    listen.state = 'error';
    listen.error = listen.error || 'connection to the dashboard lost; retrying';
    retryTimer = setTimeout(open, 3000);
  };
}

/** Switches the stream to another local node while playing (or just remembers it). */
function useLocalNode(localNode = '') {
  const n = !localNode || String(localNode) === String(live.config?.localNode) ? '' : String(localNode);
  if (n === listen.localNode) return;
  listen.localNode = n;
  if (!listen.on) return;
  ws?.close();
  ws = null;
  wr = rd = 0;
  priming = true;
  open();
}

export async function startListening(localNode = '') {
  if (listen.on) return useLocalNode(localNode);
  useLocalNode(localNode);
  listen.on = true;
  listen.error = null;
  // Must be created from the click itself, or browsers keep it muted. Ask for 8 kHz so the browser's
  // own high-quality resampler does the conversion; fall back to resampling ourselves.
  const AC = window.AudioContext || window.webkitAudioContext;
  try {
    ctx = new AC({ sampleRate: SAMPLE_RATE, latencyHint: 'playback' });
  } catch {
    ctx = new AC();
  }
  await ctx.resume().catch(() => {});
  wr = rd = underruns = 0;
  priming = true;
  // Buffer size: ~100 ms per callback whatever the context rate (power of two, 256..16384).
  const size = Math.min(16384, Math.max(256, 2 ** Math.round(Math.log2(ctx.sampleRate / 10))));
  proc = ctx.createScriptProcessor(size, 0, 1);
  proc.onaudioprocess = pull;
  const lowpass = ctx.createBiquadFilter();
  lowpass.type = 'lowpass';
  lowpass.frequency.value = Math.min(3800, ctx.sampleRate / 2 - 100);
  gain = ctx.createGain();
  gain.gain.value = listen.volume;
  const limiter = ctx.createDynamicsCompressor();
  limiter.threshold.value = -6;
  limiter.knee.value = 3;
  limiter.ratio.value = 20;
  limiter.attack.value = 0.002;
  limiter.release.value = 0.15;
  proc.connect(lowpass).connect(gain).connect(limiter).connect(ctx.destination);
  levelTimer = setInterval(() => {
    listen.level = Math.max(peak, listen.level * 0.6);
    peak = 0;
  }, 100);
  open();
}

/**
 * Gives back our claim on the link the play button made. The server drops the link only if nothing
 * else needs it now (another browser, a recording, a schedule), and only on the local node Play
 * linked: never a link the operator made by hand.
 */
async function releaseTarget() {
  const { hold } = listen;
  listen.target = null;
  listen.autoLinked = false;
  listen.hold = null;
  if (!hold) return;
  try {
    await api.post('/listen/release', { hold });
  } catch (e) {
    toast(`Could not release the link: ${e.message}`, 'error');
  }
}

// Closing the tab while playing: release the link too (keepalive lets it outlive the page).
window.addEventListener('pagehide', () => {
  if (!listen.hold) return;
  fetch('/api/listen/release', {
    method: 'POST',
    keepalive: true,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ hold: listen.hold }),
  }).catch(() => {});
  listen.hold = null;
});

/**
 * Net Guide play button: monitor-link the net's node (receive only: our node's audio is not sent
 * to the net) unless it's already linked, then play it here. The server picks the local node: the
 * one that already has the net, else a free recording node (the main node and its radio stay
 * untouched), else the main node.
 */
export async function tuneIn(node) {
  node = String(node);
  if (listen.busy) return;
  listen.busy = true;
  try {
    if (listen.target && listen.target !== node) await releaseTarget();
    if (listen.target !== node) {
      const r = await attempt(() => api.post('/listen/tune', { node }));
      if (!r) return; // the toast shows why
      listen.target = node;
      listen.autoLinked = Boolean(r.autoLinked);
      listen.hold = r.hold || null;
      await startListening(r.localNode);
      return;
    }
    if (!listen.on) await startListening(listen.localNode);
  } finally {
    listen.busy = false;
  }
}

export function stopListening() {
  releaseTarget();
  listen.on = false;
  listen.state = 'off';
  listen.error = null;
  listen.level = 0;
  clearTimeout(retryTimer);
  clearInterval(levelTimer);
  ws?.close();
  ws = null;
  if (proc) proc.onaudioprocess = null;
  ctx?.close().catch(() => {});
  ctx = null;
  gain = null;
  proc = null;
}

export function setVolume(v) {
  listen.volume = Math.min(Math.max(Number(v) || 0, 0), MAX_VOLUME);
  localStorage.setItem('listenVolume2', String(listen.volume));
  if (gain) gain.gain.value = listen.volume;
}

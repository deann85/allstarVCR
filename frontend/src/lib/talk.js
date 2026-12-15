import { micOpened, micClosed } from './audio-session';
import { inputConstraint } from './audio-devices';
import { reactive, watch } from 'vue';
import { live } from './live';
import { listen, duck, startListening, stopListening } from './listen';

/**
 * Talk: transmit on the node from this browser's microphone (backend/src/listener.js, /ws/talk).
 *
 * Arm Talk once (the browser asks for the microphone then), then push to talk: hold the space bar on
 * a computer, or hold the on-screen button on a phone. The microphone is resampled to the node's
 * 16-bit 8 kHz mono and sent in ~40 ms pieces only while the button is held and the server says we
 * hold the transmitter. Releasing, switching tabs, losing focus or the connection unkeys.
 *
 * Browsers only allow the microphone on https pages (or localhost): see Settings -> Use https.
 */
const RATE = 8000;

export const talk = reactive({
  armed: false,
  state: 'off', // off | connecting | ready | error
  pressing: false, // our button/space is down
  keyed: false, // the server says we're transmitting
  othersTalking: false, // someone else (another browser) is transmitting
  since: null,
  maxSeconds: 180,
  error: null,
  warning: null,
  level: 0,
  latch: localStorage.getItem('talkLatch') === '1', // phones: tap on / tap off instead of hold
  localNode: '',
  audio: null, // while transmitting, from the server: { received, sent, peakDb }
});

/** For the pad: is the microphone engine running (browsers may pause it)? */
export const micRunning = () => ctx?.state === 'running';

export const talkSecure = () => typeof window !== 'undefined' && window.isSecureContext && Boolean(navigator.mediaDevices?.getUserMedia);

let ws = null;
let ctx = null;
let stream = null;
let proc = null;
let src = null;
let retry = null;
let levelTimer = null;
let listenedForTalk = false; // Talk turned Listen on (and turns it off again)
let peak = 0;
let pos = 0; // resampler position (input samples)
let carry = new Float32Array(0);

function send(obj) {
  if (ws?.readyState === 1) ws.send(JSON.stringify(obj));
}

function open() {
  clearTimeout(retry);
  talk.state = 'connecting';
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const q = talk.localNode ? `?node=${encodeURIComponent(talk.localNode)}` : '';
  const sock = new WebSocket(`${proto}://${location.host}/ws/talk${q}`);
  ws = sock;
  sock.onmessage = (e) => {
    if (ws !== sock || typeof e.data !== 'string') return;
    let m = null;
    try {
      m = JSON.parse(e.data);
    } catch {
      return;
    }
    if (m.type !== 'talk') return;
    const d = m.data;
    talk.state = d.state === 'live' ? 'ready' : d.state === 'error' ? 'error' : 'connecting';
    talk.keyed = Boolean(d.mine && d.keyed);
    talk.othersTalking = Boolean(d.keyed && !d.mine);
    talk.since = d.mine ? d.since : null;
    talk.maxSeconds = d.maxSeconds;
    if (d.error) {
      talk.error = d.error;
      setPressing(false);
    } else if (talk.keyed) talk.error = null;
    if (d.warning) talk.warning = d.warning;
    if (d.audio) talk.audio = d.audio;
    if (!talk.keyed && !d.audio) talk.audio = null;
    duck(talk.keyed || talk.pressing);
  };
  sock.onclose = () => {
    if (ws !== sock) return;
    ws = null;
    talk.keyed = false;
    duck(false);
    if (!talk.armed) return;
    talk.state = 'error';
    talk.error = 'Connection to the node lost; retrying';
    talk.pressing = false;
    retry = setTimeout(open, 3000);
  };
}

/** Linear-interpolation resampler to 8 kHz (a low-pass filter before it removes aliasing). */
function toPcm8k(input) {
  const ratio = ctx.sampleRate / RATE;
  const buf = new Float32Array(carry.length + input.length);
  buf.set(carry);
  buf.set(input, carry.length);
  const out = [];
  while (pos + 1 < buf.length) {
    const k = Math.floor(pos);
    const f = pos - k;
    out.push(buf[k] + (buf[k + 1] - buf[k]) * f);
    pos += ratio;
  }
  const keep = Math.floor(pos);
  carry = buf.slice(keep);
  pos -= keep;
  const pcm = new Int16Array(out.length);
  for (let i = 0; i < out.length; i++) {
    const v = Math.max(-1, Math.min(1, out[i]));
    pcm[i] = v * 32767;
    const a = v < 0 ? -v : v;
    if (a > peak) peak = a;
  }
  return pcm;
}

export async function armTalk(localNode = '') {
  if (talk.armed) return true;
  talk.error = null;
  talk.warning = null;
  if (!talkSecure()) {
    talk.error = 'The microphone needs https. Turn on Settings → General → "Use https", then open the dashboard with https://.';
    return false;
  }
  if (!live.config?.talk?.enabled) {
    talk.error = live.config?.talk?.needsLogin ? 'Talking needs a dashboard login (it keys your transmitter).' : 'Talk is turned off in Settings.';
    return false;
  }
  // Talking without hearing the node makes no sense: Listen comes on with Talk. Started here, inside
  // the click, for the same reason as the audio engine below.
  if (!listen.on) {
    listenedForTalk = true;
    startListening(localNode || listen.localNode || '');
  }
  // The audio engine is made here, inside the click: made after the microphone prompt, browsers may
  // keep it paused (no user gesture any more) and nothing would be captured.
  const AC = window.AudioContext || window.webkitAudioContext;
  ctx = new AC();
  ctx.resume().catch(() => {});
  micOpened();
  try {
    const want = { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 };
    // The microphone picked for Talk; if it can't be opened, the computer's default.
    stream = await navigator.mediaDevices.getUserMedia({ audio: inputConstraint(want) }).catch((e) =>
      e.name === 'NotAllowedError' ? Promise.reject(e) : navigator.mediaDevices.getUserMedia({ audio: want })
    );
  } catch (e) {
    micClosed();
    stopListeningForTalk();
    talk.error = e.name === 'NotAllowedError' ? 'Microphone access was refused. Allow it in the browser (the icon in the address bar) and try again.' : `No microphone: ${e.message}`;
    ctx.close().catch(() => {});
    ctx = null;
    return false;
  }
  await ctx.resume().catch(() => {});
  src = ctx.createMediaStreamSource(stream);
  const lowpass = ctx.createBiquadFilter();
  lowpass.type = 'lowpass';
  lowpass.frequency.value = 3400;
  proc = ctx.createScriptProcessor(2048, 1, 1);
  pos = 0;
  carry = new Float32Array(0);
  proc.onaudioprocess = (e) => {
    const pcm = toPcm8k(e.inputBuffer.getChannelData(0));
    if (talk.pressing && ws?.readyState === 1 && pcm.length) ws.send(pcm.buffer);
  };
  const mute = ctx.createGain();
  mute.gain.value = 0; // the processor must be connected to run; nothing is played
  src.connect(lowpass).connect(proc).connect(mute).connect(ctx.destination);
  levelTimer = setInterval(() => {
    talk.level = Math.max(peak, talk.level * 0.6);
    peak = 0;
  }, 100);
  talk.localNode = localNode || listen.localNode || '';
  talk.armed = true;
  open();
  return true;
}

export function disarmTalk() {
  setPressing(false);
  talk.armed = false;
  talk.state = 'off';
  talk.keyed = false;
  talk.level = 0;
  clearTimeout(retry);
  clearInterval(levelTimer);
  ws?.close();
  ws = null;
  if (proc) proc.onaudioprocess = null;
  if (stream) {
    stream.getTracks().forEach((t) => t.stop());
    micClosed();
  }
  ctx?.close().catch(() => {});
  ctx = stream = proc = src = null;
  duck(false);
  stopListeningForTalk();
}

// Listen stopped by hand while talking: it's the user's choice from then on.
watch(
  () => listen.on,
  (on) => {
    if (!on) listenedForTalk = false;
  }
);

/** Listen goes off with Talk only if Talk turned it on (someone listening before keeps listening). */
function stopListeningForTalk() {
  if (!listenedForTalk) return;
  listenedForTalk = false;
  if (listen.on) stopListening();
}

// A held key or button that flickers (remote desktop such as TeamViewer, some wireless keyboards and
// Bluetooth buttons send a held key as release + press pairs) must not unkey and rekey the node, which
// sends courtesy beeps over the air: a release only counts once nothing pressed again for this long.
export const RELEASE_GRACE_MS = 250;
let releaseTimer = null;
function cancelRelease() {
  clearTimeout(releaseTimer);
  releaseTimer = null;
}
/**
 * Hold-to-talk from a key or a paired button: down keys at once, up unkeys after RELEASE_GRACE_MS
 * unless it went down again meanwhile. (Losing focus, hiding the page or Talk going off still unkey
 * at once: setPressing(false) cancels a pending release.)
 */
export function holdKey(down) {
  if (down) {
    cancelRelease();
    setPressing(true);
    return;
  }
  if (!talk.pressing || releaseTimer) return;
  releaseTimer = setTimeout(() => {
    releaseTimer = null;
    setPressing(false);
  }, RELEASE_GRACE_MS);
}

export function setPressing(on) {
  if (!on) cancelRelease();
  on = Boolean(on) && talk.armed;
  if (on === talk.pressing) return;
  if (on && talk.othersTalking) {
    talk.error = 'Someone else is talking from the dashboard right now.';
    return;
  }
  talk.pressing = on;
  if (on) {
    talk.error = null;
    talk.audio = null;
    if (ctx?.state !== 'running') ctx?.resume().catch(() => {}); // a key press is a user gesture
  }
  send({ type: 'ptt', on });
  duck(on || talk.keyed);
}

export function setLatch(v) {
  talk.latch = Boolean(v);
  localStorage.setItem('talkLatch', talk.latch ? '1' : '0');
}

// ---- space bar (computers): hold to talk while armed, unless typing in a text box. Checkboxes and
// buttons don't count: Space would toggle or click them, so it's taken for talking instead.
const NOT_TEXT = /^(checkbox|radio|button|submit|reset|range|color|file|image)$/i;
const typing = (t) =>
  t && (t.isContentEditable || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || (t.tagName === 'INPUT' && !NOT_TEXT.test(t.type)));
window.addEventListener('keydown', (e) => {
  if (!talk.armed || e.code !== 'Space' || typing(e.target)) return;
  e.preventDefault(); // no page scroll, no button "click" while talking
  holdKey(true); // a repeat while held keeps it keyed (and cancels a flicker's release)
});
window.addEventListener('keyup', (e) => {
  if (!talk.armed || e.code !== 'Space' || typing(e.target)) return;
  e.preventDefault();
  holdKey(false);
});
// Any loss of focus unkeys: a stuck space bar must never leave the transmitter on.
window.addEventListener('blur', () => setPressing(false));
document.addEventListener('visibilitychange', () => document.hidden && setPressing(false));
window.addEventListener('pagehide', () => disarmTalk());

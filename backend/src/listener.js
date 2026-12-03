'use strict';
/**
 * Live listening: hear the node's audio in the browser, no radio needed.
 *
 * How it works (same idea as the recorder, but streamed instead of written to a file):
 *  1. A tiny dialplan context [asl-dashboard-listen] runs Rpt(<node>,P). Phone mode (P) gives the
 *     call the node's audio and can only key the transmitter by DTMF, which this call never sends.
 *  2. The other leg of a Local channel runs Asterisk's AudioSocket(), which connects to a TCP server
 *     here on 127.0.0.1 and streams signed-linear 16-bit 8 kHz mono audio in 20 ms frames.
 *  3. Each frame is forwarded as a binary WebSocket message to every browser that is listening.
 *     One Asterisk call is shared by all listeners. It starts with the first listener and hangs up
 *     a few seconds after the last one leaves.
 *  4. In-process consumers ("taps", e.g. live streaming to Broadcastify or YouTube, see streamer.js)
 *     get the same frames and keep the call up just like a browser does.
 *
 * Talk (transmit from a browser's microphone) uses the same call: phone mode keys the node when the
 * call sends DTMF *99 (app_rpt's phone function 99 = cop,6, "PTT, phone mode only", in ASL3's default
 * rpt.conf) and unkeys on #. The DTMF is queued into the Rpt side of the call over AMI (PlayDTMF,
 * Receive), and while keyed the call's audio back to Asterisk is the talker's microphone instead of
 * silence. Before keying, rpt.conf is read over AMI (GetConfig) to find the node's phone_functions
 * stanza and its cop,6 digits, so a node that isn't set up for it gets a clear message instead. One talker at a time per node, with a time-out timer; any disconnect unkeys.
 *
 * AudioSocket framing: 1 byte kind, 2 bytes payload length (big-endian), payload.
 *   0x00 hangup, 0x01 UUID (16 bytes), 0x10 audio (slin16 8 kHz), 0xff error.
 */
const net = require('net');
const { EventEmitter } = require('events');
const { randomUUID } = require('crypto');

const CONTEXT = 'asl-dashboard-listen';
/**
 * app_rpt names every phone-mode (P) connection "0" unless Rpt() gets a third argument, and a new
 * connection with a name that's already connected kills the existing one. So the dashboard's calls
 * (live listening, recordings, streams) knocked each other off. Each call now gets its own name:
 * 099<digits> for listening, 098<digits> for recordings (see recorder.js). The leading 0 keeps them
 * "phone" connections that app_rpt doesn't announce to other nodes; NodeControl hides them.
 */
const LINK_PREFIX = '099';
/** Digits unique enough for a call name (time + random). */
const callDigits = () => `${Date.now() % 1e9}${Math.floor(Math.random() * 90 + 10)}`;
const KIND = { HANGUP: 0x00, UUID: 0x01, AUDIO: 0x10, ERROR: 0xff };
const SAMPLE_RATE = 8000;
const TX_CUSHION = SAMPLE_RATE * 2 * 0.12; // 120 ms of microphone audio before sending starts
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Reads the raw lines of an AMI GetConfig (rpt.conf) answer into { stanza: { key: value } }.
 * Asterisk includes variables a stanza inherits from its template, so `[12345](node-main)` has them.
 */
function parseGetConfig(lines) {
  const cats = new Map(); // index -> name
  const out = {};
  for (const l of lines || []) {
    let m = /^Category-(\d+):\s*(.*)$/.exec(l);
    if (m) {
      cats.set(m[1], m[2].trim());
      out[m[2].trim()] ||= {};
      continue;
    }
    m = /^Line-(\d+)-\d+:\s*([^=]*)=(.*)$/.exec(l);
    if (m && cats.has(m[1])) out[cats.get(m[1])][m[2].trim()] = m[3].trim();
  }
  return out;
}

/**
 * How the node's rpt.conf lets a phone-mode call key the transmitter (app_rpt's cop,6):
 *  { digits: '99' }                        set up; the call keys with *<digits>
 *  { problem: '...', fix: '...' }          not set up: keying from the dashboard can't work
 *  null                                    the node's stanza wasn't found: unknown
 * app_rpt looks the digits up in the stanza named by the node's phone_functions; with no
 * phone_functions at all, phone-mode DTMF does nothing.
 */
function phonePtt(conf, node) {
  const st = conf[node];
  if (!st) return null; // not found (unusual layout): don't guess
  const name = st.phone_functions;
  if (!name) {
    const fn = st.functions || 'functions';
    return {
      problem: `Node ${node} has no "phone_functions" setting in rpt.conf, so it ignores keying from phone-mode calls (the dashboard's Talk is one).`,
      fix: `Add "phone_functions = ${fn}" under [${node}] in /etc/asterisk/rpt.conf${conf[fn] && !Object.values(conf[fn]).some(isPtt) ? ` and "99 = cop,6" under [${fn}]` : ''}, then run: sudo asterisk -rx "rpt reload"`,
    };
  }
  const fns = conf[name];
  if (!fns) return { problem: `Node ${node}'s phone_functions points to [${name}], which isn't in rpt.conf.`, fix: `Add a [${name}] stanza with "99 = cop,6", or set phone_functions to an existing functions stanza, then run: sudo asterisk -rx "rpt reload"` };
  if (isPtt(fns['99'])) return { digits: '99' };
  const other = Object.keys(fns).find((k) => /^[0-9A-D]+$/.test(k) && isPtt(fns[k]));
  if (other) return { digits: other };
  return {
    problem: `Node ${node}'s phone functions ([${name}] in rpt.conf) have no PTT command (cop,6), so the node can't be keyed from a phone-mode call (the dashboard's Talk is one).`,
    fix: `Add "99 = cop,6" under [${name}] in /etc/asterisk/rpt.conf, then run: sudo asterisk -rx "rpt reload"`,
  };
}
const isPtt = (v) => /^cop\s*,\s*6\b/.test(String(v || ''));

/** Incremental AudioSocket frame parser: push() chunks, get { kind, payload } frames back. */
class FrameParser {
  constructor() {
    this.buf = Buffer.alloc(0);
  }
  push(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    const frames = [];
    while (this.buf.length >= 3) {
      const len = this.buf.readUInt16BE(1);
      if (this.buf.length < 3 + len) break;
      frames.push({ kind: this.buf[0], payload: this.buf.subarray(3, 3 + len) });
      this.buf = this.buf.subarray(3 + len);
    }
    return frames;
  }
}

function frame(kind, payload = Buffer.alloc(0)) {
  const h = Buffer.alloc(3);
  h[0] = kind;
  h.writeUInt16BE(payload.length, 1);
  return Buffer.concat([h, payload]);
}

/** 16 raw bytes -> canonical UUID string. */
function uuidFromBytes(b) {
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

class LiveListener extends EventEmitter {
  /**
   * cfg.localNode, cfg.listen: { port, host, idleHangupSec }
   * ami: AMIClient (send/command/connected)
   */
  constructor({ ami, cfg, settings = null, node = null, port = null }) {
    super();
    this.ami = ami;
    this.settings = settings; // () => Settings page values; null = cfg.listen only (tests)
    this.mock = Boolean(cfg.ami?.mock);
    // The local node to listen to (main node by default). Each local node gets its own listener
    // and AudioSocket port (see ListenerPool).
    this.node = String(node || cfg.localNode);
    this.port = port ?? cfg.listen.port;
    this.host = cfg.listen.host;
    this.cfgIdleSec = cfg.listen.idleHangupSec;
    this.clients = new Set();
    this.taps = new Set(); // functions called with each audio frame (Buffer, slin16 8 kHz)
    this.state = 'idle'; // idle | starting | live | error
    this.error = null;
    this.callId = null; // id in the Local channel name
    this.uuid = null; // AudioSocket session we expect
    this.sock = null; // the AudioSocket TCP connection from Asterisk
    this.idleTimer = null;
    this.retryTimer = null;
    this.server = null;
    // Talk
    this.talkers = new Set(); // browsers with Talk armed (they keep the call up, like listeners)
    this.talker = null; // the one transmitting now
    this.tx = { chunks: [], bytes: 0, priming: true, releasing: false, since: 0, keyed: false };
    this.totTimer = null;
    this.maxTalkSec = () => (this.settings ? this.settings().talk.maxSeconds : 180);
    this.statusOf = () => null; // set by the server: node status (txKeyed), to see whether keying worked
  }

  /** Starts the local AudioSocket server (127.0.0.1 only). */
  listen() {
    this.server = net.createServer((s) => this._onSocket(s));
    this.server.on('error', (e) => this._setState('error', `audio server: ${e.message}`));
    this.server.listen(this.port, this.host, () => console.log(`[listen] audio socket server on ${this.host}:${this.port}`));
    return this;
  }

  close() {
    if (this.talker) this._unkey('shutting down');
    clearTimeout(this.idleTimer);
    clearTimeout(this.retryTimer);
    this.server?.close();
    this.sock?.destroy();
  }

  get idleHangupMs() {
    return (this.settings ? this.settings().listen.idleHangupSec : this.cfgIdleSec) * 1000;
  }

  get info() {
    return { node: this.node, state: this.state, error: this.error, listeners: this.clients.size, taps: this.taps.size, sampleRate: SAMPLE_RATE };
  }

  /** Browsers plus taps: while anything wants audio, the call stays up (and is retried if it drops). */
  get wanted() {
    return this.clients.size + this.taps.size + this.talkers.size;
  }

  // ------------------------------------------------------------ taps (in-process consumers)

  /** Calls fn(frame) for every audio frame until the returned function is called. */
  addTap(fn) {
    this.taps.add(fn);
    clearTimeout(this.idleTimer);
    if (this.state === 'idle' || this.state === 'error') this._start();
    return () => {
      if (!this.taps.delete(fn)) return;
      if (!this.wanted) {
        clearTimeout(this.idleTimer);
        this.idleTimer = setTimeout(() => this._stop('no listeners'), this.idleHangupMs);
      }
    };
  }

  // ------------------------------------------------------------ browsers

  /** ws: a WebSocket from the /ws/listen upgrade. */
  addClient(ws) {
    this.clients.add(ws);
    clearTimeout(this.idleTimer);
    this._sendInfo(ws);
    ws.on('close', () => this._removeClient(ws));
    ws.on('error', () => this._removeClient(ws));
    if (this.state === 'idle' || this.state === 'error') this._start();
    this._broadcastInfo();
  }

  _removeClient(ws) {
    if (!this.clients.delete(ws)) return;
    this._broadcastInfo();
    if (!this.wanted) {
      clearTimeout(this.idleTimer);
      this.idleTimer = setTimeout(() => this._stop('no listeners'), this.idleHangupMs);
    }
  }

  _sendInfo(ws) {
    if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'listen', data: this.info }));
  }
  _broadcastInfo() {
    for (const ws of this.clients) this._sendInfo(ws);
  }
  _setState(state, error = null) {
    this.state = state;
    this.error = error;
    if (error) console.warn(`[listen] ${error}`);
    this._broadcastInfo();
    this._broadcastTalk();
  }

  // ------------------------------------------------------------ talk (browser microphone)

  get talkInfo() {
    return {
      node: this.node,
      state: this.state, // the call: idle | starting | live | error
      keyed: Boolean(this.talker),
      since: this.talker ? this.tx.since : null,
      maxSeconds: this.maxTalkSec(),
      talkers: this.talkers.size,
    };
  }
  _sendTalk(ws, extra = {}) {
    if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'talk', data: { ...this.talkInfo, mine: this.talker === ws, ...extra } }));
  }
  _broadcastTalk(extra = {}) {
    for (const ws of this.talkers) this._sendTalk(ws, extra);
  }

  /** ws: a WebSocket from /ws/talk. Binary messages = microphone audio (slin16 8 kHz); JSON {type:'ptt', on}. */
  addTalker(ws, who = '') {
    this.talkers.add(ws);
    ws.who = who;
    clearTimeout(this.idleTimer);
    if (this.state === 'idle' || this.state === 'error') this._start();
    ws.on('message', (data, isBinary) => {
      if (isBinary) return this._micAudio(ws, data);
      let m = null;
      try {
        m = JSON.parse(String(data));
      } catch {
        return;
      }
      if (m?.type === 'ptt') (m.on ? this.pttOn(ws) : this.pttOff(ws, 'released'));
    });
    const gone = () => {
      if (!this.talkers.delete(ws)) return;
      if (this.talker === ws) this.pttOff(ws, 'disconnected', true);
      this._broadcastTalk();
      if (!this.wanted) {
        clearTimeout(this.idleTimer);
        this.idleTimer = setTimeout(() => this._stop('no listeners'), this.idleHangupMs);
      }
    };
    ws.on('close', gone);
    ws.on('error', gone);
    this._broadcastTalk();
  }

  async pttOn(ws) {
    if (this.talker === ws) return;
    if (this.settings && !this.settings().talk.enabled) return this._sendTalk(ws, { error: 'Talk is turned off in Settings.' });
    if (this.talker) return this._sendTalk(ws, { error: 'Someone else is talking from the dashboard right now.' });
    if (this.state !== 'live' || !this.sock) return this._sendTalk(ws, { error: 'Not connected to the node yet. Try again in a moment.' });
    this.talker = ws;
    this.tx = { chunks: [], bytes: 0, priming: true, releasing: false, since: Date.now(), keyed: false };
    clearTimeout(this.totTimer);
    this.totTimer = setTimeout(() => this.pttOff(ws, 'timeout', true), this.maxTalkSec() * 1000);
    clearInterval(this.reportTimer);
    this.reportTimer = setInterval(() => this._reportTx(), 500);
    console.log(`[talk] node ${this.node} keyed from the browser${ws.who ? ` (${ws.who})` : ''}`);
    this._broadcastTalk();
    // Is the node set up to be keyed by a phone-mode call? (Read from rpt.conf; null if it can't be.)
    const ptt = await this._phonePtt();
    if (this.talker !== ws) return;
    if (ptt?.problem) {
      console.warn(`[talk] node ${this.node}: ${ptt.problem}`);
      this.pttOff(ws, 'error', true);
      return this._sendTalk(ws, { error: `${ptt.problem} ${ptt.fix}`.trim() });
    }
    try {
      await this._dtmf(`*${ptt?.digits || '99'}`);
      this.tx.keyed = true;
    } catch (e) {
      this.pttOff(ws, 'error', true);
      return this._sendTalk(ws, { error: `Could not key the node: ${e.message}` });
    }
    if (ptt) return; // rpt.conf is right; the transmitter state isn't a reliable check (hubs and radioless nodes)
    // rpt.conf couldn't be read: a hint only, from the transmitter state app_rpt reports.
    setTimeout(() => {
      if (this.talker !== ws || this.mock) return;
      const st = this.statusOf(this.node);
      if (st && st.txKeyed === false) {
        this._sendTalk(ws, { warning: "The node doesn't show as transmitting. If nothing goes out, check that rpt.conf has \"phone_functions = functions\" under the node and \"99 = cop,6\" under [functions]." });
      }
    }, 2500);
  }

  /** phonePtt() for this node from rpt.conf (AMI GetConfig); null if unknown. A good answer is remembered for a minute (a problem isn't, so a fix shows at once). */
  async _phonePtt() {
    if (this.mock) return null;
    if (this.pttConf && Date.now() - this.pttConf.at < 60000) return this.pttConf.r;
    let r = null;
    try {
      const res = await this.ami.send({ Action: 'GetConfig', Filename: 'rpt.conf' });
      if (/success/i.test(res.headers?.Response || '')) r = phonePtt(parseGetConfig(res.lines), String(this.node));
      else console.warn(`[talk] GetConfig rpt.conf: ${res.headers?.Message || 'failed'}`);
    } catch (e) {
      console.warn(`[talk] GetConfig rpt.conf: ${e.message}`);
    }
    this.pttConf = r && !r.problem ? { at: Date.now(), r } : null;
    return r;
  }

  /** Stops talking. Audio still queued is sent first unless `now`. */
  pttOff(ws, reason = 'released', now = false) {
    if (this.talker !== ws) return;
    clearTimeout(this.totTimer);
    if (now || !this.tx.bytes) return this._unkey(reason);
    this.tx.releasing = reason;
    // Never wait long for the queue to drain.
    setTimeout(() => this.talker === ws && this.tx.releasing && this._unkey(reason), 1500);
  }

  _unkey(reason) {
    const ws = this.talker;
    if (!ws) return;
    const keyed = this.tx.keyed;
    const heard = ((this.tx.got || 0) / (SAMPLE_RATE * 2)).toFixed(1);
    const sent = ((this.tx.sent || 0) / (SAMPLE_RATE * 2)).toFixed(1);
    clearInterval(this.reportTimer);
    this.talker = null;
    this.tx = { chunks: [], bytes: 0, priming: true, releasing: false, since: 0, keyed: false };
    clearTimeout(this.totTimer);
    console.log(`[talk] node ${this.node} unkeyed (${reason}; ${heard} s of microphone audio received, ${sent} s sent to the node)`);
    if (keyed || !this.mock) this._dtmf('#').catch((e) => console.warn(`[talk] unkey: ${e.message}`));
    const msg = reason === 'timeout' ? { error: `Transmit time limit reached (${this.maxTalkSec()} s). Release and press again to keep talking.` } : {};
    this._broadcastTalk();
    if (msg.error) this._sendTalk(ws, msg);
  }

  /** Queues microphone audio from the talker (anything else is ignored). Keeps at most ~1 s. */
  _micAudio(ws, data) {
    if (this.talker !== ws || this.tx.releasing) return;
    const b = Buffer.isBuffer(data) ? data : Buffer.from(data);
    if (!b.length || b.length % 2) return;
    this.tx.chunks.push(b);
    this.tx.bytes += b.length;
    this.tx.got = (this.tx.got || 0) + b.length;
    for (let i = 0; i + 1 < b.length; i += 2) {
      const v = Math.abs(b.readInt16LE(i));
      if (v > (this.tx.peak || 0)) this.tx.peak = v;
    }
    while (this.tx.bytes > SAMPLE_RATE * 2 && this.tx.chunks.length > 1) this.tx.bytes -= this.tx.chunks.shift().length;
  }

  /** The next `len` bytes of microphone audio for Asterisk, or silence. */
  _txFrame(len) {
    const t = this.tx;
    if (!this.talker || !t.keyed) return Buffer.alloc(len);
    // A short cushion first (browser chunks arrive in bursts), then steady 20 ms frames.
    if (t.priming) {
      if (t.bytes < TX_CUSHION && !t.releasing) return Buffer.alloc(len);
      t.priming = false;
    }
    if (t.bytes < len) {
      if (t.releasing) {
        const reason = t.releasing;
        setImmediate(() => this._unkey(reason));
      } else t.priming = true; // ran dry: wait for a fresh cushion
      const out = Buffer.alloc(len);
      let o = 0;
      while (t.chunks.length) o += t.chunks.shift().copy(out, o);
      t.bytes = 0;
      return out;
    }
    const out = Buffer.alloc(len);
    let o = 0;
    while (o < len) {
      const c = t.chunks[0];
      const n = Math.min(c.length, len - o);
      c.copy(out, o, 0, n);
      o += n;
      if (n === c.length) t.chunks.shift();
      else t.chunks[0] = c.subarray(n);
    }
    t.bytes -= len;
    t.sent = (t.sent || 0) + len;
    return out;
  }

  /** While keyed: tell the talker how much of their audio reached the node, and how loud (every 0.5 s). */
  _reportTx() {
    const ws = this.talker;
    if (!ws) return;
    const t = this.tx;
    const peak = t.peak || 0;
    t.peak = 0;
    this._sendTalk(ws, {
      audio: {
        received: +((t.got || 0) / (SAMPLE_RATE * 2)).toFixed(1),
        sent: +((t.sent || 0) / (SAMPLE_RATE * 2)).toFixed(1),
        peakDb: peak ? Math.round(20 * Math.log10(peak / 32768)) : null,
      },
    });
  }

  /** Sends DTMF digits into the Rpt side of our call (as if the "phone" pressed them). */
  async _dtmf(digits) {
    if (this.mock) return;
    if (!this.callId) throw new Error('no call');
    const out = await this.ami.command('core show channels concise');
    const mine = String(out)
      .split('\n')
      .map((l) => l.trim().split('!'))
      .filter((c) => c[0]?.startsWith(`Local/L${this.callId}@${CONTEXT}-`));
    const rpt = mine.find((c) => /^rpt$/i.test(c[5] || ''));
    const audio = mine.find((c) => /^audiosocket$/i.test(c[5] || ''));
    if (!rpt && !audio) throw new Error('the call to the node is not up');
    for (const d of digits) {
      // Preferred: queue the digit as received on the Rpt leg. Fallback: send it out of the AudioSocket
      // leg, which the Local channel hands to the Rpt leg.
      let r = rpt ? await this._playDtmf({ Channel: rpt[0], Digit: d, Duration: '100', Receive: 'true' }) : null;
      if (!r || !/success/i.test(r.headers.Response || '')) {
        if (!audio) throw new Error(r?.headers?.Message || 'PlayDTMF failed');
        r = await this._playDtmf({ Channel: audio[0], Digit: d, Duration: '100' });
        if (!/success/i.test(r.headers.Response || '')) throw new Error(r.headers.Message || 'PlayDTMF failed');
      }
      await sleep(120);
    }
  }

  /**
   * AMI PlayDTMF. The action comes from Asterisk's app_senddtmf module, which ASL3 doesn't load
   * (modules.conf autoload=no): AMI then answers "Invalid/unknown command". Load it (runtime only,
   * no config change, like AudioSocket for Listen) and try again.
   */
  async _playDtmf(fields) {
    const r = await this.ami.send({ Action: 'PlayDTMF', ...fields });
    if (!/invalid\/unknown command/i.test(r.headers.Message || '')) return r;
    const m = await this.ami.send({ Action: 'ModuleLoad', Module: 'app_senddtmf.so', LoadType: 'load' });
    if (!/success/i.test(m.headers.Response || '')) {
      throw new Error(`Asterisk's DTMF module (app_senddtmf.so) could not be loaded: ${m.headers.Message || 'error'}`);
    }
    console.log('[talk] loaded app_senddtmf.so (AMI PlayDTMF) for keying from the browser');
    return this.ami.send({ Action: 'PlayDTMF', ...fields });
  }

  // ------------------------------------------------------------ Asterisk call

  async _ensureAsterisk() {
    const app = await this.ami.command('core show application AudioSocket');
    if (!/Info about Application 'AudioSocket'/i.test(app)) {
      // ASL3 loads neither (modules.conf has autoload=no). The app needs the resource module first,
      // or it fails with "undefined symbol: ast_audiosocket_init". Loading is runtime-only; no config is changed.
      const mods = await this.ami.command('module show like audiosocket');
      if (!/res_audiosocket\.so/.test(mods)) {
        const r = await this.ami.send({ Action: 'ModuleLoad', Module: 'res_audiosocket.so', LoadType: 'load' });
        if (!/success/i.test(r.headers.Response || '')) throw new Error(`Could not load res_audiosocket.so: ${r.headers.Message || 'error'}`);
      }
      const r = await this.ami.send({ Action: 'ModuleLoad', Module: 'app_audiosocket.so', LoadType: 'load' });
      if (!/success/i.test(r.headers.Response || '')) throw new Error(`Could not load app_audiosocket.so: ${r.headers.Message || 'error'}`);
    }
    const pat = `_L${this.node}Q.`;
    // The call's own link name: 099 + the digits after "Q" in the extension (${EXTEN:offset}).
    const name = `${LINK_PREFIX}\${EXTEN:${this.node.length + 2}}`;
    const lines = [`${pat},1,Answer()`, `${pat},2,Rpt(${this.node},P,${name})`, `${pat},3,Hangup()`];
    for (const l of lines) await this.ami.command(`dialplan add extension ${l} into ${CONTEXT} replace`);
    const shown = await this.ami.command(`dialplan show ${CONTEXT}`);
    if (!shown.includes(`Rpt(${this.node},P,${LINK_PREFIX}`)) throw new Error(`Could not create dialplan context ${CONTEXT}`);
  }

  async _start() {
    if (this.state === 'starting' || this.state === 'live') return;
    clearTimeout(this.retryTimer);
    this._setState('starting');
    try {
      if (!this.ami.connected) throw new Error('AMI is not connected');
      this.callId = `${this.node}Q${callDigits()}`; // digits only: they become the app_rpt link name
      this.uuid = randomUUID();
      if (this.mock) {
        fakeAsterisk(this.host, this.port, this.uuid);
        await sleep(1000);
        if (this.state === 'starting') throw new Error('simulated audio did not connect');
        return;
      }
      await this._ensureAsterisk();
      const res = await this.ami.send({
        Action: 'Originate',
        Channel: `Local/L${this.callId}@${CONTEXT}/n`,
        Application: 'AudioSocket',
        Data: `${this.uuid},${this.host}:${this.port}`,
        CallerID: 'ASL Dashboard Listen <0>',
        Async: 'true',
      });
      if (!/success/i.test(res.headers.Response || '')) throw new Error(`Originate failed: ${res.headers.Message || 'unknown error'}`);
      // The call connects back to us; _onSocket switches to "live". Give up if it doesn't.
      await sleep(5000);
      if (this.state === 'starting') throw new Error('Asterisk did not connect the audio stream (see the Asterisk log)');
    } catch (e) {
      await this._hangup();
      this._setState('error', e.message);
      if (this.wanted) this.retryTimer = setTimeout(() => this._start(), 15000);
    }
  }

  async _hangup() {
    const id = this.callId;
    this.callId = null;
    this.uuid = null;
    this.sock?.destroy();
    this.sock = null;
    if (!id) return;
    try {
      await this.ami.send({ Action: 'Hangup', Channel: `/^Local\\/L${id}@${CONTEXT}-/` });
    } catch (e) {
      console.warn(`[listen] hangup: ${e.message}`);
    }
  }

  async _stop(reason) {
    if (this.wanted) return;
    console.log(`[listen] stopping (${reason})`);
    clearTimeout(this.retryTimer);
    await this._hangup();
    this._setState('idle');
    // A browser may have (re)connected while the hangup was going out. It saw the old state and
    // didn't start a call, so start one now rather than leave it connected with no audio.
    if (this.wanted) this._start();
  }

  // ------------------------------------------------------------ AudioSocket connection

  _onSocket(s) {
    // Only Asterisk on this machine should ever connect (server binds 127.0.0.1).
    const parser = new FrameParser();
    let authed = false;
    s.setNoDelay(true);
    s.on('data', (chunk) => {
      for (const f of parser.push(chunk)) {
        if (!authed) {
          if (f.kind !== KIND.UUID || f.payload.length !== 16 || uuidFromBytes(f.payload) !== this.uuid) {
            s.destroy();
            return;
          }
          authed = true;
          this.sock?.destroy();
          this.sock = s;
          console.log(`[listen] audio stream connected (${this.clients.size} listener(s))`);
          this._setState('live');
          continue;
        }
        if (f.kind === KIND.AUDIO) {
          // Answer each frame with the same length of audio: keeps the call's two directions in step.
          // Silence, unless someone is talking from the browser (phone mode only passes it on while keyed).
          s.write(frame(KIND.AUDIO, this._txFrame(f.payload.length)));
          for (const ws of this.clients) {
            if (ws.readyState === 1 && ws.bufferedAmount < 64 * 1024) ws.send(f.payload, { binary: true });
          }
          for (const tap of this.taps) {
            try {
              tap(f.payload);
            } catch (e) {
              console.warn(`[listen] tap: ${e.message}`);
            }
          }
        } else if (f.kind === KIND.HANGUP || f.kind === KIND.ERROR) {
          s.destroy();
        }
      }
    });
    s.on('error', () => {});
    s.on('close', () => {
      if (this.sock !== s) return;
      this.sock = null;
      if (this.talker) this._unkey('call dropped');
      if (this.wanted) {
        // Asterisk restarted or the call dropped while people were listening: reconnect.
        this.callId = null;
        this._setState('error', 'audio stream dropped; reconnecting');
        this.retryTimer = setTimeout(() => this._start(), 3000);
      } else {
        this._setState('idle');
      }
    });
  }
}

/**
 * One LiveListener per local node, created the first time someone listens to it. The main node
 * uses LISTEN_AUDIO_PORT; each other node the next free port above it (all on 127.0.0.1).
 */
class ListenerPool {
  constructor({ ami, cfg, settings = null, statusOf = null }) {
    Object.assign(this, { ami, cfg, settings, statusOf });
    this.byNode = new Map();
    this.nextPort = cfg.listen.port + 1;
  }

  get(node) {
    node = String(node || this.cfg.localNode);
    let l = this.byNode.get(node);
    if (!l) {
      const port = node === String(this.cfg.localNode) ? this.cfg.listen.port : this.nextPort++;
      l = new LiveListener({ ami: this.ami, cfg: this.cfg, settings: this.settings, node, port }).listen();
      if (this.statusOf) l.statusOf = this.statusOf;
      this.byNode.set(node, l);
    }
    return l;
  }

  /** Every node's listener created so far. */
  all() {
    return [...this.byNode.values()];
  }

  /** Total browsers listening (any node). */
  get listeners() {
    let n = 0;
    for (const l of this.byNode.values()) n += l.clients.size;
    return n;
  }

  listen() {
    this.get(this.cfg.localNode);
    return this;
  }

  close() {
    for (const l of this.byNode.values()) l.close();
  }
}

/**
 * Stand-in for Asterisk's AudioSocket() (AMI_MOCK and tests): connects, sends the UUID, then
 * 20 ms audio frames: a 2-second 600 Hz "transmission" every 5 seconds, silence in between.
 * Returns the socket; destroy it to "hang up".
 */
function fakeAsterisk(host, port, uuid) {
  const s = net.connect(port, host);
  const samples = SAMPLE_RATE / 50; // 160 per 20 ms
  let n = 0;
  let timer = null;
  s.on('connect', () => {
    s.write(frame(KIND.UUID, Buffer.from(uuid.replace(/-/g, ''), 'hex')));
    const t0 = Date.now();
    // Paced by the wall clock like Asterisk (setInterval alone runs slow and under-delivers).
    timer = setInterval(() => {
      const due = Math.floor(((Date.now() - t0) / 1000) * SAMPLE_RATE);
      while (n + samples <= due) {
        const pcm = Buffer.alloc(samples * 2);
        const inTone = n % (SAMPLE_RATE * 5) < SAMPLE_RATE * 2;
        for (let i = 0; i < samples; i++, n++) {
          if (inTone) pcm.writeInt16LE(Math.round(6000 * Math.sin((2 * Math.PI * 600 * n) / SAMPLE_RATE)), i * 2);
        }
        s.write(frame(KIND.AUDIO, pcm));
      }
    }, 20);
  });
  s.on('data', () => {}); // the silence we answer with
  s.on('close', () => clearInterval(timer));
  s.on('error', () => clearInterval(timer));
  return s;
}

module.exports = { LiveListener, ListenerPool, FrameParser, frame, uuidFromBytes, fakeAsterisk, KIND, CONTEXT, SAMPLE_RATE, callDigits, parseGetConfig, phonePtt };

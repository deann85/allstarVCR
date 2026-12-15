'use strict';
/**
 * Live streaming of a node's audio to Broadcastify, any Icecast server, YouTube Live, Facebook Live,
 * Twitch or any other RTMP server.
 *
 * Audio comes from the live listener (listener.js): the same listen-only phone-mode call into
 * Rpt(<node>,P) that browsers hear, so one Asterisk call per node feeds every stream and browser.
 * Nothing in /etc/asterisk is changed, and the call can never key the transmitter.
 *
 *   slin16 8 kHz frames --> Pump (steady real-time pace; fills gaps with silence) --> encoder
 *     Icecast-type (Broadcastify, Icecast):  lame -> MP3 -> Icecast "SOURCE" connection (plain or TLS)
 *     RTMP-type (YouTube, Facebook, ...):    ffmpeg -> still picture + caption + AAC audio -> FLV -> RTMP
 *
 * A stream that is turned on stays on (across dashboard restarts and reboots) until it is turned
 * off, and reconnects by itself with a growing delay when the server or the network drops it.
 * Passwords and stream keys live in DATA_DIR/stream-secrets.json (mode 600) and are never sent back
 * to the browser.
 */
const fs = require('fs');
const net = require('net');
const tls = require('tls');
const path = require('path');
const { spawn, execFile } = require('child_process');
const { EventEmitter } = require('events');
const { randomBytes } = require('crypto');
const { mix } = require('./dv-feed');

const SAMPLE_RATE = 8000; // what AudioSocket delivers (slin16 mono)
const BYTES_PER_SEC = SAMPLE_RATE * 2;

/** Where each kind of stream goes. "kind" decides the encoder. */
const PRESETS = {
  broadcastify: { kind: 'icecast', label: 'Broadcastify', bitrate: 16, sampleRate: 22050, port: 80, user: 'source' },
  icecast: { kind: 'icecast', label: 'Icecast server', bitrate: 32, sampleRate: 22050, port: 8000, user: 'source' },
  youtube: { kind: 'rtmp', label: 'YouTube Live', url: 'rtmp://a.rtmp.youtube.com/live2' },
  facebook: { kind: 'rtmp', label: 'Facebook Live', url: 'rtmps://live-api-s.facebook.com:443/rtmp' },
  twitch: { kind: 'rtmp', label: 'Twitch', url: 'rtmp://live.twitch.tv/app' },
  rtmp: { kind: 'rtmp', label: 'Other (RTMP)', url: '' },
  // The weather + nets picture as an HLS stream any TV, Chromecast or player can open (no key needed).
  tv: { kind: 'hls', label: 'TV / Chromecast (HLS)' },
};
const BITRATES = [16, 24, 32, 48, 64];
const DV_MODES = ['off', 'scheduled', 'always'];
const SAMPLE_RATES = [11025, 22050, 44100];
const FONTS = ['/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf', '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf'];

const bad = (msg) => Object.assign(new Error(msg), { status: 400 });
const clean = (v, max = 120) => String(v ?? '').replace(/[\r\n\0]/g, ' ').trim().slice(0, max);

/**
 * Feeds a sink at a steady real-time pace: queued frames when there are any, silence when the call
 * is quiet, dropped or reconnecting (encoders and servers expect continuous audio). Never lets more
 * than a second queue up.
 */
class Pump {
  constructor(sink, { now = () => Date.now() } = {}) {
    this.sink = sink;
    this.now = now;
    this.q = [];
    this.qBytes = 0;
    this.t0 = now();
    this.sent = 0;
    this.timer = null;
  }
  start() {
    this.timer = setInterval(() => this.tick(), 20);
    return this;
  }
  stop() {
    clearInterval(this.timer);
    this.timer = null;
  }
  push(buf) {
    this.q.push(buf);
    this.qBytes += buf.length;
    while (this.qBytes > BYTES_PER_SEC && this.q.length > 1) this.qBytes -= this.q.shift().length;
  }
  tick() {
    const due = Math.floor(((this.now() - this.t0) / 1000) * SAMPLE_RATE) * 2;
    while (this.sent < due && this.q.length) {
      const b = this.q.shift();
      this.qBytes -= b.length;
      this.sink(b);
      this.sent += b.length;
    }
    // Nothing queued and more than 120 ms behind (more than network jitter): the call is quiet or
    // reconnecting, so catch up to real time with silence.
    if (!this.q.length && due - this.sent > 0.12 * BYTES_PER_SEC) {
      while (this.sent < due) {
        const n = Math.min(due - this.sent, 0.1 * BYTES_PER_SEC) & ~1;
        if (!n) break;
        this.sink(Buffer.alloc(n));
        this.sent += n;
      }
    }
  }
}

/**
 * A video's own sound for the stream (an ad or program with "play its sound"): decoded by ffmpeg to
 * 48 kHz stereo and handed out as fast as the node's audio arrives, so both run on one clock. Keeps
 * at most a couple of seconds decoded; after the end, silence.
 */
const CLIP_RATE = 48000;
const CLIP_BYTES_PER_SEC = CLIP_RATE * 4; // 16-bit stereo
class ClipReader {
  constructor(bin, file, offset = 0) {
    this.q = [];
    this.qBytes = 0;
    this.done = false;
    const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', ...(offset > 0.2 ? ['-ss', offset.toFixed(2)] : []), '-i', file, '-vn', '-f', 's16le', '-ar', String(CLIP_RATE), '-ac', '2', 'pipe:1'];
    this.proc = spawn(bin, args, { stdio: ['ignore', 'pipe', 'ignore'] });
    this.proc.on('error', () => (this.done = true));
    this.proc.on('exit', () => (this.done = true));
    this.proc.stdout.on('data', (c) => {
      this.q.push(c);
      this.qBytes += c.length;
      if (this.qBytes > 2 * CLIP_BYTES_PER_SEC) this.proc.stdout.pause();
    });
  }
  /** `n` bytes of sound (silence where there is none yet or any more). */
  read(n) {
    const out = Buffer.alloc(n);
    let o = 0;
    while (o < n && this.q.length) {
      const b = this.q[0];
      const k = Math.min(b.length, n - o);
      b.copy(out, o, 0, k);
      o += k;
      if (k === b.length) this.q.shift();
      else this.q[0] = b.subarray(k);
      this.qBytes -= k;
    }
    if (this.qBytes < CLIP_BYTES_PER_SEC && !this.done) this.proc.stdout.resume();
    return out;
  }
  stop() {
    try {
      this.proc.kill('SIGKILL');
    } catch {
      /* gone */
    }
  }
}
/** Turns 16-bit samples down (in place). */
function gain(buf, g) {
  for (let i = 0; i + 1 < buf.length; i += 2) buf.writeInt16LE(Math.round(buf.readInt16LE(i) * g), i);
  return buf;
}

/**
 * Opens an Icecast source connection ("SOURCE /mount", understood by Icecast 2 and Broadcastify).
 * Resolves with the socket once the server answers 200; rejects with a readable message otherwise.
 */
function icecastConnect(o, { timeoutMs = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    const opts = { host: o.host, port: o.port };
    const sock = o.tls ? tls.connect({ ...opts, servername: o.host }) : net.connect(opts);
    let head = '';
    const fail = (msg) => {
      clearTimeout(timer);
      sock.destroy();
      reject(Object.assign(new Error(msg), { auth: /password|refused the login/i.test(msg) }));
    };
    const timer = setTimeout(() => fail(`${o.host}:${o.port} did not answer`), timeoutMs);
    sock.once(o.tls ? 'secureConnect' : 'connect', () => {
      const auth = Buffer.from(`${o.user}:${o.password}`).toString('base64');
      const lines = [
        `SOURCE ${o.mount} HTTP/1.0`,
        `Host: ${o.host}:${o.port}`,
        `Authorization: Basic ${auth}`,
        `User-Agent: ${o.userAgent}`,
        'Content-Type: audio/mpeg',
        `ice-name: ${clean(o.name)}`,
        `ice-description: ${clean(o.description)}`,
        'ice-genre: Amateur Radio',
        `ice-public: ${o.public ? 1 : 0}`,
        `ice-audio-info: ice-samplerate=${o.sampleRate};ice-bitrate=${o.bitrate};ice-channels=1`,
      ];
      sock.write(`${lines.join('\r\n')}\r\n\r\n`);
    });
    const onData = (chunk) => {
      head += chunk.toString('latin1');
      if (!/\r?\n/.test(head)) return;
      clearTimeout(timer);
      sock.off('data', onData);
      const m = head.match(/^(?:HTTP\/\d\.\d|ICY)\s+(\d{3})/);
      const code = m ? Number(m[1]) : 0;
      if (code === 200) return resolve(sock);
      if (code === 401) return fail('The server refused the login: check the password (and mount).');
      if (code === 403) return fail('The server refused the stream: the mount is in use or not allowed. If you just restarted, wait a minute.');
      if (code === 404) return fail('The server does not know that mount point.');
      fail(`The server answered "${head.split(/\r?\n/)[0].slice(0, 80)}"`);
    };
    sock.on('data', onData);
    sock.once('error', (e) => fail(`Could not connect to ${o.host}:${o.port} (${e.code || e.message})`));
    sock.once('close', () => fail('The server closed the connection'));
  });
}

// VA-API rate control, tried in this order: constant bitrate (what YouTube wants), variable with a
// ceiling, the same on the chip's low-power encoder (some Intel chips, e.g. the N100, have only that),
// then just a target bitrate.
const VAAPI_MODES = ['cbr', 'vbr', 'lp-cbr', 'lp-vbr', 'plain'];
const VAAPI_LABEL = { vbr: 'variable bitrate', 'lp-cbr': 'low-power encoder', 'lp-vbr': 'low-power encoder, variable bitrate', plain: 'target bitrate' };
const hwRate = (kb) => ['-b:v', `${kb}k`, '-maxrate', `${kb}k`, '-bufsize', `${kb * 2}k`];
function vaapiMode(mode, rate) {
  const lp = mode.startsWith('lp-') ? ['-low_power', '1'] : [];
  if (mode === 'plain') return ['-b:v', rate[1]];
  return [...lp, '-rc_mode', mode.endsWith('cbr') ? 'CBR' : 'VBR', ...rate];
}
/** The useful line of an ffmpeg error: the encoder's or driver's own words, not the generic last line. */
function hwError(text) {
  const lines = String(text || '').trim().split('\n').map((l) => l.trim()).filter(Boolean);
  const own = lines.filter((l) => /vaapi|nvenc|driver|entrypoint|rc mode|rate control|not support|profile|libva/i.test(l) && !/^Error (while opening|initializing)/i.test(l));
  return (own.length ? own.slice(-2).join(' ') : lines.pop() || 'failed').replace(/^\[[^\]]+\]\s*/, '');
}

function hasProgram(bin) {
  return new Promise((resolve) => execFile(bin, ['-version'], { timeout: 10000 }, (e) => resolve(!e || e.code !== 'ENOENT')));
}

class Streamer extends EventEmitter {
  /**
   * listeners: ListenerPool (taps into a node's audio)
   * station: () => ({ callsign, node }) for captions and stream names
   * nodeStatus: (node) => status of a local node (connections, keyed) for the "now talking" caption
   */
  /** output: () => the TV station's picture settings ({ size, fps, kbps, hw }), see tv.js */
  /** dvFeed: the hamVCR add-on's audio (dv-feed.js); dvLive: () => true while a digital voice schedule runs */
  constructor({ store, cfg, listeners, scene = null, branding = null, station = () => ({}), nodeStatus = () => null, localNodes = () => [], output = () => null, dvFeed = null, dvLive = () => false }) {
    super();
    Object.assign(this, { store, cfg, listeners, scene, branding, station, nodeStatus, localNodes, output, dvFeed, dvLive });
    this.clip = null; // { key, file, offset, at } the video whose sound is on the stream now
    this.dvOnNode = () => false; // set by server.js: "Play on the radio" is playing hamVCR on the node
    this.hw = null; // the graphics chip's encoder, once checked: { kind: 'vaapi'|'nvenc'|null, why }
    this.hlsDir = path.join(cfg.dataDir, 'scene-hls');
    this.dir = path.join(cfg.dataDir, 'streams');
    this.secretsFile = path.join(cfg.dataDir, 'stream-secrets.json');
    this.lameBin = cfg.lameBin || 'lame';
    this.ffmpegBin = cfg.ffmpegBin || 'ffmpeg';
    this.defaultImage = path.join(__dirname, 'assets', 'stream-card.png');
    this.run = new Map(); // id -> runtime { state, message, since, bytes, ... }
    this.tools = { lame: null, ffmpeg: null };
    if (!Array.isArray(store.data.streams)) store.data.streams = [];
    fs.mkdirSync(this.dir, { recursive: true });
  }

  // ------------------------------------------------------------ definitions + secrets

  get defs() {
    return this.store.data.streams;
  }
  find(id) {
    const d = this.defs.find((s) => s.id === id);
    if (!d) throw Object.assign(new Error('Stream not found'), { status: 404 });
    return d;
  }
  _secrets() {
    try {
      return JSON.parse(fs.readFileSync(this.secretsFile, 'utf8'));
    } catch {
      return {};
    }
  }
  _saveSecrets(all) {
    fs.mkdirSync(path.dirname(this.secretsFile), { recursive: true });
    const tmp = `${this.secretsFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(all), { mode: 0o600 });
    fs.renameSync(tmp, this.secretsFile);
  }

  /** Checks and normalizes what the browser sent. `prev`: the stream being edited (keeps its secret). */
  _validate(body, prev = null) {
    const preset = String(body.preset || prev?.preset || '');
    const p = PRESETS[preset];
    if (!p) throw bad('Pick where to stream to');
    const local = new Set((this.localNodes() || []).map(String));
    const node = String(body.node || prev?.node || this.cfg.localNode);
    if (local.size && !local.has(node)) throw bad(`Node ${node} is not one of this station's nodes`);
    const d = {
      id: prev?.id || randomBytes(6).toString('hex'),
      name: clean(body.name, 60) || p.label,
      preset,
      kind: p.kind,
      node,
      // Digital voice (the hamVCR add-on) mixed in: 'off', 'scheduled' (while a digital voice schedule
      // runs, e.g. a Fusion room net) or 'always' (whatever hamVCR is tuned to). Never transmitted.
      dv: DV_MODES.includes(body.dv) ? body.dv : prev?.dv || 'off',
      on: prev?.on ?? false,
      createdAt: prev?.createdAt || new Date().toISOString(),
    };
    if (p.kind === 'icecast') {
      const host = clean(body.host, 253).replace(/^(https?|icecast|http):\/\//i, '').replace(/[/:].*$/, '');
      if (!/^[A-Za-z0-9.-]+$/.test(host)) throw bad('Server: a host name like audio9.broadcastify.com');
      const port = Number(body.port || p.port);
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw bad('Port: a number from 1 to 65535');
      let mount = clean(body.mount, 120);
      if (!mount) throw bad('Mount point: for example /abc123');
      if (!mount.startsWith('/')) mount = `/${mount}`;
      if (!/^\/[A-Za-z0-9._~\-/]*$/.test(mount)) throw bad('Mount point: letters, numbers and / . _ - only');
      const bitrate = Number(body.bitrate || p.bitrate);
      const sampleRate = Number(body.sampleRate || p.sampleRate);
      if (!BITRATES.includes(bitrate)) throw bad(`Bitrate: one of ${BITRATES.join(', ')} kbps`);
      if (!SAMPLE_RATES.includes(sampleRate)) throw bad(`Sample rate: one of ${SAMPLE_RATES.join(', ')} Hz`);
      Object.assign(d, {
        host,
        port,
        mount,
        tls: Boolean(body.tls),
        user: clean(body.user, 60) || p.user,
        bitrate,
        sampleRate,
        public: Boolean(body.public),
        description: clean(body.description, 200),
      });
    } else if (p.kind === 'hls') {
      d.video = 'scene';
      d.caption = false;
    } else {
      const url = clean(body.url, 300) || p.url;
      if (!/^rtmps?:\/\/[A-Za-z0-9.-]+(:\d+)?(\/[^\s]*)?$/i.test(url)) throw bad('Server URL: starts with rtmp:// or rtmps://');
      Object.assign(d, { url: url.replace(/\/+$/, ''), caption: body.caption !== false, video: body.video === 'scene' ? 'scene' : 'card' });
    }
    let secret = body.secret == null ? null : String(body.secret).trim();
    // A whole stream URL pasted as the key (rtmp://a.rtmp.youtube.com/live2/abcd-...): keep the key.
    if (secret && p.kind === 'rtmp' && /^rtmps?:\/\//i.test(secret)) secret = secret.replace(/\/+$/, '').split('/').pop();
    if (secret && p.kind === 'rtmp' && /\s/.test(secret)) throw bad('The stream key has a space in it: copy just the key');
    if (secret !== null && secret !== '' && /[\r\n\0]/.test(secret)) throw bad('The password or stream key has an invalid character');
    const have = prev ? Boolean(this._secrets()[prev.id]) : false;
    if (p.kind !== 'hls' && !secret && !have) throw bad(p.kind === 'icecast' ? 'Enter the password' : 'Enter the stream key');
    return { d, secret: secret || null };
  }

  /** What the browser sees: no secrets. */
  view(d) {
    const r = this.run.get(d.id) || {};
    const { id, name, preset, kind, node, on, createdAt } = d;
    const out = { id, name, preset, kind, node, on, createdAt, dv: d.dv || 'off', label: PRESETS[preset]?.label || preset };
    if (kind === 'icecast') Object.assign(out, { host: d.host, port: d.port, mount: d.mount, tls: d.tls, user: d.user, bitrate: d.bitrate, sampleRate: d.sampleRate, public: d.public, description: d.description });
    else if (kind === 'hls') Object.assign(out, { video: 'scene' });
    else Object.assign(out, { url: d.url, caption: d.caption, video: d.video || 'card' });
    out.hasSecret = kind === 'hls' || Boolean(this._secrets()[id]);
    out.hasImage = fs.existsSync(this._imageFile(id));
    out.status = {
      state: r.state || (on ? 'starting' : 'off'),
      message: r.message || '',
      since: r.since || null,
      liveSince: r.liveSince || null,
      bytes: r.bytes || 0,
      needs: r.needs || null,
    };
    return out;
  }

  list() {
    return { streams: this.defs.map((d) => this.view(d)), presets: PRESETS, bitrates: BITRATES, sampleRates: SAMPLE_RATES, tools: this.tools };
  }

  async create(body) {
    if (this.defs.length >= 10) throw bad('Up to 10 streams');
    const { d, secret } = this._validate(body);
    const all = this._secrets();
    all[d.id] = secret;
    this._saveSecrets(all);
    this.defs.push(d);
    this._changed();
    return this.view(d);
  }

  async update(id, body) {
    const prev = this.find(id);
    const { d, secret } = this._validate(body, prev);
    if (secret) {
      const all = this._secrets();
      all[id] = secret;
      this._saveSecrets(all);
    }
    Object.keys(prev).forEach((k) => delete prev[k]);
    Object.assign(prev, d);
    this._changed();
    if (prev.on) await this._restart(prev); // pick up the new settings
    return this.view(prev);
  }

  async remove(id) {
    const d = this.find(id);
    await this._halt(id);
    this.store.data.streams = this.defs.filter((s) => s !== d);
    const all = this._secrets();
    delete all[id];
    this._saveSecrets(all);
    fs.rmSync(this._imageFile(id), { force: true });
    this.run.delete(id);
    this._changed();
  }

  _imageFile(id) {
    return path.join(this.dir, `${id}.img`);
  }

  /** Picture for an RTMP stream (PNG or JPEG, up to 5 MB). null removes it (back to the default card). */
  setImage(id, buf) {
    const d = this.find(id);
    if (d.kind !== 'rtmp') throw bad('Only video streams (YouTube and others) show a picture');
    if (buf == null) {
      fs.rmSync(this._imageFile(id), { force: true });
    } else {
      const png = buf.length > 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      const jpg = buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
      if (!png && !jpg) throw bad('The picture must be a PNG or JPEG file');
      if (buf.length > 5 * 1024 * 1024) throw bad('The picture is too large (5 MB at most)');
      fs.writeFileSync(this._imageFile(id), buf);
    }
    this._changed();
    if (d.on) this._restart(d);
    return this.view(d);
  }

  _changed() {
    this.store.save();
    this.emit('changed');
  }
  _status(id, patch) {
    const r = this.run.get(id);
    if (!r) return;
    const state = patch.state ?? r.state;
    if (state !== r.state) r.since = new Date().toISOString();
    Object.assign(r, patch);
    if (patch.state === 'live' && !r.liveSince) r.liveSince = new Date().toISOString();
    if (patch.state && patch.state !== 'live') r.liveSince = null;
    if (patch.state === 'error' || patch.state === 'retrying') console.warn(`[stream] ${this.defs.find((d) => d.id === id)?.name || id}: ${r.message}`);
    this.emit('status');
  }

  // ------------------------------------------------------------ on / off

  /** On every start: tools check, then every stream that was on is started again. */
  async start() {
    this.tools = { lame: await hasProgram(this.lameBin), ffmpeg: await hasProgram(this.ffmpegBin) };
    for (const d of this.defs) if (d.on) this._launch(d);
  }

  async refreshTools() {
    this.tools = { lame: await hasProgram(this.lameBin), ffmpeg: await hasProgram(this.ffmpegBin) };
    for (const d of this.defs) if (d.on && this.run.get(d.id)?.needs) this._restart(d);
    this.emit('status');
    return this.tools;
  }

  async turnOn(id) {
    const d = this.find(id);
    if (d.kind !== 'hls' && !this._secrets()[id]) throw bad('This stream has no password or stream key yet');
    d.on = true;
    this._changed();
    if (!this.run.has(id)) this._launch(d);
    return this.view(d);
  }

  async turnOff(id) {
    const d = this.find(id);
    d.on = false;
    this._changed();
    await this._halt(id);
    return this.view(d);
  }

  async _restart(d) {
    await this._halt(d.id);
    if (d.on) this._launch(d);
  }

  /** Stops a stream's pipeline and forgets its runtime state. */
  async _halt(id) {
    const r = this.run.get(id);
    if (!r) return;
    r.stopped = true;
    clearTimeout(r.retryTimer);
    this._teardown(r);
    this.run.delete(id);
    this.emit('status');
  }

  _teardown(r) {
    r.untap?.();
    r.untap = null;
    r.dv?.close();
    r.dv = null;
    r.pump?.stop();
    r.pump = null;
    clearInterval(r.captionTimer);
    r.clip?.stop();
    r.clip = null;
    r.clipKey = null;
    if (r.sceneUser) this.scene?.release(r.sceneUser);
    r.sceneUser = null;
    for (const k of ['sock', 'enc']) {
      try {
        if (k === 'enc') r.enc?.kill('SIGKILL');
        else r.sock?.destroy();
      } catch {
        /* gone */
      }
      r[k] = null;
    }
  }

  _launch(d) {
    const r = { state: 'starting', message: '', since: new Date().toISOString(), bytes: 0, attempt: 0, stopped: false };
    this.run.set(d.id, r);
    this.emit('status');
    this._attempt(d, r);
  }

  /** Retries with a growing delay: 5 s, 10 s, 20 s ... up to 2 minutes (5 minutes after a refused login). */
  _retry(d, r, message, { auth = false } = {}) {
    if (r.stopped) return;
    this._teardown(r);
    r.attempt++;
    const base = Math.min(120, 5 * 2 ** Math.min(r.attempt - 1, 5));
    const delay = auth ? Math.max(base, 300) : base;
    this._status(d.id, { state: 'retrying', message: `${message} Trying again in ${delay < 60 ? `${delay} s` : `${Math.round(delay / 60)} min`}.` });
    r.retryTimer = setTimeout(() => !r.stopped && this._attempt(d, r), delay * 1000);
  }

  async _attempt(d, r) {
    if (r.stopped) return;
    const secret = d.kind === 'hls' ? 'hls' : this._secrets()[d.id];
    if (!secret) return this._status(d.id, { state: 'error', message: 'No password or stream key saved for this stream.' });
    try {
      if (d.kind === 'icecast') await this._startIcecast(d, r, secret);
      else await this._startRtmp(d, r, secret);
    } catch (e) {
      if (r.stopped) return;
      if (e.needs) {
        this._teardown(r);
        return this._status(d.id, { state: 'error', message: e.message, needs: e.needs });
      }
      this._retry(d, r, e.message, { auth: e.auth });
    }
  }

  /** Audio from the node into `sink` at a steady pace; remembers how to undo it. */
  _tap(d, r, sink) {
    if (this.dvFeed && d.dv && d.dv !== 'off') {
      const dv = (r.dv = this.dvFeed.open());
      const plain = sink;
      // Read the digital voice every tick (so nothing queues up while it isn't wanted), mix it in when it is.
      sink = (pcm) => {
        const v = dv.read(pcm.length);
        // With "Play on the radio" on, the node's audio already has it (it plays on the node): don't double it.
        return plain((d.dv === 'always' || this.dvLive()) && !this.dvOnNode() ? mix(pcm, v) : pcm);
      };
    }
    r.pump = new Pump(sink).start();
    const listener = this.listeners.get(d.node);
    r.untap = listener.addTap((frame) => r.pump?.push(frame));
  }

  _stationName(d) {
    const s = this.station() || {};
    const club = this.branding?.current;
    return club ? [club.name, s.callsign].filter(Boolean).join(' - ') : [s.callsign, `AllStar node ${d.node}`].filter(Boolean).join(' - ');
  }

  // ------------------------------------------------------------ Icecast (Broadcastify)

  async _startIcecast(d, r, password) {
    if (this.tools.lame === false) throw Object.assign(new Error('lame (the MP3 encoder) is not installed: sudo apt install lame'), { needs: 'lame' });
    this._status(d.id, { state: 'starting', message: `Connecting to ${d.host}`, needs: null });
    const sock = await icecastConnect({
      host: d.host,
      port: d.port,
      tls: d.tls,
      mount: d.mount,
      user: d.user,
      password,
      name: d.name || this._stationName(d),
      description: d.description || this._stationName(d),
      public: d.public,
      bitrate: d.bitrate,
      sampleRate: d.sampleRate,
      userAgent: `allstarVCR/${this.cfg.version}`,
    });
    if (r.stopped) return sock.destroy();
    r.sock = sock;
    const kHz = (d.sampleRate / 1000).toString();
    const enc = spawn(this.lameBin, ['--quiet', '-r', '-s', '8', '--signed', '--little-endian', '--bitwidth', '16', '-m', 'm', '--cbr', '-b', String(d.bitrate), '--resample', kHz, '-', '-'], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    r.enc = enc;
    let errText = '';
    enc.stderr.on('data', (c) => (errText = (errText + c).slice(-300)));
    enc.stdin.on('error', () => {});
    enc.on('error', (e) => this._retry(d, r, `Could not run lame (${e.message}).`));
    enc.on('exit', (code) => {
      if (r.enc === enc && !r.stopped) this._retry(d, r, `The MP3 encoder stopped (${code}${errText ? `: ${errText.trim()}` : ''}).`);
    });
    enc.stdout.on('data', (mp3) => {
      r.bytes += mp3.length;
      if (!sock.write(mp3) && sock.writableLength > 512 * 1024) this._retry(d, r, 'The connection to the server is too slow.');
    });
    sock.on('error', () => {});
    sock.on('close', () => {
      if (r.sock === sock && !r.stopped) this._retry(d, r, 'The server closed the stream.');
    });
    this._tap(d, r, (pcm) => {
      if (enc.stdin.writable && enc.stdin.writableLength < 1024 * 1024) enc.stdin.write(pcm);
    });
    r.attempt = 0;
    this._status(d.id, { state: 'live', message: `Streaming to ${d.host}${d.mount}` });
  }

  // ------------------------------------------------------------ RTMP (YouTube, Facebook, Twitch ...)

  _captionFile(d) {
    return path.join(this.dir, `${d.id}.caption.txt`);
  }

  /** Caption under the picture: station, then who is talking right now. Written atomically. */
  _writeCaption(d) {
    const ns = this.nodeStatus(d.node) || {};
    let now = '';
    if (ns.rxKeyed) now = 'Now: local';
    else {
      const k = (ns.connections || []).find((c) => c.keyed);
      if (k) now = `Now: ${[k.callsign, k.node].filter(Boolean).join(' ')}`;
    }
    const text = [this._stationName(d), now].filter(Boolean).join('   |   ').replace(/[^\x20-\x7e]/g, '');
    const f = this._captionFile(d);
    const tmp = `${f}.tmp`;
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, f);
  }

  async _startRtmp(d, r, key) {
    if (this.tools.ffmpeg === false) throw Object.assign(new Error('Video streaming needs ffmpeg, which is not installed yet.'), { needs: 'ffmpeg' });
    const hls = d.kind === 'hls';
    const sceneVideo = hls || d.video === 'scene';
    const host = hls ? 'the TV playlist' : d.url.replace(/^rtmps?:\/\//, '').split('/')[0];
    this._status(d.id, { state: 'starting', message: hls ? 'Starting the TV picture' : `Connecting to ${host}`, needs: null });
    let display = null;
    if (sceneVideo) {
      if (!this.scene) throw Object.assign(new Error('The weather picture is not available.'), { needs: 'scene-browser' });
      r.sceneUser = d.id;
      display = await this.scene.acquire(d.id); // throws {needs} when Chrome/Xvfb are missing
    }
    // Picture: the stream's own, else the club's branded card, else the allstarVCR card.
    const clubCard = fs.existsSync(this._imageFile(d.id)) ? null : await this.branding?.cardFile(this.ffmpegBin).catch(() => null);
    const image = fs.existsSync(this._imageFile(d.id)) ? this._imageFile(d.id) : clubCard || this.defaultImage;
    const font = FONTS.find((f) => fs.existsSync(f));
    const club = this.branding?.current;
    // 1280x720 at 10 frames/s, a keyframe every 2 s, constant 1500 kbit/s: what YouTube expects (with
    // less it warns "not receiving enough video"; a still picture alone compresses to ~300 kbit/s, so
    // x264 pads it, which costs nothing). The picture is decoded ONCE and repeated from memory, and
    // x264 runs "ultrafast": about a quarter of the CPU of decoding it every frame, so a Raspberry Pi
    // Zero 2 W keeps up.
    const frame = 'scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2:color=0x09090b,format=yuv420p';
    const safePath = /^[A-Za-z0-9/._-]+$/.test(image);
    let vf = safePath || sceneVideo ? '' : frame;
    if (d.caption && font && !sceneVideo) {
      this._writeCaption(d);
      r.captionTimer = setInterval(() => {
        try {
          this._writeCaption(d);
        } catch {
          /* next time */
        }
      }, 1000);
      const esc = (p) => p.replace(/\\/g, '/').replace(/:/g, '\\:');
      vf += `${vf ? ',' : ''}drawbox=x=0:y=ih-64:w=iw:h=64:color=${club ? `0x${club.colors.page.slice(1)}` : '0x09090b'}@0.78:t=fill,drawtext=fontfile=${esc(font)}:textfile=${esc(this._captionFile(d))}:reload=1:fontcolor=${club ? `0x${club.colors.accent.slice(1)}` : '0xfbbf24'}:fontsize=30:x=28:y=h-46`;
    }
    const { width, height } = this.scene?.screenSize || { width: 1280, height: 720 };
    // The TV station's picture: 720p or 1080p, 15 or 30 frames a second, and the graphics chip when there is one.
    const out = { size: '720', fps: 15, kbps: 2500, hw: false, ...(this.output() || {}) };
    const fps = sceneVideo ? out.fps : 10;
    const hw = sceneVideo && out.hw ? (await this.checkHw()).kind : null;
    r.encoder = hw || 'cpu';
    const video = sceneVideo
      ? [...(hw === 'vaapi' ? ['-vaapi_device', '/dev/dri/renderD128'] : []), '-f', 'x11grab', '-framerate', String(fps), '-video_size', `${width}x${height}`, '-draw_mouse', '0', '-i', `${display}.0`]
      : safePath
      ? ['-re', '-f', 'lavfi', '-i', `movie=${image},${frame},loop=loop=-1:size=1:start=0,fps=10`]
      : ['-re', '-loop', '1', '-framerate', '10', '-i', image];
    const target = hls ? path.join(this.hlsDir, d.id, 'index.m3u8') : `${d.url}/${key}`;
    if (hls) {
      fs.rmSync(path.join(this.hlsDir, d.id), { recursive: true, force: true });
      fs.mkdirSync(path.join(this.hlsDir, d.id), { recursive: true });
    }
    // Keyframe every 2 s; a TV on the home network gets a little less than YouTube.
    const kb = hls ? Math.round(out.kbps * 0.75) : out.kbps;
    const rate = ['-b:v', `${kb}k`, '-maxrate', `${kb}k`, '-bufsize', `${kb * 2}k`];
    const gop = ['-r', String(fps), '-g', String(fps * 2), '-keyint_min', String(fps * 2)];
    const videoEnc = !sceneVideo
      ? null
      : hw === 'vaapi'
      ? ['-vf', 'format=nv12,hwupload', '-c:v', 'h264_vaapi', '-bf', '0', ...gop, ...vaapiMode(this.hw?.mode || 'cbr', rate)]
      : hw === 'nvenc'
      ? ['-c:v', 'h264_nvenc', '-preset', 'p4', '-tune', 'll', '-rc', 'cbr', '-bf', '0', '-pix_fmt', 'yuv420p', ...gop, ...rate]
      : ['-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'zerolatency', '-pix_fmt', 'yuv420p', ...gop,
         ...(hls ? rate : [...rate, '-minrate', `${kb}k`, '-x264-params', 'nal-hrd=cbr:force-cfr=1'])];
    const stillEnc = ['-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'stillimage', '-r', '10', '-g', '20', '-keyint_min', '20',
         '-b:v', '1500k', '-minrate', '1500k', '-maxrate', '1500k', '-bufsize', '3000k', '-x264-params', 'nal-hrd=cbr:force-cfr=1'];
    // The Scene's audio: the node, plus a video's own sound (pipe 3) with the node turned down under it.
    const mix = sceneVideo
      ? ['-filter_complex', '[0:a]aresample=48000,aformat=channel_layouts=stereo[n];[2:a]asplit=2[k][c];[n][k]sidechaincompress=threshold=0.02:ratio=10:attack=20:release=400[d];[d][c]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[a]']
      : [];
    const outFmt = hls
      ? ['-f', 'hls', '-hls_time', '4', '-hls_list_size', '6', '-hls_flags', 'delete_segments+omit_endlist+independent_segments+program_date_time',
         // master.m3u8 names the codecs: Cast players (and some TVs) won't guess them from a bare playlist.
         '-master_pl_name', 'master.m3u8', '-hls_segment_filename', path.join(this.hlsDir, d.id, 'seg%d.ts')]
      : ['-f', 'flv'];
    const args = [
      '-hide_banner', '-loglevel', 'error', '-nostdin',
      '-thread_queue_size', '1024', '-f', 's16le', '-ar', String(SAMPLE_RATE), '-ac', '1', '-i', 'pipe:0',
      ...video,
      ...(sceneVideo ? ['-thread_queue_size', '1024', '-f', 's16le', '-ar', String(CLIP_RATE), '-ac', '2', '-i', 'pipe:3'] : []),
      ...mix,
      '-map', '1:v', '-map', sceneVideo ? '[a]' : '0:a',
      ...(vf ? ['-vf', vf] : []),
      ...(videoEnc || stillEnc),
      '-c:a', 'aac', '-b:a', '128k', '-ar', '44100', '-ac', '2',
      '-progress', 'pipe:1', '-stats_period', '5',
      ...outFmt, target,
    ];
    const enc = spawn(this.ffmpegBin, args, { stdio: sceneVideo ? ['pipe', 'pipe', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe'] });
    const clipIn = sceneVideo ? enc.stdio[3] : null;
    clipIn?.on('error', () => {});
    // Encoding speed (1.00x = real time). Below about 0.9x the node can't keep up and the site warns
    // of buffering: say so in the status.
    let progress = '';
    enc.stdout.on('data', (c) => {
      progress = (progress + c).slice(-2000);
      const m = /speed=\s*([\d.]+)x/g;
      let last = null;
      for (let x; (x = m.exec(progress)); ) last = Number(x[1]);
      if (last == null || r.enc !== enc) return;
      r.speed = last;
      if (r.state === 'live') {
        const slow = last < 0.9;
        const message = slow
          ? `${hls ? 'Producing the TV picture' : `Streaming to ${host}`}, but this node encodes the video at only ${last.toFixed(2)}x real time: viewers will see buffering`
          : hls ? 'TV picture is ready' : `Streaming to ${host}`;
        if (message !== r.message) this._status(d.id, { message });
      }
    });
    r.enc = enc;
    let errText = '';
    enc.stderr.on('data', (c) => (errText = (errText + c).slice(-1500)));
    enc.stdin.on('error', () => {});
    enc.on('error', (e) => this._retry(d, r, `Could not run ffmpeg (${e.message}).`));
    enc.on('exit', (code) => {
      if (r.enc !== enc || r.stopped) return;
      // The graphics chip refused to open the encoder: say why (in the log too), and let the processor
      // do it from the next try on, rather than failing every few seconds.
      if (hw && /opening encoder|initializing output stream|vaapi|nvenc|hwupload|libva/i.test(errText)) {
        const reason = hwError(errText);
        console.warn(`[stream] the graphics chip (${hw}) refused the stream: ${errText.trim().split('\n').slice(-6).join(' | ')}`);
        this.hw = { kind: null, why: `The graphics chip refused the stream (${reason.slice(0, 160)}), so the processor encodes it. Press Check to try the chip again.`, failed: true };
        this.emit('status');
        return this._retry(d, r, `The graphics chip could not encode this stream (${reason.slice(0, 120)}); switching to the processor.`);
      }
      const why = errText.replace(new RegExp((key || '\u0000').replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'), '<key>').trim().split('\n').pop() || `exit ${code}`;
      // The server took the connection, then refused the stream (YouTube: "Input/output error").
      const refused = /input\/output error|401|403|unauthorized|forbidden|invalid.*key/i.test(why) && !/connection refused|timed out|resolve|network is unreachable/i.test(errText);
      const msg = hls ? `The TV picture stopped: ${why.slice(0, 160)}.` : refused
        ? `${PRESETS[d.preset]?.label || 'The server'} refused the stream (${why.slice(0, 80)}). Check the stream key${d.preset === 'youtube' ? ', and that live streaming is enabled on the channel: the first time, YouTube makes you wait up to 24 hours' : ''}.`
        : `The video stream stopped: ${why.slice(0, 160)}.`;
      this._retry(d, r, msg, { auth: refused && !hls });
    });
    this._tap(d, r, (pcm) => {
      r.bytes += pcm.length;
      if (enc.stdin.writable && enc.stdin.writableLength < 1024 * 1024) enc.stdin.write(pcm);
      // The same length of time of video sound: 8 kHz mono 16-bit -> 48 kHz stereo is 12 times the bytes.
      if (clipIn?.writable && clipIn.writableLength < 2 * 1024 * 1024) clipIn.write(this._clipSound(d, r, pcm.length * 12));
    });
    // ffmpeg doesn't say when the server accepted the stream: if it is still running after a few
    // seconds, the server took it.
    await new Promise((res) => setTimeout(res, 6000));
    if (r.enc === enc && !r.stopped && enc.exitCode === null) {
      r.attempt = 0;
      this._status(d.id, { state: 'live', message: hls ? 'TV picture is ready' : `Streaming to ${host}` });
    }
  }

  // ------------------------------------------------------------ TV station: video sound, picture size

  /** A video with "play its sound" went on the air (or stopped: file null). `offset`: seconds in. */
  playClip(file, offset = 0) {
    this.clip = file ? { key: `${file}@${Date.now()}`, file, offset: Math.max(0, Number(offset) || 0), at: Date.now() } : null;
  }
  /** The video sound for one stream, `n` bytes at 48 kHz stereo; turned down while a station talks. */
  _clipSound(d, r, n) {
    const c = this.clip;
    if ((c?.key || null) !== (r.clipKey || null)) {
      r.clip?.stop();
      r.clip = c ? new ClipReader(this.ffmpegBin, c.file, c.offset + (Date.now() - c.at) / 1000) : null;
      r.clipKey = c?.key || null;
    }
    if (!r.clip) return Buffer.alloc(n);
    const buf = r.clip.read(n);
    const ns = this.nodeStatus(d.node) || {};
    const talking = ns.rxKeyed || (ns.connections || []).some((x) => x.keyed);
    return talking ? gain(buf, 0.25) : buf;
  }

  /** Streams that show the Scene start again (a new picture size or frame rate). */
  async restartScene() {
    const ids = this.defs.filter((d) => d.on && (d.kind === 'hls' || d.video === 'scene')).map((d) => d.id);
    for (const id of ids) await this._halt(id);
    this.scene?.close();
    for (const id of ids) this._launch(this.find(id));
    return ids.length;
  }

  /**
   * Is there a graphics chip ffmpeg can encode with? Intel and AMD through VA-API, NVIDIA through
   * NVENC; tried with a short test encode. Remembered until asked again (force).
   */
  async checkHw(force = false) {
    if (this.hw && !force) return this.hw;
    const test = (args) =>
      new Promise((resolve) =>
        execFile(this.ffmpegBin, ['-hide_banner', '-loglevel', 'error', ...args], { timeout: 30000 }, (e, out, err) => resolve(e ? hwError(err || e.message) : '')));
    // The same picture and settings the stream uses (size, frames, keyframes, bitrate): a chip can open
    // fine with its defaults and still refuse a constant bitrate. Each driver takes some of these modes.
    const o = { size: '720', fps: 15, kbps: 2500, ...(this.output() || {}) };
    const { width, height } = o.size === '1080' ? { width: 1920, height: 1080 } : { width: 1280, height: 720 };
    const src = ['-f', 'lavfi', '-i', `testsrc2=size=${width}x${height}:rate=${o.fps}:duration=2`];
    const rate = hwRate(o.kbps);
    const gop = ['-g', String(o.fps * 2), '-bf', '0'];
    const dev = '/dev/dri/renderD128';
    let why = '';
    if (fs.existsSync(dev)) {
      try {
        fs.accessSync(dev, fs.constants.R_OK | fs.constants.W_OK);
      } catch {
        return (this.hw = { kind: null, why: 'There is a graphics chip, but allstarVCR is not allowed to use it yet', access: true });
      }
      for (const mode of VAAPI_MODES) {
        const err = await test(['-vaapi_device', dev, ...src, '-vf', 'format=nv12,hwupload', '-c:v', 'h264_vaapi', ...gop, ...vaapiMode(mode, rate), '-f', 'null', '-']);
        if (!err) return (this.hw = { kind: 'vaapi', mode, why: `Intel or AMD graphics (VA-API${mode === 'cbr' ? '' : `, ${VAAPI_LABEL[mode]}`})` });
        why = `The graphics chip did not take the stream's settings: ${err.slice(0, 200)}`;
      }
    }
    if (fs.existsSync('/dev/nvidia0')) {
      const err = await test([...src, '-c:v', 'h264_nvenc', '-preset', 'p4', '-tune', 'll', '-rc', 'cbr', ...gop, ...rate, '-pix_fmt', 'yuv420p', '-f', 'null', '-']);
      if (!err) return (this.hw = { kind: 'nvenc', why: 'NVIDIA graphics (NVENC)' });
      why = `The NVIDIA card did not encode: ${err.slice(0, 200)}`;
    }
    return (this.hw = { kind: null, why: why || 'No graphics chip found that can encode video: the processor does it' });
  }

  close() {
    for (const id of [...this.run.keys()]) this._halt(id);
  }
}

module.exports = { Streamer, Pump, icecastConnect, PRESETS, BITRATES, SAMPLE_RATES, vaapiMode, hwError, VAAPI_MODES };

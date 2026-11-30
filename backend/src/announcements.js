'use strict';
/**
 * Announcement library: recorded, imported or text-to-speech audio that the node plays on the air
 * (station IDs, net reminders, club bulletins), by hand or from a schedule.
 *
 * Every announcement, whatever it came from, is stored the same way: an 8 kHz, 16-bit mono PCM
 * WAV in DATA_DIR/announcements/<id>.wav. Asterisk plays that format natively (app_rpt is given the
 * path without the extension), and browsers can preview it. sox does the conversion:
 *  - band-limits to 300-3000 Hz (what a radio passes anyway), so nothing is wasted on deviation
 *  - a gentle compressor evens out loud and soft words
 *  - peak-normalizes to -3 dBFS, so every announcement is equally loud and never over-deviates
 *  - trims dead air at the ends and adds a short lead-in, so the first syllable isn't lost while
 *    the transmitter keys up
 *
 * Text to speech uses Piper (from ASL3's own asl3-tts package, which also brings sox). Extra voices
 * are downloaded into DATA_DIR/voices from the Piper voice collection, checked against a pinned
 * checksum.
 *
 * Playback: "local" = rpt localplay (this node's transmitter only); "global" = rpt playback (also
 * sent to every node linked to it). Before playing, it waits for the channel to be quiet.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');
const { EventEmitter } = require('events');
const { HttpError } = require('./validate');

const bad = (m) => new HttpError(400, m);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const MAX_SECONDS = 600; // longest announcement kept (10 minutes)
const MAX_TEXT = 4000;

// sox effects shared by every input (see the header comment).
const EFFECTS = [
  'silence', '1', '0.05', '-50d', 'reverse', 'silence', '1', '0.05', '-50d', 'reverse',
  'highpass', '300', 'lowpass', '3000',
  'compand', '0.01,0.15', '6:-70,-60,-40,-26,-20,-14,0,-8', '-3', '-90', '0.05',
  'rate', '8000',
  'gain', '-n', '-3',
  'pad', '0.4', '0.3',
];

// Input formats: WAV/OGG/FLAC/MP3 have headers sox recognizes; raw mu-law and GSM need to be named.
const RAW_TYPES = { ulaw: ['-t', 'ul', '-r', '8000', '-c', '1'], ul: ['-t', 'ul', '-r', '8000', '-c', '1'], gsm: ['-t', 'gsm', '-r', '8000', '-c', '1'] };

/**
 * Voices offered for download: the whole Piper voice collection (piper-voices.json, generated from
 * its voices.json), pinned to one revision so the checksums hold. en_US-amy-low comes with
 * asl3-tts. Multi-speaker models list their speakers (Piper's --speaker is the index).
 */
const CATALOG = require('./piper-voices.json');
const VOICE_BASE = `https://huggingface.co/rhasspy/piper-voices/resolve/${CATALOG.revision}`;
const VOICE_ID = /^[a-z]{2,3}_[A-Z]{2}-[a-z0-9_]+-(x_low|low|medium|high)$/;
const VOICES = CATALOG.voices.filter((v) => VOICE_ID.test(v.id)).map((v) => (v.id === 'en_US-amy-low' ? { ...v, bundled: true } : v));
const PREVIEW_MAX = 300;
/** The catalog's languages ({ code: 'en', name: 'English', voices }), English first. */
const LANGUAGES = (() => {
  const m = new Map();
  for (const v of VOICES) {
    const code = v.lang.split('_')[0];
    const cur = m.get(code) || { code, name: v.language.split(' (')[0], voices: 0 };
    cur.voices++;
    m.set(code, cur);
  }
  return [...m.values()].sort((a, b) => (a.code === 'en' ? -1 : b.code === 'en' ? 1 : a.name.localeCompare(b.name)));
})();
const SAMPLES_URL = 'https://rhasspy.github.io/piper-samples/';

// Folders where asl3-tts keeps its voices (the bundled one, and voices added by hand for asl-tts).
const SYSTEM_VOICE_DIRS = ['/var/lib/piper-tts', '/usr/lib/piper-tts/voices'];

/**
 * Ready-made scripts. {CALL}, {NODE}, {NET}, {DAY}, {TIME}, {CLUB} are filled in on the page before
 * rendering, so each one reads as a complete announcement.
 */
const SCRIPTS = [
  {
    id: 'station-id',
    title: 'Station ID',
    text: 'This is {CALL}, AllStar node {NODE}.',
  },
  {
    id: 'hub-welcome',
    title: 'Welcome to the hub',
    text:
      'Welcome to the {CLUB} AllStar hub, node {NODE}, sponsored by {CALL}. ' +
      'All licensed amateurs are welcome. Please pause a few seconds between transmissions so others can break in, ' +
      'and identify with your call sign. Thank you for joining us, and enjoy the conversation.',
  },
  {
    id: 'net-soon',
    title: 'Net starts in 15 minutes',
    text:
      'Attention all stations. The {NET} begins in fifteen minutes, right here on node {NODE}. ' +
      'Check-ins are welcome from all licensed amateurs, and short-time or mobile stations will be taken first. ' +
      'Please keep the channel clear for the net. This is {CALL}.',
  },
  {
    id: 'net-weekly',
    title: 'Weekly net reminder',
    text:
      'This is a reminder that the {NET} meets every {DAY} at {TIME} on AllStar node {NODE}. ' +
      'Everyone is invited to check in, whether you have news to share or just want to say hello. ' +
      'We hope to hear you there. This is {CALL}.',
  },
  {
    id: 'pause',
    title: 'Please pause between transmissions',
    text:
      'A reminder to all stations using this system. Please leave a pause of two to three seconds after the courtesy tone before you transmit. ' +
      'That pause lets stations with emergency or priority traffic break in, and it gives every linked node time to catch up. ' +
      'Thank you for your cooperation. This is {CALL}, node {NODE}.',
  },
  {
    id: 'weather-net',
    title: 'Weather net activation',
    text:
      'Attention all stations. Severe weather is possible in our area. ' +
      'The {NET} is now active on node {NODE}. Trained spotters, please check in with your location and conditions. ' +
      'Please keep this channel clear for weather traffic until the net is closed. This is {CALL}.',
  },
  {
    id: 'club-meeting',
    title: 'Club meeting reminder',
    text:
      'The {CLUB} will hold its monthly meeting this {DAY} at {TIME}. Visitors and new hams are always welcome. ' +
      'Talk-in will be on this node, {NODE}. We look forward to seeing you. This is {CALL}.',
  },
  {
    id: 'drill',
    title: 'Emergency communications drill',
    text:
      'This is a drill. This is a drill. The {CLUB} is conducting an emergency communications exercise on node {NODE}. ' +
      'No actual emergency exists. Participating stations, please stand by for net control. ' +
      'Again, this is only a drill. This is {CALL}.',
  },
  {
    id: 'thanks',
    title: 'End of net / thank you',
    text:
      'This concludes the {NET}. Thank you to everyone who checked in tonight, and to our net control station. ' +
      'The system is now returned to normal use. Seventy-three from {CALL} and node {NODE}.',
  },
];

const run = (bin, args, { input, timeout = 120e3 } = {}) =>
  new Promise((resolve, reject) => {
    const child = execFile(bin, args, { timeout, maxBuffer: 4 << 20 }, (err, stdout, stderr) => {
      if (err) {
        const msg = (String(stderr || '').trim().split('\n').pop() || err.message).slice(0, 300);
        return reject(Object.assign(new Error(msg), { code: err.code }));
      }
      resolve({ stdout: String(stdout), stderr: String(stderr) });
    });
    if (input !== undefined) child.stdin.end(input);
  });

const exists = (p) => {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

/** Seconds of audio in a 16-bit mono 8 kHz WAV written by sox (data chunk size / 16000). */
function wavSeconds(file) {
  const buf = Buffer.alloc(256);
  const fd = fs.openSync(file, 'r');
  try {
    fs.readSync(fd, buf, 0, 256, 0);
  } finally {
    fs.closeSync(fd);
  }
  if (buf.toString('ascii', 0, 4) !== 'RIFF') return 0;
  let p = 12;
  let rate = 8000;
  let bytesPer = 2;
  while (p + 8 <= buf.length) {
    const id = buf.toString('ascii', p, p + 4);
    const len = buf.readUInt32LE(p + 4);
    if (id === 'fmt ') {
      rate = buf.readUInt32LE(p + 12) || rate;
      bytesPer = buf.readUInt16LE(p + 20) || bytesPer;
    }
    if (id === 'data') return Math.round(((Math.min(len, fs.statSync(file).size - p - 8)) / (rate * bytesPer)) * 10) / 10;
    p += 8 + len + (len & 1);
  }
  return 0;
}

/** What kind of audio a buffer holds, from its first bytes (or the file extension for raw formats). */
function sniff(buf, ext = '') {
  const e = String(ext).toLowerCase().split('.').pop();
  const head = buf.subarray(0, 12);
  if (head.toString('ascii', 0, 4) === 'RIFF' && head.toString('ascii', 8, 12) === 'WAVE') return 'wav';
  if (head.toString('ascii', 0, 4) === 'OggS') return 'ogg';
  if (head.toString('ascii', 0, 4) === 'fLaC') return 'flac';
  if (head.toString('ascii', 0, 3) === 'ID3' || (head[0] === 0xff && (head[1] & 0xe0) === 0xe0)) return 'mp3';
  if (RAW_TYPES[e]) return e === 'ul' ? 'ulaw' : e;
  return null;
}

/** Fills a script's {FIELDS}; unknown or empty fields are left for the operator to see. */
function fillScript(text, fields = {}) {
  return String(text).replace(/\{([A-Z]+)\}/g, (m, k) => (fields[k] ? String(fields[k]) : m));
}

/** Text suitable for speech: no control characters, call signs spelled out so Piper reads them. */
function speakable(text) {
  // eslint-disable-next-line no-control-regex
  let s = String(text ?? '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]+/g, ' ').replace(/\r/g, '').trim();
  if (!s) throw bad('Type something for the announcement to say');
  if (s.length > MAX_TEXT) throw bad(`That text is too long (${s.length} characters; the most is ${MAX_TEXT})`);
  if (/\{[A-Z]+\}/.test(s)) throw bad(`Fill in ${s.match(/\{[A-Z]+\}/)[0]} first`);
  const spell = (w) => w.split('').join(' ');
  // Call signs are read letter by letter ("K O 4 D D G"), node numbers digit by digit.
  s = s.replace(/\b(?:[A-Z]{1,2}|\d[A-Z]|[A-Z]\d)\d[A-Z]{1,4}\b/g, spell);
  s = s.replace(/\b(nodes?\s+)(\d{3,7})\b/gi, (m, pre, n) => pre + spell(n));
  return s;
}

class Announcements extends EventEmitter {
  /**
   * ami: AMI client (command); statusOf(node): live node status; isLocal(node): one of this
   * station's nodes; prefs(): Settings page values ({ announce: { quietSec, maxWaitMin } }).
   */
  constructor({ store, cfg, ami, statusOf, isLocal, prefs }) {
    super();
    Object.assign(this, { store, cfg, ami, statusOf, isLocal, prefs });
    this.dir = path.join(cfg.dataDir, 'announcements');
    this.voicesDir = path.join(cfg.dataDir, 'voices');
    this.tmpDir = path.join(this.dir, '.tmp');
    for (const d of [this.dir, this.voicesDir, this.tmpDir]) fs.mkdirSync(d, { recursive: true });
    this.soxBin = cfg.soxBin || 'sox';
    this.piperBin = cfg.piperBin || '/usr/bin/piper';
    this.ttsChain = Promise.resolve(); // one text-to-speech job at a time (Piper is heavy on a Pi)
    this.downloads = new Map(); // voice id -> { received, total, error }
    this.playing = new Map(); // local node -> { id, until } (one announcement at a time per node)
    this.waiting = new Map(); // local node -> count of plays waiting for the channel
    if (!Array.isArray(store.data.announcements)) store.data.announcements = [];
    this._cleanTmp();
  }

  get list() {
    return this.store.data.announcements;
  }

  find(id) {
    const a = this.list.find((x) => x.id === id);
    if (!a) throw new HttpError(404, 'Announcement not found');
    return a;
  }

  filePath(a) {
    return path.join(this.dir, `${a.id}.wav`);
  }

  _cleanTmp() {
    for (const f of fs.readdirSync(this.tmpDir)) fs.rmSync(path.join(this.tmpDir, f), { force: true });
  }

  _tmp(ext) {
    return path.join(this.tmpDir, `${crypto.randomBytes(6).toString('hex')}.${ext}`);
  }

  // ------------------------------------------------------------------ tools

  async soxInstalled() {
    try {
      await run(this.soxBin, ['--version'], { timeout: 5e3 });
      return true;
    } catch (e) {
      return e.code !== 'ENOENT';
    }
  }

  ttsInstalled() {
    return exists(this.piperBin);
  }

  /** espeak-ng data for Piper's phonemizer (asl3-tts puts it in /usr/share/espeak-ng-data). */
  _espeakArgs() {
    const d = this.cfg.espeakData || '/usr/share/espeak-ng-data';
    return fs.existsSync(d) ? ['--espeak_data', d] : [];
  }

  // ------------------------------------------------------------------ conversion

  /** Converts any supported input file into the stored format. Returns seconds of audio. */
  async convert(input, type, out) {
    const pre = RAW_TYPES[type] || [];
    try {
      await run(this.soxBin, ['-V1', ...pre, input, '-c', '1', '-b', '16', '-e', 'signed-integer', out, 'remix', '-', ...EFFECTS], { timeout: 180e3 });
    } catch (e) {
      if (e.code === 'ENOENT') throw new HttpError(503, 'sox is not installed on this node (sudo apt install sox)');
      if (type === 'mp3' && /no handler|mp3/i.test(e.message)) {
        throw bad('This node cannot read MP3 files (sudo apt install libsox-fmt-mp3), or import it from a browser, which converts it first');
      }
      throw bad(`That audio could not be converted: ${e.message}`);
    }
    const secs = wavSeconds(out);
    if (secs < 0.8) throw bad('That audio is silent or too short');
    if (secs > MAX_SECONDS + 1) throw bad(`Announcements can be up to ${MAX_SECONDS / 60} minutes long (that one is ${Math.round(secs / 60)} minutes)`);
    return secs;
  }

  _meta(b) {
    const title = String(b.title ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 80);
    const description = String(b.description ?? '').replace(/[\u0000-\u0009\u000b-\u001f\u007f]+/g, ' ').trim().slice(0, 300);
    return { title, description };
  }

  async _keep(tmpOut, secs, fields) {
    const id = crypto.randomBytes(8).toString('hex');
    const item = { id, ...fields, durationSec: secs, createdAt: new Date().toISOString() };
    fs.renameSync(tmpOut, path.join(this.dir, `${id}.wav`));
    this.list.unshift(item);
    this.store.save();
    this.emit('changed');
    return item;
  }

  /** A recording from the browser or an imported file. source: 'mic' | 'upload'. */
  async addAudio(buf, { title, description, source = 'upload', name = '' } = {}) {
    if (!Buffer.isBuffer(buf) || buf.length < 100) throw bad('No audio was received');
    const type = sniff(buf, String(name));
    if (!type) throw bad('Unsupported audio file (use WAV, MP3, OGG, FLAC, .ulaw or .gsm)');
    const meta = this._meta({ title, description });
    if (!meta.title) meta.title = String(name).replace(/\.[^.]+$/, '').slice(0, 80) || (source === 'mic' ? 'Recording' : 'Imported audio');
    const input = this._tmp(type === 'ulaw' ? 'ul' : type);
    const out = this._tmp('wav');
    try {
      fs.writeFileSync(input, buf);
      const secs = await this.convert(input, type, out);
      return await this._keep(out, secs, { ...meta, source: source === 'mic' ? 'mic' : 'upload', originalName: String(name).slice(0, 120) });
    } finally {
      fs.rmSync(input, { force: true });
      fs.rmSync(out, { force: true });
    }
  }

  /** Renders text with Piper and stores it. Queued: one at a time. */
  tts(req = {}) {
    return this._queue(() => this._tts(req));
  }

  /** A short sample of a voice, not stored: resolves to the WAV bytes. */
  async preview(req = {}) {
    const text = String(req.text ?? '').trim() || 'This is a test of the announcement voice.';
    if (text.length > PREVIEW_MAX) throw bad(`A sample can be up to ${PREVIEW_MAX} characters`);
    return this._queue(async () => {
      const out = this._tmp('wav');
      let raw;
      try {
        raw = await this._render({ ...req, text });
        await this.convert(raw, 'wav', out);
        return fs.readFileSync(out);
      } finally {
        if (raw) fs.rmSync(raw, { force: true });
        fs.rmSync(out, { force: true });
      }
    });
  }

  _queue(fn) {
    const job = this.ttsChain.then(fn);
    this.ttsChain = job.catch(() => {});
    return job;
  }

  /** Checks a text-to-speech request; returns { said, model, voice, speaker, rate }. */
  _ttsArgs({ text, voice, speaker, speed }) {
    if (!this.ttsInstalled()) throw new HttpError(409, 'Text to speech is not installed yet');
    const said = speakable(text);
    voice = String(voice || 'en_US-amy-low');
    const model = this.voicePath(voice);
    if (!model) throw bad('That voice is not installed');
    const rate = Number(speed) || 1;
    if (rate < 0.7 || rate > 1.3) throw bad('Speed must be between 0.7 and 1.3');
    const count = VOICES.find((v) => v.id === voice)?.speakers?.length || 0;
    let spk = null;
    if (count) {
      spk = Number(speaker ?? 0);
      if (!Number.isInteger(spk) || spk < 0 || spk >= count) throw bad(`Speaker must be 0 to ${count - 1} for this voice`);
    }
    return { said, model, voice, speaker: spk, rate };
  }

  /** Runs Piper; resolves to the path of its raw WAV (the caller deletes it). */
  async _render(req) {
    const { said, model, speaker, rate } = this._ttsArgs(req);
    const raw = this._tmp('wav');
    try {
      // length_scale > 1 is slower speech, so it's the inverse of "speed".
      const args = ['--quiet', '--model', model, '--output_file', raw, '--length_scale', (1 / rate).toFixed(2), '--sentence_silence', '0.35'];
      if (speaker !== null) args.push('--speaker', String(speaker));
      await run(this.piperBin, [...args, ...this._espeakArgs()], { input: said, timeout: 10 * 60e3 });
      return raw;
    } catch (e) {
      fs.rmSync(raw, { force: true });
      throw new HttpError(500, `Text to speech failed: ${e.message}`);
    }
  }

  async _tts(req) {
    const { said, voice, speaker, rate } = this._ttsArgs(req);
    const meta = this._meta(req);
    if (!meta.title) meta.title = said.slice(0, 50);
    const out = this._tmp('wav');
    let raw;
    try {
      raw = await this._render(req);
      const secs = await this.convert(raw, 'wav', out);
      const extra = speaker !== null ? { speaker, speakerName: VOICES.find((v) => v.id === voice).speakers[speaker] } : {};
      return await this._keep(out, secs, { ...meta, source: 'tts', voice, ...extra, text: String(req.text).trim().slice(0, MAX_TEXT), speed: rate });
    } finally {
      if (raw) fs.rmSync(raw, { force: true });
      fs.rmSync(out, { force: true });
    }
  }

  // ------------------------------------------------------------------ voices

  /** The .onnx file for a voice id, from this app's voices or asl3-tts's, or null. */
  voicePath(id) {
    if (!VOICE_ID.test(String(id))) return null;
    for (const d of [this.voicesDir, ...(this.cfg.systemVoiceDirs || SYSTEM_VOICE_DIRS)]) {
      const p = path.join(d, `${id}.onnx`);
      if (fs.existsSync(p) && fs.existsSync(`${p}.json`)) return p;
    }
    return null;
  }

  voices() {
    const known = VOICES.map((v) => ({
      id: v.id,
      label: v.label,
      lang: v.lang,
      language: v.language,
      quality: v.quality,
      gender: v.gender || '',
      speakers: v.speakers || null,
      sizeMB: v.mb,
      installed: Boolean(this.voicePath(v.id)),
      removable: fs.existsSync(path.join(this.voicesDir, `${v.id}.onnx`)),
      download: this.downloads.get(v.id) || null,
    }));
    // Voices added by hand (for asl-tts) show up too.
    const extra = [];
    for (const d of [this.voicesDir, ...(this.cfg.systemVoiceDirs || SYSTEM_VOICE_DIRS)]) {
      let files = [];
      try {
        files = fs.readdirSync(d);
      } catch {
        continue;
      }
      for (const f of files) {
        const id = f.replace(/\.onnx$/, '');
        if (f.endsWith('.onnx') && !known.some((k) => k.id === id) && !extra.some((k) => k.id === id) && this.voicePath(id)) {
          extra.push({ id, label: id, lang: id.split('-')[0], language: 'Added by hand', quality: '', gender: '', speakers: null, sizeMB: null, installed: true, removable: false, download: null });
        }
      }
    }
    const all = [...known, ...extra].map((v) => ({ ...v, family: v.lang.split('_')[0] }));
    return { installed: this.ttsInstalled(), samplesUrl: SAMPLES_URL, languages: this.languages, allLanguages: LANGUAGES, voices: all };
  }

  /** Languages whose voices are offered (Settings): family codes like 'en'; English by default. */
  get languages() {
    const saved = this.store.data.settings?.ttsLanguages;
    const ok = Array.isArray(saved) ? saved.filter((c) => LANGUAGES.some((l) => l.code === c)) : [];
    return ok.length ? ok : ['en'];
  }

  setLanguages(list) {
    const codes = [...new Set((Array.isArray(list) ? list : []).map(String))];
    const unknown = codes.filter((c) => !LANGUAGES.some((l) => l.code === c));
    if (unknown.length) throw bad(`Unknown language: ${unknown.join(', ')}`);
    if (!codes.length) throw bad('Pick at least one language');
    this.store.data.settings = this.store.data.settings || {};
    this.store.data.settings.ttsLanguages = codes;
    this.store.save();
    this.emit('voices');
    return this.languages;
  }

  /** Downloads a voice in the background (progress shows in voices()). */
  installVoice(id) {
    const v = VOICES.find((x) => x.id === id);
    if (!v) throw bad('Unknown voice');
    if (this.voicePath(id)) return { ok: true, already: true };
    if (this.downloads.get(id) && !this.downloads.get(id).error) return { ok: true, started: false };
    if ([...this.downloads.values()].some((d) => !d.error)) throw new HttpError(409, 'Another voice is downloading; try again when it finishes');
    const state = { received: 0, total: v.mb * 1e6, error: null };
    this.downloads.set(id, state);
    this._download(v, state)
      .then(() => this.downloads.delete(id))
      .catch((e) => (state.error = e.message))
      .finally(() => this.emit('voices'));
    this.emit('voices');
    return { ok: true, started: true };
  }

  async _download(v, state) {
    const base = path.join(this.voicesDir, v.id);
    const fetchTo = async (url, file, sha256) => {
      const res = await (this.cfg.fetch || fetch)(url, { redirect: 'follow' });
      if (!res.ok) throw new Error(`Download failed (${res.status})`);
      const total = Number(res.headers.get('content-length')) || 0;
      if (sha256 && total) state.total = total;
      const hash = crypto.createHash('sha256');
      const tmp = `${file}.part`;
      const fd = fs.openSync(tmp, 'w');
      try {
        for await (const chunk of res.body) {
          hash.update(chunk);
          fs.writeSync(fd, chunk);
          if (sha256) {
            state.received += chunk.length;
            if (state.received - (state.lastEmit || 0) > 2e6) {
              state.lastEmit = state.received;
              this.emit('voices');
            }
          }
        }
      } finally {
        fs.closeSync(fd);
      }
      if (sha256 && hash.digest('hex') !== sha256) {
        fs.rmSync(tmp, { force: true });
        throw new Error('The downloaded voice was damaged (checksum mismatch); try again');
      }
      fs.renameSync(tmp, file);
    };
    try {
      await fetchTo(`${VOICE_BASE}/${v.path}/${v.id}.onnx.json`, `${base}.onnx.json`);
      await fetchTo(`${VOICE_BASE}/${v.path}/${v.id}.onnx`, `${base}.onnx`, v.sha256);
    } catch (e) {
      for (const f of [`${base}.onnx`, `${base}.onnx.json`, `${base}.onnx.part`, `${base}.onnx.json.part`]) fs.rmSync(f, { force: true });
      throw e;
    }
  }

  removeVoice(id) {
    if (!VOICES.some((x) => x.id === id)) throw bad('Unknown voice');
    for (const f of [`${id}.onnx`, `${id}.onnx.json`]) fs.rmSync(path.join(this.voicesDir, f), { force: true });
    this.emit('voices');
    return { ok: true };
  }

  // ------------------------------------------------------------------ library

  update(id, b = {}) {
    const a = this.find(id);
    const meta = this._meta({ title: b.title ?? a.title, description: b.description ?? a.description });
    if (!meta.title) throw bad('Give the announcement a title');
    Object.assign(a, meta, { updatedAt: new Date().toISOString() });
    this.store.save();
    this.emit('changed');
    return a;
  }

  remove(id) {
    const a = this.find(id);
    const used = (this.store.data.announceSchedules || []).filter((s) => s.announcementId === id);
    if (used.length) throw new HttpError(409, `"${a.title}" is used by ${used.length === 1 ? 'the schedule' : 'the schedules'} ${used.map((s) => `"${s.label}"`).join(', ')}; delete or change ${used.length === 1 ? 'it' : 'them'} first`);
    this.list.splice(this.list.indexOf(a), 1);
    fs.rmSync(this.filePath(a), { force: true });
    this.store.save();
    this.emit('changed');
    return a;
  }

  // ------------------------------------------------------------------ on the air

  /** True while anything is on the channel: the node's receiver, its transmitter, or a linked node. */
  busy(node) {
    const st = this.statusOf(node);
    if (!st) return false;
    return Boolean(st.rxKeyed || st.txKeyed || (st.connections || []).some((c) => c.keyed));
  }

  /**
   * Waits until node has been quiet for quietSec in a row. Resolves true, or false if it stayed
   * busy for maxWaitSec. The courtesy tone and hang time show as "transmitting", so this waits
   * those out too.
   */
  async waitForQuiet(node, quietSec, maxWaitSec, stepMs = 1000) {
    const until = Date.now() + maxWaitSec * 1000;
    let quietSince = this.busy(node) ? null : Date.now();
    for (;;) {
      if (quietSince !== null && Date.now() - quietSince >= quietSec * 1000) return true;
      if (Date.now() >= until) return false;
      await sleep(stepMs);
      if (this.busy(node)) quietSince = null;
      else if (quietSince === null) quietSince = Date.now();
    }
  }

  /**
   * Plays announcement `id` on local `node`. mode 'local' (this node only) or 'global' (also every
   * linked node). wait: wait for the channel to be quiet first (schedules; the Test Play button
   * plays right away unless asked). Resolves { ok, skipped?, message }.
   */
  async play(id, node, { mode = 'local', wait = false } = {}) {
    const a = this.find(id);
    node = String(node);
    if (!this.isLocal(node)) throw bad(`Node ${node} is not one of this station's nodes`);
    if (!['local', 'global'].includes(mode)) throw bad('Playback must be local or global');
    const file = this.filePath(a);
    if (!fs.existsSync(file)) throw new HttpError(404, 'The audio file for this announcement is missing');
    const cur = this.playing.get(node);
    if (cur && cur.until > Date.now() && !wait) throw new HttpError(409, 'Another announcement is playing on that node');
    if (!this.ami?.connected) throw new HttpError(503, 'Not connected to Asterisk');

    let waited = 0;
    if (wait) {
      const { quietSec, maxWaitMin } = this.prefs().announce;
      const started = Date.now();
      this.waiting.set(node, (this.waiting.get(node) || 0) + 1);
      try {
        // Wait out an announcement already playing here, then for the channel to be quiet.
        while ((this.playing.get(node)?.until || 0) > Date.now()) {
          if (Date.now() - started > maxWaitMin * 60e3) break;
          await sleep(500);
        }
        const left = Math.max(0, maxWaitMin * 60 - (Date.now() - started) / 1000);
        const quiet = left > 0 && (await this.waitForQuiet(node, quietSec, left));
        waited = Math.round((Date.now() - started) / 1000);
        if (!quiet) return { ok: false, skipped: true, message: `Skipped: the channel was busy for ${maxWaitMin} minute${maxWaitMin === 1 ? '' : 's'}` };
      } finally {
        const n = (this.waiting.get(node) || 1) - 1;
        if (n) this.waiting.set(node, n);
        else this.waiting.delete(node);
      }
    }
    const target = file.replace(/\.wav$/, '');
    const cmd = `rpt ${mode === 'global' ? 'playback' : 'localplay'} ${node} ${target}`;
    const out = String(await this.ami.command(cmd)).trim();
    if (/no such|unknown|not found|invalid/i.test(out)) throw new HttpError(500, `Asterisk refused it: ${out.slice(0, 200)}`);
    this.playing.set(node, { id: a.id, until: Date.now() + (a.durationSec + 2) * 1000 });
    a.lastPlayedAt = new Date().toISOString();
    this.store.save();
    const where = mode === 'global' ? 'on node ' + node + ' and its links' : 'on node ' + node;
    return { ok: true, message: `Played "${a.title}" ${where}${waited > 2 ? ` after waiting ${waited}s for a quiet channel` : ''}`, seconds: a.durationSec };
  }
}

module.exports = { Announcements, VOICES, LANGUAGES, SCRIPTS, EFFECTS, sniff, speakable, fillScript, wavSeconds, MAX_SECONDS };

'use strict';
/**
 * Waveform summaries of finished recordings, for the Recordings page: a bar graph of loudness to
 * see where the talking is and jump to it, and the share of the recording that has any sound.
 *
 * The audio is decoded to PCM (MP3 with "lame --decode", which the recorder already needs; a
 * recording kept as WAV is read as is) and measured in 100 ms windows (RMS, dBFS), the same way
 * silence.js does. Each summary is cached in DATA_DIR/waveforms/<id>.json, made one recording at
 * a time in the background.
 *
 * Served only inside GET /api/recordings, behind the dashboard login like the audio itself.
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { EventEmitter } = require('events');

const VERSION = 1;
const BARS = 240;
const FLOOR_DB = -60; // bar height 0
const SOUND_DB = -48; // same threshold as silence.js
const SILENT_DB = -120;

const dbOf = (sum, n) => (sum ? 10 * Math.log10(sum / n / (32768 * 32768)) : SILENT_DB);

/**
 * Reads a WAV byte stream (header, then 16-bit PCM) and returns the level of each 100 ms window.
 * Works on a stream whose header has no sizes filled in (lame writing to stdout). Chunks may split
 * a sample or the header anywhere.
 */
function wavLevels(stream) {
  return new Promise((resolve, reject) => {
    const levels = [];
    let head = Buffer.alloc(0);
    let fmt = null; // { channels, win }
    let carry = null;
    let sum = 0;
    let n = 0;
    let ch = 0;
    let frameSum = 0;
    const pcm = (buf) => {
      if (carry) buf = Buffer.concat([carry, buf]);
      const even = buf.length & ~1;
      carry = even < buf.length ? buf.subarray(even) : null;
      for (let i = 0; i < even; i += 2) {
        // Several channels: one value per frame (their mean), so a window is still 100 ms.
        frameSum += buf.readInt16LE(i);
        if (++ch < fmt.channels) continue;
        const v = frameSum / fmt.channels;
        ch = 0;
        frameSum = 0;
        sum += v * v;
        if (++n === fmt.win) {
          levels.push(dbOf(sum, n));
          sum = 0;
          n = 0;
        }
      }
    };
    stream.on('data', (chunk) => {
      if (fmt) return pcm(chunk);
      head = Buffer.concat([head, chunk]);
      if (head.length < 12) return;
      if (head.toString('ascii', 0, 4) !== 'RIFF' || head.toString('ascii', 8, 12) !== 'WAVE') {
        stream.destroy?.();
        return reject(new Error('not a WAV stream'));
      }
      let off = 12;
      let f = null;
      while (off + 8 <= head.length) {
        const id = head.toString('ascii', off, off + 4);
        const size = head.readUInt32LE(off + 4);
        if (id === 'fmt ') {
          if (off + 8 + 16 > head.length) return; // wait for the rest of it
          f = { format: head.readUInt16LE(off + 8), channels: head.readUInt16LE(off + 10), rate: head.readUInt32LE(off + 12), bits: head.readUInt16LE(off + 22) };
        } else if (id === 'data') {
          if (!f || f.format !== 1 || f.bits !== 16 || !f.channels || !f.rate) {
            stream.destroy?.();
            return reject(new Error('not 16-bit PCM'));
          }
          fmt = { channels: f.channels, win: Math.max(1, Math.round(f.rate / 10)) };
          const rest = head.subarray(off + 8);
          head = null;
          return pcm(rest);
        }
        if (off + 8 + size > head.length) return; // chunk not complete yet
        off += 8 + size + (size % 2);
      }
      if (head.length > 1 << 16) {
        stream.destroy?.();
        reject(new Error('no audio data in the first 64 KB'));
      }
    });
    stream.on('error', reject);
    stream.on('end', () => {
      if (!fmt) return reject(new Error('no audio data')); // empty or cut-off file: not "0% sound"
      if (n) levels.push(dbOf(sum, n));
      resolve(levels);
    });
  });
}

/** Levels of a recording file: .wav read directly, anything else decoded with lame. */
function fileLevels(file, lameBin = 'lame') {
  if (/\.wav$/i.test(file)) return wavLevels(fs.createReadStream(file, { highWaterMark: 1 << 20 }));
  return new Promise((resolve, reject) => {
    const p = spawn(lameBin, ['--decode', '--quiet', file, '-'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    let out = null;
    let exited = null;
    const done = () => {
      if (!out || exited === null) return;
      if (exited !== 0) return reject(new Error(`lame exited ${exited}: ${err.trim().split('\n').pop() || ''}`));
      out.then(resolve, reject);
    };
    p.stderr.on('data', (d) => (err += d).length > 2000 && (err = err.slice(-2000)));
    p.on('error', reject);
    out = wavLevels(p.stdout);
    out.catch(() => p.kill());
    out.then(done, done);
    p.on('close', (code) => {
      exited = code ?? 1;
      done();
    });
  });
}

/** { v, soundPct, peakDb, durationSec, bars: [0..100] x BARS } from window levels. */
function summarize(levels) {
  const bars = [];
  const per = levels.length / BARS;
  for (let b = 0; b < BARS && levels.length; b++) {
    const from = Math.floor(b * per);
    const to = Math.max(Math.floor((b + 1) * per), from + 1);
    let max = SILENT_DB;
    for (let i = from; i < to && i < levels.length; i++) if (levels[i] > max) max = levels[i];
    bars.push(Math.round(Math.min(1, Math.max(0, (max - FLOOR_DB) / -FLOOR_DB)) * 100));
  }
  let loud = 0;
  let peak = SILENT_DB;
  for (const l of levels) {
    if (l > SOUND_DB) loud++;
    if (l > peak) peak = l; // a loop, not Math.max(...levels): 12 hours is ~430k windows
  }
  return {
    v: VERSION,
    soundPct: levels.length ? Math.round((loud / levels.length) * 1000) / 10 : 0,
    peakDb: Math.round(peak),
    durationSec: Math.round(levels.length / 10),
    bars,
  };
}

class Waveforms extends EventEmitter {
  /** recorder: find(id), filePath(rec); cfg: dataDir, lameBin */
  constructor({ cfg, recorder }) {
    super();
    this.cfg = cfg;
    this.recorder = recorder;
    this.dir = path.join(cfg.dataDir, 'waveforms');
    fs.mkdirSync(this.dir, { recursive: true });
    this.mem = new Map();
    this.pending = [];
    this.busy = false;
    this.failed = new Set(); // don't retry a file that can't be decoded until the next start
  }

  _file(id) {
    return path.join(this.dir, `${String(id).replace(/[^\w-]/g, '')}.json`);
  }

  /** The cached summary, or null if it hasn't been made (yet). */
  get(id) {
    if (this.mem.has(id)) return this.mem.get(id);
    try {
      const w = JSON.parse(fs.readFileSync(this._file(id), 'utf8'));
      if (w.v === VERSION) {
        this.mem.set(id, w);
        return w;
      }
    } catch {
      /* not made yet */
    }
    return null;
  }

  /** Makes the summary of a ready recording that has none yet (in the background). */
  queue(rec) {
    if (!rec || rec.status !== 'ready' || this.failed.has(rec.id) || this.pending.includes(rec.id) || this.get(rec.id)) return;
    this.pending.push(rec.id);
    this._next();
  }

  remove(id) {
    this.mem.delete(id);
    this.pending = this.pending.filter((x) => x !== id);
    fs.rmSync(this._file(id), { force: true });
  }

  async _next() {
    if (this.busy) return;
    this.busy = true;
    while (this.pending.length) {
      const id = this.pending.shift();
      const rec = this.recorder.find(id);
      const file = rec && rec.status === 'ready' ? this.recorder.filePath(rec) : null;
      if (!file || !fs.existsSync(file)) continue;
      try {
        const started = Date.now();
        const w = summarize(await fileLevels(file, this.cfg.lameBin));
        if (!this.recorder.find(id)) continue; // deleted while it was measured
        fs.writeFileSync(this._file(id), JSON.stringify(w));
        this.mem.set(id, w);
        console.log(`[wave] ${id}: ${w.soundPct}% sound, ${w.durationSec} s (${Date.now() - started} ms)`);
        this.emit('ready', id);
      } catch (e) {
        this.failed.add(id);
        console.warn(`[wave] ${id}: ${e.message}`);
      }
    }
    this.busy = false;
  }
}

module.exports = { Waveforms, wavLevels, fileLevels, summarize, BARS, VERSION };

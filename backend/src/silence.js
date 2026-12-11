'use strict';
/**
 * Removes dead air from a finished net recording (16-bit PCM WAV, as Asterisk's Record() writes it).
 *
 * A scheduled recording often starts well before anyone talks (the net is linked at the top of the
 * hour, check-ins start ten minutes later) and runs on after the net closes. This finds where the
 * audio really starts and ends and cuts the rest; in "gaps" mode (the default) it also shortens
 * every pause between transmissions longer than CUT_GAP_SEC to KEEP_SEC, so playback doesn't wait
 * through dead air. The talker timeline is shifted to match (mapTime).
 *
 *   mode 'edges': silence before the net and after it only
 *   mode 'gaps':  that, and every quiet stretch over CUT_GAP_SEC in between shortened to KEEP_SEC (default)
 *   mode 'off':   nothing removed
 *
 * "Sound" is a 100 ms window above THRESHOLD_DB (RMS, dBFS); bursts under MIN_RUN_SEC are clicks.
 * Sound separated by less than GAP_SEC belongs to one stretch of activity (for finding where the net starts and ends). A short stretch (under
 * ID_MAX_SEC of sound: a hub's ID, a courtesy tone) before the first real activity or after the last
 * is treated as silence too, so an ID played into a silent channel doesn't anchor the start. If
 * nothing qualifies as real activity, only plain silence at the very start and end is removed.
 */
const fs = require('fs');

const WIN_SEC = 0.1;
const THRESHOLD_DB = -48;
const MIN_RUN_SEC = 0.3;
const GAP_SEC = 60;
const CUT_GAP_SEC = 6; // a pause longer than this between transmissions is shortened
const KEEP_SEC = 2; // ...to this much quiet
const PAD_SEC = 1;
const ID_MAX_SEC = 15;
const MIN_SAVING_SEC = 20; // don't rewrite a file to save less than this
const MODES = ['edges', 'gaps', 'off'];

/** The PCM data chunk of a WAV file, or null if it isn't 16-bit PCM. */
function wavInfo(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const head = Buffer.alloc(4096);
    const n = fs.readSync(fd, head, 0, head.length, 0);
    if (n < 44 || head.toString('ascii', 0, 4) !== 'RIFF' || head.toString('ascii', 8, 12) !== 'WAVE') return null;
    let off = 12;
    let fmt = null;
    while (off + 8 <= n) {
      const id = head.toString('ascii', off, off + 4);
      const size = head.readUInt32LE(off + 4);
      if (id === 'fmt ') {
        fmt = { format: head.readUInt16LE(off + 8), channels: head.readUInt16LE(off + 10), rate: head.readUInt32LE(off + 12), bits: head.readUInt16LE(off + 22) };
      } else if (id === 'data') {
        if (!fmt || fmt.format !== 1 || fmt.bits !== 16) return null;
        const dataOffset = off + 8;
        // Record() may leave the size unset while writing; trust the file length.
        const dataBytes = Math.min(size || Infinity, fs.fstatSync(fd).size - dataOffset);
        const frame = 2 * fmt.channels;
        return { ...fmt, dataOffset, dataBytes: dataBytes - (dataBytes % frame), frame, bytesPerSec: fmt.rate * frame };
      }
      off += 8 + size + (size % 2);
    }
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

/** One flag per 100 ms window: 1 = sound. */
function soundWindows(file, info) {
  const winBytes = Math.max(info.frame, Math.round(info.bytesPerSec * WIN_SEC / info.frame) * info.frame);
  const count = Math.ceil(info.dataBytes / winBytes);
  const flags = new Uint8Array(count);
  const limit = Math.pow(10, THRESHOLD_DB / 20) * 32768;
  const limitSq = limit * limit;
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.alloc(winBytes * 256); // its own aligned memory (larger than the Buffer pool)
  try {
    let pos = 0;
    let w = 0;
    while (pos < info.dataBytes) {
      const want = Math.min(buf.length, info.dataBytes - pos);
      const n = fs.readSync(fd, buf, 0, want, info.dataOffset + pos);
      if (n <= 0) break;
      const samples = new Int16Array(buf.buffer, buf.byteOffset, n >> 1); // WAV is little-endian, as are Pis and PCs
      const per = winBytes >> 1;
      for (let o = 0; o < samples.length; o += per, w++) {
        const end = Math.min(o + per, samples.length);
        let sum = 0;
        for (let i = o; i < end; i++) sum += samples[i] * samples[i];
        if (end > o && sum / (end - o) > limitSq) flags[w] = 1;
      }
      pos += n;
    }
  } finally {
    fs.closeSync(fd);
  }
  return flags;
}

/** Sound runs [{start, end}] in seconds, clicks dropped. */
function runs(flags) {
  const out = [];
  let s = -1;
  for (let i = 0; i <= flags.length; i++) {
    const on = i < flags.length && flags[i];
    if (on && s < 0) s = i;
    if (!on && s >= 0) {
      if ((i - s) * WIN_SEC >= MIN_RUN_SEC) out.push({ start: s * WIN_SEC, end: i * WIN_SEC });
      s = -1;
    }
  }
  return out;
}

/** Seconds of real sound: every run of sound windows, clicks (under MIN_RUN_SEC) left out. */
function soundSec(flags) {
  return Math.round(runs(flags).reduce((a, r) => a + (r.end - r.start), 0) * 10) / 10;
}

/**
 * The parts to cut, [{from, to}] in seconds of the original audio, sorted and non-overlapping.
 * total: length of the audio in seconds.
 */
function planCuts(flags, total, mode = 'edges') {
  if (mode === 'off') return [];
  const r = runs(flags);
  if (!r.length) return []; // nothing but silence: leave it alone rather than delete everything

  // Stretches of activity: sound runs closer together than GAP_SEC.
  const groups = [];
  for (const x of r) {
    const g = groups[groups.length - 1];
    if (g && x.start - g.end < GAP_SEC) {
      g.end = x.end;
      g.sound += x.end - x.start;
      g.runs.push(x);
    } else groups.push({ start: x.start, end: x.end, sound: x.end - x.start, runs: [x] });
  }
  const real = groups.map((g) => g.sound >= ID_MAX_SEC);
  let first = real.indexOf(true);
  let last = real.lastIndexOf(true);
  if (first < 0) {
    first = 0;
    last = groups.length - 1;
  }
  const start = Math.max(0, groups[first].start - PAD_SEC);
  const end = Math.min(total, groups[last].end + PAD_SEC);

  const cuts = [];
  if (start > 0) cuts.push({ from: 0, to: start });
  if (mode === 'gaps') {
    const inside = r.filter((x) => x.end > start && x.start < end);
    for (let i = 1; i < inside.length; i++) {
      const gapFrom = inside[i - 1].end;
      const gapTo = inside[i].start;
      if (gapTo - gapFrom > CUT_GAP_SEC) cuts.push({ from: gapFrom + KEEP_SEC / 2, to: gapTo - KEEP_SEC / 2 });
    }
  }
  if (end < total) cuts.push({ from: end, to: total });
  const removed = cuts.reduce((a, c) => a + (c.to - c.from), 0);
  return removed >= MIN_SAVING_SEC ? cuts.map((c) => ({ from: round(c.from), to: round(c.to) })) : [];
}

const round = (s) => Math.round(s * 10) / 10;

/** A time in the original audio -> the same moment in the trimmed audio. */
function mapTime(t, cuts) {
  let shift = 0;
  for (const c of cuts) {
    if (t >= c.to) shift += c.to - c.from;
    else if (t > c.from) return round(c.from - shift);
    else break;
  }
  return round(t - shift);
}

/** The talker timeline moved onto the trimmed audio; transmissions inside a cut are dropped. */
function mapTalkers(talkers, cuts) {
  if (!cuts.length) return talkers;
  return talkers
    .map((s) => ({ ...s, start: mapTime(s.start, cuts), end: mapTime(s.end, cuts) }))
    .filter((s) => s.end - s.start >= 0.8);
}

/** Copies src to dst without the cut parts (same format, fresh header). */
function writeTrimmed(src, dst, info, cuts) {
  const keep = [];
  let at = 0;
  for (const c of cuts) {
    if (c.from > at) keep.push([at, c.from]);
    at = Math.max(at, c.to);
  }
  keep.push([at, Infinity]);
  const byte = (sec) => Math.min(info.dataBytes, Math.round((sec * info.bytesPerSec) / info.frame) * info.frame);
  const parts = keep.map(([a, b]) => [byte(a), byte(b)]).filter(([a, b]) => b > a);
  const dataBytes = parts.reduce((s, [a, b]) => s + (b - a), 0);

  const head = Buffer.alloc(44);
  head.write('RIFF', 0, 'ascii');
  head.writeUInt32LE(36 + dataBytes, 4);
  head.write('WAVEfmt ', 8, 'ascii');
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(info.channels, 22);
  head.writeUInt32LE(info.rate, 24);
  head.writeUInt32LE(info.bytesPerSec, 28);
  head.writeUInt16LE(info.frame, 32);
  head.writeUInt16LE(16, 34);
  head.write('data', 36, 'ascii');
  head.writeUInt32LE(dataBytes, 40);

  const inFd = fs.openSync(src, 'r');
  const outFd = fs.openSync(dst, 'w');
  const buf = Buffer.alloc(1 << 20);
  try {
    fs.writeSync(outFd, head);
    for (const [a, b] of parts) {
      for (let pos = a; pos < b; ) {
        const n = fs.readSync(inFd, buf, 0, Math.min(buf.length, b - pos), info.dataOffset + pos);
        if (n <= 0) break;
        fs.writeSync(outFd, buf, 0, n);
        pos += n;
      }
    }
  } finally {
    fs.closeSync(inFd);
    fs.closeSync(outFd);
  }
  return dataBytes / info.bytesPerSec;
}

/** Seconds of sound in a WAV file, with the windows (to reuse for trimming); null if it can't be read. */
function measure(file) {
  const info = wavInfo(file);
  if (!info) return null;
  const flags = info.dataBytes ? soundWindows(file, info) : new Uint8Array(0);
  return { flags, soundSec: soundSec(flags), lengthSec: info.dataBytes / info.bytesPerSec };
}

/**
 * Trims src into dst. Returns null when there is nothing worth removing (dst not written), else
 * { cuts, removedSec, startSec, endSec, gaps, durationSec }.
 */
function trimFile(src, dst, mode = 'edges', flags = null) {
  if (mode === 'off') return null;
  const info = wavInfo(src);
  if (!info || !info.dataBytes) return null;
  const total = info.dataBytes / info.bytesPerSec;
  // flags: the sound windows when the caller has measured them already (the empty-net check)
  const cuts = planCuts(flags || soundWindows(src, info), total, mode);
  if (!cuts.length) return null;
  const durationSec = writeTrimmed(src, dst, info, cuts);
  const len = (c) => c.to - c.from;
  const startSec = cuts[0].from === 0 ? len(cuts[0]) : 0;
  const lastCut = cuts[cuts.length - 1];
  const endSec = Math.abs(lastCut.to - round(total)) < 0.15 && lastCut.from > 0 ? len(lastCut) : 0;
  return {
    cuts,
    removedSec: round(cuts.reduce((a, c) => a + len(c), 0)),
    startSec: round(startSec),
    endSec: round(endSec),
    gaps: cuts.length - (startSec ? 1 : 0) - (endSec ? 1 : 0),
    durationSec: round(durationSec),
  };
}

module.exports = { MODES, GAP_SEC, CUT_GAP_SEC, KEEP_SEC, wavInfo, soundWindows, soundSec, measure, planCuts, mapTime, mapTalkers, writeTrimmed, trimFile };

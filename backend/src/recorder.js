'use strict';
/**
 * On-demand net recorder. Nothing is recorded unless a recording is started (manually, or by a
 * schedule with "record" turned on).
 *
 * How it works:
 *  1. Ensures Asterisk has the Record() application loaded and a tiny dialplan context
 *     [asl-dashboard-record] whose extension R<node>Q<id> runs Rpt(<node>,P) for the local node
 *     being recorded (the main node, or a spare node when several nets record at once). Both are
 *     added to the *running* Asterisk over
 *     AMI (module load / dialplan add); no config file is modified.
 *  2. Originates a Local channel into that context. Rpt's phone mode (P) gives the call the node's
 *     audio, and it can only key the transmitter via DTMF, which this call never sends. The other
 *     leg of the Local channel runs Record(), writing a WAV into the Asterisk spool.
 *  3. On stop (or the max-duration watchdog) the channel is hung up, silence before and after the
 *     net is cut (silence.js; setting recorder.trimSilence), the WAV is encoded to MP3 with lame
 *     (kept as WAV if lame is missing) and moved into DATA_DIR/recordings.
 *  4. While recording, the per-link keyed state from the status poller is logged as a "talker
 *     timeline" so playback can jump between transmissions.
 */
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { randomBytes } = require('crypto');
const { execFile } = require('child_process');
const { promisify } = require('util');

const silence = require('./silence');

const execFileP = promisify(execFile);
const CONTEXT = 'asl-dashboard-record';
// Finished recordings: MP3, 24 kbit/s mono (see _finalize) = 10.8 MB per hour of audio.
const MP3_BYTES_PER_HOUR = (24000 / 8) * 3600;
// While a recording runs: an 8 kHz 16-bit mono WAV in the spool = 57.6 MB per hour.
const WAV_BYTES_PER_SEC = 16000;
// Below this much room, a recording is refused instead of failing part way through a net.
const MIN_RECORD_SEC = 30 * 60;
const MARGIN = 20e6;
const GB = 1024 ** 3; // the same GB the page shows

/** Free and total bytes of the disk holding `dir` (or its nearest existing parent). */
function disk(dir) {
  let d = path.resolve(dir);
  while (!fs.existsSync(d) && path.dirname(d) !== d) d = path.dirname(d);
  const s = fs.statfsSync(d);
  return { free: s.bavail * s.bsize, total: s.blocks * s.bsize, dev: fs.statSync(d).dev };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Recorder extends EventEmitter {
  constructor({ ami, control, store, cfg }) {
    super();
    Object.assign(this, { ami, control, store, cfg });
    this.dir = path.join(cfg.dataDir, 'recordings');
    this.spool = cfg.recordSpoolDir;
    this.active = new Map(); // id -> { watchdog, open: Map(key -> segment) }
    fs.mkdirSync(this.dir, { recursive: true });
    control.on('status', (s) => this._onStatus(s));
  }

  get list() {
    return this.store.data.recordings;
  }
  find(id) {
    return this.list.find((r) => r.id === id);
  }
  _save(r) {
    this.store.save();
    this.emit('changed', r);
  }

  // ------------------------------------------------------------ Asterisk setup (runtime only)

  async _ensureAsterisk() {
    const app = await this.ami.command('core show application Record');
    if (!/Info about Application 'Record'/i.test(app)) {
      // "module load" is blocked as an AMI CLI command; the ModuleLoad action is the supported way.
      const r = await this.ami.send({ Action: 'ModuleLoad', Module: 'app_record.so', LoadType: 'load' });
      if (!/success/i.test(r.headers.Response || '')) throw new Error(`Could not load app_record.so: ${r.headers.Message || 'error'}`);
      const again = await this.ami.command('core show application Record');
      if (!/Info about Application 'Record'/i.test(again)) throw new Error('Asterisk could not load app_record.so');
    }
  }

  /** Adds the extension for one local node ("replace" makes it idempotent). */
  async _ensureNodeExten(node) {
    const pat = `_R${node}Q.`;
    // Its own app_rpt link name (098 + the digits after "Q"), so it doesn't replace, or get replaced
    // by, live listening or another call on the same node (see listener.js).
    const lines = [`${pat},1,Answer()`, `${pat},2,Rpt(${node},P,098\${EXTEN:${String(node).length + 2}})`, `${pat},3,Hangup()`];
    for (const l of lines) await this.ami.command(`dialplan add extension ${l} into ${CONTEXT} replace`);
    const shown = await this.ami.command(`dialplan show ${CONTEXT}`);
    if (!shown.includes(`Rpt(${node},P,098`)) throw new Error(`Could not create dialplan context ${CONTEXT}: ${shown.slice(0, 200)}`);
  }

  /** Dialplan extension of a recording's call. Recordings made before multi-node used R<id>. */
  static exten(rec) {
    return rec.exten || `R${rec.id}`;
  }

  async _channelAlive(rec) {
    const out = await this.ami.command('core show channels concise');
    return out.split('\n').some((l) => l.startsWith(`Local/${Recorder.exten(rec)}@${CONTEXT}`));
  }

  get main() {
    return String(this.cfg.localNode);
  }

  // ------------------------------------------------------------ start / stop

  /**
   * targetNode: the node this recording is for. If it was linked and then drops off our links for
   * longer than RECORD_DROP_GRACE_SEC, the recording stops by itself.
   */
  async start({ label = '', maxMinutes, scheduleId = '', netId = '', targetNode = '', localNode = '', autoUnlink = false, source = 'manual' } = {}) {
    if (!this.ami.connected) throw new Error('AMI is not connected');
    const node = String(localNode || this.main);
    if (this.control.isLocal && !this.control.isLocal(node)) throw new Error(`Node ${node} is not one of this station's nodes`);
    const defaultMax = require('./app-settings').current(this.store.data.settings?.app).recorder.maxMinutes;
    const max = Math.min(Math.max(Number(maxMinutes) || defaultMax, 1), 12 * 60);
    const spaceWarning = this._checkSpace(max);
    const id = `${Date.now().toString(36)}${randomBytes(3).toString('hex')}`;
    fs.mkdirSync(this.spool, { recursive: true });
    const wav = path.join(this.spool, `${id}.wav`);
    const rec = {
      id,
      label: label || `Recording ${new Date().toLocaleString('en-US', { timeZone: this.cfg.timezone })}`,
      node,
      exten: `R${node}Q${require('./listener').callDigits()}`, // digits only: they become the link name
      // Unlink the target from this (spare) node when the recording ends.
      autoUnlink: Boolean(autoUnlink),
      scheduleId,
      netId,
      targetNode: /^\d{3,7}$/.test(String(targetNode)) ? String(targetNode) : '',
      source,
      stopReason: null,
      status: 'recording',
      startedAt: new Date().toISOString(),
      endedAt: null,
      maxMinutes: max,
      durationSec: null,
      sizeBytes: null,
      file: null,
      wav,
      talkers: [],
      error: null,
      ...(spaceWarning ? { spaceWarning } : {}),
    };
    await this._ensureAsterisk();
    await this._ensureNodeExten(node);
    const res = await this.ami.send({
      Action: 'Originate',
      Channel: `Local/${rec.exten}@${CONTEXT}/n`,
      Application: 'Record',
      // filename, silence=0 (never stop on silence), maxduration=0 (we stop it), k=keep on hangup,
      // q=no beep, x=ignore DTMF terminators
      Data: `${wav},0,0,kqx`,
      CallerID: 'ASL Dashboard Recorder <0>',
      Async: 'true',
    });
    if (!/success/i.test(res.headers.Response || '')) throw new Error(`Originate failed: ${res.headers.Message || 'unknown error'}`);
    this.list.unshift(rec);
    this._track(rec);
    this._save(rec);

    // Verify the call actually came up.
    await sleep(2500);
    if (!(await this._channelAlive(rec).catch(() => false))) {
      await this._finalize(rec, 'The recording call did not stay up (see the Asterisk log)');
      throw new Error('Recording failed to start: the recording call did not stay up');
    }
    console.log(`[rec] started ${id} "${rec.label}" on node ${node} (max ${max} min)`);
    return rec;
  }

  _track(rec) {
    const remaining = Date.parse(rec.startedAt) + rec.maxMinutes * 60e3 - Date.now();
    const watchdog = setTimeout(() => this.stop(rec.id, 'max duration').catch(() => {}), Math.max(remaining, 1000));
    // seen: target node has been linked at least once; missingSince: when it disappeared
    this.active.set(rec.id, { watchdog, open: new Map(), seen: false, missingSince: null });
  }

  async stop(id, reason = 'stopped') {
    const rec = this.find(id);
    if (!rec) throw Object.assign(new Error('Recording not found'), { status: 404 });
    if (rec.status !== 'recording') return rec;
    rec.stopReason = reason;
    try {
      await this.ami.send({ Action: 'Hangup', Channel: `/^Local\\/${Recorder.exten(rec)}@${CONTEXT}-/` });
    } catch (e) {
      console.warn(`[rec] hangup ${id}: ${e.message}`);
    }
    await sleep(800); // let Record() close the file
    console.log(`[rec] stopped ${id} (${reason})`);
    return this._finalize(rec);
  }

  stopForSchedule(scheduleId) {
    const recs = this.list.filter((r) => r.scheduleId === scheduleId && r.status === 'recording');
    return Promise.all(recs.map((r) => this.stop(r.id, 'schedule ended')));
  }

  async _finalize(rec, error = null) {
    const a = this.active.get(rec.id);
    if (a) {
      clearTimeout(a.watchdog);
      for (const seg of a.open.values()) this._closeSegment(rec, seg);
      this.active.delete(rec.id);
    }
    rec.endedAt = new Date().toISOString();
    rec.status = 'processing';
    this._save(rec);
    this.emit('ended', rec); // e.g. unlink a spare node that was linked just for this recording
    try {
      if (error) throw new Error(error);
      if (!fs.existsSync(rec.wav)) throw new Error('No audio file was written');
      const st = fs.statSync(rec.wav);
      rec.durationSec = Math.max(0, Math.round((st.size - 44) / 16000)); // 8 kHz, 16-bit mono
      // Audio much shorter than the time it ran: the call dropped, or the node sent nothing in quiet
      // stretches. Kept with the recording so it can be told apart from a short net.
      const ranSec = (Date.parse(rec.endedAt) - Date.parse(rec.startedAt)) / 1000;
      rec.audioShort = ranSec > 30 && rec.durationSec < ranSec * 0.8 ? Math.round(ranSec) : undefined;
      if (rec.audioShort) console.warn(`[rec] ${rec.id}: ${rec.durationSec} s of audio for ${Math.round(ranSec)} s of recording`);
      // Dead air before the net starts / after it ends (and, if chosen, long gaps) is cut, and the
      // talker timeline moved to match. Any problem here keeps the untrimmed audio.
      let src = rec.wav;
      const trimmed = `${rec.wav}.trim.wav`;
      try {
        const mode = require('./app-settings').current(this.store.data.settings?.app).recorder.trimSilence;
        const t = silence.trimFile(rec.wav, trimmed, mode);
        if (t) {
          rec.talkers = silence.mapTalkers(rec.talkers || [], t.cuts);
          rec.recordedSec = rec.durationSec;
          rec.durationSec = Math.round(t.durationSec);
          rec.silenceRemoved = { totalSec: Math.round(t.removedSec), startSec: Math.round(t.startSec), endSec: Math.round(t.endSec), gaps: t.gaps,
            // where each cut is in the trimmed audio (for markers on the timeline)
            cuts: t.cuts.map((c) => ({ at: silence.mapTime(c.from, t.cuts), sec: Math.round(c.to - c.from) })) };
          src = trimmed;
          console.log(`[rec] ${rec.id}: removed ${Math.round(t.removedSec)} s of silence (start ${Math.round(t.startSec)} s, end ${Math.round(t.endSec)} s, ${t.gaps} gaps)`);
        }
      } catch (e) {
        console.warn(`[rec] ${rec.id}: silence trim skipped (${e.message})`);
        fs.rmSync(trimmed, { force: true });
      }
      let out = path.join(this.dir, `${rec.id}.mp3`);
      try {
        await execFileP(this.cfg.lameBin, ['--quiet', '-m', 'm', '-b', '24', src, out], { timeout: 10 * 60e3 });
      } catch (e) {
        console.warn(`[rec] lame failed (${e.message}); keeping WAV`);
        out = path.join(this.dir, `${rec.id}.wav`);
        fs.copyFileSync(src, out);
      }
      fs.rmSync(rec.wav, { force: true });
      fs.rmSync(trimmed, { force: true });
      rec.file = path.basename(out);
      rec.sizeBytes = fs.statSync(out).size;
      rec.status = 'ready';
    } catch (e) {
      rec.status = 'failed';
      rec.error = e.message;
    }
    this._save(rec);
    // Auto-clean: a new recording may have taken the folder over its size limit.
    try {
      this.prune();
    } catch (e) {
      console.warn(`[rec] auto-clean: ${e.message}`);
    }
    return rec;
  }

  // ------------------------------------------------------------ talker timeline

  /** Status of the local node a recording uses (recordings from before multi-node: the main node). */
  _nodeStatus(s, rec) {
    const n = String(rec.node || this.main);
    return s.nodes?.[n] || (n === this.main || !s.nodes ? s : null);
  }

  _onStatus(s) {
    if (!this.active.size) return;
    this._checkDrops(s);
    const now = Date.now();
    for (const [id, a] of this.active) {
      const rec = this.find(id);
      if (!rec) continue;
      const ns = this._nodeStatus(s, rec) || {};
      const keyed = new Map();
      if (ns.rxKeyed) keyed.set('local', { node: rec.node || this.main, callsign: 'Local RX' });
      for (const c of ns.connections || []) if (c.keyed) keyed.set(c.node, { node: c.node, callsign: c.callsign || '' });
      const t = (now - Date.parse(rec.startedAt)) / 1000;
      for (const [key, who] of keyed) if (!a.open.has(key)) a.open.set(key, { ...who, start: Math.max(0, t), end: null });
      for (const [key, seg] of a.open) {
        if (!keyed.has(key)) {
          seg.end = t;
          this._closeSegment(rec, seg);
          a.open.delete(key);
        }
      }
    }
  }

  /** Stops recordings whose target node was linked and has now been gone for the grace period. */
  _checkDrops(s) {
    const graceMs = (this.cfg.recordDropGraceSec ?? 15) * 1000;
    const now = Date.now();
    for (const [id, a] of this.active) {
      const rec = this.find(id);
      if (!rec?.targetNode || a.stopping) continue;
      const ns = this._nodeStatus(s, rec);
      if (!ns?.amiConnected || ns.amiError) continue; // no reliable link info; never treat that as a drop
      const linked = new Set((ns.connections || []).map((c) => c.node));
      if (linked.has(rec.targetNode)) {
        a.seen = true;
        a.missingSince = null;
      } else if (a.seen) {
        a.missingSince ??= now;
        if (now - a.missingSince >= graceMs) {
          a.stopping = true;
          console.log(`[rec] ${id}: node ${rec.targetNode} dropped; stopping`);
          this.stop(id, `node ${rec.targetNode} dropped`).catch((e) => console.warn(`[rec] stop after drop: ${e.message}`));
        }
      }
    }
  }

  _closeSegment(rec, seg) {
    const end = seg.end ?? (Date.now() - Date.parse(rec.startedAt)) / 1000;
    if (end - seg.start < 0.8) return; // ignore kerchunks
    rec.talkers.push({ start: Math.round(seg.start * 10) / 10, end: Math.round(end * 10) / 10, node: seg.node, callsign: seg.callsign });
    rec.talkers.sort((x, y) => x.start - y.start);
  }

  // ------------------------------------------------------------ housekeeping

  /** After a dashboard restart: re-attach to calls still running, finalize the rest. */
  async recover() {
    for (const rec of this.list) {
      if (rec.status === 'processing') await this._finalize(rec);
      if (rec.status !== 'recording') continue;
      let alive = false;
      try {
        alive = await this._channelAlive(rec);
      } catch {
        /* AMI not ready */
      }
      if (alive) this._track(rec);
      else await this._finalize(rec);
    }
  }

  remove(id) {
    const i = this.list.findIndex((r) => r.id === id);
    if (i < 0) throw Object.assign(new Error('Recording not found'), { status: 404 });
    const [rec] = this.list.splice(i, 1);
    if (rec.status === 'recording') this.stop(rec.id).catch(() => {});
    for (const f of [rec.file && path.join(this.dir, rec.file), rec.wav]) {
      try {
        if (f) fs.unlinkSync(f);
      } catch {
        /* already gone */
      }
    }
    this.store.save();
    this.emit('changed', rec);
    return rec;
  }

  get rules() {
    const r = this.store.data.settings.recordings || {};
    return { keepDays: r.keepDays || 0, maxGB: r.maxGB || 0, minFreeGB: r.minFreeGB || 0 };
  }

  /**
   * Auto-clean. Deletes finished recordings that aren't locked, oldest first:
   *   keepDays   older than this many days
   *   maxGB      while all recordings together take more than this
   *   minFreeGB  while the disk has less free than this (or than `needFree`, to fit a new recording)
   * 0 turns a rule off. Locked recordings and ones still recording are never deleted.
   */
  prune({ needFree = 0 } = {}) {
    const { keepDays, maxGB, minFreeGB } = this.rules;
    const removed = [];
    const candidates = () =>
      this.list.filter((r) => !r.locked && r.status !== 'recording' && r.status !== 'processing').sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
    const drop = (r, why) => {
      this.remove(r.id);
      removed.push(r);
      console.log(`[rec] auto-clean: deleted ${r.id} "${r.label}" (${why})`);
    };
    if (keepDays) {
      const cutoff = Date.now() - keepDays * 86400e3;
      for (const r of candidates()) if (Date.parse(r.startedAt) < cutoff) drop(r, `older than ${keepDays} days`);
    }
    if (maxGB) {
      let total = this.list.reduce((a, r) => a + (r.sizeBytes || 0), 0);
      for (const r of candidates()) {
        if (total <= maxGB * GB) break;
        total -= r.sizeBytes || 0;
        drop(r, `recordings over ${maxGB} GB`);
      }
    }
    const want = Math.max(minFreeGB * GB, needFree);
    if (want) {
      let free = disk(this.dir).free;
      for (const r of candidates()) {
        if (free >= want) break;
        free += r.sizeBytes || 0;
        drop(r, 'to keep disk space free');
      }
    }
    return removed.length;
  }

  /**
   * Disk space for recordings. hoursLeft: hours of finished (MP3) recordings that still fit, after
   * leaving room for one maximum-length recording in progress when the spool is on the same disk.
   */
  storage() {
    const done = this.list.filter((r) => r.sizeBytes);
    const out = {
      count: this.list.length,
      usedBytes: done.reduce((a, r) => a + r.sizeBytes, 0),
      lockedCount: this.list.filter((r) => r.locked).length,
      lockedBytes: done.filter((r) => r.locked).reduce((a, r) => a + r.sizeBytes, 0),
      mp3BytesPerHour: MP3_BYTES_PER_HOUR,
      wavBytesPerHour: WAV_BYTES_PER_SEC * 3600,
      rules: this.rules,
    };
    try {
      const data = disk(this.dir);
      const spool = disk(this.spool);
      const maxMinutes = require('./app-settings').current(this.store.data.settings?.app).recorder.maxMinutes;
      const spoolNeed = maxMinutes * 60 * WAV_BYTES_PER_SEC;
      const sameDisk = data.dev === spool.dev;
      Object.assign(out, {
        freeBytes: data.free,
        totalBytes: data.total,
        spoolFreeBytes: spool.free,
        sameDisk,
        maxMinutes,
        spoolNeedBytes: spoolNeed,
        hoursLeft: Math.max(0, data.free - (sameDisk ? spoolNeed + MARGIN : 0)) / MP3_BYTES_PER_HOUR,
        // Minutes one recording can run before the spool fills (the WAV is 5x the MP3).
        recordMinutesLeft: Math.max(0, spool.free - MARGIN) / WAV_BYTES_PER_SEC / 60,
        low: spool.free < spoolNeed + MARGIN,
      });
    } catch (e) {
      out.error = `Could not read the disk space: ${e.message}`;
    }
    return out;
  }

  /**
   * Before a recording starts: is there room for it in the spool? With the "keep free" rule on,
   * old unlocked recordings are cleaned up to make room. Throws when there's room for less than
   * MIN_RECORD_SEC; returns a warning when it may not reach `maxMinutes`.
   */
  _checkSpace(maxMinutes) {
    let spool;
    try {
      spool = disk(this.spool);
    } catch {
      return null; // can't tell: don't block the recording
    }
    const need = maxMinutes * 60 * WAV_BYTES_PER_SEC + MARGIN;
    if (spool.free < need && this.rules.minFreeGB && disk(this.dir).dev === spool.dev) {
      this.prune({ needFree: need });
      spool = disk(this.spool);
    }
    const fitsMin = (spool.free - MARGIN) / WAV_BYTES_PER_SEC / 60;
    const mb = (b) => `${Math.round(b / 1e6)} MB`;
    if (fitsMin < Math.min(maxMinutes, MIN_RECORD_SEC / 60)) {
      const e = new Error(
        `Not enough disk space to record: ${mb(spool.free)} free, and a recording needs about ${mb(WAV_BYTES_PER_SEC * 3600)} an hour while it runs. ` +
          'Delete or download old recordings, or turn on Auto-clean on the Recordings page.'
      );
      e.status = 507;
      throw e;
    }
    if (fitsMin < maxMinutes) {
      console.warn(`[rec] low disk space: room for about ${Math.floor(fitsMin)} of ${maxMinutes} minutes`);
      return `Low disk space: there was room for about ${Math.floor(fitsMin)} minutes when this recording started.`;
    }
    return null;
  }

  filePath(rec) {
    return rec.file ? path.join(this.dir, rec.file) : null;
  }
}

module.exports = { Recorder, CONTEXT, disk, MP3_BYTES_PER_HOUR, WAV_BYTES_PER_SEC };

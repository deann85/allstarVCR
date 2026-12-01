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

  /** Deletes finished recordings older than keepDays (0 = keep forever). */
  prune() {
    const days = this.store.data.settings.recordings?.keepDays || 0;
    if (!days) return 0;
    const cutoff = Date.now() - days * 86400e3;
    const old = this.list.filter((r) => r.status !== 'recording' && Date.parse(r.startedAt) < cutoff);
    for (const r of old) this.remove(r.id);
    return old.length;
  }

  filePath(rec) {
    return rec.file ? path.join(this.dir, rec.file) : null;
  }
}

module.exports = { Recorder, CONTEXT };

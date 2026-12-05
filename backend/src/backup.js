'use strict';
/**
 * Backup and restore, for when the worst happens to a node (a dead SD card, a bad edit).
 *
 * A backup is one .tar.gz made by the root helper (bin/node-manage.sh backup), because only root can
 * read all of /etc/asterisk. It holds the node's Asterisk settings (node number and password, radio
 * tuning), 44Net Connect, the dashboard's .env and its data (settings, favorites, schedules,
 * announcements). Recordings, the Scene's pictures and videos, downloaded voices and caches are left out. See the helper for the layout.
 *
 * Where backups are kept:
 *   <USB drive>/allstarVCR/Backups/   made by hand or automatically (the newest N automatic ones kept)
 *   DATA_DIR/backups/                 "Download" backups, uploaded files, and the "before restore"
 *                                     copy the helper makes before every restore
 *
 * Restoring also goes through the helper: it checks every path in the file, saves the node as it is
 * now, then replaces the settings and restarts Asterisk and the dashboard. The dashboard reads
 * DATA_DIR/restore-result.json when it comes back (see takeRestoreResult).
 */
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const usb = require('./usb');

const NAME_RE = /^[^/\\\u0000-\u001f]{1,200}\.tar\.gz$/;
const FREQUENCIES = { off: 0, daily: 1, weekly: 7 };
const DEFAULTS = { auto: 'weekly', uuid: '', keep: 8, lastAuto: null };
const MAX_UPLOAD = 512 * 1024 * 1024;

const localDir = (cfg) => path.join(cfg.dataDir, 'backups');
const usbDir = (cfg, uuid) => path.join(usb.appDir(cfg, uuid), 'Backups');

const bad = (status, message) => Object.assign(new Error(message), { status });

/** A backup's id for the page: where it is and its file name (never a path the page could choose). */
const encodeId = (where, uuid, name) => Buffer.from(JSON.stringify([where, uuid || '', name])).toString('base64url');
function decodeId(id) {
  try {
    const [where, uuid, name] = JSON.parse(Buffer.from(String(id), 'base64url').toString());
    if (!NAME_RE.test(name) || name.includes('..')) return null;
    if (where === 'node') return { where, uuid: '', name };
    if (where === 'usb' && usb.UUID_RE.test(uuid)) return { where, uuid, name };
  } catch {
    /* not ours */
  }
  return null;
}

/** manifest.json from a backup (the helper writes it first, so this reads only the start). */
function readManifest(file) {
  return new Promise((resolve) => {
    execFile('tar', ['-xzOf', file, 'manifest.json'], { timeout: 20000, maxBuffer: 64 * 1024 }, (err, out) => {
      if (err) return resolve(null);
      try {
        const m = JSON.parse(out);
        resolve(m && m.app === 'allstarVCR' && m.format === 1 ? m : null);
      } catch {
        resolve(null);
      }
    });
  });
}

class Backups {
  /** ctx: { cfg, store, nodeManager, recorder, broadcast } */
  constructor(ctx) {
    Object.assign(this, ctx);
    this.manifests = new Map(); // "file|size|mtime" -> manifest
    this.timer = null;
  }

  get settings() {
    const s = this.store.data.settings;
    if (!s.backup || typeof s.backup !== 'object') s.backup = {};
    for (const [k, v] of Object.entries(DEFAULTS)) if (!(k in s.backup)) s.backup[k] = v;
    return s.backup;
  }

  /** The drive automatic backups go to: the chosen one, else the drive recordings are saved on. */
  autoDrive() {
    return this.settings.uuid || this.store.data.settings.recordings?.location?.uuid || '';
  }

  setSettings(patch = {}) {
    const s = this.settings;
    if ('auto' in patch) {
      if (!(patch.auto in FREQUENCIES)) throw bad(400, 'Automatic backups: off, daily or weekly');
      s.auto = patch.auto;
    }
    if ('keep' in patch) {
      const n = Number(patch.keep);
      if (!Number.isInteger(n) || n < 1 || n > 60) throw bad(400, 'Keep 1 to 60 automatic backups');
      s.keep = n;
    }
    if ('uuid' in patch) {
      const u = String(patch.uuid || '');
      if (u && !usb.UUID_RE.test(u)) throw bad(400, 'Pick a USB drive');
      s.uuid = u;
    }
    this.store.save();
    return this.info();
  }

  info() {
    const s = this.settings;
    const b = this.nodeManager.info.busy;
    return {
      auto: s.auto,
      keep: s.keep,
      uuid: s.uuid,
      autoDrive: this.autoDrive(),
      lastAuto: s.lastAuto,
      nextAuto: this.nextAuto(),
      lastRestore: s.lastRestore || null,
      busy: b && (b.action === 'backup' || b.action === 'restore') ? b : null,
      otherBusy: Boolean(b && b.action !== 'backup' && b.action !== 'restore'),
      lastResult: ['backup', 'restore'].includes(this.nodeManager.saved.lastResult?.action) ? this.nodeManager.saved.lastResult : null,
      helperInstalled: this.nodeManager.helperInstalled,
    };
  }

  // ------------------------------------------------------------ listing

  async list() {
    const drives = await usb.list(this.cfg);
    const places = [{ where: 'node', uuid: '', label: 'On the node', dir: localDir(this.cfg) }];
    for (const d of drives) if (d.ready) places.push({ where: 'usb', uuid: d.uuid, label: d.label || d.model || 'USB drive', dir: usbDir(this.cfg, d.uuid) });
    const out = [];
    for (const p of places) {
      let names = [];
      try {
        names = fs.readdirSync(p.dir).filter((n) => NAME_RE.test(n));
      } catch {
        continue;
      }
      for (const name of names) {
        const file = path.join(p.dir, name);
        let st;
        try {
          st = fs.statSync(file);
        } catch {
          continue;
        }
        if (!st.isFile()) continue;
        const key = `${file}|${st.size}|${st.mtimeMs}`;
        if (!this.manifests.has(key)) this.manifests.set(key, await readManifest(file));
        const m = this.manifests.get(key);
        out.push({
          id: encodeId(p.where, p.uuid, name),
          name,
          where: p.where,
          uuid: p.uuid,
          place: p.label,
          sizeBytes: st.size,
          created: m?.created || st.mtime.toISOString(),
          valid: Boolean(m),
          version: m?.version || '',
          nodes: m?.nodes || [],
          host: m?.host || '',
          reason: m?.reason || (/ auto\.tar\.gz$/.test(name) ? 'auto' : ''),
          appPort: m?.appPort || '',
        });
      }
    }
    if (this.manifests.size > 500) this.manifests.clear();
    out.sort((a, b) => b.valid - a.valid || String(b.created).localeCompare(String(a.created)));
    return { backups: out, drives };
  }

  /** Full path of a listed backup, or a 404. */
  file(id) {
    const d = decodeId(id);
    if (!d) throw bad(404, 'No such backup');
    let dir;
    if (d.where === 'node') dir = localDir(this.cfg);
    else {
      if (!usb.ready(this.cfg, d.uuid)) throw bad(409, "That backup's USB drive isn't connected");
      dir = usbDir(this.cfg, d.uuid);
    }
    const f = path.join(dir, d.name);
    if (path.dirname(f) !== dir || !fs.existsSync(f)) throw bad(404, 'That backup is gone');
    return f;
  }

  remove(id) {
    fs.unlinkSync(this.file(id));
    return { ok: true };
  }

  // ------------------------------------------------------------ making and restoring

  /** dest: 'download' or a USB drive's uuid. */
  backupNow(dest, reason = 'manual') {
    let d;
    if (dest === 'download') d = 'download';
    else {
      if (!usb.UUID_RE.test(String(dest || ''))) throw bad(400, 'Pick where the backup goes');
      if (!usb.ready(this.cfg, dest)) throw bad(409, 'Connect the USB drive first');
      d = `usb:${dest}`;
      // The first drive used for a backup becomes the automatic backups' drive, unless one is chosen.
      if (!this.autoDrive()) {
        this.settings.uuid = dest;
        this.store.save();
      }
    }
    return this.nodeManager.backup({ dest: d, reason, keep: this.settings.keep });
  }

  restore(id) {
    const f = this.file(id);
    return this.nodeManager.restoreBackup(f);
  }

  /** Saves an uploaded backup (a request stream) in DATA_DIR/backups; resolves with its list entry id. */
  upload(req, fileName = '') {
    const dir = localDir(this.cfg);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const base = usb.safeName(String(fileName).replace(/\.tar\.gz$/i, ''), 120);
    let name = `${/^allstarVCR backup/i.test(base) ? base : `allstarVCR backup uploaded ${base}`}.tar.gz`;
    for (let i = 2; fs.existsSync(path.join(dir, name)) && i < 100; i++) name = name.replace(/( \(\d+\))?\.tar\.gz$/, ` (${i}).tar.gz`);
    const dest = path.join(dir, name);
    const part = `${dest}.part`;
    return new Promise((resolve, reject) => {
      let size = 0;
      let failed = null;
      const out = fs.createWriteStream(part, { mode: 0o600 });
      const fail = (e) => {
        if (failed) return;
        failed = e;
        req.unpipe?.(out);
        out.destroy();
        fs.rm(part, { force: true }, () => reject(e));
      };
      req.on('data', (c) => {
        size += c.length;
        if (size > MAX_UPLOAD) fail(bad(413, 'That file is too big to be an allstarVCR backup'));
      });
      req.on('error', fail);
      out.on('error', fail);
      out.on('finish', async () => {
        if (failed) return;
        const m = await readManifest(part);
        if (!m) return fail(bad(400, "That file isn't an allstarVCR backup"));
        fs.renameSync(part, dest);
        resolve({ id: encodeId('node', '', name), name });
      });
      req.pipe(out);
    });
  }

  // ------------------------------------------------------------ automatic backups

  nextAuto(now = Date.now()) {
    const s = this.settings;
    const days = FREQUENCIES[s.auto];
    if (!days) return null;
    const last = Date.parse(s.lastAuto || '') || 0;
    return new Date(Math.max(now, last + days * 864e5 - 3600e3)).toISOString();
  }

  /**
   * Every 15 minutes: an automatic backup is due once the period has passed. It runs in the small
   * hours (2-5 am, station time) when nothing is going on, or any time once it's a day overdue (a
   * node that's switched off at night).
   */
  tick(now = new Date()) {
    const s = this.settings;
    const days = FREQUENCIES[s.auto];
    const uuid = this.autoDrive();
    if (!days || !uuid || !usb.ready(this.cfg, uuid)) return false;
    if (this.nodeManager.pending || this.recorder.list.some((r) => r.status === 'recording')) return false;
    const since = now.getTime() - (Date.parse(s.lastAuto || '') || 0);
    if (since < days * 864e5 - 3600e3) return false;
    const hour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: this.cfg.timezone, hour: '2-digit', hourCycle: 'h23' }).format(now));
    if (!(hour >= 2 && hour < 5) && since < (days + 1) * 864e5) return false;
    try {
      this.backupNow(uuid, 'auto');
      s.lastAuto = now.toISOString(); // even if it fails: the next try is tomorrow, not in 15 minutes
      this.store.save();
      console.log(`[backup] automatic backup to USB drive ${uuid}`);
      return true;
    } catch (e) {
      console.warn(`[backup] automatic backup: ${e.message}`);
      return false;
    }
  }

  start() {
    this.timer = setInterval(() => this.tick(), 15 * 60e3);
    this.timer.unref?.();
    setTimeout(() => this.tick(), 60e3).unref?.();
    return this;
  }

  stop() {
    clearInterval(this.timer);
  }
}

/**
 * After a restore the dashboard starts with the backup's data. DATA_DIR/restore-result.json (written by
 * the helper) says so: record it, forget a helper request that was in flight when the backup was made,
 * and drop recordings whose files aren't on this node (they were on the old SD card).
 */
function takeRestoreResult(cfg, store) {
  const f = path.join(cfg.dataDir, 'restore-result.json');
  let r;
  try {
    r = JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch {
    return null;
  }
  fs.rmSync(f, { force: true });
  const s = store.data.settings;
  s.backup = { ...DEFAULTS, ...(s.backup || {}), lastRestore: { at: r.at, file: r.file, summary: r.summary, before: r.before } };
  if (s.nodeSetup) {
    delete s.nodeSetup.inFlight;
    s.nodeSetup.lastResult = { action: 'restore', number: '', ok: true, message: `Restored ${r.summary}.`, at: r.at };
  }
  // Recordings: the backup's list plus the ones the node had just before the restore (from the
  // "before restore" backup), so a restore never loses a recording. Then only those whose file is
  // here, or on a USB drive (they come back when it's plugged in).
  const recDir = path.join(cfg.dataDir, 'recordings');
  const before = store.data.recordings.length;
  const byId = new Map(store.data.recordings.map((x) => [x.id, x]));
  try {
    const db = require('child_process').execFileSync('tar', ['-xzOf', path.join(localDir(cfg), r.before), 'allstarvcr/data/db.json'], { timeout: 60000, maxBuffer: 256 * 1024 * 1024 });
    for (const x of JSON.parse(db).recordings || []) if (x?.id && !byId.has(x.id)) byId.set(x.id, x);
  } catch (e) {
    console.warn(`[backup] recordings from before the restore: ${e.message.split('\n')[0]}`);
  }
  store.data.recordings = [...byId.values()].filter((x) => {
    if (x.store?.startsWith('usb:')) return x.status === 'ready';
    return x.status === 'ready' && x.file && fs.existsSync(path.join(recDir, x.file));
  });
  store.data.recordings.sort((a, b) => String(b.startedAt || '').localeCompare(String(a.startedAt || '')));
  store.save();
  console.log(`[backup] restored from ${r.file} (${r.summary}); ${store.data.recordings.length} recording(s) listed (backup had ${before})`);
  return r;
}

/**
 * The first-run setup page has no NodeManager: it asks the root helper directly (same request and
 * result files). Returns the request id; helperResult(cfg, id) is null until the helper answers.
 */
function helperRequest(cfg, req) {
  if (!cfg.ami?.mock && !fs.existsSync(cfg.nodeHelperUnit)) throw bad(409, "This node can't do that from here (no allstarVCR node helper). Use \"sudo apt install allstarvcr\" on an AllStarLink 3 node.");
  const id = require('crypto').randomBytes(6).toString('hex');
  fs.mkdirSync(cfg.dataDir, { recursive: true });
  const result = path.join(cfg.dataDir, 'node-result.json');
  fs.rmSync(result, { force: true });
  if (cfg.ami?.mock) {
    if (req.action === 'usb-mount') usb.mockMount(cfg, req.uuid);
    setTimeout(() => fs.writeFileSync(result, JSON.stringify({ id, action: req.action, ok: true, message: 'Simulated (AMI_MOCK)' })), 1000);
    return id;
  }
  const file = path.join(cfg.dataDir, 'node-request.json');
  fs.writeFileSync(`${file}.tmp`, JSON.stringify({ id, ...req, at: new Date().toISOString() }), { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
  return id;
}
function helperResult(cfg, id) {
  try {
    const r = JSON.parse(fs.readFileSync(path.join(cfg.dataDir, 'node-result.json'), 'utf8'));
    return r.id === id ? r : null;
  } catch {
    return null;
  }
}

module.exports = { Backups, takeRestoreResult, helperRequest, helperResult, readManifest, encodeId, decodeId, localDir, usbDir, NAME_RE, FREQUENCIES, MAX_UPLOAD };

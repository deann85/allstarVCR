'use strict';
/**
 * The operator's own pictures and videos for the Scene: shown full screen in the breaks between the
 * schedule (taking turns with the radar), on YouTube and on a TV. Files live in DATA_DIR/scene-media,
 * the list (names, order, on/off, how long) in the store as `sceneMedia`.
 *
 * Uploads are streamed to disk (a video can be large; a Pi has little memory) and the type is taken
 * from the file's first bytes, not from what the browser says. Videos can also come from a YouTube
 * link (youtube.js downloads them, then hands the file to adopt()).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { HttpError } = require('./validate');

// A PC (x86) runs a whole TV station (ads, programs: longer videos); a Raspberry Pi keeps to a little.
const BIG = !/^arm/.test(process.arch);
const MB = 1024 * 1024;
const MAX_FILE = (BIG ? 2048 : 200) * MB;
const MAX_TOTAL = (BIG ? 20480 : 1024) * MB;
const MAX_ITEMS = BIG ? 300 : 40;
const sizeText = (b) => (b >= 1024 * MB ? `${Math.round(b / 1024 / MB)} GB` : `${Math.round(b / MB)} MB`);
const MAX_SECONDS = 600; // the longest a picture shows, or a looping video plays, or a video is allowed to run
const EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif', 'video/mp4': 'mp4', 'video/webm': 'webm' };

/** The file's type from its first bytes; throws a readable error for what Chrome can't show. */
function sniff(b) {
  if (b.length < 12) throw new HttpError(400, 'That file is empty or too small');
  const s = (a, z) => b.toString('latin1', a, z);
  if (b[0] === 0x89 && s(1, 4) === 'PNG') return 'image/png';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (s(0, 4) === 'RIFF' && s(8, 12) === 'WEBP') return 'image/webp';
  if (s(0, 4) === 'GIF8') return 'image/gif';
  if (b.readUInt32BE(0) === 0x1a45dfa3) return 'video/webm';
  if (s(4, 8) === 'ftyp') {
    const brand = s(8, 12);
    if (/^(heic|heix|mif1|msf1|avif)/.test(brand)) throw new HttpError(400, 'HEIC/AVIF photos can\'t be shown: save it as JPEG or PNG first');
    if (brand === 'qt  ') throw new HttpError(400, 'A .mov (QuickTime) video can\'t be played reliably: save or export it as MP4 (H.264) first');
    return 'video/mp4';
  }
  throw new HttpError(400, 'Pick a PNG, JPEG, WebP or GIF picture, or an MP4 or WebM video');
}

class SceneMedia {
  /** probe: (file) => Promise<seconds|null>, a video's length (ffprobe); onRemove(id): something else used it */
  constructor({ store, dataDir, probe = null, onRemove = null }) {
    this.store = store;
    this.probe = probe;
    this.onRemove = onRemove;
    this.dir = path.join(dataDir, 'scene-media');
    if (!Array.isArray(store.data.sceneMedia)) store.data.sceneMedia = [];
    // Files aren't in backups (they can be large): after a restore elsewhere, drop what isn't here.
    const here = this.list.filter((x) => EXT[x.type] && fs.existsSync(this.fileOf(x)));
    if (here.length !== this.list.length) {
      console.warn(`[scene] ${this.list.length - here.length} picture(s)/video(s) missing from ${this.dir}; removed from the list`);
      store.data.sceneMedia = here;
      store.save();
    }
    // Videos uploaded before lengths were measured.
    setTimeout(() => this.list.filter((x) => x.kind === 'video' && x.duration == null).forEach((x) => this._measure(x)), 2000).unref?.();
  }
  async _measure(it) {
    if (!this.probe) return;
    const d = await this.probe(this.fileOf(it)).catch(() => null);
    const cur = this.list.find((x) => x.id === it.id);
    if (!cur) return;
    cur.duration = Number.isFinite(d) && d > 0 ? Math.round(d * 10) / 10 : 0;
    this.store.save();
  }
  get list() {
    return this.store.data.sceneMedia;
  }
  find(id) {
    const it = this.list.find((x) => x.id === id);
    if (!it) throw new HttpError(404, 'Picture or video not found');
    return it;
  }
  fileOf(it) {
    return path.join(this.dir, `${it.id}.${EXT[it.type]}`);
  }

  /** Streams the request body to disk, checks it, and adds it at the end of the list. */
  async add(req, name, { breaks = true } = {}) {
    const room = this.room();
    const all = sizeText(MAX_TOTAL);
    const one = sizeText(MAX_FILE);
    const declared = Number(req.headers['content-length']);
    if (declared > room) throw new HttpError(413, declared > MAX_FILE ? `That file is larger than ${one}` : `Not enough room left (${all} in all): delete something first`);
    fs.mkdirSync(this.dir, { recursive: true });
    const id = crypto.randomUUID();
    const tmp = path.join(this.dir, `.${id}.part`);
    const head = [];
    let size = 0;
    try {
      await new Promise((resolve, reject) => {
        const out = fs.createWriteStream(tmp, { mode: 0o644 });
        req.on('data', (c) => {
          size += c.length;
          if (head.length < 1 || Buffer.concat(head).length < 16) head.push(c);
          if (size > room) {
            req.unpipe(out);
            out.destroy();
            reject(new HttpError(413, size > MAX_FILE ? `That file is larger than ${one}` : `Not enough room left (${all} in all)`));
            req.resume();
          }
        });
        req.on('error', reject);
        out.on('error', reject);
        out.on('finish', resolve);
        req.pipe(out);
      });
      const type = sniff(Buffer.concat(head).subarray(0, 16));
      return await this._keep(tmp, { id, type, size, name, breaks });
    } catch (e) {
      fs.rmSync(tmp, { force: true });
      throw e;
    }
  }

  /** Room for one more file: how many bytes it may have (throws when the library is full). */
  room() {
    if (this.list.length >= MAX_ITEMS) throw new HttpError(400, `Up to ${MAX_ITEMS} pictures and videos`);
    const used = this.list.reduce((t, x) => t + (x.size || 0), 0);
    const room = Math.min(MAX_FILE, MAX_TOTAL - used);
    if (room <= 0) throw new HttpError(400, `No room left (${sizeText(MAX_TOTAL)} in all): delete something first`);
    return room;
  }

  /**
   * Takes in a file that is already on disk (a YouTube download, see youtube.js): checks its type and
   * size like an upload, then moves it into the library. The file is gone afterwards either way.
   * source: where it came from ({ type: 'youtube', id, url, title }), shown in the library.
   */
  async adopt(file, { name, breaks = true, source = null } = {}) {
    try {
      const room = this.room();
      const size = fs.statSync(file).size;
      if (size > room) throw new HttpError(413, size > MAX_FILE ? `That video is larger than ${sizeText(MAX_FILE)}` : `Not enough room left (${sizeText(MAX_TOTAL)} in all): delete something first`);
      const head = Buffer.alloc(16);
      const fd = fs.openSync(file, 'r');
      try {
        fs.readSync(fd, head, 0, 16, 0);
      } finally {
        fs.closeSync(fd);
      }
      const type = sniff(head);
      fs.mkdirSync(this.dir, { recursive: true });
      const id = crypto.randomUUID();
      const tmp = path.join(this.dir, `.${id}.part`);
      fs.renameSync(file, tmp); // same disk (DATA_DIR): instant
      try {
        return await this._keep(tmp, { id, type, size, name, breaks, source });
      } catch (e) {
        fs.rmSync(tmp, { force: true });
        throw e;
      }
    } finally {
      fs.rmSync(file, { force: true });
    }
  }

  async _keep(tmp, { id, type, size, name, breaks, source = null }) {
    const it = {
      id,
      name: String(name || '').trim().slice(0, 60) || (type.startsWith('video') ? 'Video' : 'Picture'),
      kind: type.startsWith('video') ? 'video' : 'image',
      type,
      size,
      seconds: null, // pictures: the Scene's full-screen time; videos: once through
      enabled: Boolean(breaks), // in the breaks' rotation (ads and programs pick from the library too)
      sound: false, // a video's own sound goes out on the stream (the node's audio turned down under it)
      duration: null, // a video's length in seconds, measured after the upload
      ...(source ? { source } : {}),
      createdAt: new Date().toISOString(),
    };
    fs.renameSync(tmp, this.fileOf(it));
    this.list.push(it);
    this.store.save();
    if (it.kind === 'video') await this._measure(it);
    return this.list.find((x) => x.id === it.id) || it;
  }

  update(id, b = {}) {
    const it = this.find(id);
    if (b.name !== undefined) it.name = String(b.name).trim().slice(0, 60) || it.name;
    if (b.enabled !== undefined) it.enabled = Boolean(b.enabled);
    if (b.sound !== undefined) it.sound = Boolean(b.sound) && it.kind === 'video';
    if (b.seconds !== undefined) {
      const n = Math.round(Number(b.seconds));
      it.seconds = b.seconds === null || b.seconds === '' || !Number.isFinite(n) || n <= 0 ? null : Math.min(MAX_SECONDS, Math.max(3, n));
    }
    this.store.save();
    return it;
  }

  /** New order: the ids in the order wanted (unknown ids ignored, missing ones kept at the end). */
  order(ids = []) {
    const rank = new Map((Array.isArray(ids) ? ids : []).map((id, i) => [id, i]));
    this.list.sort((a, b) => (rank.get(a.id) ?? 1e9) - (rank.get(b.id) ?? 1e9));
    this.store.save();
    return this.list;
  }

  remove(id) {
    const it = this.find(id);
    fs.rmSync(this.fileOf(it), { force: true });
    this.store.data.sceneMedia = this.list.filter((x) => x !== it);
    this.store.save();
    this.onRemove?.(id);
    return { ok: true };
  }

  /** What the Scene page plays, in order. */
  playlist() {
    return this.list.filter((x) => x.enabled).map((x) => ({ id: x.id, kind: x.kind, seconds: x.seconds, sound: Boolean(x.sound), duration: x.duration || null }));
  }
}

/** Limits for the dashboard's text. */
const limits = () => ({ file: MAX_FILE, total: MAX_TOTAL, items: MAX_ITEMS, fileText: sizeText(MAX_FILE), totalText: sizeText(MAX_TOTAL) });

module.exports = { SceneMedia, sniff, MAX_SECONDS, limits };

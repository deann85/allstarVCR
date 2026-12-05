'use strict';
/**
 * TV station: what runs on the Scene besides the guide and the breaks, the way a small station's
 * master control would run it:
 *   - sponsor spots: full-screen ads played at the start of a break (an ad "pod") and banner ads
 *     shown over the guide, each with dates, days, hours and a limit per hour;
 *   - programs: a video or a playlist at set times, or when a net starts (an intro bumper);
 *   - lower thirds: who is talking, the net and its net control, and the operator's own;
 *   - a news ticker, a station bug (the logo in a corner) and slates ("We'll be right back");
 *   - the stream's picture: 720p or 1080p, frames a second, bitrate, the graphics chip;
 *   - the as-run log: what played when, proof of play for sponsors.
 *
 * The Scene page (frontend/src/views/Scene.vue) does the showing; this decides what is allowed now
 * and keeps the log. Pictures and videos come from the Scene's library (scene-media.js).
 *
 * The operator's buttons in the control room ("take" a lower third now, start a break now, skip,
 * a slate) are "cues": numbered, kept for a minute, read by the page every second.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { ctParts, zonedToUtc } = require('./time');
const { addDays, toMin } = require('./schedule-utils');
const { HttpError } = require('./validate');

const ARM = /^arm/.test(process.arch);
const DAY_MS = 864e5;
const KEEP_DAYS = 400; // the as-run log keeps a little over a year (a sponsor's yearly report)
const MAX_ADS = 100;
const MAX_PROGRAMS = 100;
const MAX_THIRDS = 50;
const MAX_TICKER = 30;
const MAX_PROGRAM_ITEMS = 50;

const OUTPUT_DEFAULTS = ARM ? { size: '720', fps: 15, kbps: 2500, hw: false } : { size: '1080', fps: 30, kbps: 4500, hw: true };
const DEFAULTS = {
  output: OUTPUT_DEFAULTS,
  breaks: { adsPerBreak: 2 }, // the most ads in one break, before the radar or the operator's picture
  banner: { on: true, seconds: 15 }, // banner ads over the guide take turns this often
  ticker: { on: false, speed: 90, alerts: true, nextNet: true, sponsors: true, items: [] },
  bug: { on: true, corner: 'tr', opacity: 70 },
  thirds: { talker: true, net: true, netEvery: 15, seconds: 8 },
};

const clampInt = (v, lo, hi, d) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d;
};
const text = (v, max = 120) => String(v ?? '').replace(/[\r\n\0]/g, ' ').trim().slice(0, max);
const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
const isTime = (v) => /^([01]\d|2[0-3]):[0-5]\d$/.test(String(v || ''));
const dayList = (v) => [...new Set((Array.isArray(v) ? v : []).map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))].sort();
const newId = () => crypto.randomUUID();
const dowOf = (date) => new Date(`${date}T12:00:00Z`).getUTCDay();

function sanitizeSettings(b = {}, cur = DEFAULTS) {
  const o = { ...cur.output, ...(b.output || {}) };
  const t = { ...cur.ticker, ...(b.ticker || {}) };
  const g = { ...cur.bug, ...(b.bug || {}) };
  const th = { ...cur.thirds, ...(b.thirds || {}) };
  const bn = { ...cur.banner, ...(b.banner || {}) };
  const br = { ...cur.breaks, ...(b.breaks || {}) };
  return {
    output: {
      size: o.size === '1080' ? '1080' : '720',
      fps: Number(o.fps) === 30 ? 30 : 15,
      kbps: clampInt(o.kbps, 1000, 9000, OUTPUT_DEFAULTS.kbps),
      hw: Boolean(o.hw),
    },
    breaks: { adsPerBreak: clampInt(br.adsPerBreak, 0, 6, 2) },
    banner: { on: bn.on !== false, seconds: clampInt(bn.seconds, 5, 120, 15) },
    ticker: {
      on: Boolean(t.on),
      speed: clampInt(t.speed, 30, 240, 90),
      alerts: t.alerts !== false,
      nextNet: t.nextNet !== false,
      sponsors: t.sponsors !== false,
      items: (Array.isArray(t.items) ? t.items : [])
        .map((x) => ({ id: /^[\w-]{1,40}$/.test(x?.id || '') ? x.id : newId(), text: text(x?.text, 200), on: x?.on !== false }))
        .filter((x) => x.text)
        .slice(0, MAX_TICKER),
    },
    bug: { on: g.on !== false, corner: ['tl', 'tr', 'bl', 'br'].includes(g.corner) ? g.corner : 'tr', opacity: clampInt(g.opacity, 15, 100, 70) },
    thirds: { talker: th.talker !== false, net: th.net !== false, netEvery: clampInt(th.netEvery, 0, 120, 15), seconds: clampInt(th.seconds, 4, 30, 8) },
  };
}

/** When an ad, program or lower third runs: dates, days of the week, hours (all optional). */
function sanitizeWindow(b = {}) {
  const from = isTime(b.from) ? b.from : '';
  const to = isTime(b.to) ? b.to : '';
  return {
    startDate: isDate(b.startDate) ? b.startDate : '',
    endDate: isDate(b.endDate) ? b.endDate : '',
    days: dayList(b.days),
    from: from && to ? from : '',
    to: from && to ? to : '',
  };
}
/** Is `now` inside the window? Hours may cross midnight (22:00-02:00). */
function inWindow(w, tz, now = new Date()) {
  const p = ctParts(tz, now);
  if (w.startDate && p.date < w.startDate) return false;
  if (w.endDate && p.date > w.endDate) return false;
  const min = p.h * 60 + p.mi;
  let day = p.date;
  if (w.from && w.to) {
    const a = toMin(w.from);
    const b = toMin(w.to);
    if (a < b) {
      if (min < a || min >= b) return false;
    } else if (a > b) {
      if (min < a && min >= b) return false;
      if (min < b) day = addDays(p.date, -1); // after midnight: the day it started counts
    }
  }
  return !w.days.length || w.days.includes(dowOf(day));
}

function sanitizeAd(b = {}, mediaOk) {
  const mediaId = String(b.mediaId || '');
  if (!mediaOk(mediaId)) throw new HttpError(400, 'Pick a picture or video for the ad');
  return {
    name: text(b.name, 60) || 'Ad',
    sponsor: text(b.sponsor, 60),
    mediaId,
    placement: b.placement === 'banner' ? 'banner' : 'break',
    ...sanitizeWindow(b),
    maxPerHour: clampInt(b.maxPerHour, 0, 60, 0), // 0 = no limit
    weight: clampInt(b.weight, 1, 10, 1), // more often than the others
    enabled: b.enabled !== false,
  };
}

function sanitizeProgram(b = {}, mediaOk) {
  const items = (Array.isArray(b.mediaIds) ? b.mediaIds : []).map(String).filter(mediaOk).slice(0, MAX_PROGRAM_ITEMS);
  if (!items.length) throw new HttpError(400, 'Add at least one picture or video to the program');
  const when = b.when === 'net' ? 'net' : 'time';
  if (when === 'time' && !isTime(b.time)) throw new HttpError(400, 'Give the time the program starts');
  return {
    name: text(b.name, 60) || 'Program',
    mediaIds: items,
    when,
    time: isTime(b.time) ? b.time : '',
    date: isDate(b.date) ? b.date : '', // one day only; else the days of the week (none = every day)
    days: dayList(b.days),
    scheduleId: when === 'net' ? text(b.scheduleId, 60) : '', // '' = any net
    enabled: b.enabled !== false,
  };
}

function sanitizeThird(b = {}) {
  const line1 = text(b.line1, 70);
  if (!line1) throw new HttpError(400, 'Give the lower third a top line');
  return {
    line1,
    line2: text(b.line2, 90),
    every: clampInt(b.every, 0, 240, 0), // minutes; 0 = only when taken from the control room
    ...sanitizeWindow(b),
    enabled: b.enabled !== false,
  };
}

class TvStation {
  /** media: SceneMedia (the library); tz: () => the node's time zone */
  constructor({ store, dataDir, media, tz }) {
    Object.assign(this, { store, media, tz });
    this.logFile = path.join(dataDir, 'tv-asrun.jsonl');
    if (!store.data.tv || typeof store.data.tv !== 'object') store.data.tv = {};
    const d = store.data.tv;
    for (const k of ['ads', 'programs', 'thirds']) if (!Array.isArray(d[k])) d[k] = [];
    d.settings = sanitizeSettings(d.settings || {}, DEFAULTS);
    this.cues = []; // [{ n, at, type, ... }]
    this.cueN = Date.now(); // numbers keep rising across restarts, so a page never takes an old cue again
    this.slate = null; // { text, sub } while a slate is up
    this.manual = null; // { id, at } a program started from the control room
    this.skipped = new Set(); // "<id>@<start ms>": showings cut short from the control room
    this.recent = []; // [{ t, kind, id }] the last hour of ad plays (the per-hour limits)
    this._loadRecent();
    this._prune();
  }
  get data() {
    return this.store.data.tv;
  }
  get settings() {
    return this.data.settings;
  }
  saveSettings(b) {
    this.data.settings = sanitizeSettings(b, this.settings);
    this.store.save();
    return this.settings;
  }
  mediaOk = (id) => Boolean(this.media.list.find((m) => m.id === id));

  // ------------------------------------------------------------ ads, programs, lower thirds

  _list(kind) {
    return this.data[kind];
  }
  add(kind, b) {
    const max = { ads: MAX_ADS, programs: MAX_PROGRAMS, thirds: MAX_THIRDS }[kind];
    if (this._list(kind).length >= max) throw new HttpError(400, `Up to ${max}`);
    const it = { id: newId(), ...this._clean(kind, b), createdAt: new Date().toISOString() };
    this._list(kind).push(it);
    this.store.save();
    return it;
  }
  update(kind, id, b) {
    const it = this._find(kind, id);
    Object.assign(it, this._clean(kind, { ...it, ...b }));
    this.store.save();
    return it;
  }
  remove(kind, id) {
    const it = this._find(kind, id);
    this.data[kind] = this._list(kind).filter((x) => x !== it);
    this.store.save();
    return { ok: true };
  }
  _find(kind, id) {
    const it = this._list(kind).find((x) => x.id === id);
    if (!it) throw new HttpError(404, 'Not found');
    return it;
  }
  _clean(kind, b) {
    if (kind === 'ads') return sanitizeAd(b, this.mediaOk);
    if (kind === 'programs') return sanitizeProgram(b, this.mediaOk);
    return sanitizeThird(b);
  }
  /** A picture or video left the library: drop it from the ads and programs that used it. */
  forgetMedia(id) {
    const d = this.data;
    d.ads = d.ads.filter((a) => a.mediaId !== id);
    for (const p of d.programs) p.mediaIds = p.mediaIds.filter((m) => m !== id);
    d.programs = d.programs.filter((p) => p.mediaIds.length);
    this.store.save();
  }
  /** What uses a library item (shown before deleting it). */
  usesOf(id) {
    return [...this.data.ads.filter((a) => a.mediaId === id).map((a) => `ad "${a.name}"`), ...this.data.programs.filter((p) => p.mediaIds.includes(id)).map((p) => `program "${p.name}"`)];
  }

  // ------------------------------------------------------------ what may run now

  _media(id) {
    return this.media.list.find((m) => m.id === id) || null;
  }
  /** Seconds a library item plays: a video its length (or its loop time), a picture its own time or `still`. */
  lengthOf(m, still = 20) {
    if (!m) return 0;
    if (m.kind === 'image') return m.seconds || still;
    return m.seconds || m.duration || 30;
  }
  playsThisHour(id, now = Date.now()) {
    return this.recent.filter((r) => r.id === id && now - r.t < 3600e3).length;
  }
  /** Ads that may play right now, with what the page needs to show them. */
  adsNow(now = new Date()) {
    const tz = this.tz();
    const t = now.getTime();
    return this.data.ads
      .filter((a) => a.enabled && inWindow(a, tz, now) && (!a.maxPerHour || this.playsThisHour(a.id, t) < a.maxPerHour))
      .map((a) => {
        const m = this._media(a.mediaId);
        return m && { id: a.id, name: a.name, sponsor: a.sponsor, placement: a.placement, weight: a.weight, media: { id: m.id, kind: m.kind, seconds: m.seconds, duration: m.duration || null, sound: Boolean(m.sound) } };
      })
      .filter(Boolean);
  }

  /**
   * The program on the air now, if any: { id, name, startAt, items: [{ id, kind, length, sound, at }] }
   * (`at` = seconds from the program's start). `starts` = when nets start (Dates), for the
   * "when a net starts" programs: [{ at: Date, scheduleId }].
   */
  programNow(now = new Date(), starts = [], still = 20) {
    const tz = this.tz();
    const t = now.getTime();
    const today = ctParts(tz, now).date;
    let best = null;
    for (const p of this.data.programs) {
      if (!p.enabled && this.manual?.id !== p.id) continue;
      const items = [];
      let at = 0;
      for (const id of p.mediaIds) {
        const m = this._media(id);
        if (!m) continue;
        const length = this.lengthOf(m, still);
        items.push({ id: m.id, kind: m.kind, length, loop: m.kind === 'video' && Boolean(m.seconds), sound: Boolean(m.sound), at });
        at += length;
      }
      if (!items.length) continue;
      const total = at;
      const begins = [];
      if (p.when === 'time') {
        // Today's showing and yesterday's (a long program that started before midnight).
        for (const date of [addDays(today, -1), today]) {
          if (p.date ? date !== p.date : p.days.length && !p.days.includes(dowOf(date))) continue;
          begins.push(zonedToUtc(date, p.time, tz).getTime());
        }
      } else {
        for (const s of starts) if (!p.scheduleId || s.scheduleId === p.scheduleId) begins.push(new Date(s.at).getTime());
      }
      if (!p.enabled) begins.length = 0; // a turned-off program only plays when started by hand
      if (this.manual?.id === p.id) begins.push(this.manual.at);
      for (const b of begins) {
        if (this.skipped.has(`${p.id}@${b}`)) continue;
        if (t >= b && t < b + total * 1000 && (!best || b > best.b)) best = { b, p, items, total };
      }
    }
    if (!best) return null;
    return { id: best.p.id, name: best.p.name, startAt: new Date(best.b).toISOString(), length: best.total, items: best.items };
  }

  /** The operator's lower thirds that are due now (every N minutes, inside their window). */
  thirdsNow(now = new Date()) {
    const tz = this.tz();
    return this.data.thirds.filter((x) => x.enabled && x.every && inWindow(x, tz, now)).map((x) => ({ id: x.id, line1: x.line1, line2: x.line2, every: x.every }));
  }

  /** Everything the Scene page needs from here, added to its data. */
  view(now = new Date(), starts = [], still = 20) {
    const s = this.settings;
    const ads = this.adsNow(now);
    return {
      settings: { breaks: s.breaks, banner: s.banner, ticker: { ...s.ticker, items: s.ticker.items.filter((i) => i.on).map((i) => i.text) }, bug: s.bug, thirds: s.thirds },
      ads,
      sponsors: [...new Set(ads.map((a) => a.sponsor).filter(Boolean))],
      program: this.programNow(now, starts, still),
      thirds: this.thirdsNow(now),
      slate: this.slate,
    };
  }

  // ------------------------------------------------------------ the control room's cues

  cue(b = {}) {
    const type = String(b.type || '');
    let c;
    if (type === 'third') {
      const line1 = text(b.line1, 70);
      if (!line1) throw new HttpError(400, 'Give the lower third a top line');
      c = { type, line1, line2: text(b.line2, 90), seconds: clampInt(b.seconds, 3, 60, this.settings.thirds.seconds) };
    } else if (type === 'skip') {
      // A program on the air ends now (the page skips a break's picture or ad itself).
      const on = this.programNow();
      if (on) {
        this.skipped.add(`${on.id}@${Date.parse(on.startAt)}`);
        if (this.manual?.id === on.id) this.manual = null;
      }
      c = { type };
    } else if (type === 'break' || type === 'clear') c = { type };
    else if (type === 'ad') {
      const a = this._find('ads', String(b.id || ''));
      c = { type, id: a.id };
    } else if (type === 'program') {
      const p = this._find('programs', String(b.id || ''));
      this.manual = { id: p.id, at: Date.now() };
      c = { type, id: p.id };
    } else throw new HttpError(400, 'Unknown cue');
    c.n = ++this.cueN;
    c.at = Date.now();
    this.cues.push(c);
    this.cues = this.cues.filter((x) => Date.now() - x.at < 60e3).slice(-30);
    return c;
  }
  /** Cues after `since` (a page that just loaded gives none and gets only the newest number). */
  cuesSince(since) {
    const n = Number(since);
    return { n: this.cueN, cues: Number.isFinite(n) && n > 0 ? this.cues.filter((c) => c.n > n) : [], slate: this.slate };
  }
  setSlate(b) {
    if (!b || b.off) this.slate = null;
    else this.slate = { text: text(b.text, 60) || 'We’ll be right back', sub: text(b.sub, 90) };
    return { slate: this.slate };
  }

  // ------------------------------------------------------------ as-run log

  /** The page says something went on the air. Returns the library item when its sound should play. */
  played(b = {}) {
    const kind = ['ad', 'program', 'break', 'third', 'slate'].includes(b.kind) ? b.kind : null;
    if (!kind) throw new HttpError(400, 'Unknown kind');
    const row = { t: new Date().toISOString(), kind };
    if (kind === 'ad') {
      const a = this.data.ads.find((x) => x.id === b.id);
      if (!a) throw new HttpError(404, 'Not found');
      Object.assign(row, { id: a.id, name: a.name, sponsor: a.sponsor, placement: a.placement });
      this.recent.push({ t: Date.now(), id: a.id });
      this.recent = this.recent.filter((r) => Date.now() - r.t < 3600e3);
    } else if (kind === 'program') {
      const p = this.data.programs.find((x) => x.id === b.id);
      if (!p) throw new HttpError(404, 'Not found');
      Object.assign(row, { id: p.id, name: p.name });
    } else if (kind === 'third') Object.assign(row, { name: text(b.name, 160) });
    else if (kind === 'slate') Object.assign(row, { name: text(b.name, 160) });
    const m = b.mediaId ? this._media(String(b.mediaId)) : null;
    if (m) Object.assign(row, { media: m.name, mediaId: m.id });
    if (kind === 'break' && !m) row.name = 'Radar';
    try {
      fs.appendFileSync(this.logFile, `${JSON.stringify(row)}\n`);
    } catch (e) {
      console.warn(`[tv] as-run log: ${e.message}`);
    }
    return row;
  }
  _rows() {
    try {
      return fs
        .readFileSync(this.logFile, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => {
          try {
            return JSON.parse(l);
          } catch {
            return null;
          }
        })
        .filter(Boolean);
    } catch {
      return [];
    }
  }
  _loadRecent() {
    const now = Date.now();
    this.recent = this._rows()
      .filter((r) => r.kind === 'ad' && now - Date.parse(r.t) < 3600e3)
      .map((r) => ({ t: Date.parse(r.t), id: r.id }));
  }
  _prune() {
    const rows = this._rows();
    const keep = rows.filter((r) => Date.now() - Date.parse(r.t) < KEEP_DAYS * DAY_MS);
    if (keep.length === rows.length) return;
    try {
      fs.writeFileSync(this.logFile, keep.map((r) => JSON.stringify(r)).join('\n') + (keep.length ? '\n' : ''));
    } catch {
      /* next start */
    }
  }
  /** The log between two dates (node time, inclusive), newest first; `sponsor` and `kind` narrow it. */
  asRun({ from = '', to = '', sponsor = '', kind = '' } = {}) {
    const tz = this.tz();
    return this._rows()
      .filter((r) => {
        const d = ctParts(tz, new Date(r.t)).date;
        return (!isDate(from) || d >= from) && (!isDate(to) || d <= to) && (!sponsor || r.sponsor === sponsor) && (!kind || r.kind === kind);
      })
      .reverse();
  }
  asRunCsv(q) {
    const tz = this.tz();
    const esc = (v) => (/[",\n]/.test(String(v ?? '')) ? `"${String(v).replace(/"/g, '""')}"` : String(v ?? ''));
    const lines = [['Date', 'Time', 'Kind', 'Name', 'Sponsor', 'Placement', 'Picture or video'].join(',')];
    for (const r of this.asRun(q)) {
      const p = ctParts(tz, new Date(r.t));
      const time = `${String(p.h).padStart(2, '0')}:${String(p.mi).padStart(2, '0')}:${String(p.s).padStart(2, '0')}`;
      lines.push([p.date, time, r.kind, r.name, r.sponsor, r.placement, r.media].map(esc).join(','));
    }
    return `${lines.join('\r\n')}\r\n`;
  }
}

module.exports = { TvStation, sanitizeSettings, inWindow, DEFAULTS, OUTPUT_DEFAULTS, ARM };

'use strict';
/**
 * "allstarVCR x.y is available": reads <UPDATE_URL>/latest.json (published with the apt repository by
 * packaging/make-repo.py) every few hours and compares it with the running version.
 *
 * Installing is not done here: the dashboard runs as a non-root user. "Update now" drops
 * DATA_DIR/update-request, which allstarvcr-update.path turns into a run of bin/update-dashboard.sh.
 */
const fs = require('fs');
const path = require('path');

const SOURCES = '/etc/apt/sources.list.d/allstarvcr.sources';
// Parked by the first boot until the repository answers; the updater turns it on (update-dashboard.sh).
const PARKED = '/etc/allstarvcr/allstarvcr.sources';

/** Debian-style comparison for the versions we publish (1.2.3, 1.2.3~rc1, 1.2.3+fix1, 1.2.3-2). */
function compareVersions(a, b) {
  const order = (c) => (c === '~' ? -1 : /\d/.test(c) ? 0 : /[A-Za-z]/.test(c) ? c.charCodeAt(0) : c.charCodeAt(0) + 256);
  const part = (x, y) => {
    while (x || y) {
      const nx = x.match(/^\D*/)[0];
      const ny = y.match(/^\D*/)[0];
      for (let i = 0; i < Math.max(nx.length, ny.length); i++) {
        const cx = i < nx.length ? order(nx[i]) : 0;
        const cy = i < ny.length ? order(ny[i]) : 0;
        if (cx !== cy) return cx < cy ? -1 : 1;
      }
      x = x.slice(nx.length);
      y = y.slice(ny.length);
      const dx = x.match(/^\d*/)[0];
      const dy = y.match(/^\d*/)[0];
      if (Number(dx || 0) !== Number(dy || 0)) return Number(dx || 0) < Number(dy || 0) ? -1 : 1;
      x = x.slice(dx.length);
      y = y.slice(dy.length);
    }
    return 0;
  };
  const split = (v) => {
    const [e, rest] = v.includes(':') ? [Number(v.split(':')[0]), v.slice(v.indexOf(':') + 1)] : [0, v];
    const i = rest.lastIndexOf('-');
    return i < 0 ? [e, rest, '0'] : [e, rest.slice(0, i), rest.slice(i + 1)];
  };
  const [ea, ua, ra] = split(String(a));
  const [eb, ub, rb] = split(String(b));
  if (ea !== eb) return ea < eb ? -1 : 1;
  return part(ua, ub) || part(ra, rb);
}

class ReleaseCheck {
  constructor(cfg, { fetchImpl = globalThis.fetch, sourcesFile = SOURCES, parkedFile = PARKED } = {}) {
    this.cfg = cfg;
    this.fetch = fetchImpl;
    this.sourcesFile = sourcesFile;
    this.parkedFile = parkedFile;
    this.latest = null;
    this.timer = null;
  }

  get requestFile() {
    return path.join(this.cfg.dataDir, 'update-request');
  }

  /** Beta testing (DATA_DIR/beta.json, written by the root helper): { joined, login } or null. */
  get beta() {
    try {
      const b = JSON.parse(fs.readFileSync(path.join(this.cfg.dataDir, 'beta.json'), 'utf8'));
      return b && b.joined ? { joined: true, login: String(b.login || '') } : null;
    } catch {
      return null;
    }
  }

  get info() {
    // Beta testers: the newer of the release and the latest beta build.
    let l = this.latest;
    const b = this.latestBeta;
    if (this.beta && b?.version && (!l?.version || compareVersions(b.version, l.version) > 0)) l = { ...l, ...b, beta: true };
    return {
      current: this.cfg.version,
      latest: l?.version || null,
      notes: l?.notes || '',
      published: l?.published || null,
      checkedAt: l?.checkedAt || null,
      error: l?.error || null,
      available: Boolean(l?.version && compareVersions(l.version, this.cfg.version) > 0),
      // Without the apt source the node can't install releases (installs made before the repository existed).
      // A parked source counts: Update now runs the updater, which turns it on once the repository answers.
      repoConfigured: fs.existsSync(this.sourcesFile) || fs.existsSync(this.parkedFile),
      requested: fs.existsSync(this.requestFile),
      beta: Boolean(l?.beta),
      // seconds this node's clock is ahead (+) or behind (-) the update server's; null = not known yet
      clockOffSec: this.clock ? this.clock.offSec : null,
    };
  }

  async check() {
    const url = `${this.cfg.updateUrl.replace(/\/+$/, '')}/latest.json`;
    try {
      const t0 = Date.now();
      const r = await this.fetch(url, { signal: AbortSignal.timeout(10e3), headers: { 'User-Agent': `allstarVCR/${this.cfg.version}` } });
      this._clock(r, t0, Date.now());
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const j = await r.json();
      if (!/^[0-9][0-9A-Za-z.+~:-]*$/.test(String(j.version || ''))) throw new Error('bad latest.json');
      this.latest = { version: j.version, notes: String(j.notes || '').slice(0, 2000), published: j.published || null, checkedAt: new Date().toISOString() };
    } catch (e) {
      this.latest = { ...(this.latest || {}), error: `Could not check ${url}: ${e.message}`, checkedAt: new Date().toISOString() };
    }
    if (this.beta) {
      // Version and notes only: public, no tester code needed (the packages themselves are protected).
      try {
        const r = await this.fetch(url.replace(/latest\.json$/, 'latest-beta.json'), {
          signal: AbortSignal.timeout(10e3),
          headers: { 'User-Agent': `allstarVCR/${this.cfg.version}` },
        });
        const j = r.ok ? await r.json() : null;
        this.latestBeta = j && /^[0-9][0-9A-Za-z.+~:-]*$/.test(String(j.version || '')) ? { version: j.version, notes: String(j.notes || '').slice(0, 2000), published: j.published || null } : null;
      } catch {
        this.latestBeta = null;
      }
    } else {
      this.latestBeta = null;
    }
    return this.info;
  }

  /**
   * How far this node's clock is from the update server's (its HTTP Date, to the second). A clock that is
   * off makes schedules run at the wrong time and apt refuse new updates ("not valid yet").
   */
  _clock(r, t0, t1) {
    const d = Date.parse(r?.headers?.get?.('date') || '');
    if (!Number.isFinite(d) || t1 - t0 > 5000) return; // no header, or too slow an answer to tell
    // Date is truncated to the second: compare with the middle of the request, allowing that second.
    const off = (t0 + t1) / 2 - (d + 500);
    this.clock = { offSec: Math.round(off / 1000), checkedAt: new Date().toISOString() };
  }

  start(everyMs = 6 * 3600e3) {
    if (!this.cfg.updateUrl) return this;
    setTimeout(() => this.check(), 60e3).unref();
    this.timer = setInterval(() => this.check(), everyMs);
    this.timer.unref();
    return this;
  }

  /** "Update now": the root-side path unit picks this file up (and deletes it). */
  request() {
    fs.mkdirSync(this.cfg.dataDir, { recursive: true });
    fs.writeFileSync(this.requestFile, `${new Date().toISOString()}\n`);
    return this.info;
  }
}

module.exports = { ReleaseCheck, compareVersions };

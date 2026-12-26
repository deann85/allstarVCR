'use strict';
/**
 * Node information:
 *  - astdb.txt (ASL node list, "node|callsign|description|location") for callsign/description.
 *  - the AllStarLink API for live online/keyed state (favorites) and where nodes are (network map).
 *    Many nodes are asked for in ONE request (POST /v1/stats/multi-nodes, up to 500 nodes, 3,600 requests an
 *    hour per address), never one request per node: those are limited to 30 a minute per address, shared by
 *    everything behind the same router. Requests are at least GAP apart, answers are cached, and when the
 *    service says "too many requests" (429 + Retry-After) or has trouble, nothing is sent until that time is up.
 *    Limits: https://allstarlink.github.io/developers/api/  Terms: https://allstarlink.org/terms/
 */
const fs = require('fs');
const fsp = require('fs/promises');

const { version } = require('../package.json');

const STATS_TTL = 90e3;
const GAP = 3000; // between two requests: at most 20 a minute, whatever asks
const GATHER = 40; // lookups asked for together go out together
const MAX_NODES = 500; // per request (the API's limit)
const KEEP_OLD = 15 * 60e3; // while the service can't be asked, the last answer is good for this long
const INFO_TTL = 24 * 3600e3;

class NodeDB {
  constructor(cfg) {
    this.cfg = cfg;
    this.astdb = new Map();
    this.astdbMtime = 0;
    this.astdbCheckedAt = 0;
    this.statsCache = new Map(); // node -> { at, value }
    this.wanted = new Map(); // node -> { promise, resolve } waiting for the next request
    this.lastSent = 0;
    this.pausedUntil = 0; // nothing is sent before this (429, or the service is in trouble)
    this.pauseWhy = '';
    this.troubles = 0;
  }

  _parseAstdb(text, mtimeMs) {
    const map = new Map();
    for (const line of text.split(/\r?\n/)) {
      const [node, callsign = '', description = '', location = ''] = line.split('|');
      if (/^\d+$/.test(node)) map.set(node, { callsign: callsign.trim(), description: description.trim(), location: location.trim() });
    }
    this.astdb = map;
    this.astdbMtime = mtimeMs;
    console.log(`[nodedb] loaded ${map.size} nodes from ${this.cfg.astdbPath}`);
  }

  _loadAstdb() {
    if (this._astdbLoading) return; // a reload is already in flight
    if (Date.now() - this.astdbCheckedAt < 60e3) return;
    this.astdbCheckedAt = Date.now();
    let st;
    try {
      st = fs.statSync(this.cfg.astdbPath); // tiny; safe to do synchronously
    } catch {
      return; // astdb is optional
    }
    if (st.mtimeMs === this.astdbMtime) return;
    // First load: synchronous so callsign lookups work the moment the app starts.
    if (this.astdb.size === 0) {
      try {
        this._parseAstdb(fs.readFileSync(this.cfg.astdbPath, 'utf8'), st.mtimeMs);
      } catch {
        /* astdb is optional */
      }
      return;
    }
    // Later reloads run off the event loop: reading 1.5 MB / 40k+ lines with readFileSync blocks
    // node-cron long enough to drop a job, and on a node whose nets start on the hour that means a
    // scheduled connect is simply missed. Reading asynchronously keeps the loop free; lookups use
    // the current table until the new one is ready.
    this._astdbLoading = fsp
      .readFile(this.cfg.astdbPath, 'utf8')
      .then((text) => this._parseAstdb(text, st.mtimeMs))
      .catch(() => {
        /* astdb is optional; keep the table we have */
      })
      .finally(() => {
        this._astdbLoading = null;
      });
  }

  /** astdb.txt only: no network requests (used for bulk enrichment). */
  astdbInfo(node) {
    this._loadAstdb();
    return this.astdb.get(String(node)) || null;
  }

  /** Synchronous best-effort lookup; falls back to (and warms) the stats cache. */
  lookup(node) {
    node = String(node);
    this._loadAstdb();
    const a = this.astdb.get(node);
    if (a) return a;
    const cached = this.statsCache.get(node);
    if (cached?.value && !cached.value.error) {
      const v = cached.value;
      return { callsign: v.callsign, description: v.description, location: v.location };
    }
    if (!cached || Date.now() - cached.at > INFO_TTL) this.stats(node).catch(() => {});
    return null;
  }

  static isPublic(node) {
    // 1000-1999 are private nodes; 7-digit 3xxxxxx are EchoLink; neither is in the ASL stats DB.
    return /^\d{4,6}$/.test(node) && !(node.length === 4 && node[0] === '1');
  }

  /**
   * One node's live state: { node, online, keyed, callsign, description, location, links, updatedAt, lat, lon },
   * or { node, error } ("temporary: true" when it says nothing about the node: ask again later).
   */
  stats(node) {
    node = String(node);
    if (!this.cfg.statsEnabled || !NodeDB.isPublic(node)) {
      const flag = this.cfg.statsEnabled ? { private: true } : { statsDisabled: true };
      return Promise.resolve({ node, ...flag, online: null, keyed: false, ...(this.astdb.get(node) || {}) });
    }
    const c = this.statsCache.get(node);
    if (c && Date.now() - c.at < STATS_TTL) return Promise.resolve(c.value);
    if (this._paused()) return Promise.resolve(this._later(node));
    let w = this.wanted.get(node);
    if (!w) {
      w = {};
      w.promise = new Promise((r) => (w.resolve = r));
      this.wanted.set(node, w);
      this._schedule();
    }
    return w.promise;
  }

  /** Many nodes at once: { node: value }. */
  async statsMany(nodes) {
    const list = [...new Set([...nodes].map(String))];
    const values = await Promise.all(list.map((n) => this.stats(n)));
    return Object.fromEntries(list.map((n, i) => [n, values[i]]));
  }

  _paused() {
    return Date.now() < this.pausedUntil;
  }

  /** No answer now: the last one while it is fresh enough, else an error that isn't about the node. */
  _later(node) {
    const c = this.statsCache.get(node);
    if (c && !c.value.error && Date.now() - c.at < KEEP_OLD) return c.value;
    return { node, error: this.pauseWhy || 'AllStarLink could not be asked just now', temporary: true, online: null, keyed: false };
  }

  _schedule() {
    if (this.timer || !this.wanted.size) return;
    const wait = Math.max(GATHER, this.lastSent + GAP - Date.now());
    this.timer = setTimeout(() => {
      this._send().finally(() => {
        this.timer = null;
        this._schedule();
      });
    }, wait);
  }

  _pause(seconds, why) {
    this.pausedUntil = Date.now() + seconds * 1000;
    this.pauseWhy = why;
    console.warn(`[nodedb] ${why}: no AllStarLink lookups for ${Math.round(seconds)} s`);
  }

  async _send() {
    const batch = [...this.wanted].slice(0, MAX_NODES);
    for (const [n] of batch) this.wanted.delete(n);
    this.lastSent = Date.now();
    try {
      const res = await fetch(this.cfg.statsApi, {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'User-Agent': `allstarVCR/${version}` },
        body: JSON.stringify({ nodes: batch.map(([n]) => Number(n)) }),
        signal: AbortSignal.timeout(15e3),
      });
      if (res.status === 429) {
        this._pause(retryAfter(res.headers?.get?.('retry-after')), 'AllStarLink said too many requests');
      } else if (!res.ok) {
        throw new Error(`AllStarLink answered ${res.status}`);
      } else {
        const nodes = (await res.json())?.nodes;
        if (!nodes || typeof nodes !== 'object') throw new Error('AllStarLink sent an answer that could not be read');
        this.troubles = 0;
        const at = Date.now();
        for (const [n, w] of batch) {
          const value = nodes[n] ? parseStats(n, nodes[n]) : { node: n, error: 'no such node', online: null, keyed: false };
          this.statsCache.set(n, { at, value });
          w.resolve(value);
        }
        return;
      }
    } catch (e) {
      // 30 s, 1, 2, 4, 8, then every 10 minutes until it answers again
      this._pause(Math.min(600, 30 * 2 ** this.troubles++), e.name === 'TimeoutError' ? 'AllStarLink did not answer' : e.message);
    }
    // no answer: everyone waiting hears so, also those who would have been in the next request
    for (const [n, w] of [...batch, ...this.wanted]) w.resolve(this._later(n));
    this.wanted.clear();
  }
}

/** Seconds to wait from a Retry-After header (seconds or a date), a little more to be sure: 5 s to 1 hour. */
function retryAfter(h) {
  const s = /^\d+$/.test(String(h ?? '').trim()) ? Number(h) : (Date.parse(h) - Date.now()) / 1000;
  return Math.min(3600, Math.max(5, (Number.isFinite(s) ? s : 60) + 1));
}

/** One node of the multi-nodes answer. */
function parseStats(node, n) {
  const st = n?.stats || null;
  const updated = Date.parse(st?.updated_at || '');
  const coord = (v, max) => {
    const x = v == null || v === '' ? NaN : Number(v);
    return Number.isFinite(x) && Math.abs(x) <= max ? x : null;
  };
  let lat = coord(n?.latitude, 90);
  let lon = coord(n?.longitude, 180);
  if (lat === null || lon === null || (lat === 0 && lon === 0)) lat = lon = null; // unset nodes sit at 0,0
  // Its links as it reports them: "T2001,R29332" (mode letter and node).
  const to = String(st?.nodes || '').split(',').map((x) => x.trim().replace(/^[A-Za-z]/, '')).filter((x) => /^\d{3,7}$/.test(x));
  const out = {
    node,
    // no stats: off the air, or a node that doesn't report its stats (some hubs): can't tell which
    online: Number.isFinite(updated) ? Date.now() - updated < 15 * 60e3 : null,
    keyed: Boolean(st?.keyed),
    callsign: n?.callsign || '',
    description: [n?.frequency, n?.affiliation === n?.callsign ? '' : n?.affiliation].filter(Boolean).join(' · '),
    location: n?.location || '',
    links: Number(st?.link_count) || to.length,
    updatedAt: Number.isFinite(updated) ? new Date(updated).toISOString() : null,
    lat,
    lon,
  };
  // Who this node is linked to. Not enumerable: a busy hub lists hundreds, and the favorites grid
  // (which sends these values to every browser) has no use for them. The map reads it directly.
  Object.defineProperty(out, 'linkedTo', { value: [...new Set(to)], enumerable: false });
  return out;
}

module.exports = { NodeDB, parseStats, retryAfter };

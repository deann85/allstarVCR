'use strict';
/**
 * Node information:
 *  - astdb.txt (ASL node list, "node|callsign|description|location") for callsign/description.
 *  - stats.allstarlink.org for live online/keyed state (used by the favorites grid),
 *    throttled to roughly one request per second and cached.
 */
const fs = require('fs');
const fsp = require('fs/promises');

const STATS_TTL = 90e3;
const INFO_TTL = 24 * 3600e3;

class NodeDB {
  constructor(cfg) {
    this.cfg = cfg;
    this.astdb = new Map();
    this.astdbMtime = 0;
    this.astdbCheckedAt = 0;
    this.statsCache = new Map(); // node -> { at, value }
    this.queue = Promise.resolve();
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

  stats(node) {
    node = String(node);
    if (!this.cfg.statsEnabled || !NodeDB.isPublic(node)) {
      const flag = this.cfg.statsEnabled ? { private: true } : { statsDisabled: true };
      return Promise.resolve({ node, ...flag, online: null, keyed: false, ...(this.astdb.get(node) || {}) });
    }
    const c = this.statsCache.get(node);
    if (c && Date.now() - c.at < STATS_TTL) return Promise.resolve(c.value);
    // Serialize requests and space them out to be a good citizen on the shared stats server.
    const job = this.queue.then(async () => {
      const again = this.statsCache.get(node);
      if (again && Date.now() - again.at < STATS_TTL) return again.value;
      let value;
      try {
        const res = await fetch(this.cfg.statsApi + encodeURIComponent(node), {
          headers: { Accept: 'application/json', 'User-Agent': 'asl-dashboard/1.0' },
          signal: AbortSignal.timeout(8000),
        });
        if (!res.ok) throw new Error(`stats HTTP ${res.status}`);
        value = parseStats(node, await res.json());
      } catch (e) {
        value = { node, error: e.message, online: null, keyed: false };
      }
      this.statsCache.set(node, { at: Date.now(), value });
      await new Promise((r) => setTimeout(r, 1100));
      return value;
    });
    this.queue = job.catch(() => {});
    return job;
  }
}

function parseStats(node, json) {
  const d = json?.stats?.data || {};
  const n = json?.node || {};
  const server = n.server || {};
  const updated = Date.parse(json?.stats?.updated_at || '');
  const online = Number.isFinite(updated) ? Date.now() - updated < 15 * 60e3 : n.Status ? n.Status === 'Active' : null;
  const links = Array.isArray(d.linkedNodes) ? d.linkedNodes.length : Array.isArray(d.links) ? d.links.length : 0;
  // Where the node is (the service spells it "Logitude"), for the network map.
  const coord = (v, max) => {
    const n = Number.parseFloat(v);
    return Number.isFinite(n) && Math.abs(n) <= max ? n : null;
  };
  let lat = coord(server.Latitude, 90);
  let lon = coord(server.Logitude ?? server.Longitude ?? server.Longtitude, 180);
  if (lat === null || lon === null || (lat === 0 && lon === 0)) lat = lon = null; // unset nodes sit at 0,0
  const out = {
    node,
    online,
    keyed: Boolean(d.keyed),
    callsign: n.callsign || n.user_ID || '',
    description: [n.node_frequency, server.SiteName].filter(Boolean).join(' · '),
    location: server.Location || '',
    links,
    updatedAt: Number.isFinite(updated) ? new Date(updated).toISOString() : null,
    lat,
    lon,
  };
  // Who this node is linked to. Not enumerable: a busy hub lists hundreds, and the favorites grid
  // (which sends these values to every browser) has no use for them. The map reads it directly.
  const to = (Array.isArray(d.links) ? d.links : Array.isArray(d.linkedNodes) ? d.linkedNodes.map((x) => x?.name) : [])
    .map((x) => String(x ?? '').replace(/^[A-Za-z]/, ''))
    .filter((x) => /^\d{3,7}$/.test(x));
  Object.defineProperty(out, 'linkedTo', { value: [...new Set(to)], enumerable: false });
  return out;
}

module.exports = { NodeDB, parseStats };

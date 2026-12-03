'use strict';
/**
 * The network map: where this station's nodes and everything linked to them are, and who is linked
 * to whom.
 *
 *  - Links from this station are live from Asterisk (node-control.js): direct links with their
 *    mode, how long they've been up and whether they're keyed, plus the whole list of nodes in the
 *    connected network (`linkedNodes`).
 *  - Where a node is (and which nodes it is linked to) comes from the public AllStarLink stats
 *    service, one node at a time through nodedb.js (about one request a second). The answers are
 *    kept in DATA_DIR/nodepos.json, because a node doesn't move: opening the map again is instant.
 *    Nothing is requested while nobody has the map open.
 *  - A station's own spot can be typed in (grid square or "lat, lon") for a node the service
 *    doesn't know or that has no coordinates.
 */
const fs = require('fs');
const path = require('path');
const { HttpError } = require('./validate');
const { NodeDB } = require('./nodedb');

const WATCH_MS = 2 * 60e3; // fetch only while someone looked at the map in the last 2 minutes
const DIRECT_REFRESH = 3 * 60e3; // direct neighbours: who they link to changes often
const OTHER_REFRESH = 45 * 60e3;
const RETRY_FAILED = 10 * 60e3;
const MAX_RECORDS = 3000;

/** "EM85", "EM85ab" or "36.1, -86.8" -> { lat, lon, label } or null. */
function parseLocation(text) {
  const s = String(text ?? '').trim();
  if (!s) return null;
  const ll = /^(-?\d{1,2}(?:\.\d+)?)\s*[, ]\s*(-?\d{1,3}(?:\.\d+)?)$/.exec(s);
  if (ll) {
    const lat = Number(ll[1]);
    const lon = Number(ll[2]);
    if (Math.abs(lat) <= 90 && Math.abs(lon) <= 180 && !(lat === 0 && lon === 0)) return { lat, lon, label: `${lat}, ${lon}` };
    return null;
  }
  const m = /^([A-Ra-r]{2})(\d{2})(?:([A-Xa-x]{2})(?:(\d{2}))?)?$/.exec(s);
  if (!m) return null;
  const A = (c) => c.toUpperCase().charCodeAt(0) - 65;
  let lon = A(m[1][0]) * 20 - 180 + Number(m[2][0]) * 2;
  let lat = A(m[1][1]) * 10 - 90 + Number(m[2][1]);
  let wLon = 2;
  let wLat = 1;
  if (m[3]) {
    lon += (A(m[3][0]) * 2) / 24;
    lat += A(m[3][1]) / 24;
    wLon = 2 / 24;
    wLat = 1 / 24;
    if (m[4]) {
      lon += (Number(m[4][0]) * 2) / 240;
      lat += Number(m[4][1]) / 240;
      wLon = 2 / 240;
      wLat = 1 / 240;
    }
  }
  const out = { lat: round(lat + wLat / 2), lon: round(lon + wLon / 2), label: m[1].toUpperCase() + m[2] + (m[3] ? m[3].toLowerCase() : '') + (m[4] || '') };
  return Math.abs(out.lat) <= 90 && Math.abs(out.lon) <= 180 ? out : null;
}
const round = (n) => Math.round(n * 1e5) / 1e5;

class NetMap {
  constructor({ cfg, nodedb, control, nodes, store }) {
    this.cfg = cfg;
    this.nodedb = nodedb;
    this.control = control;
    this.nodes = nodes;
    this.store = store;
    this.file = path.join(cfg.dataDir, 'nodepos.json');
    this.rec = new Map(); // node -> { lat, lon, callsign, description, location, linkedTo, at, ok }
    this.watchedAt = 0;
    this.busy = false;
    this.timer = null;
    this.saveTimer = null;
    this._load();
  }

  _load() {
    try {
      const j = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      for (const [k, v] of Object.entries(j)) if (/^\d+$/.test(k) && v && typeof v === 'object') this.rec.set(k, v);
    } catch {
      /* first run */
    }
  }

  _save() {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      try {
        // Keep the newest records if it ever grows large.
        let entries = [...this.rec.entries()];
        if (entries.length > MAX_RECORDS) {
          entries = entries.sort((a, b) => (b[1].at || 0) - (a[1].at || 0)).slice(0, MAX_RECORDS);
          this.rec = new Map(entries);
        }
        fs.mkdirSync(this.cfg.dataDir, { recursive: true });
        const tmp = `${this.file}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(entries)));
        fs.renameSync(tmp, this.file);
      } catch (e) {
        console.warn(`[map] could not save ${this.file}: ${e.message}`);
      }
    }, 2000);
  }

  start() {
    this.timer = setInterval(() => this._work().catch(() => {}), 1500);
    this.timer.unref?.();
  }

  stop() {
    clearInterval(this.timer);
    clearTimeout(this.saveTimer);
  }

  // ------------------------------------------------------------ what the station reports now

  /** { locals: [{ node, status }], direct: Map(node -> { local, conn }), network: Set(node) } */
  _live() {
    const locals = this.nodes.numbers().map((n) => ({ node: String(n), status: this.control.statusOf(n) }));
    const localSet = new Set(locals.map((l) => l.node));
    const direct = new Map();
    const network = new Set();
    for (const { node, status } of locals) {
      for (const c of status.connections || []) {
        if (!localSet.has(String(c.node))) direct.set(String(c.node), { local: node, conn: c });
        // two of our nodes linked to one far node: the first one wins for the picture, the rest are "via"
        else network.add(String(c.node));
      }
      for (const code of status.linkedNodes || []) {
        const n = String(code).replace(/^[A-Za-z]/, '');
        if (/^\d+$/.test(n) && !localSet.has(n)) network.add(n);
      }
    }
    for (const n of direct.keys()) network.add(n);
    return { locals, localSet, direct, network };
  }

  // ------------------------------------------------------------ looking nodes up

  _wanted(live, now = Date.now()) {
    const need = (n, every) => {
      if (!NodeDB.isPublic(n)) return false; // private and EchoLink nodes are not in the service
      const r = this.rec.get(n);
      if (!r) return true;
      if (r.ok === false) return now - (r.at || 0) > RETRY_FAILED;
      return now - (r.at || 0) > every;
    };
    const out = [];
    for (const l of live.locals) if (need(l.node, OTHER_REFRESH)) out.push(l.node);
    for (const n of live.direct.keys()) if (need(n, DIRECT_REFRESH)) out.push(n);
    // Others: never looked up first, then the oldest.
    const rest = [...live.network].filter((n) => !live.direct.has(n) && need(n, OTHER_REFRESH));
    rest.sort((a, b) => (this.rec.get(a)?.at || 0) - (this.rec.get(b)?.at || 0));
    return [...out, ...rest];
  }

  async _work() {
    if (this.busy || Date.now() - this.watchedAt > WATCH_MS || !this.cfg.statsEnabled) return;
    this.busy = true;
    try {
      const live = this._live();
      const next = this._wanted(live)[0];
      if (!next) return;
      let v;
      try {
        v = await this.nodedb.stats(next);
      } catch (e) {
        v = { error: e.message };
      }
      const old = this.rec.get(next) || {};
      const ok = !v.error;
      this.rec.set(next, {
        ...old,
        lat: ok ? v.lat : old.lat ?? null,
        lon: ok ? v.lon : old.lon ?? null,
        callsign: v.callsign || old.callsign || '',
        description: v.description || old.description || '',
        location: v.location || old.location || '',
        linkedTo: ok ? [...(v.linkedTo || [])].slice(0, 500) : old.linkedTo || [],
        at: Date.now(),
        ok,
      });
      this._save();
    } finally {
      this.busy = false;
    }
  }

  // ------------------------------------------------------------ the typed-in location of this station

  get typed() {
    return this.store.data.settings.mapLocation || null;
  }

  setLocation(text) {
    const value = String(text ?? '').trim();
    if (!value) {
      delete this.store.data.settings.mapLocation;
      this.store.save();
      return null;
    }
    const p = parseLocation(value);
    if (!p) throw new HttpError(400, 'Enter a grid square like EM85 or EM85ab, or a latitude and longitude like 36.16, -86.78.');
    this.store.data.settings.mapLocation = { value: p.label, lat: p.lat, lon: p.lon };
    this.store.save();
    return this.typed;
  }

  // ------------------------------------------------------------ the picture

  snapshot(now = Date.now()) {
    this.watchedAt = now;
    const live = this._live();
    const typed = this.typed;
    const info = (n) => {
      const r = this.rec.get(n) || {};
      const a = this.nodedb.astdbInfo(n) || {};
      return {
        callsign: a.callsign || r.callsign || '',
        description: a.description || r.description || '',
        location: a.location || r.location || '',
        lat: Number.isFinite(r.lat) ? r.lat : null,
        lon: Number.isFinite(r.lon) ? r.lon : null,
      };
    };

    const homes = live.locals.map(({ node, status }, i) => {
      const i0 = info(node);
      // A typed-in spot is for the main node and any other of ours that has none of its own.
      const own = i0.lat !== null;
      const useTyped = typed && (!own || i === 0);
      const where = useTyped ? { lat: typed.lat, lon: typed.lon, source: 'typed' } : own ? { lat: i0.lat, lon: i0.lon, source: 'registry' } : { lat: null, lon: null, source: '' };
      return {
        node,
        callsign: i0.callsign || (i === 0 ? this.cfg.callsign || '' : ''),
        description: i0.description,
        location: i0.location,
        ...where,
        main: i === 0,
        connected: Boolean(status.amiConnected),
        rxKeyed: Boolean(status.rxKeyed),
        txKeyed: Boolean(status.txKeyed),
      };
    });

    const out = [];
    for (const n of live.network) {
      const i0 = info(n);
      const d = live.direct.get(n);
      const via = [];
      for (const { node, status } of live.locals) if ((status.connections || []).some((c) => String(c.node) === n)) via.push(node);
      out.push({
        node: n,
        ...i0,
        located: i0.lat !== null,
        public: NodeDB.isPublic(n),
        direct: Boolean(d),
        via,
        mode: d ? d.conn.mode : '',
        modeCode: d ? d.conn.modeCode : '',
        state: d ? d.conn.state : '',
        dir: d ? d.conn.direction || d.conn.dir || '' : '',
        elapsedSec: d ? d.conn.elapsedSec ?? null : null,
        keyed: d ? Boolean(d.conn.keyed) : false,
        secsSinceKeyed: d ? d.conn.secsSinceKeyed ?? null : null,
      });
    }
    out.sort((a, b) => Number(b.direct) - Number(a.direct) || Number(a.node) - Number(b.node));

    // Links. Ours are live; the rest are what the far nodes report about themselves, kept to nodes
    // that are in this network (a hub also links hundreds of nodes that are not part of it).
    const edges = new Map();
    const key = (a, b) => (Number(a) < Number(b) ? `${a}-${b}` : `${b}-${a}`);
    const known = new Set([...live.network, ...live.localSet]);
    for (const [n, d] of live.direct) {
      edges.set(key(d.local, n), { a: d.local, b: n, live: true, keyed: Boolean(d.conn.keyed), mode: d.conn.modeCode || '' });
    }
    const reporters = new Set([...live.direct.keys(), ...live.network]);
    for (const x of reporters) {
      const r = this.rec.get(x);
      if (!r?.linkedTo) continue;
      for (const y of r.linkedTo) {
        if (!known.has(y) || y === x || live.localSet.has(y)) continue; // our own links are the live ones
        const k = key(x, y);
        if (!edges.has(k)) edges.set(k, { a: x, b: y, live: false, keyed: false, mode: '' });
      }
    }

    const wanted = this._wanted(live, now).filter((n) => !live.localSet.has(n));
    const located = out.filter((n) => n.located).length;
    return {
      homes,
      nodes: out,
      edges: [...edges.values()],
      typed: typed ? typed.value : '',
      total: out.length,
      located,
      unlocatable: out.filter((n) => !n.located && !n.public).length,
      pending: wanted.length,
      lookups: this.cfg.statsEnabled,
      at: new Date(now).toISOString(),
    };
  }
}

module.exports = { NetMap, parseLocation };

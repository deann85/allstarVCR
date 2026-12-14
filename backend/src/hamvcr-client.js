'use strict';
/**
 * Talks to hamVCR (the Settings -> Add-ons program) on this computer over its tune API. The API
 * token is hamVCR's /etc/hamvcr/api-token, copied for us as root by bin/hamvcr-addon.sh to
 * DATA_DIR/hamvcr-token (0600). Only HTTP: hamVCR is a separate (GPL) program.
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const { hamvcrPort } = require('./addons');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** hamVCR's room lists (GET /api/rooms?list=...). */
const ROOM_LISTS = ['YSF', 'P25', 'NXDN', 'DSTAR', 'M17', 'DMR-BM', 'DMR-TGIF'];

class HamvcrClient {
  constructor(cfg, { port = null, token = null } = {}) {
    this.cfg = cfg;
    this.port = port;
    this.token = token;
  }

  _token() {
    if (this.token) return this.token;
    try {
      return fs.readFileSync(path.join(this.cfg.dataDir, 'hamvcr-token'), 'utf8').trim();
    } catch {
      throw new Error('hamVCR is not installed from Settings -> Add-ons (or allstarVCR has not got its key yet: install it again there)');
    }
  }

  async _call(method, p, body, { auth = true, maxBytes = 65536 } = {}) {
    const token = auth ? this._token() : null;
    const data = body ? JSON.stringify(body) : null;
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: this.port || hamvcrPort(this.cfg),
          path: p,
          method,
          timeout: 10000,
          headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}) },
        },
        (res) => {
          let text = '';
          res.setEncoding('utf8');
          res.on('data', (c) => {
            if (text.length < maxBytes) text += c;
          });
          res.on('end', () => {
            let j = {};
            try {
              j = JSON.parse(text);
            } catch {
              /* not JSON */
            }
            if (res.statusCode >= 400) return reject(new Error(j.error || `hamVCR answered ${res.statusCode}`));
            resolve(j);
          });
        }
      );
      req.on('timeout', () => req.destroy(new Error('hamVCR did not answer')));
      req.on('error', (e) => reject(e.code === 'ECONNREFUSED' ? new Error('hamVCR is not running') : e));
      if (data) req.write(data);
      req.end();
    });
  }

  status() {
    return this._call('GET', '/api/tune');
  }

  /** A room list from hamVCR 0.1.6+ (public on this computer): Fusion rooms, reflectors, talkgroups. */
  async rooms(list) {
    if (!ROOM_LISTS.includes(list)) throw new Error('Unknown room list');
    try {
      // The lists are large (TGIF's talkgroups are about 1.5 MB).
      const d = await this._call('GET', `/api/rooms?list=${encodeURIComponent(list)}`, null, { auth: false, maxBytes: 8 << 20 });
      if (!Array.isArray(d.items)) throw new Error('hamVCR sent a room list allstarVCR could not read');
      return d;
    } catch (e) {
      if (/answered 404/.test(e.message)) throw new Error('This hamVCR has no room lists yet: update it (Settings → Add-ons) to 0.1.6 or newer');
      throw e;
    }
  }

  /** hamVCR's own dashboard status (public on this computer, no key needed): network, link, who is talking. */
  live() {
    return this._call('GET', '/api/status', null, { auth: false });
  }

  /**
   * Tunes, then waits (up to waitMs) for hamVCR to report it applied this tune: hamVCR restarts its
   * receiver to tune, so the POST only says it was accepted. Resolves { ok, message }.
   */
  async tune(body, { waitMs = 45000, pollMs = 2000 } = {}) {
    await this._call('POST', '/api/tune', body);
    const until = Date.now() + waitMs;
    let last = '';
    while (Date.now() < until) {
      await sleep(pollMs);
      try {
        const st = await this.status();
        if (st.applied?.tune === body.id && +st.applied.at >= +(st.tune?.at || 0)) {
          return { ok: Boolean(st.applied.ok), message: String(st.applied.message || '') };
        }
      } catch (e) {
        last = e.message; // hamVCR restarting
      }
    }
    return { ok: false, message: `hamVCR took the request but did not confirm it within ${Math.round(waitMs / 1000)} s${last ? ` (${last})` : ''}` };
  }

  /** "Play on the radio" (hamVCR 0.1.11+): { enabled, port, keyed }. */
  async air(set) {
    try {
      return set ? await this._call('POST', '/api/air', set) : await this._call('GET', '/api/air');
    } catch (e) {
      if (/answered 404/.test(e.message)) throw new Error('This hamVCR can\'t play on the radio yet: update it (Settings → Add-ons) to 0.1.11 or newer');
      throw e;
    }
  }

  /** Back to hamVCR's own setting (only if this schedule still has it). */
  async release(id) {
    const r = await this._call('DELETE', `/api/tune?id=${encodeURIComponent(id)}`);
    return { ok: true, message: String(r.message || 'Released') };
  }
}

/**
 * The dashboard's Digital voice card: just what it shows, from hamVCR's /api/status.
 * link: online | linking | offline | refused | unknown (hamVCR 0.1.3+ reports D-STAR too).
 */
function summarizeLive(st) {
  const net = st?.net || {};
  const who = (x) => (x ? { call: String(x.call || ''), name: String(x.name || ''), tg: x.tg ?? null, start: +x.start || null, secs: x.secs ?? null } : null);
  return {
    mode: String(net.mode || ''),
    network: String(net.network || ''),
    talkgroups: Array.isArray(net.talkgroups) ? net.talkgroups.slice(0, 20) : [],
    link: String(net.link || 'unknown'),
    linkNote: String(net.linkNote || ''),
    tune: st?.tune ? { label: String(st.tune.label || ''), until: +st.tune.until || null } : null,
    onAir: who(st?.onAir),
    lastHeard: who(st?.lastHeard),
    listeners: +st?.listeners || 0,
  };
}

module.exports = { HamvcrClient, summarizeLive, ROOM_LISTS };

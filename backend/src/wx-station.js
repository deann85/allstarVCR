'use strict';
/**
 * A weather station of the operator's own (or any APRS weather station) for the Scene picture: its
 * readings replace the National Weather Service's "current conditions" (weather.js), which come
 * from the nearest official station, often miles away. The NWS forecast, alerts and radar stay.
 * Outside the US, where there is no NWS, the station is the weather.
 *
 * Two kinds:
 *  - upload: the station's console sends its readings to this node over the local network, every
 *    minute or so, with its "Customized" / "Custom server" upload. Ecowitt (and its clones: Froggit,
 *    Ambient's AMBWeather, Bresser, Misol, Sainlogic...) can use the Ecowitt format (a POST of form
 *    fields) or the Weather Underground format (a GET with the fields in the address); Ambient
 *    consoles send their own GET format. All three are taken at /wx/<key>, where <key> is a
 *    secret made here: the console has no login, so the address is the password.
 *  - aprs: any APRS weather station, by callsign, heard on APRS-IS (receive-only login, no
 *    passcode needed). Stations send every 5 to 15 minutes, so the first reading takes that long.
 *
 * Readings are kept in memory and on disk (the last one survives a restart) and are shown while
 * they are fresh: 20 minutes for uploads, an hour for APRS.
 */
const fs = require('fs');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const os = require('os');
const { compass } = require('./weather');
const { HttpError } = require('./validate');

const APRS_HOST = 'rotate.aprs2.net';
const APRS_PORT = 14580;
const FRESH_MS = { upload: 20 * 60e3, aprs: 60 * 60e3 };
const CALL = /^[A-Z0-9]{1,2}[0-9][A-Z0-9]{0,4}(-[0-9]{1,2})?$|^[A-Z0-9]{3,6}(-[0-9A-Z]{1,2})?$/;

const num = (v) => {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n > -9000 ? n : null; // -9999 is "no reading" in several formats
};
const within = (n, lo, hi) => (n != null && n >= lo && n <= hi ? n : null);
const round = (n, d = 0) => (n == null ? null : Math.round(n * 10 ** d) / 10 ** d);

/** What "feels like" means in the US: wind chill when cold and windy, heat index when hot and humid. */
function feelsLike(tF, rh, mph) {
  if (tF == null) return null;
  if (tF <= 50 && mph != null && mph > 3) return Math.round(35.74 + 0.6215 * tF - 35.75 * mph ** 0.16 + 0.4275 * tF * mph ** 0.16);
  if (tF >= 80 && rh != null) {
    const T = tF;
    const R = rh;
    const hi = -42.379 + 2.04901523 * T + 10.14333127 * R - 0.22475541 * T * R - 0.00683783 * T * T - 0.05481717 * R * R + 0.00122874 * T * T * R + 0.00085282 * T * R * R - 0.00000199 * T * T * R * R;
    return Math.round(Math.max(hi, T));
  }
  return Math.round(tF);
}

/** One reading in the shape the picture uses (weather.js shapeObservation), plus what stations add. */
function reading(r) {
  const tempF = within(num(r.tempF), -80, 140);
  const humidity = within(num(r.humidity), 0, 100);
  const windMph = within(num(r.windMph), 0, 250);
  const dir = within(num(r.windDeg), 0, 360);
  return {
    tempF: round(tempF),
    feelsF: feelsLike(tempF, humidity, windMph),
    humidity: round(humidity),
    windMph: round(windMph),
    windDir: dir == null || windMph === 0 ? '' : compass(dir),
    gustMph: round(within(num(r.gustMph), 0, 300)),
    pressureInHg: round(within(num(r.pressureInHg), 25, 33), 2),
    rainTodayIn: round(within(num(r.rainTodayIn), 0, 60), 2),
    rainRateIn: round(within(num(r.rainRateIn), 0, 50), 2),
    uv: round(within(num(r.uv), 0, 20)),
    solar: round(within(num(r.solar), 0, 2000)),
    at: r.at || new Date().toISOString(),
  };
}

/**
 * The fields of an upload (Ecowitt, Weather Underground or Ambient format) -> a reading, or null
 * when there is no temperature, wind or humidity in it at all.
 */
function fromUpload(f) {
  const g = (...names) => {
    for (const n of names) if (num(f[n]) != null) return num(f[n]);
    return null;
  };
  const r = reading({
    tempF: g('tempf', 'temp1f'),
    humidity: g('humidity', 'humidity1'),
    windMph: g('windspeedmph', 'windspdmph_avg2m', 'windspeedmph_avg2m'),
    windDeg: g('winddir', 'winddir_avg2m'),
    gustMph: g('windgustmph', 'windgustmph_10m'),
    pressureInHg: g('baromrelin', 'baromin', 'baromabsin'),
    rainTodayIn: g('dailyrainin', 'drain_piezo'),
    rainRateIn: g('rainratein', 'rrain_piezo', 'rainin'),
    uv: g('uv', 'UV'),
    solar: g('solarradiation'),
    at: new Date().toISOString(),
  });
  if (r.tempF == null && r.windMph == null && r.humidity == null) return null;
  return r;
}

/** "ddd" or "..." / "   " -> number or null. */
const field = (s) => (s == null || /^[ .]*$/.test(s) ? null : num(s));

/**
 * An APRS weather report (the part after "SRC>DST,PATH:") -> a reading, or null when it is not one.
 * Positionless (_MMDDhhmm c..s..g..t..), position (!/=/@// ... _ddd/sss g..t..), and compressed
 * position with weather. Units per the APRS spec: °F, mph, hundredths of an inch, tenths of a mbar.
 */
function parseAprsWx(payload) {
  const p = String(payload || '');
  let rest = null;
  let dir = null;
  let speed = null;
  const t = p[0];
  if (t === '_') {
    // _MMDDhhmm then c###s###
    const m = /^_\d{8}c(\d{3}|[ .]{3})s(\d{3}|[ .]{3})(.*)$/.exec(p);
    if (!m) return null;
    [dir, speed, rest] = [field(m[1]), field(m[2]), m[3]];
  } else if (t === '!' || t === '=' || t === '@' || t === '/') {
    const body = t === '@' || t === '/' ? p.slice(8) : p.slice(1); // skip DDHHMMz / HHMMSSh
    const plain = /^\d{4}\.[\d ]{2}[NS].\d{5}\.[\d ]{2}[EW](.)(.*)$/.exec(body);
    if (plain) {
      if (plain[1] !== '_') return null; // not the weather symbol
      const w = /^(\d{3}|[ .]{3})\/(\d{3}|[ .]{3})(.*)$/.exec(plain[2]);
      if (w) [dir, speed, rest] = [field(w[1]), field(w[2]), w[3]];
      else rest = plain[2];
    } else if (/^[/\\A-Za-j]/.test(body) && body.length >= 13 && body[9] === '_') {
      // Compressed: table, 4 lat, 4 lon, symbol, c, s, T
      const c = body.charCodeAt(10) - 33;
      const s = body.charCodeAt(11) - 33;
      if (body[10] !== ' ' && c >= 0 && c <= 89) {
        dir = c * 4;
        speed = (1.08 ** s - 1) * 1.15078; // knots -> mph
      }
      rest = body.slice(13);
    } else return null;
  } else return null;
  const tok = {};
  for (const m of rest.matchAll(/([gtrpPhbLl])(-?\d{1,5}|[ .]{2,5})/g)) {
    if (m[1] in tok) continue;
    tok[m[1]] = m[2];
    if (m[1] === 'b') break; // pressure is the last of the standard ones; then comes free text
  }
  // Each token has a fixed width; take only that many characters (a "t" in the comment is not a temperature).
  const width = { g: 3, t: 3, r: 3, p: 3, P: 3, h: 2, b: 5, L: 3, l: 3 };
  const v = (k) => {
    if (tok[k] == null) return null;
    const s = tok[k].slice(0, k === 't' && tok[k][0] === '-' ? 3 : width[k]);
    return field(s);
  };
  let h = v('h');
  if (v('t') == null && h == null && speed == null) return null; // a weather symbol, but no readings
  if (h === 0 && tok.h?.slice(0, 2) === '00') h = 100;
  const b = v('b');
  const lum = v('L') != null ? v('L') : v('l') != null ? v('l') + 1000 : null;
  return reading({
    tempF: v('t'),
    humidity: h,
    windMph: speed,
    windDeg: dir,
    gustMph: v('g'),
    pressureInHg: b == null ? null : (b / 10) * 0.0295300,
    rainTodayIn: v('P') == null ? null : v('P') / 100,
    rainRateIn: v('r') == null ? null : v('r') / 100,
    solar: lum,
    at: new Date().toISOString(),
  });
}

/** Splits "SRC>DST,PATH:payload" (APRS-IS text line). */
function splitAprs(line) {
  const i = line.indexOf(':');
  const j = line.indexOf('>');
  if (i < 0 || j < 0 || j > i) return null;
  return { from: line.slice(0, j).toUpperCase(), payload: line.slice(i + 1) };
}

const DEFAULTS = { type: 'none', name: '', aprsCall: '', key: '' };

class WxStations {
  /**
   * store: settings (data.wxStation); dataDir: where the last reading is kept; login: the callsign
   * to log in to APRS-IS with (receive-only); version: for the APRS-IS login line.
   */
  constructor({ store, dataDir, port = 8080, login = () => '', version = '0', connect = net.connect, now = () => Date.now() }) {
    Object.assign(this, { store, port, login, version, connectImpl: connect, now });
    this.file = path.join(dataDir, 'wx-station.json');
    this.last = null; // { ...reading, receivedAt }
    this.status = '';
    this.sock = null;
    this.retry = null;
    this.backoff = 30e3;
    try {
      const j = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (j && j.receivedAt) this.last = j;
    } catch {
      /* none yet */
    }
  }

  get settings() {
    return { ...DEFAULTS, ...(this.store.data.wxStation || {}) };
  }

  /** What the dashboard shows: the settings, the upload address part, the last reading and its age. */
  view() {
    const s = this.settings;
    // The node's local-network addresses: what to type in the console (it can't look up names like .local).
    const addresses = Object.entries(os.networkInterfaces())
      .filter(([name]) => !/^(docker|br-|veth|virbr|wg|tun|tap|tailscale|zt|lo)/.test(name))
      .flatMap(([, list]) => list || [])
      .filter((a) => a.family === 'IPv4' && !a.internal && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a.address))
      .map((a) => a.address);
    return { ...s, uploadPath: s.key ? `/wx/${s.key}` : '', port: this.port, addresses, last: this.last, fresh: Boolean(this.current()), status: this.status };
  }

  save(b = {}) {
    const type = ['none', 'upload', 'aprs'].includes(b.type) ? b.type : 'none';
    const aprsCall = String(b.aprsCall || '').trim().toUpperCase();
    if (type === 'aprs' && !CALL.test(aprsCall)) throw new HttpError(400, 'Enter the weather station\'s APRS callsign, like N0CALL-13');
    const old = this.settings;
    const s = {
      type,
      name: String(b.name || '').trim().slice(0, 40),
      aprsCall: type === 'aprs' ? aprsCall : old.aprsCall,
      key: old.key || crypto.randomBytes(8).toString('hex'),
    };
    // A different station: its old reading is not this one's.
    if (s.type !== old.type || (s.type === 'aprs' && s.aprsCall !== old.aprsCall)) this._setLast(null);
    this.store.data.wxStation = s;
    this.store.save();
    this.start();
    return this.view();
  }

  newKey() {
    this.store.data.wxStation = { ...this.settings, key: crypto.randomBytes(8).toString('hex') };
    this.store.save();
    return this.view();
  }

  /** The reading to show, or null when there is none or it is too old. */
  current() {
    const s = this.settings;
    if (s.type === 'none' || !this.last) return null;
    if (this.now() - Date.parse(this.last.receivedAt) > FRESH_MS[s.type]) return null;
    return { ...this.last, station: s.name || (s.type === 'aprs' ? s.aprsCall : 'Our weather station') };
  }

  _setLast(r) {
    this.last = r ? { ...r, receivedAt: new Date(this.now()).toISOString() } : null;
    try {
      if (r) fs.writeFileSync(this.file, JSON.stringify(this.last));
      else fs.rmSync(this.file, { force: true });
    } catch {
      /* the reading still works from memory */
    }
  }

  // ------------------------------------------------------------ uploads from a console

  /**
   * Handles /wx/<key>... from a console (an Express-style handler, also used on the plain-http
   * listeners that otherwise redirect to https: consoles can't do https). The raw address is read
   * by hand, because Ambient consoles append "&PASSKEY=..." with no "?".
   */
  handleUpload(req, res) {
    const s = this.settings;
    const raw = String(req.originalUrl || req.url || '');
    const m = /^\/wx\/([0-9a-f]{16})(.*)$/.exec(raw);
    const reply = (code, text) => {
      res.statusCode = code;
      res.setHeader('Content-Type', 'text/plain');
      res.end(text);
    };
    if (!m || s.type !== 'upload' || !s.key || !crypto.timingSafeEqual(Buffer.from(m[1]), Buffer.from(s.key))) return reply(404, 'Not found\n');
    const fields = Object.fromEntries(new URLSearchParams(m[2].replace(/^[/?&]+/, '').replace(/^[^=&]*\?/, '')));
    const finish = (body) => {
      Object.assign(fields, Object.fromEntries(new URLSearchParams(body)));
      const r = fromUpload(fields);
      if (!r) {
        this.status = 'An upload arrived with no readings in it';
        return reply(400, 'no readings\n');
      }
      this._setLast(r);
      this.status = `Last upload from ${String(req.socket?.remoteAddress || '').replace(/^::ffff:/, '')}`;
      reply(200, 'success\n'); // what Weather Underground-format senders look for
    };
    if (req.method === 'POST') {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (c) => {
        body += c;
        if (body.length > 16384) req.destroy();
      });
      req.on('end', () => finish(body));
    } else if (req.method === 'GET') finish('');
    else reply(405, 'GET or POST\n');
  }

  // ------------------------------------------------------------ APRS-IS

  /** Connects to APRS-IS when an APRS station is set (and disconnects otherwise). Safe to call again. */
  start() {
    this.stop();
    const s = this.settings;
    if (s.type !== 'aprs' || !s.aprsCall) {
      this.status = '';
      return;
    }
    const call = s.aprsCall;
    this.status = 'Connecting to APRS-IS…';
    const sock = this.connectImpl({ host: APRS_HOST, port: APRS_PORT });
    this.sock = sock;
    let buf = '';
    let alive = Date.now();
    const watchdog = setInterval(() => {
      if (Date.now() - alive > 120e3) sock.destroy(new Error('APRS-IS went quiet'));
    }, 30e3);
    watchdog.unref?.();
    sock.setEncoding?.('utf8');
    sock.on('connect', () => {
      // Receive-only (pass -1): the node's callsign, as APRS clients do. APRS-IS refuses N0CALL, so a node
      // with no callsign set logs in as AVCR plus a few digits instead.
      const me = String(this.login() || '').toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 9) || `AVCR${crypto.randomInt(1000, 9999)}`;
      sock.write(`user ${me} pass -1 vers allstarVCR ${this.version} filter b/${call}\r\n`);
      this.status = `Listening for ${call} on APRS-IS`;
      this.backoff = 30e3;
    });
    sock.on('data', (c) => {
      alive = Date.now();
      buf += c;
      const lines = buf.split(/\r?\n/);
      buf = lines.pop().slice(-4096);
      for (const line of lines) {
        if (!line || line[0] === '#') continue;
        const pkt = splitAprs(line);
        if (!pkt || pkt.from !== call) continue;
        const r = parseAprsWx(pkt.payload);
        if (r) {
          this._setLast(r);
          this.status = `Listening for ${call} on APRS-IS`;
        }
      }
    });
    const again = (why) => {
      clearInterval(watchdog);
      if (this.sock !== sock) return; // stopped or replaced
      this.sock = null;
      this.status = `APRS-IS: ${why}; trying again in ${Math.round(this.backoff / 1000)} s`;
      this.retry = setTimeout(() => this.start(), this.backoff);
      this.retry.unref?.();
      this.backoff = Math.min(this.backoff * 2, 10 * 60e3);
    };
    sock.on('error', (e) => again(e.message));
    sock.on('close', () => again('disconnected'));
  }

  stop() {
    clearTimeout(this.retry);
    this.retry = null;
    const s = this.sock;
    this.sock = null;
    s?.destroy();
  }
}

module.exports = { WxStations, parseAprsWx, fromUpload, splitAprs, feelsLike, FRESH_MS };

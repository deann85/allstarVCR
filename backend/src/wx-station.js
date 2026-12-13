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
    windDeg: dir == null ? null : Math.round(dir) % 360,
    gustMph: round(within(num(r.gustMph), 0, 300)),
    pressureInHg: round(within(num(r.pressureInHg), 25, 33), 2),
    rainTodayIn: round(within(num(r.rainTodayIn), 0, 60), 2),
    rainRateIn: round(within(num(r.rainRateIn), 0, 50), 2),
    rainHourIn: round(within(num(r.rainHourIn), 0, 50), 2),
    rain24hIn: round(within(num(r.rain24hIn), 0, 100), 2),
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
    rainRateIn: g('rainratein', 'rrain_piezo'),
    rainHourIn: g('hourlyrainin', 'rainin', 'hrain_piezo'),
    rain24hIn: g('24hourrainin', 'last24hrainin'),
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
    rainHourIn: v('r') == null ? null : v('r') / 100,
    rain24hIn: v('p') == null ? null : v('p') / 100,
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

/** A position report's latitude and longitude (plain or compressed), or null. */
function parsePosition(payload) {
  const p = String(payload || '');
  const t = p[0];
  if (!'!=@/'.includes(t) || !t) return null;
  const body = t === '@' || t === '/' ? p.slice(8) : p.slice(1);
  const m = /^(\d{2})(\d{2}\.[\d ]{2})([NS]).(\d{3})(\d{2}\.[\d ]{2})([EW])/.exec(body);
  if (m) {
    const lat = (Number(m[1]) + Number(m[2].replace(/ /g, '0')) / 60) * (m[3] === 'S' ? -1 : 1);
    const lon = (Number(m[4]) + Number(m[5].replace(/ /g, '0')) / 60) * (m[6] === 'W' ? -1 : 1);
    return Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? { lat, lon } : null;
  }
  if (/^[/\\A-Za-j]/.test(body) && body.length >= 10) {
    const b91 = (str) => [...str].reduce((n, c) => n * 91 + (c.charCodeAt(0) - 33), 0);
    const y = body.slice(1, 5);
    const x = body.slice(5, 9);
    if (![...y, ...x].every((c) => c.charCodeAt(0) >= 33 && c.charCodeAt(0) <= 123)) return null;
    const lat = 90 - b91(y) / 380926;
    const lon = -180 + b91(x) / 190463;
    return Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? { lat, lon } : null;
  }
  return null;
}

/** Great-circle distance (miles) and bearing (compass) from a to b. */
function distance(a, b) {
  const r = Math.PI / 180;
  const dLat = (b.lat - a.lat) * r;
  const dLon = (b.lon - a.lon) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLon / 2) ** 2;
  const miles = 3958.8 * 2 * Math.asin(Math.min(1, Math.sqrt(h)));
  const y = Math.sin(dLon) * Math.cos(b.lat * r);
  const x = Math.cos(a.lat * r) * Math.sin(b.lat * r) - Math.sin(a.lat * r) * Math.cos(b.lat * r) * Math.cos(dLon);
  return { miles, dir: compass(((Math.atan2(y, x) / r) + 360) % 360) };
}

/** The APRS-IS passcode that goes with a callsign (the SSID is not part of it). */
function aprsPasscode(call) {
  const c = String(call || '').toUpperCase().split('-')[0];
  let hash = 0x73e2;
  for (let i = 0; i < c.length; i += 2) {
    hash ^= c.charCodeAt(i) << 8;
    if (i + 1 < c.length) hash ^= c.charCodeAt(i + 1);
  }
  return hash & 0x7fff;
}

/**
 * A weather report with a fixed position, as APRS sends it ("!" position, weather symbol "/_"):
 * CALL>APZAVC,TCPIP*:!DDMM.mmN/DDDMM.mmW_ddd/sssgGGGtTTTrRRRpPPPPPPhHHbBBBBB allstarVCR
 * Unknown wind, gust and temperature are dots (they are required); unknown others are left out.
 */
function aprsWxPacket(call, pos, r, comment = 'allstarVCR') {
  const ll = (v, degW, pos, neg) => {
    const a = Math.abs(v);
    let d = Math.floor(a);
    let m = Math.round((a - d) * 60 * 100) / 100;
    if (m >= 60) [d, m] = [d + 1, 0];
    return `${String(d).padStart(degW, '0')}${m.toFixed(2).padStart(5, '0')}${v < 0 ? neg : pos}`;
  };
  const n3 = (v) => (v == null ? '...' : v < 0 ? `-${String(Math.min(99, Math.round(-v))).padStart(2, '0')}` : String(Math.min(999, Math.round(v))).padStart(3, '0'));
  const hund = (v, w = 3) => String(Math.min(10 ** w - 1, Math.round(v * 100))).padStart(w, '0');
  let wx = `${n3(r.windMph == null ? null : r.windDeg ?? 0)}/${n3(r.windMph)}g${n3(r.gustMph)}t${n3(r.tempF)}`;
  if (r.rainHourIn != null) wx += `r${hund(r.rainHourIn)}`;
  if (r.rain24hIn != null) wx += `p${hund(r.rain24hIn)}`;
  if (r.rainTodayIn != null) wx += `P${hund(r.rainTodayIn)}`;
  if (r.humidity != null) wx += `h${r.humidity >= 100 ? '00' : String(Math.max(1, Math.round(r.humidity))).padStart(2, '0')}`;
  if (r.pressureInHg != null) wx += `b${String(Math.round(r.pressureInHg * 338.639)).padStart(5, '0')}`;
  return `${call}>APZAVC,TCPIP*:!${ll(pos.lat, 2, 'N', 'S')}/${ll(pos.lon, 3, 'E', 'W')}_${wx}${comment}`;
}

const SCAN_MS = 15 * 60e3;
const SCAN_KM = 80; // about 50 miles
// How often each beacon goes to APRS-IS: weather every 10 minutes, a fixed station every 30.
const EVERY_MS = { wx: 10 * 60e3, node: 30 * 60e3 };
const APRS_DEFAULTS = { call: '', passcode: '', lat: null, lon: null, node: { on: false, ssid: 10, freq: '', tone: '', offset: '' }, wx: { on: false, ssid: 13 } };
const DEFAULTS = { type: 'none', name: '', aprsCall: '', key: '', aprs: APRS_DEFAULTS };

/**
 * The node as a fixed station on APRS, with the "AllStar node" symbol (A0: overlay A on the
 * numbered circle) and the frequency in the APRS local-info format:
 * CALL-10>APZAVC,TCPIP*:!DDMM.mmNADDDMM.mmW0146.520MHz T100 -060 AllStar 12345
 */
function aprsNodePacket(call, pos, { node, freq = '', tone = '', offset = '' }) {
  const ll = (v, degW, p, n) => {
    const a = Math.abs(v);
    let d = Math.floor(a);
    let m = Math.round((a - d) * 60 * 100) / 100;
    if (m >= 60) [d, m] = [d + 1, 0];
    return `${String(d).padStart(degW, '0')}${m.toFixed(2).padStart(5, '0')}${v < 0 ? n : p}`;
  };
  const parts = [];
  if (freq) parts.push(`${Number(freq).toFixed(3)}MHz`);
  if (freq && tone) parts.push(`T${String(Math.round(Number(tone))).padStart(3, '0')}`);
  if (freq && offset !== '' && offset != null) {
    const o = Math.round(Number(offset) * 100);
    parts.push(`${o < 0 ? '-' : '+'}${String(Math.abs(o)).padStart(3, '0')}`);
  }
  parts.push(`AllStar ${node}`);
  return `${call}>APZAVC,TCPIP*:!${ll(pos.lat, 2, 'N', 'S')}A${ll(pos.lon, 3, 'E', 'W')}0${parts.join(' ')}`;
}

class WxStations {
  /**
   * store: settings (data.wxStation); dataDir: where the last reading is kept; login: the callsign
   * to log in to APRS-IS with (receive-only); version: for the APRS-IS login line.
   */
  constructor({ store, dataDir, port = 8080, login = () => '', nodeNumber = () => '', location = () => null, version = '0', connect = net.connect, now = () => Date.now() }) {
    Object.assign(this, { store, port, login, nodeNumber, location, version, connectImpl: connect, now });
    this.scanState = null; // { sock, timer, center, startedAt, until, positions, stations, status }
    this.post = { wx: { at: 0, status: '', busy: false }, node: { at: 0, status: '', busy: false } };
    this.postTimer = setInterval(() => this._postTick(), 60e3);
    this.postTimer.unref?.();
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
    const loc = this.location();
    const a = this._aprs();
    const st = (k) => ({ status: this.post[k].status, lastAt: this.post[k].at ? new Date(this.post[k].at).toISOString() : null });
    const aprs = { ...a, passcode: '', hasPasscode: Boolean(a.passcode), node: { ...a.node, ...st('node') }, wx: { ...a.wx, ...st('wx') } };
    return { ...s, aprs, home: loc, uploadPath: s.key ? `/wx/${s.key}` : '', port: this.port, addresses, last: this.last, fresh: Boolean(this.current()), status: this.status };
  }

  save(b = {}) {
    // Only what is sent changes (the APRS section saves on its own).
    if (b.type === undefined) b = { ...this.settings, ...b };
    const type = ['none', 'upload', 'aprs'].includes(b.type) ? b.type : 'none';
    const aprsCall = String(b.aprsCall || '').trim().toUpperCase();
    if (type === 'aprs' && !CALL.test(aprsCall)) throw new HttpError(400, 'Enter the weather station\'s APRS callsign, like N0CALL-13');
    const old = this.settings;
    const s = {
      type,
      name: String(b.name || '').trim().slice(0, 40),
      aprsCall: type === 'aprs' ? aprsCall : old.aprsCall,
      key: old.key || crypto.randomBytes(8).toString('hex'),
      aprs: b.aprs === undefined ? old.aprs : this._checkAprs(b.aprs, this._aprs(), type),
    };
    // A different station: its old reading is not this one's.
    if (s.type !== old.type || (s.type === 'aprs' && s.aprsCall !== old.aprsCall)) this._setLast(null);
    this.store.data.wxStation = s;
    this.store.save();
    this.start();
    return this.view();
  }

  /** The APRS settings, filled with the defaults. */
  _aprs() {
    const a = this.settings.aprs || {};
    return { ...APRS_DEFAULTS, ...a, node: { ...APRS_DEFAULTS.node, ...(a.node || {}) }, wx: { ...APRS_DEFAULTS.wx, ...(a.wx || {}) } };
  }

  /**
   * On APRS (aprs.fi): the node as an AllStar node, and/or the station's weather (its console
   * uploads here). Both under the operator's callsign, each with its own SSID, logged in with the
   * callsign's APRS-IS passcode (checked here). Position: entered, else the Map page's place.
   */
  _checkAprs(p = {}, old, type) {
    const call = String(p.call || '').trim().toUpperCase().split('-')[0];
    const passcode = String(p.passcode || '').trim() || (call === old.call ? old.passcode : '');
    const numOrNull = (v) => (v === '' || v == null ? null : Number(v));
    const lat = numOrNull(p.lat);
    const lon = numOrNull(p.lon);
    const ssid = (v, d) => {
      const n = Number(v ?? d);
      if (!Number.isInteger(n) || n < 1 || n > 15) throw new HttpError(400, 'An SSID is a number from 1 to 15');
      return n;
    };
    const node = { on: p.node?.on === true, ssid: ssid(p.node?.ssid, 10), freq: String(p.node?.freq ?? '').trim(), tone: String(p.node?.tone ?? '').trim(), offset: String(p.node?.offset ?? '').trim() };
    const wx = { on: p.wx?.on === true, ssid: ssid(p.wx?.ssid, 13) };
    const out = { call, passcode, lat, lon, node, wx };
    if (node.freq && !(/^\d{2,4}(\.\d{1,4})?$/.test(node.freq) && Number(node.freq) >= 28 && Number(node.freq) <= 1300)) throw new HttpError(400, 'Enter the frequency in MHz, like 146.520');
    if (node.tone && !(/^\d{2,3}(\.\d)?$/.test(node.tone) && Number(node.tone) >= 67 && Number(node.tone) <= 254.1)) throw new HttpError(400, 'Enter the tone in Hz, like 100.0 (or leave it empty)');
    if (node.offset && !(/^[+-]?\d(\.\d{1,3})?$/.test(node.offset) && Math.abs(Number(node.offset)) <= 9.99)) throw new HttpError(400, 'Enter the offset in MHz, like -0.600 or +5.000 (or leave it empty)');
    if (!node.on && !wx.on) return out;
    if (wx.on && type !== 'upload') throw new HttpError(400, 'Sending weather to APRS is for your own station (its console uploads to this node)');
    if (wx.on && node.on && wx.ssid === node.ssid) throw new HttpError(400, 'Give the node and the weather station different SSIDs');
    if (!/^[A-Z0-9]{1,2}[0-9][A-Z0-9]{1,4}$/.test(call)) throw new HttpError(400, 'Enter your callsign (without an SSID), like N0CALL');
    if (!/^\d{1,5}$/.test(passcode) || Number(passcode) !== aprsPasscode(call)) throw new HttpError(400, `That APRS-IS passcode is not the one for ${call}`);
    if ((lat == null) !== (lon == null)) throw new HttpError(400, 'Enter both the latitude and the longitude, or neither (then the Map page\'s place is used)');
    if (lat != null && !(Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180)) throw new HttpError(400, 'The latitude or longitude is not a valid position');
    if (lat == null && !this.location()) throw new HttpError(400, 'Set the station\'s place on the Map page, or enter the latitude and longitude');
    // Changed or just turned on: send soon.
    if (call !== old.call || (node.on && !old.node.on) || node.ssid !== old.node.ssid) this.post.node.at = 0;
    if (call !== old.call || (wx.on && !old.wx.on) || wx.ssid !== old.wx.ssid) this.post.wx.at = 0;
    return out;
  }

  /** Every minute: sends what is due (the node every 30 minutes, fresh weather every 10). */
  _postTick() {
    const a = this._aprs();
    const pos = a.lat != null ? { lat: a.lat, lon: a.lon } : this.location();
    for (const kind of ['node', 'wx']) {
      const k = this.post[kind];
      if (!a[kind].on || k.busy || this.now() - k.at < EVERY_MS[kind]) continue;
      if (kind === 'wx' && this.settings.type !== 'upload') continue;
      if (!pos) {
        k.status = 'No position: set the Map page\'s place or enter one';
        continue;
      }
      const call = `${a.call}-${a[kind].ssid}`;
      if (kind === 'node') {
        this.sendToAprs(kind, call, a.passcode, aprsNodePacket(call, pos, { node: this.nodeNumber?.() || '', ...a.node }));
      } else {
        const r = this.current();
        if (!r) k.status = 'Waiting for a fresh reading from the console';
        else this.sendToAprs(kind, call, a.passcode, aprsWxPacket(call, pos, r));
      }
    }
  }

  /** Logs in to APRS-IS with the passcode, sends one packet once the login is verified, and hangs up. */
  sendToAprs(kind, call, passcode, packet) {
    const k = this.post[kind];
    k.busy = true;
    k.at = this.now();
    const sock = this.connectImpl({ host: APRS_HOST, port: APRS_PORT });
    let buf = '';
    let done = false;
    const finish = (status) => {
      if (done) return;
      done = true;
      k.busy = false;
      k.status = status;
      clearTimeout(timer);
      sock.end?.();
      setTimeout(() => sock.destroy(), 2000).unref?.();
    };
    const timer = setTimeout(() => finish('APRS-IS did not answer'), 20e3);
    timer.unref?.();
    sock.setEncoding?.('utf8');
    sock.on('connect', () => sock.write(`user ${call} pass ${passcode} vers allstarVCR ${this.version}\r\n`));
    sock.on('data', (c) => {
      buf += c;
      const m = /# logresp \S+ (unverified|verified)/.exec(buf);
      if (!m) return;
      if (m[1] !== 'verified') return finish('APRS-IS did not accept the passcode (unverified)');
      sock.write(`${packet}\r\n`);
      finish(`Sent to APRS-IS at ${new Date(this.now()).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}`);
    });
    sock.on('error', (e) => finish(`APRS-IS: ${e.message}`));
    sock.on('close', () => finish('APRS-IS hung up before the login was verified'));
  }

  // ------------------------------------------------------------ finding weather stations nearby

  /**
   * Listens on APRS-IS for everything within about 50 miles of the station's place (Map page) for
   * 15 minutes and keeps the weather stations heard with their position. Weather stations send every
   * 5 to 15 minutes, so the list fills in as they report. aprs.fi has no "near me" search; this does
   * the same from the live feed with no key.
   */
  startScan() {
    const center = this.location();
    if (!center) throw new HttpError(400, 'Set the station\'s place on the Map page first: the search looks around it');
    this.stopScan();
    const st = { center, startedAt: this.now(), until: this.now() + SCAN_MS, positions: new Map(), stations: new Map(), status: 'Connecting to APRS-IS…' };
    this.scanState = st;
    const sock = this.connectImpl({ host: APRS_HOST, port: APRS_PORT });
    st.sock = sock;
    st.timer = setTimeout(() => this.stopScan('Finished (15 minutes)'), SCAN_MS);
    st.timer.unref?.();
    let buf = '';
    sock.setEncoding?.('utf8');
    sock.on('connect', () => {
      const me = String(this.login() || '').toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 9) || `AVCR${crypto.randomInt(1000, 9999)}`;
      sock.write(`user ${me} pass -1 vers allstarVCR ${this.version} filter r/${center.lat.toFixed(3)}/${center.lon.toFixed(3)}/${SCAN_KM}\r\n`);
      st.status = 'Listening for weather stations within about 50 miles';
    });
    sock.on('data', (c) => {
      buf += c;
      const lines = buf.split(/\r?\n/);
      buf = lines.pop().slice(-4096);
      for (const line of lines) {
        if (!line || line[0] === '#') continue;
        const pkt = splitAprs(line);
        if (!pkt) continue;
        const call = pkt.from.split(',')[0];
        const pos = parsePosition(pkt.payload);
        if (pos) {
          if (st.positions.size > 5000) st.positions.clear();
          st.positions.set(call, pos);
        }
        const wx = parseAprsWx(pkt.payload);
        const at = pos || st.positions.get(call);
        if (!wx || !at) continue;
        const d = distance(center, at);
        if (d.miles > 60) continue;
        st.stations.set(call, { call, lat: at.lat, lon: at.lon, miles: Math.round(d.miles * 10) / 10, dir: d.dir, tempF: wx.tempF, humidity: wx.humidity, windMph: wx.windMph, heardAt: new Date(this.now()).toISOString() });
      }
    });
    const end = (why) => {
      if (this.scanState === st && st.sock) this.stopScan(`APRS-IS: ${why}`);
    };
    sock.on('error', (e) => end(e.message));
    sock.on('close', () => end('disconnected'));
    return this.scanView();
  }

  stopScan(status = 'Stopped') {
    const st = this.scanState;
    if (!st || !st.sock) return this.scanView();
    clearTimeout(st.timer);
    const sock = st.sock;
    st.sock = null;
    st.status = status;
    st.until = this.now();
    sock.destroy();
    return this.scanView();
  }

  /** The search: running or not, and the stations heard, nearest first. */
  scanView() {
    const st = this.scanState;
    if (!st) return { running: false, stations: [], status: '' };
    return {
      running: Boolean(st.sock),
      startedAt: new Date(st.startedAt).toISOString(),
      endsAt: new Date(st.until).toISOString(),
      status: st.status,
      stations: [...st.stations.values()].sort((a, b) => a.miles - b.miles),
    };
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

module.exports = { WxStations, parseAprsWx, parsePosition, fromUpload, splitAprs, feelsLike, aprsPasscode, aprsWxPacket, aprsNodePacket, distance, FRESH_MS };

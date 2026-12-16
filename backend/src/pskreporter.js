/**
 * PSK Reporter for the Scene (TV Station -> PSK Reporter): where a call sign's digital signals (FT8, FT4,
 * WSPR, JS8, ...) are being heard, from pskreporter.info's public reports. Read-only, nothing is sent
 * on anyone's behalf.
 *
 * Polite polling: asked only while the Scene picture is running with the option on (the page reads the
 * Scene data every few seconds and that keeps it fresh), at most once every 5 minutes, and 15 minutes
 * after an error or a "too busy" answer. One question covers the last 24 hours.
 */
const URL_BASE = 'https://retrieve.pskreporter.info/query';
const MIN_GAP = 5 * 60e3;
const ERROR_GAP = 15 * 60e3;
const SPAN_S = 24 * 3600;
const MAX_REPORTS = 400;

const CALL_RE = /^([A-Z0-9]{1,4}\/)?[A-Z0-9]{1,3}[0-9][A-Z0-9]{0,3}[A-Z](\/[A-Z0-9]{1,4})?$/;
const cleanCall = (c) => String(c || '').trim().toUpperCase();
const validCall = (c) => CALL_RE.test(cleanCall(c));

/** Maidenhead locator (4 or 6 characters) -> the middle of the square { lat, lon }, or null. */
function gridToLatLon(g) {
  g = String(g || '').trim().toUpperCase();
  if (!/^[A-R]{2}[0-9]{2}([A-X]{2})?/.test(g)) return null;
  let lon = (g.charCodeAt(0) - 65) * 20 - 180 + Number(g[2]) * 2;
  let lat = (g.charCodeAt(1) - 65) * 10 - 90 + Number(g[3]);
  if (g.length >= 6) {
    lon += ((g.charCodeAt(4) - 65) * 5) / 60 + 2.5 / 60;
    lat += ((g.charCodeAt(5) - 65) * 2.5) / 60 + 1.25 / 60;
  } else {
    lon += 1;
    lat += 0.5;
  }
  return { lat: Math.round(lat * 1000) / 1000, lon: Math.round(lon * 1000) / 1000 };
}

/** Great-circle distance in km. */
function km(a, b) {
  const r = Math.PI / 180;
  const h = Math.sin(((b.lat - a.lat) * r) / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(((b.lon - a.lon) * r) / 2) ** 2;
  return Math.round(2 * 6371 * Math.asin(Math.min(1, Math.sqrt(h))));
}

const BANDS = [
  [1.8, 2, '160m'], [3.5, 4, '80m'], [5.3, 5.41, '60m'], [7, 7.3, '40m'], [10.1, 10.15, '30m'], [14, 14.35, '20m'], [18.068, 18.168, '17m'],
  [21, 21.45, '15m'], [24.89, 24.99, '12m'], [28, 29.7, '10m'], [50, 54, '6m'], [144, 148, '2m'], [420, 450, '70cm'],
];
function band(hz) {
  const m = Number(hz) / 1e6;
  const b = BANDS.find(([lo, hi]) => m >= lo && m <= hi);
  return b ? b[2] : '';
}

/** The reception reports in PSK Reporter's XML answer. */
function parse(xml) {
  const out = [];
  const re = /<receptionReport\b([^>]*)\/?>/g;
  let m;
  while ((m = re.exec(String(xml)))) {
    const a = {};
    for (const [, k, v] of m[1].matchAll(/(\w+)="([^"]*)"/g)) a[k] = v.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&apos;/g, "'");
    out.push(a);
  }
  return out;
}

/**
 * Reports -> what the picture draws: the newest report from each receiver on each band, with its place
 * and distance from the sender. home: { lat, lon } (from the reports' sender locator, else the station).
 */
function shape(raw, fallbackHome) {
  const grids = {};
  for (const r of raw) if (r.senderLocator) grids[r.senderLocator.slice(0, 6)] = (grids[r.senderLocator.slice(0, 6)] || 0) + 1;
  const best = Object.entries(grids).sort((a, b) => b[1] - a[1])[0];
  const home = (best && gridToLatLon(best[0])) || fallbackHome || null;
  const byKey = new Map();
  for (const r of raw) {
    const where = gridToLatLon(r.receiverLocator);
    if (!where || !r.receiverCallsign) continue;
    const t = Number(r.flowStartSeconds) * 1000;
    const item = {
      rx: cleanCall(r.receiverCallsign),
      grid: String(r.receiverLocator).slice(0, 6),
      ...where,
      band: band(r.frequency),
      mode: String(r.mode || '').slice(0, 10),
      snr: r.sNR === undefined || r.sNR === '' ? null : Number(r.sNR),
      t,
      country: String(r.receiverDXCC || '').slice(0, 40),
      km: home ? km(home, where) : null,
    };
    const k = `${item.rx}|${item.band}`;
    const had = byKey.get(k);
    if (!had || had.t < t) byKey.set(k, item);
  }
  const reports = [...byKey.values()].sort((a, b) => b.t - a.t).slice(0, MAX_REPORTS);
  return { home, reports };
}

class PskReporter {
  constructor({ fetchFn = globalThis.fetch, now = () => Date.now(), version = '', log = () => {} } = {}) {
    Object.assign(this, { fetchFn, now, version, log });
    this.state = new Map(); // call -> { home, reports, updated, next, error, busy }
  }

  /** What is known for this call now; asks PSK Reporter in the background when it's due. */
  view(call, fallbackHome = null) {
    call = cleanCall(call);
    if (!validCall(call)) return { call, error: call ? `${call} doesn't look like a call sign` : 'No call sign set', reports: [] };
    let s = this.state.get(call);
    if (!s) this.state.set(call, (s = { home: null, reports: [], updated: 0, next: 0, error: '', busy: false }));
    if (!s.busy && this.now() >= s.next) this.refresh(call, s, fallbackHome);
    return { call, home: s.home || fallbackHome, reports: s.reports, updated: s.updated, error: s.error };
  }

  async refresh(call, s, fallbackHome) {
    s.busy = true;
    try {
      const url = `${URL_BASE}?senderCallsign=${encodeURIComponent(call)}&flowStartSeconds=-${SPAN_S}&rronly=1&noactive=1`;
      const r = await this.fetchFn(url, { headers: { 'User-Agent': `allstarVCR/${this.version || 'dev'}`, Accept: 'application/xml,text/xml' }, signal: AbortSignal.timeout(30000) });
      if (r.status === 503 || r.status === 429) throw new Error('PSK Reporter is busy right now');
      if (!r.ok) throw new Error(`PSK Reporter answered ${r.status}`);
      const { home, reports } = shape(parse(await r.text()), fallbackHome);
      Object.assign(s, { home, reports, updated: this.now(), next: this.now() + MIN_GAP, error: '' });
    } catch (e) {
      const msg = /^PSK Reporter/.test(e.message) ? e.message : e.name === 'TimeoutError' ? 'PSK Reporter did not answer' : "Can't reach PSK Reporter";
      Object.assign(s, { next: this.now() + ERROR_GAP, error: msg });
      this.log(`pskreporter: ${call}: ${e.message}`);
    } finally {
      s.busy = false;
    }
  }
}

module.exports = { PskReporter, parse, shape, gridToLatLon, km, band, validCall, MIN_GAP, ERROR_GAP };

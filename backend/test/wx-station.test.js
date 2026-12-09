'use strict';
/** Weather stations (src/wx-station.js): APRS and console formats, the upload address, APRS-IS, the picture merge. */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter, PassThrough } = require('stream');
const { WxStations, parseAprsWx, fromUpload, splitAprs, feelsLike } = require('../src/wx-station');
const { withStation } = require('../src/scene');

test('APRS: positionless, position, timestamped and compressed weather reports', () => {
  const a = parseAprsWx('!4903.50N/07201.75W_220/004g005t077r000p000P000h50b09900wRSW');
  assert.deepStrictEqual([a.tempF, a.humidity, a.windMph, a.windDir, a.gustMph, a.pressureInHg, a.rainTodayIn], [77, 50, 4, 'SW', 5, 29.23, 0]);
  const b = parseAprsWx('_10090556c220s004g005t077r000p000P000h50b09900wRSW');
  assert.deepStrictEqual([b.tempF, b.windMph, b.windDir], [77, 4, 'SW']);
  const c = parseAprsWx('@092345z4903.50N/07201.75W_180/010g015t-05r001p020P015h00b10132');
  assert.deepStrictEqual([c.tempF, c.humidity, c.rainTodayIn, c.rainRateIn, c.pressureInHg, c.feelsF], [-5, 100, 0.15, 0.01, 29.92, -22]);
  const d = parseAprsWx('!/5L!!<*e7_7P[g005t077r000p000P000h50b09900');
  assert.equal(d.tempF, 77);
  assert.equal(d.windDir, 'E'); // c = '7' -> 22 * 4 = 88°
});

test('APRS: missing readings are null; other packets are not weather', () => {
  const r = parseAprsWx('!3424.47N/08723.62W_.../...g...t...r...p...P...h..b.....TU2k');
  assert.equal(r, null); // no temperature, humidity or wind at all
  const t = parseAprsWx('!3921.98N/07552.80W_000/000g000t045h..b.....station');
  assert.deepStrictEqual([t.tempF, t.humidity, t.pressureInHg, t.windDir], [45, null, null, '']); // calm: no direction
  assert.equal(parseAprsWx('!4903.50N/07201.75W-PHG2360 a house'), null);
  assert.equal(parseAprsWx(':N0CALL   :hello'), null);
  assert.deepStrictEqual(splitAprs('N0CALL-13>APRS,TCPIP*,qAC,T2X:_10090556c220s004t077'), { from: 'N0CALL-13', payload: '_10090556c220s004t077' });
});

test('console uploads: Ecowitt and Weather Underground fields; -9999 is no reading', () => {
  const e = fromUpload({ PASSKEY: 'x', tempf: '68.4', humidity: '55', winddir: '271', windspeedmph: '3.4', windgustmph: '6.9', baromrelin: '30.012', dailyrainin: '0.130', rainratein: '0', uv: '2', solarradiation: '312.5' });
  assert.deepStrictEqual([e.tempF, e.humidity, e.windDir, e.windMph, e.gustMph, e.pressureInHg, e.rainTodayIn, e.uv, e.solar], [68, 55, 'W', 3, 7, 30.01, 0.13, 2, 313]);
  const w = fromUpload({ ID: 'x', PASSWORD: 'y', tempf: '-9999', humidity: '40', baromin: '29.9', drain_piezo: '0.5' });
  assert.deepStrictEqual([w.tempF, w.humidity, w.pressureInHg, w.rainTodayIn], [null, 40, 29.9, 0.5]);
  assert.equal(fromUpload({ PASSKEY: 'x', stationtype: 'GW1100' }), null);
});

test('feels like: wind chill, heat index, else the temperature', () => {
  assert.equal(feelsLike(20, 50, 15), 6);
  assert.equal(feelsLike(95, 60, 3), 113);
  assert.equal(feelsLike(65, 50, 10), 65);
});

function fresh(settings) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-'));
  const store = { data: settings ? { wxStation: settings } : {}, save() {} };
  let t = Date.parse('2026-12-09T12:00:00Z');
  const sockets = [];
  const connect = () => {
    const s = new EventEmitter();
    s.written = [];
    s.write = (x) => s.written.push(x);
    s.destroy = () => s.emit('close');
    sockets.push(s);
    return s;
  };
  const wx = new WxStations({ store, dataDir: dir, login: () => 'n0call', version: '1.2.3', connect, now: () => t });
  return { wx, store, dir, sockets, tick: (ms) => (t += ms) };
}

/** A request as a console sends it, and what came back. */
function upload(wx, method, url, body = '') {
  const req = new PassThrough();
  Object.assign(req, { method, url, originalUrl: url, socket: { remoteAddress: '::ffff:192.168.1.50' } });
  return new Promise((resolve) => {
    const res = { headers: {}, setHeader(k, v) { this.headers[k] = v; }, end(text) { resolve({ code: this.statusCode, text }); } };
    wx.handleUpload(req, res);
    req.end(body);
  });
}

test('uploads: Ecowitt POST, Wunderground GET, Ambient "&PASSKEY" with no "?"; wrong key or type is 404', async () => {
  const { wx, store, dir } = fresh();
  const v = wx.save({ type: 'upload', name: 'Club station' });
  assert.match(v.uploadPath, /^\/wx\/[0-9a-f]{16}$/);
  assert.equal(v.port, 8080);
  const p = v.uploadPath;
  assert.equal((await upload(wx, 'POST', p, 'PASSKEY=abc&tempf=50.0&humidity=60&windspeedmph=0')).code, 200);
  assert.equal(wx.current().tempF, 50);
  assert.equal(wx.current().station, 'Club station');
  const wu = await upload(wx, 'GET', `${p}?ID=x&PASSWORD=y&tempf=51&dateutc=now&action=updateraw`);
  assert.deepStrictEqual([wu.code, wu.text.trim(), wx.current().tempF], [200, 'success', 51]);
  assert.equal((await upload(wx, 'GET', `${p}&PASSKEY=abc&tempf=52.3&humidity=61`)).code, 200);
  assert.equal(wx.current().tempF, 52);
  assert.equal((await upload(wx, 'GET', `${p}/data/report/?tempf=53`)).code, 200);
  assert.equal(wx.current().tempF, 53);
  assert.equal((await upload(wx, 'GET', '/wx/0123456789abcdef?tempf=99')).code, 404);
  assert.equal((await upload(wx, 'GET', `${p}?stationtype=x`)).code, 400);
  assert.equal(wx.current().tempF, 53);
  // The last reading survives a restart.
  const again = new WxStations({ store, dataDir: dir, now: () => Date.parse('2026-12-09T12:00:00Z') });
  assert.equal(again.last.tempF, 53);
  wx.save({ type: 'none' });
  assert.equal((await upload(wx, 'GET', `${p}?tempf=60`)).code, 404);
  assert.equal(wx.current(), null);
});

test('readings go stale: 20 minutes for uploads', async () => {
  const { wx, tick } = fresh();
  const p = wx.save({ type: 'upload' }).uploadPath;
  await upload(wx, 'GET', `${p}?tempf=40`);
  tick(19 * 60e3);
  assert.equal(wx.current().tempF, 40);
  tick(2 * 60e3);
  assert.equal(wx.current(), null);
  assert.equal(wx.view().fresh, false);
});

test('APRS-IS: receive-only login filtered to the station; its weather is kept, others ignored; reconnects', () => {
  const { wx, sockets } = fresh();
  assert.throws(() => wx.save({ type: 'aprs', aprsCall: 'not a call!' }), /APRS callsign/);
  wx.save({ type: 'aprs', aprsCall: 'n0call-13', name: '' });
  const s = sockets.at(-1);
  s.emit('connect');
  assert.equal(s.written[0], 'user N0CALL pass -1 vers allstarVCR 1.2.3 filter b/N0CALL-13\r\n');
  s.emit('data', '# aprsc 2.1\r\nN0CALL-1>APRS:!4903.50N/07201.75W_220/004t099\r\nN0CALL-13>APRS,TCPIP*:!4903.50N/07201.75W_220/0');
  assert.equal(wx.current(), null);
  s.emit('data', '04g005t077h50b09900\r\n');
  assert.equal(wx.current().tempF, 77);
  assert.equal(wx.current().station, 'N0CALL-13');
  const before = sockets.length;
  s.emit('close');
  assert.match(wx.status, /trying again/);
  wx.stop();
  assert.equal(sockets.length, before);
});

test('the picture: the station is "now" (NWS sky text kept); alone without NWS weather', () => {
  const nws = { place: 'Nashville, TN', forecast: [{ name: 'Tonight' }], alerts: [], now: { tempF: 60, text: 'Cloudy', humidity: 70, windMph: 5, windDir: 'S' } };
  const mine = { tempF: 55, feelsF: 55, humidity: null, windMph: 0, windDir: '', gustMph: 0, pressureInHg: 30.1, rainTodayIn: 0.2, receivedAt: '2026-12-09T12:00:00Z', station: 'Club station' };
  const w = withStation(nws, mine);
  assert.deepStrictEqual([w.place, w.now.tempF, w.now.text, w.now.humidity, w.now.windMph, w.now.windDir, w.now.station, w.now.own], ['Nashville, TN', 55, 'Cloudy', 70, 0, '', 'Club station', true]);
  assert.equal(w.forecast.length, 1);
  const alone = withStation(null, mine);
  assert.deepStrictEqual([alone.place, alone.now.tempF, alone.forecast, alone.now.text], ['Club station', 55, [], '']);
});

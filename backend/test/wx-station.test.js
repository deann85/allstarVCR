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

const { parsePosition, aprsPasscode, aprsWxPacket, aprsNodePacket, distance } = require('../src/wx-station');

test('positions: plain, timestamped, compressed; distance and bearing', () => {
  assert.deepStrictEqual(parsePosition('!3609.76N/08646.90W_220/004'), { lat: 36 + 9.76 / 60, lon: -(86 + 46.9 / 60) });
  const c = parsePosition('!/5L!!<*e7_7P[');
  assert.ok(Math.abs(c.lat - 49.5) < 1e-6 && Math.abs(c.lon + 72.75) < 1e-4);
  assert.equal(parsePosition('_10090556c220s004t077'), null);
  const d = distance({ lat: 36.16, lon: -86.78 }, { lat: 36.5, lon: -86.5 });
  assert.equal(Math.round(d.miles), 28);
  assert.equal(d.dir, 'NNE');
});

test('APRS-IS passcode, weather and AllStar node packets', () => {
  assert.equal(aprsPasscode('N0CALL'), 13023);
  assert.equal(aprsPasscode('n0call-13'), 13023);
  const pos = { lat: 36.1627, lon: -86.7816 };
  const wx = aprsWxPacket('N0CALL-13', pos, { windDeg: 310, windMph: 7.6, gustMph: 12.3, tempF: 48.2, humidity: 71, pressureInHg: 30.05, rainTodayIn: 0.04, rainHourIn: 0 });
  assert.equal(wx, 'N0CALL-13>APZAVC,TCPIP*:!3609.76N/08646.90W_310/008g012t048r000P004h71b10176allstarVCR');
  const back = parseAprsWx(wx.slice(wx.indexOf(':') + 1));
  assert.deepStrictEqual([back.tempF, back.humidity, back.windDeg, back.pressureInHg], [48, 71, 310, 30.05]);
  assert.match(aprsWxPacket('N0CALL-13', { lat: -33.5, lon: 151.25 }, { tempF: -5, humidity: 100 }), /!3330\.00S\/15115\.00E_\.\.\.\/\.\.\.g\.\.\.t-05h00allstarVCR$/);
  assert.equal(aprsNodePacket('N0CALL-10', pos, { node: '12345', freq: '146.52', tone: '100', offset: '-0.6' }), 'N0CALL-10>APZAVC,TCPIP*:!3609.76NA08646.90W0146.520MHz T100 -060 AllStar 12345');
  assert.equal(aprsNodePacket('N0CALL-10', pos, { node: '12345' }), 'N0CALL-10>APZAVC,TCPIP*:!3609.76NA08646.90W0AllStar 12345');
});

test('APRS settings: passcode checked, SSIDs, weather only for an uploading station; the passcode never goes back to the page', () => {
  const { wx } = fresh();
  wx.location = () => ({ lat: 36.16, lon: -86.78 });
  assert.throws(() => wx.save({ type: 'none', aprs: { call: 'N0CALL', passcode: '12345', node: { on: true } } }), /passcode is not the one/);
  assert.throws(() => wx.save({ type: 'none', aprs: { call: 'N0CALL', passcode: '13023', wx: { on: true } } }), /your own station/);
  assert.throws(() => wx.save({ type: 'upload', aprs: { call: 'N0CALL', passcode: '13023', node: { on: true, ssid: 13 }, wx: { on: true, ssid: 13 } } }), /different SSIDs/);
  assert.throws(() => wx.save({ type: 'none', aprs: { call: 'N0CALL', passcode: '13023', node: { on: true, freq: 'abc' } } }), /frequency/);
  const v = wx.save({ type: 'upload', aprs: { call: 'n0call', passcode: '13023', node: { on: true, freq: '146.52' }, wx: { on: true } } });
  assert.deepStrictEqual([v.aprs.call, v.aprs.passcode, v.aprs.hasPasscode, v.aprs.node.ssid, v.aprs.wx.ssid], ['N0CALL', '', true, 10, 13]);
  // Saving again without retyping the passcode keeps it.
  const again = wx.save({ type: 'upload', aprs: { call: 'N0CALL', passcode: '', node: { on: true }, wx: { on: false } } });
  assert.equal(again.aprs.hasPasscode, true);
});

test('posting: waits for a verified login, sends the node beacon, then hangs up', () => {
  const { wx, sockets, tick } = fresh();
  wx.location = () => ({ lat: 36.1627, lon: -86.7816 });
  wx.nodeNumber = () => '12345';
  wx.save({ type: 'none', aprs: { call: 'N0CALL', passcode: '13023', node: { on: true } } });
  wx._postTick();
  const s = sockets.at(-1);
  s.end = () => {};
  s.emit('connect');
  assert.equal(s.written[0], 'user N0CALL-10 pass 13023 vers allstarVCR 1.2.3\r\n');
  s.emit('data', '# aprsc 2.1\r\n');
  assert.equal(s.written.length, 1); // nothing before the login answer
  s.emit('data', '# logresp N0CALL-10 verified, server T2TEST\r\n');
  assert.equal(s.written[1], 'N0CALL-10>APZAVC,TCPIP*:!3609.76NA08646.90W0AllStar 12345\r\n');
  assert.match(wx.view().aprs.node.status, /Sent/);
  // Not again until 30 minutes have passed.
  const n = sockets.length;
  tick(10 * 60e3);
  wx._postTick();
  assert.equal(sockets.length, n);
  tick(21 * 60e3);
  wx._postTick();
  assert.equal(sockets.length, n + 1);
  clearInterval(wx.postTimer);
});

test('posting: an unverified login sends nothing', () => {
  const { wx, sockets } = fresh();
  wx.location = () => ({ lat: 36.1627, lon: -86.7816 });
  wx.save({ type: 'none', aprs: { call: 'N0CALL', passcode: '13023', node: { on: true } } });
  wx._postTick();
  const s = sockets.at(-1);
  s.end = () => {};
  s.emit('connect');
  s.emit('data', '# logresp N0CALL-10 unverified, server T2TEST\r\n');
  assert.equal(s.written.length, 1);
  assert.match(wx.view().aprs.node.status, /unverified/);
  clearInterval(wx.postTimer);
});

test('finding stations: range filter around the place; weather stations with a position, nearest first', () => {
  const { wx, sockets } = fresh();
  assert.throws(() => wx.startScan(), /Map page/);
  wx.location = () => ({ lat: 36.16, lon: -86.78 });
  wx.startScan();
  const s = sockets.at(-1);
  s.emit('connect');
  assert.equal(s.written[0], 'user N0CALL pass -1 vers allstarVCR 1.2.3 filter r/36.160/-86.780/80\r\n');
  s.emit('data', [
    'FAR-13>APRS,TCPIP*:!3630.00N/08630.00W_090/005g010t050h60b10150', // ~28 miles NNE
    'NEAR-13>APRS,TCPIP*:!3610.00N/08647.00W_000/000g000t052', // ~0.5 mile
    'CAR-9>APRS,TCPIP*:!3610.00N/08647.00W>moving', // not weather
    'POSLESS-13>APRS,TCPIP*:!3611.00N/08648.00W_', // position first...
    'POSLESS-13>APRS,TCPIP*:_12090556c220s004g005t044h80', // ...then positionless weather
    '',
  ].join('\r\n'));
  const v = wx.scanView();
  assert.equal(v.running, true);
  assert.deepStrictEqual(v.stations.map((x) => x.call), ['NEAR-13', 'POSLESS-13', 'FAR-13']);
  assert.equal(v.stations[2].tempF, 50);
  wx.stopScan();
  assert.equal(wx.scanView().running, false);
  clearInterval(wx.postTimer);
});

test('saving only the APRS section keeps the station', () => {
  const { wx } = fresh();
  wx.location = () => ({ lat: 36.16, lon: -86.78 });
  wx.save({ type: 'aprs', aprsCall: 'N0CALL-13', name: 'Hilltop' });
  const v = wx.save({ aprs: { call: 'N0CALL', passcode: '13023', node: { on: true } } });
  assert.deepStrictEqual([v.type, v.aprsCall, v.name, v.aprs.node.on], ['aprs', 'N0CALL-13', 'Hilltop', true]);
  wx.stop();
  clearInterval(wx.postTimer);
});

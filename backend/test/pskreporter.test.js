const test = require('node:test');
const assert = require('node:assert');
const { PskReporter, parse, shape, gridToLatLon, band, validCall, MIN_GAP, ERROR_GAP } = require('../src/pskreporter');
const { sanitizeSettings } = require('../src/scene');

// Made-up stations only (…0DEMO): the shape of PSK Reporter's XML answer.
const XML = `<?xml version="1.0"?><receptionReports>
<activeReceiver callsign="X0IGNORE" locator="AA00"/>
<receptionReport receiverCallsign="DL0DEMO" receiverLocator="JO62qm" senderCallsign="N0CALL" senderLocator="EM65" frequency="14075123" flowStartSeconds="1797300000" mode="FT8" sNR="-12" receiverDXCC="Fed. Rep. of Germany"/>
<receptionReport receiverCallsign="DL0DEMO" receiverLocator="JO62qm" senderCallsign="N0CALL" senderLocator="EM65" frequency="14075100" flowStartSeconds="1797300600" mode="FT8" sNR="-3" receiverDXCC="Fed. Rep. of Germany"/>
<receptionReport receiverCallsign="VK0DEMO" receiverLocator="QF56" senderCallsign="N0CALL" senderLocator="EM65" frequency="7074000" flowStartSeconds="1797300300" mode="FT8" sNR="-20" receiverDXCC="Australia"/>
<receptionReport receiverCallsign="X0NOGRID" receiverLocator="" senderCallsign="N0CALL" frequency="7074000" flowStartSeconds="1797300300" mode="FT8" sNR="-1"/>
</receptionReports>`;

test('parse + shape: newest report per receiver and band, distance from the sender locator', () => {
  const { home, reports } = shape(parse(XML));
  assert.deepEqual(home, gridToLatLon('EM65'));
  assert.equal(reports.length, 2);
  assert.equal(reports[0].rx, 'DL0DEMO');
  assert.equal(reports[0].snr, -3);
  assert.equal(reports[0].band, '20m');
  assert.equal(reports[1].band, '40m');
  assert.ok(reports[1].km > 13000);
  assert.equal(band(50313000), '6m');
  assert.ok(validCall('N0CALL') && !validCall('HELLO') && !validCall(''));
});

test('polite polling: at most every 5 minutes, 15 after an error, nothing for a bad call', async () => {
  let t = 1e12;
  const asked = [];
  let answer = { ok: true, status: 200, text: async () => XML };
  const psk = new PskReporter({ now: () => t, version: '1.1.21', fetchFn: async (url, opt) => { asked.push({ url, ua: opt.headers['User-Agent'] }); return answer; } });
  assert.match(psk.view('hello').error, /doesn't look like a call sign/);
  assert.equal(asked.length, 0);
  psk.view('n0call');
  await new Promise((r) => setImmediate(r));
  assert.equal(asked.length, 1);
  assert.match(asked[0].url, /senderCallsign=N0CALL&flowStartSeconds=-86400&rronly=1/);
  assert.equal(asked[0].ua, 'allstarVCR/1.1.21');
  assert.equal(psk.view('N0CALL').reports.length, 2);
  t += MIN_GAP - 1000; psk.view('N0CALL'); await new Promise((r) => setImmediate(r));
  assert.equal(asked.length, 1);
  answer = { ok: false, status: 503, text: async () => '' };
  t += 2000; psk.view('N0CALL'); await new Promise((r) => setImmediate(r));
  assert.equal(asked.length, 2);
  const v = psk.view('N0CALL');
  assert.match(v.error, /busy/);
  assert.equal(v.reports.length, 2); // keeps the last good answer
  t += ERROR_GAP - 1000; psk.view('N0CALL'); await new Promise((r) => setImmediate(r));
  assert.equal(asked.length, 2);
});

test('Scene settings for PSK Reporter: off by default, checked', () => {
  const s = sanitizeSettings({});
  assert.equal(s.psk, false);
  assert.equal(s.pskSpan, 360);
  const t = sanitizeSettings({ psk: true, pskCall: ' n0call/p<script> ', pskEvery: 0, pskSpan: 99 });
  assert.equal(t.psk, true);
  assert.equal(t.pskCall, 'N0CALL/PSCRI'); // only letters, digits and /, at most 12
  assert.equal(t.pskEvery, 1);
  assert.equal(t.pskSpan, 360);
});

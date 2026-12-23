'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Weather, shapePeriods, shapeObservation, compass } = require('../src/weather');
const { Scene, sanitizeSettings, DEFAULTS } = require('../src/scene');
const { collect } = require('../src/cast');
const { Streamer } = require('../src/streamer');

const json = (o) => ({ ok: true, status: 200, json: async () => o });

test('weather: observation and forecast shaping', () => {
  const o = shapeObservation({ temperature: { value: 20 }, windSpeed: { value: 16.09 }, windDirection: { value: 190 }, relativeHumidity: { value: 55.4 }, textDescription: 'Clear' });
  assert.equal(o.tempF, 68);
  assert.equal(o.windMph, 10);
  assert.equal(o.windDir, 'S');
  assert.equal(o.humidity, 55);
  assert.equal(compass(0), 'N');
  const p = shapePeriods([{ name: 'Tonight', temperature: 50, temperatureUnit: 'F', isDaytime: false, shortForecast: 'Clear', windDirection: 'N', windSpeed: '5 mph', probabilityOfPrecipitation: { value: 10 } }]);
  assert.deepEqual([p[0].name, p[0].temp, p[0].wind, p[0].rain], ['Tonight', 50, 'N 5 mph', 10]);
});

test('weather: NWS flow, caching, stale answer when offline', async () => {
  let calls = 0;
  let down = false;
  const fetchImpl = async (url) => {
    calls++;
    if (down) throw new Error('offline');
    if (url.includes('/points/')) return json({ properties: { forecast: 'https://x/fc', observationStations: 'https://x/st', relativeLocation: { properties: { city: 'Nashville-Davidson (balance)', state: 'TN' } } } });
    if (url.endsWith('/fc')) return json({ properties: { periods: [{ name: 'Today', temperature: 70, temperatureUnit: 'F' }] } });
    if (url.includes('/alerts/')) return json({ features: [{ properties: { event: 'Wind Advisory', headline: 'h', severity: 'Minor' } }] });
    if (url.endsWith('/st')) return json({ features: [{ id: 'https://x/stations/A', properties: { name: 'A' } }] });
    if (url.endsWith('/observations/latest')) return json({ properties: { temperature: { value: 10 }, textDescription: 'Cloudy' } });
    throw new Error(`unexpected ${url}`);
  };
  let t = 0;
  const w = new Weather({ fetchImpl, now: () => t });
  const a = await w.conditions(36.16, -86.78);
  assert.equal(a.place, 'Nashville, TN');
  assert.equal(a.now.tempF, 50);
  assert.equal(a.alerts[0].event, 'Wind Advisory');
  const n = calls;
  await w.conditions(36.16, -86.78);
  assert.equal(calls, n, 'second call is cached');
  t += 11 * 60e3;
  down = true;
  const stale = await w.conditions(36.16, -86.78);
  assert.equal(stale.now.tempF, 50, 'keeps the last good answer');
  await assert.rejects(new Weather({ fetchImpl }).conditions(1, 1), /offline/, 'nothing cached: the error shows');
});

function sceneFixture(extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scene-'));
  const store = { data: { settings: {}, schedules: [], nets: [] }, save() {} };
  const scene = new Scene({ store, cfg: { dataDir: dir, timezone: 'America/Chicago', port: 1, localNode: '123456' }, nodes: () => ['123456'], ...extra });
  return { scene, store, dir };
}

test('scene: settings are clamped, key is stable, tokenOk', () => {
  assert.deepEqual(sanitizeSettings({}), DEFAULTS);
  const s = sanitizeSettings({ radarEvery: 1, radarFor: 99999, scroll: 'x', netDays: 99, radar: false });
  assert.equal(s.radarEvery, 20);
  assert.equal(s.radarFor, 300);
  assert.equal(s.scroll, DEFAULTS.scroll);
  // the TV-guide cycle: schedule for 1-30 min, full-screen weather 10-120 s, a page of nets 5-60 s
  const c = sanitizeSettings({ guideFor: 5, fullFor: 999, pageHold: 'x' });
  assert.deepStrictEqual([c.guideFor, c.fullFor, c.pageHold], [60, 120, DEFAULTS.pageHold]);
  assert.deepStrictEqual([DEFAULTS.guideFor, DEFAULTS.fullFor, DEFAULTS.pageHold], [300, 20, 10]);
  assert.equal(s.netDays, 14);
  assert.equal(s.layout, 'grid');
  assert.equal(sanitizeSettings({ layout: 'cards' }).layout, 'cards');
  assert.equal(sanitizeSettings({ layout: 'x' }).layout, 'grid');
  assert.equal(s.radar, false);
  const { scene, dir } = sceneFixture();
  const k = scene.token;
  assert.match(k, /^[a-f0-9]{32}$/);
  assert.equal(new Scene({ store: scene.store, cfg: scene.cfg }).token, k, 'saved in the data folder');
  assert.ok(scene.tokenOk(k));
  assert.ok(!scene.tokenOk(k.slice(1)) && !scene.tokenOk('') && !scene.tokenOk(undefined));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('scene: data shows the net on the air and who is talking', async () => {
  const now = new Date('2026-12-05T02:30:00Z'); // 8:30 PM Friday in Chicago
  const { scene, store, dir } = sceneFixture({
    station: () => ({ callsign: 'W1TEST' }),
    location: () => null,
    statusOf: () => ({ connections: [{ node: '555', callsign: 'K1ABC', keyed: true }] }),
  });
  store.data.nets = [{ id: 'n1', name: 'Friday Social', category: 'social', netControl: 'N0CALL', hub: 'Hub A' }];
  store.data.schedules = [
    { id: 's1', enabled: true, label: 'x', node: '555', mode: 'transceive', connect: '20:00', disconnect: '21:30', days: [5], netId: 'n1' },
    { id: 's2', enabled: true, label: 'Late DX', node: '556', mode: 'transceive', connect: '22:00', disconnect: '23:00', days: [5] },
  ];
  const d = await scene.data(now);
  assert.equal(d.onAir.label, 'Friday Social');
  assert.deepEqual(d.talking, [{ callsign: 'K1ABC', node: '555' }]);
  assert.equal(d.nets[0].state, 'live');
  assert.equal(d.nets[0].node, '555', 'the channel (node) is sent for the time grid');
  assert.equal(d.settings.layout, 'grid');
  assert.equal(d.nets.find((n) => n.label === 'Late DX').state, 'upcoming');
  assert.equal(d.weather, null);
  assert.match(d.weatherError, /location/i);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('cast: mDNS answers become a list of TVs', () => {
  const svc = '_googlecast._tcp.local';
  const list = collect([
    { name: `Chromecast-abc._googlecast._tcp.local`, type: 'SRV', data: { target: 'abc.local', port: 8009 } },
    { name: `Chromecast-abc.${svc}`, type: 'TXT', data: [Buffer.from('fn=Living Room'), Buffer.from('md=Chromecast'), Buffer.from('id=abc')] },
    { name: 'abc.local', type: 'A', data: '192.168.1.50' },
    { name: `Other.${svc}`, type: 'SRV', data: { target: 'nohost.local', port: 8009 } },
  ]);
  assert.deepEqual(list, [{ id: 'abc', name: 'Living Room', model: 'Chromecast', host: '192.168.1.50', port: 8009, kind: 'chromecast' }]);
});

test('streamer: the TV stream needs no key, and a scene video stream is marked', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scene-st-'));
  const store = { data: { settings: {}, streams: [] }, save() {} };
  const st = new Streamer({ store, cfg: { dataDir: dir, localNode: '123456' }, listeners: { get() { throw new Error('no audio in this test'); } }, localNodes: () => ['123456'] });
  const tv = await st.create({ preset: 'tv', name: 'Lobby' });
  assert.equal(tv.kind, 'hls');
  assert.equal(tv.video, 'scene');
  assert.equal(tv.hasSecret, true);
  const yt = await st.create({ preset: 'youtube', secret: 'abcd-1234', video: 'scene' });
  assert.equal(yt.video, 'scene');
  const yt2 = await st.create({ preset: 'youtube', secret: 'abcd-1234' });
  assert.equal(yt2.video, 'card');
  await assert.rejects(st.create({ preset: 'youtube' }), /stream key/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('UTC next to the local time: off unless turned on', () => {
  const { sanitizeSettings, DEFAULTS } = require('../src/scene');
  assert.equal(DEFAULTS.utcClock, false);
  assert.equal(sanitizeSettings({}).utcClock, false);
  assert.equal(sanitizeSettings({ utcClock: true }).utcClock, true);
  assert.equal(sanitizeSettings({ utcClock: 'yes' }).utcClock, false);
});

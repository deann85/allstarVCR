'use strict';
/** Regional weather and the national radar for the Scene (src/regions.js, Weather.cities, Scene area mode). */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { REGIONS, NATIONAL, nearestRegion, byId } = require('../src/regions');
const { Weather } = require('../src/weather');
const { Scene, sanitizeSettings } = require('../src/scene');

test('regions: every city has a station and a side, ids are unique', () => {
  const ids = new Set();
  for (const r of [...REGIONS, NATIONAL]) {
    assert.ok(!ids.has(r.id), r.id);
    ids.add(r.id);
    assert.ok(r.cities.length >= 8, r.id);
    for (const c of r.cities) {
      assert.match(c.st, /^K[A-Z0-9]{3}$/, `${r.id} ${c.name}`);
      assert.ok(['l', 'r'].includes(c.side));
      assert.ok(c.lat > 24 && c.lat < 50 && c.lon > -125 && c.lon < -66, `${c.name} is in the lower 48`);
    }
  }
});

test('regions: the region around a place; none outside the lower 48', () => {
  assert.equal(nearestRegion({ lat: 35.15, lon: -86.57 }).id, 'tnvalley'); // Fayetteville TN
  assert.equal(nearestRegion({ lat: 47.6, lon: -122.3 }).id, 'northwest');
  assert.equal(nearestRegion({ lat: 25.8, lon: -80.2 }).id, 'florida');
  assert.equal(nearestRegion({ lat: 21.3, lon: -157.8 }), null); // Honolulu
  assert.equal(nearestRegion(null), null);
  assert.equal(byId('nope'), null);
});

test('scene settings: area options default off and only take known values', () => {
  const d = sanitizeSettings({});
  assert.deepStrictEqual([d.wxArea, d.region, d.regional, d.national], ['local', 'auto', false, false]);
  const s = sanitizeSettings({ wxArea: 'region', region: 'florida', regional: true, national: true });
  assert.deepStrictEqual([s.wxArea, s.region, s.regional, s.national], ['region', 'florida', true, true]);
  assert.deepStrictEqual([d.regionalEvery, d.nationalEvery], [15, 30]);
  const e = sanitizeSettings({ regionalEvery: 0, nationalEvery: 9999 });
  assert.deepStrictEqual([e.regionalEvery, e.nationalEvery], [1, 240], 'every 1 minute to 4 hours');
  assert.equal(sanitizeSettings({ regionalEvery: 2 }).regionalEvery, 2, 'under five minutes is allowed');
  assert.equal(sanitizeSettings({ region: 'all' }).region, 'all', 'all regions taking turns');
  assert.deepStrictEqual([d.areaHold, sanitizeSettings({ areaHold: 1 }).areaHold, sanitizeSettings({ areaHold: 999 }).areaHold], [15, 5, 120]);
  const bad = sanitizeSettings({ wxArea: 'mars', region: '../x', regional: 'yes', national: 1 });
  assert.deepStrictEqual([bad.wxArea, bad.region, bad.regional, bad.national], ['local', 'auto', false, false]);
});

/** A fake api.weather.gov: every station reports 50 °F, every forecast High 60 / Low 40. */
function fakeFetch(calls) {
  return async (url) => {
    calls.push(url);
    const json = (j) => ({ ok: true, json: async () => j });
    if (url.includes('/observations/latest')) return json({ properties: { temperature: { value: 10 }, textDescription: 'Cloudy' } });
    if (url.includes('/points/')) return json({ properties: { forecast: `https://fc/${url.split('/points/')[1]}`, observationStations: 'x', relativeLocation: { properties: {} } } });
    if (url.startsWith('https://fc/')) return json({ properties: { periods: [{ name: 'Today', temperature: 60, isDaytime: true, shortForecast: 'Sunny' }, { name: 'Tonight', temperature: 40, isDaytime: false, shortForecast: 'Clear' }] } });
    if (url.includes('rainviewer')) return json({ host: 'https://tiles', radar: { past: [{ time: 1, path: '/p1' }] } });
    return { ok: false, status: 404 };
  };
}

test('weather: city lists come from the cache at once and are fetched in the background', async () => {
  const calls = [];
  let t = 0;
  const w = new Weather({ fetchImpl: fakeFetch(calls), now: () => t });
  const list = byId('florida').cities;
  assert.equal(w.cities('florida', list), null, 'nothing yet: the page does not wait');
  while (w.loading.has('florida')) await new Promise((r) => setTimeout(r, 5));
  const got = w.cities('florida', list);
  assert.equal(got.length, list.length);
  assert.deepStrictEqual([got[0].name, got[0].tempF, got[0].text, got[0].hiF, got[0].loF], ['Miami', 50, 'Cloudy', 60, 40]);
  const n = calls.length;
  w.cities('florida', list);
  assert.equal(calls.length, n, 'fresh: no new requests');
  t += 16 * 60e3;
  assert.equal(w.cities('florida', list).length, list.length, 'stale: the old list is still shown while it refreshes');
  while (w.loading.has('florida')) await new Promise((r) => setTimeout(r, 5));
  assert.ok(calls.length > n, 'and it was fetched again');
});

test('scene: "Weather for: a region" shows the region, not the place, and the maps get the radar', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avcr-regions-'));
  const store = { data: { settings: {}, schedules: [], nets: [] }, save() {} };
  const weather = new Weather({ fetchImpl: fakeFetch([]) });
  const scene = new Scene({ store, cfg: { dataDir: dir, timezone: 'America/Chicago', port: 1, localNode: '123456' }, nodes: () => [], location: () => ({ lat: 35.15, lon: -86.57 }), weather });
  scene.saveSettings({ wxArea: 'region', regional: true, national: true });
  await scene.data();
  while (weather.loading.size) await new Promise((r) => setTimeout(r, 5));
  const d = await scene.data();
  assert.equal(d.weather, null, 'no place of its own');
  assert.deepStrictEqual(d.where, { ...byId('tnvalley').center, zoom: 6, area: true });
  assert.equal(d.regional.name, 'Tennessee & Ohio Valleys');
  assert.equal(d.regional.cities.length, byId('tnvalley').cities.length);
  assert.equal(d.national.cities.length, NATIONAL.cities.length);
  assert.equal(d.radar.frames.length, 1);
  assert.deepStrictEqual([d.settings.wxArea, d.settings.regional, d.settings.national], ['region', true, true]);

  // No place and "around this station": ask for a region instead of guessing.
  const s2 = new Scene({ store: { data: { settings: {}, schedules: [], nets: [] }, save() {} }, cfg: { dataDir: dir, timezone: 'UTC', port: 1, localNode: '1' }, nodes: () => [], location: () => null, weather });
  s2.saveSettings({ wxArea: 'region' });
  assert.match((await s2.data()).weatherError, /Pick a region/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('scene: "All regions" sends every region for the page to rotate, and the radar break covers the country', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avcr-regions-'));
  const store = { data: { settings: {}, schedules: [], nets: [] }, save() {} };
  const weather = new Weather({ fetchImpl: fakeFetch([]) });
  const scene = new Scene({ store, cfg: { dataDir: dir, timezone: 'America/Chicago', port: 1, localNode: '123456' }, nodes: () => [], location: () => ({ lat: 35.15, lon: -86.57 }), weather });
  scene.saveSettings({ wxArea: 'region', region: 'all', regional: true, national: true, regionalEvery: 1, nationalEvery: 2, areaHold: 10 });
  await scene.data();
  while (weather.loading.size) await new Promise((r) => setTimeout(r, 5));
  const d = await scene.data();
  assert.equal(d.regions.length, REGIONS.length, 'every region');
  assert.deepStrictEqual(d.regions.map((r) => r.id), REGIONS.map((r) => r.id), 'in order');
  assert.ok(d.regions.every((r) => r.cities.length), 'each with its cities');
  assert.deepStrictEqual(d.where, { ...NATIONAL.center, zoom: NATIONAL.zoom, area: true, name: NATIONAL.name });
  assert.equal(d.regional.id, REGIONS[0].id, 'older pages still get one region');
  assert.equal(d.weatherError, undefined);
  assert.deepStrictEqual([d.settings.region, d.settings.areaHold, d.settings.regionalEvery, d.settings.nationalEvery], ['all', 10, 1, 2]);

  // All regions on the regional map, the station's own place on top: the place still comes from the NWS.
  scene.saveSettings({ wxArea: 'local', region: 'all', regional: true });
  const l = await scene.data();
  assert.equal(l.regions.length, REGIONS.length);
  assert.ok(l.weather, 'the station place weather is still shown');
  assert.equal(l.where.area, undefined);

  // One region: no list.
  scene.saveSettings({ wxArea: 'region', region: 'florida', regional: true });
  assert.equal((await scene.data()).regions, undefined);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('weather: all the city lists share one queue, a few cities at a time', async () => {
  let open = 0;
  let most = 0;
  const base = fakeFetch([]);
  const slow = async (url) => {
    open++;
    most = Math.max(most, open);
    await new Promise((r) => setTimeout(r, 2));
    try {
      return await base(url);
    } finally {
      open--;
    }
  };
  const w = new Weather({ fetchImpl: slow });
  for (const r of REGIONS) w.cities(r.id, r.cities);
  while (w.loading.size) await new Promise((r) => setTimeout(r, 5));
  // Each city asks for its report and its forecast (and the grid) together: 4 cities = at most ~12 requests.
  assert.ok(most <= 12, `at most 4 cities at once across all regions (saw ${most} requests open)`);
  for (const r of REGIONS) assert.equal(w.cities(r.id, r.cities).length, r.cities.length, r.id);
});

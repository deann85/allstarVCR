'use strict';
/**
 * Weather for the Scene picture (stream and TV): current conditions, the forecast and active
 * alerts from the US National Weather Service (api.weather.gov, free, no key), plus the list of
 * radar frames from RainViewer (the browser fetches the radar tiles itself).
 *
 * Everything is cached (conditions 10 min, radar frames 5 min) and the last good answer is kept
 * when the internet is down, so the picture never goes blank.
 */
const UA = 'allstarVCR-scene (amateur radio node dashboard)';
const TTL = { weather: 10 * 60e3, radar: 5 * 60e3, grid: 24 * 3600e3, city: 15 * 60e3, cityForecast: 60 * 60e3 };

const cToF = (c) => (c == null ? null : Math.round((c * 9) / 5 + 32));
const kmhToMph = (k) => (k == null ? null : Math.round(k * 0.621371));
const COMPASS = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
const compass = (deg) => (deg == null ? '' : COMPASS[Math.round(deg / 22.5) % 16]);

async function getJson(url, fetchImpl, timeout = 12000) {
  const res = await fetchImpl(url, { headers: { 'User-Agent': UA, Accept: 'application/geo+json, application/json' }, signal: AbortSignal.timeout(timeout) });
  if (!res.ok) throw new Error(`${new URL(url).host} answered ${res.status}`);
  return res.json();
}

/** NWS "forecast" periods -> what the picture shows. */
function shapePeriods(periods) {
  return (periods || []).slice(0, 6).map((p) => ({
    name: p.name,
    temp: p.temperature,
    unit: p.temperatureUnit,
    isDay: p.isDaytime,
    short: p.shortForecast,
    wind: [p.windDirection, p.windSpeed].filter(Boolean).join(' '),
    rain: p.probabilityOfPrecipitation?.value ?? null,
    detail: p.detailedForecast,
  }));
}

/** NWS observation properties -> current conditions (null fields when the station doesn't report). */
function shapeObservation(o) {
  if (!o) return null;
  return {
    tempF: cToF(o.temperature?.value),
    feelsF: cToF(o.heatIndex?.value ?? o.windChill?.value ?? o.temperature?.value),
    text: o.textDescription || '',
    humidity: o.relativeHumidity?.value == null ? null : Math.round(o.relativeHumidity.value),
    windMph: kmhToMph(o.windSpeed?.value),
    windDir: compass(o.windDirection?.value),
    gustMph: kmhToMph(o.windGust?.value),
    at: o.timestamp || null,
  };
}

class Weather {
  constructor({ fetchImpl = globalThis.fetch, now = () => Date.now() } = {}) {
    this.fetch = fetchImpl;
    this.now = now;
    this.cache = new Map(); // key -> { at, value }
    this.loading = new Set(); // city lists being fetched in the background
    // One queue for every city fetch, so a dozen maps loading at once (all regions taking turns)
    // still ask the NWS a few cities at a time.
    this.slots = 4;
    this.waiting = [];
  }

  async _slot(fn) {
    if (this.slots <= 0) await new Promise((r) => this.waiting.push(r));
    else this.slots--;
    try {
      return await fn();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.slots++;
    }
  }

  async _cached(key, ttl, load) {
    const hit = this.cache.get(key);
    if (hit && this.now() - hit.at < ttl) return hit.value;
    try {
      const value = await load();
      this.cache.set(key, { at: this.now(), value });
      return value;
    } catch (e) {
      if (hit) return hit.value; // stale beats blank
      throw e;
    }
  }

  async _grid(lat, lon) {
    return this._cached(`grid:${lat},${lon}`, TTL.grid, async () => {
      const p = (await getJson(`https://api.weather.gov/points/${lat.toFixed(4)},${lon.toFixed(4)}`, this.fetch)).properties;
      return { forecast: p.forecast, stations: p.observationStations, city: String(p.relativeLocation?.properties?.city || '').replace(/\s*\(.*?\)/g, '').replace(/-.*$/, '').replace(/ metropolitan government/i, ''), state: p.relativeLocation?.properties?.state };
    });
  }

  /** @returns {{ place, now, forecast, alerts, updatedAt }} */
  async conditions(lat, lon) {
    return this._cached(`wx:${lat},${lon}`, TTL.weather, async () => {
      const grid = await this._grid(lat, lon);
      const [fc, alerts, obs] = await Promise.all([
        getJson(grid.forecast, this.fetch),
        getJson(`https://api.weather.gov/alerts/active?point=${lat.toFixed(4)},${lon.toFixed(4)}`, this.fetch).catch(() => ({ features: [] })),
        (async () => {
          // The nearest station sometimes has no temperature: try the next few.
          const list = (await getJson(grid.stations, this.fetch)).features.slice(0, 4);
          for (const s of list) {
            try {
              const o = shapeObservation((await getJson(`${s.id}/observations/latest`, this.fetch)).properties);
              if (o && o.tempF != null) return { ...o, station: s.properties?.name || '' };
            } catch {
              /* next station */
            }
          }
          return null;
        })().catch(() => null),
      ]);
      return {
        place: [grid.city, grid.state].filter(Boolean).join(', '),
        now: obs,
        forecast: shapePeriods(fc.properties?.periods),
        alerts: (alerts.features || []).slice(0, 3).map((f) => ({ event: f.properties.event, headline: f.properties.headline, severity: f.properties.severity })),
        updatedAt: new Date(this.now()).toISOString(),
      };
    });
  }

  /**
   * One city on the regional or national map: the temperature now from its airport's latest report,
   * and today's high and low and sky from the NWS forecast for that spot.
   * @returns {{ name, lat, lon, side, tempF, text, hiF, loF, short }}
   */
  async city(c) {
    return this._cached(`city:${c.st}`, TTL.city, async () => {
      const [obs, periods] = await Promise.all([
        getJson(`https://api.weather.gov/stations/${c.st}/observations/latest`, this.fetch)
          .then((j) => shapeObservation(j.properties))
          .catch(() => null),
        this._grid(c.lat, c.lon)
          .then((g) => this._cached(`fc:${g.forecast}`, TTL.cityForecast, () => getJson(g.forecast, this.fetch).then((j) => shapePeriods(j.properties?.periods))))
          .catch(() => []),
      ]);
      const day = periods.find((p) => p.isDay);
      const night = periods.find((p) => !p.isDay);
      const v = {
        tempF: obs?.tempF ?? null,
        text: obs?.text || '',
        hiF: day?.temp ?? null,
        loF: night?.temp ?? null,
        short: periods[0]?.short || '',
      };
      if (v.tempF == null && v.hiF == null && v.loF == null) throw new Error(`no weather for ${c.st}`);
      return v;
    }).then((v) => ({ name: c.name, lat: c.lat, lon: c.lon, side: c.side, ...v }));
  }

  /**
   * The cities of a map, from the cache straight away (the page asks every few seconds and must not
   * wait); a list that is missing or old is fetched in the background, a few cities at a time.
   * @returns {Array|null} null until the first fetch is done
   */
  cities(key, list) {
    const hit = this.cache.get(`cities:${key}`);
    if ((!hit || this.now() - hit.at > TTL.city) && !this.loading.has(key)) {
      this.loading.add(key);
      this._loadCities(list)
        .then((v) => v.length && this.cache.set(`cities:${key}`, { at: this.now(), value: v }))
        .catch(() => {})
        .finally(() => this.loading.delete(key));
    }
    return hit?.value || null;
  }

  async _loadCities(list, parallel = 4) {
    const out = new Array(list.length).fill(null);
    let next = 0;
    const worker = async () => {
      while (next < list.length) {
        const i = next++;
        out[i] = await this._slot(() => this.city(list[i])).catch(() => null);
      }
    };
    await Promise.all(Array.from({ length: Math.min(parallel, list.length) }, worker));
    return out.filter(Boolean);
  }

  /** Radar frames (oldest first, last = newest) as tile URL templates. */
  async radar() {
    return this._cached('radar', TTL.radar, async () => {
      const j = await getJson('https://api.rainviewer.com/public/weather-maps.json', this.fetch);
      const frames = [...(j.radar?.past || []), ...(j.radar?.nowcast || []).slice(0, 2)];
      return { frames: frames.map((f) => ({ time: f.time, url: `${j.host}${f.path}/256/{z}/{x}/{y}/2/1_1.png` })) };
    });
  }
}

module.exports = { Weather, shapePeriods, shapeObservation, compass };

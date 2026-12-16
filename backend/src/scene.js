'use strict';
/**
 * The "Scene": one picture for the YouTube stream and for a TV. The top half is the weather
 * (forecast and temperature) for the node's location; the bottom half is the time and the nets a
 * page at a time, the net on the air first. Every few minutes a full-screen break shows the radar or
 * one of the operator's own pictures and videos.
 *
 * The picture is an ordinary web page (frontend /scene). For a TV it is just opened in the TV's
 * browser (or cast as HLS, see streamer.js). For YouTube a headless Chrome on a virtual screen
 * (Xvfb) shows the page and ffmpeg grabs that screen. Chrome and Xvfb are only needed for that,
 * and are started when a stream wants the picture and stopped when the last one stops.
 *
 * The page is not behind the dashboard login (Chrome, a TV and a Chromecast have none): it, and
 * the data it reads, need the secret "scene key" that is part of its address.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const { upcoming, allSchedules } = require('./occurrences');
const { Weather } = require('./weather');

const SIZE = { width: 1280, height: 720 };
const SIZES = { 720: SIZE, 1080: { width: 1920, height: 1080 } };
const CHROME_BINS = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'];

const which = (bin) =>
  new Promise((resolve) => execFile('which', [bin], { timeout: 5000 }, (e, out) => resolve(e ? null : String(out).trim() || null)));

const DEFAULTS = {
  weather: true,
  radar: true,
  // Like an old TV guide channel: the half-and-half schedule for guideFor seconds, then a full-screen
  // break (the radar and the operator's pictures and videos taking turns, see scene-media.js): the radar
  // and pictures for fullFor seconds, a video once through or looped for its own time; then back.
  guideFor: 300,
  fullFor: 20,
  pageHold: 10, // seconds each page of nets stays before the next one rolls up
  netDays: 3, // how far ahead the list looks
  // No longer used (kept so older saved settings still load): radarEvery, radarFor, scroll.
  radarEvery: 90,
  radarFor: 30,
  scroll: 40,
  layout: 'grid', // 'grid' (time grid like the Net Guide) or 'cards' (a list)
  utcClock: false, // UTC next to the local time on every clock (hams log in UTC)
  // PSK Reporter (pskreporter.js): a full-screen map in the breaks of where a call sign is heard,
  // every pskEvery minutes; reports from the last pskSpan minutes. Blank call = the station's own.
  psk: false,
  pskCall: '',
  pskEvery: 15,
  pskSpan: 360,
  // Weather for an area instead of one place (regions.js): the top half shows the region's cities
  // ('region') or the station's own place ('local'); the breaks can add a regional weather map and
  // the national radar.
  wxArea: 'local',
  // 'auto' = the region around the station's place, a region id, or 'all': every region taking turns
  // (a national feed): the top half moves to the next region every areaHold seconds, and each time the
  // regional map is due it shows the next region.
  region: 'auto',
  regional: false,
  national: false,
  // How often they come up: in the first break after this many minutes since the last time. The
  // floor is 1 minute: the city weather is cached on the node (15 min) whatever the interval, and the
  // picture keeps the radar tiles under RainViewer's limit itself (SceneMap's tile budget).
  regionalEvery: 15,
  nationalEvery: 30,
  areaHold: 15,
};
/**
 * The NWS weather with the operator's own station as "now" (its readings; the NWS sky text and any
 * reading the station lacks fill in). Without NWS weather (outside the US, or offline): the station alone.
 */
function withStation(w, mine) {
  const nws = w?.now || {};
  const pick = (k) => (mine[k] != null ? mine[k] : nws[k] ?? null);
  return {
    place: w?.place || mine.station,
    forecast: w?.forecast || [],
    alerts: w?.alerts || [],
    updatedAt: w?.updatedAt || mine.receivedAt,
    now: {
      tempF: pick('tempF'),
      feelsF: pick('feelsF'),
      text: nws.text || '',
      humidity: pick('humidity'),
      windMph: pick('windMph'),
      windDir: mine.windMph != null ? mine.windDir : nws.windDir || '',
      gustMph: pick('gustMph'),
      pressureInHg: mine.pressureInHg,
      rainTodayIn: mine.rainTodayIn,
      at: mine.receivedAt,
      station: mine.station,
      own: true,
    },
  };
}

const { REGIONS, REGION_IDS, NATIONAL, byId, nearestRegion } = require('./regions');

const clampInt = (v, lo, hi, d) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d;
};

/** Checks what the browser sent for the Scene settings. */
function sanitizeSettings(b = {}) {
  return {
    weather: b.weather !== false,
    radar: b.radar !== false,
    radarEvery: clampInt(b.radarEvery, 20, 900, DEFAULTS.radarEvery),
    radarFor: clampInt(b.radarFor, 10, 300, DEFAULTS.radarFor),
    netDays: clampInt(b.netDays, 1, 14, DEFAULTS.netDays),
    guideFor: clampInt(b.guideFor, 60, 1800, DEFAULTS.guideFor),
    fullFor: clampInt(b.fullFor, 10, 120, DEFAULTS.fullFor),
    pageHold: clampInt(b.pageHold, 5, 60, DEFAULTS.pageHold),
    scroll: clampInt(b.scroll, 10, 120, DEFAULTS.scroll),
    layout: b.layout === 'cards' ? 'cards' : 'grid',
    utcClock: b.utcClock === true,
    psk: b.psk === true,
    pskCall: String(b.pskCall || '').trim().toUpperCase().replace(/[^A-Z0-9/]/g, '').slice(0, 12),
    pskEvery: clampInt(b.pskEvery, 1, 240, DEFAULTS.pskEvery),
    pskSpan: [15, 60, 360, 1440].includes(Number(b.pskSpan)) ? Number(b.pskSpan) : DEFAULTS.pskSpan,
    wxArea: b.wxArea === 'region' ? 'region' : 'local',
    region: REGION_IDS.includes(b.region) || b.region === 'all' ? b.region : 'auto',
    regional: b.regional === true,
    national: b.national === true,
    regionalEvery: clampInt(b.regionalEvery, 1, 240, DEFAULTS.regionalEvery),
    nationalEvery: clampInt(b.nationalEvery, 1, 240, DEFAULTS.nationalEvery),
    areaHold: clampInt(b.areaHold, 5, 120, DEFAULTS.areaHold),
  };
}

class Scene {
  /**
   * location: () => { lat, lon } | null (the node's place); statusOf(node); baseUrl: () => where Chrome
   * reaches this server (http://127.0.0.1:PORT)
   */
  constructor({ store, cfg, wxStation = null, branding = null, media = null, tv = null, psk = null, station = () => ({}), location = () => null, statusOf = () => null, nodes = () => [], baseUrl, weather = new Weather() }) {
    Object.assign(this, { store, cfg, wxStation, branding, media, tv, psk, station, location, statusOf, nodes, weather });
    this.baseUrl = baseUrl || (() => `http://127.0.0.1:${cfg.port}`);
    this.tokenFile = path.join(cfg.dataDir, 'scene-key');
    this.users = new Set(); // ids of the streams that want the browser running
    this.proc = { xvfb: null, chrome: null };
    this.display = null;
    this.tools = { chrome: null, xvfb: null };
    this.error = '';
    this._token = null;
  }

  // ------------------------------------------------------------ the secret in the address

  get token() {
    if (this._token) return this._token;
    try {
      this._token = fs.readFileSync(this.tokenFile, 'utf8').trim();
    } catch {
      /* first time */
    }
    if (!/^[a-f0-9]{32}$/.test(this._token || '')) this.newToken();
    return this._token;
  }
  newToken() {
    this._token = crypto.randomBytes(16).toString('hex');
    fs.mkdirSync(path.dirname(this.tokenFile), { recursive: true });
    fs.writeFileSync(this.tokenFile, this._token, { mode: 0o600 });
    this.restartBrowser(); // the running Chrome has the old key in its address
    return this._token;
  }
  tokenOk(t) {
    const a = Buffer.from(String(t || ''));
    const b = Buffer.from(this.token);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  get settings() {
    return { ...DEFAULTS, ...(this.store.data.settings.scene || {}) };
  }
  saveSettings(body) {
    this.store.data.settings.scene = sanitizeSettings({ ...this.settings, ...body });
    this.store.save();
    return this.settings;
  }

  // ------------------------------------------------------------ what the page shows

  pskView(s, st, now) {
    const v = this.psk.view(s.pskCall || st.callsign || '', this.location());
    const since = now.getTime() - s.pskSpan * 60e3;
    return { ...v, reports: (v.reports || []).filter((r) => r.t >= since), span: s.pskSpan };
  }

  /** Everything the page needs in one answer (it asks every few seconds). */
  async data(now = new Date()) {
    const s = this.settings;
    const tz = this.cfg.timezone;
    const st = this.station() || {};
    const occ = upcoming(allSchedules(this.store.data), this.store.data.nets, { tz, days: s.netDays, now }).filter((o) => o.public !== false && o.state !== 'past');

    // On the air: the session that's running now, and who is talking on the nodes.
    const live = occ.filter((o) => o.state === 'live');
    const talking = [];
    for (const n of this.nodes()) {
      const ns = this.statusOf(String(n));
      for (const c of ns?.connections || []) if (c.keyed) talking.push({ callsign: c.callsign || '', node: c.node });
      if (ns?.rxKeyed && !talking.length) talking.push({ callsign: st.callsign || '', node: String(n), local: true });
    }
    const out = {
      now: now.toISOString(),
      tz,
      callsign: st.callsign || '',
      branding: this.branding?.view() || null,
      node: this.cfg.localNode,
      settings: { radar: s.radar, weather: s.weather, layout: s.layout, utcClock: s.utcClock === true, psk: s.psk === true && !!this.psk, pskEvery: s.pskEvery, pskSpan: s.pskSpan, wxArea: s.wxArea, regional: s.regional, national: s.national, regionalEvery: s.regionalEvery, nationalEvery: s.nationalEvery, region: s.region === 'all' ? 'all' : 'one', areaHold: s.areaHold ?? DEFAULTS.areaHold, guideFor: s.guideFor ?? DEFAULTS.guideFor, fullFor: s.fullFor ?? DEFAULTS.fullFor, pageHold: s.pageHold ?? DEFAULTS.pageHold },
      onAir: live.length ? { label: live[0].net?.name || live[0].label, hub: live[0].net?.hub || live[0].dv?.target || '', netControl: live[0].net?.netControl || '', ids: live.map((o) => o.id) } : null,
      talking: talking.slice(0, 2),
      // PSK Reporter: only while the option is on (asking is what keeps it fresh), last pskSpan minutes
      psk: s.psk && this.psk ? this.pskView(s, st, now) : null,
      media: this.media ? this.media.playlist() : [],
      // TV station: ads, the program on now, lower thirds, ticker, bug, slate (see tv.js). Nets that
      // started in the last hours start the "when a net starts" programs.
      tv: this.tv ? this.tv.view(now, occ.filter((o) => o.state === 'live').map((o) => ({ at: o.startAt, scheduleId: o.scheduleId })), s.fullFor ?? DEFAULTS.fullFor) : null,
      nets: occ.slice(0, 80).map((o) => ({
        id: o.id,
        // a digital voice net (hamVCR) has no node: its mode is the channel ("Fusion"), the room or talkgroup its name
        node: o.dv ? o.dv.short : o.node,
        ...(o.dv ? { kind: 'dv', channel: `dv:${o.dv.target}` } : {}),
        label: o.net?.name || o.label,
        category: o.net?.category || '',
        hub: o.net?.hub || o.dv?.target || '',
        netControl: o.net?.netControl || '',
        startAt: o.startAt,
        endAt: o.endAt,
        state: o.state,
      })),
      weather: null,
      radar: null,
      where: null,
    };
    if (s.weather) {
      const all = s.region === 'all' && (s.wxArea === 'region' || s.regional);
      const region = (s.wxArea === 'region' || s.regional) && !all ? this.region(s) : null;
      // Every region taking turns (the page picks which one is on): the cities of each, in order.
      if (all) out.regions = REGIONS.map((r) => this.areaView(r));
      if (s.wxArea === 'region') {
        // No place of its own on the picture: the region's cities on top, the radar over the region
        // (over the whole country when the regions take turns).
        if (all) out.where = { ...NATIONAL.center, zoom: NATIONAL.zoom, area: true, name: NATIONAL.name };
        else if (region) Object.assign(out, { where: { ...region.center, zoom: region.zoom, area: true } });
        else out.weatherError = 'Pick a region for the weather (Streaming → Weather picture)';
      } else {
        const w = await this.currentWeather();
        Object.assign(out, { weather: w.weather, where: w.where });
        if (w.error) out.weatherError = w.error;
      }
      if (region) out.regional = this.areaView(region);
      else if (all) out.regional = out.regions.find((r) => r.cities?.length) || null; // for older pages
      if (s.national) out.national = this.areaView(NATIONAL);
      if ((s.radar && out.where) || out.regional || out.national) out.radar = await this.weather.radar().catch(() => null);
    }
    return out;
  }

  /** The region for the picture: the one picked, or the one around the station's place. */
  region(s = this.settings) {
    if (s.region === 'all') return null;
    return s.region !== 'auto' ? byId(s.region) : nearestRegion(this.location());
  }

  /** A regional or national map: where it is and its cities' weather (null until first fetched). */
  areaView(r) {
    return { id: r.id, name: r.name, center: r.center, zoom: r.zoom, scale: r.scale || 1, cities: this.weather.cities(r.id, r.cities) };
  }

  /**
   * The weather now, for the picture and the dashboard's card: the NWS for the station's place (Map
   * page), with the operator's own weather station as the current conditions when it reports.
   * @returns {{ weather, where, error }}
   */
  async currentWeather() {
    const loc = this.location();
    const mine = this.wxStation?.current() || null;
    if (!loc && !mine) return { weather: null, where: null, error: 'Set the station location (Map page) to show the weather' };
    let weather = null;
    let error = '';
    if (loc) {
      try {
        weather = await this.weather.conditions(loc.lat, loc.lon);
      } catch (e) {
        if (!mine) error = 'Weather is not available right now';
        console.warn(`[scene] weather: ${e.message}`);
      }
    }
    if (mine) weather = withStation(weather, mine);
    return { weather, where: loc ? { lat: loc.lat, lon: loc.lon } : null, error };
  }

  // ------------------------------------------------------------ the browser on a virtual screen

  async checkTools() {
    let chrome = null;
    for (const b of CHROME_BINS) if ((chrome = await which(b))) break;
    this.tools = { chrome, xvfb: await which('Xvfb') };
    return this.tools;
  }
  get ready() {
    return Boolean(this.tools.chrome && this.tools.xvfb);
  }
  /** The virtual screen's size: the TV station's picture setting (1080p on a PC). The page scales to fit. */
  get size() {
    return SIZES[this.tv?.settings?.output?.size] || SIZE;
  }
  /** The size of the screen that is running now (what ffmpeg must grab). */
  get screenSize() {
    if (!this._size) return this.size;
    const [width, height] = this._size.split('x').map(Number);
    return { width, height };
  }
  /** The picture size changed: start the screen again at the new size (the streams pick it up when they restart). */
  resize() {
    if (!this.display || this._size === `${this.size.width}x${this.size.height}`) return false;
    this._stopScreen();
    return true;
  }
  get url() {
    return `${this.baseUrl()}/scene?k=${this.token}&mode=stream`;
  }

  /** A stream asks for the picture. Returns the X display ffmpeg grabs once it is up. */
  async acquire(id) {
    if (!this.tools.chrome) await this.checkTools();
    if (!this.ready) {
      throw Object.assign(new Error('The weather picture needs Chrome (or Chromium) and Xvfb on this computer.'), { needs: 'scene-browser' });
    }
    this.users.add(id);
    if (!this.display) await this._startScreen();
    return this.display;
  }
  release(id) {
    this.users.delete(id);
    if (!this.users.size) this._stopScreen();
  }

  async _startScreen() {
    if (this._starting) return this._starting;
    this._starting = (async () => {
      // A free X display number: Xvfb refuses one that's taken (a lock file in /tmp).
      let n = 90;
      while (fs.existsSync(`/tmp/.X${n}-lock`) && n < 140) {
        // A lock left by an Xvfb that was killed: nobody owns it any more, so reuse the number.
        let alive = true;
        try {
          process.kill(parseInt(fs.readFileSync(`/tmp/.X${n}-lock`, 'utf8'), 10), 0);
        } catch (e) {
          alive = e.code === 'EPERM';
        }
        if (!alive) {
          fs.rmSync(`/tmp/.X${n}-lock`, { force: true });
          fs.rmSync(`/tmp/.X11-unix/X${n}`, { force: true });
          break;
        }
        n++;
      }
      const display = `:${n}`;
      const size = this.size;
      this._size = `${size.width}x${size.height}`;
      const x = spawn('Xvfb', [display, '-screen', '0', `${size.width}x${size.height}x24`, '-nolisten', 'tcp', '-ac'], { stdio: 'ignore' });
      this.proc.xvfb = x;
      x.on('exit', () => {
        if (this.proc.xvfb === x) this._stopScreen();
      });
      // Wait for the socket
      for (let i = 0; i < 50 && !fs.existsSync(`/tmp/.X11-unix/X${n}`); i++) await new Promise((r) => setTimeout(r, 100));
      if (!fs.existsSync(`/tmp/.X11-unix/X${n}`)) {
        this._stopScreen();
        throw new Error('The virtual screen (Xvfb) did not start.');
      }
      this.display = display;
      this._startChrome();
    })();
    try {
      await this._starting;
    } finally {
      this._starting = null;
    }
  }

  _startChrome() {
    if (!this.display || this.proc.chrome) return;
    const profile = path.join(this.cfg.dataDir, 'scene-chrome');
    fs.mkdirSync(profile, { recursive: true });
    const args = [
      `--user-data-dir=${profile}`,
      `--app=${this.url}`,
      `--window-size=${this.size.width},${this.size.height}`,
      '--window-position=0,0',
      '--kiosk',
      '--force-device-scale-factor=1',
      '--no-first-run',
      '--no-default-browser-check',
      '--password-store=basic',
      '--noerrdialogs',
      '--disable-infobars',
      '--disable-translate',
      '--disable-session-crashed-bubble',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
      '--autoplay-policy=no-user-gesture-required',
      '--hide-scrollbars',
      '--mute-audio',
      '--ignore-certificate-errors',
    ];
    // The service runs with a locked-down home folder and "no new privileges", where Chrome's own
    // sandbox can't start; it only ever shows this program's page on this computer, so it runs without.
    args.push('--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--disable-crash-reporter', '--disable-breakpad');
    const env = { ...process.env, DISPLAY: this.display, HOME: profile, XDG_CONFIG_HOME: path.join(profile, 'config'), XDG_CACHE_HOME: path.join(profile, 'cache') };
    const c = spawn(this.tools.chrome, args, { stdio: ['ignore', 'ignore', 'pipe'], env });
    this.proc.chrome = c;
    this.browserLog = '';
    this.browserError = '';
    c.stderr.on('data', (d) => (this.browserLog = (this.browserLog + d).slice(-1500)));
    c.on('error', (e) => (this.browserLog = `could not start ${this.tools.chrome}: ${e.message}`));
    c.on('exit', (code, sig) => {
      const lines = this.browserLog.split('\n').filter((l) => /error|fatal|cannot|failed|denied|sandbox/i.test(l));
      this.browserError = `The browser stopped (${sig || code})${lines.length ? `: ${lines.slice(-3).join(' | ').slice(0, 300)}` : ''}`;
      console.warn(`[scene] the browser stopped (${sig || code})${lines.length ? `: ${lines.slice(-3).join(' | ').slice(0, 400)}` : ''}`);
      if (this.proc.chrome !== c) return;
      this.proc.chrome = null;
      // Chrome gone while a stream still wants it: start it again in a few seconds.
      if (this.users.size && this.display) setTimeout(() => this._startChrome(), 3000);
    });
  }

  /** One PNG of the virtual screen right now, or null when it is not running. */
  snapshot(ffmpegBin = 'ffmpeg') {
    if (!this.display) return Promise.resolve(null);
    return new Promise((resolve) => {
      execFile(ffmpegBin, ['-hide_banner', '-loglevel', 'error', '-f', 'x11grab', '-video_size', this._size || `${SIZE.width}x${SIZE.height}`, '-i', `${this.display}.0`, '-frames:v', '1', '-f', 'image2', '-c:v', 'png', 'pipe:1'],
        { encoding: 'buffer', maxBuffer: 8 * 1024 * 1024, timeout: 10000 }, (e, out) => resolve(e || !out?.length ? null : out));
    });
  }

  restartBrowser() {
    const c = this.proc.chrome;
    if (!c) return;
    try {
      c.kill('SIGTERM'); // its exit handler starts it again with the new address
    } catch {
      /* gone */
    }
  }

  _stopScreen() {
    const { chrome, xvfb } = this.proc;
    this.proc = { xvfb: null, chrome: null };
    this.display = null;
    for (const p of [chrome, xvfb]) {
      try {
        p?.kill('SIGTERM'); // Xvfb removes its lock and socket when asked politely
      } catch {
        /* gone */
      }
    }
  }

  close() {
    this.users.clear();
    this._stopScreen();
  }
}

module.exports = { withStation, Scene, sanitizeSettings, DEFAULTS, SIZE };

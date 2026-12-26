'use strict';
/**
 * ASL Node Dashboard: Express REST API + WebSocket live status + Central Time scheduler.
 *
 *   REST  /api/...   (see README for the full list)
 *   WS    /ws        pushes: hello, status, favstats, history, changed, config
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const os = require('os');
const crypto = require('crypto');
const express = require('express');
const { WebSocketServer } = require('ws');

const cfg = require('./src/config');

// Not configured yet: serve only the first-run setup wizard (it restarts us when done).
if (cfg.needsSetup) {
  require('./src/setup-server').start(cfg);
  return; // eslint-disable-line no-unreachable -- CommonJS module scope
}

const v = require('./src/validate');
const { Store } = require('./src/store');
const { AMIClient } = require('./src/ami');
const { MockAMI } = require('./src/mock-ami');
const { NodeDB } = require('./src/nodedb');
const { NetMap } = require('./src/netmap');
const { NodeControl } = require('./src/node-control');
const { Scheduler } = require('./src/scheduler');
const qso1 = require('./src/qso1');
const { Recorder } = require('./src/recorder');
const usb = require('./src/usb');
const addons = require('./src/addons');
const dvSchedule = require('./src/dv-schedule');
const { HamvcrClient, summarizeLive, ROOM_LISTS } = require('./src/hamvcr-client');
const terminal = require('./src/terminal');
const { Backups, takeRestoreResult } = require('./src/backup');
const { ListenerPool } = require('./src/listener');
const { streamMp3 } = require('./src/live-mp3');
const { Streamer } = require('./src/streamer');
const { Scene } = require('./src/scene');
const { PskReporter } = require('./src/pskreporter');
const { SceneMedia, limits: mediaLimits } = require('./src/scene-media');
const { YouTube } = require('./src/youtube');
const { WxStations } = require('./src/wx-station');
const { TvStation, ARM } = require('./src/tv');
const { Branding } = require('./src/branding');
const { Caster, addressFacing } = require('./src/cast');
const { Nodes } = require('./src/nodes');
const { NodeManager } = require('./src/node-manager');
const { ReleaseCheck } = require('./src/release-check');
const { RadioSetup, moduleRequest } = require('./src/radio');
const { Announcements, SCRIPTS } = require('./src/announcements');
const announceSchedule = require('./src/announce-schedule');
const appSettings = require('./src/app-settings');
const { systemStatus } = require('./src/system');
const { upcoming, allSchedules, netSessions, dayBounds, scheduleOverlaps } = require('./src/occurrences');
const netMisses = require('./src/net-misses');
const widget = require('./src/widget');
const { Waveforms } = require('./src/waveform');
const { scheduleTimesFromNet, addDays } = require('./src/schedule-utils');
const cron = require('node-cron');

const { HttpError } = v;
const { isPrivateAddress, parseAllowList, onHomeSubnet, fromHomeNetwork } = require('./src/netguard');
const { listenAll } = require('./src/listen');
const { DvRadio } = require('./src/dv-radio');
const { DvFeed } = require('./src/dv-feed');
const remember = require('./src/remember');
const favs = require('./src/favorites');
const pttProfiles = require('./src/ptt-profiles');
const uiPrefs = require('./src/ui-prefs');
const remoteAllowed = parseAllowList(cfg.dashboardAllowIps);
// True when a request reached us on a public address and isn't from an allow-listed remote address.
const onPublicAddress = (req) =>
  !cfg.allowPublicDashboard &&
  !isPrivateAddress(req.socket.localAddress) &&
  !onHomeSubnet(req.socket.localAddress, req.socket.remoteAddress) && // a phone on the home Wi-Fi over IPv6
  !remoteAllowed(req.socket.remoteAddress);

// ------------------------------------------------------------------ services

const store = new Store(path.join(cfg.dataDir, 'db.json'), {
  settings: {
    qso1: { enabled: false, lastSync: null, lastResult: null, hidden: [] },
    recordings: { keepDays: 0 },
    widget: { ...widget.DEFAULTS },
  },
  recordings: [],
  folderArt: {}, // recording folder name -> { file, rev }: its uploaded picture
  streams: [],
  favorites: [],
  favoriteFolders: [], // optional folders for favorites, in display order
  pttProfiles: [], // speakerphone profiles (src/ptt-profiles.js): shared by every computer using this dashboard
  schedules: [],
  announcements: [],
  announceSchedules: [],
  nets: [
    {
      id: crypto.randomUUID(),
      name: 'Example Evening Net (edit me)',
      netControl: 'N0CALL',
      description: 'Sample entry. Edit or delete it, or import your own nets as JSON.',
      node: cfg.localNode,
      hub: 'Local Node',
      hubCallsign: '',
      days: [2],
      start: '19:00',
      duration: 60,
      category: 'social',
    },
  ],
  history: [],
});

// Drop leftovers of removed features (DTMF/macro pad, rpt.conf scheduler method) from older installs.
{
  let dirty = false;
  if ('macros' in store.data) dirty = delete store.data.macros;
  for (const k of ['schedulerMethod', 'rptConfManaged']) if (k in store.data.settings) dirty = delete store.data.settings[k];
  if (dirty) store.save();
}
favs.normalize(store.data);
// Just restored from a backup (bin/node-manage.sh restore): record it, keep the recordings list right.
takeRestoreResult(cfg, store);

const ami = cfg.ami.mock ? new MockAMI(cfg) : new AMIClient(cfg.ami);
const nodedb = new NodeDB(cfg);
const nodes = new Nodes({ cfg, store });
const control = new NodeControl({ ami, cfg, nodedb, nodes });
const scheduler = new Scheduler({ store, control, cfg });
const recorder = new Recorder({ ami, control, store, cfg });
recorder.folderOf = (r) => r.folder || autoFolder(r);
// Loudness graphs of finished recordings (Recordings page), measured once each in the background.
const waveforms = new Waveforms({ cfg, recorder });
scheduler.recorder = recorder;
// Settings page values. First run: carry over RECORD_MAX_MINUTES / LISTEN_IDLE_HANGUP_SEC from .env
// if they were changed there (those variables are superseded by the Settings page).
if (!store.data.settings.app) {
  const seed = {};
  if (cfg.recordMaxMinutes !== appSettings.RECOMMENDED.recorder.maxMinutes) seed.recorder = { maxMinutes: Math.min(720, Math.max(5, cfg.recordMaxMinutes)) };
  if (cfg.listen.idleHangupSec !== appSettings.RECOMMENDED.listen.idleHangupSec) seed.listen = { idleHangupSec: Math.min(300, cfg.listen.idleHangupSec) };
  store.data.settings.app = seed;
  store.save();
}
const prefs = () => appSettings.current(store.data.settings.app);
const listeners = new ListenerPool({ ami, cfg, settings: prefs, statusOf: (n) => control.statusOf(n) });
const releases = new ReleaseCheck(cfg);
// Live streaming (Broadcastify, Icecast, YouTube, ...): taps the same per-node audio as live listening.
// The Scene (weather + nets picture): the location comes from the map page's settings.
let netmapRef = null; // set below, once the map exists
// Club branding packs (logo, name, colours); the stream card, Scene and widget read them.
const branding = new Branding({ store, cfg, allowUnsigned: process.env.BRANDING_ALLOW_UNSIGNED === '1' });
// A video's length, for programs and ad breaks (ffprobe comes with ffmpeg).
const probeLength = (file) =>
  new Promise((resolve) =>
    execFile(cfg.ffmpegBin.replace(/ffmpeg$/, 'ffprobe'), ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], { timeout: 20000 }, (e, out) =>
      resolve(e ? null : parseFloat(String(out)) || null)
    )
  );
let tvStation = null;
const sceneMedia = new SceneMedia({ store, dataDir: cfg.dataDir, probe: probeLength, onRemove: (id) => tvStation?.forgetMedia(id) });
// Videos from YouTube links, downloaded into that library (yt-dlp).
const youtube = new YouTube({ media: sceneMedia, dataDir: cfg.dataDir, ffmpegBin: cfg.ffmpegBin });
// TV station: ads, programs, lower thirds, ticker, slates, the as-run log, the picture's size.
tvStation = new TvStation({ store, dataDir: cfg.dataDir, media: sceneMedia, tz: () => cfg.timezone });
// The operator's own weather station (console upload or APRS), shown instead of the NWS conditions.
const wxStations = new WxStations({ store, dataDir: cfg.dataDir, port: cfg.port, location: () => scene.location(), login: () => stationCallsign(), nodeNumber: () => cfg.localNode, version: cfg.version });
const scene = new Scene({
  wxStation: wxStations,
  // TV Station -> PSK Reporter: where a call sign is heard (read-only, at most every 5 minutes)
  psk: new PskReporter({ version: cfg.version, log: (m) => console.log(m) }),
  branding,
  media: sceneMedia,
  tv: tvStation,
  store,
  cfg,
  station: () => ({ callsign: cfg.callsign || (nodedb.astdbInfo(cfg.localNode)?.callsign || '').toUpperCase() }),
  statusOf: (n) => control.statusOf(n),
  nodes: () => nodes.numbers(),
  location: () => {
    const home = netmapRef?.snapshot().homes?.find((h) => h.lat != null);
    return home ? { lat: home.lat, lon: home.lon } : null;
  },
  baseUrl: () => `${tlsOpts ? 'https' : 'http'}://127.0.0.1:${cfg.port}`,
});
const streamer = new Streamer({
  store,
  cfg,
  listeners,
  scene,
  branding,
  station: () => ({ callsign: cfg.callsign || (nodedb.astdbInfo(cfg.localNode)?.callsign || '').toUpperCase() }),
  nodeStatus: (node) => control.statusOf(node),
  localNodes: () => nodes.numbers(),
  output: () => tvStation.settings.output,
  // Digital voice on streams (a stream's "Digital voice" setting): hamVCR's live audio, never on the radio.
  dvFeed: new DvFeed({ port: () => addons.hamvcrPort(cfg) }),
  dvLive: (() => {
    let at = 0;
    let on = false;
    return () => {
      if (Date.now() - at > 5000) {
        at = Date.now();
        on = upcoming(allSchedules({ schedules: [], dvSchedules: store.data.dvSchedules }), [], { tz: cfg.timezone, days: 1 }).some((o) => o.state === 'live');
      }
      return on;
    };
  })(),
});
// Radio page: the SimpleUSB interface and an SA818 radio module.
const radio = new RadioSetup({ ami, cfg, nodes, statusOf: (n) => control.statusOf(n) });
// Announcement library (recorded, imported, text to speech), played by hand or by schedule.
const announcer = new Announcements({ store, cfg, ami, statusOf: (n) => control.statusOf(n), isLocal: (n) => nodes.isLocal(n), prefs });
scheduler.announcer = announcer;
// The hamVCR add-on (digital voice schedules). AMI_MOCK: pretend, so the page can be tried out.
let mockTune = null;
let mockAir = { enabled: false, port: 0, keyed: false };
const hamvcrClient = cfg.ami?.mock
  ? {
      status: async () => ({ tune: mockTune && mockTune.until > Date.now() ? mockTune : null }),
      tune: async (b) => {
        mockTune = { ...b, until: Date.now() + b.minutes * 60e3 };
        return { ok: true, message: `Tuned for ${b.label}: ${b.mode} (simulated)` };
      },
      release: async (id) => {
        if (mockTune?.id === id) mockTune = null;
        return { ok: true, message: "Back to hamVCR's own setting (simulated)" };
      },
      rooms: async (list) => {
        if (!ROOM_LISTS.includes(list)) throw new Error('Unknown room list');
        const sample = {
          YSF: [['US-America-Link', 'America Link'], ['GB-CQ-UK', 'CQ-UK'], ['XX-WORLDLINK', 'World link']],
          P25: [['10200', ''], ['31665', '']],
          NXDN: [['65000', ''], ['31665', '']],
          DSTAR: [['REF001', 'DPlus (registered call signs only)'], ['XLX307', 'XLX (any call sign)'], ['DCS001', 'DCS (any call sign)']],
          M17: [['M17-M17', ''], ['M17-USA', '']],
          'DMR-BM': [['91', 'World-wide'], ['93', 'North America'], ['3147', 'Tennessee']],
          'DMR-TGIF': [['31665', 'TGIF The Mothership']],
        }[list];
        return { list, title: list, source: 'sample (simulated)', updated: Date.now(), items: sample.map(([name, desc]) => ({ id: name, name, desc, host: list === 'M17' ? `${name.toLowerCase()}.example.net` : '', port: list === 'M17' ? 17000 : null })) };
      },
      air: async (set) => (set ? (mockAir = { enabled: Boolean(set.enabled), port: set.enabled ? set.port : 0, keyed: false }) : mockAir),
      live: async () => {
        const t = mockTune && mockTune.until > Date.now() ? mockTune : null;
        return {
          net: t ? { mode: t.mode, network: t.label, link: 'online' } : { mode: 'D-STAR', network: 'REF001 C', link: 'online' },
          tune: t ? { label: t.label, until: t.until } : null,
          onAir: Date.now() % 60000 < 20000 ? { call: 'N0DEMO', name: 'Demo', start: Date.now() - (Date.now() % 60000) } : null,
          lastHeard: { call: 'K0TEST', name: 'Test', start: Date.now() - 90e3, secs: 12.4 },
          listeners: 0,
        };
      },
    }
  : new HamvcrClient(cfg);
scheduler.hamvcr = hamvcrClient;
const nodeManager = new NodeManager({
  cfg,
  store,
  nodes,
  control,
  recorder,
  listeners: () => listeners.listeners,
  onChange: () => {
    broadcast('config', publicConfig());
    broadcast('changed', 'nodes');
    // Joined or left beta testing: look for the matching version right away.
    if (nodeManager?.saved?.lastResult?.action?.startsWith('beta-')) releases.check().catch(() => {});
    // The clock was set: measure it again, and re-arm the schedules (cron timers follow the clock).
    if (nodeManager?.saved?.lastResult?.action === 'time-sync') {
      releases.check().catch(() => {});
      try {
        scheduler.apply();
      } catch (e) {
        console.warn(`[scheduler] re-arm after clock fix: ${e.message}`);
      }
    }
    // ffmpeg may have just been installed: look again, and start video streams that were waiting.
    if (nodeManager?.saved?.lastResult?.action === 'install-ffmpeg') streamer?.refreshTools().catch(() => {});
    if (nodeManager?.saved?.lastResult?.action === 'install-scene-browser') scene.checkTools().then(() => streamer?.refreshTools()).catch(() => {});
    // A USB drive was mounted with "use it for recordings": now it is.
    const usbLast = nodeManager?.saved?.lastResult;
    if (usbLast?.action === 'usb-mount' && usbLast.ok && pendingUsbUse === usbLast.uuid) {
      pendingUsbUse = null;
      setRecordingLocation(usbLast.uuid);
    }
    if (usbLast?.action?.startsWith('usb-')) broadcast('changed', 'recordings');
    if (usbLast?.action === 'backup' || usbLast?.action === 'restore' || nodeManager?.info?.busy) broadcast('changed', 'backups');
    // Cron jobs moved into the scheduler, or put back.
    const last = nodeManager?.saved?.lastResult;
    try {
      if (last?.ok && last.action === 'cron-import') cronImport.ingest();
      if (last?.ok && last.action === 'cron-restore') cronImport.undone();
    } catch (e) {
      console.warn('[cron-import]', e.message);
    }
  },
  onSchedulesChanged: () => {
    store.save();
    broadcast('changed', 'schedules');
    scheduler.apply();
  },
});
// "Play on the radio" (dv-radio.js): hamVCR's audio on this node's radio, off unless turned on.
const dvRadio = new DvRadio({
  store, nodes, control, nodeManager, hamvcr: hamvcrClient, onChange: () => broadcast('changed', 'nodes'),
  // Digital voice stays off the main node's radio while it records or carries a scheduled net.
  busy: () => {
    const m = String(control.main);
    if (recorder.list.some((r) => r.status === 'recording' && String(r.node) === m)) return 'allstarVCR is recording on this node';
    if (Object.keys(scheduler.linksOf(m)).length) return 'a schedule has a net linked on this node';
    return '';
  },
});
recorder.on('changed', () => dvRadio.poke());
recorder.on('ended', () => dvRadio.poke());
scheduler.on('changed', () => dvRadio.poke());
nodeManager.ignoreLink = () => dvRadio.linkNode();
streamer.dvOnNode = () => { const v = dvRadio.view(); return v.enabled && v.linked && !v.paused; };
// Backup and restore (backup.js; the root helper makes and restores the files).
const backups = new Backups({ cfg, store, nodeManager, recorder });
// ------------------------------------------------------------------ automatic links
// Links the dashboard made on its own (Net Guide Play, "Record now") rather than the operator or a
// schedule: { "local>target": { local, target, holds: Set<holdId>, at } }. Such a link is dropped
// once nothing needs it any more: no browser that pressed Play (holds), no recording on it, and no
// schedule that has taken it over. Release is decided here, on the server, which sees all of them.
const autoLinks = new Map();
const listenHolds = new Map(); // holdId -> key in autoLinks
const linkKey = (local, target) => `${local}>${target}`;
const isLinked = (local, target) => (control.statusOf(local).connections || []).some((c) => c.node === String(target));
const recordingOn = (local, target) =>
  recorder.list.find((r) => r.status === 'recording' && r.node === String(local) && r.targetNode === String(target));

/** `owner`: the spare-node reservation made for it, let go as soon as the link is dropped. */
function markAutoLink(local, target, owner = '') {
  const key = linkKey(local, target);
  if (!autoLinks.has(key)) autoLinks.set(key, { local: String(local), target: String(target), holds: new Set(), at: Date.now(), owner });
  return autoLinks.get(key);
}

/** Why automatic link local>target must stay up ('' = nothing needs it). `ignoreRec`: a recording to not count. */
function linkNeededBy(local, target, ignoreRec = null) {
  const a = autoLinks.get(linkKey(local, target));
  if (a?.holds.size) return 'someone is listening';
  if (scheduler.linksOf(local)[target]) return 'a schedule uses it';
  const rec = recordingOn(local, target);
  if (rec && rec !== ignoreRec) return 'it is being recorded';
  return '';
}

/** Drops automatic link local>target if nothing needs it. Resolves to { unlinked, reason }. */
async function releaseAutoLink(local, target, ignoreRec = null) {
  const key = linkKey(local, target);
  if (!autoLinks.has(key)) return { unlinked: false, reason: 'not an automatic link' };
  const why = linkNeededBy(local, target, ignoreRec);
  if (why) {
    // A recording now depends on it: unlink when that recording ends instead.
    const rec = why === 'it is being recorded' && recordingOn(local, target);
    if (rec && !rec.autoUnlink) {
      rec.autoUnlink = true;
      store.save();
    }
    return { unlinked: false, reason: why };
  }
  const { owner } = autoLinks.get(key);
  autoLinks.delete(key);
  scheduler.releaseSpare(local, owner); // free for the next Play / Record now right away
  if (!isLinked(local, target)) return { unlinked: false, reason: 'already unlinked' };
  await control.disconnect(target, local);
  return { unlinked: true, reason: '' };
}

// Forget automatic links that are gone (dropped by hand, a schedule, or the far end). New ones get a
// grace period: the link takes a moment to show up in the status.
control.on('status', () => {
  for (const [key, a] of autoLinks) {
    if (!a.holds.size && Date.now() - a.at > 30e3 && !isLinked(a.local, a.target)) autoLinks.delete(key);
  }
});

// A link made for a recording ("Record now" on a spare node) is dropped when the recording ends,
// unless someone else (a listener, another recording, a schedule) still needs it.
// An empty net was counted (or a net heard): the Scheduler's flags change.
recorder.on('misses', () => broadcast('changed', 'schedules'));

recorder.on('ended', (rec) => {
  if (!rec.autoUnlink || !rec.targetNode) return;
  // The main node only when it's a link the dashboard made itself (Play); never the operator's.
  if (!nodes.isSpare(rec.node) && !autoLinks.has(linkKey(rec.node, rec.targetNode))) return;
  markAutoLink(rec.node, rec.targetNode); // after a dashboard restart the registry is empty
  releaseAutoLink(rec.node, rec.targetNode, rec).catch((e) => console.warn(`[rec] unlink ${rec.targetNode} from ${rec.node}: ${e.message}`));
});

// ------------------------------------------------------------------ auth

const authEnabled = Boolean(cfg.web.user || cfg.web.password);
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest();
const safeEqual = (a, b) => crypto.timingSafeEqual(sha(a), sha(b));

function basicOk(req) {
  const [type, b64] = (req.headers.authorization || '').split(' ');
  if (type !== 'Basic' || !b64) return false;
  const decoded = Buffer.from(b64, 'base64').toString('utf8');
  const i = decoded.indexOf(':');
  if (i < 0) return false;
  return Boolean(safeEqual(decoded.slice(0, i), cfg.web.user) & safeEqual(decoded.slice(i + 1), cfg.web.password));
}

// "Remember this browser" cookie (see src/remember.js): signed for the current login, so changing the
// dashboard password logs out every remembered browser.
const rememberSecret = authEnabled ? remember.loadSecret(cfg.dataDir) : null;
const cookieSecondsLeft = (req) =>
  authEnabled ? remember.tokenSecondsLeft(remember.readCookie(req), rememberSecret, cfg.web.user, cfg.web.password) : 0;

/** True when the request may use the dashboard: no login set, the saved login cookie, or Basic auth. */
function authOk(req) {
  if (!authEnabled) return true;
  return cookieSecondsLeft(req) > 0 || basicOk(req);
}

// ------------------------------------------------------------------ app

const app = express();
app.disable('x-powered-by');
// Refuse everything that arrives on a public address of this host (see netguard.js).
app.use((req, res, next) => {
  if (!onPublicAddress(req)) return next();
  console.warn(`[guard] refused ${req.method} ${req.path} from ${req.socket.remoteAddress} via public ${req.socket.localAddress}`);
  res
    .status(403)
    .type('text')
    .send(
      'The ASL dashboard only answers on the local network, because it can key your transmitter.\n\n' +
        'Remote access: forward the port over SSH and browse to http://localhost:' + cfg.port + '\n' +
        '  VS Code: Ports panel > Forward a Port > ' + cfg.port + '\n' +
        '  Terminal: ssh -L ' + cfg.port + ':localhost:' + cfg.port + ' <user>@<this host>\n' +
        'Or add your address to DASHBOARD_ALLOW_IPS in .env. Your address: ' + String(req.socket.remoteAddress).replace(/^::ffff:/, '') + '\n\n' +
        '(The public schedule widget is on its own port and is not affected.)\n'
    );
});
// A weather station's console uploading its readings (wx-station.js): no login (consoles have none),
// the secret in the address instead. Before the JSON parser: the handler reads the body itself.
app.use((req, res, next) => (req.path.startsWith('/wx/') ? wxStations.handleUpload(req, res) : next()));
app.use(express.json({ limit: '2mb' }));

app.get('/api/health', (req, res) => res.json({ ok: true, ami: ami.connected }));

// The Scene page (Chrome on this computer, a TV, a Chromecast) has no login: the page and what it reads
// need the secret scene key in the address instead. Its program files (/assets) hold nothing private.
const sceneOpen = (req) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  const p = req.path;
  if (p === '/branding/logo' || p === '/scene' || p.startsWith('/assets/') || /^\/(favicon|apple-touch-icon|manifest)/.test(p)) return true;
  // The video address has the key in its path (not after a ?) so that a player finds the segments next to the playlist.
  const h = /^\/scene-hls\/([a-f0-9]{32})\//.exec(p);
  if (h) return scene.tokenOk(h[1]);
  return (p === '/api/scene/data' || p === '/api/scene/cue' || /^\/api\/scene\/media\/[0-9a-f-]{36}\/file$/.test(p)) && scene.tokenOk(req.query.k);
};
// The Scene page in the stream's own browser reports what went on the air (as-run log, a video's sound).
const scenePost = (req) => req.method === 'POST' && req.path === '/api/scene/played' && scene.tokenOk(req.query.k);
// Shown to a browser that has logged out (see the auth check below) instead of the dashboard. "Log in"
// clears the logged-out mark, after which the browser's saved password (or the login box) takes over.
function loggedOutPage() {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Logged out</title>
<style>html,body{height:100%}body{margin:0;display:flex;align-items:center;justify-content:center;background:#18181b;color:#e4e4e7;font:16px/1.5 system-ui,-apple-system,sans-serif}
.box{max-width:22rem;padding:2rem;text-align:center}h1{font-size:1.25rem;margin:0 0 .5rem;color:#fafafa}p{color:#a1a1aa;margin:0 0 1.5rem}
a.btn{display:inline-block;background:#f59e0b;color:#18181b;font-weight:600;text-decoration:none;padding:.6rem 1.4rem;border-radius:.5rem}
a.btn:hover{background:#fbbf24}a.btn:focus-visible{outline:2px solid #fff;outline-offset:2px}</style></head>
<body><div class="box"><h1>You're logged out</h1><p>The allstarVCR dashboard is locked on this browser.</p><a class="btn" href="/api/login">Log in</a></div></body></html>`;
}
app.use((req, res, next) => {
  if (!authEnabled || sceneOpen(req) || scenePost(req)) return next();
  // "Log out" sets avcr_forgot. Only a browser ever carries it — N2ERV and other API clients never do —
  // and a browser keeps re-sending the login-box password it cached, so while the mark is set we ignore
  // that password (and any saved cookie); otherwise logging out would not actually log out. /api/login
  // clears the mark. A page view gets the logged-out page; anything else gets a quiet 401 (no login box).
  if (remember.readCookie(req, remember.FORGOT) && req.path !== '/api/login' && req.path !== '/api/logout') {
    if (req.method === 'GET' && !req.path.startsWith('/api/') && !/\.[a-z0-9]+$/i.test(req.path)) return res.type('html').send(loggedOutPage());
    return res.status(401).json({ error: 'logged_out' });
  }
  const left = cookieSecondsLeft(req);
  if (left > 0 && !remember.needsRenewal(left)) return next();
  if (basicOk(req)) {
    // Logged in with the browser's login box: remember this browser (or renew a cookie near expiry).
    if (req.path !== '/api/logout') {
      res.append('Set-Cookie', remember.cookieHeader(remember.makeToken(rememberSecret, cfg.web.user, cfg.web.password), { secure: req.secure }));
    }
    return next();
  }
  if (left > 0) return next(); // still valid, just old; it's renewed on the next login-box request
  res.set('WWW-Authenticate', 'Basic realm="ASL Dashboard"').status(401).send('Authentication required');
});

const api = express.Router();
const wrap = (fn) => (req, res, next) =>
  Promise.resolve()
    .then(() => fn(req, res))
    .then((r) => {
      if (r !== undefined && !res.headersSent) res.json(r);
    })
    .catch(next);

// Identifies the installed frontend build, so open browser tabs can tell when they're out of date.
let buildId = 'dev';
try {
  buildId = crypto.createHash('sha1').update(fs.readFileSync(path.join(cfg.staticDir, 'index.html'))).digest('hex').slice(0, 12);
} catch {
  /* frontend not built */
}

// CALLSIGN from settings; installs that predate it fall back to the node's entry in astdb.txt.
const stationCallsign = () => cfg.callsign || (nodedb.astdbInfo(cfg.localNode)?.callsign || '').toUpperCase();

const publicConfig = () => ({
  branding: branding.view(),
  version: cfg.version,
  build: buildId,
  localNode: cfg.localNode,
  // Every local node (main first). Spare nodes record extra nets at the same time.
  nodes: nodes.list(),
  callsign: stationCallsign(),
  nodeDescription: cfg.nodeDescription,
  nodeLocation: cfg.nodeLocation,
  timezone: cfg.timezone,
  commandMode: cfg.commandMode,
  dtmf: cfg.dtmf,
  dtmfSuffix: cfg.dtmfSuffix,
  amiMock: cfg.ami.mock,
  authEnabled,
  categories: v.CATEGORIES,
  // Talk from the browser's microphone: needs a login (it keys the transmitter) and is on in Settings.
  talk: { enabled: authEnabled && prefs().talk.enabled, needsLogin: !authEnabled, maxSeconds: prefs().talk.maxSeconds },
  // https: 'certificate' (TLS_CERT_FILE, trusted), 'self-signed' (Settings), or '' (plain http).
  https: tlsOpts ? 'certificate' : selfSignedOk && prefs().dashboard.https ? 'self-signed' : '',
  httpsAvailable: Boolean(tlsOpts || selfSignedOk),
});

api.get('/config', wrap(() => publicConfig()));

// Speakerphone & PTT page: everything this browser received while a button was being paired, written
// to the log so a stubborn speakerphone can be looked at through remote help. Nothing is stored.
api.post('/ptt-diag', (req, res) => {
  console.log(`[ptt-diag] ${JSON.stringify(req.body || {}).slice(0, 8000)}`);
  res.json({ ok: true });
});

// Speakerphone profiles: kept on the node so every computer sees the same ones (src/ptt-profiles.js).
api.get('/ptt-profiles', wrap(() => ({ list: store.data.pttProfiles || [] })));
api.put('/ptt-profiles', wrap((req) => {
  store.data.pttProfiles = pttProfiles.clean(req.body?.list);
  store.save();
  broadcast('changed', 'pttProfiles');
  return { list: store.data.pttProfiles };
}));

// Screen choices (theme, clock, views): kept on the node so a cleared browser cache, another computer or a
// phone opens with the same look (src/ui-prefs.js). A browser sends only the choices it changed.
api.get('/ui-prefs', wrap(() => ({ prefs: store.data.uiPrefs || {}, saved: Boolean(store.data.uiPrefs) })));
api.put('/ui-prefs', wrap((req) => {
  store.data.uiPrefs = uiPrefs.merge(store.data.uiPrefs, req.body?.set);
  store.save();
  broadcast('changed', 'uiPrefs');
  return { prefs: store.data.uiPrefs, saved: true };
}));

// "Log out": really ends the session on this browser. We drop the saved login cookie and set avcr_forgot,
// which makes the auth check above stop honouring the login-box password the browser keeps sending — so the
// person is locked out until they log in again, not just after the browser is closed. /api/login reverses it.
// (N2ERV and other API clients never carry avcr_forgot, so their Basic-auth sign-in is unaffected.)
function doLogout(req, res) {
  res.append('Set-Cookie', remember.cookieHeader('', { secure: req.secure, maxAge: 0 }));
  res.append('Set-Cookie', `${remember.FORGOT}=1; Path=/; HttpOnly; SameSite=Lax${req.secure ? '; Secure' : ''}`);
}
api.get('/logout', (req, res) => {
  doLogout(req, res);
  res.type('html').send(loggedOutPage());
});
api.post('/logout', (req, res) => {
  doLogout(req, res);
  res.json({ ok: true });
});
// "Log in" from the logged-out page: clears the logged-out mark so the browser's saved password (or the
// login box) can sign in again, then sends the browser back to the dashboard.
api.get('/login', (req, res) => {
  res.append('Set-Cookie', `${remember.FORGOT}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${req.secure ? '; Secure' : ''}`);
  res.redirect('/');
});
api.get('/status', wrap(() => control.status));

// --- node control
const MODES = ['transceive', 'monitor', 'localMonitor'];
// `localNode` (optional) picks which of this station's nodes links; the main node by default.
const localParam = (b) => {
  const n = b?.localNode ? String(b.localNode) : cfg.localNode;
  if (!nodes.isLocal(n)) throw new HttpError(400, `Node ${n} is not one of this station's nodes`);
  return n;
};
const nodeName = (l) => `${l.node}${l.callsign ? ` (${l.callsign})` : ''}`;
const bridgeMessage = (node, local, risk) =>
  `Node ${local} is linked to ${risk.links.map(nodeName).join(', ')}${risk.active ? ', where someone talked in the last 10 minutes' : ''}. ` +
  `Linking ${node} as well joins them: anything on ${node} is heard there.`;
api.post('/node/connect', wrap(async (req) => {
  const node = v.node(req.body.node);
  const local = localParam(req.body);
  if (nodes.isLocal(node)) throw new HttpError(400, `Node ${node} is one of this station's own nodes`);
  // Spare (recording) nodes only ever monitor (or local-monitor).
  const asked = MODES.includes(req.body.mode) ? req.body.mode : 'transceive';
  const mode = asked === 'localMonitor' ? asked : local !== cfg.localNode ? 'monitor' : asked;
  // Net guard: don't join a new node to links already up (e.g. a net) without the operator saying so.
  const risk = req.body.confirmBridge ? null : control.bridgeRisk(node, mode, local);
  if (risk) throw new HttpError(409, bridgeMessage(node, local, risk), { bridge: { ...risk, node, localNode: local, mode } });
  if (req.body.confirmBridge) console.warn(`[guard] ${node} linked on ${local} next to other links: operator confirmed`);
  return { ok: true, localNode: local, output: await control.connect(node, mode, local), command: control.linkCommand(mode, node, local) };
}));
api.post('/node/disconnect', wrap(async (req) => {
  const node = v.node(req.body.node);
  return { ok: true, output: await control.disconnect(node, localParam(req.body)) };
}));
api.post('/node/disconnect-all', wrap(async (req) => ({ ok: true, output: await control.disconnectAll(localParam(req.body)) })));

/**
 * Net Guide play button: which local node to listen on for `node`. One that already has it linked;
 * otherwise a free recording node (so the main node and its radio aren't touched); otherwise the
 * main node. Links it in monitor mode when needed.
 * Returns { localNode, autoLinked, hold }: `hold` (when the link is an automatic one) is passed to
 * /listen/release when this browser stops, and the server decides whether the link can go.
 */
api.post('/listen/tune', wrap(async (req) => {
  const node = v.node(req.body.node);
  if (nodes.isLocal(node)) throw new HttpError(400, `Node ${node} is one of this station's own nodes`);
  const hold = crypto.randomUUID();
  const on = scheduler.nodeLinkedTo(node);
  if (on) {
    // Someone else's automatic link (another Play, a Record now): share it.
    const a = autoLinks.get(linkKey(on, node));
    if (!a) return { localNode: on, autoLinked: false, hold: null };
    a.holds.add(hold);
    listenHolds.set(hold, linkKey(on, node));
    return { localNode: on, autoLinked: true, hold };
  }
  const owner = `listen:${hold}`;
  const spare = scheduler.reserveSpare(owner);
  const local = spare || cfg.localNode;
  // Play only listens: it must never put a node's audio on a net the main node is in.
  const risk = !spare && control.bridgeRisk(node, 'monitor', local);
  if (risk) {
    throw new HttpError(409, `${bridgeMessage(node, local, risk)} Play won't do that. Disconnect ${local} first${nodes.spares().length ? ', or wait for a recording node to be free' : ''}.`);
  }
  try {
    await control.connect(node, 'monitor', local);
  } catch (e) {
    scheduler.releaseSpare(spare, owner);
    throw e;
  }
  scheduler.settleSpare(spare, owner);
  markAutoLink(local, node, owner).holds.add(hold);
  listenHolds.set(hold, linkKey(local, node));
  return { localNode: local, autoLinked: true, hold };
}));

/**
 * Live listening as an MP3 stream (phones: it keeps playing with the screen locked; see live-mp3.js).
 * ?node=<local node> (default: the main node), ?gain=1-4 (volume above 100%).
 */
api.get('/listen/live.mp3', (req, res, next) => {
  const want = String(req.query.node || cfg.localNode);
  if (!nodes.isLocal(want)) return next(new HttpError(404, 'Not one of this station\'s nodes'));
  streamMp3(listeners.get(want), req, res, { lameBin: cfg.lameBin, gain: req.query.gain });
});

/** The browser stopped listening: drop the link it made, unless something else now needs it. */
api.post('/listen/release', wrap(async (req) => {
  const hold = String(req.body.hold || '');
  const key = listenHolds.get(hold);
  if (!key) return { ok: true, unlinked: false, reason: 'unknown or already released' };
  listenHolds.delete(hold);
  const a = autoLinks.get(key);
  if (!a) return { ok: true, unlinked: false, reason: 'already unlinked' };
  a.holds.delete(hold);
  return { ok: true, ...(await releaseAutoLink(a.local, a.target)) };
}));

// --- local nodes (Settings -> Nodes)
const nodesView = () => ({ nodes: nodes.list(), asterisk: nodes.asterisk, setup: nodeManager.info, hiddenLinks: nodes.hiddenLinks() });
const nodesChanged = () => {
  broadcast('config', publicConfig());
  broadcast('changed', 'nodes');
};
// The network map: this station's nodes and what is linked to them, placed on the globe.
const netmap = new NetMap({ cfg, nodedb, control, nodes, store });
netmapRef = netmap;
api.get('/map', wrap(() => netmap.snapshot()));
api.put('/map/location', wrap((req) => {
  netmap.setLocation(req.body?.value);
  return netmap.snapshot();
}));
api.get('/nodes', wrap(() => nodesView()));
api.post('/nodes/add', wrap((req) => {
  nodeManager.add({ number: req.body.number, password: req.body.password, sameAs: req.body.sameAs });
  return nodesView();
}));
// Hide / unhide a connected node from the "Connected nodes" list (Settings -> Nodes). Cosmetic only;
// the link is still polled and still counts for restart-safety and bridging.
api.post('/nodes/hidden', wrap((req) => {
  if (!nodes.hideLink(req.body?.number)) throw new HttpError(400, 'Enter a node number (4-7 digits).');
  nodesChanged();
  control.poll();
  return nodesView();
}));
api.delete('/nodes/hidden/:number', wrap((req) => {
  nodes.unhideLink(req.params.number);
  nodesChanged();
  control.poll();
  return nodesView();
}));
// Restart Asterisk / reboot the node from the page. Refused while something would be cut off (a
// recording, listeners, links, a net about to start) unless the operator says "anyway" (force).
api.get('/system/power', wrap(() => ({ busy: nodeManager.info.busy, idle: nodeManager.idleReason(), helperInstalled: nodeManager.helperInstalled })));
for (const [route, what, fn] of [
  ['/system/restart-asterisk', 'Restart Asterisk', () => nodeManager.restartAsterisk()],
  ['/system/reboot', 'Reboot', () => nodeManager.reboot()],
]) {
  api.post(route, wrap((req) => {
    const why = nodeManager.idleReason();
    if (why && req.body?.force !== true) throw new HttpError(409, `Not now: ${why}.`, { busyReason: why });
    console.warn(`[system] ${what} requested from the dashboard${why ? ` (while ${why})` : ''}`);
    fn();
    return { ok: true };
  }));
}
api.post('/nodes/restart', wrap(() => {
  nodeManager.restart();
  return nodesView();
}));
api.put('/nodes/:number', wrap((req) => {
  const b = req.body || {};
  let touched = false;
  if (b.role !== undefined) {
    if (!nodes.setRole(req.params.number, b.role)) throw new HttpError(400, 'Only a spare node can be a recorder or a bridge.');
    touched = true;
  }
  if (b.label !== undefined) {
    if (!nodes.setLabel(req.params.number, v.text(b.label, 40))) throw new HttpError(404, 'Node not found');
    touched = true;
  }
  if (!touched) throw new HttpError(400, 'Nothing to change.');
  nodesChanged();
  return nodesView();
}));
api.delete('/nodes/:number', wrap((req) => {
  nodeManager.remove(req.params.number);
  return nodesView();
}));
// --- 44Net Connect (Settings -> Network): a WireGuard tunnel that gives a node behind CGNAT a public
// 44.x.x.x address. Set up as root by bin/wg44.sh through the node helper (see NodeManager).
let seenIp = { at: 0, ip: '', error: '' };
async function publicIp() {
  if (Date.now() - seenIp.at < 60e3) return seenIp;
  try {
    const r = await fetch('https://www.allstarlink.org/myip.php', { signal: AbortSignal.timeout(8000) });
    seenIp = { at: Date.now(), ip: (await r.text()).trim().slice(0, 64), error: '' };
  } catch (e) {
    seenIp = { at: Date.now(), ip: '', error: e.message };
  }
  return seenIp;
}
const net44View = async () => {
  const state = nodeManager.wgState;
  const iface = state?.interface || 'wg44';
  const addrs = (require('os').networkInterfaces()[iface] || []).map((a) => a.address);
  const last = nodeManager.saved.lastResult;
  const seen = !cfg.ami.mock && (state?.enabled || addrs.length) ? await publicIp() : null;
  return {
    helperInstalled: nodeManager.helperInstalled,
    busy: nodeManager.info.busy?.action?.startsWith('wg-') ? nodeManager.info.busy : null,
    otherBusy: Boolean(nodeManager.info.busy && !nodeManager.info.busy.action.startsWith('wg-')),
    enabled: Boolean(state?.enabled),
    address: state?.address || '',
    up: addrs.length > 0,
    publicIp: seen?.ip || '',
    publicIpError: seen?.error || '',
    lastResult: last && String(last.action).startsWith('wg-') ? last : null,
  };
};
api.get('/net44', wrap(() => net44View()));
api.post('/net44', wrap(async (req) => {
  nodeManager.wgEnable({ config: req.body.config, privateKey: req.body.privateKey });
  seenIp.at = 0;
  return net44View();
}));
api.delete('/net44', wrap(async () => {
  nodeManager.wgDisable();
  seenIp.at = 0;
  return net44View();
}));

// --- Remote help (Settings -> Remote help): the node's owner lets the allstarVCR developer log in
// over SSH for up to 2 hours, through an outgoing tunnel to allstarvcr.com. Set up and taken down as
// root by bin/support-session.sh through the node helper. support.json and the session logs hold no
// secrets (the code is what the owner reads out to the developer).
const SUPPORT_LOG_RE = /^\d{8}-\d{4}-[A-Z0-9]{3}-[A-Z0-9]{3}\.log$/;
const supportView = () => {
  const st = nodeManager.supportState || {};
  const dir = path.join(cfg.dataDir, 'support-sessions');
  let logs = [];
  try {
    logs = fs.readdirSync(dir).filter((f) => SUPPORT_LOG_RE.test(f)).sort().reverse().slice(0, 10);
  } catch {
    /* none yet */
  }
  const last = nodeManager.saved.lastResult;
  const active = Boolean(st.active) && Number(st.expires) * 1000 > Date.now();
  return {
    helperInstalled: nodeManager.helperInstalled,
    busy: nodeManager.info.busy?.action?.startsWith('support-') ? nodeManager.info.busy : null,
    otherBusy: Boolean(nodeManager.info.busy && !nodeManager.info.busy.action.startsWith('support-')),
    active,
    code: active ? String(st.code || '') : '',
    expires: active ? Number(st.expires) * 1000 : null,
    connected: active && Boolean(st.connected),
    tunnel: active ? String(st.tunnel || '') : 'off',
    ended: st.ended || null,
    endReason: st.endReason || '',
    logs,
    lastResult: last && String(last.action).startsWith('support-') ? last : null,
  };
};
api.get('/support', wrap(() => supportView()));
api.post('/support', wrap(() => {
  console.warn('[support] remote help requested from the dashboard');
  nodeManager.supportStart();
  return supportView();
}));
api.delete('/support', wrap(() => {
  console.warn('[support] remote help ended from the dashboard');
  nodeManager.supportStop();
  return supportView();
}));
api.get('/support/logs/:name', wrap((req, res) => {
  const name = String(req.params.name);
  if (!SUPPORT_LOG_RE.test(name)) throw new HttpError(404, 'No such session log');
  let text;
  try {
    text = fs.readFileSync(path.join(cfg.dataDir, 'support-sessions', name), 'utf8');
  } catch {
    throw new HttpError(404, 'No such session log');
  }
  res.type('text/plain').send(text.slice(-200000));
}));

// --- AllStarLink registration: HTTP (default) or IAX (T-Mobile Home Internet and other CGNAT /
// cellular connections). Switched as root by bin/asl-regmode.sh through the node helper. The live
// state comes from Asterisk: `iax2 show registry` lists the nodes registering over IAX.
async function iaxRegistry() {
  if (cfg.ami.mock || !ami.connected) return null;
  const out = await ami.command('iax2 show registry').catch(() => null);
  if (out === null) return null;
  const rows = [];
  for (const line of String(out).split(/\r?\n/)) {
    const t = line.trim().split(/\s+/);
    if (t.length >= 6 && nodes.isLocal(t[2])) rows.push({ node: t[2], perceived: t[3], state: t.slice(5).join(' ') });
  }
  return rows;
}
const regView = async () => {
  const rows = await iaxRegistry();
  const saved = nodeManager.regModeSaved;
  const busy = nodeManager.info.busy;
  const last = nodeManager.saved.lastResult;
  return {
    mode: rows ? (rows.length ? 'iax' : 'http') : saved?.mode || 'http',
    live: rows !== null,
    iax: rows || [],
    helperInstalled: nodeManager.helperInstalled,
    busy: busy?.action === 'regmode' ? busy : null,
    otherBusy: Boolean(busy && busy.action !== 'regmode'),
    lastResult: last?.action === 'regmode' ? last : null,
  };
};
api.get('/registration', wrap(() => regView()));
api.put('/registration', wrap(async (req) => {
  nodeManager.setRegMode(String(req.body.mode || ''));
  return regView();
}));

// --- radio setup (SimpleUSB interface, SA818 module)
const radioNode = (q) => {
  const n = String(q || cfg.localNode);
  if (!nodes.numbers().includes(n)) throw Object.assign(new Error(`Node ${n} is not one of this station's nodes`), { status: 400 });
  return n;
};
const radioHelper = () => {
  const busy = nodeManager.info.busy;
  const last = nodeManager.saved.lastResult;
  const mine = (a) => a === 'sa818' || a === 'sa818-check';
  return {
    helperInstalled: nodeManager.helperInstalled,
    busy: busy?.action === 'sa818' ? busy : null,
    checking: busy?.action === 'sa818-check' ? busy : null,
    otherBusy: Boolean(busy && !mine(busy.action)),
    lastResult: last?.action === 'sa818' ? last : null,
    lastCheck: last?.action === 'sa818-check' ? last : null,
  };
};
api.get('/radio', wrap(async (req) => ({ ...(await radio.info(radioNode(req.query.node))), helper: radioHelper() })));
api.put('/radio', wrap(async (req) => ({ ...(await radio.apply(radioNode(req.body?.node), req.body?.changes, { save: Boolean(req.body?.save) })), helper: radioHelper() })));
api.get('/radio/rx', wrap((req) => radio.rx(radioNode(req.query.node))));
api.post('/radio/test-tone', wrap((req) => radio.testTone(radioNode(req.body?.node), req.body?.level)));
// Check radio: the interface and its settings now; with a serial port present on an SA818 board, also
// starts the module handshake in the root helper (the page polls GET /radio for helper.lastCheck).
api.post('/radio/check', wrap(async (req) => {
  const r = await radio.check(radioNode(req.body?.node), String(req.body?.preset || ''));
  let module = null;
  if (r.moduleCheck) {
    const port = r.serialPorts.includes(req.body?.port) ? req.body.port : r.serialPorts[0];
    if (!nodeManager.helperInstalled) module = { status: 'fail', detail: 'This installation has no node helper, so the module cannot be checked from here.' };
    else if (nodeManager.info.busy) module = { status: 'warn', detail: 'Another node change is running: check again in a moment.' };
    else {
      nodeManager.checkRadioModule(port);
      module = { status: 'pending', detail: `Asking the radio module on ${port} to answer…`, port };
    }
    r.steps.push({ id: 'module', label: 'Radio module', ...module });
  }
  return { ...r, helper: radioHelper() };
}));
api.post('/radio/module', wrap((req) => {
  nodeManager.programRadio(moduleRequest(req.body || {}));
  return radioHelper();
}));

// --- Add-ons (Settings -> Add-ons): hamVCR, a separate program (hamvcr.com) installed and removed
// as root by bin/hamvcr-addon.sh through the node helper. allstarVCR only links to its dashboard.
const hamvcrView = async () => {
  const busy = nodeManager.info.busy;
  const last = nodeManager.saved.lastResult;
  const mine = (a) => String(a || '').startsWith('hamvcr-');
  return {
    ...(await addons.hamvcrState(cfg)),
    dvswitchOk: Boolean(cfg.ami?.mock) || addons.dvswitchSupported(),
    helperInstalled: nodeManager.helperInstalled,
    busy: mine(busy?.action) ? busy : null,
    otherBusy: Boolean(busy && !mine(busy.action)),
    lastResult: last && mine(last.action) ? last : null,
  };
};
// --- Settings -> Terminal (src/terminal.js): the shell itself is the /ws/terminal WebSocket.
const terminals = new terminal.Terminals();
// Only from the home network: the browser's own address, and every proxy hop it came through.
const terminalFromHome = (req) =>
  fromHomeNetwork(req.socket) &&
  String(req.headers['x-forwarded-for'] || '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean)
    .every(isPrivateAddress);
const terminalRefusal = (req) =>
  !prefs().terminal.enabled
    ? 'The terminal is turned off (Settings → Terminal).'
    : !authEnabled
      ? 'The terminal needs a dashboard login: set an admin user and password first.'
      : !terminalFromHome(req)
        ? 'The terminal only works from your home network.'
        : terminal.available();
api.get('/terminal', wrap((req) => ({
  enabled: prefs().terminal.enabled,
  refusal: terminalRefusal(req),
  users: terminal.loginUsers(),
  open: terminals.sessions.size,
})));
api.get('/addons/hamvcr', wrap(() => hamvcrView()));
// Room lists for the Digital voice schedule form (from hamVCR 0.1.6+, which keeps them up to date).
api.get('/addons/hamvcr/rooms', wrap(async (req) => {
  const list = String(req.query.list || '');
  if (!ROOM_LISTS.includes(list)) throw new HttpError(400, 'Unknown room list');
  try {
    return await hamvcrClient.rooms(list);
  } catch (e) {
    throw new HttpError(502, e.message);
  }
}));
// Dashboard Digital voice card. Cached briefly so several open tabs ask hamVCR once.
let dvLive = { at: 0, data: null, state: null, stateAt: 0 };
api.get('/addons/hamvcr/live', wrap(async () => {
  const now = Date.now();
  if (dvLive.data && now - dvLive.at < 4000) return dvLive.data;
  if (!dvLive.state || now - dvLive.stateAt > 60000) {
    dvLive.state = await addons.hamvcrState(cfg);
    dvLive.stateAt = now;
  }
  const { installed, port } = dvLive.state;
  let data = { installed, port, reachable: false };
  if (installed) {
    try {
      data = { installed, port, reachable: true, ...summarizeLive(await hamvcrClient.live()) };
    } catch (e) {
      data.error = e.message;
    }
  }
  dvLive = { ...dvLive, at: now, data };
  return data;
}));
// "Play on the radio": GET the state; POST { enabled } turns it on or off.
api.get('/addons/hamvcr/radio', wrap(() => dvRadio.view()));
api.post('/addons/hamvcr/radio', wrap(async (req) => {
  try {
    return req.body?.enabled === true ? await dvRadio.enable() : await dvRadio.disable();
  } catch (e) {
    throw new HttpError(e.status || 502, e.message);
  }
}));
api.post('/addons/hamvcr', wrap((req) => {
  nodeManager.hamvcrInstall(req.body?.mode === 'm17' ? 'm17' : 'full');
  dvLive.stateAt = 0; // the dashboard card looks again
  return hamvcrView();
}));
api.delete('/addons/hamvcr', wrap(() => {
  nodeManager.hamvcrRemove();
  dvLive.stateAt = 0; // the dashboard card looks again
  return hamvcrView();
}));

// --- announcements
const ttsView = () => {
  const busy = nodeManager.info.busy;
  const last = nodeManager.saved.lastResult;
  return {
    ...announcer.voices(),
    helperInstalled: nodeManager.helperInstalled,
    busy: busy?.action === 'install-tts' ? busy : null,
    otherBusy: Boolean(busy && busy.action !== 'install-tts'),
    lastResult: last?.action === 'install-tts' ? last : null,
  };
};
api.get('/announcements', wrap(() => announcer.list));
api.get('/announcements/scripts', wrap(() => SCRIPTS));
// Audio from the browser (a microphone recording, or a file it already converted to WAV) or a file
// as is (.ulaw, .gsm, ...). Title and file name come in the query string.
api.post(
  '/announcements',
  express.raw({ type: () => true, limit: '40mb' }),
  wrap(async (req) => {
    const item = await announcer.addAudio(req.body, {
      title: req.query.title,
      description: req.query.description,
      source: req.query.source === 'mic' ? 'mic' : 'upload',
      name: String(req.query.name || ''),
    });
    broadcast('changed', 'announcements');
    return item;
  })
);
api.post('/announcements/tts', wrap(async (req) => {
  const item = await announcer.tts(req.body || {});
  broadcast('changed', 'announcements');
  return item;
}));
api.put('/announcements/:id', wrap((req) => {
  const a = announcer.update(req.params.id, req.body || {});
  broadcast('changed', 'announcements');
  return a;
}));
api.delete('/announcements/:id', wrap((req) => {
  const a = announcer.remove(req.params.id);
  broadcast('changed', 'announcements');
  return a;
}));
api.get('/announcements/:id/audio', (req, res, next) => {
  let a;
  try {
    a = announcer.find(req.params.id);
  } catch (e) {
    return next(e);
  }
  const file = announcer.filePath(a);
  if (!fs.existsSync(file)) return next(new HttpError(404, 'Audio not available'));
  if (req.query.download) res.attachment(`${(a.title || a.id).replace(/[^\w .-]+/g, '_').slice(0, 60)}.wav`);
  res.sendFile(file, { acceptRanges: true });
});
// Test Play: right away (wait: false), or after the channel is quiet (wait: true).
api.post('/announcements/:id/play', wrap(async (req) => {
  const node = String(req.body?.node || cfg.localNode);
  const r = await announcer.play(req.params.id, node, { mode: req.body?.mode === 'global' ? 'global' : 'local', wait: Boolean(req.body?.wait) });
  const a = announcer.find(req.params.id);
  scheduler.log({ label: a.title, node, action: r.skipped ? 'announce-skip' : 'announce', mode: req.body?.mode === 'global' ? 'global' : 'local', ok: r.ok, message: r.message, source: 'manual' });
  return r;
}));
api.get('/tts', wrap(() => ttsView()));
// Try a voice: a short sample, not saved to the library.
api.post('/tts/preview', wrap(async (req, res) => {
  const wav = await announcer.preview(req.body || {});
  res.type('audio/wav').send(wav);
}));
api.post('/tts/install', wrap(() => {
  nodeManager.installTts();
  return ttsView();
}));
api.post('/tts/voices/:id', wrap((req) => {
  announcer.installVoice(req.params.id);
  return ttsView();
}));
// Which languages' voices are offered (so nobody scrolls past languages they don't speak).
api.put('/tts/languages', wrap((req) => {
  announcer.setLanguages(req.body?.languages);
  return ttsView();
}));
api.delete('/tts/voices/:id', wrap((req) => {
  announcer.removeVoice(req.params.id);
  return ttsView();
}));
announcer.on('voices', () => broadcast('changed', 'tts'));

// --- beta testing (a tester's code from ./beta-tester.sh on the update server)
const betaView = () => {
  const busy = nodeManager.info.busy;
  const last = nodeManager.saved.lastResult;
  return {
    ...(releases.beta || { joined: false, login: '' }),
    helperInstalled: nodeManager.helperInstalled,
    busy: busy?.action?.startsWith('beta-') ? busy : null,
    otherBusy: Boolean(busy && !busy.action.startsWith('beta-')),
    lastResult: last?.action?.startsWith('beta-') ? last : null,
  };
};
api.get('/beta', wrap(() => betaView()));
api.post('/beta', wrap((req) => {
  nodeManager.betaJoin(req.body?.code);
  return betaView();
}));
api.delete('/beta', wrap(() => {
  nodeManager.betaLeave();
  return betaView();
}));

// --- live streaming (Broadcastify, Icecast, YouTube, Facebook, Twitch, any RTMP server)
api.get('/streams', wrap(() => streamer.list()));
api.post('/streams', wrap((req) => streamer.create(req.body || {})));
api.put('/streams/:id', wrap((req) => streamer.update(req.params.id, req.body || {})));
api.delete('/streams/:id', wrap(async (req) => {
  await streamer.remove(req.params.id);
  return { ok: true };
}));
api.post('/streams/:id/on', wrap((req) => streamer.turnOn(req.params.id)));
api.post('/streams/:id/off', wrap((req) => streamer.turnOff(req.params.id)));
api.put('/streams/:id/image', express.raw({ type: ['image/png', 'image/jpeg'], limit: '6mb' }), wrap((req) => {
  if (!Buffer.isBuffer(req.body) || !req.body.length) throw Object.assign(new Error('Send a PNG or JPEG picture'), { status: 400 });
  return streamer.setImage(req.params.id, req.body);
}));
api.delete('/streams/:id/image', wrap((req) => streamer.setImage(req.params.id, null)));
// ffmpeg (video streams) is installed by the root helper on request: it's large, and only video needs it.
api.post('/streams/install-ffmpeg', wrap(() => {
  nodeManager.installFfmpeg();
  return { ok: true, setup: nodeManager.info };
}));
// The clock: set it and turn network time on (root helper), when the Updates window says it's off.
api.post('/system/time-sync', wrap(() => {
  nodeManager.timeSync();
  return { ok: true, setup: nodeManager.info };
}));
api.post('/streams/recheck', wrap(async () => ({ tools: await streamer.refreshTools() })));

// --- club branding packs
api.get('/branding', wrap(() => branding.status()));
api.post('/branding/import', express.raw({ type: () => true, limit: '6mb' }), wrap((req) => {
  if (!Buffer.isBuffer(req.body) || !req.body.length) throw new HttpError(400, 'Choose a branding pack file (.aslpack)');
  const v = branding.import(req.body);
  broadcast('config', publicConfig());
  return { ...branding.status(), active: v };
}));
api.post('/branding/code', wrap(async (req) => {
  const v = await branding.importCode(req.body?.code);
  broadcast('config', publicConfig());
  return { ...branding.status(), active: v };
}));
api.delete('/branding', wrap(() => {
  branding.remove();
  broadcast('config', publicConfig());
  return branding.status();
}));

// --- the Scene: the weather + nets picture for YouTube and TVs
api.get('/scene', wrap(async () => {
  const t = await scene.checkTools();
  const regions = require('./src/regions');
  const auto = regions.nearestRegion(scene.location());
  return {
    settings: scene.settings,
    callsign: scene.station()?.callsign || '', // the PSK Reporter tab's default call
    regions: regions.REGIONS.map((r) => ({ id: r.id, name: r.name })),
    autoRegion: auto ? auto.name : '',
    tools: { chrome: Boolean(t.chrome), xvfb: Boolean(t.xvfb) },
    key: scene.token,
    hlsPort: hlsPort(),
    browserError: scene.display ? scene.browserError || '' : '',
  };
}));
api.put('/scene', wrap((req) => scene.saveSettings(req.body || {})));
api.post('/scene/key', wrap(() => ({ key: scene.newToken() })));
api.post('/scene/install-browser', wrap(() => {
  nodeManager.installSceneBrowser();
  return { ok: true, setup: nodeManager.info };
}));
api.get('/scene/data', wrap(() => scene.data()));
// The weather station: settings, the console's upload address, the last reading.
api.get('/wx-station', wrap(() => wxStations.view()));
// The Dashboard's weather card (the same weather as the picture).
api.get('/weather', wrap(async () => {
  const w = await scene.currentWeather();
  return { weather: w.weather, error: w.error };
}));
api.put('/wx-station', wrap((req) => wxStations.save(req.body || {})));
api.post('/wx-station/key', wrap(() => wxStations.newKey()));
// Finding APRS weather stations near the station's place (APRS-IS, 15 minutes).
api.get('/wx-station/scan', wrap(() => wxStations.scanView()));
api.post('/wx-station/scan', wrap(() => wxStations.startScan()));
api.delete('/wx-station/scan', wrap(() => wxStations.stopScan()));
// The operator's pictures and videos for the Scene's full-screen breaks.
api.get('/scene/media', wrap(() => sceneMedia.list));
api.post('/scene/media', wrap((req) => sceneMedia.add(req, req.query.name, { breaks: req.query.breaks !== '0' })));
// A YouTube link: downloaded in the background; the dashboard watches the jobs.
api.get('/scene/media/youtube', wrap(() => youtube.list()));
api.post('/scene/media/youtube', wrap((req) => youtube.start({ url: req.body?.url, name: req.body?.name, breaks: req.body?.breaks !== false })));
api.delete('/scene/media/youtube/:id', wrap((req) => youtube.cancel(req.params.id)));
api.put('/scene/media/order', wrap((req) => sceneMedia.order(req.body?.ids)));
api.put('/scene/media/:id', wrap((req) => sceneMedia.update(req.params.id, req.body || {})));
api.delete('/scene/media/:id', wrap((req) => sceneMedia.remove(req.params.id)));
// The file itself: for the dashboard (logged in) and for the Scene page (scene key, see sceneOpen).
api.get('/scene/media/:id/file', (req, res, next) => {
  try {
    const it = sceneMedia.find(req.params.id);
    res.set({ 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff' });
    res.sendFile(sceneMedia.fileOf(it), { headers: { 'Content-Type': it.type } }, (e) => e && !res.headersSent && next(e));
  } catch (e) {
    next(e);
  }
});
// --- TV station (see src/tv.js). The page asks for cues every second and reports what it put on the air.
api.get('/scene/cue', wrap((req) => tvStation.cuesSince(req.query.since)));
api.post('/scene/played', wrap((req) => {
  const b = req.body || {};
  // Only the stream's own browser (mode=stream) reports; a TV's or the control room's preview doesn't.
  const m = b.mediaId ? sceneMedia.list.find((x) => x.id === b.mediaId) : null;
  if (b.event === 'end') {
    if (m && streamer.clip?.file === sceneMedia.fileOf(m)) streamer.playClip(null);
    return { ok: true };
  }
  if (m?.kind === 'video' && m.sound) streamer.playClip(sceneMedia.fileOf(m), Number(b.offset) || 0);
  else if (streamer.clip && b.kind !== 'third') streamer.playClip(null);
  return tvStation.played(b);
}));
const tvView = async () => ({
  settings: tvStation.settings,
  ads: tvStation.data.ads,
  programs: tvStation.data.programs,
  thirds: tvStation.data.thirds,
  slate: tvStation.slate,
  pc: !ARM,
  limits: mediaLimits(),
  hw: streamer.hw,
  schedules: [
    ...store.data.schedules.filter((x) => x.enabled !== false).map((x) => ({ id: x.id, label: x.label || x.netName || `Node ${x.node} at ${x.connect}` })),
    ...(store.data.dvSchedules || []).filter((x) => x.enabled !== false).map((x) => ({ id: x.id, label: `${x.label} (digital voice)` })),
  ],
  onAir: { program: tvStation.programNow(new Date(), [], scene.settings.fullFor), screen: scene.display ? `${scene.screenSize.width}x${scene.screenSize.height}` : null, encoders: [...streamer.run.values()].map((r) => r.encoder).filter(Boolean) },
});
api.get('/tv', wrap(tvView));
api.put('/tv/settings', wrap(async (req) => {
  const before = JSON.stringify(tvStation.settings.output);
  tvStation.saveSettings(req.body || {});
  // A new picture size, frame rate, bitrate or encoder: the streams that show the Scene start again.
  if (JSON.stringify(tvStation.settings.output) !== before) await streamer.restartScene();
  return tvView();
}));
for (const kind of ['ads', 'programs', 'thirds']) {
  api.post(`/tv/${kind}`, wrap((req) => tvStation.add(kind, req.body || {})));
  api.put(`/tv/${kind}/:id`, wrap((req) => tvStation.update(kind, req.params.id, req.body || {})));
  api.delete(`/tv/${kind}/:id`, wrap((req) => tvStation.remove(kind, req.params.id)));
}
api.post('/tv/cue', wrap((req) => tvStation.cue(req.body || {})));
api.post('/tv/slate', wrap((req) => tvStation.setSlate(req.body || {})));
api.get('/tv/media-uses/:id', wrap((req) => ({ uses: tvStation.usesOf(req.params.id) })));
api.get('/tv/asrun', wrap((req) => tvStation.asRun(req.query).slice(0, 2000)));
api.get('/tv/asrun.csv', wrap((req, res) => {
  res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="as-run-${String(req.query.from || 'all').replace(/[^\d-]/g, '')}.csv"` });
  res.send(tvStation.asRunCsv(req.query));
}));
api.post('/tv/hw-check', wrap(() => streamer.checkHw(true)));
api.post('/tv/gpu-access', wrap(() => {
  nodeManager.gpuAccess();
  return { ok: true, setup: nodeManager.info };
}));
// One frame of what the virtual screen shows right now (to see what the stream is capturing)
api.get('/scene/frame.png', wrap(async (req, res) => {
  const png = await scene.snapshot(streamer.ffmpegBin);
  if (!png) throw new HttpError(404, 'The picture is not running: turn a stream with the weather picture on first');
  res.set('Cache-Control', 'no-store').type('png').send(png);
}));
// TVs on the home network: Chromecast and TVs with it built in (Vizio...), and DLNA smart TVs (cast.js, dlna.js)
const caster = new Caster();
const hlsPort = () => (tlsOpts ? cfg.sceneStreamPort : cfg.port);
const hlsHits = new Map(); // viewer address -> { at, n }
const viewers = () => [...hlsHits].map(([ip, h]) => ({ ip, agoSec: Math.round((Date.now() - h.at) / 1000), requests: h.n })).sort((a, b) => a.agoSec - b.agoSec).slice(0, 5);
api.get('/cast/devices', wrap(async () => ({ devices: await caster.devices(), playing: caster.list(), viewers: viewers() })));
api.get('/cast/viewers', wrap(() => ({ playing: caster.list(), viewers: viewers() })));
api.post('/cast/play', wrap(async (req) => {
  const { host, name, streamId } = req.body || {};
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(String(host))) throw new HttpError(400, 'Pick a TV from the list');
  const d = streamer.defs.find((x) => x.id === streamId && x.kind === 'hls');
  if (!d) throw new HttpError(404, 'Add a "TV / Chromecast" stream first');
  if (!d.on) throw new HttpError(400, 'Turn the TV stream on first');
  const me = addressFacing(host);
  if (!me) throw new HttpError(500, 'This computer has no network address the TV could reach');
  const url = `http://${me}:${hlsPort()}/scene-hls/${scene.token}/${d.id}/master.m3u8`;
  hlsHits.clear();
  await caster.play(host, String(name || '').slice(0, 60), url);
  return { playing: caster.list(), sent: url.replace(scene.token, '<key>'), viewers: viewers() };
}));
api.post('/cast/stop', wrap(async (req) => {
  await caster.stop(String(req.body?.host || ''));
  return { playing: caster.list() };
}));

api.get('/lookup/:node', wrap(async (req) => {
  const node = v.node(req.params.node);
  return { node, ...(nodedb.lookup(node) || {}), stats: await nodedb.stats(node) };
}));

// --- generic CRUD for the JSON collections
function crud(name, sanitize, after, hooks = {}) {
  const list = () => store.data[name];
  const done = async (item) => {
    store.save();
    const extra = after ? await after() : null;
    broadcast('changed', name);
    return extra?.error ? { ...item, warning: `Saved, but scheduler sync failed: ${extra.error}` } : item;
  };
  const find = (id) => {
    const i = list().findIndex((x) => x.id === id);
    if (i < 0) throw new HttpError(404, `${name} item not found`);
    return i;
  };
  api.get(`/${name}`, wrap(() => (hooks.view ? list().map(hooks.view) : list())));
  api.post(`/${name}`, wrap(async (req) => {
    const item = { id: crypto.randomUUID(), ...sanitize(req.body || {}), createdAt: new Date().toISOString() };
    hooks.check?.(item, null, req.body || {});
    list().push(item);
    return done(item);
  }));
  api.put(`/${name}/:id`, wrap(async (req) => {
    const i = find(req.params.id);
    const prev = list()[i];
    const item = { ...prev, ...sanitize({ ...prev, ...(req.body || {}) }), id: prev.id, updatedAt: new Date().toISOString() };
    if (item.enabled && !prev.enabled) delete item.completedAt;
    hooks.check?.(item, prev, req.body || {});
    hooks.onUpdate?.(prev, item);
    list()[i] = item;
    return done(item);
  }));
  api.delete(`/${name}/:id`, wrap(async (req) => {
    const [item] = list().splice(find(req.params.id), 1);
    hooks.onDelete?.(item);
    return done(item);
  }));
}

const sanitizeFavorite = (b) => ({
  node: v.node(b.node),
  label: v.text(b.label, 40),
  note: v.text(b.note, 120),
  color: favs.color(b.color),
  folder: favs.folderName(b.folder),
});
/**
 * schedule.localNode: '' = main node, 'spare' = any free recording node, or a spare node's number.
 * Spare nodes only monitor, and must have an end time (or they'd stay linked forever).
 */
function scheduleLocalNode(b) {
  const want = String(b.localNode ?? '');
  if (!want || want === cfg.localNode) return '';
  if (want !== 'spare' && !nodes.isSpare(want)) throw new HttpError(400, `Node ${want} is not one of this station's recording nodes`);
  if (want === 'spare' && !nodes.spares().length) throw new HttpError(400, 'This station has no recording nodes yet (Settings -> Nodes)');
  if (!b.recordOnly && !b.disconnect) throw new HttpError(400, 'A schedule on a recording node needs a disconnect time');
  return want;
}
function sanitizeSchedule(b) {
  const node = v.node(b.node);
  if (nodes.isLocal(node)) throw new HttpError(400, `Node ${node} is one of this station's own nodes`);
  const oneTime = Boolean(b.oneTime);
  const localNode = scheduleLocalNode(b);
  return {
    label: v.text(b.label, 60) || `Node ${node}`,
    node,
    localNode,
    mode: localNode ? 'monitor' : MODES.includes(b.mode) ? b.mode : 'transceive',
    connect: v.time(b.connect, 'connect time'),
    disconnect: b.disconnect ? v.time(b.disconnect, 'disconnect time') : '',
    oneTime,
    date: oneTime ? v.date(b.date) : '',
    days: oneTime ? [] : v.days(b.days),
    // Dates (node time, the day it connects) a weekly schedule sits out, e.g. to clear an overlap that one day.
    skipDates: oneTime ? [] : [...new Set((Array.isArray(b.skipDates) ? b.skipDates : []).filter((d) => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d)))].sort().slice(-100),
    enabled: b.enabled !== false,
    netId: v.text(b.netId, 80),
    // Minutes early an Auto-Tune schedule connects; lets it follow later changes to the net's time.
    netLead: b.netLead === undefined || b.netLead === null || b.netLead === '' ? null : v.int(b.netLead, 0, 120, 'netLead'),
    record: Boolean(b.record),
    // recordOnly: never connects/disconnects, only records (used when another schedule already tunes the net)
    recordOnly: Boolean(b.recordOnly),
    // created by a Record button (cancelling it deletes the schedule instead of just un-ticking record)
    fromRecordButton: Boolean(b.fromRecordButton),
    // listed on the public widget (connect schedules only)
    public: b.public !== false,
  };
}
function sanitizeNet(b) {
  // `dates` (specific CT dates) is used for monthly nets such as "1st Saturday"; otherwise weekly `days`.
  const dates = Array.isArray(b.dates) ? [...new Set(b.dates.slice(0, 24).map((d) => v.date(d)))].sort() : [];
  const website = v.text(b.website, 200);
  return {
    name: v.text(b.name, 80, true, 'Net name'),
    netControl: v.text(b.netControl, 40).toUpperCase(),
    description: String(b.description ?? '').replace(/\r/g, '').replace(/[\u0000-\u0009\u000b-\u001f\u007f]+/g, ' ').trim().slice(0, 600),
    node: v.node(b.node),
    hub: v.text(b.hub, 60),
    hubCallsign: v.text(b.hubCallsign, 20).toUpperCase(),
    days: v.days(b.days, dates.length === 0),
    dates,
    start: v.time(b.start, 'start time'),
    duration: v.int(b.duration, 5, 720, 'Duration (minutes)'),
    category: v.CATEGORIES.includes(b.category) ? b.category : 'general',
    website: /^https?:\/\/\S+$/i.test(website) ? website : '',
    source: ['qso1', 'qso1-edited'].includes(b.source) ? b.source : 'local',
    origin: v.text(b.origin, 60),
    recurrenceLabel: v.text(b.recurrenceLabel, 60),
  };
}

/**
 * Re-computes weekly Auto-Tune schedules from their net's current time (the net was edited, or
 * a QSO1 sync moved it, e.g. for DST). Returns the number of schedules changed.
 */
function retuneSchedules() {
  const nets = new Map(store.data.nets.map((n) => [n.id, n]));
  let changed = 0;
  for (const s of store.data.schedules) {
    if (!s.netId || s.oneTime || s.netLead === null || s.netLead === undefined) continue;
    const net = nets.get(s.netId);
    if (!net || !net.days?.length || net.dates?.length) continue;
    const t = scheduleTimesFromNet(net, s.netLead, Boolean(s.disconnect));
    if (t.connect !== s.connect || t.disconnect !== s.disconnect || t.days.join() !== s.days.join()) {
      scheduler.log({
        scheduleId: s.id,
        label: s.label,
        node: s.node,
        action: 'retune',
        ok: true,
        message: `Net time changed: ${s.connect}-${s.disconnect || ''} -> ${t.connect}-${t.disconnect || ''}`,
      });
      Object.assign(s, t, { updatedAt: new Date().toISOString() });
      changed++;
    }
  }
  return changed;
}
async function afterNetsChange() {
  if (!retuneSchedules()) return null;
  store.save();
  broadcast('changed', 'schedules');
  return scheduler.apply();
}

// Favorites: order, folders (optional). Registered before the generic CRUD so /favorites/:id doesn't catch them.
const favoritesChanged = () => {
  store.save();
  broadcast('changed', 'favorites');
  return { favorites: store.data.favorites, folders: store.data.favoriteFolders };
};
api.get('/favorites/folders', wrap(() => store.data.favoriteFolders));
api.get('/favorites/meta', wrap(() => ({ folders: store.data.favoriteFolders, colorNames: store.data.settings.favoriteColorNames || {} })));
api.put('/favorites/colors', wrap((req) => {
  store.data.settings.favoriteColorNames = favs.colorNames(req.body?.names);
  store.save();
  broadcast('changed', 'favorites');
  return store.data.settings.favoriteColorNames;
}));
api.post('/favorites/order', wrap((req) => {
  favs.reorder(store.data, req.body?.items, req.body?.folders);
  return favoritesChanged();
}));
api.put('/favorites/folders', wrap((req) => {
  favs.setFolders(store.data, req.body?.folders);
  return favoritesChanged();
}));
api.post('/favorites/folders/rename', wrap((req) => {
  favs.renameFolder(store.data, req.body?.from, req.body?.to);
  return favoritesChanged();
}));
crud('favorites', sanitizeFavorite, () => {
  favs.normalize(store.data);
  store.save();
  refreshFavStats(); // in the background
  return null;
});
/**
 * Before a schedule is saved: the same net can't be scheduled twice (409), and a schedule that would run
 * on the main node at the same time as another one needs the operator's OK first (409 with `overlap`,
 * then the same request again with confirmOverlap: true).
 */
function checkSchedule(item, prev, body) {
  if (!prev && item.netId && !item.oneTime) {
    const dup = store.data.schedules.find(
      (s) => s.enabled && s.netId === item.netId && !s.oneTime && (s.localNode || '') === (item.localNode || '') && Boolean(s.recordOnly) === Boolean(item.recordOnly)
    );
    if (dup) throw new HttpError(409, `"${dup.label}" is already scheduled for this net.`, { duplicate: dup.id });
  }
  if (body.confirmOverlap) return;
  const timing = ['connect', 'disconnect', 'days', 'oneTime', 'date', 'localNode', 'recordOnly', 'enabled'];
  if (prev && timing.every((k) => JSON.stringify(prev[k]) === JSON.stringify(item[k]))) return; // e.g. just recording on/off
  const overlap = scheduleOverlaps(item, store.data.schedules, store.data.nets, { tz: cfg.timezone });
  if (overlap.length) {
    const names = overlap.map((o) => o.label).join(', ');
    throw new HttpError(409, `This would run at the same time as ${names}.`, { overlap });
  }
}
crud('schedules', sanitizeSchedule, () => scheduler.apply(), {
  check: checkSchedule,
  onUpdate: (prev, item) => netMisses.resetOnEdit(prev, item), // a new node or time is a replacement
  view: (sch) => netMisses.view(sch, appSettings.current(store.data.settings.app).recorder.flagAfterMisses),
});
// Dismiss the "no net heard" flag on a schedule (the total is kept).
api.post('/schedules/:id/clear-misses', wrap((req) => {
  const sch = store.data.schedules.find((x) => x.id === req.params.id);
  if (!sch) throw new HttpError(404, 'schedules item not found');
  sch.missStreak = 0;
  store.save();
  broadcast('changed', 'schedules');
  return netMisses.view(sch, appSettings.current(store.data.settings.app).recorder.flagAfterMisses);
}));
// Dry run of the overlap check for drafts (the Coverage view's suggestions), so "fits" there means the
// same as it does when saving: every day the schedule runs over the next 4 weeks.
api.post('/schedules/overlaps', wrap((req) => {
  const drafts = Array.isArray(req.body?.drafts) ? req.body.drafts.slice(0, 50) : [];
  return drafts.map((d) => {
    try {
      return { overlap: scheduleOverlaps(sanitizeSchedule(d), store.data.schedules, store.data.nets, { tz: cfg.timezone }) };
    } catch (e) {
      return { error: e.message };
    }
  });
}));

// --- the node's cron jobs that linked nets, moved into the scheduler (bin/cron-import.sh)
const cronImport = {
  get file() {
    return path.join(cfg.dataDir, 'cron-import.json');
  },
  read() {
    try {
      return JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch {
      return null;
    }
  },
  /** Turns a pending import (written by the root helper) into schedules. */
  ingest() {
    const f = this.read();
    if (!f || f.status !== 'pending') return false;
    const now = new Date().toISOString();
    const ids = [];
    const already = [];
    const skipped = [];
    const same = (a, b) => a.node === b.node && a.localNode === b.localNode && a.connect === b.connect && a.disconnect === b.disconnect && a.mode === b.mode && a.days.join() === b.days.join();
    for (const s of f.schedules || []) {
      try {
        const item = { id: crypto.randomUUID(), ...sanitizeSchedule(s), fromCron: true, createdAt: now };
        if (store.data.schedules.some((x) => !x.oneTime && same(x, item))) {
          already.push(item.node);
          continue;
        }
        store.data.schedules.push(item);
        ids.push(item.id);
      } catch (e) {
        skipped.push(`${s.node}: ${e.message}`);
      }
    }
    store.data.cronImport = {
      status: 'imported',
      at: f.at,
      importedAt: now,
      scheduleIds: ids,
      already,
      skipped,
      lines: (f.lines || []).map(({ source, lineNo, raw, status, reason }) => ({ source, lineNo, raw, status, reason })),
      backups: f.backups || {},
      // cron ran in the system's time zone; schedules use the dashboard's
      tzNote: f.systemTz && f.systemTz !== cfg.timezone ? `The cron jobs ran in ${f.systemTz}; schedules use ${cfg.timezone}. Check the times.` : '',
      dismissed: false,
    };
    fs.writeFileSync(this.file, JSON.stringify({ ...f, status: 'imported', importedAt: now }, null, 2), { mode: 0o600 });
    store.save();
    broadcast('changed', 'schedules');
    broadcast('changed', 'settings');
    scheduler.apply().catch((e) => console.warn('[cron-import] scheduler:', e.message));
    console.log(`[cron-import] ${ids.length} schedules from cron${already.length ? `, ${already.length} already scheduled` : ''}${skipped.length ? `, ${skipped.length} skipped` : ''}`);
    return true;
  },
  /** Undo finished on the root side: the cron lines run again, so remove the schedules made from them. */
  undone() {
    const c = store.data.cronImport;
    if (!c || c.status !== 'imported') return;
    const ids = new Set(c.scheduleIds);
    store.data.schedules = store.data.schedules.filter((s) => !ids.has(s.id));
    c.status = 'undone';
    c.undoneAt = new Date().toISOString();
    store.save();
    broadcast('changed', 'schedules');
    broadcast('changed', 'settings');
    scheduler.apply().catch(() => {});
  },
  view() {
    const c = store.data.cronImport || null;
    const busy = nodeManager.info.busy;
    return {
      helperInstalled: nodeManager.helperInstalled,
      busy: busy && busy.action.startsWith('cron-') ? busy.action : '',
      lastResult: nodeManager.saved.lastResult?.action?.startsWith('cron-') ? nodeManager.saved.lastResult : null,
      import: c && { ...c, backups: Object.keys(c.backups || {}).length },
    };
  },
};
api.get('/cron-import', wrap(() => cronImport.view()));
api.post('/cron-import', wrap(() => {
  nodeManager.cronImport();
  return cronImport.view();
}));
api.post('/cron-import/undo', wrap(() => {
  if (store.data.cronImport?.status !== 'imported') throw new HttpError(409, 'There is no cron import to undo.');
  nodeManager.cronRestore();
  return cronImport.view();
}));
api.post('/cron-import/dismiss', wrap(() => {
  if (store.data.cronImport) store.data.cronImport.dismissed = true;
  store.save();
  broadcast('changed', 'settings');
  return cronImport.view();
}));
crud(
  'announceSchedules',
  (b) => {
    const s = announceSchedule.sanitize(b, { isLocal: (n) => nodes.isLocal(n), main: cfg.localNode, hasAnnouncement: (id) => store.data.announcements.some((a) => a.id === id) });
    return { ...s, label: s.label || store.data.announcements.find((a) => a.id === s.announcementId).title };
  },
  () => scheduler.apply()
);
api.post('/announceSchedules/:id/run', wrap((req) => scheduler.announce(req.params.id, 'manual')));
// Digital voice schedules: tune the hamVCR add-on (Settings -> Add-ons) to a DMR talkgroup, Fusion
// room, P25/NXDN reflector or M17 module at set times (src/dv-schedule.js).
void scheduler.dvSchedules; // creates the list in db.json on first use
crud('dvSchedules', dvSchedule.sanitize, () => scheduler.apply(), {
  view: (d) => ({ ...d, network: dvSchedule.describe(d) }),
});
api.post('/dvSchedules/:id/run', wrap((req) => scheduler.fireDv(req.params.id, req.body?.action === 'disconnect' ? 'disconnect' : 'connect', 'manual')));
api.get('/dvSchedules-status', wrap(async () => {
  try {
    const st = await hamvcrClient.status();
    return { reachable: true, tune: st.tune || null };
  } catch (e) {
    return { reachable: false, error: e.message, tune: null };
  }
}));
crud('nets', sanitizeNet, afterNetsChange, {
  // Editing an imported net keeps your version (it stops syncing); deleting one keeps it deleted.
  onUpdate: (prev, item) => {
    if (prev.source === 'qso1') item.source = 'qso1-edited';
  },
  onDelete: (item) => {
    if (item.source?.startsWith('qso1')) {
      const q = store.data.settings.qso1;
      if (!q.hidden.includes(item.id)) q.hidden.push(item.id);
    }
  },
});

// ------------------------------------------------------------------ QSO1 net directory sync

let qso1Busy = null;
function qso1Status() {
  const q = store.data.settings.qso1;
  const counts = { synced: 0, edited: 0 };
  for (const n of store.data.nets) {
    if (n.source === 'qso1') counts.synced++;
    else if (n.source === 'qso1-edited') counts.edited++;
  }
  return {
    enabled: q.enabled,
    lastSync: q.lastSync,
    lastResult: q.lastResult,
    hiddenCount: q.hidden.length,
    syncing: Boolean(qso1Busy),
    source: qso1.SOURCE_URL, // credited on the page
    via: cfg.qso1Url, // where nodes get it: allstarVCR's cached copy
    ...counts,
  };
}

function syncQso1(trigger) {
  if (qso1Busy) return qso1Busy;
  qso1Busy = (async () => {
    const q = store.data.settings.qso1;
    const at = new Date().toISOString();
    try {
      const r = await qso1.fetchQso1({ tz: cfg.timezone, url: cfg.qso1Url, version: cfg.version });
      const hidden = new Set(q.hidden);
      const keep = store.data.nets.filter((n) => n.source !== 'qso1');
      const keepIds = new Set(keep.map((n) => n.id));
      const incoming = [];
      let invalid = 0;
      for (const n of r.nets) {
        if (hidden.has(n.id) || keepIds.has(n.id)) continue;
        if (!n.hub) {
          // QSO1 rarely names the node; fill the channel name from the local ASL node database.
          const info = nodedb.astdbInfo(n.node);
          if (info) Object.assign(n, { hub: info.description, hubCallsign: info.callsign });
        }
        try {
          incoming.push({ id: n.id, ...sanitizeNet(n), syncedAt: at });
        } catch {
          invalid++;
        }
      }
      if (!incoming.length && r.fetched > 20) throw new Error(`parsed ${r.fetched} nets but none converted; page format may have changed`);
      store.data.nets = [...keep, ...incoming];
      const retuned = retuneSchedules();
      q.lastSync = at;
      q.lastResult = { ok: true, at, trigger, fetched: r.fetched, imported: incoming.length, retuned, skipped: { ...r.skipped, invalid, hidden: hidden.size } };
      store.save();
      scheduler.log({ action: 'qso1-sync', ok: true, source: trigger, message: `Imported ${incoming.length} nets from QSO One (qso1.net, via allstarVCR's copy; ${r.fetched} listed)${retuned ? `; re-tuned ${retuned} schedules` : ''}` });
      broadcast('changed', 'nets');
      if (retuned) {
        broadcast('changed', 'schedules');
        await scheduler.apply();
      }
      qso1Busy = null;
      return qso1Status();
    } catch (e) {
      q.lastResult = { ok: false, at, trigger, error: e.message };
      store.save();
      scheduler.log({ action: 'qso1-sync', ok: false, source: trigger, message: e.message });
      throw new HttpError(502, `QSO1 sync failed: ${e.message}`);
    } finally {
      qso1Busy = null;
    }
  })();
  return qso1Busy;
}

api.get('/qso1', wrap(() => qso1Status()));
api.put('/qso1', wrap(async (req) => {
  const q = store.data.settings.qso1;
  q.enabled = Boolean(req.body.enabled);
  store.save();
  if (q.enabled && !q.lastSync) return syncQso1('enable');
  return qso1Status();
}));
api.post('/qso1/sync', wrap(() => syncQso1('manual')));
api.post('/qso1/unhide', wrap(() => {
  store.data.settings.qso1.hidden = [];
  store.save();
  return qso1Status();
}));
api.delete('/qso1', wrap(() => {
  const q = store.data.settings.qso1;
  const before = store.data.nets.length;
  store.data.nets = store.data.nets.filter((n) => n.source !== 'qso1');
  Object.assign(q, { enabled: false, hidden: [], lastResult: null });
  store.save();
  broadcast('changed', 'nets');
  return { ...qso1Status(), removed: before - store.data.nets.length };
}));

// Daily refresh at 03:30 Central, plus a catch-up shortly after startup if the last sync is stale.
cron.schedule('30 3 * * *', () => store.data.settings.qso1.enabled && syncQso1('daily').catch(() => {}), { timezone: cfg.timezone });
setTimeout(() => {
  const q = store.data.settings.qso1;
  if (q.enabled && (!q.lastSync || Date.now() - Date.parse(q.lastSync) > 20 * 3600e3)) syncQso1('startup').catch(() => {});
}, 15e3);

// --- schedules extras
api.post('/schedules/:id/run', wrap(async (req) => {
  const action = req.body.action === 'disconnect' ? 'disconnect' : 'connect';
  return scheduler.fire(req.params.id, action, 'manual');
}));
api.get('/history', wrap(() => store.data.history));
api.delete('/history', wrap(() => {
  store.data.history = [];
  store.save();
  broadcast('history', []);
  return { ok: true };
}));

// --- calendar + public widget
api.get('/calendar', wrap((req) => {
  // Coverage view: ?from=&to= (dates in the view's zone, node zone or UTC), up to 43 days, plus &nets=1 for
  // the Net Guide's nets as candidates. Schedules are always in the node's zone, so one extra day each side.
  if (req.query.from || req.query.to) {
    const from = v.date(req.query.from);
    const to = v.date(req.query.to);
    const span = (Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 864e5;
    if (span < 0 || span > 42) throw new HttpError(400, 'Pick 1 to 43 days');
    const zone = req.query.tz === 'UTC' ? 'UTC' : cfg.timezone;
    const lo = addDays(from, -1);
    const hi = addDays(to, 1);
    return {
      now: new Date().toISOString(),
      tz: zone,
      nodeTz: cfg.timezone,
      days: dayBounds(from, to, zone),
      occurrences: upcoming(store.data.schedules, store.data.nets, { tz: cfg.timezone, from: lo, to: hi, withSkipped: true }),
      nets: req.query.nets ? netSessions(store.data.nets, { tz: cfg.timezone, from: lo, to: hi }) : undefined,
    };
  }
  const days = Math.min(Math.max(parseInt(req.query.days, 10) || 7, 1), 31);
  return { now: new Date().toISOString(), days, occurrences: upcoming(allSchedules(store.data), store.data.nets, { tz: cfg.timezone, days }) };
}));
const widgetCtx = () => ({ store, cfg, nodedb, control, branding });
api.get('/widget', wrap(() => ({
  settings: { ...widget.DEFAULTS, ...store.data.settings.widget },
  defaultCallsign: nodedb.astdbInfo(cfg.localNode)?.callsign || '',
  publicPort: cfg.publicPort || null,
  publicListening: Boolean(publicServer?.listening),
})));
api.put('/widget', wrap((req) => {
  const b = req.body || {};
  const url = v.text(b.publicUrl, 200).replace(/\/+$/, '');
  if (url && !/^https?:\/\/[^\s/]+(\/\S*)?$/i.test(url)) throw new HttpError(400, 'Public address must start with http:// or https://');
  store.data.settings.widget = {
    enabled: Boolean(b.enabled),
    callsign: v.text(b.callsign, 12).toUpperCase().replace(/[^A-Z0-9/]/g, ''),
    title: v.text(b.title, 80),
    days: [3, 7, 14].includes(Number(b.days)) ? Number(b.days) : 7,
    theme: b.theme === 'light' ? 'light' : 'dark',
    showNode: b.showNode !== false,
    publicUrl: url,
  };
  store.save();
  return store.data.settings.widget;
}));
// Authenticated preview (works even while the public widget is turned off)
api.get('/widget/render', (req, res) => {
  const d = widget.widgetData(widgetCtx());
  const theme = req.query.theme === 'light' ? 'light' : req.query.theme === 'dark' ? 'dark' : undefined;
  if (req.query.format === 'svg') res.type('image/svg+xml').send(widget.renderSvg(d, { theme }));
  else res.type('html').send(widget.renderHtml(d, { theme }));
});

// --- system update status (read-only)
// --- Settings page
const settingsView = () => ({ values: prefs(), recommended: appSettings.RECOMMENDED, limits: appSettings.LIMITS, scopes: appSettings.SCOPES });
api.get('/settings', wrap(() => settingsView()));
api.put('/settings', wrap(async (req) => {
  const before = prefs().scheduler;
  const next = appSettings.update(store.data.settings.app, req.body);
  store.data.settings.app = next;
  store.save();
  // The drop-before-connect timers are armed per schedule; re-arm them if their timing changed.
  if (before.dropBeforeConnect !== next.scheduler.dropBeforeConnect || before.dropLeadMinutes !== next.scheduler.dropLeadMinutes) await scheduler.apply();
  broadcast('changed', 'settings');
  broadcast('config', publicConfig()); // Talk and https show in the config
  return settingsView();
}));

api.get('/system', wrap(async () => ({ ...(await systemStatus(cfg)), release: releases.info })));
api.post('/update/check', wrap(() => releases.check()));
api.post('/update/now', wrap(() => {
  if (!releases.info.repoConfigured) throw new HttpError(409, 'This node is not set up for allstarVCR updates yet (no apt source)');
  return releases.request();
}));

// --- nets import / export
api.get('/nets-export', wrap((req, res) => {
  const stamp = new Date().toISOString().slice(0, 10);
  res.set('Content-Disposition', `attachment; filename="asl-nets-${stamp}.json"`);
  res.json({ version: 1, timezone: cfg.timezone, exportedAt: new Date().toISOString(), nets: store.data.nets });
}));
api.post('/nets-import', wrap((req) => {
  const incoming = Array.isArray(req.body) ? req.body : req.body.nets;
  if (!Array.isArray(incoming)) throw new HttpError(400, 'Expected an array of nets or { "nets": [...] }');
  const replace = req.query.replace === '1' || req.body.replace === true;
  const ok = [];
  const errors = [];
  incoming.forEach((n, i) => {
    try {
      const id = typeof n.id === 'string' && /^[\w-]{1,64}$/.test(n.id) ? n.id : crypto.randomUUID();
      ok.push({ id, ...sanitizeNet(n) });
    } catch (e) {
      errors.push(`#${i + 1} ${n?.name || ''}: ${e.message}`);
    }
  });
  if (replace) store.data.nets = ok;
  else {
    const byId = new Map(store.data.nets.map((n) => [n.id, n]));
    for (const n of ok) byId.set(n.id, n);
    store.data.nets = [...byId.values()];
  }
  store.save();
  broadcast('changed', 'nets');
  return { imported: ok.length, errors, total: store.data.nets.length };
}));

// --- recordings
/**
 * Folder a recording shows in: one the operator chose, else its net (Net Guide name), else the
 * schedule that recorded it, else "Other recordings".
 */
const OTHER_FOLDER = 'Other recordings';
function autoFolder(r) {
  const net = r.netId && store.data.nets.find((n) => n.id === r.netId);
  if (net?.name) return net.name;
  const sched = r.scheduleId && store.data.schedules.find((x) => x.id === r.scheduleId);
  if (sched?.label) return sched.label;
  return OTHER_FOLDER;
}
const publicRec = (r) => {
  const { wav, ...rest } = r; // eslint-disable-line no-unused-vars
  return {
    ...rest,
    locked: Boolean(r.locked),
    folder: r.folder || autoFolder(r),
    folderChosen: Boolean(r.folder),
    onUsb: Boolean(Recorder.usbOf(r)),
    offline: !recorder.online(r), // on a USB drive that isn't connected
  };
};
// The list carries each ready recording's waveform (~1 KB; null = not measured yet). It is behind the
// dashboard login, the same check as /recordings/:id/audio, and the public widget never sees it.
api.get('/recordings', wrap(() => ({
  recordings: store.data.recordings.map((r) => ({ ...publicRec(r), wave: r.status === 'ready' ? waveforms.get(r.id) : null })),
  settings: store.data.settings.recordings,
  storage: recorder.storage(),
  folders: folderInfo(),
})));

// --- USB drives (usb.js; mounting and ejecting go through the root helper)
let pendingUsbUse = null; // mounting this drive, then using it for recordings
function setRecordingLocation(uuid) {
  const r = store.data.settings.recordings;
  if (uuid) r.location = { uuid, label: r.location?.uuid === uuid ? r.location.label : usbLabels.get(uuid) || '' };
  else delete r.location;
  store.save();
  broadcast('changed', 'recordings');
}
const usbLabels = new Map(); // uuid -> label, from the last listing
const usbBusy = () => {
  const b = nodeManager.info.busy;
  return b && b.action.startsWith('usb-') ? b : null;
};
api.get('/usb', wrap(async () => {
  const drives = await usb.list(cfg);
  for (const d of drives) usbLabels.set(d.uuid, d.label || d.model || 'USB drive');
  const last = nodeManager.saved.lastResult;
  return {
    drives,
    location: store.data.settings.recordings.location || null,
    helperInstalled: nodeManager.helperInstalled,
    busy: usbBusy(),
    otherBusy: Boolean(nodeManager.info.busy && !usbBusy()),
    lastResult: last?.action?.startsWith('usb-') ? last : null,
  };
}));
// Connect a drive; with use: true, new recordings are saved on it once it's mounted.
api.post('/usb/mount', wrap(async (req) => {
  const uuid = String(req.body.uuid || '');
  const d = (await usb.list(cfg)).find((x) => x.uuid === uuid);
  if (!d) throw new HttpError(404, "That drive isn't plugged in.");
  if (d.ready) {
    if (req.body.use) setRecordingLocation(uuid);
    return { ok: true, ready: true };
  }
  pendingUsbUse = req.body.use ? uuid : null;
  usbLabels.set(uuid, d.label || d.model || 'USB drive');
  nodeManager.usbMount(uuid);
  return { ok: true, ready: false };
}));
api.post('/usb/use', wrap((req) => {
  const uuid = req.body.uuid ? String(req.body.uuid) : null;
  if (uuid && !usb.ready(cfg, uuid)) throw new HttpError(409, 'Connect the drive first.');
  setRecordingLocation(uuid);
  return { ok: true };
}));
api.post('/usb/eject', wrap((req) => {
  const uuid = String(req.body.uuid || '');
  if (recorder.moveJob) throw new HttpError(409, 'Recordings are being moved. Wait for that to finish before ejecting.');
  if (store.data.recordings.some((r) => r.status === 'processing')) throw new HttpError(409, 'A recording is being saved. Try again in a moment.');
  // New recordings go back to the node; the ones on the drive show as "not connected" until it's back.
  if (store.data.settings.recordings.location?.uuid === uuid) setRecordingLocation(null);
  nodeManager.usbEject(uuid);
  return { ok: true };
}));
// --- backup and restore (backup.js). Backups hold the node's passwords: they're only ever read or
// written here, behind the dashboard's login like everything else.
api.get('/backups', wrap(async () => ({ ...backups.info(), ...(await backups.list()) })));
api.put('/backups/settings', wrap((req) => backups.setSettings(req.body || {})));
api.post('/backups/now', wrap((req) => {
  backups.backupNow(String(req.body?.dest || ''));
  broadcast('changed', 'backups');
  return backups.info();
}));
api.post('/backups/restore', wrap((req) => {
  if (req.body?.confirm !== true) throw new HttpError(400, 'Confirm the restore first');
  if (recorder.list.some((r) => r.status === 'recording')) throw new HttpError(409, 'A recording is in progress. Stop it first (a restore restarts the node).');
  backups.restore(String(req.body?.id || ''));
  console.warn('[backup] restore requested from the dashboard');
  broadcast('changed', 'backups');
  return backups.info();
}));
api.post('/backups/upload', wrap(async (req) => {
  const r = await backups.upload(req, decodeURIComponent(String(req.get('X-File-Name') || '')).slice(0, 200));
  broadcast('changed', 'backups');
  return r;
}));
api.get('/backups/:id/download', wrap((req, res) => {
  const f = backups.file(req.params.id);
  res.set('Cache-Control', 'no-store');
  res.download(f, path.basename(f));
}));
api.delete('/backups/:id', wrap((req) => {
  const r = backups.remove(req.params.id);
  broadcast('changed', 'backups');
  return r;
}));

// Move recordings between the node and the USB drive: ids, a folder, or all.
api.post('/recordings/move', wrap((req) => {
  let to = req.body.to === 'node' ? 'node' : null;
  if (req.body.to === 'usb') {
    const uuid = req.body.uuid || store.data.settings.recordings.location?.uuid;
    if (!uuid || !usb.ready(cfg, uuid)) throw new HttpError(409, 'Connect a USB drive first.');
    to = `usb:${uuid}`;
  }
  if (!to) throw new HttpError(400, 'Move them to "node" or "usb"');
  let recs = store.data.recordings;
  if (Array.isArray(req.body.ids)) recs = recs.filter((r) => req.body.ids.includes(r.id));
  else if (req.body.folder) recs = recs.filter((r) => (r.folder || autoFolder(r)) === String(req.body.folder));
  else if (!req.body.all) throw new HttpError(400, 'Say which recordings to move');
  const job = recorder.moveMany(recs.map((r) => r.id), to);
  return { ok: true, job };
}));

// --- folder pictures: an uploaded one (JPEG/PNG/WebP, made square and small by the page), else the
// page draws one from the net's name and category.
const ART_DIR = path.join(cfg.dataDir, 'folder-art');
const artKey = (folder) => crypto.createHash('sha1').update(String(folder)).digest('hex').slice(0, 16);
const IMAGE_TYPES = [
  { ext: 'jpg', test: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { ext: 'png', test: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  { ext: 'webp', test: (b) => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP' },
];
/** Each folder in use: its net's category (for the drawn picture) and its uploaded picture, if any. */
function folderInfo() {
  const out = {};
  for (const r of store.data.recordings) {
    const name = r.folder || autoFolder(r);
    if (out[name]) continue;
    const net = !r.folder && r.netId && store.data.nets.find((n) => n.id === r.netId);
    const art = store.data.folderArt[name];
    out[name] = { category: net?.category || '', art: art ? `/api/recordings/folder-art/${artKey(name)}?v=${art.rev}` : null };
  }
  return out;
}
api.post('/recordings/folder-art', wrap((req) => {
  const folder = v.text(req.body.folder, 60, true, 'Folder');
  const m = /^data:image\/[a-z]+;base64,([A-Za-z0-9+/=]+)$/.exec(String(req.body.image || ''));
  if (!m) throw new HttpError(400, 'Send the picture as a data URL');
  const buf = Buffer.from(m[1], 'base64');
  if (buf.length > 1024 * 1024) throw new HttpError(413, 'That picture is too big (1 MB at most)');
  const type = IMAGE_TYPES.find((t) => t.test(buf));
  if (!type) throw new HttpError(400, 'Use a JPEG, PNG or WebP picture');
  fs.mkdirSync(ART_DIR, { recursive: true });
  const old = store.data.folderArt[folder];
  if (old) fs.rmSync(path.join(ART_DIR, old.file), { force: true });
  const file = `${artKey(folder)}.${type.ext}`;
  fs.writeFileSync(path.join(ART_DIR, file), buf);
  store.data.folderArt[folder] = { file, rev: Date.now().toString(36) };
  store.save();
  broadcast('changed', 'recordings');
  return { ok: true };
}));
api.delete('/recordings/folder-art', wrap((req) => {
  const folder = v.text(req.query.folder, 60, true, 'Folder');
  const old = store.data.folderArt[folder];
  if (old) fs.rmSync(path.join(ART_DIR, old.file), { force: true });
  delete store.data.folderArt[folder];
  store.save();
  broadcast('changed', 'recordings');
  return { ok: true };
}));
api.get('/recordings/folder-art/:key', (req, res, next) => {
  const hit = Object.values(store.data.folderArt).find((a) => a.file.startsWith(`${req.params.key}.`));
  if (!hit || !/^[0-9a-f]{16}\.(jpg|png|webp)$/.test(hit.file)) return next(new HttpError(404, 'No picture'));
  res.set('Cache-Control', 'private, max-age=31536000, immutable'); // the URL changes with each upload
  res.set('X-Content-Type-Options', 'nosniff');
  res.sendFile(path.join(ART_DIR, hit.file));
});
api.post('/recordings/start', wrap(async (req) => {
  const label = v.text(req.body.label, 80);
  const maxMinutes = req.body.maxMinutes ? v.int(req.body.maxMinutes, 1, 720, 'Max minutes') : undefined;
  const netId = v.text(req.body.netId, 80);
  if (netId && store.data.recordings.some((r) => r.status === 'recording' && r.netId === netId)) {
    throw new HttpError(409, 'This net is already being recorded');
  }
  const targetNode = req.body.targetNode ? v.node(req.body.targetNode, 'target node') : '';
  let localNode = localParam(req.body);
  let autoUnlink = false;
  let linkedHere = false; // this request made the link (so it undoes it if recording fails)
  const owner = `record:${crypto.randomUUID()}`;
  let spare = null;
  // link: true (Net Guide "Record now"): record from the local node that already has the net, or
  // link one in monitor mode first: a free recording node (unlinked again afterwards), else, on a
  // station without recording nodes, the main node.
  if (req.body.link && targetNode) {
    const on = scheduler.nodeLinkedTo(targetNode);
    if (on) {
      localNode = on;
      // Joining an automatic link (e.g. one Play made): unlink it when done, unless a listener
      // still needs it then.
      autoUnlink = autoLinks.has(linkKey(on, targetNode));
    } else {
      spare = scheduler.reserveSpare(owner);
      if (!spare && nodes.spares().length) {
        // Never fall back to the main node here: it may be on another net, and the operator was
        // promised that recording leaves it alone.
        throw new HttpError(409, 'All recording nodes are busy (linked or recording). Try again when one is free.');
      }
      localNode = spare || cfg.localNode;
      autoUnlink = Boolean(spare);
      const risk = !spare && control.bridgeRisk(targetNode, 'monitor', localNode);
      if (risk) throw new HttpError(409, `${bridgeMessage(targetNode, localNode, risk)} Recording won't do that. Disconnect ${localNode} first.`);
      try {
        await control.connect(targetNode, 'monitor', localNode);
      } catch (e) {
        scheduler.releaseSpare(spare, owner);
        throw e;
      }
      linkedHere = true;
      scheduler.settleSpare(spare, owner);
      if (spare) markAutoLink(localNode, targetNode, owner);
      await new Promise((r) => setTimeout(r, 3000)); // let the link come up before recording
    }
  }
  try {
    return publicRec(await recorder.start({ label, maxMinutes, netId, targetNode, localNode, autoUnlink, source: 'manual' }));
  } catch (e) {
    // No recording started, so nothing will ever unlink what we just linked: undo it now, unless
    // something else (a listener, a schedule, another recording) has started using it meanwhile.
    if (linkedHere) {
      scheduler.releaseSpare(spare, owner);
      markAutoLink(localNode, targetNode, owner);
      await releaseAutoLink(localNode, targetNode).catch((err) => console.warn(`[rec] unlink ${targetNode} from ${localNode}: ${err.message}`));
    }
    throw e;
  }
}));
api.post('/recordings/:id/stop', wrap(async (req) => publicRec(await recorder.stop(req.params.id, 'stopped by user'))));
api.put('/recordings/:id', wrap((req) => {
  const r = recorder.find(req.params.id);
  if (!r) throw new HttpError(404, 'Recording not found');
  // Any of: label, locked (auto-clean and Delete leave it alone), folder ('' = back to automatic).
  if (req.body.label !== undefined) r.label = v.text(req.body.label, 80, true, 'Label');
  if (req.body.locked !== undefined) r.locked = Boolean(req.body.locked) || undefined;
  if (req.body.folder !== undefined) {
    const f = v.text(req.body.folder, 60).trim();
    r.folder = f && f !== autoFolder(r) ? f : undefined;
  }
  store.save();
  recorder.relocate(r); // on a USB drive, the file's name and folder follow
  broadcast('changed', 'recordings');
  return publicRec(r);
}));
api.delete('/recordings/:id', wrap((req) => {
  if (recorder.find(req.params.id)?.locked) throw new HttpError(409, 'This recording is locked. Unlock it first to delete it.');
  return publicRec(recorder.remove(req.params.id));
}));
// Auto-clean rules (any of them; 0 = off). Locked recordings are never cleaned up.
api.put('/recordings-settings', wrap((req) => {
  const r = store.data.settings.recordings;
  if (req.body.keepDays !== undefined) r.keepDays = v.int(req.body.keepDays ?? 0, 0, 3650, 'Keep days');
  if (req.body.maxGB !== undefined) r.maxGB = v.int(req.body.maxGB ?? 0, 0, 100000, 'Size limit (GB)');
  if (req.body.minFreeGB !== undefined) r.minFreeGB = v.int(req.body.minFreeGB ?? 0, 0, 100000, 'Keep free (GB)');
  store.save();
  const pruned = recorder.prune();
  broadcast('changed', 'recordings');
  return { settings: r, pruned, storage: recorder.storage() };
}));
api.get('/recordings/:id/audio', (req, res, next) => {
  const r = recorder.find(req.params.id);
  const file = r && recorder.filePath(r);
  if (!file || !fs.existsSync(file)) return next(new HttpError(404, 'Audio not available'));
  if (req.query.download) {
    const safe = (r.label || r.id).replace(/[^\w .-]+/g, '_').slice(0, 60);
    res.attachment(`${safe}${path.extname(file)}`);
  }
  res.sendFile(file, { acceptRanges: true }); // Range support so the player can seek
});

app.use('/api', api);
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

// The club logo (public: the Scene, a TV and the widget have no login). SVGs can't run scripts from here.
app.get('/branding/logo', (req, res) => {
  const l = branding.logoFile();
  if (!l || !fs.existsSync(l.file)) return res.status(404).end();
  res.set({ 'Content-Type': l.type, 'Cache-Control': 'public, max-age=3600', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox", 'X-Content-Type-Options': 'nosniff' });
  res.sendFile(l.file);
});

// The club picture shown faintly on dashboard panels (behind the dashboard login like the rest of the app).
app.get('/branding/overlay', (req, res) => {
  const o = branding.overlayFile();
  if (!o || !fs.existsSync(o.file)) return res.status(404).end();
  res.set({ 'Content-Type': o.type, 'Cache-Control': 'public, max-age=3600', 'X-Content-Type-Options': 'nosniff' });
  res.sendFile(o.file);
});

// The TV picture as HLS (see sceneOpen above for who may fetch it)
function serveHls(req, res) {
  const { k, id, file } = req.params;
  if (!scene.tokenOk(k)) return res.status(401).end();
  if (!/^[a-f0-9]{12}$/.test(id) || !/^(index\.m3u8|master\.m3u8|seg\d+\.ts)$/.test(file)) return res.status(404).end();
  // Who is watching (shown on the Streaming page, to tell whether a TV reached the stream).
  const ip = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  const hit = hlsHits.get(ip) || { first: Date.now(), n: 0 };
  hit.at = Date.now();
  hit.n++;
  if (hit.n === 1) console.log(`[scene] ${ip} started fetching the TV stream (${file})`);
  hlsHits.set(ip, hit);
  res.set({ 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Expose-Headers': '*' });
  res.type(file.endsWith('.m3u8') ? 'application/x-mpegURL' : 'video/mp2t');
  res.sendFile(path.join(streamer.hlsDir, id, file), (e) => e && !res.headersSent && res.status(404).end());
}
app.get('/scene-hls/:k/:id/:file', serveHls);
app.options('/scene-hls/:k/:id/:file', (req, res) => res.set({ 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS' }).status(204).end());

// --- static frontend (built by Vite into ./public)
if (fs.existsSync(path.join(cfg.staticDir, 'index.html'))) {
  app.use(express.static(cfg.staticDir, { index: false, maxAge: '1h' }));
  app.get('*', (req, res) => res.sendFile(path.join(cfg.staticDir, 'index.html')));
} else {
  app.get('/', (req, res) => res.type('text').send('Frontend not built. Run `npm run build` in ./frontend (or use Docker).'));
}

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  const status = err.status || err.statusCode || 500;
  if (status >= 500) console.error('[api]', err);
  res.status(status).json({ ...(err instanceof HttpError && err.data ? err.data : {}), error: err.message || 'Server error' });
});

// ------------------------------------------------------------------ websocket

// HTTPS when TLS_CERT_FILE/TLS_KEY_FILE are set. One port serves both: a TLS handshake goes to the
// HTTPS server, anything else gets a redirect to https://, so old http:// bookmarks keep working.
// Without a certificate the dashboard is plain http, but someone typing https:// would get a TLS
// error. So the port still answers TLS, with a self-signed certificate made once with openssl
// (DATA_DIR/tls), and sends that visitor to http:// (the browser warns once about the certificate;
// the dashboard itself, its WebSockets and Listen keep using plain http as before).
function loadTls() {
  if (!cfg.tls.cert || !cfg.tls.key) return null;
  try {
    return { cert: fs.readFileSync(cfg.tls.cert), key: fs.readFileSync(cfg.tls.key) };
  } catch (e) {
    console.error(`[http] TLS_CERT_FILE/TLS_KEY_FILE set but not readable (${e.message}); serving plain http`);
    return null;
  }
}
function selfSignedTls() {
  const dir = path.join(cfg.dataDir, 'tls');
  const cert = path.join(dir, 'self-signed.crt');
  const key = path.join(dir, 'self-signed.key');
  try {
    if (!fs.existsSync(cert) || !fs.existsSync(key)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const host = os.hostname().replace(/[^\w.-]/g, '') || 'allstarvcr';
      const ips = Object.values(os.networkInterfaces())
        .flat()
        .filter((i) => i && i.family === 'IPv4')
        .map((i) => `IP:${i.address}`);
      const san = [...new Set(['DNS:localhost', `DNS:${host}`, `DNS:${host}.local`, 'IP:127.0.0.1', ...ips])].join(',');
      require('child_process').execFileSync(
        'openssl',
        ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '3650', '-subj', `/CN=allstarVCR ${host}`, '-addext', `subjectAltName=${san}`, '-keyout', key, '-out', cert],
        { stdio: 'ignore', timeout: 20000 }
      );
      fs.chmodSync(key, 0o600);
      console.log(`[http] made a self-signed certificate (${cert}) so https:// addresses are sent to http://`);
    }
    return { cert: fs.readFileSync(cert), key: fs.readFileSync(key) };
  } catch (e) {
    console.error(`[http] no self-signed certificate (${e.message}); https:// addresses won't answer`);
    return null;
  }
}
const tlsOpts = loadTls();
let selfSignedOk = false; // a self-signed certificate is ready (plain-http nodes)
let appHttps = null; // the dashboard over https with it (Settings -> Use https)
const server = tlsOpts ? require('https').createServer(tlsOpts, app) : http.createServer(app);
let listener = server;
/** One port, both protocols: a TLS handshake (first byte 0x16) goes to `tlsServer`, anything else to `plain`. */
function sniffing(tlsServer, plain) {
  tlsServer.on('tlsClientError', () => {}); // e.g. a browser that doesn't trust the certificate yet
  return require('net').createServer((sock) => {
    sock.once('data', (buf) => {
      sock.pause();
      sock.unshift(buf);
      (buf[0] === 0x16 ? tlsServer : plain).emit('connection', sock);
      process.nextTick(() => sock.resume());
    });
    sock.on('error', () => {});
  });
}
// Weather station consoles upload over plain http only, so their address is answered on the plain-http
// side of an https dashboard too (on the local network only, like the rest).
const wxUploadHere = (req) => String(req.url || '').startsWith('/wx/') && !onPublicAddress(req);
const cleanHost = (req) => String(req.headers.host || `localhost:${cfg.port}`).replace(/[^\w.:\[\]-]/g, '');
if (tlsOpts) {
  const redirect = http.createServer((req, res) => {
    if (wxUploadHere(req)) return wxStations.handleUpload(req, res);
    const host = cleanHost(req);
    res.writeHead(301, { Location: `https://${host}${req.url}`, 'Content-Type': 'text/plain' });
    res.end(`This dashboard uses https: https://${host}${req.url}\n`);
  });
  listener = sniffing(server, redirect);
} else {
  const selfSigned = selfSignedTls();
  if (selfSigned) {
    selfSignedOk = true;
    // Settings -> "Use https" on: the whole dashboard over https (the microphone needs it), and
    // http:// is sent there. Off: https:// is sent to http://. Decided per connection, so the
    // switch takes effect without a restart. 302s, not 301s: browsers must not cache either way.
    appHttps = require('https').createServer(selfSigned, app);
    const toHttp = require('https').createServer(selfSigned, (req, res) => {
      const host = cleanHost(req);
      res.writeHead(302, { Location: `http://${host}${req.url}`, 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
      res.end(`This dashboard uses http: http://${host}${req.url}\n`);
    });
    toHttp.on('upgrade', (req, sock) => sock.destroy());
    const toHttps = http.createServer((req, res) => {
      if (wxUploadHere(req)) return wxStations.handleUpload(req, res);
      const host = cleanHost(req);
      res.writeHead(302, { Location: `https://${host}${req.url}`, 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
      res.end(`This dashboard uses https: https://${host}${req.url}\n`);
    });
    const httpsOn = () => prefs().dashboard.https;
    // Programs on the node itself (scripts, health checks) keep plain http.
    const loopback = (sock) => /^(127\.|::1$|::ffff:127\.)/.test(sock.remoteAddress || '');
    listener = sniffing(
      { emit: (ev, sock) => (httpsOn() ? appHttps : toHttp).emit(ev, sock), on: () => {} },
      { emit: (ev, sock) => (httpsOn() && !loopback(sock) ? toHttps : server).emit(ev, sock) }
    );
    appHttps.on('tlsClientError', () => {});
    toHttp.on('tlsClientError', () => {});
  }
}
const wss = new WebSocketServer({ noServer: true });
// Live node audio for the browser's Listen button: binary messages of 16-bit 8 kHz mono PCM.
const listenWss = new WebSocketServer({ noServer: true, perMessageDeflate: false });

/**
 * WebSockets aren't protected by the browser's same-origin rules: any web page can open one to the
 * dashboard, and the browser sends its saved login along. So a browser (it always sends Origin) may
 * only connect from the dashboard's own address, or one listed in DASHBOARD_ALLOWED_ORIGINS.
 * Non-browser clients send no Origin; they still need the login like every other request.
 */
const allowedOrigins = new Set(
  String(cfg.allowedOrigins || '')
    .split(/[\s,]+/)
    .filter(Boolean)
    .map((o) => {
      try {
        return new URL(o).origin.toLowerCase();
      } catch {
        console.warn(`[http] ignoring bad DASHBOARD_ALLOWED_ORIGINS entry "${o}"`);
        return null;
      }
    })
    .filter(Boolean)
);
function originOk(req) {
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  let u;
  try {
    u = new URL(origin);
  } catch {
    return false; // "null" (sandboxed frames, file://) and anything unparsable
  }
  if (allowedOrigins.has(u.origin.toLowerCase())) return true;
  return (u.protocol === 'http:' || u.protocol === 'https:') && u.host.toLowerCase() === String(req.headers.host || '').toLowerCase();
}

function onUpgrade(req, socket, head) {
  const p = req.url.split('?')[0];
  if (!originOk(req)) {
    console.warn(`[guard] refused WebSocket ${p} from origin ${req.headers.origin} (host ${req.headers.host})`);
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
    socket.destroy();
    return;
  }
  if (onPublicAddress(req) || (p !== '/ws' && p !== '/ws/listen' && p !== '/ws/talk' && p !== '/ws/terminal') || !authOk(req)) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
    return;
  }
  if (p === '/ws/listen') {
    // ?node=<local node> listens to that node (default: the main node).
    const want = new URLSearchParams(req.url.split('?')[1] || '').get('node') || cfg.localNode;
    if (!nodes.isLocal(want)) {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }
    return listenWss.handleUpgrade(req, socket, head, (ws) => listeners.get(want).addClient(ws));
  }
  if (p === '/ws/terminal') {
    // A shell (as the Linux user typed, with that account's password): see terminalRefusal.
    if (terminalRefusal(req)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }
    const q = new URLSearchParams(req.url.split('?')[1] || '');
    const who = `${req.socket.remoteAddress}${cfg.web.user ? `, dashboard login ${cfg.web.user}` : ''}`;
    return listenWss.handleUpgrade(req, socket, head, (ws) => terminals.attach(ws, { user: q.get('user'), rows: +q.get('rows'), cols: +q.get('cols'), who }));
  }
  if (p === '/ws/talk') {
    // Transmitting: only with a dashboard login (authOk above then means a real login) and Talk on.
    const want = new URLSearchParams(req.url.split('?')[1] || '').get('node') || cfg.localNode;
    const refuse = !authEnabled ? '403 Forbidden' : !prefs().talk.enabled ? '403 Forbidden' : !nodes.isLocal(want) ? '404 Not Found' : '';
    if (refuse) {
      socket.write(`HTTP/1.1 ${refuse}\r\n\r\n`);
      socket.destroy();
      return;
    }
    return listenWss.handleUpgrade(req, socket, head, (ws) => listeners.get(want).addTalker(ws, cfg.web.user || ''));
  }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
}
server.on('upgrade', onUpgrade);
appHttps?.on('upgrade', onUpgrade);

let favStats = {};

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => (ws.isAlive = true));
  ws.send(
    JSON.stringify({
      type: 'hello',
      data: { config: publicConfig(), status: control.status, favStats, history: store.data.history.slice(0, 100) },
    })
  );
});

setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) ws.terminate();
    else {
      ws.isAlive = false;
      ws.ping();
    }
  }
}, 30e3);

function broadcast(type, data) {
  const msg = JSON.stringify({ type, data });
  for (const c of wss.clients) if (c.readyState === 1) c.send(msg);
}

// ------------------------------------------------------------------ wiring

let favBusy = false;
let favAgain = false;
async function refreshFavStats() {
  if (favBusy) return void (favAgain = true); // changed meanwhile: once more when this one is done
  favBusy = true;
  favAgain = false;
  try {
    favStats = await nodedb.statsMany(store.data.favorites.map((f) => f.node)); // one request for all of them
    broadcast('favstats', favStats);
  } finally {
    favBusy = false;
    if (favAgain) setImmediate(refreshFavStats);
  }
}

control.on('status', (s) => broadcast('status', s));
scheduler.on('history', (h) => broadcast('history', h));
scheduler.on('changed', () => {
  broadcast('changed', 'schedules');
  broadcast('changed', 'announceSchedules');
  broadcast('changed', 'dvSchedules');
});
let recTimer = null;
recorder.on('changed', (r) => {
  // No recording: progress of a move to or from a USB drive. Told at most every 0.4 s.
  if (!r) {
    recTimer ||= setTimeout(() => {
      recTimer = null;
      broadcast('changed', 'recordings');
    }, 400);
    return;
  }
  // Deleted (by hand or by the retention setting): its waveform goes too. Ready: measure it.
  if (!recorder.find(r.id)) waveforms.remove(r.id);
  else waveforms.queue(r);
  broadcast('changed', 'recordings');
});
waveforms.on('ready', () => broadcast('changed', 'recordings'));
// Recordings made before waveforms existed (or while the dashboard was down), newest first.
for (const r of store.data.recordings) waveforms.queue(r);
// Stream status changes come in bursts (connect, live, retry): tell browsers at most every half second.
let streamsTimer = null;
const streamsChanged = () => {
  if (streamsTimer) return;
  streamsTimer = setTimeout(() => {
    streamsTimer = null;
    broadcast('changed', 'streams');
  }, 500);
};
streamer.on('changed', streamsChanged);
streamer.on('status', streamsChanged);
let recovered = false;
ami.on('ready', () => {
  if (recovered) return;
  recovered = true;
  recorder.recover().catch((e) => console.warn('[rec] recover:', e.message));
});
cron.schedule('15 4 * * *', () => recorder.prune(), { timezone: cfg.timezone });
ami.on('ready', () => console.log(`[ami] logged in${cfg.ami.mock ? ' (mock)' : ` to ${cfg.ami.host}:${cfg.ami.port}`}`));
ami.on('disconnected', () => console.warn('[ami] disconnected; reconnecting'));
// Why each reconnect attempt failed, so the log shows what happened: the first time, whenever the
// reason changes, and now and then while it stays the same (about every 10 minutes).
let amiRetries = 0;
let amiRetryWhy = null;
ami.on('retry', ({ error, inMs }) => {
  amiRetries++;
  const why = error || 'Asterisk closed the connection';
  if (why !== amiRetryWhy || amiRetries % 20 === 0) console.warn(`[ami] not connected (attempt ${amiRetries}): ${why}; trying again in ${Math.round(inMs / 1000)} s`);
  amiRetryWhy = why;
});
ami.on('ready', () => {
  if (amiRetries) console.log(`[ami] back after ${amiRetries} attempt${amiRetries === 1 ? '' : 's'}`);
  amiRetries = 0;
  amiRetryWhy = null;
});

ami.start();
control.start();
listeners.listen();
nodeManager.start();
dvRadio.start();
backups.start();
netmap.start();
streamer.start().catch((e) => console.warn('[stream] start:', e.message));
releases.start();
// A new install may have moved the node's cron jobs into the scheduler (install.sh).
try {
  cronImport.ingest();
} catch (e) {
  console.warn('[cron-import]', e.message);
}
scheduler.apply().then((r) => console.log(`[scheduler] ${r.armed} jobs armed`));
refreshFavStats();
setInterval(refreshFavStats, 120e3);

wxStations.start(); // APRS-IS, when an APRS weather station is set
const shownHost = cfg.host.includes(':') ? `[${cfg.host}]` : cfg.host; // [::] = every IPv6 and IPv4 address
listenAll(listener, cfg.port, cfg.host, () => {
  console.log(`[http] ASL dashboard for ${cfg.callsign ? `${cfg.callsign} ` : ''}node ${cfg.localNode} on ${tlsOpts ? 'https' : 'http'}://${shownHost}:${cfg.port} (scheduler TZ ${cfg.timezone})`);
  if (!authEnabled) console.warn('[http] DASHBOARD_ADMIN_USER/DASHBOARD_ADMIN_PASSWORD not set: anyone who can reach this port can key your node.');
});

// ------------------------------------------------------------------ TV picture over plain http
// A Chromecast or TV can't open the dashboard's https (self-signed certificate), so when the dashboard
// is https the TV stream (and nothing else) is also served over http on its own port, local network only.
if (tlsOpts) {
  const tv = express();
  tv.disable('x-powered-by');
  tv.use((req, res, next) => (onPublicAddress(req) ? res.status(403).end() : next()));
  tv.get('/scene-hls/:k/:id/:file', serveHls);
  tv.options('/scene-hls/:k/:id/:file', (req, res) => res.set({ 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS' }).status(204).end());
  tv.use((req, res) => res.status(404).end());
  const tvServer = http.createServer(tv);
  tvServer.on('error', (e) => console.error(`[scene] TV stream port ${cfg.sceneStreamPort}: ${e.message}`));
  listenAll(tvServer, cfg.sceneStreamPort, cfg.host, () => console.log(`[scene] TV stream on http://${shownHost}:${cfg.sceneStreamPort}`));
}

// ------------------------------------------------------------------ public widget listener
// A separate, minimal server that serves ONLY the read-only widget. No dashboard, no API, no
// auth needed, so this is the only port that should ever be reachable from the internet.
var publicServer = null; // eslint-disable-line no-var
if (cfg.publicPort) {
  if (cfg.publicPort === cfg.port) throw new Error('PUBLIC_WIDGET_PORT must differ from PORT');
  const pub = express();
  pub.disable('x-powered-by');
  pub.set('trust proxy', false);
  const hits = new Map(); // ip -> { n, reset }
  setInterval(() => hits.clear(), 10 * 60e3).unref();
  pub.use((req, res, next) => {
    const ip = req.socket.remoteAddress || '';
    const now = Date.now();
    const h = hits.get(ip) || { n: 0, reset: now + 60e3 };
    if (now > h.reset) Object.assign(h, { n: 0, reset: now + 60e3 });
    h.n++;
    hits.set(ip, h);
    if (h.n > 60) return res.status(429).type('text').send('Too many requests');
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      // Allow framing anywhere (QRZ); nothing else may load.
      'Content-Security-Policy': "default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; frame-ancestors *; base-uri 'none'; form-action 'none'",
      'Cache-Control': 'public, max-age=120',
    });
    if (req.method !== 'GET' && req.method !== 'HEAD') return res.status(405).end();
    if (!store.data.settings.widget?.enabled) return res.status(404).type('text').send('This widget is turned off.');
    next();
  });
  const theme = (q) => (q === 'light' ? 'light' : q === 'dark' ? 'dark' : undefined);
  pub.get(['/', '/widget'], (req, res) => res.type('html').send(widget.renderHtml(widget.widgetData(widgetCtx()), { theme: theme(req.query.theme) })));
  pub.get('/widget.svg', (req, res) => res.type('image/svg+xml').send(widget.renderSvg(widget.widgetData(widgetCtx()), { theme: theme(req.query.theme) })));
  pub.get('/widget.json', (req, res) => {
    const d = widget.widgetData(widgetCtx());
    res.json({ callsign: d.callsign, node: d.node, timezone: d.timezone, generatedAt: d.generatedAt, sessions: d.sessions });
  });
  pub.use((req, res) => res.status(404).type('text').send('Not found'));
  publicServer = http.createServer(pub);
  publicServer.on('error', (e) => console.error(`[public] could not listen on ${cfg.publicHost}:${cfg.publicPort}: ${e.message}`));
  publicServer.listen(cfg.publicPort, cfg.publicHost, () => console.log(`[public] widget-only listener on http://${cfg.publicHost}:${cfg.publicPort}/widget`));
}

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    console.log(`[app] ${sig}, shutting down`);
    ami.stop?.();
    streamer.close();
    scene.close();
    caster.close();
    listeners.close();
    nodeManager.stop();
    netmap.stop();
    publicServer?.close();
    listener.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  });
}

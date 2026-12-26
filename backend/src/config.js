'use strict';
/**
 * Runtime configuration. Settings come from the .env file (see .env.example; written by ./setup.sh
 * or the first-run web wizard) and from environment variables, which take precedence.
 * Old key names (LOCAL_NODE, AMI_SECRET, WEB_USER, WEB_PASSWORD, PORT, HOST, SCHEDULE_TZ) still work.
 */
const path = require('path');
const settings = require('./settings');

const envFile = settings.loadEnvFile();
const env = process.env;
const get = (key) => settings.read(env, key);
const bool = (v, def = false) => (v === undefined || v === '' ? def : /^(1|true|yes|on)$/i.test(v));
const int = (v, def) => {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : def;
};
const dtmfPrefix = (v, def) => {
  const s = (v ?? def).trim().toUpperCase();
  if (!/^[0-9A-D*#]+$/.test(s)) throw new Error(`Invalid DTMF prefix "${s}" in environment`);
  return s;
};

const mock = bool(env.AMI_MOCK);
// Anything missing here starts the first-run setup wizard instead of the dashboard.
const setupReasons = envFile.error ? [envFile.error] : settings.setupReasons(env, { mock });
const localNode = get('NODE_NUMBER');
const timezone = settings.validTimeZone(get('TIMEZONE')) ? get('TIMEZONE') : 'UTC';

const config = {
  version: require('../package.json').version,
  configFile: envFile.file,
  needsSetup: setupReasons.length > 0,
  setupReasons,
  host: env.APP_HOST || env.HOST || '::', // IPv6 and IPv4 (src/listen.js falls back to IPv4 without IPv6)
  port: int(get('APP_PORT'), 8080),
  localNode,
  // Optional spare nodes on the same Asterisk (comma list). Normally added from Settings -> Nodes
  // instead (stored in db.json); see src/nodes.js.
  extraNodes: env.EXTRA_NODES || '',
  // Optional connected nodes to keep out of the "Connected nodes" list (comma list). Normally set
  // from Settings -> Nodes instead (stored in db.json settings.hiddenLinks); see src/nodes.js.
  hiddenLinks: env.HIDDEN_LINKS || '',
  // Present when install.sh set up the root helper that adds/removes nodes (bin/node-manage.sh).
  nodeHelperUnit: env.NODE_HELPER_UNIT || `/etc/systemd/system/${env.SERVICE_NAME || 'allstarvcr'}-node.path`,
  // Operator identity, shown in the header, page title and public widget.
  callsign: get('CALLSIGN').toUpperCase(),
  nodeDescription: get('NODE_DESCRIPTION'),
  nodeLocation: get('NODE_LOCATION'),
  // Scheduling, the net guide and every time shown in the UI use this IANA zone.
  timezone,

  ami: {
    host: get('AMI_HOST'),
    port: int(get('AMI_PORT'), 5038),
    username: get('AMI_USERNAME'),
    secret: get('AMI_PASSWORD'),
    mock,
  },

  // How link commands are issued:
  //   cmd -> "rpt cmd <node> ilink 3 <target>"  (independent of the [functions] stanza)
  //   fun -> "rpt fun <node> *3<target>"        (goes through your DTMF function table)
  commandMode: env.COMMAND_MODE === 'fun' ? 'fun' : 'cmd',
  dtmf: {
    connect: dtmfPrefix(env.DTMF_CONNECT, '*3'),
    monitor: dtmfPrefix(env.DTMF_MONITOR, '*2'),
    localMonitor: dtmfPrefix(env.DTMF_LOCAL_MONITOR, '*8'),
    disconnect: dtmfPrefix(env.DTMF_DISCONNECT, '*1'),
    disconnectAll: dtmfPrefix(env.DTMF_DISCONNECT_ALL, '*76'),
  },
  // Appended after the node number in "fun" mode (e.g. *32000#).
  dtmfSuffix: (env.DTMF_SUFFIX ?? '#').replace(/[^#]/g, ''),

  // Where Asterisk CLI commands go: through AMI (default, works in Docker) or a local `asterisk -rx`.
  asteriskControl: env.ASTERISK_CONTROL === 'cli' ? 'cli' : 'ami',
  asteriskBin: env.ASTERISK_BIN || 'asterisk',

  astdbPath: env.ASTDB_PATH || '/var/lib/asterisk/astdb.txt',

  statsEnabled: bool(env.STATS_ENABLED, true),
  // Many nodes in one request (src/nodedb.js). An address of the old one-node-at-a-time service is not used.
  statsApi: env.STATS_API && !/\/api\/stats\/?$/.test(env.STATS_API) ? env.STATS_API : 'https://api.allstarlink.org/v1/stats/multi-nodes',

  // Recorder: Asterisk writes the raw WAV here (must be writable by Asterisk and readable by this app).
  recordSpoolDir: env.RECORD_SPOOL_DIR || '/var/spool/asterisk/monitor/asl-dashboard',
  // USB drives for recordings are mounted under here by the root helper (bin/node-manage.sh).
  usbMountRoot: env.USB_MOUNT_ROOT || '/media/allstarvcr',
  recordMaxMinutes: Math.max(1, int(env.RECORD_MAX_MINUTES, 180)),
  // A recording for a specific node stops once that node has been unlinked this long (seconds).
  recordDropGraceSec: Math.max(0, int(env.RECORD_DROP_GRACE_SEC, 15)),
  lameBin: env.LAME_BIN || 'lame',
  ffmpegBin: env.FFMPEG_BIN || 'ffmpeg',
  // Announcements: sox converts audio, Piper (ASL3's asl3-tts package) speaks typed text.
  soxBin: env.SOX_BIN || 'sox',
  piperBin: env.PIPER_BIN || '/usr/bin/piper',
  espeakData: env.ESPEAK_DATA || '/usr/share/espeak-ng-data',

  // Where new allstarVCR releases are announced (latest.json next to the apt repository). Empty = don't check.
  updateUrl: env.UPDATE_URL ?? 'https://apt.allstarvcr.com',
  // The QSO1 net directory: allstarVCR's hourly cached copy (QSO1 asked for caching), not qso1.net itself.
  qso1Url: env.QSO1_URL || 'https://allstarvcr.com/data/qso1-allstarlink.json',

  // Live listening in the browser: Asterisk's AudioSocket() streams the node audio to this local
  // port (127.0.0.1 only; never needs a firewall rule). The call hangs up this long after the
  // last listener leaves.
  listen: {
    host: '127.0.0.1',
    port: int(env.LISTEN_AUDIO_PORT, 18081),
    idleHangupSec: Math.max(0, int(env.LISTEN_IDLE_HANGUP_SEC, 10)),
  },

  // The TV picture (HLS) must be plain http for a Chromecast or TV, even when the dashboard is https:
  // then this extra port serves only that stream (local network only, secret key in the address).
  sceneStreamPort: int(env.SCENE_STREAM_PORT, 18082),

  // Public, read-only widget listener (for a QRZ page). Off unless a port is set. It serves ONLY the
  // widget; forward this port (never PORT) on your router if you want the widget visible online.
  publicPort: int(env.PUBLIC_WIDGET_PORT, 0),
  publicHost: env.PUBLIC_WIDGET_HOST || '0.0.0.0',
  // HTTPS for the dashboard: a certificate and its key (PEM). The Windows Node Builder makes one that
  // the operator's PC trusts. Both set and readable = https on PORT (plain http there is redirected).
  tls: { cert: env.TLS_CERT_FILE || '', key: env.TLS_KEY_FILE || '' },

  pollMs: Math.max(500, int(env.POLL_INTERVAL_MS, 1000)),
  dataDir: env.DATA_DIR || path.join(__dirname, '..', 'data'),
  staticDir: env.STATIC_DIR || path.join(__dirname, '..', 'public'),

  // The dashboard can key the transmitter, so by default it only answers on private addresses
  // (LAN, localhost, VPN ranges), even if the host also has a public one (e.g. 44Net over WireGuard).
  allowPublicDashboard: bool(env.ALLOW_PUBLIC_DASHBOARD, false),
  // Remote addresses (IPv4 or CIDR, comma-separated) that may reach the dashboard via a public address.
  dashboardAllowIps: env.DASHBOARD_ALLOW_IPS || '',
  // Browser origins (besides the page's own address) allowed to open the dashboard's WebSockets,
  // e.g. when a reverse proxy rewrites the Host header. Comma-separated, like https://node.example.org
  allowedOrigins: env.DASHBOARD_ALLOWED_ORIGINS || '',

  web: {
    // Both empty = no login (only sensible on a trusted LAN).
    user: env.DASHBOARD_ADMIN_USER ?? env.WEB_USER ?? '',
    password: env.DASHBOARD_ADMIN_PASSWORD ?? env.WEB_PASSWORD ?? '',
  },
};

module.exports = config;

'use strict';
/**
 * The operator settings: one definition shared by config.js, the first-run web wizard and the tests.
 *
 * Settings live in a single .env file (KEY=value lines). setup.sh and the web wizard write it; this
 * module reads it without any dependency. Older key names (LOCAL_NODE, AMI_SECRET, WEB_USER, ...) are
 * still accepted so existing installs keep working.
 */
const fs = require('fs');
const path = require('path');

const PLACEHOLDER_CALLSIGN = 'N0CALL';
const PLACEHOLDER_SECRETS = new Set(['', 'your-ami-secret', 'change-me', 'changeme']);

const validTimeZone = (tz) => {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
};
const hostTimeZone = () => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
};
const noNewline = (v) => !/[\r\n]/.test(v);

/**
 * Fields the operator sets. `check` returns an error message or ''.
 * `secret` fields are never echoed back to the browser.
 */
const FIELDS = [
  {
    key: 'CALLSIGN',
    label: 'Callsign',
    help: 'Your amateur radio callsign, shown in the header and on the public widget.',
    upper: true,
    check: (v) =>
      !v ? 'Callsign is required'
      : v === PLACEHOLDER_CALLSIGN ? 'Enter your own callsign, not N0CALL'
      : /^[A-Z0-9]{3,8}(\/[A-Z0-9]{1,4})?$/.test(v) && /\d/.test(v) && /[A-Z]/.test(v) ? ''
      : 'Callsign: 3-8 letters and digits (an optional /suffix is allowed)',
  },
  {
    key: 'NODE_NUMBER',
    aliases: ['LOCAL_NODE'],
    label: 'AllStar node number',
    help: 'Must match a [NNNNN] node stanza in /etc/asterisk/rpt.conf.',
    check: (v) => (/^\d{3,7}$/.test(v) ? '' : 'Node number: 3-7 digits'),
  },
  {
    key: 'NODE_DESCRIPTION',
    label: 'Node description',
    help: 'Optional, e.g. "2m Simplex Node - City, ST".',
    optional: true,
    check: (v) => (v.length <= 80 && noNewline(v) ? '' : 'Description: up to 80 characters'),
  },
  {
    key: 'NODE_LOCATION',
    label: 'Location',
    help: 'Optional, e.g. "Springfield, IL" or a grid square.',
    optional: true,
    check: (v) => (v.length <= 60 && noNewline(v) ? '' : 'Location: up to 60 characters'),
  },
  {
    key: 'TIMEZONE',
    aliases: ['SCHEDULE_TZ'],
    label: 'Timezone',
    help: 'Schedules, the net guide and all times on the dashboard use this zone.',
    check: (v) => (v && validTimeZone(v) ? '' : 'Timezone: pick an IANA zone such as America/New_York'),
  },
  {
    key: 'AMI_HOST',
    label: 'AMI host',
    help: 'Asterisk Manager Interface address. 127.0.0.1 when the dashboard runs on the node itself.',
    check: (v) => (/^[A-Za-z0-9.:-]{1,253}$/.test(v) ? '' : 'AMI host: a hostname or IP address'),
  },
  {
    key: 'AMI_PORT',
    label: 'AMI port',
    check: (v) => (/^\d+$/.test(v) && +v >= 1 && +v <= 65535 ? '' : 'AMI port: 1-65535'),
  },
  {
    key: 'AMI_USERNAME',
    label: 'AMI username',
    help: 'A user section in /etc/asterisk/manager.conf, e.g. [admin].',
    check: (v) => (/^[A-Za-z0-9_.-]{1,32}$/.test(v) ? '' : 'AMI username: letters, digits, _ . - (no spaces)'),
  },
  {
    key: 'AMI_PASSWORD',
    aliases: ['AMI_SECRET'],
    label: 'AMI password',
    help: 'The "secret =" value of that user in manager.conf.',
    secret: true,
    check: (v) =>
      PLACEHOLDER_SECRETS.has(v) ? 'AMI password is required'
      : /^[^\s;"'\\[\]]{1,64}$/.test(v) ? ''
      : 'AMI password: no spaces, quotes, backslashes, brackets or ";" (they break manager.conf)',
  },
  {
    key: 'DASHBOARD_ADMIN_USER',
    aliases: ['WEB_USER'],
    label: 'Dashboard login name',
    help: 'Protects the whole dashboard (it can key your transmitter).',
    check: (v) => (/^[^\s:]{1,32}$/.test(v) ? '' : 'Login name: 1-32 characters, no spaces or ":"'),
  },
  {
    key: 'DASHBOARD_ADMIN_PASSWORD',
    aliases: ['WEB_PASSWORD'],
    label: 'Dashboard password',
    secret: true,
    check: (v) =>
      PLACEHOLDER_SECRETS.has(v) ? 'Dashboard password is required'
      : v.length >= 8 && v.length <= 128 && noNewline(v) ? ''
      : 'Dashboard password: at least 8 characters',
  },
  {
    key: 'APP_PORT',
    aliases: ['PORT'],
    label: 'Dashboard web port',
    check: (v) => (/^\d+$/.test(v) && +v >= 1 && +v <= 65535 ? '' : 'Web port: 1-65535'),
  },
];

const DEFAULTS = {
  CALLSIGN: '',
  NODE_NUMBER: '',
  NODE_DESCRIPTION: '',
  NODE_LOCATION: '',
  TIMEZONE: '', // filled with the host's zone at read time
  AMI_HOST: '127.0.0.1',
  AMI_PORT: '5038',
  AMI_USERNAME: 'admin',
  AMI_PASSWORD: '',
  DASHBOARD_ADMIN_USER: 'admin',
  DASHBOARD_ADMIN_PASSWORD: '',
  APP_PORT: '8080',
};

// ------------------------------------------------------------------ .env read/write

/** Parses KEY=value lines. Supports "double" (with \ escapes) and 'single' quotes, # comment lines. */
function parseEnv(text) {
  const out = {};
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2];
    if (v.startsWith('"')) {
      const q = /^"((?:[^"\\]|\\.)*)"/.exec(v);
      v = q ? q[1].replace(/\\(.)/g, '$1') : v.slice(1);
    } else if (v.startsWith("'")) {
      const q = /^'([^']*)'/.exec(v);
      v = q ? q[1] : v.slice(1);
    } else {
      v = v.replace(/\s+#.*$/, '').trim();
    }
    out[m[1]] = v;
  }
  return out;
}

/** One KEY=value line; quotes only when needed. Values with newlines are refused by validation. */
function formatEnvLine(key, value) {
  const v = String(value ?? '');
  if (/^[A-Za-z0-9_.,:/@+*#%=-]*$/.test(v) && !v.startsWith('#')) return `${key}=${v}`;
  return `${key}="${v.replace(/[\\"]/g, '\\$&')}"`;
}

/**
 * Returns `text` with `values` applied: existing lines are replaced in place (an old alias line is
 * renamed to the new key), and keys not present yet are appended. Comments and other keys are kept.
 */
function updateEnvText(text, values) {
  const aliasOf = new Map();
  for (const f of FIELDS) for (const a of f.aliases || []) aliasOf.set(a, f.key);
  const done = new Set();
  const lines = String(text || '').split(/\r?\n/);
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  const out = [];
  for (const line of lines) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
    const key = m && (m[1] in values ? m[1] : aliasOf.get(m[1]));
    if (!key || !(key in values)) {
      out.push(line);
      continue;
    }
    if (done.has(key)) continue; // drop a duplicate / leftover alias
    out.push(formatEnvLine(key, values[key]));
    done.add(key);
  }
  const missing = Object.keys(values).filter((k) => !done.has(k));
  if (missing.length) {
    if (out.length && out[out.length - 1].trim() !== '') out.push('');
    for (const k of missing) out.push(formatEnvLine(k, values[k]));
  }
  return `${out.join('\n')}\n`;
}

/** Default location of the settings file: <project or install root>/.env, or $CONFIG_FILE. */
const configFilePath = (env = process.env) => path.resolve(env.CONFIG_FILE || path.join(__dirname, '..', '..', '.env'));

/**
 * Loads the settings file into `env` without overriding variables that are already set (so systemd
 * or docker settings win). Returns what was found.
 */
function loadEnvFile(file = configFilePath(), env = process.env) {
  let text = null;
  try {
    if (fs.statSync(file).isDirectory()) {
      return { file, exists: false, error: `${file} is a directory (docker created it because the file was missing; delete it and run ./setup.sh)` };
    }
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code !== 'ENOENT') return { file, exists: false, error: `${file}: ${e.message}` };
  }
  const values = text == null ? {} : parseEnv(text);
  for (const [k, v] of Object.entries(values)) if (env[k] === undefined) env[k] = v;
  return { file, exists: text != null, values };
}

/** Reads a field (new name first, then old aliases) from `env`. */
function read(env, key) {
  const f = FIELDS.find((x) => x.key === key);
  for (const k of [key, ...(f?.aliases || [])]) {
    if (env[k] !== undefined && env[k] !== '') return String(env[k]).trim();
  }
  return key === 'TIMEZONE' ? hostTimeZone() : DEFAULTS[key] ?? '';
}

/** Normalizes and validates submitted values. Returns { values, errors: {key: msg} }. */
function validate(input) {
  const values = {};
  const errors = {};
  for (const f of FIELDS) {
    let v = String(input[f.key] ?? '').trim();
    if (f.upper) v = v.toUpperCase();
    values[f.key] = v;
    if (f.optional && !v) continue;
    const err = f.check(v);
    if (err) errors[f.key] = err;
  }
  return { values, errors };
}

/**
 * Why the dashboard can't run yet (empty = configured). Only clear gaps count, so existing installs
 * that predate CALLSIGN keep running (they fall back to the callsign in astdb.txt).
 */
function setupReasons(env, { mock = false } = {}) {
  const reasons = [];
  const node = read(env, 'NODE_NUMBER');
  if (!node) reasons.push('No node number is set');
  else if (!/^\d{3,7}$/.test(node)) reasons.push(`Node number "${node}" is not 3-7 digits`);
  if (read(env, 'CALLSIGN').toUpperCase() === PLACEHOLDER_CALLSIGN) reasons.push('The callsign is still the N0CALL placeholder');
  if (!mock && PLACEHOLDER_SECRETS.has(read(env, 'AMI_PASSWORD'))) reasons.push('No AMI password is set');
  // An empty dashboard password deliberately turns the login off; the example's "change-me" does not.
  const web = env.DASHBOARD_ADMIN_PASSWORD ?? env.WEB_PASSWORD ?? '';
  if (web && PLACEHOLDER_SECRETS.has(web)) reasons.push('The dashboard password is still the change-me placeholder');
  return reasons;
}

/** The manager.conf user section the operator must add (printed, never written by this app). */
function managerConfSnippet({ user, password, permitLocalOnly = true }) {
  return [
    `[${user}]`,
    `secret = ${password}`,
    ...(permitLocalOnly ? ['deny = 0.0.0.0/0.0.0.0', 'permit = 127.0.0.1/255.255.255.255'] : []),
    'read = all',
    'write = all',
  ].join('\n');
}

module.exports = {
  FIELDS,
  DEFAULTS,
  PLACEHOLDER_CALLSIGN,
  parseEnv,
  formatEnvLine,
  updateEnvText,
  configFilePath,
  loadEnvFile,
  read,
  validate,
  setupReasons,
  managerConfSnippet,
  hostTimeZone,
  validTimeZone,
};

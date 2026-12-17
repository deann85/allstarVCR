/**
 * Time helpers for the node's timezone (TIMEZONE in .env, sent by the server in /api/config).
 * Everything in the UI (clock, guide, schedules) uses that zone, independent of the browser's own.
 * The "ct" names are historical: they mean "the node's zone".
 */
import { reactive, watch } from 'vue';

export const pad = (n) => String(n).padStart(2, '0');

const makeFmt = (timeZone) =>
  new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
    weekday: 'short',
    timeZoneName: 'short',
  });
let fmt = makeFmt('UTC');

const zonePart = (timeZone, style) => {
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: style }).formatToParts(new Date()).find((p) => p.type === 'timeZoneName')?.value || '';
  } catch {
    return '';
  }
};

/** The node's zone for templates: tz.id "America/Chicago", tz.abbr "CT", tz.name "Central Time". */
export const tz = reactive({ id: 'UTC', abbr: 'UTC', name: 'UTC' });

/** Switches every helper to `id` (an IANA zone). Called with the server's configured timezone. */
export function setTimeZone(id) {
  if (!id || id === tz.id) return;
  try {
    fmt = makeFmt(id);
  } catch {
    return; // unknown zone: keep the current one
  }
  const generic = zonePart(id, 'shortGeneric');
  tz.id = id;
  tz.abbr = generic && !/\s/.test(generic) && generic.length <= 5 ? generic : zonePart(id, 'short') || id;
  tz.name = zonePart(id, 'longGeneric') || id;
}

const WD = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

export function ctParts(d = new Date()) {
  const p = Object.fromEntries(fmt.formatToParts(d).map((x) => [x.type, x.value]));
  return {
    y: +p.year,
    mo: +p.month,
    d: +p.day,
    h: +p.hour % 24,
    mi: +p.minute,
    s: +p.second,
    dow: WD[p.weekday],
    date: `${p.year}-${p.month}-${p.day}`,
    zone: p.timeZoneName, // e.g. CST / CDT
  };
}

/** Days in display order (Mon first); value is JS/cron day number (0 = Sunday). */
export const DAYS = [
  { v: 1, l: 'Mon' },
  { v: 2, l: 'Tue' },
  { v: 3, l: 'Wed' },
  { v: 4, l: 'Thu' },
  { v: 5, l: 'Fri' },
  { v: 6, l: 'Sat' },
  { v: 0, l: 'Sun' },
];
const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export const toMin = (t) => {
  const [h, m] = (t || '00:00').split(':').map(Number);
  return h * 60 + m;
};
export const fromMin = (m) => {
  m = ((Math.round(m) % 1440) + 1440) % 1440;
  return `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
};

export function fmtTime(hhmm, h24) {
  if (!hhmm) return '';
  const [h, m] = hhmm.split(':').map(Number);
  if (h24) return `${pad(h)}:${pad(m)}`;
  return `${h % 12 || 12}:${pad(m)} ${h < 12 ? 'AM' : 'PM'}`;
}

export function fmtClock(p, h24) {
  if (h24) return `${pad(p.h)}:${pad(p.mi)}:${pad(p.s)}`;
  return `${p.h % 12 || 12}:${pad(p.mi)}:${pad(p.s)} ${p.h < 12 ? 'AM' : 'PM'}`;
}

export function addDays(dateStr, n) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}
export const dayIndex = (dateStr) => {
  const [y, m, d] = dateStr.split('-').map(Number);
  return Date.UTC(y, m - 1, d) / 86400000;
};
export const dowOf = (dateStr) => new Date(`${dateStr}T12:00:00Z`).getUTCDay();

export function fmtDate(dateStr, opts = { weekday: 'long', month: 'short', day: 'numeric', year: 'numeric' }) {
  return new Date(`${dateStr}T12:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', ...opts });
}

/** ISO timestamp -> "11/25 7:03 PM" in the node's zone. */
export function fmtStamp(iso, h24) {
  const p = ctParts(new Date(iso));
  return `${p.mo}/${p.d} ${fmtTime(`${pad(p.h)}:${pad(p.mi)}`, h24)}`;
}

export function fmtDuration(sec) {
  if (sec == null || !Number.isFinite(sec)) return '—';
  sec = Math.floor(sec);
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const hms = `${pad(h)}:${pad(m)}:${pad(s)}`;
  return d ? `${d}d ${hms}` : hms;
}

export function daysLabel(days = []) {
  const set = [...new Set(days)].sort();
  const key = set.join(',');
  if (key === '0,1,2,3,4,5,6') return 'Every day';
  if (key === '1,2,3,4,5') return 'Weekdays';
  if (key === '0,6') return 'Weekends';
  return DAYS.filter((d) => set.includes(d.v))
    .map((d) => d.l)
    .join(', ');
}
export const dayName = (n) => DAY_NAMES[n];

/** Next local date (YYYY-MM-DD) on one of `days` whose `start` time hasn't passed yet. */
export function nextOccurrence(days, start) {
  const now = ctParts();
  const nowMin = now.h * 60 + now.mi;
  for (let i = 0; i < 8; i++) {
    const ds = addDays(now.date, i);
    if (days.includes(dowOf(ds)) && (i > 0 || toMin(start) > nowMin)) return ds;
  }
  return null;
}

// ------------------------------------------------------------ nets (weekly `days` or specific `dates`)

export const occursOn = (net, date) => (net.dates?.length ? net.dates.includes(date) : net.days.includes(dowOf(date)));
export const netWhen = (net) => (net.dates?.length ? net.recurrenceLabel || 'Specific dates' : daysLabel(net.days));

/** Next local date this net starts that hasn't begun yet. */
export function nextNetDate(net) {
  if (!net.dates?.length) return nextOccurrence(net.days, net.start);
  const now = ctParts();
  const nowMin = now.h * 60 + now.mi;
  return [...net.dates].sort().find((d) => d > now.date || (d === now.date && toMin(net.start) > nowMin)) || null;
}

// ------------------------------------------------------------ user prefs

const loadPrefs = () => {
  try {
    return JSON.parse(localStorage.getItem('asl-prefs') || '{}');
  } catch {
    return {};
  }
};
export const prefs = reactive({ h24: false, theme: 'dark', ...loadPrefs() });
// Up to 1.1.24 some screen choices had keys of their own in this browser: brought in here once, so they
// go to the node with the rest (lib/node-prefs.js). The old keys are left alone for an older version.
(function bringInOldKeys() {
  if (prefs.oldKeysIn) return;
  const get = (k) => {
    try {
      return localStorage.getItem(k);
    } catch {
      return null;
    }
  };
  const parsed = (k) => {
    try {
      return JSON.parse(get(k));
    } catch {
      return null;
    }
  };
  const set = (name, v) => v !== null && v !== undefined && !(name in prefs) && (prefs[name] = v);
  set('favView', parsed('fav-view'));
  set('favCollapsed', parsed('fav-collapsed'));
  set('favColor', parsed('fav-color'));
  set('recCollapsed', parsed('rec-collapsed'));
  set('coverage', parsed('asl-coverage'));
  set('schedulerView', get('asl-scheduler-view'));
  set('annVoice', get('annVoice'));
  if (get('annSpeaker') !== null && Number.isInteger(Number(get('annSpeaker')))) set('annSpeaker', Number(get('annSpeaker')));
  try {
    const presets = {};
    for (let i = 0; i < localStorage.length; i++) {
      const m = /^radioPreset-(\d{1,7})$/.exec(localStorage.key(i));
      if (m && localStorage.getItem(m[0])) presets[m[1]] = localStorage.getItem(m[0]);
    }
    if (Object.keys(presets).length) set('radioPreset', presets);
  } catch {
    /* storage unavailable */
  }
  prefs.oldKeysIn = true;
})();
watch(
  prefs,
  (v) => {
    try {
      localStorage.setItem('asl-prefs', JSON.stringify(v));
    } catch {
      /* storage unavailable */
    }
  },
  { deep: true }
);

'use strict';
/**
 * QSO One (qso1.net) AllStarLink net directory import. Used with the site owner's permission.
 *
 * qso1.net is a Next.js app; the net list is embedded in the page as React Server Component
 * payload chunks (self.__next_f.push([1,"..."])). We decode those chunks, locate the
 * {"nets":[...]} object and convert each schedule to our net format in the node's timezone:
 *
 *   weekly / daily  -> { days: [...], start }   (converted from the net's own timezone)
 *   monthly_nth     -> { dates: [...], start }  (concrete local dates, this month through ~3 months ahead)
 *   one_time        -> skipped (the source has no date for these)
 *
 * Re-syncing daily keeps DST differences (e.g. UTC or London nets) correct.
 */

const SOURCE_URL = 'https://qso1.net/nets/allstarlink';
// Nodes don't fetch qso1.net themselves: allstarVCR's server caches the list hourly and hands it out
// (QSO1's conditions: cache it, identify as allstarVCR, credit QSO1). See tools/qso1-cache.js.
const CACHE_URL = 'https://allstarvcr.com/data/qso1-allstarlink.json';
const DAY = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const ORD = ['', '1st', '2nd', '3rd', '4th', '5th'];
const pad = (n) => String(n).padStart(2, '0');

// ------------------------------------------------------------ timezone helpers

const fmts = new Map();
function partsIn(tz, d) {
  if (!fmts.has(tz)) {
    fmts.set(
      tz,
      new Intl.DateTimeFormat('en-US', {
        timeZone: tz,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      })
    );
  }
  const p = Object.fromEntries(fmts.get(tz).formatToParts(d).map((x) => [x.type, x.value]));
  return { y: +p.year, mo: +p.month, d: +p.day, h: +p.hour % 24, mi: +p.minute, date: `${p.year}-${p.month}-${p.day}` };
}

function addDays(dateStr, n) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}
const dowOf = (dateStr) => new Date(`${dateStr}T12:00:00Z`).getUTCDay();

/** Wall-clock date + time in `tz` -> the real instant (Date). */
function zonedToUtc(dateStr, hhmm, tz) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const [H, M] = hhmm.split(':').map(Number);
  const target = Date.UTC(y, m - 1, d, H, M);
  let guess = target;
  for (let i = 0; i < 3; i++) {
    const p = partsIn(tz, new Date(guess));
    const diff = Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi) - target;
    if (!diff) break;
    guess -= diff;
  }
  return new Date(guess);
}

// ------------------------------------------------------------ page parsing

/** Pulls the raw nets array out of the qso1.net page HTML. */
function extractNets(html) {
  const re = /self\.__next_f\.push\(\[1,"((?:[^"\\]|\\.)*)"\]\)/g;
  let txt = '';
  let m;
  while ((m = re.exec(html))) txt += JSON.parse(`"${m[1]}"`);
  const start = txt.indexOf('{"nets":[');
  if (start < 0) throw new Error('qso1.net page format changed: net list not found');
  let depth = 0;
  let inStr = false;
  let esc = false;
  let end = -1;
  for (let i = start; i < txt.length; i++) {
    const c = txt[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === '{' || c === '[') depth++;
    else if (c === '}' || c === ']') {
      depth--;
      if (depth === 0) {
        end = i + 1;
        break;
      }
    }
  }
  if (end < 0) throw new Error('qso1.net page format changed: net list is truncated');
  const obj = JSON.parse(txt.slice(start, end));
  if (!Array.isArray(obj.nets)) throw new Error('qso1.net page format changed: "nets" is not a list');
  return obj.nets;
}

// ------------------------------------------------------------ conversion

const CATEGORY_RULES = [
  ['emergency', /\b(ares|races|emcomm|e-?comms?|emergency|satern|auxcomm|cert|disaster|preparedness)\b/i],
  ['weather', /\b(skywarn|weather|wx)\b/i],
  ['swap', /\b(swap|swapnet|trader'?s?|trade|buy|sell)\b/i],
  ['traffic', /\b(nts|traffic)\b/i],
  ['technical', /\b(tech|technical|sdr|antenna|homebrew|elmer|newly licensed|training|information|info|news|digital)\b/i],
  ['social', /\b(social|club|happy hour|coffee|breakfast|ragchew|rag chew|trivia|night owl|anti-?net|gathering|chat|friends)\b/i],
];
function categorize(text) {
  for (const [cat, re] of CATEGORY_RULES) if (re.test(text)) return cat;
  return 'general';
}

const PROTO = { allstarlink: 'AllStar', echolink: 'EchoLink', dmr: 'DMR', ysf: 'YSF', dstar: 'D-STAR', m17: 'M17', nxdn: 'NXDN', p25: 'P25' };
function alsoOn(endpoints, primary) {
  return endpoints
    .filter((e) => e !== primary && e.identifier)
    .map((e) => {
      let label = PROTO[e.protocol] || e.protocol || '';
      if (e.protocol === 'dmr' && e.network) label += ` ${String(e.network).toUpperCase()} TG`;
      return `${label} ${e.identifier}`.trim();
    })
    .join(' · ');
}

const httpUrl = (u) => (typeof u === 'string' && /^https?:\/\/\S+$/i.test(u) && u.length <= 200 ? u : '');

/**
 * Converts raw qso1 nets to our net objects (not yet sanitized).
 * Returns { nets, skipped: { inactive, oneTime, unsupported, noNode } }.
 */
function convert(rawNets, { tz = 'UTC', now = new Date() } = {}) {
  const out = [];
  const skipped = { inactive: 0, oneTime: 0, unsupported: 0, noNode: 0, duplicate: 0 };
  const todayCT = partsIn(tz, now).date;

  for (const n of rawNets) {
    if (!n || typeof n !== 'object' || typeof n.id !== 'string') continue;
    if (n.status !== 'active') {
      skipped.inactive++;
      continue;
    }
    const endpoints = Array.isArray(n.endpoints) ? n.endpoints : [];
    const asl = endpoints.filter((e) => e?.protocol === 'allstarlink' && /^\d{3,7}$/.test(String(e.identifier)));
    if (!asl.length) {
      skipped.noNode++;
      continue;
    }
    const primary = asl.find((e) => e.is_primary) || asl[0];
    const desc = [String(n.description || '').trim()];
    const also = alsoOn(endpoints, primary);
    if (also) desc.push(`Also on: ${also}`);
    const where = [n.region, n.country].filter(Boolean).join(', ');
    if (where) desc.push(`Region: ${where}`);

    const base = {
      name: String(n.name || 'Unnamed net').slice(0, 80),
      netControl: String(n.net_control_callsign || '').slice(0, 40),
      description: desc.filter(Boolean).join('\n').slice(0, 600),
      node: String(primary.identifier),
      hub: String(primary.label || '').slice(0, 60),
      hubCallsign: '',
      category: categorize(`${n.name} ${n.description || ''}`),
      website: httpUrl(n.website),
      source: 'qso1',
    };

    (Array.isArray(n.schedules) ? n.schedules : []).forEach((s, si) => {
      const idBase = `qso1-${n.id}-${si}`;
      try {
        const start = String(s.start_time || '').slice(0, 5);
        if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(start)) throw new Error('bad time');
        const srcTz = s.timezone || 'UTC';
        const srcNow = partsIn(srcTz, now); // throws RangeError on an unknown zone
        const duration = Math.min(720, Math.max(5, Math.round(Number(s.duration_minutes) || 60)));
        const origin = srcTz === tz ? '' : `${start} ${srcTz}`;
        const days = (Array.isArray(s.days_of_week) && s.days_of_week.length ? s.days_of_week : [0, 1, 2, 3, 4, 5, 6]).filter(
          (d) => Number.isInteger(d) && d >= 0 && d <= 6
        );

        if (s.recurrence === 'weekly' || s.recurrence === 'daily') {
          // Convert each day's next occurrence; group by resulting local start time.
          const groups = new Map();
          for (let i = 0; i < 7; i++) {
            const ds = addDays(srcNow.date, i);
            if (!days.includes(dowOf(ds))) continue;
            const p = partsIn(tz, zonedToUtc(ds, start, srcTz));
            const t = `${pad(p.h)}:${pad(p.mi)}`;
            if (!groups.has(t)) groups.set(t, new Set());
            groups.get(t).add(dowOf(p.date));
          }
          if (!groups.size) throw new Error('no days');
          let k = 0;
          for (const [t, set] of groups) {
            out.push({
              ...base,
              id: groups.size > 1 ? `${idBase}-${k++}` : idBase,
              days: [...set].sort((a, b) => a - b),
              dates: [],
              start: t,
              duration,
              origin,
              recurrenceLabel: '',
            });
          }
        } else if (s.recurrence === 'monthly_nth') {
          const nth = s.nth_weekday;
          const wd = days.length === 1 ? days[0] : null;
          if (!(Number.isInteger(nth) && nth >= 1 && nth <= 5) || wd === null) throw new Error('unsupported monthly rule');
          const groups = new Map();
          for (let off = 0; off < 4; off++) {
            let y = srcNow.y;
            let mo = srcNow.mo + off;
            while (mo > 12) {
              mo -= 12;
              y++;
            }
            const first = `${y}-${pad(mo)}-01`;
            const day = 1 + ((wd - dowOf(first) + 7) % 7) + (nth - 1) * 7;
            if (day > new Date(Date.UTC(y, mo, 0)).getUTCDate()) continue; // no 5th weekday this month
            const p = partsIn(tz, zonedToUtc(`${y}-${pad(mo)}-${pad(day)}`, start, srcTz));
            // From the start of this month (the Net Guide's month view shows the whole month, earlier
            // dates as past), through ~3 months ahead.
            if (p.date < `${todayCT.slice(0, 7)}-01`) continue;
            const t = `${pad(p.h)}:${pad(p.mi)}`;
            if (!groups.has(t)) groups.set(t, []);
            groups.get(t).push(p.date);
          }
          if (!groups.size) throw new Error('no upcoming dates');
          let k = 0;
          for (const [t, dates] of groups) {
            out.push({
              ...base,
              id: groups.size > 1 ? `${idBase}-${k++}` : idBase,
              days: [],
              dates,
              start: t,
              duration,
              origin,
              recurrenceLabel: `${ORD[nth]} ${DAY[wd]} monthly${srcTz === tz ? '' : ` (${srcTz})`}`,
            });
          }
        } else if (s.recurrence === 'one_time') {
          skipped.oneTime++;
        } else {
          skipped.unsupported++;
        }
      } catch {
        skipped.unsupported++;
      }
    });
  }

  // Merge duplicates: QSO1 sometimes lists one session in several timezones (e.g. 01:00 UTC and
  // 09:00 Manila are the same instant), and a few nets are listed twice.
  const merged = new Map();
  for (const n of out) {
    const key = [n.name.toLowerCase(), n.node, n.start, n.duration, n.dates.length ? 'dates' : 'days'].join('|');
    const m = merged.get(key);
    if (!m) {
      merged.set(key, n);
      continue;
    }
    if (n.dates.length) m.dates = [...new Set([...m.dates, ...n.dates])].sort();
    else m.days = [...new Set([...m.days, ...n.days])].sort((a, b) => a - b);
    if (!n.origin) m.origin = ''; // prefer the listing in our own zone
    skipped.duplicate++;
  }
  return { nets: [...merged.values()], skipped };
}

/**
 * Fetches the net list and converts it to our nets in timezone `tz`. `url`: allstarVCR's cached copy
 * (JSON, default) or, for testing, QSO1's page itself (HTML). `version`: for the User-Agent.
 */
async function fetchQso1({ tz, url = CACHE_URL, version = '', timeoutMs = 30000 } = {}) {
  const res = await fetch(url, {
    headers: { 'User-Agent': `allstarVCR/${version || '1'} (+https://allstarvcr.com)`, Accept: 'application/json, text/html' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`${new URL(url).host} returned HTTP ${res.status}`);
  const text = await res.text();
  let raw;
  if (/^\s*\{/.test(text)) {
    const doc = JSON.parse(text);
    if (!Array.isArray(doc.nets)) throw new Error('the cached net list has no nets');
    raw = doc.nets;
  } else {
    raw = extractNets(text);
  }
  return { fetched: raw.length, ...convert(raw, { tz }) };
}

module.exports = { SOURCE_URL, CACHE_URL, extractNets, convert, fetchQso1, zonedToUtc, categorize };

'use strict';
/** Timezone helpers for the configured zone (TIMEZONE). Uses Intl, so they work regardless of the container's TZ. */

const pad = (n) => String(n).padStart(2, '0');
const formatters = new Map();

function ctParts(tz, d = new Date()) {
  if (!formatters.has(tz)) {
    formatters.set(
      tz,
      new Intl.DateTimeFormat('en-US', {
        timeZone: tz,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hourCycle: 'h23',
      })
    );
  }
  const p = Object.fromEntries(formatters.get(tz).formatToParts(d).map((x) => [x.type, x.value]));
  return {
    date: `${p.year}-${p.month}-${p.day}`,
    h: Number(p.hour) % 24,
    mi: Number(p.minute),
    s: Number(p.second),
  };
}

/** "YYYY-MM-DD HH:MM" in the given zone; sortable as a string. */
function ctStamp(tz, d = new Date()) {
  const p = ctParts(tz, d);
  return `${p.date} ${pad(p.h)}:${pad(p.mi)}`;
}

/** Wall-clock date ("YYYY-MM-DD") + time ("HH:MM") in `tz` -> the real instant (Date). DST-aware. */
function zonedToUtc(dateStr, hhmm, tz) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const [H, M] = hhmm.split(':').map(Number);
  const target = Date.UTC(y, m - 1, d, H, M);
  let guess = target;
  for (let i = 0; i < 3; i++) {
    const p = ctParts(tz, new Date(guess));
    const [py, pm, pd] = p.date.split('-').map(Number);
    const diff = Date.UTC(py, pm - 1, pd, p.h, p.mi) - target;
    if (!diff) break;
    guess -= diff;
  }
  return new Date(guess);
}

/**
 * Display names for a zone: `abbr` like "CT", "ET", "GMT+1" and `name` like "Central Time".
 * Generic names ("CT") don't change with daylight saving time, so they suit schedules.
 */
function zoneLabels(tz, d = new Date()) {
  const part = (style) => {
    try {
      return new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: style }).formatToParts(d).find((p) => p.type === 'timeZoneName')?.value || '';
    } catch {
      return '';
    }
  };
  const generic = part('shortGeneric');
  const abbr = generic && !/\s/.test(generic) && generic.length <= 5 ? generic : part('short') || tz;
  return { abbr, name: part('longGeneric') || tz };
}

module.exports = { pad, ctParts, ctStamp, zonedToUtc, zoneLabels };

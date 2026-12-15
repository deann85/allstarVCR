'use strict';
/**
 * Expands schedules into concrete sessions ("occurrences") over the next N days, in Central Time.
 * Used by the Calendar page, the public widget and the TV station's net guide.
 */
const { ctParts, zonedToUtc } = require('./time');
const { toMin, addDays } = require('./schedule-utils');
const { describe: dvDescribe } = require('./dv-schedule');

const DV_SHORT = { DMR: 'DMR', YSF: 'Fusion', P25: 'P25', NXDN: 'NXDN', DSTAR: 'D-STAR', M17: 'M17' };

/**
 * AllStar schedules and digital voice (hamVCR) schedules together, so one calendar / TV guide shows
 * both (e.g. an AllStar net and a Fusion room net the same evening). A digital voice schedule has no
 * node: its sessions carry kind 'dv' and dv { mode, short, target } instead.
 */
function allSchedules(data) {
  const dv = (data.dvSchedules || []).map((d) => ({
    ...d,
    node: '',
    netId: '',
    mode: 'digital',
    record: true, // hamVCR records whatever it is tuned to
    recordOnly: false,
    localNode: '',
    kind: 'dv',
    dv: { mode: d.mode, short: DV_SHORT[d.mode] || d.mode, target: dvDescribe(d) },
  }));
  return [...(data.schedules || []), ...dv];
}

const dowOf = (dateStr) => new Date(`${dateStr}T12:00:00Z`).getUTCDay();

/**
 * @returns sorted [{ id, scheduleId, date, start, end, endDate, startAt, endAt, label, node, mode,
 *   record, recordOnly, public, net, state }]
 *   end/endAt are null when the schedule has no disconnect time (stays connected).
 */
function upcoming(schedules, nets, { tz, days = 7, now = new Date(), from = null, to = null, withSkipped = false } = {}) {
  // Normally today + the next days; with from/to (dates in `tz`), exactly that range and nothing dropped
  // for being over (the Coverage view looks at whole days).
  const range = Boolean(from && to);
  const today = range ? from : ctParts(tz, now).date;
  const last = range ? to : addDays(today, days - 1);
  const span = range ? Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 864e5) + 1 : days;
  const netById = new Map((nets || []).map((n) => [n.id, n]));
  const out = [];

  for (const s of schedules) {
    if (!s.enabled) continue;
    const net = s.netId ? netById.get(s.netId) : null;
    // Include yesterday so a session that started last night and is still running shows up.
    const dates = s.oneTime
      ? [s.date]
      : Array.from({ length: span + 1 }, (_, i) => addDays(today, i - 1)).filter((d) => s.days.includes(dowOf(d)));

    const skip = new Set(s.oneTime ? [] : s.skipDates || []);
    for (const date of dates) {
      if (date > last || (range && date < addDays(today, -1))) continue;
      // A date the schedule sits out: gone everywhere, except listed (marked) for the Coverage view's Undo.
      if (skip.has(date) && !withSkipped) continue;
      const startAt = zonedToUtc(date, s.connect, tz);
      let endDate = null;
      let endAt = null;
      if (s.disconnect) {
        endDate = toMin(s.disconnect) <= toMin(s.connect) ? addDays(date, 1) : date;
        endAt = zonedToUtc(endDate, s.disconnect, tz);
      }
      // Sessions without an end are treated as an hour long for "is it over" purposes.
      const effEnd = endAt || new Date(startAt.getTime() + (net?.duration || 60) * 60e3);
      if (!range && date < today && effEnd <= now) continue; // yesterday's, already over
      const state = now >= effEnd ? 'past' : now >= startAt ? 'live' : 'upcoming';
      out.push({
        id: `${s.id}:${date}`,
        scheduleId: s.id,
        date,
        start: s.connect,
        end: s.disconnect || null,
        endDate,
        startAt: startAt.toISOString(),
        endAt: endAt ? endAt.toISOString() : null,
        label: s.label,
        node: s.node,
        mode: s.mode,
        record: Boolean(s.record),
        recordOnly: Boolean(s.recordOnly),
        public: s.public !== false,
        net: net
          ? { id: net.id, name: net.name, category: net.category, netControl: net.netControl, hub: net.hub, website: net.website || '' }
          : null,
        state,
        localNode: s.localNode || '',
        oneTime: Boolean(s.oneTime),
        openEnd: !endAt,
        effEndAt: effEnd.toISOString(),
        ...(skip.has(date) ? { skipped: true } : {}),
        ...(s.kind === 'dv' ? { kind: 'dv', dv: s.dv } : {}),
      });
    }
  }
  return out.sort((a, b) => a.startAt.localeCompare(b.startAt));
}

/**
 * Directory nets (the Net Guide) as sessions between two dates: weekly nets on their days, monthly ones on
 * their dates. Imported nets keep their own time and zone in `origin` ("19:00 America/New_York"); they are
 * expanded in that zone so a daylight-saving change between now and then lands on the right hour.
 * @returns [{ netId, name, node, category, startAt, endAt }] overlapping [fromDate 00:00, toDate 24:00] in `tz`
 */
function netSessions(nets, { tz, from, to }) {
  const lo = zonedToUtc(from, '00:00', tz).getTime();
  const hi = zonedToUtc(addDays(to, 1), '00:00', tz).getTime();
  const out = [];
  for (const n of nets || []) {
    const [ot, oz] = String(n.origin || '').split(' ');
    const srcOk = /^\d\d:\d\d$/.test(ot || '') && oz && n.days?.length && !n.dates?.length;
    let zone = tz;
    let start = n.start;
    let days = n.days || [];
    if (srcOk) {
      // The local days were worked out from the source days; get those back by mapping one week.
      try {
        const srcDays = new Set();
        for (let i = 0; i < 7; i++) {
          const d = addDays(from, i);
          const at = zonedToUtc(d, n.start, tz);
          if (!days.includes(dowOf(d))) continue;
          srcDays.add(dowOf(ctParts(oz, at).date));
        }
        zone = oz;
        start = ot;
        days = [...srcDays];
      } catch {
        zone = tz;
      }
    }
    const dates = n.dates?.length ? n.dates.filter((d) => d >= addDays(from, -1) && d <= addDays(to, 1)) : null;
    const span = Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 864e5) + 3;
    const candidates = dates || Array.from({ length: span }, (_, i) => addDays(from, i - 1)).filter((d) => days.includes(dowOf(d)));
    for (const d of candidates) {
      const s = zonedToUtc(d, start, dates ? tz : zone).getTime();
      const e = s + (n.duration || 60) * 60e3;
      if (e <= lo || s >= hi) continue;
      out.push({ netId: n.id, name: n.name, node: n.node, category: n.category || 'general', source: n.source || 'local', startAt: new Date(s).toISOString(), endAt: new Date(e).toISOString() });
    }
  }
  return out.sort((a, b) => a.startAt.localeCompare(b.startAt));
}

/** Local midnight to the next local midnight in `tz`, for each date (23 or 25 hours on DST changes). */
function dayBounds(from, to, tz) {
  const out = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push({ date: d, startAt: zonedToUtc(d, '00:00', tz).toISOString(), endAt: zonedToUtc(addDays(d, 1), '00:00', tz).toISOString() });
  return out;
}

/** A schedule that puts audio on the main node: on, not on a recording node, not record-only. */
const carried = (s) => s.enabled !== false && !s.localNode && !s.recordOnly;

/**
 * Which carried schedules a new or changed schedule would run at the same time as, over the next `days`
 * days (1 minute or more). Empty when the draft itself isn't carried.
 * @returns [{ scheduleId, label, node, times, minutes, first: { date, start, end } }]
 */
function scheduleOverlaps(draft, schedules, nets, { tz, now = new Date(), days = 28 } = {}) {
  if (!carried(draft)) return [];
  const from = ctParts(tz, now).date;
  const to = addDays(from, days - 1);
  const mine = upcoming([{ ...draft, id: draft.id || 'new', enabled: true }], nets, { tz, from, to });
  const others = upcoming(schedules.filter((s) => carried(s) && s.id !== draft.id), nets, { tz, from, to });
  const nowMs = now.getTime();
  const hits = new Map();
  for (const a of mine) {
    const as = Date.parse(a.startAt);
    const ae = Date.parse(a.effEndAt);
    if (ae <= nowMs) continue;
    for (const b of others) {
      const ms = Math.min(ae, Date.parse(b.effEndAt)) - Math.max(as, Date.parse(b.startAt));
      if (ms < 60e3) continue;
      const h = hits.get(b.scheduleId) || { scheduleId: b.scheduleId, label: b.label, node: b.node, times: 0, minutes: 0, first: { date: b.date, start: b.start, end: b.end } };
      h.times++;
      h.minutes += Math.round(ms / 60e3);
      hits.set(b.scheduleId, h);
    }
  }
  return [...hits.values()];
}

module.exports = { upcoming, allSchedules, netSessions, dayBounds, scheduleOverlaps, carried };

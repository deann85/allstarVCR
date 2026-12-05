/**
 * Schedule coverage: is every minute of every day covered by a net on the node, where are the holes, where
 * do nets overlap, and which Net Guide nets could fill a hole. Pure functions on absolute instants (ms);
 * no Vue, so `node --test` can load this file (backend/test/coverage.test.js).
 *
 * Inputs come from GET /api/calendar?from=&to=&tz=&nets=1:
 *   days:        [{ date, startAt, endAt }]  local midnight to next local midnight (23/25 h on DST days)
 *   occurrences: schedule sessions [{ scheduleId, label, node, startAt, effEndAt, openEnd, localNode, recordOnly }]
 *   nets:        Net Guide sessions [{ netId, name, node, category, startAt, endAt }]
 */

export const MIN = 60e3;
const ms = (iso) => Date.parse(iso);

/** A session puts audio on the node: the main node, not record-only. */
export const isCarried = (o) => !o.localNode && !o.recordOnly;

/** Schedule sessions -> blocks with ms times. */
export function toBlocks(occurrences) {
  return (occurrences || []).map((o) => ({
    id: o.id || `${o.scheduleId}:${o.startAt}`,
    scheduleId: o.scheduleId,
    label: o.label || `Node ${o.node}`,
    node: o.node,
    s: ms(o.startAt),
    e: ms(o.effEndAt || o.endAt),
    openEnd: Boolean(o.openEnd),
    carried: isCarried(o),
    date: o.date || '', // the schedule's own day (node time), for skipping just this session
    oneTime: Boolean(o.oneTime),
    skipped: Boolean(o.skipped),
  }));
}

/** Greedy lanes: each block goes in the first lane whose last block ends at or before it starts. */
export function assignLanes(items) {
  const ends = [];
  for (const it of items) {
    let lane = ends.findIndex((end) => end <= it.cs);
    if (lane < 0) lane = ends.length;
    ends[lane] = it.ce;
    it.lane = lane;
  }
  return Math.max(1, ends.length);
}

/** Holes of `min` or more between [s0, e0) not covered by any block (blocks sorted by start). */
export function findGaps(blocks, s0, e0, min = MIN) {
  const gaps = [];
  let cursor = s0;
  for (const b of blocks) {
    if (b.cs - cursor >= min) gaps.push({ s: cursor, e: b.cs });
    cursor = Math.max(cursor, b.ce);
  }
  if (e0 - cursor >= min) gaps.push({ s: cursor, e: e0 });
  return gaps;
}

/**
 * Stretches of `min` or more where 2+ blocks run at once, with the names of the nets involved and `who`:
 * the sessions themselves ({ scheduleId, label, date, oneTime }), so one of them can be skipped.
 */
export function findOverlaps(blocks, min = MIN) {
  const edges = [];
  for (const b of blocks) {
    edges.push({ t: b.cs, d: 1, b });
    edges.push({ t: b.ce, d: -1, b });
  }
  edges.sort((x, y) => x.t - y.t || x.d - y.d); // on a tie, ends before starts
  const out = [];
  const open = new Set();
  let since = null;
  let names = new Set();
  let who = new Map();
  const note = (b) => who.set(b.id, { scheduleId: b.scheduleId, label: b.label, date: b.date, oneTime: b.oneTime });
  for (const ev of edges) {
    if (ev.d > 0) {
      open.add(ev.b);
      if (open.size >= 2) {
        if (since === null) {
          since = ev.t;
          names = new Set([...open].map((b) => b.label));
          who = new Map();
          open.forEach(note);
        } else {
          names.add(ev.b.label);
          note(ev.b);
        }
      }
    } else {
      open.delete(ev.b);
      if (open.size < 2 && since !== null) {
        if (ev.t - since >= min) out.push({ s: since, e: ev.t, names: [...names], who: [...who.values()] });
        since = null;
      }
    }
  }
  return out;
}

/** Merges intervals [{s, e}] into a sorted, non-overlapping list. */
export function merge(list) {
  const out = [];
  for (const x of [...list].sort((a, b) => a.s - b.s)) {
    const last = out[out.length - 1];
    if (last && x.s <= last.e) last.e = Math.max(last.e, x.e);
    else out.push({ s: x.s, e: x.e });
  }
  return out;
}

const overlapMs = (a, b) => Math.max(0, Math.min(a.e, b.e) - Math.max(a.s, b.s));

/**
 * One day's picture. `countAll`: blocks not carried on the node count toward coverage too.
 * @returns { date, s0, e0, items, lanes, gaps, overlaps, counted, uncovered }
 */
export function dayCoverage(day, blocks, { countAll = false, min = MIN } = {}) {
  const s0 = ms(day.startAt);
  const e0 = ms(day.endAt);
  const inDay = blocks.filter((b) => b.s < e0 && b.e > s0);
  const items = inDay
    .filter((b) => !b.skipped)
    .map((b) => ({ ...b, cs: Math.max(b.s, s0), ce: Math.min(b.e, e0), counts: countAll || b.carried }))
    .sort((a, b) => a.cs - b.cs || b.ce - a.ce);
  const lanes = assignLanes(items);
  const counted = items.filter((b) => b.counts);
  const gaps = findGaps(counted, s0, e0, min);
  return {
    date: day.date,
    s0,
    e0,
    items,
    lanes,
    gaps,
    overlaps: findOverlaps(counted, min),
    counted,
    uncovered: gaps.reduce((t, g) => t + (g.e - g.s), 0),
    skipped: inDay.filter((b) => b.skipped && b.s >= s0), // listed once, on the day they start
  };
}

/**
 * Net Guide sessions worth suggesting: not already scheduled (same net), and not the same node starting
 * within 30 minutes of a scheduled session.
 */
export function candidates(netSessions, schedules, occurrences) {
  const tuned = new Set((schedules || []).filter((s) => s.enabled && s.netId).map((s) => s.netId));
  const starts = (occurrences || []).map((o) => ({ node: String(o.node), s: ms(o.startAt) }));
  return (netSessions || [])
    .filter((n) => !tuned.has(n.netId))
    .map((n) => ({ ...n, s: ms(n.startAt), e: ms(n.endAt) }))
    .filter((n) => !starts.some((o) => o.node === String(n.node) && Math.abs(o.s - n.s) < 30 * MIN));
}

/**
 * The candidates that overlap a gap. fill = minutes of the gap covered, clash = minutes over already
 * covered time (with the names of those nets). Non-clashing first, then most fill, least clash, name.
 */
export function suggestFor(gap, cands, counted) {
  const covered = merge(counted.map((b) => ({ s: b.cs, e: b.ce })));
  return cands
    .filter((c) => c.s < gap.e && c.e > gap.s)
    .map((c) => {
      const clash = covered.reduce((t, iv) => t + overlapMs(c, iv), 0);
      return {
        ...c,
        fill: Math.round(overlapMs(c, gap) / MIN),
        clash: Math.round(clash / MIN),
        clashWith: [...new Set(counted.filter((b) => overlapMs(c, { s: b.cs, e: b.ce }) >= MIN).map((b) => b.label))],
      };
    })
    .filter((c) => c.fill > 0)
    .sort((a, b) => (a.clash > 0) - (b.clash > 0) || b.fill - a.fill || a.clash - b.clash || a.name.localeCompare(b.name));
}

/** "N of M days have gaps · Xh Ym with no net" (or every day covered). */
export function summarize(days) {
  const withGaps = days.filter((d) => d.gaps.length).length;
  const total = days.reduce((t, d) => t + d.uncovered, 0);
  return { withGaps, days: days.length, uncovered: total, covered: days.length - withGaps, overlaps: days.reduce((t, d) => t + d.overlaps.length, 0) };
}

export function fmtSpan(msLen) {
  const m = Math.round(msLen / MIN);
  const h = Math.floor(m / 60);
  return h ? `${h}h${m % 60 ? ` ${m % 60}m` : ''}` : `${m}m`;
}

// ---------------------------------------------------------------- time display in a chosen zone

const fmts = new Map();
/** Wall-clock parts of instant `t` in zone `tz`: { date, dow, h, mi }. */
export function partsIn(tz, t) {
  if (!fmts.has(tz)) {
    fmts.set(tz, new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }));
  }
  const p = Object.fromEntries(fmts.get(tz).formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  const date = `${p.year}-${p.month}-${p.day}`;
  return { date, dow: new Date(`${date}T12:00:00Z`).getUTCDay(), h: Number(p.hour) % 24, mi: Number(p.minute) };
}

const pad = (n) => String(n).padStart(2, '0');
/** "HH:MM" of `t` in `tz`; the very end of a day shows as 24:00, not 00:00. */
export function hhmm(tz, t, dayEnd = null) {
  if (dayEnd !== null && t >= dayEnd) return '24:00';
  const p = partsIn(tz, t);
  return `${pad(p.h)}:${pad(p.mi)}`;
}

/**
 * A new weekly schedule for a gap, in the node's zone (schedules are always kept in it): the weekday and
 * time the gap starts, lasting the gap's length clamped to 5-720 minutes.
 */
export function gapPrefill(gap, nodeTz) {
  const p = partsIn(nodeTz, gap.s);
  const len = Math.min(720, Math.max(5, Math.round((gap.e - gap.s) / MIN)));
  const end = (p.h * 60 + p.mi + len) % 1440;
  return { days: [p.dow], connect: `${pad(p.h)}:${pad(p.mi)}`, disconnect: `${pad(Math.floor(end / 60))}:${pad(end % 60)}`, minutes: len };
}

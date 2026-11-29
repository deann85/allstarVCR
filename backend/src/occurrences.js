'use strict';
/**
 * Expands schedules into concrete sessions ("occurrences") over the next N days, in Central Time.
 * Used by the Calendar page and the public widget.
 */
const { ctParts, zonedToUtc } = require('./time');
const { toMin, addDays } = require('./schedule-utils');

const dowOf = (dateStr) => new Date(`${dateStr}T12:00:00Z`).getUTCDay();

/**
 * @returns sorted [{ id, scheduleId, date, start, end, endDate, startAt, endAt, label, node, mode,
 *   record, recordOnly, public, net, state }]
 *   end/endAt are null when the schedule has no disconnect time (stays connected).
 */
function upcoming(schedules, nets, { tz, days = 7, now = new Date() } = {}) {
  const today = ctParts(tz, now).date;
  const last = addDays(today, days - 1);
  const netById = new Map((nets || []).map((n) => [n.id, n]));
  const out = [];

  for (const s of schedules) {
    if (!s.enabled) continue;
    const net = s.netId ? netById.get(s.netId) : null;
    // Include yesterday so a session that started last night and is still running shows up.
    const dates = s.oneTime
      ? [s.date]
      : Array.from({ length: days + 1 }, (_, i) => addDays(today, i - 1)).filter((d) => s.days.includes(dowOf(d)));

    for (const date of dates) {
      if (date > last) continue;
      const startAt = zonedToUtc(date, s.connect, tz);
      let endDate = null;
      let endAt = null;
      if (s.disconnect) {
        endDate = toMin(s.disconnect) <= toMin(s.connect) ? addDays(date, 1) : date;
        endAt = zonedToUtc(endDate, s.disconnect, tz);
      }
      // Sessions without an end are treated as an hour long for "is it over" purposes.
      const effEnd = endAt || new Date(startAt.getTime() + (net?.duration || 60) * 60e3);
      if (date < today && effEnd <= now) continue; // yesterday's, already over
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
      });
    }
  }
  return out.sort((a, b) => a.startAt.localeCompare(b.startAt));
}

module.exports = { upcoming };

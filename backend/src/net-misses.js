'use strict';
/**
 * Empty nets: a scheduled recording with almost no sound (a few kerchunks, a hub ID, no net) is
 * discarded instead of kept, and the schedule counts it as a miss. A schedule that misses several
 * times in a row is flagged on the Scheduler page: the net may have moved, changed node or ended.
 *
 * Misses are kept on the schedule (not the Net Guide entry): the schedule is what links and records,
 * and Net Guide entries can be replaced wholesale by a QSO One import.
 *   missStreak   misses in a row (0 after a net is heard, after Dismiss, or when the schedule's node or times change)
 *   missTotal    misses ever
 *   lastMissAt   when the last miss was recorded
 *   lastMissOcc  which occurrence (date the schedule connected, node time) it was: one miss per occurrence
 *   lastHeardAt  when a recording of this schedule was last kept
 */

/** Which occurrence of its schedule a recording belongs to: the date (node time) the schedule connected. */
function occurrenceOf(rec, tz) {
  if (rec.occurrence) return rec.occurrence;
  const { ctParts } = require('./time');
  return ctParts(tz, new Date(rec.startedAt || Date.now())).date;
}

/**
 * The seconds of sound a finished recording needs to be kept.
 *   0                      the check is off (setting 0), or a person started the recording
 *   min(setting, 30)       another recording of the same occurrence was kept: this is the end of a real net
 *   setting                otherwise
 */
function soundBar(rec, recordings, setting, tz) {
  if (!setting || rec.source !== 'schedule' || !rec.scheduleId) return 0;
  return keptSibling(rec, recordings, tz) ? Math.min(setting, 30) : setting;
}

/** Another recording of the same schedule occurrence that was kept. */
function keptSibling(rec, recordings, tz) {
  const occ = occurrenceOf(rec, tz);
  return recordings.some(
    (r) => r !== rec && r.id !== rec.id && r.status === 'ready' && r.scheduleId === rec.scheduleId && r.source === 'schedule' && occurrenceOf(r, tz) === occ
  );
}

/** A scheduled recording was kept: the net was heard. */
function noteHeard(schedules, rec, now = new Date()) {
  const s = rec.scheduleId && schedules.find((x) => x.id === rec.scheduleId);
  if (!s) return false;
  s.missStreak = 0;
  s.lastHeardAt = now.toISOString();
  return true;
}

/**
 * A scheduled recording was discarded. Counts once per occurrence, and not at all when another
 * recording of the same occurrence was kept (that one was only the tail of a real net).
 */
function noteMiss(schedules, rec, recordings, tz, now = new Date()) {
  const s = rec.scheduleId && schedules.find((x) => x.id === rec.scheduleId);
  if (!s) return false;
  if (keptSibling(rec, recordings, tz)) return false;
  const occ = occurrenceOf(rec, tz);
  if (s.lastMissOcc === occ) return false;
  s.missStreak = (s.missStreak || 0) + 1;
  s.missTotal = (s.missTotal || 0) + 1;
  s.lastMissAt = now.toISOString();
  s.lastMissOcc = occ;
  return true;
}

/** Changing a schedule's node or times counts as a replacement: its streak starts again. */
function resetOnEdit(prev, next) {
  const key = (s) => JSON.stringify([s.node, s.connect, s.disconnect, s.oneTime, s.date, s.days]);
  if (key(prev) !== key(next) && next.missStreak) next.missStreak = 0;
}

/** The miss fields of a schedule, plus `flagged` (missStreak at or over flagAfterMisses). */
function view(s, flagAfterMisses) {
  return {
    ...s,
    missStreak: s.missStreak || 0,
    missTotal: s.missTotal || 0,
    lastMissAt: s.lastMissAt || null,
    lastHeardAt: s.lastHeardAt || null,
    flagged: (s.missStreak || 0) >= flagAfterMisses,
  };
}

module.exports = { occurrenceOf, soundBar, keptSibling, noteHeard, noteMiss, resetOnEdit, view };

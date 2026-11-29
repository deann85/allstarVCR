'use strict';
/**
 * Announcement schedules: play a library announcement at set times.
 *
 * Shape (db.json announceSchedules[]):
 *   { id, label, announcementId, localNode: '' (main node) | a local node number,
 *     mode: 'local' | 'global', time: 'HH:MM', repeatEvery: 0 | minutes, repeatUntil: 'HH:MM',
 *     oneTime, date: 'YYYY-MM-DD', days: [0..6], enabled }
 *
 * With repeatEvery, it plays at `time` and every repeatEvery minutes after it, up to and including
 * repeatUntil, on the same day (station IDs every 10 minutes through a net, for example).
 *
 * Kept apart from connect schedules: they have no target node, and the public widget, calendar
 * and Net Guide only deal with connections.
 */
const v = require('./validate');
const { toMin, fromMin } = require('./schedule-utils');

const REPEAT_MIN = 5;
const REPEAT_MAX = 720;

/** Every play time of one day, in minutes after midnight. */
function playTimes(s) {
  const start = toMin(s.time);
  if (!s.repeatEvery) return [start];
  const end = toMin(s.repeatUntil);
  const out = [];
  for (let t = start; t <= end; t += s.repeatEvery) out.push(t);
  return out;
}

/** node-cron expressions: one per hour that has plays in it (minutes listed). */
function cronExprs(s) {
  const byHour = new Map();
  for (const t of playTimes(s)) {
    const h = Math.floor(t / 60);
    if (!byHour.has(h)) byHour.set(h, []);
    byHour.get(h).push(t % 60);
  }
  let dom = '*';
  let month = '*';
  let dows = '*';
  if (s.oneTime) {
    const [, mo, d] = s.date.split('-').map(Number);
    dom = d;
    month = mo;
  } else {
    const u = [...new Set(s.days)].sort((a, b) => a - b);
    dows = u.length === 7 ? '*' : u.join(',');
  }
  return [...byHour].map(([h, mins]) => `${mins.join(',')} ${h} ${dom} ${month} ${dows}`);
}

/** CT stamp ('YYYY-MM-DD HH:MM') of a one-time schedule's last play. */
function lastPlayStamp(s) {
  const t = playTimes(s);
  return `${s.date} ${fromMin(t[t.length - 1])}`;
}

/**
 * Validates a schedule from the API. isLocal(node): one of this station's nodes; main: the main
 * node; hasAnnouncement(id).
 */
function sanitize(b, { isLocal, main, hasAnnouncement }) {
  const announcementId = String(b.announcementId ?? '');
  if (!hasAnnouncement(announcementId)) throw new v.HttpError(400, 'Pick an announcement from the library');
  const want = String(b.localNode ?? '');
  const localNode = !want || want === String(main) ? '' : want;
  if (localNode && !isLocal(localNode)) throw new v.HttpError(400, `Node ${localNode} is not one of this station's nodes`);
  const oneTime = Boolean(b.oneTime);
  const time = v.time(b.time, 'play time');
  const repeatEvery = b.repeatEvery ? v.int(Number(b.repeatEvery), REPEAT_MIN, REPEAT_MAX, 'Repeat every (minutes)') : 0;
  const repeatUntil = repeatEvery ? v.time(b.repeatUntil, 'repeat-until time') : '';
  if (repeatEvery && toMin(repeatUntil) <= toMin(time)) throw new v.HttpError(400, 'The repeat-until time must be later the same day than the first play');
  return {
    label: v.text(b.label, 60),
    announcementId,
    localNode,
    mode: b.mode === 'global' ? 'global' : 'local',
    time,
    repeatEvery,
    repeatUntil,
    oneTime,
    date: oneTime ? v.date(b.date) : '',
    days: oneTime ? [] : v.days(b.days),
    enabled: b.enabled !== false,
  };
}

/** "every 10 min until 21:00" style summary (used in history messages). */
const describe = (s) => (s.repeatEvery ? `${s.time}, every ${s.repeatEvery} min until ${s.repeatUntil}` : s.time);

module.exports = { playTimes, cronExprs, lastPlayStamp, sanitize, describe, REPEAT_MIN, REPEAT_MAX };

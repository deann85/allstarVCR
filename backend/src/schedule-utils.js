'use strict';
/**
 * Turns a schedule item into concrete fire times ("steps") for the node-cron scheduler.
 *
 * Schedule shape:
 *   { node, mode: 'transceive'|'monitor', connect: 'HH:MM', disconnect: 'HH:MM'|'',
 *     oneTime: bool, date: 'YYYY-MM-DD' (oneTime), days: [0..6] (0 = Sunday), enabled }
 *
 * A disconnect time at or before the connect time means "the next day".
 */
const { pad } = require('./time');

const toMin = (t) => {
  const [h, m] = t.split(':').map(Number);
  return h * 60 + m;
};
const hm = (t) => {
  const [h, m] = t.split(':').map(Number);
  return { h, m };
};

function addDays(dateStr, n) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

const crossesMidnight = (s) => Boolean(s.disconnect) && toMin(s.disconnect) <= toMin(s.connect);
const normDays = (days) => {
  const u = [...new Set(days)].sort((a, b) => a - b);
  return u.length === 7 ? '*' : u;
};

function planFor(s) {
  const c = hm(s.connect);
  const steps = [];
  if (s.oneTime) {
    const [, mo, d] = s.date.split('-').map(Number);
    steps.push({ action: 'connect', minute: c.m, hour: c.h, dom: d, month: mo, dows: '*', date: s.date });
    if (s.disconnect) {
      const x = hm(s.disconnect);
      const dd = crossesMidnight(s) ? addDays(s.date, 1) : s.date;
      const [, mo2, d2] = dd.split('-').map(Number);
      steps.push({ action: 'disconnect', minute: x.m, hour: x.h, dom: d2, month: mo2, dows: '*', date: dd });
    }
  } else {
    steps.push({ action: 'connect', minute: c.m, hour: c.h, dom: '*', month: '*', dows: normDays(s.days) });
    if (s.disconnect) {
      const x = hm(s.disconnect);
      const days = crossesMidnight(s) ? s.days.map((d) => (d + 1) % 7) : s.days;
      steps.push({ action: 'disconnect', minute: x.m, hour: x.h, dom: '*', month: '*', dows: normDays(days) });
    }
  }
  return steps;
}

/**
 * The step `mins` minutes before a connect step (used to drop earlier scheduled links ahead of it).
 * Wraps across midnight: weekly days shift back one, one-time dates move to the previous day.
 */
function preStep(step, mins = 1) {
  let t = step.hour * 60 + step.minute - mins;
  const back = t < 0;
  if (back) t += 1440;
  const out = { ...step, action: 'predrop', hour: Math.floor(t / 60), minute: t % 60 };
  if (!back) return out;
  if (step.date) {
    const dd = addDays(step.date, -1);
    const [, mo, d] = dd.split('-').map(Number);
    return { ...out, date: dd, dom: d, month: mo };
  }
  return { ...out, dows: step.dows === '*' ? '*' : [...new Set(step.dows.map((d) => (d + 6) % 7))].sort((a, b) => a - b) };
}

/**
 * The date (node time) of the session a timer belongs to, for skipDates: the connect day. A disconnect
 * after midnight belongs to the day before; a pre-drop that wrapped back before midnight to the day after.
 */
function sessionDate(s, action, today, lead = 0) {
  if (action === 'disconnect' && crossesMidnight(s)) return addDays(today, -1);
  if (action === 'predrop' && toMin(s.connect) - lead < 0) return addDays(today, 1);
  return today;
}
const skipsToday = (s, action, today, lead = 0) => !s.oneTime && (s.skipDates || []).includes(sessionDate(s, action, today, lead));

/** node-cron expression (supports comma lists in the day-of-week field). */
const cronExpr = (st) => `${st.minute} ${st.hour} ${st.dom} ${st.month} ${st.dows === '*' ? '*' : st.dows.join(',')}`;

/** CT stamp of the last action of a one-time schedule, for expiry checks. */
function finalFireStamp(s) {
  const steps = planFor(s);
  const last = steps[steps.length - 1];
  return `${last.date} ${pad(last.hour)}:${pad(last.minute)}`;
}

const fromMin = (m) => {
  m = ((Math.round(m) % 1440) + 1440) % 1440;
  return `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
};

/**
 * Connect/disconnect times and days for a weekly Auto-Tune schedule created from a net,
 * connecting `lead` minutes early. Mirrors NetDetails.vue so re-tuning after a net's
 * time changes gives the same result as creating the schedule fresh.
 */
function scheduleTimesFromNet(net, lead = 0, withDisconnect = true) {
  let c = toMin(net.start) - lead;
  let shift = 0;
  if (c < 0) {
    c += 1440;
    shift = -1;
  }
  return {
    connect: fromMin(c),
    disconnect: withDisconnect ? fromMin(toMin(net.start) + net.duration) : '',
    days: [...new Set(net.days.map((d) => (d + 7 + shift) % 7))].sort((a, b) => a - b),
  };
}

module.exports = { toMin, fromMin, addDays, crossesMidnight, planFor, preStep, cronExpr, finalFireStamp, scheduleTimesFromNet, sessionDate, skipsToday };

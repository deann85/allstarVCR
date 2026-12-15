'use strict';
/**
 * Digital voice schedules (Scheduler -> Digital voice): at set times, point hamVCR (the add-on in
 * Settings -> Add-ons) at a DMR talkgroup, System Fusion room, P25 or NXDN reflector, D-STAR reflector
 * module, or M17 module,
 * and back to hamVCR's own setting at the end. hamVCR records whatever it is tuned to.
 *
 * Shape (db.json dvSchedules[]):
 *   { id, label, mode: 'DMR' | 'YSF' | 'P25' | 'NXDN' | 'DSTAR' | 'M17', tg, room, reflector, host, port, module,
 *     connect: 'HH:MM' (start), disconnect: 'HH:MM' (end, required), oneTime, date, days: [0..6],
 *     skipDates, enabled }
 *
 * Kept apart from AllStar schedules for running (there is no node to link) and for the overlap
 * check and Net Guide; but the Calendar, the public widget and the TV station's guide show both
 * (occurrences.allSchedules), unless `public` is false. The timing (planFor, cronExpr) is the same.
 */
const v = require('./validate');
const { toMin } = require('./schedule-utils');

const MODES = ['DMR', 'YSF', 'P25', 'NXDN', 'DSTAR', 'M17'];
const HOST_RE = /^[A-Za-z0-9]([A-Za-z0-9.-]{0,252})$/;

function sanitize(b) {
  const mode = String(b.mode || '').toUpperCase();
  if (!MODES.includes(mode)) throw new v.HttpError(400, 'Pick DMR, System Fusion, P25, NXDN, D-STAR or M17');
  const oneTime = Boolean(b.oneTime);
  const out = {
    label: '',
    mode,
    connect: v.time(b.connect, 'start time'),
    disconnect: v.time(b.disconnect, 'end time'),
    oneTime,
    date: oneTime ? v.date(b.date) : '',
    days: oneTime ? [] : v.days(b.days),
    skipDates: oneTime ? [] : [...new Set((Array.isArray(b.skipDates) ? b.skipDates : []).filter((d) => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d)))].sort().slice(-100),
    enabled: b.enabled !== false,
    public: b.public !== false, // on the public widget and the TV station's guide
  };
  if (out.connect === out.disconnect) throw new v.HttpError(400, 'The end time must differ from the start time');
  if (mode === 'DMR') out.tg = v.int(b.tg, 1, 99999999, 'Talkgroup');
  if (mode === 'YSF') {
    out.room = String(b.room ?? '').trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9 _.-]{0,15}$/.test(out.room)) throw new v.HttpError(400, 'Fusion room: its name as listed, e.g. US-America-Link');
  }
  if (mode === 'P25' || mode === 'NXDN') out.reflector = v.int(b.reflector, 1, 65535, `${mode} reflector`);
  if (mode === 'DSTAR') {
    out.reflector = String(b.reflector ?? '').trim().toUpperCase();
    if (!/^(REF|XRF|DCS|XLX)\d{3}$/.test(out.reflector)) throw new v.HttpError(400, 'D-STAR reflector: REF, XRF, DCS or XLX and three digits, e.g. XLX307');
    out.module = String(b.module ?? '').trim().toUpperCase();
    if (!/^[A-Z]$/.test(out.module)) throw new v.HttpError(400, 'D-STAR module: one letter A-Z');
  }
  if (mode === 'M17') {
    out.host = String(b.host ?? '').trim();
    if (!HOST_RE.test(out.host)) throw new v.HttpError(400, 'M17 reflector address, e.g. m17.example.net');
    out.port = b.port === undefined || b.port === '' ? 17000 : v.int(b.port, 1, 65535, 'M17 port');
    out.module = String(b.module ?? '').trim().toUpperCase();
    if (!/^[A-Z]$/.test(out.module)) throw new v.HttpError(400, 'M17 module: one letter A-Z');
  }
  out.label = v.text(b.label, 60) || describe(out);
  return out;
}

/** "DMR talkgroup 31665", "Fusion room US-America-Link", ... */
function describe(s) {
  if (s.mode === 'DMR') return `DMR talkgroup ${s.tg}`;
  if (s.mode === 'YSF') return `Fusion room ${s.room}`;
  if (s.mode === 'P25') return `P25 reflector ${s.reflector}`;
  if (s.mode === 'NXDN') return `NXDN reflector ${s.reflector}`;
  if (s.mode === 'DSTAR') return `D-STAR ${s.reflector} ${s.module}`;
  if (s.mode === 'M17') return `M17 ${s.host} module ${s.module}`;
  return s.mode;
}

/** Minutes from start to end (across midnight too). */
function minutes(s) {
  return (toMin(s.disconnect) - toMin(s.connect) + 1440) % 1440 || 1440;
}

/** The request body for hamVCR's POST /api/tune. `extra`: minutes past the end it may stay (safety). */
function tuneBody(s, { extra = 5, from = null } = {}) {
  // A manual "Start now" late in the slot still ends at the scheduled end time.
  let mins = minutes(s);
  if (from !== null) mins = (toMin(s.disconnect) - from + 1440) % 1440 || 1440;
  const body = { id: s.id, label: s.label, mode: s.mode, minutes: Math.min(1440, mins + extra), by: 'allstarVCR' };
  for (const k of ['tg', 'room', 'reflector', 'host', 'port', 'module']) if (s[k] !== undefined) body[k] = s[k];
  return body;
}

module.exports = { MODES, sanitize, describe, minutes, tuneBody };

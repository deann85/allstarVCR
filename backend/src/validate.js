'use strict';
/**
 * Input validation. Everything that ends up in an AMI command or in rpt.conf passes
 * through here, so the rules are deliberately strict (digits only for nodes, a fixed
 * DTMF alphabet, no control characters anywhere).
 */

class HttpError extends Error {
  /** `data`: extra fields sent with the error (e.g. { bridge } for a connect that needs confirming). */
  constructor(status, message, data = null) {
    super(message);
    this.status = status;
    this.data = data;
  }
}
const bad = (msg) => new HttpError(400, msg);

const CATEGORIES = ['general', 'emergency', 'technical', 'traffic', 'social', 'weather', 'swap', 'other'];

function node(v, field = 'node') {
  const s = String(v ?? '').trim();
  if (!/^\d{3,7}$/.test(s)) throw bad(`Invalid ${field} number "${s}" (expected 3-7 digits)`);
  return s;
}

function time(v, field = 'time') {
  const s = String(v ?? '').trim();
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(s)) throw bad(`Invalid ${field} "${s}" (expected HH:MM, 24-hour)`);
  return s;
}

function date(v, field = 'date') {
  const s = String(v ?? '').trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) throw bad(`Invalid ${field} "${s}" (expected YYYY-MM-DD)`);
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  if (d.toISOString().slice(0, 10) !== s) throw bad(`Invalid ${field} "${s}"`);
  return s;
}

function days(v, required = true) {
  const arr = Array.isArray(v) ? v : [];
  const out = [...new Set(arr.map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n <= 6))].sort((a, b) => a - b);
  if (required && !out.length) throw bad('Select at least one day of the week');
  return out;
}

function text(v, max = 80, required = false, field = 'text') {
  // eslint-disable-next-line no-control-regex
  const s = String(v ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max);
  if (required && !s) throw bad(`${field} is required`);
  return s;
}

function int(v, min, max, field = 'value') {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw bad(`${field} must be a whole number between ${min} and ${max}`);
  return n;
}

module.exports = { HttpError, CATEGORIES, node, time, date, days, text, int };

'use strict';
/**
 * Speakerphone profiles (Settings › Speakerphone & PTT; frontend/src/lib/ptt-profiles.js), kept on the node
 * in store.data.pttProfiles so every computer that opens this dashboard sees the same speakerphones (and a
 * backup carries them). Each profile: its name, the PTT button pairing learned, the talk mode, the speaker and
 * microphone (by name; the browser's own device ids only work in the browser that chose them), and per
 * computer the serial port its button came in on ("ports", keyed by a random id each browser makes).
 * Which profile is in use is each computer's own choice and stays in that browser.
 *
 * clean() takes whatever a browser sent and keeps only what is expected, small and well-formed.
 */
const MAX_PROFILES = 30;
const MAX_PORTS = 20;
const KINDS = ['key', 'media', 'hid', 'serial'];

const str = (v, max) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, max) : '');
const num = (v) => (Number.isFinite(v) ? v : undefined);
const id = (v) => (typeof v === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(v) ? v : '');

function button(b) {
  if (!b || typeof b !== 'object' || !KINDS.includes(b.kind) || !str(b.id, 200)) return null;
  const out = { kind: b.kind, id: str(b.id, 200), label: str(b.label, 120), mode: b.mode === 'toggle' ? 'toggle' : 'hold' };
  for (const k of ['code', 'key', 'action', 'product', 'downMsg', 'upMsg']) if (typeof b[k] === 'string') out[k] = str(b[k], 120);
  for (const k of ['vendorId', 'productId', 'reportId', 'byte', 'mask', 'on']) if (num(b[k]) !== undefined) out[k] = b[k];
  for (const k of ['released', 'tap']) if (typeof b[k] === 'boolean') out[k] = b[k];
  return out;
}
const device = (d) => ({ id: str(d?.id, 200), label: str(d?.label, 120) });
function info(i) {
  const out = {};
  if (!i || typeof i !== 'object') return out;
  for (const k of ['usbVendorId', 'usbProductId']) if (Number.isInteger(i[k])) out[k] = i[k];
  if (typeof i.bluetoothServiceClassId === 'string') out.bluetoothServiceClassId = str(i.bluetoothServiceClassId, 60);
  return out;
}
function ports(p) {
  const out = {};
  if (!p || typeof p !== 'object') return out;
  for (const [k, v] of Object.entries(p).slice(0, MAX_PORTS)) {
    if (id(k) && Number.isInteger(v?.index) && v.index >= 0 && v.index < 100) out[k] = { index: v.index, info: info(v.info) };
  }
  return out;
}

/** The list a browser sent, cleaned. Throws on something that isn't a list at all. */
function clean(list) {
  if (!Array.isArray(list)) {
    const e = new Error('list must be a list of speakerphones');
    e.status = 400;
    throw e;
  }
  const seen = new Set();
  const out = [];
  for (const p of list) {
    const b = button(p?.button);
    const pid = id(p?.id);
    if (!b || !pid || seen.has(pid)) continue;
    seen.add(pid);
    out.push({
      id: pid,
      name: str(p.name, 40).replace(/\s+/g, ' ').trim() || b.label || 'Speakerphone',
      button: b,
      output: device(p.output),
      input: device(p.input),
      ports: ports(p.ports),
      saved: num(p.saved) || Date.now(),
    });
    if (out.length >= MAX_PROFILES) break;
  }
  return out;
}

module.exports = { clean, MAX_PROFILES };

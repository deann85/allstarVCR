'use strict';
/**
 * Decides whether a connection arrived on a private address of this host. Used to keep the
 * dashboard off public interfaces (e.g. a 44Net address over WireGuard, or a global IPv6 address)
 * even when it listens on 0.0.0.0. The separate public widget listener doesn't use this.
 */

function isPrivateAddress(addr) {
  let a = String(addr || '').toLowerCase();
  if (a.startsWith('::ffff:')) a = a.slice(7); // IPv4-mapped IPv6
  if (a === '::1' || a.startsWith('127.')) return true; // loopback
  if (/^10\./.test(a) || /^192\.168\./.test(a) || /^172\.(1[6-9]|2\d|3[01])\./.test(a)) return true; // RFC 1918
  if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(a)) return true; // 100.64/10: CGNAT / VPN overlays (Twingate, Tailscale)
  if (/^169\.254\./.test(a)) return true; // IPv4 link-local
  if (/^f[cd][0-9a-f]{2}:/.test(a) || /^fe[89ab][0-9a-f]:/.test(a)) return true; // IPv6 ULA / link-local
  return false;
}

const v4 = (a) => {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(a || '').replace(/^::ffff:/i, ''));
  if (!m || m.slice(1).some((x) => +x > 255)) return null;
  return ((+m[1] << 24) >>> 0) + (+m[2] << 16) + (+m[3] << 8) + +m[4];
};

/** Parses "1.2.3.4, 5.6.7.0/24, 2001:db8::1" into a matcher for remote addresses. */
function parseAllowList(spec) {
  const rules = String(spec || '')
    .split(/[\s,]+/)
    .filter(Boolean)
    .map((entry) => {
      const [ip, bitsStr] = entry.split('/');
      const n = v4(ip);
      if (n !== null) {
        const bits = bitsStr === undefined ? 32 : Number(bitsStr);
        if (!Number.isInteger(bits) || bits < 0 || bits > 32) throw new Error(`Bad DASHBOARD_ALLOW_IPS entry "${entry}"`);
        const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
        return (a) => {
          const x = v4(a);
          return x !== null && (x & mask) >>> 0 === (n & mask) >>> 0;
        };
      }
      if (ip.includes(':') && bitsStr === undefined) return (a) => String(a || '').toLowerCase() === ip.toLowerCase();
      throw new Error(`Bad DASHBOARD_ALLOW_IPS entry "${entry}" (use an IPv4 address/CIDR or an exact IPv6 address)`);
    });
  return (addr) => rules.some((r) => r(addr));
}

module.exports = { isPrivateAddress, parseAllowList };

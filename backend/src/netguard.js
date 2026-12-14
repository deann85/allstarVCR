'use strict';
const net = require('net');
const os = require('os');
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

// Interfaces whose subnet is shared with people outside the home: VPNs and tunnels such as 44Net.
const SHARED_IFACE = /^(wg|tun|tap|ppp|tailscale|zt|ipsec|gre|sit)/i;

/**
 * True when `remote` is a neighbour on the same home network as `local`, reached over IPv6. Phones and
 * PCs on Wi-Fi often get global IPv6 addresses from the router (no private address at either end), so
 * isPrivateAddress alone turned them away. The remote must be in the IPv6 subnet (/64 or narrower) of
 * the local address, on a real network card. IPv4 is left to isPrivateAddress: a public IPv4 subnet
 * (a hosting company's /24) is shared with strangers.
 */
function onHomeSubnet(local, remote, interfaces = os.networkInterfaces()) {
  const strip = (a) => String(a || '').split('%')[0].toLowerCase();
  const l = strip(local);
  const r = strip(remote);
  if (net.isIPv6(l) !== true || net.isIPv6(r) !== true || l.startsWith('::ffff:') || r.startsWith('::ffff:')) return false;
  for (const [name, addrs] of Object.entries(interfaces || {})) {
    if (SHARED_IFACE.test(name)) continue;
    const mine = (addrs || []).find((x) => !x.internal && (x.family === 'IPv6' || x.family === 6) && strip(x.address) === l);
    if (!mine) continue;
    const prefix = Number(String(mine.cidr || '').split('/')[1]);
    const subnet = new net.BlockList();
    subnet.addSubnet(l, Number.isInteger(prefix) && prefix >= 64 && prefix <= 128 ? prefix : 64, 'ipv6');
    return subnet.check(r, 'ipv6');
  }
  return false;
}

/** The browser is on the home network: a private address, or an IPv6 neighbour (onHomeSubnet). */
function fromHomeNetwork(socket, interfaces) {
  return isPrivateAddress(socket.remoteAddress) || onHomeSubnet(socket.localAddress, socket.remoteAddress, interfaces);
}

module.exports = { isPrivateAddress, parseAllowList, onHomeSubnet, fromHomeNetwork };

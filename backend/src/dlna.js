'use strict';
/**
 * Smart TVs without Chromecast built in (Samsung, LG, Sony, Philips, Panasonic, Hisense and others) usually
 * answer as a DLNA / UPnP "media renderer": they play a video address another device on the home network
 * hands them. This finds them (SSDP, the UPnP search) and tells one to play the TV stream (AVTransport:
 * SetAVTransportURI + Play). Nothing is installed on the TV. Used by cast.js next to the Chromecast way.
 *
 * Only devices on private addresses are asked, and a device's description is only fetched from the address
 * that answered the search, so a forged answer can't point the node at some other machine.
 */
const dgram = require('dgram');

const AVT = 'urn:schemas-upnp-org:service:AVTransport:1';
const SSDP_ADDR = '239.255.255.250';
const SSDP_PORT = 1900;
const MAX_XML = 256 * 1024;

const isPrivate = (ip) => /^(10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(String(ip));
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const unesc = (s) => String(s).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
const tag = (xml, name) => {
  const m = new RegExp(`<(?:[\\w-]+:)?${name}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[\\w-]+:)?${name}>`, 'i').exec(xml);
  return m ? unesc(m[1].trim()) : '';
};

/** One SSDP answer -> { location, st, usn } (header names in any letter case). */
function parseSsdp(text) {
  const h = {};
  for (const line of String(text).split(/\r?\n/).slice(1)) {
    const i = line.indexOf(':');
    if (i > 0) h[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
  }
  return { location: h.location || '', st: h.st || '', usn: h.usn || '' };
}

/** A device description (XML) -> { name, model, control } or null when it has no AVTransport to play on. */
function parseDescription(xml, location) {
  const services = String(xml).match(/<service>[\s\S]*?<\/service>/gi) || [];
  const svc = services.find((s) => /AVTransport:\d/i.test(tag(s, 'serviceType')));
  if (!svc) return null;
  const path = tag(svc, 'controlURL');
  if (!path) return null;
  let control;
  try {
    const base = tag(xml, 'URLBase') || location;
    control = new URL(path, base);
    // the control address must be on the device that answered, whatever its description claims
    if (control.hostname !== new URL(location).hostname) return null;
  } catch {
    return null;
  }
  const maker = tag(xml, 'manufacturer');
  const model = tag(xml, 'modelName');
  return {
    id: tag(xml, 'UDN') || control.host,
    name: (tag(xml, 'friendlyName') || model || control.hostname).slice(0, 60),
    model: [maker, model].filter(Boolean).join(' ').slice(0, 60),
    control: control.href,
  };
}

async function fetchText(url, { timeout = 2500, fetch = globalThis.fetch, ...init } = {}) {
  const r = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(timeout) });
  const text = (await r.text()).slice(0, MAX_XML);
  return { ok: r.ok, status: r.status, text };
}

/** Ask one device (by the LOCATION of its SSDP answer) what it is. */
async function describe(location, opts = {}) {
  let host;
  try {
    const u = new URL(location);
    if (u.protocol !== 'http:') return null;
    host = u.hostname;
  } catch {
    return null;
  }
  if (!isPrivate(host)) return null;
  const r = await fetchText(location, opts).catch(() => null);
  if (!r?.ok) return null;
  const d = parseDescription(r.text, location);
  return d ? { ...d, host, port: Number(new URL(d.control).port) || 80, kind: 'dlna' } : null;
}

/** DLNA renderers on the home network: [{ id, name, model, host, port, kind: 'dlna', control }] */
function discover({ timeout = 3000, socket = dgram, describeOne = describe } = {}) {
  return new Promise((resolve) => {
    const found = new Map(); // location -> answering address
    let s;
    const finish = async () => {
      try {
        s.close();
      } catch {
        /* closed */
      }
      const list = await Promise.all([...found.keys()].slice(0, 24).map((loc) => describeOne(loc).catch(() => null)));
      const byHost = new Map();
      for (const d of list) if (d && !byHost.has(d.host)) byHost.set(d.host, d);
      resolve([...byHost.values()].sort((a, b) => a.name.localeCompare(b.name)));
    };
    try {
      s = socket.createSocket({ type: 'udp4', reuseAddr: true });
    } catch {
      return resolve([]);
    }
    s.on('error', () => {});
    s.on('message', (msg, rinfo) => {
      const a = parseSsdp(msg.toString('latin1'));
      if (!a.location || !isPrivate(rinfo.address)) return;
      try {
        if (new URL(a.location).hostname !== rinfo.address) return;
      } catch {
        return;
      }
      found.set(a.location, rinfo.address);
    });
    const ask = () => {
      for (const st of [AVT, 'urn:schemas-upnp-org:device:MediaRenderer:1']) {
        const q = Buffer.from(`M-SEARCH * HTTP/1.1\r\nHOST: ${SSDP_ADDR}:${SSDP_PORT}\r\nMAN: "ssdp:discover"\r\nMX: 2\r\nST: ${st}\r\n\r\n`);
        try {
          s.send(q, SSDP_PORT, SSDP_ADDR, () => {});
        } catch {
          /* no network */
        }
      }
    };
    try {
      s.bind(0, () => {
        ask();
        setTimeout(ask, 900).unref?.();
      });
    } catch {
      return resolve([]);
    }
    setTimeout(finish, timeout);
  });
}

/** One AVTransport action. Answers the reply's XML; throws with the TV's own reason when it refuses. */
async function soap(control, action, args = {}, opts = {}) {
  const inner = Object.entries({ InstanceID: 0, ...args }).map(([k, v]) => `<${k}>${esc(v)}</${k}>`).join('');
  const body = `<?xml version="1.0" encoding="utf-8"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body><u:${action} xmlns:u="${AVT}">${inner}</u:${action}></s:Body></s:Envelope>`;
  const r = await fetchText(control, {
    timeout: 8000, ...opts, method: 'POST', body,
    headers: { 'Content-Type': 'text/xml; charset="utf-8"', SOAPACTION: `"${AVT}#${action}"`, Connection: 'close' },
  });
  if (!r.ok) {
    const code = tag(r.text, 'errorCode');
    const why = tag(r.text, 'errorDescription');
    throw new Error(why || code ? `${why || 'UPnP error'}${code ? ` (${code})` : ''}` : `the TV answered ${r.status}`);
  }
  return r.text;
}

/** What a TV needs to know about the stream before it agrees to play it. */
function metadata(url, title) {
  const info = 'http-get:*:application/vnd.apple.mpegurl:DLNA.ORG_OP=00;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000';
  return `<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/"><item id="0" parentID="-1" restricted="1"><dc:title>${esc(title)}</dc:title><upnp:class>object.item.videoItem.videoBroadcast</upnp:class><res protocolInfo="${info}">${esc(url)}</res></item></DIDL-Lite>`;
}

async function play(control, url, title = 'allstarVCR', opts = {}) {
  await soap(control, 'Stop', {}, opts).catch(() => {}); // whatever it was showing; "nothing to stop" is fine
  await soap(control, 'SetAVTransportURI', { CurrentURI: url, CurrentURIMetaData: metadata(url, title) }, opts);
  await soap(control, 'Play', { Speed: 1 }, opts);
}
const stop = (control, opts = {}) => soap(control, 'Stop', {}, opts);
/** PLAYING, TRANSITIONING, STOPPED, PAUSED_PLAYBACK, NO_MEDIA_PRESENT... ('' when the TV doesn't say) */
const state = async (control, opts = {}) => tag(await soap(control, 'GetTransportInfo', {}, { timeout: 4000, ...opts }), 'CurrentTransportState');

module.exports = { discover, describe, parseSsdp, parseDescription, play, stop, state, soap, metadata, isPrivate };

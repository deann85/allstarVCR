'use strict';
/**
 * Sends the TV picture (the HLS stream, see streamer.js) to a TV on the same network. Nothing is installed
 * on the TV. Two ways, tried together when looking for TVs:
 *   - Chromecast, and TVs with Chromecast built in (Vizio SmartCast, Google TV / Android TV sets from Sony,
 *     TCL, Hisense and others): found with mDNS ("_googlecast._tcp"); the stock Cast media player is started
 *     on them with the stream's address.
 *   - Other smart TVs (Samsung, LG and more) that answer as DLNA media renderers: see dlna.js.
 * Roku and Fire TV have neither built in: the Streaming page points those at the video address instead.
 */
const os = require('os');
const dlna = require('./dlna');

const SERVICE = '_googlecast._tcp.local';

/**
 * mDNS answers -> [{ id, name, model, host, port, kind: 'chromecast' }]
 * `from` (name the answer points at -> address it came from) fills in for a TV that gives its name but not its
 * address in the same answer, as some TVs with Chromecast built in do.
 */
function collect(answers, from = new Map()) {
  const byHost = new Map();
  const ptrs = new Map(); // instance -> { target host }
  const rec = (name) => {
    if (!byHost.has(name)) byHost.set(name, {});
    return byHost.get(name);
  };
  for (const a of answers) {
    const n = String(a.name || '').toLowerCase();
    if (a.type === 'SRV') Object.assign(rec(n), { target: String(a.data.target).toLowerCase(), port: a.data.port });
    else if (a.type === 'TXT') {
      const txt = {};
      for (const b of [].concat(a.data || [])) {
        const t = Buffer.isBuffer(b) ? b.toString() : String(b);
        const i = t.indexOf('=');
        if (i > 0) txt[t.slice(0, i)] = t.slice(i + 1);
      }
      Object.assign(rec(n), { txt });
    } else if (a.type === 'A') ptrs.set(n, a.data);
  }
  const out = [];
  for (const [n, r] of byHost) {
    if (!r.target || !n.endsWith(SERVICE)) continue;
    const host = ptrs.get(r.target) || from.get(r.target);
    if (!host) continue;
    out.push({ id: r.txt?.id || n, name: r.txt?.fn || n.replace(`.${SERVICE}`, ''), model: r.txt?.md || '', host, port: r.port || 8009, kind: 'chromecast' });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

function discover({ timeout = 3500, mdns = require('multicast-dns') } = {}) {
  return new Promise((resolve) => {
    let m;
    try {
      m = mdns();
    } catch {
      return resolve([]);
    }
    const answers = [];
    const from = new Map();
    const asked = new Set();
    m.on('response', (r, rinfo) => {
      const got = [...(r.answers || []), ...(r.additionals || [])];
      answers.push(...got);
      for (const a of got) {
        if (a.type !== 'SRV' || !a.data?.target) continue;
        const target = String(a.data.target).toLowerCase();
        if (rinfo?.family === 'IPv4' && !from.has(target)) from.set(target, rinfo.address);
        // no address came with it: ask for it by name too
        if (!got.some((x) => x.type === 'A' && String(x.name).toLowerCase() === target) && !asked.has(target)) {
          asked.add(target);
          try {
            m.query({ questions: [{ name: target, type: 'A' }] });
          } catch {
            /* closed */
          }
        }
      }
    });
    m.on('error', () => {});
    const ask = () => m.query({ questions: [{ name: SERVICE, type: 'PTR' }] });
    ask();
    const again = setTimeout(ask, 1200);
    setTimeout(() => {
      clearTimeout(again);
      try {
        m.destroy();
      } catch {
        /* closed */
      }
      resolve(collect(answers, from));
    }, timeout);
  });
}

/** This computer's address on the same network as `peer` (the TV must be able to reach it). */
function addressFacing(peer) {
  const ip = (s) => s.split('.').reduce((n, x) => n * 256 + Number(x), 0) >>> 0;
  let fallback = null;
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list || []) {
      if (i.family !== 'IPv4' || i.internal) continue;
      fallback ||= i.address;
      const mask = ip(i.netmask);
      if ((ip(i.address) & mask) === (ip(peer) & mask)) return i.address;
    }
  }
  return fallback;
}

class Caster {
  constructor() {
    this.sessions = new Map(); // host -> { kind, client | control, name, url }
    this.known = new Map(); // host -> the device as last found (its kind, and for DLNA where to send commands)
  }

  /** Every TV found, Chromecast way first. A TV that answers both ways is listed once, as a Chromecast. */
  async devices({ cast = discover, upnp = dlna.discover } = {}) {
    const [a, b] = await Promise.all([cast().catch(() => []), upnp().catch(() => [])]);
    const hosts = new Set(a.map((d) => d.host));
    const all = [...a, ...b.filter((d) => !hosts.has(d.host))];
    this.known = new Map(all.map((d) => [d.host, d]));
    // where to send commands stays on the server
    return all.map(({ control, ...d }) => d);
  }

  list() {
    return [...this.sessions.entries()].map(([host, s]) => ({ host, kind: s.kind || 'chromecast', name: s.name, url: s.url, state: s.state || '', idleReason: s.idleReason || '', log: s.log || [] }));
  }

  async play(host, name, url) {
    await this.stop(host);
    const dev = this.known.get(host);
    if (dev?.kind === 'dlna') return this.playDlna(dev, name, url);
    const { Client, DefaultMediaReceiver } = require('castv2-client');
    const client = new Client();
    const session = { client, name, url };
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${name || host} did not answer`)), 15000);
      client.on('error', (e) => {
        this.sessions.delete(host);
        clearTimeout(timer);
        reject(e);
      });
      client.connect(host, () => {
        client.launch(DefaultMediaReceiver, (err, player) => {
          if (err) {
            clearTimeout(timer);
            return reject(err);
          }
          session.log = [];
          const note = (t) => {
            session.log.push(`${new Date().toLocaleTimeString()} ${t}`);
            session.log = session.log.slice(-6);
          };
          player.on('status', (st) => {
            note(`${st.playerState || '?'}${st.idleReason ? ` (${st.idleReason})` : ''}${st.extendedStatus ? ` ${JSON.stringify(st.extendedStatus).slice(0, 120)}` : ''}`);
            session.state = st.playerState;
            session.idleReason = st.idleReason || '';
          });
          client.on('message', () => {});
          player.load({ contentId: url, contentUrl: url, contentType: 'application/vnd.apple.mpegurl', streamType: 'LIVE', hlsSegmentFormat: 'ts', hlsVideoSegmentFormat: 'mpeg2_ts', metadata: { type: 0, metadataType: 0, title: 'allstarVCR' } }, { autoplay: true }, (e2) => {
            clearTimeout(timer);
            if (e2) return reject(new Error(`${name || host} could not play it: ${e2.message || e2}`));
            session.player = player;
            this.sessions.set(host, session);
            resolve();
          });
        });
      });
    }).catch((e) => {
      try {
        client.close();
      } catch {
        /* closed */
      }
      throw e;
    });
    client.on('close', () => this.sessions.get(host)?.client === client && this.sessions.delete(host));
  }

  /** A DLNA TV: hand it the address, then ask it now and then whether it is playing. */
  async playDlna(dev, name, url, api = dlna) {
    const session = { kind: 'dlna', control: dev.control, name, url, log: [], state: '' };
    const note = (t) => {
      session.log.push(`${new Date().toLocaleTimeString()} ${t}`);
      session.log = session.log.slice(-6);
    };
    try {
      await api.play(dev.control, url, 'allstarVCR');
    } catch (e) {
      throw new Error(`${name || dev.host} could not play it: ${e.message || e}`);
    }
    session.state = 'TRANSITIONING';
    note('sent to the TV');
    const look = async () => {
      if (this.sessions.get(dev.host) !== session) return;
      const st = await api.state(dev.control).catch(() => '');
      if (st && st !== session.state) note(st);
      if (st) session.state = st;
      session.timer = setTimeout(look, 5000);
      session.timer.unref?.();
    };
    this.sessions.set(dev.host, session);
    session.timer = setTimeout(look, 2500);
    session.timer.unref?.();
  }

  async stop(host) {
    const s = this.sessions.get(host);
    if (!s) return;
    this.sessions.delete(host);
    if (s.kind === 'dlna') {
      clearTimeout(s.timer);
      await dlna.stop(s.control).catch(() => {});
      return;
    }
    await new Promise((resolve) => {
      const done = () => {
        try {
          s.client.close();
        } catch {
          /* closed */
        }
        resolve();
      };
      try {
        s.client.stop(s.player, done);
      } catch {
        done();
      }
      setTimeout(done, 3000);
    });
  }

  async close() {
    await Promise.all([...this.sessions.keys()].map((h) => this.stop(h)));
  }
}

module.exports = { Caster, collect, discover, addressFacing };

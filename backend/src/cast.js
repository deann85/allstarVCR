'use strict';
/**
 * Sends the TV picture (the HLS stream, see streamer.js) to a Chromecast or a TV with Chromecast
 * built in on the same network: finds them with mDNS ("_googlecast._tcp") and starts the stock
 * Cast media player on them with the stream's address. Nothing is installed on the TV.
 */
const os = require('os');

const SERVICE = '_googlecast._tcp.local';

/** mDNS answers -> [{ id, name, model, host, port }] */
function collect(answers) {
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
    const host = ptrs.get(r.target);
    if (!host) continue;
    out.push({ id: r.txt?.id || n, name: r.txt?.fn || n.replace(`.${SERVICE}`, ''), model: r.txt?.md || '', host, port: r.port || 8009 });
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
    m.on('response', (r) => answers.push(...(r.answers || []), ...(r.additionals || [])));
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
      resolve(collect(answers));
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
    this.sessions = new Map(); // host -> { client, name, url }
  }

  async devices() {
    return discover();
  }

  list() {
    return [...this.sessions.entries()].map(([host, s]) => ({ host, name: s.name, url: s.url, state: s.state || '', idleReason: s.idleReason || '', log: s.log || [] }));
  }

  async play(host, name, url) {
    await this.stop(host);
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

  async stop(host) {
    const s = this.sessions.get(host);
    if (!s) return;
    this.sessions.delete(host);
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

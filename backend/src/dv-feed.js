'use strict';
/**
 * Digital voice on a stream: what the hamVCR add-on hears (a Fusion room, DMR talkgroup...), mixed
 * into a stream's AllStar audio, without anything going out on the radio (unlike Play on the radio).
 *
 * hamVCR's /api/live sends 8 kHz 16-bit mono while someone talks (the same format as the node's
 * audio, already at a normal level) and nothing in between. One connection serves every stream that
 * wants it; it is open only while one does. A short head start (PREBUFFER) after each quiet spell
 * rides out network jitter; at most MAX_QUEUE is kept, so a slow clock never builds up a delay.
 * hamVCR is a separate (GPL) program: only its HTTP API is used.
 */
const http = require('http');

const BYTES_PER_SEC = 16000;
const PREBUFFER = 0.16 * BYTES_PER_SEC;
const MAX_QUEUE = 1 * BYTES_PER_SEC;

/** One stream's share of the feed: its own queue, read at that stream's pace. */
class Reader {
  constructor(feed) {
    this.feed = feed;
    this.q = [];
    this.qBytes = 0;
    this.playing = false;
  }
  push(buf) {
    this.q.push(buf);
    this.qBytes += buf.length;
    while (this.qBytes > MAX_QUEUE && this.q.length > 1) this.qBytes -= this.q.shift().length;
  }
  /** `n` bytes of digital voice for the stream's clock: silence while nobody talks. */
  read(n) {
    const out = Buffer.alloc(n);
    if (!this.playing && this.qBytes < PREBUFFER) return out;
    this.playing = true;
    let o = 0;
    while (o < n && this.q.length) {
      const b = this.q[0];
      const k = Math.min(b.length, n - o);
      b.copy(out, o, 0, k);
      o += k;
      if (k === b.length) this.q.shift();
      else this.q[0] = b.subarray(k);
      this.qBytes -= k;
    }
    if (!this.q.length) this.playing = false;
    return out;
  }
  close() {
    this.feed._drop(this);
  }
}

class DvFeed {
  /** port(): hamVCR's port; get(opts, cb): http.get, replaceable for tests. */
  constructor({ port, get = http.get, retryMs = 3000 } = {}) {
    this.port = port;
    this.get = get;
    this.retryMs = retryMs;
    this.readers = new Set();
    this.req = null;
    this.timer = null;
  }

  /** A stream that wants digital voice: read(n) it every tick, close() when done. */
  open() {
    const r = new Reader(this);
    this.readers.add(r);
    if (!this.req && !this.timer) this._connect();
    return r;
  }

  _drop(r) {
    this.readers.delete(r);
    if (!this.readers.size) this._close();
  }

  _connect() {
    this.timer = null;
    if (!this.readers.size) return;
    let req = null;
    const again = () => {
      if (this.req !== req) return; // an old connection closing (closed by _close, or replaced)
      this.req = null;
      if (this.readers.size && !this.timer) {
        this.timer = setTimeout(() => this._connect(), this.retryMs);
        this.timer.unref?.();
      }
    };
    try {
      req = this.req = this.get({ host: '127.0.0.1', port: this.port(), path: '/api/live' }, (res) => {
        if (res.statusCode !== 200) { res.resume(); return again(); }
        res.on('data', (c) => { if (this.req === req) for (const r of this.readers) r.push(c); });
        res.on('end', again);
        res.on('error', again);
      });
      this.req.on('error', again);
    } catch {
      req = this.req = null;
      if (this.readers.size) { this.timer = setTimeout(() => this._connect(), this.retryMs); this.timer.unref?.(); }
    }
  }

  _close() {
    clearTimeout(this.timer);
    this.timer = null;
    const r = this.req;
    this.req = null;
    try { r?.destroy(); } catch { /* gone */ }
  }
}

/** a + b, 16-bit samples, clipped (both the same length). */
function mix(a, b) {
  const out = Buffer.allocUnsafe(a.length);
  for (let i = 0; i + 1 < a.length; i += 2) out.writeInt16LE(Math.max(-32768, Math.min(32767, a.readInt16LE(i) + b.readInt16LE(i))), i);
  return out;
}

module.exports = { DvFeed, mix, PREBUFFER };

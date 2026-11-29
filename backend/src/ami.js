'use strict';
/**
 * Minimal Asterisk Manager Interface client.
 *
 *  - Logs in, auto-reconnects with backoff.
 *  - send({ Action, ... }) resolves with { headers, output, lines } matched by ActionID.
 *  - command('rpt stats 12345') runs a CLI command and resolves with its text output.
 *  - Understands both "Response: Follows ... --END COMMAND--" (older Asterisk) and
 *    "Output:" lines (Asterisk 16+ / ASL3).
 *  - Refuses any field containing CR/LF, so input can never inject extra AMI actions.
 */
const net = require('net');
const { EventEmitter } = require('events');

const CRLF = '\r\n';
const HDR = /^([A-Za-z0-9_-]+):\s?(.*)$/;
const FOLLOWS_HEADERS = new Set(['Response', 'ActionID', 'Privilege', 'Message']);

class AMIClient extends EventEmitter {
  constructor({ host, port, username, secret, timeoutMs = 10000 }) {
    super();
    Object.assign(this, { host, port, username, secret, timeoutMs });
    this.connected = false; // true only after a successful Login
    this.socket = null;
    this.buffer = '';
    this.gotBanner = false;
    this.pending = new Map();
    this.seq = 0;
    this.retryMs = 1000;
    this.stopped = false;
    this.lastError = null;
  }

  start() {
    this.stopped = false;
    this._open();
  }

  stop() {
    this.stopped = true;
    this.socket?.destroy();
  }

  _open() {
    this.buffer = '';
    this.gotBanner = false;
    const sock = net.createConnection({ host: this.host, port: this.port });
    this.socket = sock;
    sock.setEncoding('utf8');
    sock.setKeepAlive(true, 30000);
    sock.on('data', (chunk) => this._onData(chunk));
    sock.on('error', (err) => {
      this.lastError = `AMI ${this.host}:${this.port} - ${err.message}`;
    });
    sock.on('close', () => this._onClose(sock));
  }

  _onClose(sock) {
    if (sock !== this.socket) return;
    const was = this.connected;
    this.connected = false;
    this.socket = null;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error('AMI connection closed'));
    }
    this.pending.clear();
    if (was) this.emit('disconnected');
    if (!this.stopped) {
      setTimeout(() => this._open(), this.retryMs);
      this.retryMs = Math.min(this.retryMs * 2, 30000);
    }
  }

  async _login() {
    try {
      const res = await this.send(
        { Action: 'Login', Username: this.username, Secret: this.secret, Events: 'off' },
        true
      );
      if (/success/i.test(res.headers.Response || '')) {
        this.connected = true;
        this.retryMs = 1000;
        this.lastError = null;
        this.emit('ready');
      } else {
        this.lastError = `AMI login failed: ${res.headers.Message || 'check AMI_USERNAME / AMI_SECRET'}`;
        this.retryMs = 30000;
        this.socket?.destroy();
      }
    } catch (e) {
      this.lastError = e.message;
      this.socket?.destroy();
    }
  }

  _onData(chunk) {
    this.buffer += chunk;
    if (!this.gotBanner) {
      const i = this.buffer.indexOf(CRLF);
      if (i < 0) return;
      this.banner = this.buffer.slice(0, i);
      this.buffer = this.buffer.slice(i + 2);
      this.gotBanner = true;
      this._login();
    }
    for (;;) {
      this.buffer = this.buffer.replace(/^(\r\n)+/, '');
      let block;
      if (this.buffer.startsWith('Response: Follows')) {
        const m = this.buffer.indexOf('--END COMMAND--');
        if (m < 0) return;
        const e = this.buffer.indexOf(CRLF + CRLF, m);
        if (e < 0) return;
        block = this.buffer.slice(0, e);
        this.buffer = this.buffer.slice(e + 4);
      } else {
        const e = this.buffer.indexOf(CRLF + CRLF);
        if (e < 0) return;
        block = this.buffer.slice(0, e);
        this.buffer = this.buffer.slice(e + 4);
      }
      if (block.trim()) this._dispatch(this._parse(block));
    }
  }

  _parse(block) {
    const lines = block.split(/\r?\n/);
    const headers = {};
    let output = [];
    if (lines[0].startsWith('Response: Follows')) {
      let i = 0;
      for (; i < lines.length; i++) {
        const m = HDR.exec(lines[i]);
        if (m && FOLLOWS_HEADERS.has(m[1])) headers[m[1]] = m[2];
        else break;
      }
      output = lines
        .slice(i)
        .map((l) => l.replace(/--END COMMAND--\s*$/, ''))
        .filter((l, idx, arr) => !(idx === arr.length - 1 && l === ''));
    } else {
      for (const line of lines) {
        const m = HDR.exec(line);
        if (!m) continue;
        if (m[1] === 'Output') output.push(m[2]);
        else if (!(m[1] in headers)) headers[m[1]] = m[2];
      }
    }
    return { headers, output, lines };
  }

  _dispatch(msg) {
    const id = msg.headers.ActionID;
    if (id && this.pending.has(id)) {
      const p = this.pending.get(id);
      this.pending.delete(id);
      clearTimeout(p.timer);
      p.resolve(msg);
    } else if (msg.headers.Event) {
      this.emit('event', msg);
    }
  }

  send(fields, beforeLogin = false) {
    if (!this.socket || (!this.connected && !beforeLogin)) {
      return Promise.reject(new Error(this.lastError || 'AMI not connected'));
    }
    const id = `asl-${++this.seq}`;
    let msg = '';
    for (const [k, v] of Object.entries({ ...fields, ActionID: id })) {
      const s = String(v);
      if (/[\r\n]/.test(s) || /[\r\n:]/.test(k)) return Promise.reject(new Error('Illegal characters in AMI field'));
      msg += `${k}: ${s}${CRLF}`;
    }
    msg += CRLF;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`AMI timeout waiting for ${fields.Action}`));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.socket.write(msg);
    });
  }

  async command(cmd) {
    const res = await this.send({ Action: 'Command', Command: cmd });
    // Asterisk 20+ answers a CLI command that returns a failure code with "Response: Error" but
    // still attaches its output (e.g. "No such application"). Hand that output to the caller.
    if (/error/i.test(res.headers.Response || '') && !res.output.length) throw new Error(res.headers.Message || `Command failed: ${cmd}`);
    return res.output.join('\n');
  }
}

module.exports = { AMIClient };

'use strict';
/**
 * Settings -> Terminal: a command line on this node in the browser (/ws/terminal).
 *
 * The dashboard runs as the asterisk user inside a systemd sandbox (no setuid, read-only system), so
 * it never starts a shell itself. It connects to /run/allstarvcr-term.sock, where systemd starts
 * bin/term-pty.py as root for each connection, outside the sandbox; that runs the system's own
 * /bin/login, which asks for the Linux account's own password. server.js only lets the WebSocket in
 * from the home network, with a dashboard login, when it is turned on.
 *
 * WebSocket frames: browser -> server binary = keystrokes, text = JSON {t:'size',rows,cols};
 * server -> browser binary = terminal output, text = JSON {t:'exit', message}.
 * Socket frames to the helper: 1 type byte + 2-byte big-endian length + payload (see term-pty.py).
 */
const fs = require('fs');
const net = require('net');

const SOCKET = process.env.TERMINAL_SOCKET || '/run/allstarvcr-term.sock';
const MAX_SESSIONS = 3;
const IDLE_MS = 30 * 60e3; // nothing typed for 30 minutes: hang up
const USER_RE = /^[a-z_][a-z0-9_.-]{0,31}$/;

/** One frame for term-pty.py; long keystroke data is split into several. */
function frame(type, payload) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload));
  const out = [];
  for (let i = 0; i === 0 || i < buf.length; i += 65535) {
    const part = buf.subarray(i, i + 65535);
    const head = Buffer.alloc(3);
    head.write(type, 0, 'latin1');
    head.writeUInt16BE(part.length, 1);
    out.push(head, part);
  }
  return Buffer.concat(out);
}

/** Accounts someone can log in as (a real shell): the names the page offers. */
function loginUsers(passwd = '/etc/passwd') {
  let text = '';
  try {
    text = fs.readFileSync(passwd, 'utf8');
  } catch {
    return [];
  }
  return text
    .split('\n')
    .map((l) => l.split(':'))
    .filter((p) => p.length >= 7 && USER_RE.test(p[0]) && (+p[2] >= 1000 || p[0] === 'root') && +p[2] !== 65534 && !/(nologin|\/false|^)$/.test(p[6]))
    .map((p) => p[0]);
}

function available(socket = SOCKET) {
  if (!fs.existsSync(socket)) return 'The terminal helper is not set up on this node yet: it comes with the allstarVCR package (Settings → Updates → Update now).';
  return '';
}

class Terminals {
  constructor({ log = console } = {}) {
    this.log = log;
    this.sessions = new Set();
  }

  /** One browser terminal. user: Linux account to log in as; who: for the log (address, dashboard user). */
  attach(ws, { user, rows = 24, cols = 80, who = '' }) {
    const bye = (message) => {
      try {
        ws.send(JSON.stringify({ t: 'exit', message }));
      } catch {
        /* closed */
      }
      ws.close();
    };
    const why = available();
    if (why) return bye(why);
    if (!USER_RE.test(String(user || ''))) return bye('Type the Linux user name to log in as.');
    if (this.sessions.size >= MAX_SESSIONS) return bye(`${MAX_SESSIONS} terminals are already open. Close one first.`);

    const sock = net.connect(SOCKET);
    this.sessions.add(sock);
    const addr = String(who.split(/[ ,]/)[0] || '').replace(/^::ffff:/, '').replace(/[^0-9A-Fa-f:.]/g, '') || 'unknown';
    sock.write(frame('u', `${user} ${rows | 0 || 24} ${cols | 0 || 80} ${addr === 'unknown' ? '0.0.0.0' : addr}`));
    this.log.log(`[terminal] opened for Linux user ${user} (${who})`);
    const started = Date.now();
    let idle = null;
    let ended = false;
    const end = (message) => {
      if (ended) return;
      ended = true;
      clearTimeout(idle);
      this.sessions.delete(sock);
      sock.destroy();
      this.log.log(`[terminal] closed for Linux user ${user} after ${Math.round((Date.now() - started) / 1000)} s`);
      bye(message);
    };
    const poke = () => {
      clearTimeout(idle);
      idle = setTimeout(() => end('Closed after 30 minutes without typing.'), IDLE_MS);
    };
    poke();

    sock.on('data', (d) => {
      if (ws.readyState === 1) ws.send(d, { binary: true });
    });
    sock.on('error', (e) => end(e.code === 'ENOENT' || e.code === 'ECONNREFUSED' ? available() || 'The terminal helper is not running.' : `Terminal: ${e.message}`));
    sock.on('close', () => end('Logged out.'));

    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        poke();
        if (sock.writable) sock.write(frame('d', data));
        return;
      }
      let m;
      try {
        m = JSON.parse(String(data));
      } catch {
        return;
      }
      if (m?.t === 'size' && Number.isInteger(m.rows) && Number.isInteger(m.cols) && sock.writable) sock.write(frame('s', `${m.rows} ${m.cols}`));
    });
    ws.on('close', () => end('Closed.')); // the helper hangs up the shell
  }
}

module.exports = { Terminals, loginUsers, available, frame, USER_RE, SOCKET };

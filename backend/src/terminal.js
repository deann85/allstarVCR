'use strict';
/**
 * Settings -> Terminal: a command line on this node in the browser (/ws/terminal).
 *
 * allstarVCR runs as the asterisk user, so the browser never gets that account: bin/term-pty.py runs
 * "su -l USER" on a pseudo-terminal, and su asks for that Linux account's own password. server.js
 * only lets the WebSocket in from the home network, with a dashboard login, when it is turned on.
 *
 * WebSocket frames: browser -> server binary = keystrokes, text = JSON {t:'size',rows,cols};
 * server -> browser binary = terminal output, text = JSON {t:'exit', message}.
 */
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');

const HELPER = path.join(__dirname, '..', '..', 'bin', 'term-pty.py');
const MAX_SESSIONS = 3;
const IDLE_MS = 30 * 60e3; // nothing typed for 30 minutes: hang up
const USER_RE = /^[a-z_][a-z0-9_.-]{0,31}$/;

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

function available() {
  if (!fs.existsSync(HELPER)) return 'This copy of allstarVCR has no terminal helper (bin/term-pty.py).';
  if (!['/usr/bin/python3', '/bin/python3'].some((f) => fs.existsSync(f))) return 'The terminal needs Python 3: sudo apt install python3';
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

    const child = spawn('python3', [HELPER, user, String(rows | 0 || 24), String(cols | 0 || 80)], {
      stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
      env: { PATH: '/usr/sbin:/usr/bin:/sbin:/bin', LANG: process.env.LANG || 'C.UTF-8' },
    });
    const ctl = child.stdio[3];
    this.sessions.add(child);
    this.log.log(`[terminal] opened for Linux user ${user} (${who})`);
    const started = Date.now();
    let idle = null;
    const poke = () => {
      clearTimeout(idle);
      idle = setTimeout(() => {
        bye('Closed after 30 minutes without typing.');
        child.stdin.end();
      }, IDLE_MS);
    };
    poke();

    child.stdout.on('data', (d) => {
      if (ws.readyState === 1) ws.send(d, { binary: true });
    });
    child.stderr.on('data', (d) => this.log.warn(`[terminal] ${String(d).trim()}`));
    child.on('error', (e) => bye(`Could not start the terminal: ${e.message}`));
    child.on('exit', () => {
      clearTimeout(idle);
      this.sessions.delete(child);
      this.log.log(`[terminal] closed for Linux user ${user} after ${Math.round((Date.now() - started) / 1000)} s`);
      bye('Logged out.');
    });
    ctl.on('error', () => {});
    child.stdin.on('error', () => {});

    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        poke();
        if (child.stdin.writable) child.stdin.write(data);
        return;
      }
      let m;
      try {
        m = JSON.parse(String(data));
      } catch {
        return;
      }
      if (m?.t === 'size' && Number.isInteger(m.rows) && Number.isInteger(m.cols) && ctl.writable) ctl.write(`${m.rows} ${m.cols}\n`);
    });
    ws.on('close', () => {
      clearTimeout(idle);
      child.stdin.end(); // the helper hangs up the shell
    });
  }
}

module.exports = { Terminals, loginUsers, available, USER_RE };

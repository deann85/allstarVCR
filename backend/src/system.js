'use strict';
/**
 * Read-only system update status for the dashboard:
 *  - result of the dashboard's own nightly self-update (data/update-status.json)
 *  - last unattended-upgrades (OS security updates) run, from its log
 *  - whether a reboot is required (/run/reboot-required, e.g. after a kernel or libc update)
 *  - whether Asterisk is still running on library files that a security update has replaced
 *    (those fixes only take effect after an Asterisk restart)
 *  - whether the clock is kept by network time (timedatectl)
 */
const fs = require('fs');
const path = require('path');

const UU_LOG = '/var/log/unattended-upgrades/unattended-upgrades.log';

function readJson(f) {
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch {
    return null;
  }
}

/** Last run summary from the unattended-upgrades log (reads only the tail). */
function lastOsUpdate(file = UU_LOG) {
  let text;
  try {
    const st = fs.statSync(file);
    const fd = fs.openSync(file, 'r');
    const len = Math.min(st.size, 64 * 1024);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, st.size - len);
    fs.closeSync(fd);
    text = buf.toString('utf8');
  } catch {
    return null; // not installed yet / never run / not readable
  }
  const lines = text.split('\n').filter(Boolean);
  const starts = lines.map((l, i) => (/Starting unattended upgrades script/.test(l) ? i : -1)).filter((i) => i >= 0);
  const run = lines.slice(starts.length ? starts[starts.length - 1] : 0);
  const ts = (l) => {
    const m = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})/.exec(l || '');
    return m ? m[1] : null;
  };
  const upgraded = run.find((l) => /Packages that will be upgraded:|Packages that were upgraded:/.test(l));
  const none = run.some((l) => /No packages found that can be upgraded unattended/.test(l));
  const errors = run.filter((l) => /\bERROR\b/.test(l)).map((l) => l.replace(/^\S+ \S+ /, ''));
  return {
    at: ts(run[0]),
    packages: upgraded ? upgraded.split(':').slice(-1)[0].trim().split(/\s+/).filter(Boolean) : [],
    upToDate: none,
    errors: errors.slice(-3),
  };
}

function rebootRequired() {
  if (!fs.existsSync('/run/reboot-required')) return null;
  let pkgs = [];
  try {
    pkgs = [...new Set(fs.readFileSync('/run/reboot-required.pkgs', 'utf8').split('\n').filter(Boolean))];
  } catch {
    /* no package list */
  }
  return { packages: pkgs };
}

/** Shared libraries in a /proc/<pid>/maps listing whose files were replaced on disk. */
function staleLibs(maps) {
  const libs = new Set();
  for (const line of maps.split('\n')) {
    const m = /\s(\/\S+\.so[^\s]*) \(deleted\)$/.exec(line);
    if (m) libs.add(path.basename(m[1]));
  }
  return [...libs].sort();
}

/** Libraries Asterisk still has mapped from files that were replaced on disk. */
function asteriskStaleLibs() {
  let pid = null;
  try {
    for (const d of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(d)) continue;
      try {
        if (fs.readFileSync(`/proc/${d}/comm`, 'utf8').trim() === 'asterisk') {
          pid = d;
          break;
        }
      } catch {
        /* process went away */
      }
    }
    if (!pid) return null;
    return { pid: Number(pid), libs: staleLibs(fs.readFileSync(`/proc/${pid}/maps`, 'utf8')) };
  } catch {
    return null; // not permitted (e.g. running as another user) or not Linux
  }
}

/** { synced, ntp } from timedatectl; null where there is no timedatectl (containers, tests). */
function clockSync() {
  try {
    const out = require('child_process').execFileSync('timedatectl', ['show', '-p', 'NTPSynchronized', '-p', 'NTP'], { timeout: 3000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const v = Object.fromEntries(out.trim().split('\n').map((l) => l.split('=')));
    return { synced: v.NTPSynchronized === 'yes', ntp: v.NTP === 'yes' };
  } catch {
    return null;
  }
}

function systemStatus(cfg) {
  return {
    dashboard: readJson(path.join(cfg.dataDir, 'update-status.json')),
    os: lastOsUpdate(),
    reboot: rebootRequired(),
    asterisk: asteriskStaleLibs(),
    nodeVersion: process.version,
    clockSync: clockSync(),
  };
}

module.exports = { systemStatus, lastOsUpdate, staleLibs };

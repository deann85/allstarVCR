#!/usr/bin/env node
'use strict';
/**
 * Read-only report: seconds of actual sound in this node's kept recordings, measured the way the
 * empty-net check does (100 ms windows over -48 dBFS, clicks under 0.3 s left out). Used to pick the
 * "Discard scheduled recordings with less sound than" setting from real recordings, and to see which
 * existing recordings fall under it. Changes nothing.
 *
 *   sudo -u asterisk /opt/allstarvcr/node/bin/node /opt/allstarvcr/app/src/net-sound.js [threshold-seconds]
 *
 * DATA_DIR (default /opt/allstarvcr/data) and LAME_BIN (default lame) as for the dashboard.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const silence = require('./silence');
const usb = require('./usb');

const dataDir = process.env.DATA_DIR || '/opt/allstarvcr/data';
const cfg = { ...require('./config'), dataDir };
const lame = process.env.LAME_BIN || 'lame';
const bar = Number(process.argv[2] || 180);
const db = JSON.parse(fs.readFileSync(path.join(dataDir, 'db.json'), 'utf8'));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'net-sound-'));
const rows = [];
try {
  for (const r of db.recordings || []) {
    if (r.status !== 'ready' || !r.file) continue;
    const u = r.store?.startsWith('usb:') ? r.store.slice(4) : '';
    const file = path.join(u ? usb.appDir(cfg, u) : path.join(dataDir, 'recordings'), r.file);
    if (!file || !fs.existsSync(file)) {
      rows.push({ r, err: 'file not found' });
      continue;
    }
    const wav = path.join(tmp, 'x.wav');
    try {
      if (file.endsWith('.mp3')) execFileSync(lame, ['--quiet', '--decode', file, wav], { timeout: 10 * 60e3 });
      else fs.copyFileSync(file, wav);
      const m = silence.measure(wav);
      rows.push({ r, sound: Math.round(m.soundSec), len: Math.round(m.lengthSec) });
    } catch (e) {
      rows.push({ r, err: e.message.split('\n')[0] });
    } finally {
      fs.rmSync(wav, { force: true });
    }
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

rows.sort((a, b) => (a.sound ?? -1) - (b.sound ?? -1));
const pad = (s, n) => String(s).padStart(n);
console.log(`${pad('sound s', 8)} ${pad('length', 8)}  ${'kind'.padEnd(6)} ${'date'.padEnd(16)} title`);
for (const { r, sound, len, err } of rows) {
  const date = String(r.startedAt || '').slice(0, 16).replace('T', ' ');
  const kind = r.source === 'schedule' ? 'sched' : 'manual';
  const mark = !err && r.source === 'schedule' && sound < bar ? `   <- under ${bar} s` : '';
  const length = len == null ? '' : `${Math.floor(len / 60)}:${String(len % 60).padStart(2, '0')}`;
  console.log(`${pad(err ? '?' : sound, 8)} ${pad(length, 8)}  ${kind.padEnd(6)} ${date.padEnd(16)} ${r.label}${err ? `  (${err})` : ''}${mark}`);
}
const under = rows.filter((x) => !x.err && x.r.source === 'schedule' && x.sound < bar).length;
console.log(`\n${rows.length} kept recording(s); ${under} scheduled one(s) under ${bar} s of sound. Nothing was changed.`);

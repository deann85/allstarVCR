#!/usr/bin/env node
'use strict';
/**
 * QSO1 net directory cache, run hourly on the allstarVCR server (not on nodes).
 *
 * QSO One (qso1.net) lets allstarVCR use its AllStarLink net listings on three conditions: requests
 * identify as allstarVCR (User-Agent), allstarVCR caches the list and hands it out itself (so qso1.net
 * gets one request per hour, not one per node), and QSO1 is credited (the dashboard does, wherever the
 * nets are shown).
 *
 *   node tools/qso1-cache.js OUTPUT.json
 *
 * Fetches https://qso1.net/nets/allstarlink, extracts the nets (backend/src/qso1.js, the same parser the
 * dashboard used before), and writes OUTPUT.json atomically:
 *   { format: 1, source, credit, fetchedAt, count, nets: [ ...QSO1's net objects, unchanged... ] }
 * Nodes fetch it (QSO1_URL, default https://allstarvcr.com/data/qso1-allstarlink.json) and convert it
 * in their own time zone.
 *
 * A failed fetch, an unreadable page, or a list less than half as long as the last good one leaves the
 * published file alone (exit 1), so nodes keep the last good list.
 */
const fs = require('fs');
const path = require('path');

let qso1;
try {
  qso1 = require('./qso1'); // deployed next to this file
} catch {
  qso1 = require('../backend/src/qso1'); // in the project
}
let version = '1';
for (const p of ['./package.json', '../backend/package.json']) {
  try {
    version = require(p).version;
    break;
  } catch {
    /* next */
  }
}
const USER_AGENT = `allstarVCR/${version} (+https://allstarvcr.com; net directory cache)`;
const CREDIT = 'AllStarLink net listings courtesy of QSO One (qso1.net), used with permission.';

async function main() {
  const out = process.argv[2];
  if (!out) throw new Error('usage: qso1-cache.js OUTPUT.json');
  let prev = null;
  try {
    prev = JSON.parse(fs.readFileSync(out, 'utf8'));
  } catch {
    /* first run */
  }
  const res = await fetch(qso1.SOURCE_URL, {
    headers: { 'User-Agent': USER_AGENT, Accept: 'text/html' },
    signal: AbortSignal.timeout(60e3),
  });
  if (!res.ok) throw new Error(`qso1.net answered HTTP ${res.status}`);
  const nets = qso1.extractNets(await res.text());
  if (!Array.isArray(nets) || !nets.length) throw new Error('no nets found on the page');
  if (prev?.count && nets.length < prev.count / 2) {
    throw new Error(`only ${nets.length} nets (last good list had ${prev.count}): keeping the last good list`);
  }
  const doc = { format: 1, source: qso1.SOURCE_URL, credit: CREDIT, fetchedAt: new Date().toISOString(), count: nets.length, nets };
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const tmp = `${out}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(doc));
  fs.chmodSync(tmp, 0o644);
  fs.renameSync(tmp, out);
  console.log(`${doc.fetchedAt} ok: ${nets.length} nets`);
}

main().catch((e) => {
  console.error(`${new Date().toISOString()} FAILED: ${e.message}`);
  process.exit(1);
});

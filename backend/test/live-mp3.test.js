'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { streamMp3, applyGain } = require('../src/live-mp3');

test('gain boosts quiet audio and limits loud audio softly (no wrap-around)', () => {
  const pcm = Buffer.alloc(6);
  pcm.writeInt16LE(1000, 0);
  pcm.writeInt16LE(30000, 2);
  pcm.writeInt16LE(-30000, 4);
  const out = applyGain(pcm, 4);
  assert.strictEqual(out.readInt16LE(0), 4000);
  assert.ok(out.readInt16LE(2) > 30000 && out.readInt16LE(2) <= 32767);
  assert.ok(out.readInt16LE(4) < -30000 && out.readInt16LE(4) >= -32767);
  assert.strictEqual(applyGain(pcm, 1), pcm);
});

test('streams in real time (silence fills quiet stretches) and cleans up when the listener leaves', async () => {
  const taps = new Set();
  const listener = { addTap: (fn) => (taps.add(fn), () => taps.delete(fn)) };
  const req = new EventEmitter();
  const res = new PassThrough();
  let headers = null;
  Object.assign(res, { status() { return res; }, set(h) { headers = h; }, flushHeaders() {} });
  let bytes = 0;
  res.on('data', (d) => (bytes += d.length));
  // A stand-in encoder that passes the audio through (ignoring lame's options), so samples can be counted.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mp3-test-'));
  const fake = path.join(dir, 'lame');
  fs.writeFileSync(fake, '#!/bin/sh\nexec cat\n', { mode: 0o755 });
  streamMp3(listener, req, res, { lameBin: fake, gain: 1 });
  assert.strictEqual(headers['Content-Type'], 'audio/mpeg');
  assert.strictEqual(taps.size, 1, 'listening keeps the node call up (a tap)');
  for (const fn of taps) fn(Buffer.alloc(320)); // one 20 ms frame, then the node goes quiet
  await new Promise((r) => setTimeout(r, 1100));
  const sec = bytes / 2 / 8000;
  assert.ok(sec > 0.8 && sec < 1.3, `about 1 s of audio after 1 s (${sec.toFixed(2)})`);
  req.emit('close');
  assert.strictEqual(taps.size, 0, 'tap removed when the listener leaves');
  fs.rmSync(dir, { recursive: true, force: true });
});

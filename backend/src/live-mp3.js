'use strict';
/**
 * Live listening as a plain MP3 stream, for phones: GET /api/listen/live.mp3?node=<local node>.
 *
 * The browser's Web Audio player (lib/listen.js on desktop) is suspended by iOS and Android as soon
 * as the screen locks. An ordinary <audio> element playing a stream keeps going in the background,
 * with lock-screen controls. This takes the same per-node audio as Listen (a listener tap, so the
 * call stays up while someone listens) and encodes it with lame (8 kHz mono, 32 kbit/s) on the fly.
 *
 * - Real time even when the node sends nothing: missing audio is filled with silence, so the stream
 *   never stalls and the player doesn't stop to buffer during quiet stretches.
 * - gain (1-4, like the dashboard's volume above 100%) is applied here, with a soft limiter, since an
 *   <audio> element can't go above 100%.
 * Behind the dashboard login like everything under /api.
 */
const { spawn } = require('child_process');

const RATE = 8000;
const TICK_MS = 100;
const MAX_LAG_SEC = 2; // fill at most this much silence at once (after a stall, don't flood)

/** Signed 16-bit samples times gain, softly limited near full scale. */
function applyGain(pcm, gain) {
  if (gain === 1) return pcm;
  const out = Buffer.alloc(pcm.length & ~1);
  const knee = 24000;
  for (let i = 0; i < out.length; i += 2) {
    let v = pcm.readInt16LE(i) * gain;
    const a = Math.abs(v);
    if (a > knee) v = Math.sign(v) * (knee + (32767 - knee) * Math.tanh((a - knee) / (32767 - knee)));
    out.writeInt16LE(Math.round(v), i);
  }
  return out;
}

/**
 * Streams node audio to an HTTP response as MP3 until the client goes away.
 * listener: the node's Listener (addTap); res/req: Express; opts: { lameBin, gain }
 */
function streamMp3(listener, req, res, { lameBin = 'lame', gain = 1 } = {}) {
  gain = Math.min(4, Math.max(1, Number(gain) || 1));
  const lame = spawn(lameBin, ['-r', '-s', '8', '--bitwidth', '16', '--signed', '--little-endian', '-m', 'm', '-b', '32', '--quiet', '-', '-'], {
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  res.status(200);
  res.set({
    'Content-Type': 'audio/mpeg',
    'Cache-Control': 'no-store',
    'X-Accel-Buffering': 'no',
    Connection: 'keep-alive',
  });
  res.flushHeaders();
  lame.stdout.pipe(res);

  let done = false;
  let samples = 0; // written so far
  const started = Date.now();
  const write = (buf) => {
    if (done || !lame.stdin.writable) return;
    samples += buf.length >> 1;
    lame.stdin.write(buf);
  };
  const removeTap = listener.addTap((pcm) => write(applyGain(pcm, gain)));
  // Keep it real time: whatever the node didn't send is silence.
  const timer = setInterval(() => {
    const due = Math.floor(((Date.now() - started) / 1000) * RATE);
    let missing = due - samples;
    if (missing <= RATE * (TICK_MS / 1000)) return; // a little jitter is normal
    missing = Math.min(missing, RATE * MAX_LAG_SEC);
    write(Buffer.alloc(missing * 2));
  }, TICK_MS);

  const stop = () => {
    if (done) return;
    done = true;
    clearInterval(timer);
    removeTap();
    lame.stdin.end();
    setTimeout(() => lame.kill(), 1000).unref();
  };
  req.on('close', stop);
  res.on('close', stop);
  lame.on('error', (e) => {
    console.warn(`[listen] mp3 encoder: ${e.message}`);
    stop();
    res.destroy();
  });
  lame.stdin.on('error', () => stop());
  return stop;
}

module.exports = { streamMp3, applyGain };

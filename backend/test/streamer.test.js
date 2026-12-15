'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { execFileSync } = require('child_process');
const { Streamer, Pump, icecastConnect } = require('../src/streamer');

const has = (bin) => {
  try {
    execFileSync(bin, ['--version'], { stdio: 'ignore' });
    return true;
  } catch (e) {
    return e.code !== 'ENOENT';
  }
};

/** A stand-in Icecast server: answers SOURCE requests with `code`, collects what is streamed. */
function fakeIcecast(code = 200) {
  return new Promise((resolve) => {
    const got = { head: '', body: Buffer.alloc(0), sockets: [] };
    const srv = net.createServer((s) => {
      got.sockets.push(s);
      let answered = false;
      s.on('data', (c) => {
        if (!answered) {
          got.head += c.toString('latin1');
          const end = got.head.indexOf('\r\n\r\n');
          if (end < 0) return;
          answered = true;
          s.write(code === 200 ? 'HTTP/1.0 200 OK\r\n\r\n' : `HTTP/1.0 ${code} Nope\r\n\r\n`);
          if (code !== 200) return s.end();
          const rest = Buffer.from(got.head.slice(end + 4), 'latin1');
          if (rest.length) got.body = Buffer.concat([got.body, rest]);
        } else {
          got.body = Buffer.concat([got.body, c]);
        }
      });
      s.on('error', () => {});
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port, got }));
  });
}

/** Listener pool stand-in: remembers taps so the test can feed audio. */
function fakePool() {
  const taps = new Set();
  return {
    taps,
    get: () => ({
      addTap(fn) {
        taps.add(fn);
        return () => taps.delete(fn);
      },
    }),
    feed(ms = 20) {
      const pcm = Buffer.alloc((8000 * 2 * ms) / 1000);
      for (let i = 0; i < pcm.length / 2; i++) pcm.writeInt16LE(Math.round(5000 * Math.sin((2 * Math.PI * 700 * i) / 8000)), i * 2);
      for (const t of taps) t(pcm);
    },
  };
}

function makeStreamer(extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avcr-stream-'));
  const store = { data: {}, save() {} };
  const pool = fakePool();
  const s = new Streamer({
    store,
    cfg: { dataDir: dir, localNode: '123456', version: 'test', ...extra },
    listeners: pool,
    station: () => ({ callsign: 'N0CALL' }),
    localNodes: () => ['123456'],
  });
  return { s, pool, dir, store };
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 5000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (fn()) return true;
    await wait(50);
  }
  return false;
}

test('Pump keeps a real-time pace and fills quiet stretches with silence', () => {
  let t = 0;
  const out = [];
  const p = new Pump((b) => out.push(b), { now: () => t });
  p.push(Buffer.alloc(320, 1)); // 20 ms of "audio"
  t = 20;
  p.tick();
  assert.strictEqual(out.length, 1);
  assert.strictEqual(out[0][0], 1);
  // 100 ms behind with nothing queued: still within the jitter allowance, nothing sent
  t = 120;
  p.tick();
  assert.strictEqual(Buffer.concat(out).length, 320);
  // 400 ms behind: silence catches up to real time
  t = 420;
  p.tick();
  const total = Buffer.concat(out);
  assert.strictEqual(total.length, (420 / 1000) * 16000);
  assert.ok(total.subarray(320).every((x) => x === 0));
});

test('Pump never queues more than a second', () => {
  const p = new Pump(() => {}, { now: () => 0 });
  for (let i = 0; i < 200; i++) p.push(Buffer.alloc(320));
  assert.ok(p.qBytes <= 16000);
});

test('icecastConnect sends a SOURCE request with the login, and reports a refused password', async () => {
  const ok = await fakeIcecast(200);
  const sock = await icecastConnect({ host: '127.0.0.1', port: ok.port, mount: '/feed1', user: 'source', password: 'pw1', name: 'Test', bitrate: 16, sampleRate: 22050, userAgent: 'allstarVCR/test' });
  assert.match(ok.got.head, /^SOURCE \/feed1 HTTP\/1\.0\r\n/);
  assert.ok(ok.got.head.includes(`Authorization: Basic ${Buffer.from('source:pw1').toString('base64')}`));
  assert.ok(ok.got.head.includes('Content-Type: audio/mpeg'));
  sock.destroy();
  ok.srv.close();

  const no = await fakeIcecast(401);
  await assert.rejects(
    icecastConnect({ host: '127.0.0.1', port: no.port, mount: '/x', user: 'source', password: 'bad', bitrate: 16, sampleRate: 22050, userAgent: 't' }),
    (e) => e.auth === true && /password/.test(e.message),
  );
  no.srv.close();
});

test('streams: validation, and secrets never reach the browser', async () => {
  const { s, dir } = makeStreamer();
  await assert.rejects(s.create({ preset: 'broadcastify', host: 'audio9.broadcastify.com', mount: '/abc' }), /password/);
  await assert.rejects(s.create({ preset: 'youtube', secret: 'k' , url: 'http://example.com/live' }), /rtmp/);
  await assert.rejects(s.create({ preset: 'broadcastify', host: 'bad host!', mount: '/a', secret: 'x' }), /Server/);
  await assert.rejects(s.create({ preset: 'icecast', host: 'h', mount: '/a', secret: 'x', node: '999' }), /not one of this station/);
  const v = await s.create({ preset: 'broadcastify', host: 'http://audio9.broadcastify.com/', mount: 'abc123', secret: 'Sup3rSecret' });
  assert.strictEqual(v.host, 'audio9.broadcastify.com');
  assert.strictEqual(v.mount, '/abc123');
  assert.strictEqual(v.bitrate, 16);
  assert.strictEqual(v.sampleRate, 22050);
  assert.strictEqual(v.hasSecret, true);
  assert.ok(!JSON.stringify(s.list()).includes('Sup3rSecret'));
  const file = path.join(dir, 'stream-secrets.json');
  assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
  // Editing without a new password keeps the old one
  const e = await s.update(v.id, { preset: 'broadcastify', host: 'audio9.broadcastify.com', mount: '/abc123', name: 'Renamed' });
  assert.strictEqual(e.name, 'Renamed');
  assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8'))[v.id], 'Sup3rSecret');
  const y = await s.create({ preset: 'youtube', secret: 'abcd-efgh' });
  assert.strictEqual(y.url, 'rtmp://a.rtmp.youtube.com/live2');
  await s.remove(y.id);
  assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8'))[y.id], undefined);
  s.close();
});

test('video stream without ffmpeg asks for it instead of retrying', async () => {
  const { s } = makeStreamer({ ffmpegBin: '/nonexistent/ffmpeg' });
  await s.start();
  assert.strictEqual(s.tools.ffmpeg, false);
  const y = await s.create({ preset: 'youtube', secret: 'k1' });
  await s.turnOn(y.id);
  assert.ok(await until(() => s.view(s.find(y.id)).status.state === 'error'));
  assert.strictEqual(s.view(s.find(y.id)).status.needs, 'ffmpeg');
  s.close();
});

test('Broadcastify-type stream: node audio -> lame -> MP3 at the Icecast server', { skip: !has('lame') && 'lame not installed' }, async () => {
  const ice = await fakeIcecast(200);
  const { s, pool } = makeStreamer();
  await s.start();
  const v = await s.create({ preset: 'broadcastify', host: '127.0.0.1', port: ice.port, mount: '/feed', secret: 'pw' });
  await s.turnOn(v.id);
  assert.ok(await until(() => s.view(s.find(v.id)).status.state === 'live'), 'goes live');
  const feeder = setInterval(() => pool.feed(20), 20);
  assert.ok(await until(() => ice.got.body.length > 2000, 6000), 'MP3 data arrives');
  clearInterval(feeder);
  // MPEG audio frame sync: 11 set bits
  const i = ice.got.body.findIndex((b, k) => b === 0xff && (ice.got.body[k + 1] & 0xe0) === 0xe0);
  assert.ok(i >= 0, 'looks like MP3');
  // Turning it off closes the connection and stops tapping audio
  await s.turnOff(v.id);
  assert.strictEqual(pool.taps.size, 0);
  assert.ok(await until(() => ice.got.sockets.every((x) => x.destroyed || x.readableEnded)));
  s.close();
  ice.srv.close();
});

test('a refused password backs off for minutes, not seconds', { skip: !has('lame') && 'lame not installed' }, async () => {
  const ice = await fakeIcecast(401);
  const { s } = makeStreamer();
  await s.start();
  const v = await s.create({ preset: 'icecast', host: '127.0.0.1', port: ice.port, mount: '/m', secret: 'wrong' });
  await s.turnOn(v.id);
  assert.ok(await until(() => s.view(s.find(v.id)).status.state === 'retrying'));
  assert.match(s.view(s.find(v.id)).status.message, /password.*5 min/);
  s.close();
  ice.srv.close();
});

test('graphics chip: rate-control modes and the readable part of an encoder error', () => {
  const { vaapiMode, hwError, VAAPI_MODES } = require('../src/streamer');
  const rate = ['-b:v', '4500k', '-maxrate', '4500k', '-bufsize', '9000k'];
  assert.deepStrictEqual(VAAPI_MODES[0], 'cbr');
  assert.deepStrictEqual(vaapiMode('cbr', rate), ['-rc_mode', 'CBR', ...rate]);
  assert.deepStrictEqual(vaapiMode('lp-vbr', rate), ['-low_power', '1', '-rc_mode', 'VBR', ...rate]);
  assert.deepStrictEqual(vaapiMode('plain', rate), ['-b:v', '4500k']);
  const err = [
    '[h264_vaapi @ 0x55] Driver does not support any RC mode compatible with selected options (supported modes: CQP VBR).',
    'Error initializing output stream 0:0 -- Error while opening encoder for output stream #0:0 - maybe incorrect parameters such as bit_rate, rate, width or height',
  ].join('\n');
  assert.equal(hwError(err), 'Driver does not support any RC mode compatible with selected options (supported modes: CQP VBR).');
  assert.equal(hwError('something odd\nlast line'), 'last line');
});

test('digital voice: mixed in per the stream setting, only during a digital voice schedule when "scheduled"', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avcr-stream-'));
  let opened = 0;
  let closed = 0;
  const dvFeed = { open: () => { opened++; return { read: (n) => { const b = Buffer.alloc(n); for (let i = 0; i < n; i += 2) b.writeInt16LE(100, i); return b; }, close: () => closed++ }; } };
  let live = false;
  const s = new Streamer({ store: { data: {}, save() {} }, cfg: { dataDir: dir, localNode: '123456' }, listeners: fakePool(), localNodes: () => ['123456'], dvFeed, dvLive: () => live });
  const out = [];
  const run = (dv) => {
    const r = {};
    s._tap({ node: '123456', dv }, r, (b) => out.push(b.readInt16LE(0)));
    r.pump.stop();
    return r;
  };
  const r0 = run('off');
  r0.pump.sink(Buffer.alloc(320));
  assert.equal(opened, 0);
  const r1 = run('scheduled');
  r1.pump.sink(Buffer.alloc(320));
  live = true;
  r1.pump.sink(Buffer.alloc(320));
  const r2 = run('always');
  live = false;
  r2.pump.sink(Buffer.alloc(320));
  assert.deepEqual(out, [0, 0, 100, 100]);
  assert.equal(opened, 2);
  s._teardown(r1);
  s._teardown(r2);
  assert.equal(closed, 2);
  assert.equal(s._validate({ preset: 'tv', dv: 'scheduled' }).d.dv, 'scheduled');
  assert.equal(s._validate({ preset: 'tv', dv: 'bogus' }).d.dv, 'off');
});

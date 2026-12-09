'use strict';
/** Videos from YouTube links (src/youtube.js): link parsing, error wording, the download job with a fake yt-dlp. */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter, PassThrough } = require('stream');
const { SceneMedia } = require('../src/scene-media');
const { YouTube, videoIdOf, formatFor, explain } = require('../src/youtube');

const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypisom'), Buffer.alloc(64)]);
const ID = 'dQw4w9WgXcQ';

test('videoIdOf: the usual link shapes', () => {
  for (const u of [
    ID,
    `https://www.youtube.com/watch?v=${ID}`,
    `https://youtube.com/watch?v=${ID}&list=PL123&t=42s`,
    `https://m.youtube.com/watch?v=${ID}`,
    `https://music.youtube.com/watch?v=${ID}`,
    `www.youtube.com/watch?v=${ID}`,
    `https://youtu.be/${ID}?si=abc`,
    `https://www.youtube.com/shorts/${ID}`,
    `https://www.youtube.com/live/${ID}?feature=share`,
    `https://www.youtube.com/embed/${ID}`,
    `https://www.youtube-nocookie.com/embed/${ID}`,
  ])
    assert.equal(videoIdOf(u), ID, u);
});

test('videoIdOf: refuses what is not one YouTube video', () => {
  assert.throws(() => videoIdOf(''), /YouTube link/);
  assert.throws(() => videoIdOf('https://vimeo.com/12345'), /Only YouTube/);
  assert.throws(() => videoIdOf('https://evil.example/youtube.com/watch?v=' + ID), /Only YouTube/);
  assert.throws(() => videoIdOf('https://www.youtube.com/playlist?list=PL123'), /playlist/);
  assert.throws(() => videoIdOf('https://www.youtube.com/watch?v=short'), /no YouTube video/);
  assert.throws(() => videoIdOf('https://www.youtube.com/@somechannel'), /no YouTube video/);
  assert.throws(() => videoIdOf('--exec=rm -rf /'), /YouTube/); // never reaches yt-dlp as an option
});

test('formatFor: H.264 at the height cap; one file when ffmpeg is missing', () => {
  assert.match(formatFor(720, true), /^bv\*\[vcodec\^=avc1\]\[height<=720\]\+ba\[ext=m4a\]/);
  assert.ok(!formatFor(720, false).includes('+'));
  assert.match(formatFor(1080, false), /\/18$/);
});

test('explain: readable sentences', () => {
  assert.match(explain('ERROR: [youtube] abc: Sign in to confirm your age.'), /age-restricted/);
  assert.match(explain("ERROR: [youtube] abc: Sign in to confirm you're not a bot"), /not a bot/);
  assert.match(explain('ERROR: [youtube] abc: Private video. Sign in'), /private/);
  assert.match(explain('ERROR: [youtube] abc: Video unavailable'), /unavailable/);
  assert.equal(explain('ERROR: [youtube] dQw4w9WgXcQ: Something new'), 'Something new');
});

test('command: the packaged yt-dlp on python3, with its solver and our Node.js; YTDLP_BIN wins; else the PATH', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytbin-'));
  const media = { room: () => 1e9 };
  const missing = new YouTube({ media, dataDir: dir, bin: '', bundled: path.join(dir, 'none') });
  assert.deepStrictEqual([missing.command().bin, missing.command().pre], ['yt-dlp', []]);
  fs.writeFileSync(path.join(dir, 'yt-dlp'), '#!/usr/bin/env python3\n');
  const packaged = new YouTube({ media, dataDir: dir, bin: '', bundled: dir, nodeBin: '/opt/allstarvcr/node/bin/node' }).command();
  assert.equal(packaged.bin, 'python3');
  assert.deepStrictEqual(packaged.pre, [path.join(dir, 'yt-dlp'), '--js-runtimes', 'node:/opt/allstarvcr/node/bin/node']);
  assert.equal(packaged.env.PYTHONPATH.split(path.delimiter)[0], path.join(dir, 'python'));
  const fixed = new YouTube({ media, dataDir: dir, bin: '/usr/local/bin/yt-dlp', bundled: dir }).command();
  assert.deepStrictEqual([fixed.bin, fixed.pre], ['/usr/local/bin/yt-dlp', []]);
});

test('explain: a missing or too-old downloader says how to fix it', () => {
  assert.match(explain('ImportError: You are using an unsupported version of Python.'), /Python 3\.11/);
  assert.match(explain('ERROR: [youtube] x: Signature extraction failed'), /allstarVCR updates/);
});

/** A fake yt-dlp: -J answers `info`; the download writes `write` (or nothing) and exits with `code`. */
function fresh({ info = { title: 'Club Night Promo', duration: 95 }, write = MP4, code = 0, hold = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'youtube-'));
  const store = { data: {}, save() {} };
  const media = new SceneMedia({ store, dataDir: dir });
  const calls = [];
  const children = [];
  const runImpl = async (bin, args) => {
    calls.push([bin, ...args]);
    if (args[0] === '-J') return JSON.stringify(info);
    return 'ok';
  };
  const spawnImpl = (bin, args) => {
    calls.push([bin, ...args]);
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => setImmediate(() => child.emit('close', null));
    children.push(child);
    const out = path.join(args[args.indexOf('-P') + 1], args[args.indexOf('-o') + 1].replace('%(ext)s', 'mp4'));
    if (!hold)
      setImmediate(() => {
        child.stdout.write('[hamtv]  42.0% avc1.64001f\n[hamtv] 100.0% none\n[Merger] Merging formats\n');
        if (write) fs.writeFileSync(out, write);
        else child.stdout.write('[info] File is larger than max-filesize. Aborting.\n');
        if (code) child.stderr.write('ERROR: [youtube] x: Video unavailable\n');
        child.emit('close', code);
      });
    return child;
  };
  const yt = new YouTube({ media, dataDir: dir, bin: 'fake-yt-dlp', runImpl, spawnImpl });
  return { dir, media, yt, calls, children };
}
const settle = (yt) => yt.queue.then(() => yt.list());

test('a link becomes a library video, named after the title, with where it came from', async () => {
  const { media, yt, calls } = fresh();
  const job = yt.start({ url: `https://youtu.be/${ID}?si=x`, breaks: false });
  assert.equal(job.state, 'queued');
  const [done] = await settle(yt);
  assert.equal(done.state, 'done', done.error);
  const it = media.list[0];
  assert.deepStrictEqual([it.name, it.kind, it.type, it.enabled], ['Club Night Promo', 'video', 'video/mp4', false]);
  assert.deepStrictEqual(it.source, { type: 'youtube', id: ID, url: `https://www.youtube.com/watch?v=${ID}`, title: 'Club Night Promo' });
  assert.ok(fs.existsSync(media.fileOf(it)));
  const dl = calls.find((c) => c.includes('--newline'));
  assert.equal(dl.at(-1), `https://www.youtube.com/watch?v=${ID}`); // the clean link, after "--"
  assert.equal(dl.at(-2), '--');
  assert.ok(dl.includes('--no-playlist') && dl.includes('--max-filesize'));
});

test('the operator\'s own name wins over the title', async () => {
  const { media, yt } = fresh();
  yt.start({ url: ID, name: 'Field Day 2026' });
  await settle(yt);
  assert.equal(media.list[0].name, 'Field Day 2026');
  assert.equal(media.list[0].enabled, true);
});

test('live streams are refused', async () => {
  const { media, yt } = fresh({ info: { title: 'Live', is_live: true } });
  yt.start({ url: ID });
  const [j] = await settle(yt);
  assert.equal(j.state, 'failed');
  assert.match(j.error, /live stream/);
  assert.equal(media.list.length, 0);
});

test('too large: yt-dlp skips it quietly; the job says why', async () => {
  const { media, yt } = fresh({ write: null });
  yt.start({ url: ID });
  const [j] = await settle(yt);
  assert.equal(j.state, 'failed');
  assert.match(j.error, /too large/);
  assert.equal(media.list.length, 0);
});

test('a yt-dlp error is explained, and nothing is left behind', async () => {
  const { dir, media, yt } = fresh({ write: null, code: 1 });
  yt.start({ url: ID });
  const [j] = await settle(yt);
  assert.equal(j.state, 'failed');
  assert.match(j.error, /unavailable/);
  assert.equal(media.list.length, 0);
  assert.deepStrictEqual(fs.readdirSync(path.join(dir, 'scene-media', '.youtube')), []);
});

test('the same video twice at once is refused; cancel a waiting one; clear finished ones', async () => {
  const { yt, children } = fresh({ hold: true });
  const a = yt.start({ url: ID });
  assert.throws(() => yt.start({ url: `https://youtu.be/${ID}` }), /already being added/);
  const b = yt.start({ url: 'aaaaaaaaaaa' });
  yt.cancel(b.id);
  assert.equal(yt.list().find((j) => j.id === b.id).state, 'cancelled');
  await new Promise((r) => setTimeout(r, 20)); // the first one is downloading now
  assert.equal(children.length, 1);
  yt.cancel(a.id);
  const list = await settle(yt);
  assert.equal(list.find((j) => j.id === a.id).state, 'cancelled');
  yt.cancel(b.id); // finished: off the list
  assert.ok(!yt.list().some((j) => j.id === b.id));
});

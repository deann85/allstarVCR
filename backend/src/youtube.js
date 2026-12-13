'use strict';
/**
 * Videos from YouTube links for the TV station's library (scene-media.js). The operator pastes a
 * link; the video is downloaded with yt-dlp as an MP4 (H.264, at most 1080p on a PC and 720p on a
 * Raspberry Pi) and then sits in the library like an uploaded video: in the breaks, in ads and
 * programs, with its sound on the stream if ticked. Nothing plays from YouTube on the air, so
 * YouTube's own ads, player and buffering never reach the stream.
 *
 * yt-dlp comes with the allstarvcr package (packaging/build-deb.sh puts a pinned, checksum-verified
 * copy in /usr/lib/allstarvcr/yt-dlp: the zipapp plus yt-dlp-ejs, YouTube's challenge solver), so
 * it is installed and updated by apt like the rest of allstarVCR and never fetched by the node itself.
 * It runs on the system's python3 (3.11+, as on Debian 12 and Raspberry Pi OS bookworm) and solves
 * YouTube's JavaScript challenges with the Node.js allstarVCR itself runs on. YTDLP_BIN overrides it;
 * without either, a yt-dlp on the PATH is tried.
 *
 * Downloads take a while, so each link is a job: queued, run one at a time, watched by the
 * dashboard (list()), and can be cancelled. Jobs are kept in memory only.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const { HttpError } = require('./validate');

const ARM = /^arm/.test(process.arch);
const MAX_HEIGHT = ARM ? 720 : 1080;
const MAX_QUEUE = 10;
const KEEP_FINISHED_MS = 30 * 60e3;
const BUNDLED = '/usr/lib/allstarvcr/yt-dlp';
const ID = /^[A-Za-z0-9_-]{11}$/;

/**
 * The video's id from a YouTube link (watch, youtu.be, shorts, live, embed; a bare id too).
 * Throws a readable error for anything else, playlists included.
 */
function videoIdOf(input) {
  const raw = String(input || '').trim();
  if (ID.test(raw)) return raw;
  let u;
  try {
    u = new URL(/^[a-z]+:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    throw new HttpError(400, 'Paste a YouTube link, like https://www.youtube.com/watch?v=…');
  }
  const host = u.hostname.toLowerCase().replace(/^(www|m|music)\./, '');
  let id = '';
  if (host === 'youtu.be') id = u.pathname.split('/')[1] || '';
  else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
    const parts = u.pathname.split('/').filter(Boolean);
    if (parts[0] === 'watch') id = u.searchParams.get('v') || '';
    else if (['shorts', 'live', 'embed', 'v', 'e'].includes(parts[0])) id = parts[1] || '';
    else if (parts[0] === 'playlist') throw new HttpError(400, 'That is a playlist: paste the link of one video from it');
  } else throw new HttpError(400, 'Only YouTube links (youtube.com or youtu.be) can be added this way');
  if (!ID.test(id)) throw new HttpError(400, 'That link has no YouTube video in it');
  return id;
}

/** yt-dlp's format choice: H.264 (plays everywhere, the graphics chip can decode it) at our height. */
function formatFor(height = MAX_HEIGHT, canMerge = true) {
  const h = `[height<=${height}]`;
  const single = `b[ext=mp4][vcodec^=avc1]${h}/b[ext=mp4]${h}/18`;
  return canMerge ? `bv*[vcodec^=avc1]${h}+ba[ext=m4a]/bv*[ext=mp4]${h}+ba[ext=m4a]/${single}` : single;
}

/** A readable sentence for what went wrong, from yt-dlp's error output. */
function explain(err) {
  const e = String(err || '');
  if (/max-filesize|larger than max/i.test(e)) return 'That video is too large for the room left in the library: delete something, or pick a shorter video';
  if (/confirm your age|age-restricted|inappropriate for some users/i.test(e)) return 'That video is age-restricted: YouTube only shows it to signed-in viewers, so it cannot be downloaded';
  if (/not a bot|sign in to confirm/i.test(e)) return 'YouTube asked this computer to sign in ("not a bot" check). Try again later; this happens most on cloud servers and VPNs';
  if (/private video/i.test(e)) return 'That video is private';
  if (/members[- ]only|join this channel/i.test(e)) return 'That video is for channel members only';
  if (/premieres? in|is_upcoming|upcoming/i.test(e)) return 'That video has not premiered yet';
  if (/video unavailable|removed|does not exist|no longer available/i.test(e)) return 'That video is unavailable (removed, blocked here or never existed)';
  if (/unsupported version of Python|No module named/i.test(e)) return 'The YouTube downloader needs Python 3.11 or newer (Debian 12 / Raspberry Pi OS bookworm)';
  if (/signature|nsig|n challenge|challenge solv|js runtime|PO Token/i.test(e)) return 'YouTube changed something this copy of the downloader cannot handle yet. A newer one comes with allstarVCR updates';
  if (/requested format is not available/i.test(e)) return 'YouTube has no MP4 version of that video that can be used';
  if (/getaddrinfo|network is unreachable|timed out|connection refused|name resolution/i.test(e)) return 'Could not reach YouTube: check this computer\'s internet connection';
  const line = e.split('\n').map((l) => l.trim()).filter((l) => /^ERROR:/.test(l)).pop() || e.trim().split('\n').pop() || 'The download failed';
  return line.replace(/^ERROR:\s*(\[[^\]]+\]\s*)?([\w-]{11}:\s*)?/, '').slice(0, 240) || 'The download failed';
}

const run = (bin, args, opts = {}) =>
  new Promise((resolve, reject) =>
    execFile(bin, args, { timeout: 120000, maxBuffer: 64 * 1024 * 1024, ...opts }, (e, out, err) => (e ? reject(Object.assign(e, { stderr: String(err || '') })) : resolve(String(out))))
  );

class YouTube {
  /**
   * media: the SceneMedia library (room(), adopt()); ffmpegBin: to join the picture and the sound;
   * bin: a yt-dlp to use instead of the packaged one (YTDLP_BIN); bundled: where the package put it.
   */
  constructor({ media, dataDir, ffmpegBin = 'ffmpeg', bin = process.env.YTDLP_BIN || '', bundled = BUNDLED, python = 'python3', nodeBin = process.execPath, spawnImpl = spawn, runImpl = run }) {
    this.media = media;
    this.ffmpegBin = ffmpegBin;
    this.fixedBin = bin;
    this.bundled = bundled;
    this.python = python;
    this.nodeBin = nodeBin;
    this.work = path.join(dataDir, 'scene-media', '.youtube');
    this.spawn = spawnImpl;
    this.run = runImpl;
    this.jobs = [];
    this.queue = Promise.resolve();
    fs.rmSync(this.work, { recursive: true, force: true }); // half downloads from before a restart
  }

  /** The jobs, newest first (finished ones are kept for a while so the dashboard can show them). */
  list() {
    const now = Date.now();
    this.jobs = this.jobs.filter((j) => !j.endedAt || now - j.endedAt < KEEP_FINISHED_MS);
    return this.jobs.map(({ child, ...j }) => j).reverse();
  }

  /** Queues a link. name: the library name ('' = the video's title); breaks: in the breaks' rotation. */
  start({ url, name = '', breaks = true } = {}) {
    const videoId = videoIdOf(url);
    if (this.jobs.filter((j) => !j.endedAt).length >= MAX_QUEUE) throw new HttpError(429, `Up to ${MAX_QUEUE} YouTube videos waiting at a time`);
    if (this.jobs.some((j) => !j.endedAt && j.videoId === videoId)) throw new HttpError(409, 'That video is already being added');
    this.media.room(); // full library: say so now, not after a download
    const job = {
      id: crypto.randomUUID(),
      videoId,
      url: `https://www.youtube.com/watch?v=${videoId}`,
      name: String(name || '').trim().slice(0, 60),
      breaks: Boolean(breaks),
      state: 'queued', // queued, preparing, downloading, saving, done, failed, cancelled
      step: '',
      pct: 0,
      title: '',
      error: '',
      mediaId: '',
      createdAt: Date.now(),
      endedAt: 0,
    };
    this.jobs.push(job);
    this.queue = this.queue.then(() => this._run(job)).catch(() => {});
    return this.list().find((j) => j.id === job.id);
  }

  cancel(id) {
    const job = this.jobs.find((j) => j.id === id);
    if (!job) throw new HttpError(404, 'That download is not in the list');
    if (job.endedAt) {
      this.jobs = this.jobs.filter((j) => j !== job); // finished: take it off the list
      return { ok: true };
    }
    job.cancelled = true;
    job.child?.kill('SIGTERM');
    if (job.state === 'queued') this._end(job, 'cancelled');
    return { ok: true };
  }

  _end(job, state, error = '') {
    if (job.endedAt) return;
    Object.assign(job, { state, error, endedAt: Date.now(), child: null });
    for (const f of fs.existsSync(this.work) ? fs.readdirSync(this.work) : []) if (f.startsWith(job.id)) fs.rmSync(path.join(this.work, f), { force: true });
  }

  async _run(job) {
    if (job.cancelled || job.endedAt) return;
    job.state = 'preparing';
    try {
      await this._download(this.command(), job);
      if (job.cancelled) throw new Error('cancelled');
      job.state = 'saving';
      job.step = 'Adding it to the library';
      const file = this._fileOf(job);
      if (!file) throw new Error('yt-dlp finished but left no video file');
      const it = await this.media.adopt(file, { name: job.name || job.title, breaks: job.breaks, source: { type: 'youtube', id: job.videoId, url: job.url, title: job.title } });
      job.mediaId = it.id;
      job.name = it.name;
      job.pct = 100;
      this._end(job, 'done');
      console.log(`[youtube] added ${job.videoId} "${it.name}" (${Math.round(it.size / 1048576)} MB)`);
    } catch (e) {
      if (job.cancelled) return this._end(job, 'cancelled');
      const msg = e instanceof HttpError ? e.message : e.friendly || explain(e.stderr || e.message);
      console.warn(`[youtube] ${job.videoId}: ${msg}`);
      this._end(job, 'failed', msg);
    }
  }

  /** The finished download (<job>.mp4 or .webm; never a part such as <job>.f137.mp4), or ''. */
  _fileOf(job) {
    const f = (fs.existsSync(this.work) ? fs.readdirSync(this.work) : []).find((n) => n === `${job.id}.mp4` || n === `${job.id}.webm`);
    return f ? path.join(this.work, f) : '';
  }

  /**
   * How to run yt-dlp: { bin, pre (arguments before ours), env }. YTDLP_BIN as is; else the packaged
   * zipapp on python3, with its challenge solver (PYTHONPATH) and our Node.js as the JavaScript
   * runtime; else "yt-dlp" from the PATH.
   */
  command() {
    if (this.fixedBin) return { bin: this.fixedBin, pre: [], env: process.env };
    const app = path.join(this.bundled, 'yt-dlp');
    if (fs.existsSync(app)) {
      const lib = path.join(this.bundled, 'python');
      return {
        bin: this.python,
        pre: [app, '--js-runtimes', `node:${this.nodeBin}`],
        env: { ...process.env, PYTHONPATH: [lib, process.env.PYTHONPATH].filter(Boolean).join(path.delimiter) },
      };
    }
    return { bin: 'yt-dlp', pre: [], env: process.env };
  }

  async _download(cmd, job) {
    // What it is first: a live stream can't be downloaded, and the title names it in the library.
    job.step = 'Looking up the video';
    let info;
    try {
      info = JSON.parse(await this.run(cmd.bin, [...cmd.pre, '-J', '--no-playlist', '--no-warnings', '--', job.url], { timeout: 90000, env: cmd.env }));
    } catch (e) {
      const missing = e.code === 'ENOENT' && 'The YouTube downloader (yt-dlp) is not installed: update allstarVCR, or install python3';
      throw Object.assign(e, { friendly: missing || (e instanceof SyntaxError ? 'yt-dlp gave an answer that could not be read' : undefined) });
    }
    job.title = String(info.title || '').slice(0, 200);
    job.duration = Number(info.duration) || null;
    if (info.is_live || info.live_status === 'is_live') throw Object.assign(new Error('live'), { friendly: 'That is a live stream: only finished videos can be added', final: true });
    if (info.live_status === 'is_upcoming') throw Object.assign(new Error('upcoming'), { friendly: 'That video has not started yet', final: true });
    if (job.cancelled) throw new Error('cancelled');

    const room = this.media.room();
    const canMerge = await this.run(this.ffmpegBin, ['-version'], { timeout: 10000 }).then(() => true, () => false);
    fs.mkdirSync(this.work, { recursive: true });
    const args = [
      '--no-playlist',
      '--no-warnings',
      '--newline',
      '--no-mtime',
      '--no-cache-dir',
      '-f', formatFor(MAX_HEIGHT, canMerge),
      '--max-filesize', String(room),
      '-P', this.work,
      // One name: when the picture and sound come apart, yt-dlp names the parts <job>.f137.mp4 and
      // <job>.f140.m4a, then joins them into <job>.mp4.
      '-o', `${job.id}.%(ext)s`,
      '--progress-template', 'download:[hamtv] %(progress._percent_str)s %(info.vcodec)s',
      ...(canMerge ? ['--merge-output-format', 'mp4'] : []),
      ...(canMerge && path.isAbsolute(this.ffmpegBin) ? ['--ffmpeg-location', this.ffmpegBin] : []),
      '--',
      job.url,
    ];
    job.state = 'downloading';
    job.step = 'Downloading';
    await new Promise((resolve, reject) => {
      const child = this.spawn(cmd.bin, [...cmd.pre, ...args], { stdio: ['ignore', 'pipe', 'pipe'], env: cmd.env });
      job.child = child;
      let err = '';
      let buf = '';
      child.stdout.on('data', (c) => {
        buf += c;
        const lines = buf.split('\n');
        buf = lines.pop();
        for (const l of lines) {
          const m = /^\[hamtv\]\s+([\d.]+)%\s+(\S+)/.exec(l.trim());
          if (m) {
            job.pct = Math.min(100, Math.round(Number(m[1])));
            job.step = m[2] === 'none' ? 'Downloading the sound' : 'Downloading the picture';
          } else if (/^\[Merger\]/.test(l)) job.step = 'Joining the picture and the sound';
        }
      });
      child.stderr.on('data', (c) => (err = (err + c).slice(-8000)));
      child.on('error', (e) => reject(Object.assign(e, { stderr: err })));
      child.on('close', (code) => {
        job.child = null;
        if (code === 0) resolve();
        else reject(Object.assign(new Error(`yt-dlp exited with ${code}`), { stderr: err || `yt-dlp exited with ${code}` }));
      });
    });
    // yt-dlp skips a too-large video with exit 0 and only a message: no file means it was too large.
    if (!this._fileOf(job) && !job.cancelled) throw Object.assign(new Error('max-filesize'), { friendly: explain('max-filesize'), final: true });
  }

}

module.exports = { YouTube, videoIdOf, formatFor, explain, BUNDLED };

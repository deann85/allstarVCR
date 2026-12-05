'use strict';
/** The Scene's own pictures and videos (src/scene-media.js): type sniffing, streamed uploads, limits, list. */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Readable } = require('stream');
const { SceneMedia, sniff } = require('../src/scene-media');

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64)]);
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypisom'), Buffer.alloc(64)]);
const MOV = Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypqt  '), Buffer.alloc(64)]);
const HEIC = Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypheic'), Buffer.alloc(64)]);
const req = (buf, chunk = 7) => {
  const parts = [];
  for (let i = 0; i < buf.length; i += chunk) parts.push(buf.subarray(i, i + chunk)); // tiny chunks: the type check must still see 16 bytes
  return Object.assign(Readable.from(parts), { headers: { 'content-length': String(buf.length) } });
};
function fresh() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scene-media-'));
  const store = { data: {}, saves: 0, save() { this.saves++; } };
  return { dir, store, media: new SceneMedia({ store, dataDir: dir }) };
}

test('sniff: by content, with readable refusals', () => {
  assert.equal(sniff(PNG), 'image/png');
  assert.equal(sniff(MP4), 'video/mp4');
  assert.equal(sniff(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0])), 'image/jpeg');
  assert.equal(sniff(Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0, 0, 0, 0, 0])), 'video/webm');
  assert.throws(() => sniff(MOV), /MP4/);
  assert.throws(() => sniff(HEIC), /JPEG or PNG/);
  assert.throws(() => sniff(Buffer.from('<html><script>alert(1)</script>')), /PNG, JPEG/);
});

test('upload, rename, time, order, playlist, delete', async () => {
  const { dir, media } = fresh();
  const a = await media.add(req(PNG), 'Club  logo ');
  const b = await media.add(req(MP4), '');
  assert.deepStrictEqual([a.kind, a.name, a.size, b.kind, b.name], ['image', 'Club  logo', PNG.length, 'video', 'Video']);
  assert.ok(fs.existsSync(path.join(dir, 'scene-media', `${a.id}.png`)));
  assert.equal(media.update(b.id, { seconds: 9999 }).seconds, 600);
  assert.equal(media.update(b.id, { seconds: '' }).seconds, null);
  assert.equal(media.update(a.id, { seconds: 1 }).seconds, 3);
  media.update(a.id, { enabled: false });
  media.order([b.id, a.id]);
  assert.deepStrictEqual(media.list.map((x) => x.id), [b.id, a.id]);
  assert.deepStrictEqual(media.playlist(), [{ id: b.id, kind: 'video', seconds: null }]);
  media.remove(a.id);
  assert.ok(!fs.existsSync(path.join(dir, 'scene-media', `${a.id}.png`)));
  assert.throws(() => media.find(a.id), /not found/);
});

test('a refused file leaves nothing behind', async () => {
  const { dir, media } = fresh();
  await assert.rejects(media.add(req(MOV), 'x'), /MP4/);
  assert.deepStrictEqual(fs.readdirSync(path.join(dir, 'scene-media')), []);
  assert.equal(media.list.length, 0);
});

test('size limits: by the declared length, and while streaming', async () => {
  const { media } = fresh();
  const big = Object.assign(Readable.from([PNG]), { headers: { 'content-length': String(300 * 1024 * 1024) } });
  await assert.rejects(media.add(big, 'x'), /200 MB/);
  media.list.push({ id: 'x', type: 'image/png', size: 1024 * 1024 * 1024 - 10 });
  await assert.rejects(media.add(req(PNG), 'y'), /room/);
});

test('entries whose file is missing (a restore elsewhere) are dropped at start', async () => {
  const { dir, store, media } = fresh();
  const a = await media.add(req(PNG), 'a');
  await media.add(req(PNG), 'b');
  fs.rmSync(media.fileOf(a));
  const again = new SceneMedia({ store, dataDir: dir });
  assert.deepStrictEqual(again.list.map((x) => x.name), ['b']);
});

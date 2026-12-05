'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { Branding, sign, validate, canonical, svgSafe } = require('../src/branding');
const widget = require('../src/widget');

// A 1x1 PNG
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const hasFfmpeg = (() => {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

const pair = crypto.generateKeyPairSync('ed25519');
const priv = pair.privateKey.export({ type: 'pkcs8', format: 'pem' });
const pub = pair.publicKey.export({ type: 'spki', format: 'pem' });
const other = crypto.generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' });

const basePack = (over = {}) => ({
  manifest: { app: 'allstarVCR', format: 1, issuedTo: 'Test ARC', issuedAt: '2026-12-05' },
  club: { name: 'Test Amateur Radio Club', shortName: 'TARC', tagline: 'Hello <b>there</b>', website: 'https://tarc.example' },
  colors: { accent: '#e11d48', second: '#38bdf8', page: '#0b1220', panel: '#121b2e', text: '#f1f5f9', live: '#ef4444', light: false },
  logo: { type: 'png', data: PNG.toString('base64') },
  card: null,
  keyId: 'k1',
  ...over,
});

function fixture(opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brand-'));
  const store = { data: { settings: {}, schedules: [], nets: [] }, save() {} };
  const b = new Branding({ store, cfg: { dataDir: dir }, keys: { k1: pub }, ...opts });
  return { b, store, dir };
}
const bytes = (p) => Buffer.from(JSON.stringify(p));

test('canonical form does not depend on key order', () => {
  assert.equal(canonical({ b: 1, a: { d: [2, { y: 1, x: 2 }], c: null } }), canonical({ a: { c: null, d: [2, { x: 2, y: 1 }] }, b: 1 }));
});

test('a signed pack imports; the club name, colours and logo are served', () => {
  const { b, store, dir } = fixture();
  const v = b.import(bytes(sign(basePack(), priv)));
  assert.equal(v.name, 'Test Amateur Radio Club');
  assert.equal(v.signedBy, 'k1');
  assert.ok(!/[<>]/.test(v.tagline));
  assert.match(v.logo, /^\/branding\/logo\?v=/);
  assert.equal(store.data.settings.branding.colors.accent, '#e11d48');
  assert.ok(fs.existsSync(path.join(dir, 'branding', 'logo.png')));
  assert.match(b.logoDataUri(), /^data:image\/png;base64,/);
  assert.equal(b.status().active.name, 'Test Amateur Radio Club');
  b.remove();
  assert.equal(b.view(), null);
  assert.ok(!fs.existsSync(path.join(dir, 'branding')));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('tampered, unsigned, wrongly signed and foreign packs are refused', () => {
  const { b, dir } = fixture();
  const good = sign(basePack(), priv);
  const tampered = { ...good, club: { ...good.club, name: 'Somebody Else' } };
  assert.throws(() => b.import(bytes(tampered)), /changed after it was signed/);
  assert.throws(() => b.import(bytes(basePack())), /not signed/);
  assert.throws(() => b.import(bytes(sign(basePack(), other))), /changed after it was signed|damaged/);
  assert.throws(() => b.import(bytes(sign(basePack({ keyId: 'nobody' }), priv))), /does not trust/);
  assert.throws(() => b.import(Buffer.from('not json')), /not a branding pack/);
  assert.throws(() => b.import(bytes({ ...good, manifest: { app: 'other', format: 1 } })), /not an allstarVCR branding pack/);
  assert.equal(b.view(), null, 'nothing was applied');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('unsigned packs only import when the owner allows it', () => {
  const { b, dir } = fixture({ allowUnsigned: true });
  assert.equal(b.import(bytes(basePack())).signedBy, '');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('validation: colours, logo type and size, svg scripts, card', () => {
  assert.throws(() => validate(basePack({ colors: { ...basePack().colors, accent: 'red' } })), /accent colour/);
  assert.throws(() => validate(basePack({ colors: { ...basePack().colors, text: 'url(x)' } })), /text colour/);
  assert.throws(() => validate(basePack({ club: { name: '  ' } })), /no club name/);
  assert.throws(() => validate(basePack({ logo: { type: 'png', data: Buffer.from('GIF89a....').toString('base64') } })), /not a PNG/);
  assert.throws(() => validate(basePack({ logo: { type: 'png', data: Buffer.concat([PNG, Buffer.alloc(300 * 1024)]).toString('base64') } })), /larger than 300 KB/);
  assert.throws(() => validate(basePack({ logo: { type: 'gif', data: 'x' } })), /no logo/);
  assert.throws(() => validate(basePack({ card: { data: Buffer.from('nope').toString('base64') } })), /stream card/);
  const svg = (body) => ({ type: 'svg', data: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg">${body}</svg>`).toString('base64') });
  assert.ok(validate(basePack({ logo: svg('<circle r="4"/>') })));
  assert.throws(() => validate(basePack({ logo: svg('<script>alert(1)</script>') })), /SVG logo is not allowed/);
  assert.throws(() => validate(basePack({ logo: svg('<circle onload="x()" r="4"/>') })), /SVG logo is not allowed/);
  assert.ok(!svgSafe(Buffer.from('<html></html>')));
  assert.equal(validate(basePack({ club: { name: 'A', website: 'javascript:alert(1)' } })).club.website, '');
});

test('the widget takes the club name, logo and colours (HTML and SVG), unless a plain theme is asked for', () => {
  const { b, store, dir } = fixture();
  b.import(bytes(sign(basePack(), priv)));
  const data = widget.widgetData({ store, cfg: { timezone: 'America/Chicago', localNode: '123456', callsign: 'W1TEST' }, nodedb: { astdbInfo: () => null }, control: { status: {} }, branding: b });
  assert.equal(data.club.name, 'Test Amateur Radio Club');
  const html = widget.renderHtml(data);
  assert.match(html, /Test Amateur Radio Club/);
  assert.match(html, /<img class="logo" src="data:image\/png;base64,/);
  assert.match(html, /#0b1220/);
  const svg = widget.renderSvg(data);
  assert.match(svg, /<image [^>]*href="data:image\/png;base64,/);
  assert.match(svg, /#e11d48/);
  assert.match(widget.renderHtml(data, { theme: 'light' }), /#ffffff/, 'a requested light theme still works');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the stream card: the pack\'s own card wins, else one is made from the logo', { skip: !hasFfmpeg }, async () => {
  const { b, dir } = fixture();
  b.import(bytes(sign(basePack(), priv)));
  const made = await b.cardFile('ffmpeg');
  assert.ok(made && fs.existsSync(made) && fs.statSync(made).size > 1000, 'a card was drawn');
  b.import(bytes(sign(basePack({ card: { data: PNG.toString('base64') } }), priv)));
  assert.match(await b.cardFile('ffmpeg'), /stream-card\.png$/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('club code: fetched from the allstarVCR server, must be signed, bad codes and errors are explained', async () => {
  const { b, store, dir } = fixture();
  b.cfg.updateUrl = 'https://apt.example/';
  const pack = Buffer.from(JSON.stringify(sign(basePack(), priv)));
  const asked = [];
  const ok = async (url) => (asked.push(url), { ok: true, status: 200, arrayBuffer: async () => pack });
  const v = await b.importCode(' TARC ', ok);
  assert.deepEqual(asked, ['https://apt.example/clubs/tarc.aslpack']);
  assert.equal(v.code, 'tarc');
  assert.equal(store.data.settings.branding.code, 'tarc');
  assert.equal(b.view().code, 'tarc');
  for (const bad of ['', 'x', '../etc', 'a/b', 'has space', 'x'.repeat(40)]) await assert.rejects(b.importCode(bad, ok), /club code is/);
  await assert.rejects(b.importCode('nope', async () => ({ ok: false, status: 404 })), /no club with the code "NOPE"/);
  await assert.rejects(b.importCode('tarc', async () => ({ ok: false, status: 500 })), /answered 500/);
  await assert.rejects(b.importCode('tarc', async () => { throw new Error('offline'); }), /Could not reach/);
  await assert.rejects(b.importCode('tarc', async () => ({ ok: true, status: 200, arrayBuffer: async () => Buffer.from(JSON.stringify(basePack())) })), /not signed/);
  b.cfg.updateUrl = '';
  await assert.rejects(b.importCode('tarc', ok), /turned off/);
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---- panel picture (overlay)
test('a pack with a panel picture validates and keeps its strength', () => {
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40)]);
  const base = basePack();
  base.overlay = { type: 'png', data: png.toString('base64'), strength: 18 };
  const v = validate(base);
  assert.equal(v.overlay.type, 'png');
  assert.equal(v.overlay.strength, 18);
  base.overlay.strength = 99;
  assert.equal(validate(base).overlay.strength, 40, 'strength is capped');
  base.overlay.data = Buffer.from('not a picture').toString('base64');
  assert.throws(() => validate(base), /not a real PNG/);
  base.overlay = { type: 'svg', data: png.toString('base64'), strength: 10 };
  assert.throws(() => validate(base), /PNG, JPG or WebP/);
  delete base.overlay;
  assert.equal(validate(base).overlay, null);
});

test('a signed pack with a panel picture is stored, served as a path, and removed with the pack', () => {
  const { b, dir } = fixture();
  const none = b.import(bytes(sign(basePack(), priv)));
  assert.equal(none.overlay, null);
  assert.equal(b.overlayFile(), null);
  const v = b.import(bytes(sign(basePack({ overlay: { type: 'png', data: PNG.toString('base64'), strength: 15 } }), priv)));
  assert.match(v.overlay.url, /^\/branding\/overlay\?v=/);
  assert.equal(v.overlay.strength, 15);
  assert.ok(fs.existsSync(path.join(dir, 'branding', 'overlay.png')));
  assert.equal(b.overlayFile().type, 'image/png');
  // changing the picture after signing breaks the signature
  const signed = sign(basePack({ overlay: { type: 'png', data: PNG.toString('base64'), strength: 15 } }), priv);
  signed.overlay.strength = 40;
  assert.throws(() => b.import(bytes(signed)), /changed after it was signed/);
  b.remove();
  assert.ok(!fs.existsSync(path.join(dir, 'branding')));
});

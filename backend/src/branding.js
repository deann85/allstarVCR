'use strict';
/**
 * Branding packs: a club's logo, name and colours, applied across the dashboard, the stream card and
 * Scene picture, and the public widget. A pack is one JSON file (.aslpack) made by the publisher with
 * tools/make-branding-pack.js and signed with an Ed25519 key; the matching public key is built into
 * the app (branding-keys.json). The signature proves who made the pack and that it was not changed.
 * (The code is MIT licensed, so this is authenticity, not copy protection.)
 *
 *   { manifest: { app: 'allstarVCR', format: 1, issuedTo, issuedAt },
 *     club:   { name, shortName, tagline, website },
 *     colors: { accent, second, page, panel, text, live, light },    // #rrggbb
 *     logo:   { type: 'png'|'svg', data: <base64> },
 *     card:   { data: <base64 PNG 1280x720> } | null,
 *     overlay: { type: 'png'|'jpg'|'webp', data: <base64>, strength: 0-40 } | null,   // picture shown faintly on the dashboard panels
 *     keyId, signature: <base64> }
 *
 * Stored in settings.branding (what browsers need) with the files in DATA_DIR/branding/.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

const HEX = /^#[0-9a-fA-F]{6}$/;
const MAX_LOGO = 300 * 1024;
const MAX_CARD = 2 * 1024 * 1024;
const MAX_OVERLAY = 400 * 1024;
const MAX_STRENGTH = 40;
const OVERLAY_TYPES = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' };
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const FONTS = ['/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf', '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf'];

const bad = (msg) => Object.assign(new Error(msg), { status: 400 });
const text = (v, max) => String(v ?? '').replace(/[\r\n\0<>]/g, ' ').trim().slice(0, max);

/** Same bytes on both sides of the signature: keys sorted at every level. */
function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v)
      .filter((k) => v[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v);
}
const signedPart = (pack) => {
  const { signature, ...rest } = pack; // eslint-disable-line no-unused-vars
  return Buffer.from(canonical(rest));
};

function sign(pack, privateKeyPem) {
  const unsigned = { ...pack };
  delete unsigned.signature;
  return { ...unsigned, signature: crypto.sign(null, Buffer.from(canonical(unsigned)), privateKeyPem).toString('base64') };
}

function svgSafe(buf) {
  const s = buf.toString('utf8');
  if (!/^\s*(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*<svg[\s>]/i.test(s)) return false;
  return !/<script|<foreignObject|<iframe|<embed|<object|\son\w+\s*=|javascript:|data:text\/html|<!ENTITY|<!DOCTYPE[^>]*\[/i.test(s);
}

/** The picture laid over dashboard panels: checks the file really is that type (not just its name). */
function overlayOk(type, buf) {
  if (type === 'png') return buf.subarray(0, 8).equals(PNG);
  if (type === 'jpg') return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  if (type === 'webp') return buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP';
  return false;
}

/** Checks everything in a parsed pack and returns clean values. Throws a 400 with a plain message. */
function validate(pack) {
  if (!pack || typeof pack !== 'object') throw bad('This is not a branding pack.');
  const m = pack.manifest || {};
  if (m.app !== 'allstarVCR' || m.format !== 1) throw bad('This is not an allstarVCR branding pack (or it is from a newer version).');
  const c = pack.club || {};
  const name = text(c.name, 60);
  if (!name) throw bad('The pack has no club name.');
  const colors = {};
  for (const k of ['accent', 'second', 'page', 'panel', 'text', 'live']) {
    if (!HEX.test(String(pack.colors?.[k] ?? ''))) throw bad(`The pack's ${k} colour is not a #rrggbb value.`);
    colors[k] = pack.colors[k].toLowerCase();
  }
  colors.light = Boolean(pack.colors?.light);
  const lg = pack.logo;
  if (!lg || !['png', 'svg'].includes(lg.type) || typeof lg.data !== 'string') throw bad('The pack has no logo (PNG or SVG).');
  const logo = Buffer.from(lg.data, 'base64');
  if (!logo.length || logo.length > MAX_LOGO) throw bad('The logo is empty or larger than 300 KB.');
  if (lg.type === 'png' && !logo.subarray(0, 8).equals(PNG)) throw bad('The logo is not a PNG file.');
  if (lg.type === 'svg' && !svgSafe(logo)) throw bad('The SVG logo is not allowed (it contains scripts or is not an SVG).');
  let card = null;
  if (pack.card?.data) {
    card = Buffer.from(pack.card.data, 'base64');
    if (!card.subarray(0, 8).equals(PNG) || card.length > MAX_CARD) throw bad('The stream card must be a PNG of at most 2 MB.');
  }
  let overlay = null;
  if (pack.overlay?.data) {
    const o = pack.overlay;
    if (!OVERLAY_TYPES[o.type] || typeof o.data !== 'string') throw bad('The panel picture must be a PNG, JPG or WebP.');
    const buf = Buffer.from(o.data, 'base64');
    if (!buf.length || buf.length > MAX_OVERLAY) throw bad('The panel picture is empty or larger than 400 KB.');
    if (!overlayOk(o.type, buf)) throw bad(`The panel picture is not a real ${o.type.toUpperCase()} file.`);
    const n = Number(o.strength);
    overlay = { type: o.type, buf, strength: Math.max(0, Math.min(MAX_STRENGTH, Math.round(Number.isFinite(n) ? n : 12))) };
  }
  return {
    club: { name, shortName: text(c.shortName, 20) || name.slice(0, 20), tagline: text(c.tagline, 120), website: /^https?:\/\/[^\s"'<>]{3,200}$/.test(String(c.website || '')) ? c.website : '' },
    colors,
    logo: { type: lg.type, buf: logo },
    card,
    overlay,
    issuedTo: text(m.issuedTo, 80),
    issuedAt: text(m.issuedAt, 40),
  };
}

/** Where a pack's signature is accepted: the keys built into the app plus any the owner added. */
function loadKeys(extraFile) {
  const out = {};
  const add = (file) => {
    try {
      Object.assign(out, JSON.parse(fs.readFileSync(file, 'utf8')).keys || {});
    } catch {
      /* no such file */
    }
  };
  add(path.join(__dirname, 'branding-keys.json'));
  if (extraFile) add(extraFile);
  return out;
}

class Branding {
  constructor({ store, cfg, keys, allowUnsigned = false }) {
    Object.assign(this, { store, cfg, allowUnsigned });
    this.dir = path.join(cfg.dataDir, 'branding');
    this.keys = keys || loadKeys(path.join(cfg.dataDir, 'branding-keys.json'));
  }

  get current() {
    return this.store.data.settings.branding || null;
  }

  /** What browsers get (publicConfig): no file paths. */
  view() {
    const b = this.current;
    if (!b) return null;
    return {
      name: b.name,
      shortName: b.shortName,
      tagline: b.tagline,
      website: b.website,
      colors: b.colors,
      logo: `/branding/logo?v=${b.rev}`,
      overlay: b.overlayType ? { url: `/branding/overlay?v=${b.rev}`, strength: b.overlayStrength } : null,
      rev: b.rev,
      issuedTo: b.issuedTo,
      signedBy: b.signedBy,
      code: b.code || '',
    };
  }

  status() {
    return { active: this.view(), signedOnly: !this.allowUnsigned, trustedKeys: Object.keys(this.keys) };
  }

  /** Imports a pack file (the raw bytes). */
  import(buf) {
    let pack;
    try {
      pack = JSON.parse(Buffer.from(buf).toString('utf8'));
    } catch {
      throw bad('This is not a branding pack file.');
    }
    const clean = validate(pack);
    let signedBy = '';
    const pem = this.keys[pack.keyId];
    if (pack.signature && pem) {
      let ok = false;
      try {
        ok = crypto.verify(null, signedPart(pack), pem, Buffer.from(String(pack.signature), 'base64'));
      } catch {
        ok = false;
      }
      if (!ok) throw bad('The pack was changed after it was signed, or its signature is damaged.');
      signedBy = String(pack.keyId);
    } else if (!this.allowUnsigned) {
      throw bad(pack.signature ? 'The pack was signed with a key this node does not trust.' : 'The pack is not signed.');
    }
    fs.rmSync(this.dir, { recursive: true, force: true });
    fs.mkdirSync(this.dir, { recursive: true });
    fs.writeFileSync(path.join(this.dir, `logo.${clean.logo.type}`), clean.logo.buf);
    if (clean.card) fs.writeFileSync(path.join(this.dir, 'stream-card.png'), clean.card);
    if (clean.overlay) fs.writeFileSync(path.join(this.dir, `overlay.${clean.overlay.type}`), clean.overlay.buf);
    this.store.data.settings.branding = {
      ...clean.club,
      colors: clean.colors,
      logoType: clean.logo.type,
      hasCard: Boolean(clean.card),
      overlayType: clean.overlay?.type || '',
      overlayStrength: clean.overlay?.strength ?? 0,
      issuedTo: clean.issuedTo,
      issuedAt: clean.issuedAt,
      signedBy,
      rev: Date.now().toString(36),
    };
    this.store.save();
    return this.view();
  }

  /**
   * "Club code": downloads that club's pack from the allstarVCR server (UPDATE_URL/clubs/<code>.aslpack)
   * and imports it like any other pack (so it must be signed). A code is letters, digits and dashes.
   */
  async importCode(raw, fetchImpl = globalThis.fetch) {
    const code = String(raw ?? '').trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]{1,31}$/.test(code)) throw bad('A club code is 2 to 32 letters, numbers or dashes, like ERVARC.');
    const base = String(this.cfg.updateUrl || '').replace(/\/+$/, '');
    if (!base) throw bad('Club codes are turned off on this node (UPDATE_URL is empty). Import the pack file instead.');
    let res;
    try {
      res = await fetchImpl(`${base}/clubs/${code}.aslpack`, { signal: AbortSignal.timeout(15000), headers: { 'User-Agent': 'allstarVCR-branding' } });
    } catch {
      throw bad('Could not reach the allstarVCR server. Check the internet connection and try again.');
    }
    if (res.status === 404) throw bad(`There is no club with the code "${code.toUpperCase()}". Check the spelling, or ask your club for the code.`);
    if (!res.ok) throw bad(`The allstarVCR server answered ${res.status}. Try again later.`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > 6 * 1024 * 1024) throw bad('That pack is too large.');
    const v = this.import(buf);
    this.store.data.settings.branding.code = code;
    this.store.save();
    return { ...v, code };
  }

  remove() {
    delete this.store.data.settings.branding;
    fs.rmSync(this.dir, { recursive: true, force: true });
    this.store.save();
    return null;
  }

  logoFile() {
    const b = this.current;
    return b ? { file: path.join(this.dir, `logo.${b.logoType}`), type: b.logoType === 'svg' ? 'image/svg+xml' : 'image/png' } : null;
  }

  overlayFile() {
    const b = this.current;
    return b?.overlayType ? { file: path.join(this.dir, `overlay.${b.overlayType}`), type: OVERLAY_TYPES[b.overlayType] } : null;
  }

  /** The logo as a data: address (the public widget has no other way to load a picture). */
  logoDataUri() {
    const l = this.logoFile();
    if (!l) return '';
    try {
      return `data:${l.type};base64,${fs.readFileSync(l.file).toString('base64')}`;
    } catch {
      return '';
    }
  }

  /** The YouTube/stream picture: the pack's own card, or one made from the logo, name and colours. */
  async cardFile(ffmpegBin = 'ffmpeg') {
    const b = this.current;
    if (!b) return null;
    const given = path.join(this.dir, 'stream-card.png');
    if (b.hasCard && fs.existsSync(given)) return given;
    const made = path.join(this.dir, `made-${b.rev}.png`);
    if (fs.existsSync(made)) return made;
    const font = FONTS.find((f) => fs.existsSync(f));
    if (!font) return null;
    const esc = (t) => t.replace(/[\\:'%]/g, (c) => `\\${c}`);
    const hex = (h) => `0x${h.slice(1)}`;
    const logo = b.logoType === 'png' ? path.join(this.dir, 'logo.png') : null;
    const chain = [
      `drawtext=fontfile=${font}:text='${esc(b.name)}':fontcolor=${hex(b.colors.text)}:fontsize=64:x=(w-text_w)/2:y=${logo ? 400 : 250}`,
      b.tagline ? `drawtext=fontfile=${font}:text='${esc(b.tagline)}':fontcolor=${hex(b.colors.accent)}:fontsize=30:x=(w-text_w)/2:y=${logo ? 490 : 340}` : null,
      `drawbox=x=0:y=0:w=iw:h=18:color=${hex(b.colors.accent)}:t=fill`,
    ]
      .filter(Boolean)
      .join(',');
    const filter = logo ? `[1:v]scale=-1:260[lg];[0:v][lg]overlay=(W-w)/2:90,${chain}` : `[0:v]${chain}`;
    const args = ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `color=c=${hex(b.colors.page)}:s=1280x720`, ...(logo ? ['-i', logo] : []), '-filter_complex', filter, '-frames:v', '1', made];
    return new Promise((resolve) => execFile(ffmpegBin, args, { timeout: 30000 }, (e) => resolve(e ? null : made)));
  }
}

module.exports = { Branding, validate, sign, canonical, loadKeys, svgSafe };

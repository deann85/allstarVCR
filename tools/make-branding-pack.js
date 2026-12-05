#!/usr/bin/env node
'use strict';
/**
 * Makes a signed branding pack for a club.
 *
 *   node tools/make-branding-pack.js --club "Nashville ARC" --logo logo.png \
 *        --accent "#e11d48" --page "#0b1220" [--second "#38bdf8"] [--panel "#121b2e"] [--text "#f1f5f9"] \
 *        [--live "#ef4444"] [--light] [--short NARC] [--tagline "Serving Middle Tennessee"] \
 *        [--website https://narc.example] [--card card.png] [--overlay picture.(png|jpg|webp)] [--overlay-strength 12] [--issued-to "NARC treasurer"] \
 *        [--key publisher-1] [--out narc.aslpack]
 *
 * Needs the private key made by tools/branding-keygen.js. Only --club, --logo, --accent and --page are
 * required: the other colours are worked out from those, and contrast problems are reported.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { sign, validate } = require('../backend/src/branding');

const args = {};
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  if (!argv[i].startsWith('--')) continue;
  const k = argv[i].slice(2);
  args[k] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
}
const die = (m) => {
  console.error(m);
  process.exit(1);
};
if (!args.club || !args.logo || !args.accent || !args.page) die('Needs --club, --logo, --accent and --page. See the top of this file.');

const rgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const hex = (c) => `#${c.map((n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0')).join('')}`;
const mix = (a, b, t) => hex(rgb(a).map((n, i) => n + (rgb(b)[i] - n) * t));
const lum = (h) => {
  const [r, g, b] = rgb(h).map((n) => {
    const x = n / 255;
    return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a, b) => {
  const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m);
  return (x + 0.05) / (y + 0.05);
};
for (const k of ['accent', 'page', 'second', 'panel', 'text', 'live']) if (args[k] && !/^#[0-9a-fA-F]{6}$/.test(args[k])) die(`--${k} must look like #rrggbb`);

const light = Boolean(args.light);
const page = args.page.toLowerCase();
const colors = {
  accent: args.accent.toLowerCase(),
  page,
  panel: (args.panel || mix(page, light ? '#000000' : '#ffffff', 0.06)).toLowerCase(),
  text: (args.text || (light ? '#111827' : '#f1f5f9')).toLowerCase(),
  second: (args.second || mix(args.accent, light ? '#000000' : '#ffffff', 0.35)).toLowerCase(),
  live: (args.live || '#ef4444').toLowerCase(),
  light,
};
const warn = [];
if (contrast(colors.text, colors.page) < 7) warn.push(`Text on the page background is hard to read (contrast ${contrast(colors.text, colors.page).toFixed(1)}, want 7+).`);
if (contrast(colors.accent, colors.page) < 3) warn.push(`The accent colour is faint on the page background (contrast ${contrast(colors.accent, colors.page).toFixed(1)}, want 3+).`);
if (contrast(colors.live, colors.page) < 3) warn.push('The "live" red is faint on the page background.');

const logoPath = path.resolve(args.logo);
const logoBuf = fs.readFileSync(logoPath);
const logoType = /\.svg$/i.test(logoPath) ? 'svg' : 'png';
const keyId = typeof args.key === 'string' ? args.key : 'publisher-1';
const keyFile = path.join(os.homedir(), '.config', 'allstarvcr-signing', `branding-${keyId}.pem`);
if (!fs.existsSync(keyFile)) die(`No private key at ${keyFile}. Run: node tools/branding-keygen.js ${keyId}`);

const pack = sign(
  {
    manifest: { app: 'allstarVCR', format: 1, issuedTo: typeof args['issued-to'] === 'string' ? args['issued-to'] : '', issuedAt: new Date().toISOString().slice(0, 10) },
    club: { name: String(args.club), shortName: typeof args.short === 'string' ? args.short : '', tagline: typeof args.tagline === 'string' ? args.tagline : '', website: typeof args.website === 'string' ? args.website : '' },
    colors,
    logo: { type: logoType, data: logoBuf.toString('base64') },
    card: args.card ? { data: fs.readFileSync(path.resolve(args.card)).toString('base64') } : null,
    overlay: args.overlay
      ? { type: ({ '.png': 'png', '.jpg': 'jpg', '.jpeg': 'jpg', '.webp': 'webp' })[path.extname(String(args.overlay)).toLowerCase()] || die('--overlay must be a PNG, JPG or WebP'), data: fs.readFileSync(path.resolve(args.overlay)).toString('base64'), strength: Number(args['overlay-strength'] ?? 12) }
      : null,
    keyId,
  },
  fs.readFileSync(keyFile)
);
try {
  validate(pack);
} catch (e) {
  die(`The pack would be refused: ${e.message}`);
}
const out = typeof args.out === 'string' ? args.out : `${String(args.club).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}.aslpack`;
fs.writeFileSync(out, JSON.stringify(pack));
console.log(`wrote ${out} (${Math.round(fs.statSync(out).size / 1024)} KB), signed with ${keyId}`);
console.log(`colours: ${Object.entries(colors).map(([k, v]) => `${k} ${v}`).join(', ')}`);
for (const w of warn) console.log(`WARNING: ${w}`);

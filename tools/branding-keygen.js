#!/usr/bin/env node
'use strict';
/**
 * Makes the publisher's signing key for branding packs.
 *   node tools/branding-keygen.js [key-id]
 * The PRIVATE key is written to ~/.config/allstarvcr-signing/branding-<id>.pem (mode 600): keep it on
 * your own computer and back it up; never commit it. The PUBLIC key is added to
 * backend/src/branding-keys.json, which ships with the app so nodes can verify your packs.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const id = (process.argv[2] || 'publisher-1').replace(/[^A-Za-z0-9_.-]/g, '');
const dir = path.join(os.homedir(), '.config', 'allstarvcr-signing');
const priv = path.join(dir, `branding-${id}.pem`);
if (fs.existsSync(priv)) {
  console.error(`${priv} already exists: not overwriting. Pick another key id.`);
  process.exit(1);
}
const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
fs.writeFileSync(priv, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
const keysFile = path.join(__dirname, '..', 'backend', 'src', 'branding-keys.json');
let all = { keys: {} };
try {
  all = JSON.parse(fs.readFileSync(keysFile, 'utf8'));
} catch {
  /* first key */
}
all.keys[id] = publicKey.export({ type: 'spki', format: 'pem' });
fs.writeFileSync(keysFile, `${JSON.stringify(all, null, 2)}\n`);
console.log(`private key: ${priv}\npublic key added to ${keysFile}\nCommit the public key file; back up the private key.`);

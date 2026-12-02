'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const r = require('../src/remember');

const secret = Buffer.alloc(32, 7);

test('a token is valid for the login it was made for', () => {
  const t = r.makeToken(secret, 'admin', 'hunter22');
  const left = r.tokenSecondsLeft(t, secret, 'admin', 'hunter22');
  assert.ok(left > (r.DAYS - 1) * 86400);
  assert.equal(r.needsRenewal(left), false);
});

test('changing the password or user, or another key, invalidates it', () => {
  const t = r.makeToken(secret, 'admin', 'hunter22');
  assert.equal(r.tokenSecondsLeft(t, secret, 'admin', 'newpass99'), 0);
  assert.equal(r.tokenSecondsLeft(t, secret, 'root', 'hunter22'), 0);
  assert.equal(r.tokenSecondsLeft(t, Buffer.alloc(32, 8), 'admin', 'hunter22'), 0);
});

test('expired, tampered and junk tokens are refused', () => {
  const old = r.makeToken(secret, 'admin', 'pw', Date.now() - (r.DAYS + 1) * 86400 * 1000);
  assert.equal(r.tokenSecondsLeft(old, secret, 'admin', 'pw'), 0);
  const t = r.makeToken(secret, 'admin', 'pw');
  const [v, exp, sig] = t.split('.');
  assert.equal(r.tokenSecondsLeft(`${v}.${Number(exp) + 999}.${sig}`, secret, 'admin', 'pw'), 0);
  for (const junk of ['', 'v1', 'v1..', 'x.y.z', `${t}x`]) assert.equal(r.tokenSecondsLeft(junk, secret, 'admin', 'pw'), 0);
});

test('near expiry asks for renewal', () => {
  const t = r.makeToken(secret, 'admin', 'pw', Date.now() - (r.DAYS - 10) * 86400 * 1000);
  const left = r.tokenSecondsLeft(t, secret, 'admin', 'pw');
  assert.ok(left > 0);
  assert.equal(r.needsRenewal(left), true);
});

test('reads the cookie among others', () => {
  assert.equal(r.readCookie({ headers: { cookie: 'a=1; avcr_login=v1.5.abc; b=2' } }), 'v1.5.abc');
  assert.equal(r.readCookie({ headers: {} }), '');
  assert.equal(r.readCookie({ headers: { cookie: 'xavcr_login=1' } }), '');
});

test('cookie attributes', () => {
  const h = r.cookieHeader('tok');
  assert.match(h, /HttpOnly/);
  assert.match(h, /SameSite=Lax/);
  assert.doesNotMatch(h, /Secure/);
  assert.match(r.cookieHeader('tok', { secure: true }), /; Secure$/);
  assert.match(r.cookieHeader('', { maxAge: 0 }), /Max-Age=0/);
});

test('the signing key is created once and kept', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avcr-remember-'));
  const a = r.loadSecret(dir);
  const b = r.loadSecret(dir);
  assert.ok(a.equals(b));
  assert.equal(fs.statSync(path.join(dir, 'remember-secret')).mode & 0o777, 0o600);
  fs.rmSync(dir, { recursive: true });
});

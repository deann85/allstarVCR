'use strict';
/**
 * "Remember this browser": after a successful dashboard login (HTTP Basic), the server sets a signed
 * cookie so the browser isn't asked again after it is closed and reopened.
 *
 * The token is `v1.<expiry seconds>.<HMAC-SHA256>`, signed with a random key kept in DATA_DIR and
 * computed over the expiry, the login name and the password. So:
 *   - changing DASHBOARD_ADMIN_USER or DASHBOARD_ADMIN_PASSWORD logs out every remembered browser;
 *   - deleting DATA_DIR/remember-secret does the same;
 *   - nothing secret is stored in the cookie itself.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const COOKIE = 'avcr_login';
const FORGOT = 'avcr_forgot'; // session cookie set by "Forget this browser"
const DAYS = 365;
const RENEW_DAYS = 30; // re-issue when fewer than this many days are left

/** Reads the signing key from DATA_DIR, creating it (0600) the first time. */
function loadSecret(dataDir) {
  const file = path.join(dataDir, 'remember-secret');
  try {
    const s = fs.readFileSync(file);
    if (s.length >= 32) return s;
  } catch {
    /* first run */
  }
  const s = crypto.randomBytes(32);
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(file, s, { mode: 0o600 });
  return s;
}

const sign = (secret, exp, user, password) =>
  crypto.createHmac('sha256', secret).update(`v1.${exp}.${user}\0${password}`).digest('base64url');

function makeToken(secret, user, password, now = Date.now()) {
  const exp = Math.floor(now / 1000) + DAYS * 86400;
  return `v1.${exp}.${sign(secret, exp, user, password)}`;
}

/** Seconds left on a valid token, or 0 if it is missing, expired, or not signed for this login. */
function tokenSecondsLeft(token, secret, user, password, now = Date.now()) {
  const m = /^v1\.(\d{1,12})\.([A-Za-z0-9_-]{43})$/.exec(String(token || ''));
  if (!m) return 0;
  const left = Number(m[1]) - Math.floor(now / 1000);
  if (left <= 0) return 0;
  const want = Buffer.from(sign(secret, m[1], user, password));
  const got = Buffer.from(m[2]);
  return got.length === want.length && crypto.timingSafeEqual(got, want) ? left : 0;
}

function readCookie(req, name = COOKIE) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return '';
}

/** Set-Cookie value. Secure only over https: most dashboards are plain http on the LAN. */
function cookieHeader(value, { secure = false, maxAge = DAYS * 86400 } = {}) {
  return `${COOKIE}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
}

const needsRenewal = (secondsLeft) => secondsLeft < RENEW_DAYS * 86400;

module.exports = { COOKIE, FORGOT, DAYS, loadSecret, makeToken, tokenSecondsLeft, readCookie, cookieHeader, needsRenewal };

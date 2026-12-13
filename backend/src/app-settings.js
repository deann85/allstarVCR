'use strict';
/**
 * Operator-adjustable behavior, edited on the Settings page and stored in db.json
 * (settings.app). Every value has a recommended default, so a fresh install behaves well and
 * "Reset to recommended" always has something to go back to.
 *
 * Station identity, AMI and the dashboard login stay in .env (they need a restart).
 */
const { HttpError } = require('./validate');

// Recommended values. Keep in sync with the descriptions on the Settings page.
const RECOMMENDED = {
  scheduler: {
    // Before a scheduled connect, disconnect what earlier schedules linked, so two nets never overlap
    // on the node (best practice: clear the old link before bringing up the new one).
    dropBeforeConnect: true,
    // How many minutes before the connect the drop happens (gives the old link time to close).
    dropLeadMinutes: 1,
    // 'scheduled': only links made by schedules (hand-made links stay up). 'all': every link.
    dropScope: 'scheduled',
    // A scheduled connect/disconnect that fails is retried this many times in total...
    attempts: 3,
    // ...waiting this long between tries.
    retryDelaySec: 10,
    // After a scheduled connect is sent, wait this long for the link to come up before trying again
    // (app_rpt accepts the command even when the far node never answers). 0 = don't check.
    verifySec: 30,
  },
  recorder: {
    // Manual recordings stop by themselves after this long (scheduled ones use the schedule's end).
    maxMinutes: 180,
    // A scheduled recording starts this long after the link connects, so it doesn't catch the
    // "connected" announcement.
    startDelaySec: 4,
    // Cut dead air from finished recordings: 'edges' (before the net starts and after it ends),
    // 'gaps' (also pauses over 6 seconds between transmissions, shortened to 2), or 'off'.
    trimSilence: 'gaps',
    // A scheduled recording with less than this many seconds of sound (not length) is discarded as an
    // empty net. 0 = keep everything. Recordings started by hand are always kept.
    minNetSoundSec: 180,
    // A schedule is flagged as a possible replacement after this many empty nets in a row.
    flagAfterMisses: 2,
  },
  listen: {
    // The shared listening call to the node hangs up this long after the last listener stops.
    idleHangupSec: 10,
  },
  talk: {
    // Talk from a browser's microphone (needs a dashboard login, and https for the microphone).
    enabled: true,
    // A transmission from the browser is cut off after this long (time-out timer).
    maxSeconds: 180,
  },
  terminal: {
    // Settings -> Terminal: a shell in the browser (home network and dashboard login only; it asks
    // for a Linux account's own password).
    enabled: true,
  },
  dashboard: {
    // Serve the dashboard over https with the node's own (self-signed) certificate: browsers then
    // allow the microphone. Each device warns once about the certificate. Off: plain http.
    https: false,
  },
  weather: {
    // The weather card on the Dashboard (the station's own weather station, or the NWS).
    card: true,
  },
  announce: {
    // A scheduled announcement plays once the channel (receiver, transmitter and every link) has
    // been quiet this long, so it never cuts into a conversation...
    quietSec: 5,
    // ...and is skipped if the channel stays busy this long.
    maxWaitMin: 3,
  },
};

const LIMITS = {
  scheduler: {
    dropLeadMinutes: [1, 15],
    attempts: [1, 5],
    retryDelaySec: [2, 120],
    verifySec: [0, 120],
  },
  recorder: {
    maxMinutes: [5, 720],
    startDelaySec: [0, 30],
    minNetSoundSec: [0, 1800],
    flagAfterMisses: [1, 20],
  },
  listen: {
    idleHangupSec: [0, 300],
  },
  talk: {
    maxSeconds: [30, 600],
  },
  announce: {
    quietSec: [1, 30],
    maxWaitMin: [1, 30],
  },
};

const SCOPES = ['scheduled', 'all'];
const TRIM_MODES = ['edges', 'gaps', 'off'];

/** Current settings: stored values over the recommended defaults (new keys appear automatically). */
function current(stored = {}) {
  const out = {};
  for (const [sec, defs] of Object.entries(RECOMMENDED)) out[sec] = { ...defs, ...(stored?.[sec] || {}) };
  return out;
}

function int(v, [min, max], label) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new HttpError(400, `${label} must be a whole number from ${min} to ${max}`);
  return n;
}

/** Validates a partial update ({ scheduler: { dropLeadMinutes: 2 } }) and returns the merged result. */
function update(stored, patch) {
  if (!patch || typeof patch !== 'object') throw new HttpError(400, 'Expected a settings object');
  const next = current(stored);
  for (const [sec, vals] of Object.entries(patch)) {
    if (!(sec in RECOMMENDED)) throw new HttpError(400, `Unknown settings section "${sec}"`);
    if (!vals || typeof vals !== 'object') throw new HttpError(400, `Settings "${sec}" must be an object`);
    for (const [k, v] of Object.entries(vals)) {
      if (!(k in RECOMMENDED[sec])) throw new HttpError(400, `Unknown setting "${sec}.${k}"`);
      const def = RECOMMENDED[sec][k];
      if (typeof def === 'boolean') {
        if (typeof v !== 'boolean') throw new HttpError(400, `${sec}.${k} must be true or false`);
        next[sec][k] = v;
      } else if (k === 'dropScope') {
        if (!SCOPES.includes(v)) throw new HttpError(400, `scheduler.dropScope must be one of: ${SCOPES.join(', ')}`);
        next[sec][k] = v;
      } else if (k === 'trimSilence') {
        if (!TRIM_MODES.includes(v)) throw new HttpError(400, `recorder.trimSilence must be one of: ${TRIM_MODES.join(', ')}`);
        next[sec][k] = v;
      } else {
        next[sec][k] = int(v, LIMITS[sec][k], `${sec}.${k}`);
      }
    }
  }
  return next;
}

module.exports = { RECOMMENDED, LIMITS, SCOPES, TRIM_MODES, current, update };

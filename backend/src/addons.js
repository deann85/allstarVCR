'use strict';
/**
 * Settings -> Add-ons: other programs allstarVCR can install next to itself. They are separate
 * programs from their own repositories; allstarVCR only installs, updates and removes them through
 * the root helper (bin/node-manage.sh -> bin/hamvcr-addon.sh) and links to them.
 *
 * hamVCR (hamvcr.com, GPL-3.0): records DMR, System Fusion, P25, NXDN and M17. It runs as its own
 * service with its own dashboard (port 8073 by default); allstarVCR talks to it over HTTP only.
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const { execFile } = require('child_process');

/** The installed version of a Debian package, or null. */
function dpkgVersion(pkg) {
  return new Promise((resolve) =>
    execFile('dpkg-query', ['-W', '-f=${Status}\t${Version}', pkg], { timeout: 5000 }, (err, out) => {
      if (err) return resolve(null);
      const [status, version] = String(out).split('\t');
      resolve(status.endsWith('ok installed') && version ? version : null);
    })
  );
}

/** True when something answers 200 on 127.0.0.1:port/api/status within 2 s. */
function probe(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/api/status', timeout: 2000 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.on('error', () => resolve(false));
  });
}

/**
 * Can DVSwitch (DMR, Fusion, P25, NXDN) be installed here? Same rule as hamVCR's own
 * "hamvcr-setup dvswitch-check": Debian or Raspberry Pi OS bookworm/trixie on amd64, arm64 or armhf.
 */
function dvswitchSupported(osRelease = '/etc/os-release', arch = process.arch) {
  let text = '';
  try {
    text = fs.readFileSync(osRelease, 'utf8');
  } catch {
    return false;
  }
  const get = (k) => (text.match(new RegExp(`^${k}="?([^"\\n]*)"?$`, 'm')) || [])[1] || '';
  const id = get('ID');
  const like = get('ID_LIKE');
  if (id === 'ubuntu' || /ubuntu/.test(like)) return false;
  if (!(id === 'debian' || id === 'raspbian' || /debian/.test(like))) return false;
  if (!['bookworm', 'trixie'].includes(get('VERSION_CODENAME'))) return false;
  return ['x64', 'arm64', 'arm'].includes(arch);
}

/** The port the helper recorded when it installed hamVCR (DATA_DIR/hamvcr-addon.json), else 8073. */
function hamvcrPort(cfg) {
  try {
    const { port } = JSON.parse(fs.readFileSync(path.join(cfg.dataDir, 'hamvcr-addon.json'), 'utf8'));
    if (Number.isInteger(port) && port > 0 && port < 65536) return port;
  } catch {
    /* not recorded */
  }
  return 8073;
}

/** { installed, version, running, port } */
async function hamvcrState(cfg) {
  const port = hamvcrPort(cfg);
  if (cfg.ami?.mock) {
    let version = null;
    try {
      version = JSON.parse(fs.readFileSync(path.join(cfg.dataDir, 'mock-hamvcr.json'), 'utf8')).version || null;
    } catch {
      /* not "installed" */
    }
    return { installed: Boolean(version), version, running: Boolean(version), port };
  }
  const version = await dpkgVersion('hamvcr');
  return { installed: Boolean(version), version, running: version ? await probe(port) : false, port };
}

module.exports = { hamvcrState, hamvcrPort, dvswitchSupported, probe };

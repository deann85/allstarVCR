'use strict';
/**
 * Adds and removes spare AllStar nodes from the Settings page, without the operator typing commands.
 *
 * The dashboard runs as a non-root user and can't edit /etc/asterisk. Like "Update now", it writes a
 * request file, DATA_DIR/node-request.json, and a root-side systemd path unit (<service>-node.path,
 * installed by install.sh) runs bin/node-manage.sh. That script uses AllStarLink's own node-setup
 * functions (the code behind "sudo asl-menu"), then writes DATA_DIR/node-result.json.
 *
 *   add      -> new "HUB node w/no radio interface" (no radio, can't transmit) + registration
 *   remove   -> the node's configuration is removed
 *   restart  -> restarts Asterisk, which a new or removed node needs
 *
 * Asterisk is only restarted when nothing would be cut off (no recording, no one listening, no
 * links, no schedule about to run), unless the operator presses "Restart now".
 */
const fs = require('fs');
const path = require('path');
const { randomBytes } = require('crypto');
const { upcoming } = require('./occurrences');
const { NODE_RE } = require('./nodes');

const PASSWORD_RE = /^[0-9a-zA-Z_-]{6,40}$/;
const WG_KEY_RE = /^[A-Za-z0-9+/]{43}=$/;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class NodeManager {
  /** ctx: { cfg, store, nodes, control, recorder, listeners: () => count, onChange } */
  constructor(ctx) {
    Object.assign(this, ctx);
    this.pending = null; // the request being worked on
    this.timer = null;
    this.idleTimer = null;
    this.restartBusy = false;
  }

  get requestFile() {
    return path.join(this.cfg.dataDir, 'node-request.json');
  }
  get resultFile() {
    return path.join(this.cfg.dataDir, 'node-result.json');
  }

  get saved() {
    const s = this.store.data.settings;
    if (!s.nodeSetup || typeof s.nodeSetup !== 'object') s.nodeSetup = { restartNeeded: false, lastResult: null };
    return s.nodeSetup;
  }

  /** True when this install has the root helper (packaged installs from 1.2 on), or in mock mode. */
  get helperInstalled() {
    return Boolean(this.cfg.ami?.mock) || fs.existsSync(this.cfg.nodeHelperUnit);
  }

  get info() {
    return {
      helperInstalled: this.helperInstalled,
      busy: this.pending
        ? { action: this.pending.action, number: this.pending.number || '', ...(this.pending.mode ? { mode: this.pending.mode } : {}), ...(this.pending.uuid ? { uuid: this.pending.uuid } : {}) }
        : null,
      restartNeeded: Boolean(this.saved.restartNeeded),
      idle: this.idleReason() === '',
      waitingFor: this.idleReason(),
      lastResult: this.saved.lastResult,
    };
  }

  // ------------------------------------------------------------ requests

  /**
   * sameAs: a registered node of this station whose node password to reuse (AllStarLink gives every
   * node on one server the same password). The root helper copies it from Asterisk's registration,
   * so it never passes through the dashboard. Used only when no password is given.
   */
  _validateAdd(number, password, sameAs = '') {
    number = String(number || '').trim();
    password = String(password || '').trim();
    sameAs = String(sameAs || '').trim();
    if (!NODE_RE.test(number)) throw Object.assign(new Error('The node number should be 4 to 7 digits.'), { status: 400 });
    if (this.nodes.isLocal(number) || this.nodes.asterisk?.includes(number)) {
      throw Object.assign(new Error(`Node ${number} is already set up on this station.`), { status: 409 });
    }
    const priv = Number(number) < 2000;
    if (priv) return { number, password: '', sameAs: '' };
    if (!password && sameAs) {
      if (!NODE_RE.test(sameAs) || !this.nodes.isLocal(sameAs) || Number(sameAs) < 2000) {
        throw Object.assign(new Error(`Node ${sameAs} is not a registered node of this station, so its password can't be reused. Enter the node password.`), { status: 400 });
      }
      return { number, password: '', sameAs };
    }
    if (!PASSWORD_RE.test(password)) {
      throw Object.assign(new Error('Enter the node password from the AllStarLink portal (letters and numbers, at least 6).'), { status: 400 });
    }
    return { number, password, sameAs: '' };
  }

  add({ number, password, sameAs }) {
    const v = this._validateAdd(number, password, sameAs);
    return this._request({ action: 'add', ...v });
  }

  remove(number) {
    number = String(number || '');
    if (number === this.nodes.main) throw Object.assign(new Error("The main node can't be removed here."), { status: 400 });
    if (!this.nodes.isSpare(number)) throw Object.assign(new Error(`Node ${number} is not a recording node of this station.`), { status: 404 });
    if (this.recorder.list.some((r) => r.status === 'recording' && r.node === number)) {
      throw Object.assign(new Error(`Node ${number} is recording right now. Try again when it has finished.`), { status: 409 });
    }
    if (this.nodes.isFromEnv(number)) {
      throw Object.assign(new Error(`Node ${number} comes from EXTRA_NODES in the settings file; remove it there.`), { status: 409 });
    }
    return this._request({ action: 'remove', number });
  }

  // ------------------------------------------------------------ 44Net Connect (WireGuard)

  /**
   * Turns on the 44Net Connect tunnel (bin/wg44.sh via the root helper). `config`: the WireGuard config
   * from the 44Net Connect portal; `privateKey`: the tunnel's private key, when the config still has
   * the portal's placeholder. Checked thoroughly by wg44.sh as root; here only enough for clear messages.
   */
  wgEnable({ config, privateKey }) {
    let text = String(config || '').replace(/\r\n?/g, '\n').trim();
    const key = String(privateKey || '').trim();
    const bad = (m) => Object.assign(new Error(m), { status: 400 });
    if (!text) throw bad('Paste the WireGuard config from the 44Net Connect portal.');
    if (text.length > 4000) throw bad('That is too long for a WireGuard config.');
    if (!/^\s*\[Interface\]/im.test(text) || !/^\s*\[Peer\]/im.test(text)) throw bad('That does not look like a WireGuard config ([Interface] and [Peer] sections).');
    if (!/^\s*Address\s*=.*\b44\.\d+\.\d+\.\d+\//im.test(text)) throw bad('The config has no 44.x.x.x address. Is it from the 44Net Connect portal?');
    const placeholder = /^\s*PrivateKey\s*=\s*\S*(REPLACE|YOUR)\S*\s*$/im;
    if (placeholder.test(text)) {
      if (!WG_KEY_RE.test(key)) throw bad('Paste the tunnel\'s private key (shown once when you created the tunnel in the portal).');
      text = text.replace(placeholder, `PrivateKey = ${key}`);
    } else if (key) {
      if (!WG_KEY_RE.test(key)) throw bad('The private key should be 44 characters ending in "=".');
      text = text.replace(/^\s*PrivateKey\s*=.*$/im, `PrivateKey = ${key}`);
    }
    if (!/^\s*PrivateKey\s*=\s*[A-Za-z0-9+/]{43}=\s*$/im.test(text)) throw bad('The config has no private key. Paste it in the private key box.');
    return this._request({ action: 'wg-enable', config64: Buffer.from(`${text}\n`).toString('base64') });
  }

  wgDisable() {
    return this._request({ action: 'wg-disable' });
  }

  /** How the nodes register with AllStarLink: 'http' (ASL3 default) or 'iax' (T-Mobile, CGNAT). */
  setRegMode(mode) {
    if (mode !== 'http' && mode !== 'iax') throw Object.assign(new Error('Registration mode: http or iax'), { status: 400 });
    return this._request({ action: 'regmode', mode });
  }

  /** Beta testing: the tester's code goes to the root helper once (request file, deleted first thing). */
  betaJoin(code) {
    code = String(code || '').trim().toLowerCase();
    if (!/^[a-z0-9]{1,20}(_[0-9]{1,2})?-[a-z2-9]{16}$/.test(code)) throw Object.assign(new Error("That doesn't look like a beta code. It looks like yourname-xxxxxxxxxxxxxxxx."), { status: 400 });
    return this._request({ action: 'beta-join', code });
  }

  betaLeave() {
    return this._request({ action: 'beta-leave' });
  }

  /** Installs ffmpeg (needed for video streams: YouTube, Facebook, ...) with apt. */
  installSceneBrowser() {
    return this._request({ action: 'install-scene-browser' });
  }
  installFfmpeg() {
    return this._request({ action: 'install-ffmpeg' });
  }
  /** Lets the dashboard encode on the graphics chip (groups + VA-API drivers); the dashboard restarts. */
  gpuAccess() {
    return this._request({ action: 'gpu-access' });
  }
  /** Sets the clock if it's off and turns network time on (installs systemd-timesyncd if need be). */
  timeSync() {
    return this._request({ action: 'time-sync' });
  }

  /** Programs an SA818 radio module (radio.moduleRequest has checked the values; the helper checks again). */
  programRadio(radio) {
    return this._request({ action: 'sa818', radio });
  }

  /** Asks the SA818 module to answer (changes nothing). */
  checkRadioModule(port) {
    return this._request({ action: 'sa818-check', radio: { port } });
  }

  /** Moves the crontab's net links into the scheduler (bin/cron-import.sh apply), or puts them back. */
  cronImport() {
    return this._request({ action: 'cron-import' });
  }
  cronRestore() {
    return this._request({ action: 'cron-restore' });
  }

  /** Installs ASL3's text to speech (Piper) for announcements. */
  /** Mounts a USB drive for recordings (bin/node-manage.sh usb-mount), by its filesystem UUID. */
  usbMount(uuid) {
    if (!/^[A-Za-z0-9-]{4,40}$/.test(String(uuid || ''))) throw Object.assign(new Error('Pick a USB drive.'), { status: 400 });
    return this._request({ action: 'usb-mount', uuid: String(uuid) });
  }

  usbEject(uuid) {
    if (!/^[A-Za-z0-9-]{4,40}$/.test(String(uuid || ''))) throw Object.assign(new Error('Pick a USB drive.'), { status: 400 });
    return this._request({ action: 'usb-eject', uuid: String(uuid) });
  }

  /** A backup (bin/node-manage.sh backup). dest: 'download' or 'usb:<uuid>'; keep: automatic ones kept. */
  backup({ dest, reason = 'manual', keep = 8 }) {
    return this._request({ action: 'backup', dest, reason: reason === 'auto' ? 'auto' : 'manual', keep: String(keep) });
  }

  /** Restores a backup file (bin/node-manage.sh restore). Asterisk and the dashboard restart. */
  restoreBackup(file) {
    return this._request({ action: 'restore', file });
  }

  /** Restarts Asterisk now (also when no node change asked for it): links drop for ~20 s. */
  /** "Play on the radio": a private USRP node for hamVCR's audio (on), or remove it (off). */
  dvRadio(on, number) {
    if (!/^1\d{3}$/.test(String(number))) throw Object.assign(new Error('The radio node should be a private node number, 1000 to 1999.'), { status: 400 });
    return this._request({ action: 'dv-radio', mode: on ? 'on' : 'off', number: String(number) });
  }

  restartAsterisk() {
    return this._request({ action: 'restart' });
  }

  /** "Get remote help": a time-limited login for the allstarVCR developer (bin/support-session.sh). */
  supportStart() {
    return this._request({ action: 'support-start' });
  }
  supportStop() {
    return this._request({ action: 'support-stop' });
  }

  /** The remote help session as the root helper recorded it (DATA_DIR/support.json, no secrets), or null. */
  get supportState() {
    try {
      return JSON.parse(fs.readFileSync(path.join(this.cfg.dataDir, 'support.json'), 'utf8'));
    } catch {
      return null;
    }
  }

  /** Reboots the whole node. */
  reboot() {
    return this._request({ action: 'reboot' });
  }

  installTts() {
    return this._request({ action: 'install-tts' });
  }

  /** Settings -> Add-ons -> hamVCR (bin/hamvcr-addon.sh). mode: full (with DVSwitch) | m17. */
  hamvcrInstall(mode) {
    if (mode !== 'full' && mode !== 'm17') throw Object.assign(new Error('Choose full or m17.'), { status: 400 });
    return this._request({ action: 'hamvcr-install', mode });
  }
  hamvcrRemove() {
    return this._request({ action: 'hamvcr-remove' });
  }

  /** What the helper last recorded (DATA_DIR/regmode.json), or null. */
  get regModeSaved() {
    try {
      return JSON.parse(fs.readFileSync(path.join(this.cfg.dataDir, 'regmode.json'), 'utf8'));
    } catch {
      return null;
    }
  }

  /** What the helper last recorded (DATA_DIR/wg44.json, no secrets), or null. */
  get wgState() {
    try {
      return JSON.parse(fs.readFileSync(path.join(this.cfg.dataDir, 'wg44.json'), 'utf8'));
    } catch {
      return null;
    }
  }

  /** "Restart now" (or the idle check). */
  restart() {
    if (!this.saved.restartNeeded) return this.info;
    return this._request({ action: 'restart' });
  }

  _request(req) {
    if (!this.helperInstalled) {
      throw Object.assign(new Error('This installation cannot change nodes by itself. Update allstarVCR, or add the node with "sudo asl-menu".'), { status: 409 });
    }
    if (this.pending) throw Object.assign(new Error('Please wait: the last node change is still being made.'), { status: 409 });
    const r = { id: randomBytes(6).toString('hex'), ...req, at: new Date().toISOString() };
    this.pending = { ...r, config64: undefined, code: undefined }; // secrets (tunnel key, beta code) aren't kept around
    // Remember what was asked (never the password) so a dashboard restart can pick up the result.
    this.saved.inFlight = { id: r.id, action: r.action, number: r.number || '', at: r.at };
    this.store.save();
    if (this.cfg.ami?.mock) {
      // Development: pretend the helper ran.
      if (r.action.startsWith('wg-')) this._mockWg(r);
      if (r.action === 'sa818') {
        fs.mkdirSync(this.cfg.dataDir, { recursive: true });
        const { port, ...rest } = r.radio;
        fs.writeFileSync(path.join(this.cfg.dataDir, 'radio-module.json'), JSON.stringify({ ...rest, volume: 8, emphasis: true, at: r.at }));
      }
      if (r.action.startsWith('beta-')) {
        fs.mkdirSync(this.cfg.dataDir, { recursive: true });
        const joined = r.action === 'beta-join';
        fs.writeFileSync(path.join(this.cfg.dataDir, 'beta.json'), JSON.stringify({ joined, login: joined ? r.code.split('-')[0] : '', at: r.at }));
      }
      if (r.action === 'backup') r.mockMessage = this._mockBackup(r);
      if (r.action.startsWith('support-')) r.mockMessage = this._mockSupport(r);
      if (r.action === 'usb-mount') require('./usb').mockMount(this.cfg, r.uuid);
      if (r.action === 'usb-eject') require('./usb').mockEject(this.cfg, r.uuid);
      if (r.action.startsWith('hamvcr-')) r.mockMessage = this._mockHamvcr(r);
      if (r.action === 'regmode') {
        fs.mkdirSync(this.cfg.dataDir, { recursive: true });
        fs.writeFileSync(path.join(this.cfg.dataDir, 'regmode.json'), JSON.stringify({ mode: r.mode, at: r.at }));
      }
      setTimeout(() => this._finish({ id: r.id, action: r.action, number: r.number, ok: true, message: r.mockMessage || 'Simulated (AMI_MOCK)' }), 1500);
    } else {
      fs.mkdirSync(this.cfg.dataDir, { recursive: true });
      try {
        fs.unlinkSync(this.resultFile);
      } catch {
        /* none */
      }
      // The password is in this file for a few seconds only: the helper deletes it first thing.
      const tmp = `${this.requestFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(r), { mode: 0o600 });
      fs.renameSync(tmp, this.requestFile);
      this._watch(r);
    }
    this.onChange?.();
    return this.info;
  }

  _watch(r, started = Date.now()) {
    clearInterval(this.timer);
    // A restart takes a while (Asterisk comes back in ~10-30 s); adding a node is quick. The tunnel may
    // install WireGuard first, then waits up to ~1 minute for the server and the address check.
    // Leaving beta may install the current release; installing ffmpeg downloads ~50-100 MB of packages.
    const limit =
      (r.action === 'restart' ? 180 : r.action.startsWith('wg-') ? 420 : r.action.startsWith('beta-') ? 600 : r.action === 'install-ffmpeg' || r.action === 'install-scene-browser' || r.action === 'gpu-access' ? 900 : r.action === 'time-sync' ? 720 : r.action.startsWith('hamvcr-') ? 1800 : r.action === 'backup' || r.action === 'restore' ? 600 : 120) * 1000;
    this.timer = setInterval(() => {
      let res = null;
      try {
        res = JSON.parse(fs.readFileSync(this.resultFile, 'utf8'));
      } catch {
        /* not yet */
      }
      if (res && res.id === r.id) return this._finish(res);
      if (Date.now() - started > limit) {
        try {
          fs.unlinkSync(this.requestFile);
        } catch {
          /* already taken */
        }
        this._finish({ id: r.id, action: r.action, number: r.number, ok: false, message: 'The node helper did not answer. Restart the Pi and try again.' });
      }
    }, 1000);
  }

  _finish(res) {
    clearInterval(this.timer);
    this.timer = null;
    const r = this.pending;
    if (!r || res.id !== r.id) return;
    this.pending = null;
    delete this.saved.inFlight;
    const result = {
      action: r.action,
      number: r.number || '',
      ...(r.uuid ? { uuid: r.uuid } : {}),
      ok: Boolean(res.ok),
      message: String(res.message || '').slice(0, 500),
      at: new Date().toISOString(),
    };
    if (result.ok && r.action === 'add') {
      this.nodes.add(r.number);
      this.saved.restartNeeded = true;
    }
    if (result.ok && r.action === 'remove') {
      this._unassign(r.number);
      this.nodes.remove(r.number);
      this.saved.restartNeeded = true;
    }
    if (result.ok && r.action === 'dv-radio') this.saved.restartNeeded = true;
    if (r.action === 'restart' && result.ok) {
      this.saved.restartNeeded = false;
      // Check right away which nodes Asterisk runs now; removed nodes it no longer runs are forgotten.
      setTimeout(
        () =>
          Promise.resolve(this.control.discover?.())
            .then((found) => this.nodes.clearRetiring?.(Array.isArray(found) ? found : null))
            .then(() => this.onChange?.()),
        15e3
      );
    }
    this.saved.lastResult = result;
    this.store.save();
    console.log(`[nodes] ${r.action}${r.number ? ` ${r.number}` : ''}: ${result.ok ? 'ok' : 'FAILED'} ${result.message}`);
    this.onChange?.();
  }

  /** Development: a real (small) backup file with a manifest and db.json, so the page can be tried out. */
  _mockBackup(r) {
    const { execFileSync } = require('child_process');
    const usb = require('./usb');
    const dir = r.dest === 'download' ? path.join(this.cfg.dataDir, 'backups') : path.join(usb.appDir(this.cfg, r.dest.slice(4)), 'Backups');
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ').replace(':', '');
    const name = `allstarVCR backup ${this.cfg.localNode || 'node'} ${stamp}${r.reason === 'auto' ? ' auto' : ''}.tar.gz`;
    const stage = fs.mkdtempSync(path.join(require('os').tmpdir(), 'avcr-mock-backup-'));
    fs.mkdirSync(path.join(stage, 'allstarvcr', 'data'), { recursive: true });
    fs.mkdirSync(path.join(stage, 'etc', 'asterisk'), { recursive: true });
    fs.writeFileSync(path.join(stage, 'etc', 'asterisk', 'rpt.conf'), `[${this.cfg.localNode}]\n`);
    fs.copyFileSync(this.store.file, path.join(stage, 'allstarvcr', 'data', 'db.json'));
    fs.writeFileSync(path.join(stage, 'manifest.json'), JSON.stringify({ format: 1, app: 'allstarVCR', version: require('../package.json').version, created: new Date().toISOString(), host: require('os').hostname(), nodes: [String(this.cfg.localNode)], reason: r.reason, wg44: false }));
    execFileSync('tar', ['-czf', path.join(dir, name), '-C', stage, 'manifest.json', 'etc', 'allstarvcr']);
    fs.rmSync(stage, { recursive: true, force: true });
    return `Backup saved: ${name} (simulated)`;
  }

  /** Development: hamVCR "installed" = DATA_DIR/mock-hamvcr.json (the real check reads dpkg). */
  _mockHamvcr(r) {
    const file = path.join(this.cfg.dataDir, 'mock-hamvcr.json');
    if (r.action === 'hamvcr-remove') {
      fs.rmSync(file, { force: true });
      return 'hamVCR is removed. Its recordings are still in /var/lib/hamvcr. (simulated)';
    }
    fs.mkdirSync(this.cfg.dataDir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: '0.1.1', mode: r.mode }));
    return `hamVCR 0.1.1 is installed${r.mode === 'full' ? ' with DMR, System Fusion, P25 and NXDN' : ''}. Open it on port 8073 to choose what to record. (simulated)`;
  }

  _mockSupport(r) {
    const file = path.join(this.cfg.dataDir, 'support.json');
    const dir = path.join(this.cfg.dataDir, 'support-sessions');
    fs.mkdirSync(dir, { recursive: true });
    const prev = this.supportState || {};
    if (r.action === 'support-stop') {
      if (prev.log) fs.appendFileSync(path.join(dir, prev.log), `${new Date().toLocaleString()}  Session ended: ended by the node's owner\n`);
      fs.writeFileSync(file, JSON.stringify({ ...prev, active: false, connected: false, tunnel: 'off', ended: new Date().toISOString(), endReason: "ended by the node's owner" }));
      return 'Remote help is off. The developer can no longer log in to this node. (simulated)';
    }
    const code = 'K7Q-M4P';
    const expires = Math.floor(Date.now() / 1000) + 7200;
    const log = `${new Date().toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-')}-${code}.log`;
    fs.writeFileSync(path.join(dir, log), `allstarVCR remote help session ${code}\nStarted ${new Date().toLocaleString()} (simulated)\n\n${new Date().toLocaleString()}  Tunnel to the relay is up\n${new Date().toLocaleString()}  The developer logged in\n`);
    fs.writeFileSync(file, JSON.stringify({ active: true, code, expires, started: new Date().toISOString(), connected: true, tunnel: 'up', log, endReason: '' }));
    return `Remote help is on. Give the developer this code: ${code} (simulated)`;
  }

  _mockWg(r) {
    const m = r.action === 'wg-enable' && /Address\s*=\s*(44\.\d+\.\d+\.\d+)/.exec(Buffer.from(r.config64, 'base64').toString());
    const state = { enabled: Boolean(m), interface: 'wg44', address: m ? m[1] : '', message: 'Simulated (AMI_MOCK)', at: new Date().toISOString() };
    fs.mkdirSync(this.cfg.dataDir, { recursive: true });
    fs.writeFileSync(path.join(this.cfg.dataDir, 'wg44.json'), JSON.stringify(state));
  }

  /** Schedules that picked a removed node go to "any free recording node" (or the main node). */
  _unassign(number) {
    const others = this.nodes.spares().filter((n) => n !== number);
    let changed = false;
    for (const s of this.store.data.schedules) {
      if (String(s.localNode) === number || (s.localNode === 'spare' && !others.length)) {
        s.localNode = others.length ? 'spare' : '';
        changed = true;
      }
    }
    const a = this.store.data.spareAssign || {};
    for (const [id, n] of Object.entries(a)) if (n === number) delete a[id];
    if (changed) this.onSchedulesChanged?.();
  }

  // ------------------------------------------------------------ restart when idle

  /** '' when Asterisk can restart without cutting anything off, else why not (for the page). */
  idleReason(now = new Date()) {
    if (this.recorder.list.some((r) => r.status === 'recording')) return 'a recording is in progress';
    if ((this.listeners?.() || 0) > 0) return 'someone is listening';
    const known = this.nodes.asterisk; // what Asterisk said it runs; null = not known yet
    const retiring = new Set(this.nodes.retiring ? this.nodes.retiring() : []);
    const running = this.nodes.running ? this.nodes.running() : this.nodes.numbers();
    for (const n of running) {
      const st = this.control.statusOf(n);
      // A node just added isn't loaded until the restart, so it has no status: that's expected.
      // A removed (retiring) node whose status Asterisk no longer gives is already gone.
      const expectedMissing = (known && !known.includes(n)) || retiring.has(n);
      const reliable = st?.amiConnected && !st.amiError;
      if (!reliable) {
        if (expectedMissing && st?.amiConnected) continue;
        // AMI down or a failed poll empties `connections`; that says nothing about the links.
        return `waiting for node ${n}'s status${st?.amiError ? ` (${st.amiError})` : ''}`;
      }
      // The "Play on the radio" link (dv-radio.js) is always up while that is on: it doesn't count.
      const ignore = this.ignoreLink?.() || '';
      const links = (st.connections || []).filter((c) => String(c.node) !== ignore);
      if (links.length) return `node ${n} is linked to ${links.map((c) => c.node).join(', ')}`;
      // An unlinked node can still be in a local radio conversation.
      if (st.rxKeyed || st.txKeyed) return `node ${n} is ${st.txKeyed ? 'transmitting' : 'receiving'}`;
    }
    const soon = upcoming(this.store.data.schedules, this.store.data.nets, { tz: this.cfg.timezone, days: 2, now }).find((o) => {
      const t = Date.parse(o.startAt) - now.getTime();
      return t > -60e3 && t < 15 * 60e3;
    });
    if (soon) return `"${soon.label}" starts at ${soon.start}`;
    return '';
  }

  /**
   * After a dashboard restart: a request that was in flight when we stopped. Its result may have
   * arrived meanwhile, or the helper may still be working on it; either way, finish it properly.
   */
  _resume() {
    const f = this.saved.inFlight;
    if (!f || !f.id || this.pending) return;
    if (this.cfg.ami?.mock) {
      delete this.saved.inFlight;
      this.store.save();
      return;
    }
    this.pending = { id: f.id, action: f.action, number: f.number || '', at: f.at, resumed: true };
    console.log(`[nodes] resuming ${f.action}${f.number ? ` ${f.number}` : ''} (request ${f.id}) after a dashboard restart`);
    // A fresh time limit: the helper may have been waiting for us, or already be done.
    this._watch(this.pending);
  }

  /** Every 30 s: restart Asterisk for a node change once nothing is going on. */
  start() {
    this._resume();
    this.idleTimer = setInterval(() => {
      if (this.saved.restartNeeded && !this.pending && this.idleReason() === '') {
        try {
          this.restart();
        } catch (e) {
          console.warn(`[nodes] restart: ${e.message}`);
        }
      }
    }, 30e3);
    this.idleTimer.unref?.();
    return this;
  }

  stop() {
    clearInterval(this.timer);
    clearInterval(this.idleTimer);
  }
}

module.exports = { NodeManager, PASSWORD_RE, sleep };

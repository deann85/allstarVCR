'use strict';
/**
 * Radio setup: the USB radio interface (AllStarLink's SimpleUSB channel driver) and, for
 * HotSpotRadio-USB / SHARI-type boards, the SA818 radio module.
 *
 * SimpleUSB is driven through the same commands AllStarLink's own simpleusb-tune-menu uses:
 *   susb active <device>                  pick the device (device names are node numbers on ASL3)
 *   susb tune menu-support 0+4            current settings (CSV, see SETTINGS)
 *   susb tune menu-support <letter><val>  change one setting (c = rx level, f = tx A level, ...)
 *   susb tune menu-support Y              receive audio statistics, once
 *   susb tune menu-support fK<level>      set tx A level, key the transmitter, 5 s of 1 kHz tone
 *   susb tune menu-support j              save to simpleusb.conf (the driver writes it itself)
 * Commands run with `asterisk -rx` like the tune menu (the dashboard runs as the asterisk user), or
 * over AMI if that isn't possible. The looping displays (b, v) are never used: they wait for a key.
 *
 * The SA818 module is programmed by the root helper with ASL3's /usr/bin/sa818 (see node-manage.sh).
 */
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

// Fields of "menu-support 0+4", in order.
// The driver's settings line ("susb tune menu-support 0+4"). The last three are the sound chip's own
// hardware mixer maximums (a CM119's microphone is about 35), NOT the range of the level settings:
// rxmixerset / txmixaset / txmixbset are always 0-999 (the driver scales them to the hardware).
const SETTINGS = ['txmixaset', 'txmixbset', 'echomode', 'rxboost', 'preemphasis', 'deemphasis', 'plfilter', 'invertptt', 'rxcdtype', 'rxsdtype', 'rxondelay', 'txoffdelay', 'rxmixerset', 'sidetoneMax', 'txMax', 'rxMax'];
// What changes each setting (menu-support letter), and its range.
const SETTERS = {
  rxmixerset: { cmd: 'c', min: 0, max: 999 },
  txmixaset: { cmd: 'f', min: 0, max: 999 },
  txmixbset: { cmd: 'g', min: 0, max: 999 },
  rxboost: { cmd: 'm', bool: true },
  preemphasis: { cmd: 'n', bool: true },
  deemphasis: { cmd: 'o', bool: true },
  plfilter: { cmd: 'p', bool: true },
  invertptt: { cmd: 'q', bool: true },
  rxcdtype: { cmd: 'r', choices: [0, 3, 4] }, // carrierfrom: no, usb, usbinvert (5/6 = parallel port: not on a Pi)
  rxsdtype: { cmd: 's', choices: [0, 1, 2] }, // ctcssfrom: no, usb, usbinvert
  rxondelay: { cmd: 't', min: 0, max: 100 },
  txoffdelay: { cmd: 'u', min: 0, max: 100 },
};
const CARRIER_FROM = { 0: 'no', 3: 'usb', 4: 'usbinvert' };
const CTCSS_FROM = { 0: 'no', 1: 'usb', 2: 'usbinvert' };

/**
 * Starting points. "module" = the board has an SA818 module that the Radio page can program.
 * Emphasis: the SA818 does pre/de-emphasis itself (HotSpotRadio: "always enable Pre/De-Emphasis"),
 * so SimpleUSB's is off there. COS polarity varies with the build: the page shows live whether the
 * node thinks it's receiving, and the operator flips "usb"/"usbinvert" if it's backwards.
 */
const PRESETS = {
  hotspotradio: {
    label: 'HotSpotRadio-USB (hotspotradios.com)',
    module: 'sa818',
    note: 'CM119B sound chip with an SA818S UHF radio module. Program its frequency and tone below (USB-C turned to "Program").',
    settings: { rxcdtype: 4, rxsdtype: 0, invertptt: 0, preemphasis: 0, deemphasis: 0, plfilter: 0, rxboost: 0 },
  },
  sa818board: {
    label: 'Other SA818 board (SHARI and similar)',
    module: 'sa818',
    note: 'CM108/CM119 sound chip with an SA818 module.',
    settings: { rxcdtype: 4, rxsdtype: 0, invertptt: 0, preemphasis: 0, deemphasis: 0, plfilter: 0, rxboost: 0 },
  },
  uriSpeaker: {
    label: 'USB interface (URI, RA-40, AllScan...) on a radio\'s speaker/mic',
    note: 'Audio from the speaker jack is already de-emphasized, so SimpleUSB\'s emphasis stays off.',
    settings: { rxcdtype: 4, rxsdtype: 0, invertptt: 0, preemphasis: 0, deemphasis: 0, plfilter: 1, rxboost: 0 },
  },
  uriFlat: {
    label: 'USB interface on a radio\'s flat/discriminator audio (data port)',
    note: 'Flat audio needs de-emphasis on receive and pre-emphasis on transmit.',
    settings: { rxcdtype: 4, rxsdtype: 0, invertptt: 0, preemphasis: 1, deemphasis: 1, plfilter: 1, rxboost: 0 },
  },
};

// SA818 tones (code order), for the module form.
const CTCSS = [67.0, 71.9, 74.4, 77.0, 79.7, 82.5, 85.4, 88.5, 91.5, 94.8, 97.4, 100.0, 103.5, 107.2, 110.9, 114.8, 118.8, 123.0, 127.3, 131.8, 136.5, 141.3, 146.2, 151.4, 156.7, 162.2, 167.9, 173.8, 179.9, 186.2, 192.8, 203.5, 210.7, 218.1, 225.7, 233.6, 241.8, 250.3];
const DCS = '023 025 026 031 032 036 043 047 051 053 054 065 071 072 073 074 114 115 116 125 131 132 134 143 152 155 156 162 165 172 174 205 223 226 243 244 245 251 261 263 265 271 306 311 315 331 343 346 351 364 365 371 411 412 413 423 431 432 445 464 465 466 503 506 516 532 546 565 606 612 624 627 631 632 654 662 664 703 712 723 731 732 734 743 754'.split(' ');

const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });

/** Full path of a program (a path, or a name looked up in PATH and the sbin folders), or null. */
function findProgram(p) {
  if (p.includes('/')) return fs.existsSync(p) ? p : null;
  const dirs = [...String(process.env.PATH || '').split(':'), '/usr/sbin', '/usr/bin', '/sbin', '/bin'];
  for (const d of dirs) if (d && fs.existsSync(path.join(d, p))) return path.join(d, p);
  return null;
}

/** "RxAudioStats: Pk  -12.3  Avg Pwr -30  Min -40  Max -20  dBFS  ClipCnt 0" -> numbers, or null. */
function parseStats(text) {
  const m = /Pk\s+(-?[\d.]+)\s+Avg Pwr\s+(-?[\d.]+)\s+Min\s+(-?[\d.]+)\s+Max\s+(-?[\d.]+)\s+dBFS\s+ClipCnt\s+(\d+)/.exec(text || '');
  return m ? { peak: Number(m[1]), avg: Number(m[2]), min: Number(m[3]), max: Number(m[4]), clips: Number(m[5]) } : null;
}

/** "menu-support 0+4" CSV -> settings object, or null. */
function parseSettings(text) {
  const line = String(text || '')
    .split('\n')
    .map((l) => l.trim())
    .find((l) => /^-?\d+(,-?\d+){11,}$/.test(l));
  if (!line) return null;
  const v = line.split(',').map(Number);
  const s = {};
  SETTINGS.forEach((k, i) => {
    if (i < v.length) s[k] = v[i];
  });
  return s;
}

/** Validates a module (SA818) programming request; returns the normalized values. */
function moduleRequest(b) {
  const port = String(b.port || '');
  if (!/^\/dev\/tty(USB|ACM)\d{1,2}$/.test(port)) throw bad('Pick the radio\'s serial port (USB-C turned to "Program")');
  const frequency = Number(b.frequency);
  if (!Number.isFinite(frequency) || !((frequency > 144 && frequency < 148) || (frequency > 420 && frequency < 450))) {
    throw bad('Frequency: 144-148 or 420-450 MHz (the SA818 tool only programs amateur frequencies)');
  }
  const bw = Number(b.bw) === 0 ? 0 : 1;
  const squelch = Number(b.squelch);
  if (!Number.isInteger(squelch) || squelch < 0 || squelch > 8) throw bad('Squelch: 0 to 8');
  let ctcss = null;
  let dcs = null;
  if (b.toneType === 'ctcss') {
    const t = Number(b.tone);
    if (!CTCSS.includes(t)) throw bad('Pick a CTCSS tone from the list');
    ctcss = t.toFixed(1);
  } else if (b.toneType === 'dcs') {
    const m = /^(\d{3})([NI])$/.exec(String(b.tone || '').toUpperCase());
    if (!m || !DCS.includes(m[1])) throw bad('DCS: a code from the list, ending in N (normal) or I (inverted)');
    dcs = `${m[1]}${m[2]}`;
  }
  return { port, frequency: frequency.toFixed(4), bw, squelch, ctcss, dcs, tail: Boolean(b.tail) && Boolean(ctcss) };
}

class RadioSetup {
  constructor({ ami, cfg, nodes, statusOf = () => null }) {
    Object.assign(this, { ami, cfg, nodes, statusOf });
    this.mock = Boolean(cfg.ami?.mock);
    this.asteriskBin = findProgram(cfg.asteriskBin || 'asterisk');
    this.queue = Promise.resolve(); // "susb active" is global in the driver: one operation at a time
    this.lastTone = 0;
    this.mockState = {};
    this.moduleFile = path.join(cfg.dataDir, 'radio-module.json');
  }

  /** Runs fn with exclusive use of the driver's "active device". */
  _exclusive(fn) {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => {});
    return run;
  }

  /** One Asterisk CLI command; `asterisk -rx` when possible (needed for the test tone), else AMI. */
  async _cli(cmd, { needRx = false, timeoutMs = 15000 } = {}) {
    if (this.asteriskBin) {
      try {
        return await new Promise((resolve, reject) =>
          execFile(this.asteriskBin, ['-rx', cmd], { timeout: timeoutMs }, (e, out, err) => (e ? reject(new Error((err || e.message).trim())) : resolve(String(out))))
        );
      } catch (e) {
        if (needRx) throw bad(`Asterisk didn't run "${cmd.split(' ').slice(0, 3).join(' ')}": ${e.message}`, 503);
      }
    } else if (needRx) {
      throw bad('This needs the asterisk command on the node (not available in this installation)', 503);
    }
    if (!this.ami.connected) throw bad('AMI is not connected', 503);
    return this.ami.command(cmd);
  }

  async _devices() {
    const out = await this._cli('susb tune menu-support 1');
    return String(out)
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l && !/no such command|invalid|unable/i.test(l))
      .pop()
      ?.split(',')
      .map((s) => s.trim())
      .filter(Boolean) || [];
  }

  /** The SimpleUSB device for a local node (ASL3 names them by node number). */
  async _deviceFor(node) {
    const devs = await this._devices();
    const n = String(node);
    if (devs.includes(n)) return n;
    return null;
  }

  async _activate(device) {
    const out = await this._cli(`susb active ${device}`);
    if (/not found/i.test(out)) throw bad(`SimpleUSB device ${device} not found`, 404);
  }

  serialPorts() {
    try {
      return fs
        .readdirSync('/dev')
        .filter((f) => /^tty(USB|ACM)\d{1,2}$/.test(f))
        .map((f) => `/dev/${f}`)
        .sort();
    } catch {
      return [];
    }
  }

  lastModule() {
    try {
      return JSON.parse(fs.readFileSync(this.moduleFile, 'utf8'));
    } catch {
      return null;
    }
  }

  /** Everything the Radio page shows for one node. */
  async info(node) {
    node = String(node || this.cfg.localNode);
    const base = {
      node,
      presets: PRESETS,
      carrierFrom: CARRIER_FROM,
      ctcssFrom: CTCSS_FROM,
      ctcss: CTCSS,
      dcs: DCS,
      serialPorts: this.serialPorts(),
      module: this.lastModule(),
      canTestTone: Boolean(this.asteriskBin) || this.mock,
    };
    if (this.mock) return { ...base, driver: 'simpleusb', device: node, hasUsb: true, settings: this._mockSettings(node) };
    return this._exclusive(async () => {
      const device = await this._deviceFor(node);
      if (!device) return { ...base, driver: null, device: null, hasUsb: false, settings: null };
      await this._activate(device);
      const out = await this._cli('susb tune menu-support 0+4');
      const settings = parseSettings(out);
      const hasUsb = !/not assigned|unassigned|no usb/i.test(out) && Boolean(settings);
      return { ...base, driver: 'simpleusb', device, hasUsb, settings };
    });
  }

  /** Changes settings now (live); with save, also writes simpleusb.conf. */
  async apply(node, changes, { save = false } = {}) {
    node = String(node || this.cfg.localNode);
    const cmds = [];
    for (const [k, v] of Object.entries(changes || {})) {
      const s = SETTERS[k];
      if (!s) continue;
      let val = Number(v);
      if (s.bool) val = v === true || v === 1 || v === '1' ? 1 : 0;
      else if (s.choices) {
        if (!s.choices.includes(val)) throw bad(`${k}: not a valid choice`);
      } else if (!Number.isInteger(val) || val < s.min || val > s.max) throw bad(`${k}: ${s.min} to ${s.max}`);
      cmds.push({ k, cmd: `susb tune menu-support ${s.cmd}${val}`, val });
    }
    if (this.mock) {
      const st = this._mockSettings(node);
      for (const c of cmds) st[c.k] = c.val;
      return this.info(node);
    }
    await this._exclusive(async () => {
      const device = await this._deviceFor(node);
      if (!device) throw bad(`Node ${node} has no SimpleUSB radio interface`, 404);
      await this._activate(device);
      for (const c of cmds) await this._cli(c.cmd);
      if (save) {
        const out = await this._cli('susb tune menu-support j');
        if (!/saved/i.test(out)) throw bad(`Saving didn't confirm: ${out.trim().slice(0, 120)}`, 500);
      }
    });
    return this.info(node);
  }

  /** Receive level right now (rolling window), plus whether the node is receiving (COS). */
  async rx(node) {
    node = String(node || this.cfg.localNode);
    const st = this.statusOf(node) || {};
    if (this.mock) {
      const keyed = Boolean(st.rxKeyed);
      const peak = keyed ? -14 + Math.random() * 4 : -60 + Math.random() * 6;
      return { node, receiving: keyed, stats: { peak, avg: peak - 12, min: peak - 30, max: peak - 6, clips: 0 } };
    }
    return this._exclusive(async () => {
      const device = await this._deviceFor(node);
      if (!device) throw bad(`Node ${node} has no SimpleUSB radio interface`, 404);
      await this._activate(device);
      const out = await this._cli('susb tune menu-support Y');
      return { node, receiving: Boolean(st.rxKeyed), transmitting: Boolean(st.txKeyed), stats: parseStats(out) };
    });
  }

  /** Keys the transmitter for 5 s with a 1 kHz tone at transmit level `level`. */
  async testTone(node, level) {
    node = String(node || this.cfg.localNode);
    level = Number(level);
    if (!Number.isInteger(level) || level < 0 || level > 999) throw bad('Transmit level: 0 to 999');
    if (Date.now() - this.lastTone < 8000) throw bad('Wait a few seconds between test tones', 429);
    this.lastTone = Date.now();
    console.log(`[radio] test tone on node ${node}, tx level ${level} (5 s)`);
    if (this.mock) {
      this._mockSettings(node).txmixaset = level;
      return { ok: true, seconds: 5 };
    }
    return this._exclusive(async () => {
      const device = await this._deviceFor(node);
      if (!device) throw bad(`Node ${node} has no SimpleUSB radio interface`, 404);
      await this._activate(device);
      await this._cli(`susb tune menu-support fK${level}`, { needRx: true, timeoutMs: 20000 });
      return { ok: true, seconds: 5 };
    });
  }

  _mockSettings(node) {
    if (!this.mockState[node]) {
      this.mockState[node] = { txmixaset: 500, txmixbset: 500, echomode: 0, rxboost: 0, preemphasis: 0, deemphasis: 0, plfilter: 0, invertptt: 0, rxcdtype: 3, rxsdtype: 0, rxondelay: 0, txoffdelay: 0, rxmixerset: 500, sidetoneMax: 0, txMax: 151, rxMax: 35 }; // hardware maximums as a CM119 reports them
    }
    return this.mockState[node];
  }
}

module.exports = { RadioSetup, PRESETS, SETTERS, SETTINGS, CTCSS, DCS, parseStats, parseSettings, moduleRequest };

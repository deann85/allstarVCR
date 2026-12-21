'use strict';
/**
 * Live node status (polled over AMI with the same RptStatus XStat/SawStat actions Allmon uses)
 * and node control commands (connect / monitor / disconnect / DTMF / reload).
 */
const { EventEmitter } = require('events');
const { execFile } = require('child_process');
const { promisify } = require('util');
// The dashboard's own listen-only calls (live listening 099..., recordings 098...): not linked nodes.
const DASHBOARD_CALL = /^09[89]\d+$/;

const execFileP = promisify(execFile);
const MODES = { T: 'Transceive', R: 'Monitor', C: 'Connecting', L: 'Local Monitor' };
// localMonitor (ilink 8): heard on this node only. app_rpt passes audio from monitor and transceive
// links out on every transceive link, but never audio from a local-monitor link.
const ILINK = { transceive: 3, monitor: 2, localMonitor: 8, disconnect: 1, disconnectAll: 6 };
// A link whose talker was heard this recently counts as a net in progress.
const ACTIVE_SEC = 600;

const toSeconds = (s) => {
  const p = String(s).split(':').map(Number);
  if (p.some((n) => !Number.isFinite(n))) return null;
  return p.reduce((acc, n) => acc * 60 + n, 0);
};

class NodeControl extends EventEmitter {
  /** nodes: a Nodes registry (src/nodes.js); without one only cfg.localNode is used (tests). */
  constructor({ ami, cfg, nodedb, nodes = null }) {
    super();
    this.ami = ami;
    this.cfg = cfg;
    this.nodedb = nodedb;
    this.nodes = nodes;
    this.byNode = new Map(); // local node -> its status
    this.status = this._empty();
    this.uptime = null;
    this._uptimeAt = 0;
    this._discoverAt = 0;
    this._busy = false;
  }

  get main() {
    return String(this.cfg.localNode);
  }

  /** Every local node to poll (main first). */
  localNodes() {
    return this.nodes ? this.nodes.numbers() : [this.main];
  }

  isLocal(n) {
    return this.localNodes().includes(String(n));
  }

  /** Status of one local node (the main node's when `n` is empty). */
  statusOf(n) {
    n = String(n || this.main);
    if (n === this.main) return this.status;
    return this.status.nodes?.[n] || this.byNode.get(n) || this._empty({ localNode: n, amiError: 'Not polled yet' });
  }

  _empty(extra = {}) {
    return {
      amiConnected: false,
      amiError: null,
      localNode: this.cfg.localNode,
      rxKeyed: false,
      txKeyed: false,
      uptime: null,
      connections: [],
      linkedNodes: [],
      networkCount: 0,
      updatedAt: new Date().toISOString(),
      ...extra,
    };
  }

  start() {
    this.timer = setInterval(() => this.poll(), this.cfg.pollMs);
    this.poll();
  }

  async _pollNode(Node) {
    const [x, s] = await Promise.all([
      this.ami.send({ Action: 'RptStatus', Command: 'XStat', Node }),
      this.ami.send({ Action: 'RptStatus', Command: 'SawStat', Node }),
    ]);
    if (/error/i.test(x.headers.Response || '')) throw new Error(`XStat: ${x.headers.Message || 'error'} (is node ${Node} defined in rpt.conf?)`);
    return this._build(x.lines, s.lines || [], Node);
  }

  async poll() {
    if (this._busy) return;
    this._busy = true;
    const list = this.localNodes();
    // Removed nodes Asterisk still runs until it restarts: polled (statusOf) but not shown.
    const retiring = this.nodes?.retiring ? this.nodes.retiring() : [];
    const all = [...list, ...retiring];
    const main = this.main;
    try {
      if (!this.ami.connected) {
        const err = this.ami.lastError || 'Connecting to AMI...';
        this.byNode = new Map(all.map((n) => [n, this._empty({ localNode: n, amiError: err })]));
      } else {
        if (Date.now() - this._uptimeAt > 30e3) {
          this._uptimeAt = Date.now();
          this.uptime = await this._fetchUptime();
        }
        if (this.nodes && Date.now() - this._discoverAt > 60e3) {
          this._discoverAt = Date.now();
          await this.discover();
        }
        const results = await Promise.allSettled(all.map((n) => this._pollNode(n)));
        const next = new Map();
        results.forEach((r, i) => {
          const n = all[i];
          if (r.status === 'fulfilled') next.set(n, r.value);
          else next.set(n, { ...(this.byNode.get(n) || this._empty({ localNode: n, amiConnected: true })), amiError: r.reason.message, updatedAt: new Date().toISOString() });
        });
        this.byNode = next;
      }
    } catch (e) {
      for (const [n, st] of this.byNode) this.byNode.set(n, { ...st, amiError: e.message, updatedAt: new Date().toISOString() });
    } finally {
      // Old clients read the main node at the top level; every node (main too) is under `nodes`.
      const nodes = {};
      for (const n of list) nodes[n] = this.byNode.get(n) || this._empty({ localNode: n });
      this.status = { ...(nodes[main] || this._empty()), nodes };
      this._busy = false;
      this.emit('status', this.status);
    }
  }

  /** Asks Asterisk which nodes it runs (`rpt localnodes`). Kept on the registry; null if unknown. */
  async discover() {
    if (!this.nodes) return null;
    try {
      const { parseLocalNodes } = require('./nodes');
      const found = parseLocalNodes(await this.ami.command('rpt localnodes'));
      this.nodes.asterisk = found.length ? found : this.nodes.asterisk;
    } catch {
      /* keep what we had */
    }
    return this.nodes.asterisk;
  }

  async _fetchUptime() {
    try {
      const out = await this.ami.command('core show uptime seconds');
      const m = /System uptime:\s*(\d+)/i.exec(out);
      return m ? Number(m[1]) : null;
    } catch {
      return this.uptime;
    }
  }

  _build(xLines, sLines, localNode = this.cfg.localNode) {
    const conns = [];
    let linked = [];
    let listed = false; // saw a LinkedNodes line
    const vars = {};
    for (const line of xLines) {
      if (line.startsWith('Conn: ')) {
        const t = line.slice(6).trim().split(/\s+/);
        if (!t[0] || DASHBOARD_CALL.test(t[0])) continue;
        const di = t.findIndex((v) => v === 'IN' || v === 'OUT');
        conns.push({
          node: t[0],
          ip: di >= 3 ? t[1] : '',
          direction: di >= 0 ? t[di] : '',
          elapsed: di >= 0 ? t[di + 1] || '' : '',
          state: di >= 0 ? t[di + 2] || '' : '',
        });
      } else if (line.startsWith('LinkedNodes: ')) {
        listed = true;
        linked = line.slice(13).split(/[,\s]+/).filter((v) => /^[A-Z]\d+$/.test(v));
      } else if (line.startsWith('Var: ')) {
        const [k, ...v] = line.slice(5).split('=');
        vars[k.trim()] = v.join('=').trim();
      }
    }
    const saw = new Map();
    for (const line of sLines) {
      if (!line.startsWith('Conn: ')) continue;
      const t = line.slice(6).trim().split(/\s+/);
      // -1: not keyed since the link came up.
      saw.set(t[0], { keyed: t[1] === '1', secsSinceKeyed: Number(t[2]) >= 0 ? Number(t[2]) : null });
    }
    const modeOf = new Map(linked.map((v) => [v.slice(1), v[0]]));
    const connections = conns.map((c) => {
      // app_rpt leaves local-monitor links out of LinkedNodes (they aren't part of the network), so
      // an established link that is missing from it is one.
      const code = modeOf.get(c.node) || (listed && c.state === 'ESTABLISHED' ? 'L' : '');
      const info = this.nodedb.lookup(c.node) || {};
      const k = saw.get(c.node);
      return {
        ...c,
        elapsedSec: toSeconds(c.elapsed),
        modeCode: code,
        mode: MODES[code] || (c.state && c.state !== 'ESTABLISHED' ? 'Connecting' : 'Unknown'),
        keyed: Boolean(k?.keyed),
        secsSinceKeyed: Number.isFinite(k?.secsSinceKeyed) ? k.secsSinceKeyed : null,
        callsign: info.callsign || '',
        description: info.description || '',
        location: info.location || '',
        // Cosmetic only: a connected node the operator chose to keep out of the list (Settings ->
        // Nodes). Still counted everywhere for restart-safety and bridging; the UI leaves it out.
        hidden: Boolean(this.nodes && this.nodes.isHiddenLink && this.nodes.isHiddenLink(c.node)),
      };
    });
    connections.sort((a, b) => Number(a.node) - Number(b.node));
    return {
      amiConnected: true,
      amiError: null,
      localNode: String(localNode),
      rxKeyed: vars.RPT_RXKEYED === '1',
      txKeyed: vars.RPT_TXKEYED === '1' || vars.RPT_ETXKEYED === '1',
      uptime: this.uptime,
      connections,
      linkedNodes: linked,
      networkCount: linked.length,
      updatedAt: new Date().toISOString(),
    };
  }

  // ---------------------------------------------------------------- commands

  async exec(cmd) {
    if (/[\r\n]/.test(cmd)) throw new Error('Illegal characters in command');
    let out;
    if (this.cfg.asteriskControl === 'cli' && !this.cfg.ami.mock) {
      const { stdout, stderr } = await execFileP(this.cfg.asteriskBin, ['-rx', cmd], { timeout: 10000 });
      out = `${stdout}${stderr}`;
    } else {
      out = await this.ami.command(cmd);
    }
    out = (out || '').trim();
    if (/usage:|no such|unknown|not found|invalid/i.test(out)) throw new Error(`${cmd}: ${out}`);
    setTimeout(() => this.poll(), 300);
    console.log(`[cmd] ${cmd}${out ? ` -> ${out}` : ''}`);
    return out;
  }

  /**
   * Builds the Asterisk CLI command for a link action, honoring COMMAND_MODE. `local` is the local
   * node that links (default: the main node).
   */
  linkCommand(action, target = '', local = '') {
    const n = String(local || this.main);
    if (this.cfg.commandMode === 'cmd') {
      // rpt cmd requires an argument even for "disconnect all"; ilink 6 ignores it.
      return `rpt cmd ${n} ilink ${ILINK[action]} ${target || n}`;
    }
    const digits = target ? `${this.cfg.dtmf[action]}${target}${this.cfg.dtmfSuffix}` : this.cfg.dtmf[action];
    return `rpt fun ${n} ${digits}`;
  }

  _local(local) {
    const n = String(local || this.main);
    if (!this.isLocal(n)) throw new Error(`Node ${n} is not one of this station's nodes`);
    return n;
  }

  /**
   * Would linking `target` (in `mode`) on `local` join it to links that are already up? app_rpt
   * relays audio heard on a monitor or transceive link out on every transceive link, so a node
   * playing audio, linked next to a net, is heard on the net (and in transceive mode, the net's
   * audio goes to it too). A local-monitor link is never relayed. Returns null when nothing would
   * be joined, else { links, active }: the links that would hear it, and whether someone talked on
   * one of them in the last ACTIVE_SEC seconds (a net is probably in progress).
   */
  bridgeRisk(target, mode = 'transceive', local = '') {
    if (mode === 'localMonitor') return null;
    const st = this.statusOf(local || this.main);
    const tx = mode === 'transceive' && String(local || this.main) === this.main;
    const links = (st.connections || []).filter(
      // A monitor link next to a new monitor link: neither transmits, so nothing is passed on.
      (c) => c.node !== String(target) && c.modeCode !== 'L' && (tx || c.modeCode !== 'R')
    );
    if (!links.length) return null;
    const recent = (c) => c.keyed || (Number.isFinite(c.secsSinceKeyed) && c.secsSinceKeyed < ACTIVE_SEC);
    return {
      links: links.map((c) => ({ node: c.node, callsign: c.callsign, description: c.description, mode: c.mode, keyed: c.keyed, secsSinceKeyed: c.secsSinceKeyed })),
      active: links.some(recent),
    };
  }

  /** Spare nodes only ever link in monitor mode: they must never transmit into a net. */
  async connect(target, mode = 'transceive', local = '') {
    const n = this._local(local);
    if (this.isLocal(target)) throw new Error(`Node ${target} is one of this station's own nodes`);
    const m = mode === 'localMonitor' ? 'localMonitor' : n !== this.main || mode === 'monitor' ? 'monitor' : 'transceive';
    return this.exec(this.linkCommand(m, target, n));
  }

  async disconnect(target, local = '') {
    return this.exec(this.linkCommand('disconnect', target, this._local(local)));
  }

  async disconnectAll(local = '') {
    return this.exec(this.linkCommand('disconnectAll', '', this._local(local)));
  }
}

module.exports = { NodeControl, ACTIVE_SEC };

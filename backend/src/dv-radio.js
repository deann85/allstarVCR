'use strict';
/**
 * "Play on the radio" (Dashboard -> Digital voice): what hamVCR hears is played on this node's radio.
 * Off unless the operator turns it on. Three parts, all undone when it is turned off:
 *  1. a private node (1999, or the next free one below it) whose channel is AllStarLink's USRP
 *     interface (USRP/127.0.0.1:34001:32001: Asterisk listens on 32001 and sends to 34001), made by
 *     the root helper (node-manage.sh dv-radio);
 *  2. hamVCR sends its audio there (its /api/air, hamVCR 0.1.11+);
 *  3. the main node links that node in local monitor mode (ilink 8): heard on the main node's radio
 *     only, never relayed to the nodes it is linked to, and nothing goes back to hamVCR.
 * While allstarVCR records or a schedule has a net linked on the main node, hamVCR is told to stop
 * sending (the link stays up), so digital voice is never mixed into a recording or a net.
 * app_rpt always says "node 1999 connected to node ..." when it links (no per-link switch), so the
 * link is only ever (re)made when the main node is quiet and not recording: after a restart or a
 * "disconnect all", never to pause.
 * hamVCR is a separate (GPL) program: only its HTTP API is used.
 */
const USRP_PORT = 32001; // where AllStarLink's USRP channel listens (USRP/127.0.0.1:34001:32001)
const CHECK_MS = 30e3;
const QUIET_SEC = 10; // relink only after nobody has talked on the main node for this long

class DvRadio {
  /** ctx: { store, nodes, control, nodeManager, hamvcr, onChange } */
  constructor(ctx) {
    Object.assign(this, ctx);
    this.linkedAt = 0;
    this.lastError = '';
    this.lastLinkTry = 0;
    this.pausedFor = ''; // why hamVCR is held off the radio right now ('' = playing)
    this.busy ||= () => '';
  }

  get s() {
    const st = this.store.data.settings;
    st.dvRadio ||= { enabled: false, node: '' };
    return st.dvRadio;
  }

  /** The node the main node keeps linked while this is on (excluded from the idle check). */
  linkNode() {
    return this.s.enabled ? String(this.s.node || '') : '';
  }

  _freeNode() {
    const taken = new Set([...(this.nodes.numbers?.() || []), ...(this.nodes.asterisk || [])].map(String));
    for (let n = 1999; n >= 1990; n--) if (!taken.has(String(n))) return String(n);
    throw Object.assign(new Error('Private nodes 1990-1999 are all in use; free one first.'), { status: 409 });
  }

  _helperDone() {
    const r = this.nodeManager.saved.lastResult;
    return r && r.action === 'dv-radio' && r.number === this.s.node ? r : null;
  }

  view() {
    const st = this.s.enabled ? this.control.statusOf(this.control.main) : null;
    const linked = Boolean(st?.connections?.some((c) => String(c.node) === String(this.s.node)));
    const r = this._helperDone();
    return {
      enabled: Boolean(this.s.enabled),
      node: this.s.node || '',
      port: USRP_PORT,
      linked,
      paused: this.s.enabled ? this.pausedFor : '',
      waitingForRestart: Boolean(this.s.enabled && this.nodeManager.saved.restartNeeded),
      busy: Boolean(this.nodeManager.pending && this.nodeManager.pending.action === 'dv-radio'),
      helper: r ? { ok: r.ok, message: r.message } : null,
      error: this.lastError,
    };
  }

  async enable() {
    if (this.s.enabled) return this.view();
    await this.hamvcr.air(); // hamVCR installed, new enough, and allstarVCR has its key
    const node = this._freeNode();
    this.nodeManager.dvRadio(true, node); // throws if another node change is still running
    Object.assign(this.s, { enabled: true, node });
    this.store.save();
    this.lastError = '';
    this.pausedFor = this.busy() || '';
    if (!this.pausedFor) await this.hamvcr.air({ enabled: true, port: USRP_PORT });
    console.log(`[dv-radio] on: hamVCR -> node ${node} -> node ${this.control.main}'s radio (local monitor)`);
    this.onChange?.();
    return this.view();
  }

  async disable() {
    if (!this.s.enabled) return this.view();
    const node = this.s.node;
    this.nodeManager.dvRadio(false, node);
    this.s.enabled = false;
    this.store.save();
    await this.hamvcr.air({ enabled: false }).catch((e) => console.warn(`[dv-radio] hamVCR: ${e.message}`));
    await this.control.exec(this.control.linkCommand('disconnect', node, this.control.main)).catch(() => {});
    console.log(`[dv-radio] off: node ${node} removed`);
    this.onChange?.();
    return this.view();
  }

  /** Nobody talking on the main node (its radio, or a link) for QUIET_SEC: a link announcement won't step on anyone. */
  _quiet(st) {
    if (st.rxKeyed || st.txKeyed) return false;
    return !(st.connections || []).some((c) => c.keyed || (Number.isFinite(c.secsSinceKeyed) && c.secsSinceKeyed < QUIET_SEC));
  }

  /**
   * Every 30 s while on, and whenever a recording or schedule starts or ends: hamVCR sends only
   * while the main node isn't recording or carrying a scheduled net; the link is kept up (a
   * "disconnect all" or a restart drops it) but only made while the node is quiet.
   */
  async check() {
    if (!this.s.enabled) return;
    const node = this.s.node;
    const r = this._helperDone();
    if (r && !r.ok) { this.lastError = r.message; return; }
    const was = this.pausedFor;
    this.pausedFor = this.busy() || '';
    if (was !== this.pausedFor) {
      console.log(this.pausedFor ? `[dv-radio] paused: ${this.pausedFor}` : '[dv-radio] playing again');
      this.onChange?.();
    }
    if (this.pausedFor) {
      try {
        const a = await this.hamvcr.air();
        if (a.enabled) await this.hamvcr.air({ enabled: false });
        this.lastError = '';
      } catch (e) {
        this.lastError = `hamVCR: ${e.message}`;
      }
      return;
    }
    if (this.nodeManager.pending || this.nodeManager.saved.restartNeeded) return; // node not loaded yet
    if (this.nodes.asterisk && !this.nodes.asterisk.includes(node)) return;
    const st = this.control.statusOf(this.control.main);
    if (!st?.amiConnected || st.amiError) return;
    const linked = st.connections?.some((c) => String(c.node) === node);
    if (!linked && this._quiet(st) && Date.now() - this.lastLinkTry > 25e3) {
      this.lastLinkTry = Date.now();
      try {
        await this.control.exec(this.control.linkCommand('localMonitor', node, this.control.main));
        console.log(`[dv-radio] linked node ${node} to ${this.control.main} (local monitor)`);
      } catch (e) {
        this.lastError = `Could not link node ${node}: ${e.message}`;
      }
    }
    try {
      const a = await this.hamvcr.air();
      if (!a.enabled || a.port !== USRP_PORT) await this.hamvcr.air({ enabled: true, port: USRP_PORT });
      this.lastError = '';
    } catch (e) {
      this.lastError = `hamVCR: ${e.message}`;
    }
  }

  /** Check now (a recording or schedule started or ended); calls close together run once. */
  poke() {
    if (!this.s.enabled || this._poked || (this.busy() || '') === this.pausedFor) return;
    this._poked = setTimeout(() => {
      this._poked = null;
      this.check().catch((e) => console.warn(`[dv-radio] ${e.message}`));
    }, 300);
    this._poked.unref?.();
  }

  start() {
    this.timer = setInterval(() => this.check().catch((e) => console.warn(`[dv-radio] ${e.message}`)), CHECK_MS);
    this.timer.unref?.();
    return this;
  }
}

module.exports = { DvRadio, USRP_PORT };

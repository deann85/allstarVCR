'use strict';
/**
 * "Play on the radio" (Dashboard -> Digital voice): what hamVCR hears is played on this node's radio.
 * Off unless the operator turns it on. Three parts, all undone when it is turned off:
 *  1. a private node (1999, or the next free one below it) whose channel is AllStarLink's USRP
 *     interface (USRP/127.0.0.1:34001:32001), made by the root helper (node-manage.sh dv-radio);
 *  2. hamVCR sends its audio there (its /api/air, hamVCR 0.1.11+);
 *  3. the main node links that node in local monitor mode (ilink 8): heard on the main node's radio
 *     only, never relayed to the nodes it is linked to, and nothing goes back to hamVCR.
 * hamVCR is a separate (GPL) program: only its HTTP API is used.
 */
const USRP_PORT = 34001; // AllStarLink's USRP interface listens here (node-setup's default)
const CHECK_MS = 30e3;

class DvRadio {
  /** ctx: { store, nodes, control, nodeManager, hamvcr, onChange } */
  constructor(ctx) {
    Object.assign(this, ctx);
    this.linkedAt = 0;
    this.lastError = '';
    this.lastLinkTry = 0;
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
    await this.hamvcr.air({ enabled: true, port: USRP_PORT });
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

  /** Every 30 s while on: keep the link up (a "disconnect all" or a restart drops it), and hamVCR sending. */
  async check() {
    if (!this.s.enabled) return;
    const node = this.s.node;
    const r = this._helperDone();
    if (r && !r.ok) { this.lastError = r.message; return; }
    if (this.nodeManager.pending || this.nodeManager.saved.restartNeeded) return; // node not loaded yet
    if (this.nodes.asterisk && !this.nodes.asterisk.includes(node)) return;
    const st = this.control.statusOf(this.control.main);
    if (!st?.amiConnected || st.amiError) return;
    if (!st.connections?.some((c) => String(c.node) === node) && Date.now() - this.lastLinkTry > 25e3) {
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

  start() {
    this.timer = setInterval(() => this.check().catch((e) => console.warn(`[dv-radio] ${e.message}`)), CHECK_MS);
    this.timer.unref?.();
    return this;
  }
}

module.exports = { DvRadio, USRP_PORT };

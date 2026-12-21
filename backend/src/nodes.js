'use strict';
/**
 * The local AllStar nodes this dashboard uses.
 *
 *  - The MAIN node is NODE_NUMBER from .env. It is the station's own node: everything that existed
 *    before multi-node support (dashboard controls, widget, header) is about it.
 *  - SPARE nodes are extra nodes in the same Asterisk (usually "HUB node w/no radio interface"),
 *    added from Settings -> Nodes. They only ever link in monitor mode and are used to record
 *    several nets at the same time. They are stored in db.json (settings.extraNodes) so adding one
 *    never needs a dashboard restart. EXTRA_NODES in .env (comma list) is also honored.
 *
 * An install with no spare nodes behaves exactly like a single-node install.
 */
const NODE_RE = /^\d{4,7}$/;

class Nodes {
  constructor({ cfg, store }) {
    this.cfg = cfg;
    this.store = store;
    // What Asterisk reports (`rpt localnodes`); null = not known yet.
    this.asterisk = null;
  }

  get main() {
    return String(this.cfg.localNode);
  }

  get _stored() {
    const s = this.store.data.settings || (this.store.data.settings = {});
    if (!Array.isArray(s.extraNodes)) s.extraNodes = [];
    return s.extraNodes;
  }

  _envExtras() {
    return String(this.cfg.extraNodes || '')
      .split(/[\s,]+/)
      .filter((n) => NODE_RE.test(n));
  }

  /** Spare node numbers, in the order they were added. */
  spares() {
    const out = [];
    for (const n of [...this._stored.map((x) => String(x.number)), ...this._envExtras()]) {
      if (n !== this.main && !out.includes(n)) out.push(n);
    }
    return out;
  }

  numbers() {
    return [this.main, ...this.spares()];
  }

  isLocal(n) {
    return this.numbers().includes(String(n));
  }

  isSpare(n) {
    return this.spares().includes(String(n));
  }

  /** True when EXTRA_NODES in the settings file lists `n` (whether or not it has a stored label). */
  isFromEnv(n) {
    n = String(n);
    return n !== this.main && this._envExtras().includes(n);
  }

  /**
   * Nodes removed from the dashboard that Asterisk may still be running until its next restart.
   * They are still polled, so a link still up on one keeps the automatic restart waiting.
   */
  get _retiring() {
    const s = this.store.data.settings || (this.store.data.settings = {});
    if (!Array.isArray(s.retiringNodes)) s.retiringNodes = [];
    return s.retiringNodes;
  }

  retiring() {
    return this._retiring.map(String).filter((n) => !this.isLocal(n));
  }

  /** Every node Asterisk may be running: the dashboard's nodes plus retiring ones. */
  running() {
    return [...this.numbers(), ...this.retiring()];
  }

  /** After an Asterisk restart: forget retiring nodes it no longer runs (all, if unknown). */
  clearRetiring(stillRunning = null) {
    const keep = stillRunning ? this._retiring.filter((n) => stillRunning.includes(String(n))) : [];
    if (keep.length === this._retiring.length) return;
    this.store.data.settings.retiringNodes = keep;
    this.store.save();
  }

  /**
   * Connected nodes the operator keeps OUT of the "Connected nodes" list (e.g. a private hub or
   * beacon room that stays linked all the time). Hiding is cosmetic: the link is still polled and
   * still counts for restart-safety and bridging checks; node-control only marks it `hidden` and the
   * UI leaves it out. Stored in db.json (settings.hiddenLinks); HIDDEN_LINKS in .env is also honored.
   */
  get _hidden() {
    const s = this.store.data.settings || (this.store.data.settings = {});
    if (!Array.isArray(s.hiddenLinks)) s.hiddenLinks = [];
    return s.hiddenLinks;
  }

  _envHidden() {
    return String(this.cfg.hiddenLinks || '')
      .split(/[\s,]+/)
      .filter((n) => NODE_RE.test(n));
  }

  /**
   * Node numbers hidden from the Connected-nodes list. Any connected node may be hidden except the
   * main node; that includes one of this station's own spare/hub nodes (e.g. a full-duplex go-between
   * or recorder hub that is always linked). Hiding never changes whether a node is registered or
   * local — it only keeps the link out of the list — so a hidden spare is still streamable and still
   * counts everywhere.
   */
  hiddenLinks() {
    const out = [];
    for (const n of [...this._hidden.map(String), ...this._envHidden()]) {
      if (n !== this.main && !out.includes(n)) out.push(n);
    }
    return out;
  }

  isHiddenLink(n) {
    return this.hiddenLinks().includes(String(n));
  }

  /** Hide a connected node from the list. Returns false if the number is not valid. */
  hideLink(n) {
    n = String(n == null ? '' : n).trim();
    if (!NODE_RE.test(n) || n === this.main) return false;
    if (!this._hidden.map(String).includes(n)) {
      this._hidden.push(n);
      this.store.save();
    }
    return true;
  }

  /** Stop hiding a connected node. */
  unhideLink(n) {
    n = String(n == null ? '' : n).trim();
    const list = this._hidden;
    const i = list.map(String).indexOf(n);
    if (i >= 0) {
      list.splice(i, 1);
      this.store.save();
    }
  }

  /**
   * A spare node's role:
   *  - 'recorder' (default): a radio-less node used to record several nets at the same time.
   *  - 'bridge': a node that feeds a web stream or the net room and stays linked all the time. It is
   *    still a local node (streamable, counts everywhere); the role only changes how it is shown, and
   *    since it is always linked the scheduler's "any free recorder" never picks it anyway.
   * The main node has no role.
   */
  roleOf(n) {
    n = String(n);
    if (n === this.main) return 'main';
    if (!this.isSpare(n)) return null;
    const stored = this._stored.find((x) => String(x.number) === n);
    return stored && stored.role === 'bridge' ? 'bridge' : 'recorder';
  }

  isBridge(n) {
    return this.roleOf(n) === 'bridge';
  }

  /** Spare nodes used for recording (role 'recorder'), in the order they were added. */
  recorders() {
    return this.spares().filter((n) => !this.isBridge(n));
  }

  /** Spare nodes marked as bridges (role 'bridge'), in the order they were added. */
  bridges() {
    return this.spares().filter((n) => this.isBridge(n));
  }

  /** Set a spare node's role ('recorder' or 'bridge'). Returns false if it is not a spare. */
  setRole(number, role) {
    number = String(number);
    if (number === this.main || !this.isSpare(number)) return false;
    role = role === 'bridge' ? 'bridge' : 'recorder';
    let x = this._stored.find((y) => String(y.number) === number);
    if (!x) {
      x = { number }; // a spare that lives only in EXTRA_NODES: give it a stored row to carry the role
      this._stored.push(x);
    }
    if (role === 'bridge') x.role = 'bridge';
    else delete x.role;
    this.store.save();
    return true;
  }

  label(n) {
    n = String(n);
    if (n === this.main) return this.store.data.settings?.mainNodeLabel || 'Main node';
    const stored = this._stored.find((x) => String(x.number) === n);
    if (stored?.label) return stored.label;
    if (this.isBridge(n)) return `Bridge ${this.bridges().indexOf(n) + 1}`;
    return `Recorder ${this.recorders().indexOf(n) + 1}`;
  }

  /** For the API / UI. */
  list() {
    return this.numbers().map((n) => ({
      number: n,
      main: n === this.main,
      label: this.label(n),
      role: this.roleOf(n),
      fromEnv: this.isFromEnv(n),
      // false = Asterisk doesn't have this node (yet): e.g. waiting for the Asterisk restart.
      inAsterisk: this.asterisk ? this.asterisk.includes(n) : null,
    }));
  }

  add(number, label = '', role = 'recorder') {
    number = String(number);
    if (!NODE_RE.test(number)) throw new Error('Node number: 4-7 digits');
    if (this.isLocal(number)) return false;
    const entry = { number, label: String(label || '').slice(0, 40), addedAt: new Date().toISOString() };
    if (role === 'bridge') entry.role = 'bridge';
    this._stored.push(entry);
    const r = this._retiring.indexOf(number);
    if (r >= 0) this._retiring.splice(r, 1); // re-added before the restart
    this.store.save();
    return true;
  }

  remove(number) {
    number = String(number);
    const list = this._stored;
    const i = list.findIndex((x) => String(x.number) === number);
    if (i < 0) return false;
    list.splice(i, 1);
    if (!this._retiring.includes(number)) this._retiring.push(number);
    this.store.save();
    return true;
  }

  setLabel(number, label) {
    number = String(number);
    label = String(label || '').trim().slice(0, 40);
    if (number === this.main) this.store.data.settings.mainNodeLabel = label;
    else {
      const x = this._stored.find((y) => String(y.number) === number);
      if (x) x.label = label;
      else if (this.isSpare(number)) this._stored.push({ number, label });
      else return false;
    }
    this.store.save();
    return true;
  }
}

/** Parses `rpt localnodes` output (a header, then one node number per line). */
function parseLocalNodes(out) {
  return String(out || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /^\d{3,7}$/.test(l));
}

module.exports = { Nodes, parseLocalNodes, NODE_RE };

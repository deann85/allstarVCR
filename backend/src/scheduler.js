'use strict';
/**
 * Connection scheduler: node-cron jobs send connect/disconnect commands over AMI (with retries;
 * a scheduled connect is also tried again when the link doesn't come up),
 * start/stop recordings for schedules marked "record", and log every run to the history. Jobs run
 * while this app is running. A reconcile() interval (see below) is a safety net: when a node-cron
 * tick is dropped because the event loop was briefly blocked, it still brings the net up shortly
 * after its start time.
 *
 * Each schedule links one local node (schedule.localNode): '' = the main node, a spare node's
 * number, or 'spare' = any recording node that is free when it starts. Spare nodes only monitor,
 * so two overlapping nets can be recorded at the same time.
 */
const { EventEmitter } = require('events');
const { randomUUID } = require('crypto');
const cron = require('node-cron');
const { planFor, preStep, cronExpr, finalFireStamp, toMin, skipsToday, sessionDate, addDays } = require('./schedule-utils');
const appSettings = require('./app-settings');
const { ctStamp, ctParts } = require('./time');
const announceSchedule = require('./announce-schedule');
const dvSchedule = require('./dv-schedule');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Scheduler extends EventEmitter {
  constructor({ store, control, cfg }) {
    super();
    Object.assign(this, { store, control, cfg });
    this.tasks = [];
    this.chain = Promise.resolve();
    this.maint = null;
    this.reconTimer = null; // interval that repairs missed node-cron ticks (independent of node-cron)
    this._reconciling = false;
    this._fired = new Map(); // "scheduleId:action:sessionDate" the reconciler has handled -> that date
    this.recorder = null; // set by server.js
    this.announcer = null; // set by server.js (announcement library)
    this.hamvcr = null; // set by server.js (HamvcrClient: the hamVCR add-on, for digital voice schedules)
    // Spare nodes promised to someone who is linking them right now: node -> { owner, until }.
    // A link takes a moment to show up in the polled status, so without this two requests at the
    // same moment could both see a node as free and link two nets onto it.
    this.reserved = new Map();
  }

  /** Settings page values (settings.app in db.json) over the recommended defaults. */
  get prefs() {
    return appSettings.current(this.store.data.settings?.app);
  }

  /** Re-arms every job. Serialized; resolves to { armed }. */
  apply() {
    const p = this.chain.then(() => this._apply());
    this.chain = p.catch(() => {});
    return p;
  }

  async _apply() {
    this._stopTasks();
    this._expire();
    if (!this.maint) {
      this.maint = cron.schedule(
        '*/5 * * * *',
        () => this._expire(),
        { timezone: this.cfg.timezone }
      );
    }
    if (!this.reconTimer) {
      // A plain interval, not a cron job: node-cron is the thing that misses ticks, so the safety
      // net for a missed tick must not depend on it.
      const sec = Math.max(10, this.prefs.scheduler.reconcileSec ?? 30);
      this.reconTimer = setInterval(() => this.reconcile().catch(() => {}), sec * 1000);
      if (this.reconTimer.unref) this.reconTimer.unref();
    }
    for (const s of this.store.data.schedules) {
      if (!s.enabled) continue;
      if (!s.recordOnly) this._arm(s);
      if (s.record) this._armRecording(s);
    }
    for (const a of this.announceSchedules) if (a.enabled) this._armAnnounce(a);
    for (const d of this.dvSchedules) if (d.enabled) this._armDv(d);
    return { armed: this.tasks.length };
  }

  _arm(s) {
    const steps = planFor(s);
    const { dropBeforeConnect, dropLeadMinutes } = this.prefs.scheduler;
    const pre = dropBeforeConnect && s.localNode !== 'spare' && steps.find((st) => st.action === 'connect');
    for (const step of pre ? [preStep(pre, dropLeadMinutes), ...steps] : steps) {
      const expr = cronExpr(step);
      if (!cron.validate(expr)) {
        this.log({ scheduleId: s.id, label: s.label, node: s.node, action: step.action, ok: false, message: `Invalid cron expression ${expr}` });
        continue;
      }
      const run = step.action === 'predrop' ? () => this.preDrop(s.id) : () => this.fire(s.id, step.action, 'cron');
      this.tasks.push(cron.schedule(expr, run, { timezone: this.cfg.timezone }));
    }
  }

  _armRecording(s) {
    if (!this.recorder) return;
    const steps = planFor(s);
    const window = s.disconnect ? ((toMin(s.disconnect) - toMin(s.connect) + 1440) % 1440 || 1440) : this.prefs.recorder.maxMinutes;
    for (const step of steps) {
      const expr = cronExpr(step);
      if (!cron.validate(expr)) continue;
      this.tasks.push(
        cron.schedule(
          expr,
          async () => {
            const cur = this.store.data.schedules.find((x) => x.id === s.id);
            if (!cur) return;
            if (step.action === 'connect' && (!cur.enabled || !cur.record)) return;
            if (this.skipsNow(cur, step.action)) return;
            try {
              if (step.action === 'connect') {
                // Which session of the net this is (the date it connects, node time), taken before the
                // delay so a net starting just before midnight keeps its own date.
                const occurrence = ctParts(this.cfg.timezone).date;
                // Give the link a few seconds to come up before the recording call joins.
                await sleep(this.prefs.recorder.startDelaySec * 1000);
                const localNode = await this.recordingNode(cur);
                const r = await this.recorder.start({
                  label: cur.label,
                  scheduleId: cur.id,
                  netId: cur.netId,
                  targetNode: cur.node,
                  localNode,
                  maxMinutes: window + 5,
                  source: 'schedule',
                  occurrence,
                });
                const on = localNode !== this.main ? ` on node ${localNode}` : '';
                this.log({ scheduleId: cur.id, label: cur.label, node: cur.node, localNode, action: 'record-start', ok: true, message: `Recording ${r.id}${on}` });
              } else {
                await this.recorder.stopForSchedule(cur.id);
                this.log({ scheduleId: cur.id, label: cur.label, node: cur.node, action: 'record-stop', ok: true, message: 'Recording saved' });
              }
            } catch (e) {
              this.log({ scheduleId: cur.id, label: cur.label, node: cur.node, action: `record-${step.action === 'connect' ? 'start' : 'stop'}`, ok: false, message: e.message });
            }
          },
          { timezone: this.cfg.timezone }
        )
      );
    }
  }

  get announceSchedules() {
    const d = this.store.data;
    if (!Array.isArray(d.announceSchedules)) d.announceSchedules = [];
    return d.announceSchedules;
  }

  get dvSchedules() {
    const d = this.store.data;
    if (!Array.isArray(d.dvSchedules)) d.dvSchedules = [];
    return d.dvSchedules;
  }

  _armDv(d) {
    for (const step of planFor(d)) {
      const expr = cronExpr(step);
      if (!cron.validate(expr)) {
        this.log({ scheduleId: d.id, label: d.label, kind: 'dv', action: step.action, ok: false, message: `Invalid cron expression ${expr}` });
        continue;
      }
      this.tasks.push(cron.schedule(expr, () => this.fireDv(d.id, step.action, 'cron').catch(() => {}), { timezone: this.cfg.timezone }));
    }
  }

  /**
   * Digital voice schedule (hamVCR add-on): 'connect' tunes hamVCR to the schedule's network until
   * its end time (plus a few minutes, so it ends by itself if allstarVCR is down then); 'disconnect'
   * puts hamVCR back on its own setting. source: 'cron' or 'manual' (Start now / Stop now).
   */
  async fireDv(id, action, source = 'manual') {
    const d = this.dvSchedules.find((x) => x.id === id);
    if (!d) throw new Error('Schedule not found');
    if (source === 'cron' && !d.enabled) return { ok: false, message: 'disabled' };
    const entry = { scheduleId: d.id, label: d.label, kind: 'dv', network: dvSchedule.describe(d), action, source };
    if (source === 'cron' && this.skipsNow(d, action)) {
      if (action === 'connect') this.log({ ...entry, action: 'skip', ok: true, message: 'Skipped this day (set in the Scheduler)' });
      return { ok: true, message: 'skipped this day' };
    }
    const { attempts: tries, retryDelaySec } = this.prefs.scheduler;
    const attempts = source === 'cron' ? tries : 1;
    let r = { ok: false, message: 'The hamVCR add-on is not set up' };
    for (let i = 1; i <= attempts && this.hamvcr; i++) {
      try {
        if (action === 'connect') {
          const now = ctParts(this.cfg.timezone);
          r = await this.hamvcr.tune(dvSchedule.tuneBody(d, { from: source === 'manual' ? now.h * 60 + now.mi : null }));
        } else {
          r = await this.hamvcr.release(d.id);
        }
      } catch (e) {
        r = { ok: false, message: e.message };
      }
      if (r.ok) {
        if (i > 1) r.message = `${r.message} (try ${i} of ${attempts})`;
        break;
      }
      if (i < attempts) await sleep(retryDelaySec * 1000);
    }
    this.log({ ...entry, ok: r.ok, message: r.message });
    if (source === 'cron' && d.oneTime && action === 'disconnect') {
      d.enabled = false;
      d.completedAt = new Date().toISOString();
      this.store.save();
      this.emit('changed', 'dvSchedules');
      this.apply();
    }
    return r;
  }

  _armAnnounce(a) {
    if (!this.announcer) return;
    for (const expr of announceSchedule.cronExprs(a)) {
      if (!cron.validate(expr)) {
        this.log({ scheduleId: a.id, label: a.label, action: 'announce', ok: false, message: `Invalid cron expression ${expr}` });
        continue;
      }
      this.tasks.push(cron.schedule(expr, () => this.announce(a.id, 'cron').catch(() => {}), { timezone: this.cfg.timezone }));
    }
  }

  /**
   * Plays an announcement schedule's announcement. From a timer ('cron') it waits for a quiet
   * channel first (and skips the play if the channel stays busy); 'manual' plays right away.
   */
  async announce(id, source = 'manual') {
    const a = this.announceSchedules.find((x) => x.id === id);
    if (!a) throw new Error('Schedule not found');
    if (source === 'cron' && !a.enabled) return { ok: false, message: 'disabled' };
    const node = a.localNode && this.control.nodes?.isLocal?.(a.localNode) ? String(a.localNode) : this.main;
    const entry = { scheduleId: a.id, label: a.label, node, action: 'announce', mode: a.mode, source };
    let r;
    try {
      r = await this.announcer.play(a.announcementId, node, { mode: a.mode, wait: source === 'cron' });
    } catch (e) {
      r = { ok: false, message: e.message };
    }
    this.log({ ...entry, action: r.skipped ? 'announce-skip' : 'announce', ok: r.ok, message: r.message });
    if (source === 'cron' && a.oneTime && announceSchedule.lastPlayStamp(a) <= ctStamp(this.cfg.timezone)) {
      a.enabled = false;
      a.completedAt = new Date().toISOString();
      this.store.save();
      this.emit('changed', 'announceSchedules');
      this.apply();
    }
    return r;
  }

  _stopTasks() {
    for (const t of this.tasks) t.stop();
    this.tasks = [];
  }

  // ---------------------------------------------------------------- local nodes

  get main() {
    return String(this.cfg.localNode ?? this.control.main ?? '');
  }

  spares() {
    return this.control.nodes ? this.control.nodes.spares() : [];
  }

  _statusOf(local) {
    return this.control.statusOf ? this.control.statusOf(local) : this.control.status;
  }

  /** The link from `local` to `target` is up: listed with a mode, or ESTABLISHED. */
  _linkUp(target, local) {
    const c = (this._statusOf(local)?.connections || []).find((x) => x.node === target);
    return Boolean(c && (c.modeCode || c.state === 'ESTABLISHED'));
  }

  /** Waits up to `ms` for the link to come up (the status is polled about once a second). */
  async _waitForLink(target, local, ms) {
    const until = Date.now() + ms;
    for (;;) {
      if (this._linkUp(target, local)) return true;
      if (Date.now() >= until) return false;
      await sleep(Math.min(1000, Math.max(50, until - Date.now())));
    }
  }

  /** Before a connect is sent again: drops a half-made link to `target` that is still trying. */
  async _clearStuckLink(target, local) {
    const c = (this._statusOf(local)?.connections || []).find((x) => x.node === target);
    if (c && !this._linkUp(target, local)) {
      try { await this.control.disconnect(target, local); } catch { /* the connect is sent anyway */ }
      await sleep(2000);
    }
  }

  /** Schedules on "any free recording node": { scheduleId: spare node it is using }. Persisted. */
  get assignments() {
    const d = this.store.data;
    if (!d.spareAssign || typeof d.spareAssign !== 'object') d.spareAssign = {};
    return d.spareAssign;
  }

  /**
   * The local node schedule `s` uses: its own choice (a spare that still exists), the spare it was
   * given for "any free recording node" (null while it has none), or the main node.
   */
  localFor(s) {
    if (s.localNode === 'spare') {
      const n = this.assignments[s.id];
      return n && this.spares().includes(n) ? n : null;
    }
    if (s.localNode && this.spares().includes(String(s.localNode))) return String(s.localNode);
    return this.main;
  }

  /**
   * True when spare node `n` is up and isn't linked, recording, reserved, or held by another
   * schedule. `except`: a schedule id / reservation owner that doesn't count against it.
   */
  spareFree(n, exceptScheduleId = '') {
    const r = this.reserved.get(n);
    if (r && r.until > Date.now() && r.owner !== exceptScheduleId) return false;
    const st = this._statusOf(n);
    if (!st?.amiConnected || st.amiError || (st.connections || []).length) return false;
    if (this.recorder?.list?.some((r) => r.status === 'recording' && r.node === n)) return false;
    return !Object.entries(this.assignments).some(
      ([id, node]) => node === n && id !== exceptScheduleId && this.store.data.schedules.some((x) => x.id === id && x.enabled)
    );
  }

  pickSpare(exceptScheduleId = '') {
    return this.spares().find((n) => this.spareFree(n, exceptScheduleId)) || null;
  }

  /**
   * Picks a free spare node and reserves it for `owner` in the same step (nothing async in
   * between), so no one else can take it while `owner` links it. Returns the node or null.
   * Call settleSpare() once the link is made, or releaseSpare() if it failed.
   */
  reserveSpare(owner, exceptScheduleId = owner) {
    const n = this.pickSpare(exceptScheduleId);
    if (n) this.reserved.set(n, { owner, until: Date.now() + 120e3 });
    return n;
  }

  /** The link is made: keep the reservation a few polls longer, until the status shows it. */
  settleSpare(n, owner) {
    const r = this.reserved.get(n);
    if (!r || r.owner !== owner) return;
    r.until = Date.now() + Math.max(10e3, (this.cfg.pollMs || 1000) * 5);
  }

  releaseSpare(n, owner) {
    if (n && this.reserved.get(n)?.owner === owner) this.reserved.delete(n);
  }

  /** The local node that already has `target` linked (main node first), or null. */
  nodeLinkedTo(target) {
    target = String(target);
    return [this.main, ...this.spares()].find((n) => (this._statusOf(n)?.connections || []).some((c) => c.node === target)) || null;
  }

  /** Which local node a schedule's recording uses. */
  async recordingNode(s) {
    if (s.recordOnly) return this.nodeLinkedTo(s.node) || this.main;
    if (s.localNode === 'spare') {
      // The connect step (same minute) picks the spare; it may still be retrying.
      for (let i = 0; i < 60; i++) {
        const n = this.localFor(s);
        if (n) return n;
        await sleep(1000);
      }
      throw new Error('No recording node was free for this net, so it was not recorded');
    }
    return this.localFor(s);
  }

  /**
   * Links made by schedules: { localNode: { target: scheduleId } }. Persisted so a restart doesn't
   * forget them. Older versions kept a flat { target: scheduleId } map (main node only); it is
   * moved under the main node the first time it is read.
   */
  get links() {
    const d = this.store.data;
    if (!d.scheduleLinks || typeof d.scheduleLinks !== 'object') d.scheduleLinks = {};
    const l = d.scheduleLinks;
    const old = Object.entries(l).filter(([, v]) => typeof v === 'string');
    if (old.length) {
      const main = (l[this.main] = typeof l[this.main] === 'object' ? l[this.main] : {});
      for (const [k, v] of old) {
        if (k !== this.main) delete l[k];
        main[k] = v;
      }
    }
    return l;
  }

  linksOf(local) {
    const l = this.links;
    if (!l[local] || typeof l[local] !== 'object') l[local] = {};
    return l[local];
  }

  /**
   * Runs dropLeadMinutes before schedule `id` connects: on the local node that schedule uses,
   * disconnects what other schedules linked (dropScope 'scheduled': hand-made links stay up) or
   * every link (dropScope 'all'), so the next net doesn't overlap the last one. The incoming net's
   * own node is never dropped, and other local nodes are never touched.
   */
  async preDrop(id) {
    const s = this.store.data.schedules.find((x) => x.id === id);
    if (!s || !s.enabled || s.recordOnly) return { ok: false, message: 'skipped' };
    if (this.skipsNow(s, 'predrop')) return { ok: true, dropped: [], message: 'skipped this day' };
    const { dropBeforeConnect, dropScope } = this.prefs.scheduler;
    if (!dropBeforeConnect) return { ok: true, dropped: [], message: 'turned off in Settings' };
    // "Any free recording node" only ever takes a node with nothing linked.
    if (s.localNode === 'spare') return { ok: true, dropped: [], message: 'uses a free recording node' };
    const local = this.localFor(s);
    const st = this._statusOf(local);
    if (!st?.amiConnected) {
      this.log({ scheduleId: s.id, label: s.label, node: s.node, localNode: local, action: 'pre-drop', ok: false, message: 'AMI not connected' });
      return { ok: false, message: 'AMI not connected' };
    }
    const linked = new Set((st.connections || []).map((c) => c.node));
    const links = this.linksOf(local);
    let changed = false;
    for (const n of Object.keys(links)) {
      if (!linked.has(n)) {
        delete links[n]; // already gone (dropped by hand, timed out, or a reload)
        changed = true;
      }
    }
    const targets = (dropScope === 'all' ? [...linked] : Object.keys(links)).filter((n) => n !== s.node);
    if (changed && !targets.length) this.store.save();
    if (!targets.length) return { ok: true, dropped: [] };
    const dropped = [];
    const failed = [];
    for (const n of targets) {
      try {
        await this.control.disconnect(n, local);
        delete links[n];
        dropped.push(n);
      } catch (e) {
        failed.push(`${n}: ${e.message}`);
      }
    }
    const ok = !failed.length;
    const what = dropScope === 'all' ? 'link' : 'scheduled link';
    const on = local !== this.main ? ` on node ${local}` : '';
    const message = [dropped.length && `Dropped ${what} ${dropped.join(', ')}${on} before ${s.node} connects`, ...failed].filter(Boolean).join('; ');
    this.log({ scheduleId: s.id, label: s.label, node: s.node, localNode: local, action: 'pre-drop', ok, message });
    return { ok, dropped, message };
  }

  /** True when this timer belongs to a session the schedule sits out (skipDates). */
  skipsNow(s, action) {
    return skipsToday(s, action, ctParts(this.cfg.timezone).date, this.prefs.scheduler.dropLeadMinutes || 0);
  }

  /**
   * Executes a schedule action now. source: 'cron' (timer), 'recover' (the reconciler repairing a
   * missed timer — treated exactly like 'cron' but logged distinctly) or 'manual' (Run now button).
   */
  async fire(id, action, source = 'manual') {
    const s = this.store.data.schedules.find((x) => x.id === id);
    if (!s) throw new Error('Schedule not found');
    if (source !== 'manual' && !s.enabled) return { ok: false, message: 'disabled' };
    if (source !== 'manual' && this.skipsNow(s, action)) {
      if (action === 'connect') this.log({ scheduleId: s.id, label: s.label, node: s.node, action: 'skip', ok: true, message: 'Skipped this day (set in the Scheduler)' });
      return { ok: true, message: 'skipped this day' };
    }

    const { attempts: tries, retryDelaySec, verifySec } = this.prefs.scheduler;
    const attempts = source !== 'manual' ? tries : 1;
    let local = this.localFor(s);
    let ok = false;
    let message = '';

    if (local === null && action === 'connect') {
      // "Any free recording node": take one now (retrying: a node may be finishing its last net).
      for (let i = 1; i <= attempts && local === null; i++) {
        local = this.reserveSpare(s.id);
        if (!local && i < attempts) await sleep(retryDelaySec * 1000);
      }
      if (local) this.assignments[s.id] = local;
      else message = 'No recording node is free (they are all linked or recording)';
    } else if (local === null) {
      ok = true;
      message = 'Not connected; nothing sent';
    }

    // Spare nodes only ever monitor.
    const mode = local !== null && local !== this.main ? 'monitor' : s.mode;
    if (local !== null) {
      // Don't re-send a link command that would do nothing: app_rpt may announce
      // "already connected" / "not connected" on the air.
      const st = this._statusOf(local);
      const link = (st?.connections || []).find((c) => c.node === s.node);
      const wantCode = mode === 'monitor' ? 'R' : 'T';
      const noop = Boolean(st?.amiConnected) && ((action === 'connect' && link?.modeCode === wantCode) || (action === 'disconnect' && !link));
      ok = noop;
      message = noop ? (action === 'connect' ? 'Already connected in this mode; nothing sent' : 'Not connected; nothing sent') : '';
      // A scheduled connect is checked: app_rpt takes the command even when the far node is busy
      // or never answers, so if the link isn't up after verifySec it is sent again.
      const verify = source !== 'manual' && action === 'connect' && verifySec > 0;
      for (let i = 1; i <= attempts && !ok; i++) {
        // Keep a borrowed recording node promised to this schedule while it is still trying.
        if (s.localNode === 'spare' && this.reserved.get(local)?.owner === s.id) this.reserved.get(local).until = Date.now() + 120e3;
        try {
          if (verify && i > 1) await this._clearStuckLink(s.node, local);
          const out = action === 'connect' ? await this.control.connect(s.node, mode, local) : await this.control.disconnect(s.node, local);
          message = out || 'OK';
          ok = true;
          if (verify && !(await this._waitForLink(s.node, local, verifySec * 1000))) {
            ok = false;
            message = `Connect sent, but the link to ${s.node} did not come up within ${verifySec} s`;
          }
        } catch (e) {
          message = e.message;
        }
        if (ok && i > 1) message = `${message} (try ${i} of ${attempts})`;
        if (!ok && i < attempts) await sleep(retryDelaySec * 1000);
      }
      if (s.localNode === 'spare') (ok && action === 'connect' ? this.settleSpare(local, s.id) : this.releaseSpare(local, s.id));
      if (ok && action === 'connect') this.linksOf(local)[s.node] = s.id;
      if (ok && action === 'disconnect') delete this.linksOf(local)[s.node];
      if (local !== this.main) message = `${message} (node ${local})`;
    }
    if (s.localNode === 'spare' && (action === 'disconnect' || !ok)) delete this.assignments[s.id];
    this.log({ scheduleId: s.id, label: s.label, node: s.node, localNode: local || '', action, mode, ok, message, source });
    if (action === 'disconnect' && this.recorder) this.recorder.stopForSchedule(s.id).catch(() => {});

    if (source !== 'manual' && s.oneTime && (action === 'disconnect' || !s.disconnect)) {
      s.enabled = false;
      s.completedAt = new Date().toISOString();
      this.store.save();
      this.emit('changed');
      this.apply();
    }
    return { ok, message, localNode: local || '' };
  }

  /**
   * Safety net for a missed node-cron tick. node-cron drops a job when the event loop is briefly
   * blocked at the top of a minute (heavy IO, or another cron — e.g. an hourly time announcement —
   * firing on the hour on a busy node), and on a node whose nets all start on the hour that means
   * the connect never happens. This runs on a plain interval and, for a short window after each
   * scheduled connect/disconnect, brings the node back to what the schedule asks for: it connects a
   * net that should be up but isn't, and drops a scheduled link whose end time just passed. Each
   * session is repaired at most once; only the first minute is left to the real timer; and only a
   * link the schedule itself made is ever dropped, so hand-made links — and a net an operator took
   * down on purpose — are never touched.
   */
  async reconcile() {
    if (this._reconciling) return;
    this._reconciling = true;
    try {
      const window = Math.max(2, this.prefs.scheduler.reconcileMinutes ?? 5); // minutes after a step
      const { date: today, h, mi } = ctParts(this.cfg.timezone);
      const nowMin = h * 60 + mi;
      const [yy, mm, dd] = today.split('-').map(Number);
      const dow = new Date(Date.UTC(yy, mm - 1, dd)).getUTCDay(); // 0 = Sunday, like schedule.days
      this._pruneFired(today);
      for (const s of this.store.data.schedules) {
        try {
          if (!s.enabled || s.recordOnly) continue;
          if (s.localNode === 'spare') continue; // free-recording-node nets are the recorder's job
          const local = this.localFor(s);
          if (local === null) continue;
          const st = this._statusOf(local);
          if (!st || !st.amiConnected || st.amiError) continue; // wait until the node is reachable
          for (const step of planFor(s)) {
            if (step.action !== 'connect' && step.action !== 'disconnect') continue;
            // Does this step belong to today? planFor already moves a past-midnight disconnect to
            // the following day, so matching its day against today is right for both actions.
            const firesToday = step.date ? step.date === today : step.dows === '*' || step.dows.includes(dow);
            if (!firesToday) continue;
            const since = nowMin - (step.hour * 60 + step.minute);
            if (since < 1 || since > window) continue; // the real timer owns the first minute
            if (this.skipsNow(s, step.action)) continue;
            const key = `${s.id}:${step.action}:${sessionDate(s, step.action, today, 0)}`;
            if (this._fired.has(key)) continue;
            const up = this._linkUp(s.node, local);
            if (step.action === 'connect' && !up) {
              this._fired.set(key, today);
              await this.fire(s.id, 'connect', 'recover');
            } else if (step.action === 'disconnect' && up && this.linksOf(local)[s.node] === s.id) {
              this._fired.set(key, today);
              await this.fire(s.id, 'disconnect', 'recover');
            }
          }
        } catch {
          /* a bad schedule must not stop the others */
        }
      }
    } finally {
      this._reconciling = false;
    }
  }

  /** Forgets reconcile markers older than yesterday, so the map can't grow without bound. */
  _pruneFired(today) {
    const cutoff = addDays(today, -1);
    for (const [k, day] of this._fired) if (day < cutoff) this._fired.delete(k);
  }

  /** Disables one-time schedules whose last action is in the past. Returns true if any changed. */
  _expire() {
    const now = ctStamp(this.cfg.timezone);
    let changed = false;
    for (const s of this.store.data.schedules) {
      if (s.oneTime && s.enabled && finalFireStamp(s) < now) {
        s.enabled = false;
        s.completedAt = new Date().toISOString();
        changed = true;
        this.log({ scheduleId: s.id, label: s.label, node: s.node, action: 'expired', ok: true, message: 'One-time schedule finished' });
      }
    }
    for (const d of this.dvSchedules) {
      if (d.oneTime && d.enabled && finalFireStamp(d) < now) {
        d.enabled = false;
        d.completedAt = new Date().toISOString();
        changed = true;
        this.log({ scheduleId: d.id, label: d.label, kind: 'dv', action: 'expired', ok: true, message: 'One-time schedule finished' });
      }
    }
    for (const a of this.announceSchedules) {
      if (a.oneTime && a.enabled && announceSchedule.lastPlayStamp(a) < now) {
        a.enabled = false;
        a.completedAt = new Date().toISOString();
        changed = true;
        this.log({ scheduleId: a.id, label: a.label, action: 'expired', ok: true, message: 'One-time announcement finished' });
      }
    }
    if (changed) {
      this.store.save();
      this.emit('changed');
    }
    return changed;
  }

  log(entry) {
    const h = this.store.data.history;
    h.unshift({ id: randomUUID(), ts: new Date().toISOString(), ...entry });
    if (h.length > 300) h.length = 300;
    this.store.save();
    this.emit('history', h.slice(0, 100));
  }
}

module.exports = { Scheduler };

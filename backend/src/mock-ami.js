'use strict';
/**
 * Simulated AMI for development without an Asterisk box (AMI_MOCK=true).
 * Implements the same surface as AMIClient: connected, lastError, start(), send(), command().
 * Link commands change a fake link table, and random "talkers" key up so the UI has
 * something to show.
 */
const { EventEmitter } = require('events');

const hms = (sec) => {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  return [h, m, s].map((n) => String(n).padStart(2, '0')).join(':');
};

class MockAMI extends EventEmitter {
  constructor(cfg) {
    super();
    this.cfg = cfg;
    this.connected = false;
    this.lastError = null;
    this.linksBy = new Map(); // local node -> Map(node -> { mode: 'T'|'R', since, dir })
    this.seen = new Set([String(cfg.localNode)]); // local nodes the dashboard asked about
    this.talker = null; // null | 'local' | node number
    this.lastKey = new Map();
    this.started = Date.now() - 3 * 86400e3 - 4321e3;
  }

  start() {
    setTimeout(() => {
      this.connected = true;
      this.emit('ready');
    }, 200);
    setInterval(() => this._tick(), 1000);
  }

  linksOf(local = this.cfg.localNode) {
    local = String(local);
    if (!this.linksBy.has(local)) this.linksBy.set(local, new Map());
    return this.linksBy.get(local);
  }

  /** Main node's links (older code and tests use this). */
  get links() {
    return this.linksOf();
  }

  _tick() {
    if (Math.random() > 0.18) return;
    const all = [...this.linksBy.values()].flatMap((m) => [...m.keys()]);
    const choices = [null, null, 'local', ...all];
    this.talker = choices[Math.floor(Math.random() * choices.length)];
    if (this.talker && this.talker !== 'local') this.lastKey.set(this.talker, Date.now());
  }

  _link(action, target, local = this.cfg.localNode) {
    const links = this.linksOf(local);
    if (action === 'disconnectAll') links.clear();
    else if (action === 'disconnect') links.delete(target);
    else if (target && !this.seen.has(target)) {
      const prev = links.get(target);
      links.set(target, { mode: { monitor: 'R', localMonitor: 'L' }[action] || 'T', since: prev?.since ?? Date.now(), dir: 'OUT' });
    }
    if (this.talker && this.talker !== 'local' && ![...this.linksBy.values()].some((m) => m.has(this.talker))) this.talker = null;
  }

  _cmd(c) {
    let m;
    const ilinkMap = { 1: 'disconnect', 2: 'monitor', 3: 'transceive', 6: 'disconnectAll', 8: 'localMonitor' };
    if ((m = /^rpt cmd (\d+) ilink (\d+) ?(\d*)/.exec(c))) {
      if (!ilinkMap[m[2]]) return `Unknown ilink ${m[2]}`;
      this._link(ilinkMap[m[2]], m[3], m[1]);
      return '';
    }
    if ((m = /^rpt fun (\d+) (\S+)/.exec(c))) {
      const d = this.cfg.dtmf;
      const local = m[1];
      const digits = m[2].replace(/#+$/, '');
      if (digits === d.disconnectAll) this._link('disconnectAll', '', local);
      else if (digits.startsWith(d.connect)) this._link('transceive', digits.slice(d.connect.length), local);
      else if (digits.startsWith(d.monitor)) this._link('monitor', digits.slice(d.monitor.length), local);
      else if (d.localMonitor && digits.startsWith(d.localMonitor)) this._link('localMonitor', digits.slice(d.localMonitor.length), local);
      else if (digits.startsWith(d.disconnect)) this._link('disconnect', digits.slice(d.disconnect.length), local);
      return '';
    }
    if (/^rpt localnodes/.test(c)) return ['', 'Node', '----', ...this.seen].join('\n');
    if (/^core show uptime/.test(c)) return `System uptime: ${Math.floor((Date.now() - this.started) / 1000)}\nLast reload: 60`;
    if (/^core show application Record/.test(c)) return "  -= Info about Application 'Record' =-";
    if ((m = /^dialplan add extension (.+) into (\S+)/.exec(c))) {
      (this.dialplan ||= []).push(m[1]);
      return `Extension '${m[1]}' added into '${m[2]}' context`;
    }
    if (/^dialplan show/.test(c)) return (this.dialplan || []).join('\n');
    if (/^core show channels concise/.test(c)) return [...(this.calls || new Map()).keys()].map((ch) => `${ch};1!...`).join('\n');
    return '';
  }

  /** Simulated recording call: on hangup, writes a WAV with tone bursts whenever a "talker" was keyed. */
  _originate(f) {
    this.calls ||= new Map();
    const ch = f.Channel.replace(/\/n$/, '');
    const file = f.Data.split(',')[0];
    this.calls.set(ch, { file, started: Date.now(), keyed: [] });
    const call = this.calls.get(ch);
    call.timer = setInterval(() => call.keyed.push(Boolean(this.talker)), 1000);
  }
  _hangup(f) {
    const re = f.Channel.startsWith('/') ? new RegExp(f.Channel.slice(1, -1)) : null;
    for (const [ch, call] of this.calls || []) {
      if (re ? !re.test(`${ch}-0001;1`) : ch !== f.Channel) continue;
      clearInterval(call.timer);
      const rate = 8000;
      const samples = Buffer.alloc(call.keyed.length * rate * 2);
      call.keyed.forEach((on, sec) => {
        if (!on) return;
        for (let i = 0; i < rate; i++) samples.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 6000), (sec * rate + i) * 2);
      });
      const h = Buffer.alloc(44);
      h.write('RIFF', 0);
      h.writeUInt32LE(36 + samples.length, 4);
      h.write('WAVEfmt ', 8);
      h.writeUInt32LE(16, 16);
      h.writeUInt16LE(1, 20);
      h.writeUInt16LE(1, 22);
      h.writeUInt32LE(rate, 24);
      h.writeUInt32LE(rate * 2, 28);
      h.writeUInt16LE(2, 32);
      h.writeUInt16LE(16, 34);
      h.write('data', 36);
      h.writeUInt32LE(samples.length, 40);
      require('fs').writeFileSync(call.file, Buffer.concat([h, samples]));
      this.calls.delete(ch);
    }
  }

  async send(f) {
    if (!this.connected) throw new Error('AMI not connected');
    if (f.Action === 'RptStatus' && f.Command === 'XStat') {
      this.seen.add(String(f.Node));
      const links = this.linksOf(f.Node);
      const main = String(f.Node) === String(this.cfg.localNode);
      const lines = ['Response: Success', `Node: ${f.Node}`];
      let i = 10;
      for (const [node, l] of links) {
        lines.push(`Conn: ${node} 44.0.0.${i++} 0 ${l.dir} ${hms((Date.now() - l.since) / 1000)} ESTABLISHED`);
      }
      // Like app_rpt: local-monitor links aren't listed.
      const linked = [...links].filter(([, l]) => l.mode !== 'L').map(([n, l]) => `${l.mode}${n}`);
      // MOCK_NETWORK=1: a few nodes sit behind some of the links, so the network map has a network to draw
      // (hubs 29332, 40894 and 44444 get 24, 14 and 3 nodes numbered 110001.., 120001.., 130001..).
      if (process.env.MOCK_NETWORK === '1') {
        for (const [i, [hub, n]] of [['29332', 24], ['40894', 14], ['44444', 3]].entries()) {
          if (links.has(hub) && links.get(hub).mode !== 'L') for (let k = 1; k <= n; k++) linked.push(`T${110000 + i * 10000 + k}`);
        }
      }
      lines.push(`LinkedNodes: ${linked.join(', ')}`);
      lines.push(`Var: RPT_RXKEYED=${main && this.talker === 'local' ? 1 : 0}`);
      lines.push(`Var: RPT_TXKEYED=${(main && this.talker === 'local') || links.has(this.talker) ? 1 : 0}`);
      return { headers: { Response: 'Success' }, output: [], lines };
    }
    if (f.Action === 'RptStatus' && f.Command === 'SawStat') {
      const lines = ['Response: Success'];
      for (const node of this.linksOf(f.Node).keys()) {
        const since = Math.floor((Date.now() - (this.lastKey.get(node) || this.started)) / 1000);
        lines.push(`Conn: ${node} ${this.talker === node ? 1 : 0} ${since} ${since}`);
      }
      return { headers: { Response: 'Success' }, output: [], lines };
    }
    if (f.Action === 'ModuleLoad') return { headers: { Response: 'Success', Message: 'Module was successfully loaded.' }, output: [], lines: [] };
    if (f.Action === 'Originate') {
      this._originate(f);
      return { headers: { Response: 'Success', Message: 'Originate successfully queued' }, output: [], lines: [] };
    }
    if (f.Action === 'Hangup') {
      this._hangup(f);
      return { headers: { Response: 'Success' }, output: [], lines: [] };
    }
    if (f.Action === 'Command') {
      return { headers: { Response: 'Success' }, output: this._cmd(f.Command).split('\n'), lines: [] };
    }
    return { headers: { Response: 'Success' }, output: [], lines: [] };
  }

  async command(c) {
    return (await this.send({ Action: 'Command', Command: c })).output.join('\n');
  }
}

module.exports = { MockAMI };

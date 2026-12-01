'use strict';
/**
 * Turns the node's own cron jobs that link nets (asterisk -rx "rpt fun 123456 *32000" and friends)
 * into allstarVCR schedules, so the two never fight over the node (two nets linked at once, a cron
 * "disconnect all" cutting off a scheduled net, ...).
 *
 * Used by bin/cron-import.sh (as root: it can read every crontab) at install time and from the
 * Scheduler's "Import cron jobs" button:
 *
 *   node cron-import.js plan  < {sources, rptConf, mainNode, systemTz}   -> plan (JSON)
 *   node cron-import.js comment LINE...  < crontab text                    -> text with those lines off
 *   node cron-import.js uncomment         < crontab text                   -> text with our lines back on
 *
 * A cron line is only switched off when ALL of what it does became schedules. Anything else (a
 * script, a date-specific line, a command we don't recognise) stays as it was and is listed as
 * "kept" with the reason, so nothing a node relies on silently stops.
 *
 * Switched-off lines keep their text after a marker, so Undo can put back exactly those lines:
 *   #allstarVCR-imported 2026-12-01# 0 19 * * 2 /usr/sbin/asterisk -rx "rpt fun 123456 *32000"
 */
const MARK = '#allstarVCR-imported';
const MARK_RE = /^#allstarVCR-imported \d{4}-\d{2}-\d{2}# ?/;

const DOW_NAMES = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
const DAY_MIN = 24 * 60;

// ---------------------------------------------------------------- crontab lines

/** Lines of a crontab: { lineNo, raw, min, hour, dom, mon, dow, user?, command } or null for non-jobs. */
function parseLine(raw, lineNo, system) {
  const s = raw.trim();
  if (!s || s.startsWith('#')) return null;
  if (/^[A-Za-z_][A-Za-z0-9_]*\s*=/.test(s)) return null; // VAR=value
  if (s.startsWith('@')) {
    const m = /^(@\S+)\s+(.*)$/.exec(s);
    if (!m) return null;
    const rest = system ? /^(\S+)\s+(.*)$/.exec(m[2]) : null;
    return { lineNo, raw, special: m[1], user: rest ? rest[1] : undefined, command: rest ? rest[2] : m[2] };
  }
  const parts = s.split(/\s+/);
  const n = system ? 6 : 5;
  if (parts.length <= n) return null;
  const [min, hour, dom, mon, dow] = parts;
  const user = system ? parts[5] : undefined;
  // The command is everything after the time fields (and the user), as written.
  const re = new RegExp(`^(?:\\S+\\s+){${n}}`);
  return { lineNo, raw, min, hour, dom, mon, dow, user, command: s.replace(re, '') };
}

/** A cron field -> sorted numbers, or null if it uses something we don't handle. */
function field(v, lo, hi, names = {}) {
  const out = new Set();
  for (const part of String(v).toLowerCase().split(',')) {
    const m = /^(\*|[a-z0-9]+(?:-[a-z0-9]+)?)(?:\/(\d+))?$/.exec(part);
    if (!m) return null;
    const step = m[2] ? Number(m[2]) : 1;
    if (step < 1) return null;
    let a;
    let b;
    if (m[1] === '*') [a, b] = [lo, hi];
    else {
      const [x, y] = m[1].split('-').map((t) => (t in names ? names[t] : /^\d+$/.test(t) ? Number(t) : NaN));
      if (Number.isNaN(x) || (y !== undefined && Number.isNaN(y))) return null;
      [a, b] = [x, y === undefined ? (m[2] ? hi : x) : y];
    }
    if (a < lo || b > hi || a > b) return null;
    for (let i = a; i <= b; i += step) out.add(i);
  }
  return [...out].sort((p, q) => p - q);
}

/** When a line runs: { times: [minutes after midnight], days: [0-6] } or { why } if we can't say. */
function when(line) {
  if (line.special) {
    const sp = line.special.toLowerCase();
    if (sp === '@daily' || sp === '@midnight') return { times: [0], days: [0, 1, 2, 3, 4, 5, 6] };
    if (sp === '@weekly') return { times: [0], days: [0] };
    return { why: `runs ${line.special}` };
  }
  if (line.dom !== '*' || line.mon !== '*') return { why: 'runs on certain dates or months only' };
  const mins = field(line.min, 0, 59);
  const hours = field(line.hour, 0, 23);
  const dows = field(line.dow, 0, 7, DOW_NAMES);
  if (!mins || !hours || !dows) return { why: 'its time is written in a way the import does not handle' };
  if (mins.length * hours.length > 24) return { why: 'runs more than 24 times a day (not a net schedule)' };
  const days = [...new Set(dows.map((d) => d % 7))].sort((a, b) => a - b);
  const times = [];
  for (const h of hours) for (const m of mins) times.push(h * 60 + m);
  return { times, days };
}

// ---------------------------------------------------------------- what the command does

/** rpt.conf -> { nodes: [numbers], functions: { node: { digits: action } } } (action: 1|2|3|6|8|...). */
function parseRptConf(text = '') {
  const stanzas = {};
  const order = []; // file order (object keys that look like numbers come out sorted)
  let cur = null;
  for (const raw of String(text).split('\n')) {
    const l = raw.replace(/;.*$/, '').trim();
    const h = /^\[([^\]]+)\](\(([^)]*)\))?/.exec(l);
    if (h) {
      cur = h[1];
      if (!stanzas[cur]) order.push(cur);
      stanzas[cur] ||= { vars: {}, templates: (h[3] || '').split(',').map((t) => t.trim().replace(/!$/, '')).filter(Boolean) };
      continue;
    }
    const kv = /^([^=]+?)\s*=>?\s*(.*)$/.exec(l);
    if (cur && kv) stanzas[cur].vars[kv[1].trim()] = kv[2].trim();
  }
  // A stanza's value, also from its templates ([123456](node-main)).
  const get = (name, key, seen = new Set()) => {
    const st = stanzas[name];
    if (!st || seen.has(name)) return undefined;
    seen.add(name);
    if (key in st.vars) return st.vars[key];
    for (const t of st.templates) {
      const v = get(t, key, seen);
      if (v !== undefined) return v;
    }
    return undefined;
  };
  const nodes = order.filter((k) => /^\d{3,7}$/.test(k));
  const functions = {};
  for (const n of nodes) {
    const fname = get(n, 'functions') || 'functions';
    const table = {};
    const st = stanzas[fname];
    if (st) {
      for (const [digits, val] of Object.entries(st.vars)) {
        const m = /^ilink\s*,\s*(\d+)/i.exec(val);
        if (/^[0-9A-D*#]+$/i.test(digits) && m) table[digits.toUpperCase()] = Number(m[1]);
      }
    }
    functions[n] = table;
  }
  return { nodes, functions };
}

// ASL3's shipped [functions] table: the ilink ones.
const DEFAULT_FUNCTIONS = { 1: 1, 2: 2, 3: 3, 4: 4, 6: 6, 76: 6, 8: 8, 81: 11, 82: 12, 83: 13 };

/** ilink sub-command -> what it means here. */
function ilink(n) {
  if ([3, 13].includes(n)) return 'connect';
  if ([2, 8, 12].includes(n)) return 'monitor';
  if ([1, 11].includes(n)) return 'disconnect';
  if (n === 6) return 'disconnect-all';
  return null;
}

/** One Asterisk CLI command -> { local, target?, action } or null. */
function rptAction(cli, rpt) {
  const c = cli.trim().replace(/\s+/g, ' ');
  let m = /^rpt cmd (\d{3,7}) ilink (\d+)(?: (\d{3,7}))?$/i.exec(c);
  if (m) {
    const action = ilink(Number(m[2]));
    if (!action) return null;
    if (action !== 'disconnect-all' && !m[3]) return null;
    return { local: m[1], target: action === 'disconnect-all' ? undefined : m[3], action };
  }
  m = /^rpt fun (\d{3,7}) \*?([0-9A-D*#]+?)#?$/i.exec(c);
  if (m) {
    const table = { ...DEFAULT_FUNCTIONS, ...(rpt.functions[m[1]] && Object.keys(rpt.functions[m[1]]).length ? rpt.functions[m[1]] : {}) };
    const digits = m[2].toUpperCase();
    // The longest function code the digits start with; the rest is the node number.
    const codes = Object.keys(table).sort((a, b) => b.length - a.length);
    for (const code of codes) {
      if (!digits.startsWith(code)) continue;
      const action = ilink(table[code]);
      const rest = digits.slice(code.length);
      if (!action) return null;
      if (action === 'disconnect-all') return rest === '' ? { local: m[1], action } : null;
      return /^\d{3,7}$/.test(rest) ? { local: m[1], target: rest, action } : null;
    }
  }
  return null;
}

/**
 * A cron command -> [{ local, target?, action }] when it is nothing but Asterisk link commands
 * (optionally with sleeps and output redirection), else { why }.
 */
function commandActions(command, rpt) {
  const cmd = command.replace(/\s*[12]?>&[12]/g, '').replace(/\s*(?:&>|[12]?>>?)\s*\S+/g, '').trim();
  const steps = cmd.split(/\s*(?:&&|;|\|\|)\s*/).filter(Boolean);
  const out = [];
  for (const step of steps) {
    if (/^(?:\/usr\/bin\/|\/bin\/)?sleep \d+$/.test(step)) continue;
    const m = /^(?:sudo\s+(?:-u\s+\S+\s+)?)?(?:\/usr\/s?bin\/)?asterisk\s+(?:-\w+\s+)*-r?x\s+(["'])(.*)\1$/.exec(step);
    if (!m) return { why: /asterisk|rpt /.test(step) ? 'an Asterisk command the import does not recognise' : 'runs a script or other command' };
    const a = rptAction(m[2], rpt);
    if (!a) return { why: `"${m[2].slice(0, 60)}" is not a connect, monitor or disconnect` };
    out.push(a);
  }
  return out.length ? out : { why: 'no link commands' };
}

// ---------------------------------------------------------------- plan

const hhmm = (min) => `${String(Math.floor(min / 60) % 24).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;

/**
 * sources: [{ id, kind: 'user'|'file', user?, path?, text }]
 * rptConf: text of /etc/asterisk/rpt.conf; mainNode: the station's node (else the first in rpt.conf).
 * Returns { schedules: [...], lines: [{ source, lineNo, raw, status: 'imported'|'kept', reason? }] }.
 */
function plan({ sources = [], rptConf = '', mainNode = '', systemTz = '' } = {}) {
  const rpt = parseRptConf(rptConf);
  const main = mainNode || rpt.nodes[0] || '';
  const jobs = []; // lines that only link/unlink
  const lines = [];
  for (const src of sources) {
    const system = src.kind === 'file';
    String(src.text || '')
      .split('\n')
      .forEach((raw, i) => {
        const line = parseLine(raw, i + 1, system);
        if (!line || !/\brpt\s+(fun|cmd)\b/i.test(line.command)) return; // only lines about the node
        const entry = { source: src.id, lineNo: i + 1, raw: raw.trim() };
        lines.push(entry);
        const w = when(line);
        if (w.why) return Object.assign(entry, { status: 'kept', reason: w.why });
        const acts = commandActions(line.command, rpt);
        if (acts.why) return Object.assign(entry, { status: 'kept', reason: acts.why });
        const foreign = acts.find((a) => !rpt.nodes.includes(a.local));
        if (rpt.nodes.length && foreign) return Object.assign(entry, { status: 'kept', reason: `node ${foreign.local} is not one of this station's nodes` });
        jobs.push({ entry, ...w, acts, used: new Set(), needed: 0 });
      });
  }

  // Every event over a week, in minutes from Sunday 00:00.
  const events = [];
  for (const j of jobs) {
    for (const d of j.days) {
      for (const t of j.times) {
        j.acts.forEach((a, k) => {
          events.push({ job: j, at: d * DAY_MIN + t, day: d, time: t, k, ...a });
          j.needed++;
        });
      }
    }
  }
  events.sort((a, b) => a.at - b.at || a.k - b.k);
  const WEEK = 7 * DAY_MIN;

  // Each connect: the first disconnect of that node (or disconnect-all) on the same local node
  // within the next 24 hours ends it. Connects without one stay linked (schedule with no end).
  const opens = events.filter((e) => e.action === 'connect' || e.action === 'monitor');
  const ends = events.filter((e) => e.action === 'disconnect' || e.action === 'disconnect-all');
  const groups = new Map();
  for (const o of opens) {
    let best = null;
    for (const e of ends) {
      if (e.local !== o.local || (e.action === 'disconnect' && e.target !== o.target)) continue;
      const dt = (e.at - o.at + WEEK) % WEEK;
      if (dt === 0 || dt > DAY_MIN) continue;
      if (!best || dt < best.dt) best = { e, dt };
    }
    o.job.used.add(`${o.at}:${o.k}`);
    if (best) best.e.job.used.add(`${best.e.at}:${best.e.k}`);
    const end = best ? hhmm((o.time + best.dt) % DAY_MIN) : '';
    const key = [o.local, o.target, o.action, o.time, end].join('|');
    if (!groups.has(key)) groups.set(key, { local: o.local, node: o.target, mode: o.action === 'monitor' ? 'monitor' : 'transceive', connect: hhmm(o.time), disconnect: end, days: new Set(), lines: new Set(), openLines: new Set() });
    const g = groups.get(key);
    g.days.add(o.day);
    g.lines.add(`${o.job.entry.source}:${o.job.entry.lineNo}`);
    g.openLines.add(`${o.job.entry.source}:${o.job.entry.lineNo}`);
    if (best) g.lines.add(`${best.e.job.entry.source}:${best.e.job.entry.lineNo}`);
  }
  // "Disconnect all, then connect" in one line: the clearing step is what allstarVCR does by itself
  // before a scheduled net (Settings > Scheduler), so it is covered.
  for (const e of ends) if (e.action === 'disconnect-all' && e.job.acts.some((a) => a.action === 'connect' || a.action === 'monitor')) e.job.used.add(`${e.at}:${e.k}`);

  const schedules = [...groups.values()]
    .filter((g) => g.node && g.node !== g.local && !rpt.nodes.includes(g.node))
    .map((g) => ({
      label: `Node ${g.node}`,
      node: g.node,
      localNode: g.local === main ? '' : g.local,
      mode: g.mode,
      connect: g.connect,
      disconnect: g.disconnect,
      days: [...g.days].sort((a, b) => a - b),
      enabled: true,
      fromCron: [...g.lines],
      openLines: [...g.openLines],
    }));

  // A line goes off only if every one of its events became part of a schedule.
  for (const j of jobs) {
    if (j.used.size === j.needed) Object.assign(j.entry, { status: 'imported' });
    else
      Object.assign(j.entry, {
        status: 'kept',
        reason: j.acts.every((a) => a.action.startsWith('disconnect'))
          ? 'a disconnect that does not end any imported net (kept so it still runs)'
          : 'not every run of it could be turned into a schedule',
      });
  }
  // A schedule whose connect line has to stay on would link the net twice: drop it, and keep the
  // other lines it used. (A shared disconnect that stays on is fine: it ends the net as before.)
  const off = new Set(lines.filter((l) => l.status === 'imported').map((l) => `${l.source}:${l.lineNo}`));
  const keep = schedules.filter((s) => s.openLines.every((k) => off.has(k)));
  for (const s of schedules.filter((x) => !keep.includes(x))) {
    for (const k of s.fromCron) {
      const l = lines.find((x) => `${x.source}:${x.lineNo}` === k);
      if (l && l.status === 'imported') Object.assign(l, { status: 'kept', reason: 'goes with a line that has to stay' });
    }
  }
  for (const s of keep) delete s.openLines;
  return { mainNode: main, systemTz, schedules: keep, lines };
}

// ---------------------------------------------------------------- switching lines off and on

function comment(text, lineNos, date = new Date().toISOString().slice(0, 10)) {
  const want = new Set(lineNos.map(Number));
  return text
    .split('\n')
    .map((l, i) => (want.has(i + 1) && l.trim() && !l.trim().startsWith('#') ? `${MARK} ${date}# ${l}` : l))
    .join('\n');
}

function uncomment(text) {
  return text
    .split('\n')
    .map((l) => l.replace(MARK_RE, ''))
    .join('\n');
}

module.exports = { MARK, parseLine, field, when, parseRptConf, rptAction, commandActions, plan, comment, uncomment };

// ---------------------------------------------------------------- command line (bin/cron-import.sh)
if (require.main === module) {
  const [cmd, ...args] = process.argv.slice(2);
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => (input += d));
  process.stdin.on('end', () => {
    if (cmd === 'plan') process.stdout.write(JSON.stringify(plan(JSON.parse(input || '{}')), null, 2));
    else if (cmd === 'comment') process.stdout.write(comment(input, args));
    else if (cmd === 'uncomment') process.stdout.write(uncomment(input));
    else {
      process.stderr.write('usage: cron-import.js plan|comment LINE...|uncomment  (input on stdin)\n');
      process.exit(2);
    }
  });
}

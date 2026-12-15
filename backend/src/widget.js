'use strict';
/**
 * Public "where to find me on AllStarLink" widget, e.g. for a QRZ.com biography.
 *
 * Shows only what you opt into: upcoming *connect* schedules (not record-only ones) that are marked
 * public, with name, time and node. Nothing about recordings, other links or the station's setup.
 * Rendered as a standalone HTML page (for an <iframe>) or an SVG image (for an <img>).
 */
const { upcoming, allSchedules } = require('./occurrences');
const { zoneLabels } = require('./time');

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function fmt12(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  return { t: `${h % 12 || 12}:${String(m).padStart(2, '0')}`, ap: h < 12 ? 'AM' : 'PM' };
}
function timeRange(start, end) {
  const a = fmt12(start);
  if (!end) return `${a.t} ${a.ap}`;
  const b = fmt12(end);
  return a.ap === b.ap ? `${a.t}–${b.t} ${b.ap}` : `${a.t} ${a.ap}–${b.t} ${b.ap}`;
}
const dayLabel = (date, today, tomorrow) =>
  date === today
    ? 'Today'
    : date === tomorrow
      ? 'Tomorrow'
      : new Date(`${date}T12:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'long', month: 'short', day: 'numeric' });

const DEFAULTS = { enabled: false, callsign: '', title: '', days: 7, theme: 'dark', showNode: true, publicUrl: '' };

function widgetData({ store, cfg, nodedb, control, branding = null, now = new Date() }) {
  const w = { ...DEFAULTS, ...(store.data.settings.widget || {}) };
  const linked = new Set((control.status?.connections || []).map((c) => c.node));
  const sessions = upcoming(allSchedules(store.data), store.data.nets, { tz: cfg.timezone, days: w.days, now })
    .filter((o) => o.public && !o.recordOnly && o.state !== 'past')
    .map((o) => ({
      name: o.net?.name || o.label,
      node: o.node,
      hub: o.net?.hub || o.dv?.target || '',
      ...(o.dv ? { dv: o.dv } : {}),
      netControl: o.net?.netControl || '',
      website: o.net?.website || '',
      date: o.date,
      start: o.start,
      end: o.end,
      startAt: o.startAt,
      endAt: o.endAt,
      mode: o.mode,
      live: o.state === 'live' && (o.kind === 'dv' || linked.has(o.node)),
    }));
  const tf = new Intl.DateTimeFormat('en-CA', { timeZone: cfg.timezone, year: 'numeric', month: '2-digit', day: '2-digit' });
  const today = tf.format(now);
  const tomorrow = tf.format(new Date(now.getTime() + 86400e3));
  const club = branding?.current || null;
  return {
    club: club ? { name: club.name, tagline: club.tagline, website: club.website, colors: club.colors, logo: branding.logoDataUri() } : null,
    callsign: (w.callsign || cfg.callsign || nodedb.astdbInfo(cfg.localNode)?.callsign || '').toUpperCase(),
    title: w.title,
    node: w.showNode ? cfg.localNode : null,
    days: w.days,
    theme: w.theme,
    timezone: cfg.timezone,
    zone: zoneLabels(cfg.timezone, now),
    generatedAt: now.toISOString(),
    updated: new Date(now).toLocaleTimeString('en-US', { timeZone: cfg.timezone, hour: 'numeric', minute: '2-digit' }),
    today,
    tomorrow,
    sessions,
  };
}

const THEMES = {
  dark: { bg: '#0b0b0d', panel: '#16161a', border: '#2a2a31', text: '#e7e7ea', muted: '#8b8b95', accent: '#f59e0b', live: '#ef4444', day: '#a1a1aa' },
  light: { bg: '#ffffff', panel: '#f6f6f7', border: '#dcdce0', text: '#18181b', muted: '#6b6b74', accent: '#b45309', live: '#dc2626', day: '#52525b' },
};

/** Standalone HTML page for an <iframe>. */
/** The club's colours as a widget theme (used unless a ?theme= asks for plain dark or light). */
function clubTheme(club) {
  const k = club.colors;
  return { bg: k.page, panel: k.panel, border: mixHex(k.panel, k.text, 0.18), text: k.text, muted: mixHex(k.text, k.page, 0.4), accent: k.accent, live: k.live, day: mixHex(k.text, k.page, 0.25) };
}
function mixHex(a, b, t) {
  const v = (h, i) => parseInt(h.slice(i, i + 2), 16);
  return `#${[1, 3, 5].map((i) => Math.round(v(a, i) + (v(b, i) - v(a, i)) * t).toString(16).padStart(2, '0')).join('')}`;
}
const pickTheme = (d, theme) => (THEMES[theme] ? THEMES[theme] : d.club ? clubTheme(d.club) : THEMES[d.theme] || THEMES.dark);

function renderHtml(d, { theme } = {}) {
  const c = pickTheme(d, theme);
  const byDay = new Map();
  for (const s of d.sessions) {
    if (!byDay.has(s.date)) byDay.set(s.date, []);
    byDay.get(s.date).push(s);
  }
  const rows = [...byDay]
    .map(
      ([date, list]) => `
    <li class="day">${esc(dayLabel(date, d.today, d.tomorrow))}</li>
    ${list
      .map(
        (s) => `<li class="row${s.live ? ' live' : ''}">
      <div class="when"><span class="ct">${esc(timeRange(s.start, s.end))} ${esc(d.zone.abbr)}</span><span class="local" data-start="${esc(s.startAt)}" data-end="${esc(s.endAt || '')}"></span></div>
      <div class="what"><span class="name">${s.website ? `<a href="${esc(s.website)}" target="_blank" rel="noopener">${esc(s.name)}</a>` : esc(s.name)}</span>
        <span class="meta">${s.dv ? `Digital voice · <b>${esc(s.hub)}</b>` : `AllStar node <b>${esc(s.node)}</b>${s.hub ? ` · ${esc(s.hub)}` : ''}`}${s.netControl ? ` · NCS ${esc(s.netControl)}` : ''}</span></div>
      ${s.live ? '<span class="badge">ON AIR</span>' : ''}
    </li>`
      )
      .join('')}`
    )
    .join('');
  const heading = d.club ? d.club.name : d.callsign || 'AllStarLink';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="300">
<title>${esc(heading)} · AllStarLink schedule</title>
<style>
*{box-sizing:border-box}html,body{margin:0;background:${c.bg};color:${c.text};font:14px/1.4 system-ui,-apple-system,"Segoe UI",Roboto,Helvetica,Arial,sans-serif}
.w{padding:14px 16px}
header{display:flex;align-items:baseline;justify-content:space-between;gap:12px;flex-wrap:wrap;border-bottom:2px solid ${c.accent};padding-bottom:8px}
header .logo{height:34px;max-width:120px;object-fit:contain;margin-right:10px;vertical-align:middle}
.call{font:700 22px/1.1 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;letter-spacing:.08em;color:${c.accent}}
.sub{color:${c.muted};font-size:12px}
.title{margin-top:8px;font-weight:600}
ul{list-style:none;margin:8px 0 0;padding:0}
.day{margin-top:10px;font-size:11px;font-weight:700;letter-spacing:.12em;text-transform:uppercase;color:${c.day}}
.row{display:flex;gap:12px;align-items:center;margin-top:6px;padding:8px 10px;background:${c.panel};border:1px solid ${c.border};border-radius:8px}
.row.live{border-color:${c.live};box-shadow:0 0 0 1px ${c.live} inset}
.when{width:14.5em;flex:none;display:flex;flex-direction:column}
.ct{font:600 13px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;white-space:nowrap}
.local{color:${c.muted};font-size:11px}
.what{flex:1;min-width:0;display:flex;flex-direction:column}
.name{font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.name a{color:inherit;text-decoration:none;border-bottom:1px dotted ${c.muted}}
.meta{color:${c.muted};font-size:12px}
.meta b{color:${c.text};font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
.badge{background:${c.live};color:#fff;font:700 10px ui-monospace,monospace;letter-spacing:.08em;padding:3px 6px;border-radius:4px;animation:p 1.6s infinite}
@keyframes p{50%{opacity:.55}}
.empty{margin-top:14px;color:${c.muted}}
footer{margin-top:12px;color:${c.muted};font-size:11px}
@media (max-width:460px){.row{flex-wrap:wrap}.when{width:auto}}
</style></head>
<body><div class="w">
<header><div class="call">${d.club?.logo ? `<img class="logo" src="${esc(d.club.logo)}" alt="">` : ''}${esc(heading)}</div><div class="sub">${d.club ? `${esc(d.callsign ? `${d.callsign} · ` : '')}` : ''}On AllStarLink${d.node ? ` · node ${esc(d.node)}` : ''} · next ${esc(d.days)} days</div></header>
${d.club?.tagline && !d.title ? `<div class="title">${esc(d.club.tagline)}</div>` : ''}${d.title ? `<div class="title">${esc(d.title)}</div>` : ''}
${d.sessions.length ? `<ul>${rows}</ul>` : `<div class="empty">No nets scheduled in the next ${esc(d.days)} days.</div>`}
<footer>Times in ${esc(d.zone.name)}${d.sessions.length ? ', with your local time below' : ''} · updated ${esc(d.updated)} ${esc(d.zone.abbr)}</footer>
</div>
<script>
(function(){
  var tz; try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone; } catch (e) { return; }
  if (!tz || tz === ${JSON.stringify(d.timezone)}) return;
  var f = new Intl.DateTimeFormat(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
  var g = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
  document.querySelectorAll('.local').forEach(function (el) {
    var s = new Date(el.getAttribute('data-start')), e = el.getAttribute('data-end');
    el.textContent = 'Your time: ' + f.format(s) + (e ? ' – ' + g.format(new Date(e)) : '');
  });
})();
</script>
</body></html>`;
}

/** SVG image for an <img> tag (no scripts; times in the node's timezone only). */
function renderSvg(d, { theme } = {}) {
  const c = pickTheme(d, theme);
  const W = 520;
  const MAX = 14;
  const lines = [];
  let lastDay = null;
  for (const s of d.sessions) {
    if (lines.length >= MAX) break;
    if (s.date !== lastDay) {
      lines.push({ type: 'day', text: dayLabel(s.date, d.today, d.tomorrow).toUpperCase() });
      lastDay = s.date;
    }
    lines.push({ type: 'row', s });
  }
  const hidden = d.sessions.length - lines.filter((l) => l.type === 'row').length;
  let y = d.title ? 66 : 48;
  const body = [];
  for (const l of lines) {
    if (l.type === 'day') {
      y += 10;
      body.push(`<text x="16" y="${y + 12}" font-size="11" font-weight="700" letter-spacing="1.5" fill="${c.day}">${esc(l.text)}</text>`);
      y += 18;
    } else {
      const s = l.s;
      const name = s.name.length > 38 ? `${s.name.slice(0, 37)}…` : s.name;
      body.push(
        `<rect x="12" y="${y}" width="${W - 24}" height="34" rx="7" fill="${c.panel}" stroke="${s.live ? c.live : c.border}"/>`,
        `<text x="22" y="${y + 22}" font-family="ui-monospace,Menlo,Consolas,monospace" font-size="12.5" font-weight="600" fill="${c.text}">${esc(timeRange(s.start, s.end))}</text>`,
        `<text x="170" y="${y + 15}" font-size="13" font-weight="600" fill="${c.text}">${esc(name)}</text>`,
        `<text x="170" y="${y + 28}" font-size="11" fill="${c.muted}">${s.dv ? `Digital voice · ${esc(s.hub.slice(0, 30))}` : `AllStar node ${esc(s.node)}${s.hub ? ` · ${esc(s.hub.slice(0, 30))}` : ''}`}</text>`
      );
      if (s.live) body.push(`<rect x="${W - 76}" y="${y + 9}" width="52" height="16" rx="3" fill="${c.live}"/><text x="${W - 50}" y="${y + 21}" text-anchor="middle" font-size="9.5" font-weight="700" fill="#fff">ON AIR</text>`);
      y += 40;
    }
  }
  if (!d.sessions.length) {
    body.push(`<text x="16" y="${y + 20}" font-size="13" fill="${c.muted}">No nets scheduled in the next ${esc(d.days)} days.</text>`);
    y += 34;
  }
  if (hidden > 0) {
    body.push(`<text x="16" y="${y + 14}" font-size="11" fill="${c.muted}">+${hidden} more</text>`);
    y += 20;
  }
  y += 10;
  body.push(`<text x="16" y="${y + 6}" font-size="10.5" fill="${c.muted}">Times ${esc(d.zone.name)} · updated ${esc(d.updated)} ${esc(d.zone.abbr)}</text>`);
  const H = y + 18;
  const heading = d.club ? d.club.name : d.callsign || 'AllStarLink';
  const logoX = d.club?.logo ? 56 : 16;
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="system-ui,-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif" role="img" aria-label="${esc(heading)} AllStarLink schedule">
<rect width="${W}" height="${H}" rx="10" fill="${c.bg}" stroke="${c.border}"/>
${d.club?.logo ? `<image x="14" y="8" width="34" height="30" preserveAspectRatio="xMidYMid meet" href="${esc(d.club.logo)}"/>` : ''}
<text x="${logoX}" y="32" font-family="ui-monospace,Menlo,Consolas,monospace" font-size="22" font-weight="700" letter-spacing="2" fill="${c.accent}">${esc(heading)}</text>
<text x="${W - 16}" y="31" text-anchor="end" font-size="11.5" fill="${c.muted}">On AllStarLink${d.node ? ` · node ${esc(d.node)}` : ''}</text>
<rect x="16" y="42" width="${W - 32}" height="2" fill="${c.accent}"/>
${d.title ? `<text x="16" y="60" font-size="12.5" font-weight="600" fill="${c.text}">${esc(d.title.slice(0, 70))}</text>` : ''}
${body.join('\n')}
</svg>`;
}

module.exports = { widgetData, renderHtml, renderSvg, DEFAULTS };

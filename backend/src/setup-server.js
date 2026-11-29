'use strict';
/**
 * First-run setup wizard. server.js starts this instead of the dashboard while the settings are
 * missing or still placeholders (see settings.setupReasons). It serves one form, writes the .env
 * file inside the app directory, then exits so systemd / docker restart into the real dashboard.
 * After that the setup routes no longer exist, so the form can't be used to change settings again
 * (use ./setup.sh or edit .env for that).
 *
 * It answers only on private addresses (LAN, localhost, VPN ranges), like the dashboard.
 */
const fs = require('fs');
const net = require('net');
const http = require('http');
const express = require('express');
const settings = require('./settings');
const { isPrivateAddress } = require('./netguard');

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** Tries an AMI login. Resolves { ok, message }; never throws. */
function testAmi({ host, port, username, secret }, timeoutMs = 4000) {
  return new Promise((resolve) => {
    let buf = '';
    let sent = false;
    const done = (ok, message) => {
      clearTimeout(timer);
      sock.destroy();
      resolve({ ok, message });
    };
    const sock = net.createConnection({ host, port: Number(port) });
    const timer = setTimeout(() => done(false, `No answer from ${host}:${port} (timed out)`), timeoutMs);
    sock.setEncoding('utf8');
    sock.on('error', (e) =>
      done(false, e.code === 'ECONNREFUSED' ? `Connection refused on ${host}:${port}: is AMI enabled in manager.conf?` : e.message)
    );
    sock.on('data', (chunk) => {
      buf += chunk;
      if (!sent && /Asterisk Call Manager/i.test(buf)) {
        sent = true;
        buf = '';
        sock.write(`Action: Login\r\nUsername: ${username}\r\nSecret: ${secret}\r\nEvents: off\r\n\r\n`);
        return;
      }
      if (sent && buf.includes('\r\n\r\n')) {
        const ok = /Response:\s*Success/i.test(buf);
        const msg = /Message:\s*(.*)/i.exec(buf)?.[1]?.trim();
        if (ok) sock.write('Action: Logoff\r\n\r\n');
        done(ok, ok ? 'AMI login works' : `AMI refused the login: ${msg || 'check the username and secret'}`);
      }
    });
  });
}

function page(body) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Initial Node Setup · allstarVCR</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#09090b;color:#e4e4e7;font:15px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
main{max-width:760px;margin:0 auto;padding:28px 18px 60px}
h1{margin:0 0 4px;font-size:24px;color:#f59e0b;letter-spacing:.02em}h2{margin:28px 0 8px;font-size:13px;text-transform:uppercase;letter-spacing:.12em;color:#a1a1aa}
p{color:#a1a1aa}.grid{display:grid;grid-template-columns:1fr 1fr;gap:14px 16px}.full{grid-column:1/-1}
label{display:block;font-size:13px;font-weight:600;color:#d4d4d8}small{display:block;color:#71717a;font-size:12px;margin-top:3px}
input,select{width:100%;margin-top:5px;padding:9px 10px;border-radius:7px;border:1px solid #3f3f46;background:#18181b;color:#fafafa;font:inherit}
input:focus,select:focus{outline:2px solid #f59e0b55;border-color:#f59e0b}
.err{color:#f87171;font-size:12px;margin-top:3px}.bad input,.bad select{border-color:#ef4444}
.box{background:#18181b;border:1px solid #27272a;border-radius:10px;padding:14px 16px;margin-top:10px}
pre{background:#0c0c0e;border:1px solid #27272a;border-radius:8px;padding:12px;overflow:auto;font:13px ui-monospace,SFMono-Regular,Menlo,monospace;color:#fde68a}
button{font:inherit;font-weight:600;border:0;border-radius:8px;padding:10px 18px;cursor:pointer}
.primary{background:#f59e0b;color:#09090b}.ghost{background:#27272a;color:#e4e4e7}
.row{display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-top:18px}.note{font-size:13px}
.ok{color:#34d399}.no{color:#f87171}.reasons{color:#fbbf24;font-size:13px;margin:6px 0 0;padding-left:18px}
@media (max-width:620px){.grid{grid-template-columns:1fr}}
</style></head><body><main>${body}</main></body></html>`;
}

function field(f, value, error, zones) {
  const id = `f_${f.key}`;
  let input;
  if (f.key === 'TIMEZONE') {
    input = `<select id="${id}" name="${f.key}">${zones.map((z) => `<option${z === value ? ' selected' : ''}>${esc(z)}</option>`).join('')}</select>`;
  } else {
    const type = f.secret ? 'password' : /PORT$/.test(f.key) || f.key === 'NODE_NUMBER' ? 'text" inputmode="numeric' : 'text';
    const ph = f.key === 'CALLSIGN' ? 'N0CALL' : f.key === 'NODE_DESCRIPTION' ? '2m Simplex Node - City, ST' : '';
    input = `<input id="${id}" name="${f.key}" type="${type}" value="${f.secret ? '' : esc(value)}" placeholder="${esc(ph)}" autocomplete="off"${f.optional ? '' : ' required'}>`;
  }
  const wide = ['NODE_DESCRIPTION', 'TIMEZONE'].includes(f.key) ? ' full' : '';
  return `<div class="${wide}${error ? ' bad' : ''}"><label for="${id}">${esc(f.label)}${f.optional ? ' <span style="color:#71717a;font-weight:400">(optional)</span>' : ''}</label>${input}${f.help ? `<small>${esc(f.help)}</small>` : ''}${error ? `<div class="err">${esc(error)}</div>` : ''}</div>`;
}

function formPage({ values, errors = {}, reasons = [], file }) {
  const zones = typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [values.TIMEZONE];
  if (!zones.includes(values.TIMEZONE)) zones.unshift(values.TIMEZONE);
  const by = Object.fromEntries(settings.FIELDS.map((f) => [f.key, f]));
  const group = (keys) => `<div class="grid">${keys.map((k) => field(by[k], values[k], errors[k], zones)).join('')}</div>`;
  const anyErr = Object.keys(errors).length;
  return page(`
<h1>Initial Node Setup</h1>
<p>Welcome! Enter your station details once. They're saved to <code>${esc(file)}</code> on this node, then the dashboard starts.</p>
${reasons.length ? `<ul class="reasons">${reasons.map((r) => `<li>${esc(r)}</li>`).join('')}</ul>` : ''}
${anyErr ? '<p class="no">Please fix the highlighted fields.</p>' : ''}
<form method="post" action="/setup" id="f">
<h2>Station</h2>${group(['CALLSIGN', 'NODE_NUMBER', 'NODE_DESCRIPTION', 'NODE_LOCATION', 'TIMEZONE'])}
<h2>Asterisk Manager Interface (AMI)</h2>${group(['AMI_HOST', 'AMI_PORT', 'AMI_USERNAME', 'AMI_PASSWORD'])}
<div class="box"><div class="note">Asterisk must have a matching user in <code>/etc/asterisk/manager.conf</code>. This page never changes that file. If you don't have one yet, back the file up, add this section with <code>sudo nano /etc/asterisk/manager.conf</code>, then run <code>sudo asterisk -rx "manager reload"</code>:</div>
<pre id="snip"></pre>
<div class="row" style="margin-top:6px"><button type="button" class="ghost" id="test">Test AMI login</button><span id="tres" class="note"></span></div></div>
<h2>Dashboard login</h2>${group(['DASHBOARD_ADMIN_USER', 'DASHBOARD_ADMIN_PASSWORD', 'APP_PORT'])}
<div class="row"><button class="primary" type="submit">Save and start the dashboard</button></div>
</form>
<script>
(function(){
  var f=document.getElementById('f'),snip=document.getElementById('snip'),tres=document.getElementById('tres');
  function v(k){return (f.elements[k].value||'').trim()}
  function draw(){snip.textContent='['+(v('AMI_USERNAME')||'admin')+']\\nsecret = '+(v('AMI_PASSWORD')||'<your AMI password>')+'\\ndeny = 0.0.0.0/0.0.0.0\\npermit = 127.0.0.1/255.255.255.255\\nread = all\\nwrite = all'}
  f.addEventListener('input',draw);draw();
  document.getElementById('test').onclick=function(){
    tres.className='note';tres.textContent='Testing…';
    fetch('/setup/test-ami',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({host:v('AMI_HOST'),port:v('AMI_PORT'),username:v('AMI_USERNAME'),secret:v('AMI_PASSWORD')})})
      .then(function(r){return r.json()}).then(function(r){tres.className='note '+(r.ok?'ok':'no');tres.textContent=r.message})
      .catch(function(e){tres.className='note no';tres.textContent=e.message});
  };
})();
</script>`);
}

function donePage({ values, port, amiTest }) {
  return page(`
<h1>Saved</h1>
<p>Settings for <b>${esc(values.CALLSIGN)}</b>, node <b>${esc(values.NODE_NUMBER)}</b> are saved. The dashboard is restarting.</p>
<p class="${amiTest.ok ? 'ok' : 'no'}">AMI check: ${esc(amiTest.message)}</p>
${amiTest.ok ? '' : `<div class="box note">The dashboard will keep retrying AMI. Make sure <code>/etc/asterisk/manager.conf</code> has this section, then run <code>sudo asterisk -rx "manager reload"</code>:<pre>${esc(settings.managerConfSnippet({ user: values.AMI_USERNAME, password: values.AMI_PASSWORD }))}</pre></div>`}
<p>This page will open the dashboard in a few seconds. Log in as <b>${esc(values.DASHBOARD_ADMIN_USER)}</b>.</p>
<p class="note">If it doesn't come back, start the service again (<code>sudo systemctl restart allstarvcr</code> or <code>docker compose up -d</code>).</p>
<script>setTimeout(function(){location.href=location.protocol+'//'+location.hostname+':${Number(port)}/'},8000)</script>`);
}

function start(cfg) {
  const file = cfg.configFile;
  let locked = false;
  const current = () => {
    const vals = {};
    for (const f of settings.FIELDS) vals[f.key] = settings.read(process.env, f.key);
    if (vals.CALLSIGN.toUpperCase() === settings.PLACEHOLDER_CALLSIGN) vals.CALLSIGN = '';
    return vals;
  };

  const app = express();
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    if (isPrivateAddress(req.socket.remoteAddress)) return next();
    res.status(403).type('text').send('Setup is only available from the local network.');
  });
  app.use(express.urlencoded({ extended: false, limit: '20kb' }));
  app.use(express.json({ limit: '20kb' }));
  app.use((req, res, next) => {
    res.set({ 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff' });
    next();
  });

  app.get('/api/health', (req, res) => res.json({ ok: true, setup: true }));
  app.get('/setup', (req, res) => res.type('html').send(formPage({ values: current(), reasons: cfg.setupReasons, file })));
  app.post('/setup/test-ami', async (req, res) => {
    const b = req.body || {};
    const bad = ['host', 'port', 'username', 'secret'].some((k) => typeof b[k] !== 'string' || /[\r\n]/.test(b[k]));
    if (bad) return res.status(400).json({ ok: false, message: 'Fill in all four AMI fields first' });
    res.json(await testAmi(b));
  });
  app.post('/setup', async (req, res) => {
    if (locked) return res.status(409).type('text').send('Setup was already completed; the dashboard is restarting.');
    const { values, errors } = settings.validate(req.body || {});
    if (Object.keys(errors).length) return res.status(400).type('html').send(formPage({ values, errors, file }));
    try {
      let text = '';
      try {
        text = fs.readFileSync(file, 'utf8');
      } catch {
        /* new file */
      }
      // Written in place (not via rename) so a docker bind-mounted .env file is updated too.
      fs.writeFileSync(file, settings.updateEnvText(text, values), { mode: 0o600 });
    } catch (e) {
      console.error(`[setup] could not write ${file}: ${e.message}`);
      return res
        .status(500)
        .type('html')
        .send(page(`<h1>Could not save</h1><p class="no">${esc(e.message)}</p><p>The dashboard can't write <code>${esc(file)}</code>. Run <code>./setup.sh</code> in the project folder instead, or fix the file's owner so the service user can write it.</p>`));
    }
    locked = true;
    const amiTest = cfg.ami.mock ? { ok: true, message: 'skipped (AMI_MOCK=true)' } : await testAmi({ host: values.AMI_HOST, port: values.AMI_PORT, username: values.AMI_USERNAME, secret: values.AMI_PASSWORD });
    console.log(`[setup] saved settings for ${values.CALLSIGN} node ${values.NODE_NUMBER} to ${file}; restarting`);
    res.type('html').send(donePage({ values, port: values.APP_PORT, amiTest }));
    // Exit with a failure code so systemd (Restart=on-failure/always) and docker restart us.
    setTimeout(() => process.exit(75), 500);
  });
  app.use((req, res) => res.redirect('/setup'));

  const server = http.createServer(app);
  server.listen(cfg.port, cfg.host, () => {
    console.warn(`[setup] not configured yet: ${cfg.setupReasons.join('; ')}`);
    console.warn(`[setup] open http://<this node>:${cfg.port}/setup to finish setup, or run ./setup.sh (settings file: ${file})`);
  });
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => server.close(() => process.exit(0)));
  return server;
}

module.exports = { start, testAmi, formPage };

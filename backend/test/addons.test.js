'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { dvswitchSupported, hamvcrPort, hamvcrState, probe } = require('../src/addons');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'addons-'));
const osRelease = (text) => {
  const f = path.join(tmp(), 'os-release');
  fs.writeFileSync(f, text);
  return f;
};

test('DVSwitch: Debian and Raspberry Pi OS bookworm/trixie on amd64, arm64, armhf only', () => {
  const bookworm = osRelease('PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"\nID=debian\nVERSION_CODENAME=bookworm\n');
  assert.strictEqual(dvswitchSupported(bookworm, 'x64'), true);
  assert.strictEqual(dvswitchSupported(bookworm, 'arm64'), true);
  assert.strictEqual(dvswitchSupported(bookworm, 'arm'), true);
  assert.strictEqual(dvswitchSupported(bookworm, 'ia32'), false);
  assert.strictEqual(dvswitchSupported(osRelease('ID=raspbian\nID_LIKE=debian\nVERSION_CODENAME=trixie\n'), 'arm'), true);
  assert.strictEqual(dvswitchSupported(osRelease('ID=debian\nVERSION_CODENAME=bullseye\n'), 'x64'), false);
  assert.strictEqual(dvswitchSupported(osRelease('ID=ubuntu\nID_LIKE=debian\nVERSION_CODENAME=noble\n'), 'x64'), false);
  assert.strictEqual(dvswitchSupported('/nonexistent/os-release', 'x64'), false);
});

test('hamVCR port: the one the helper recorded, else 8073', () => {
  const dataDir = tmp();
  assert.strictEqual(hamvcrPort({ dataDir }), 8073);
  fs.writeFileSync(path.join(dataDir, 'hamvcr-addon.json'), '{"port":8090}');
  assert.strictEqual(hamvcrPort({ dataDir }), 8090);
  fs.writeFileSync(path.join(dataDir, 'hamvcr-addon.json'), '{"port":"8090; rm"}');
  assert.strictEqual(hamvcrPort({ dataDir }), 8073);
});

test('mock mode: installed when the simulated install wrote its file', async () => {
  const dataDir = tmp();
  const cfg = { dataDir, ami: { mock: true } };
  assert.deepStrictEqual(await hamvcrState(cfg), { installed: false, version: null, running: false, port: 8073 });
  fs.writeFileSync(path.join(dataDir, 'mock-hamvcr.json'), '{"version":"0.1.1"}');
  assert.deepStrictEqual(await hamvcrState(cfg), { installed: true, version: '0.1.1', running: true, port: 8073 });
});

test('probe: true only for a 200 from /api/status', async () => {
  const srv = http.createServer((req, res) => res.writeHead(req.url === '/api/status' ? 200 : 404).end());
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  assert.strictEqual(await probe(port), true);
  srv.close();
  await new Promise((r) => srv.on('close', r));
  assert.strictEqual(await probe(port), false);
});

test('Digital voice card: summarizes hamVCR status', () => {
  const { summarizeLive } = require('../src/hamvcr-client');
  const s = summarizeLive({
    net: { mode: 'D-STAR', network: 'REF058 C', link: 'refused', linkNote: 'not registered', talkgroups: [] },
    tune: { label: 'Tuesday net', until: 5 },
    onAir: { call: 'N0DEMO', name: 'Demo', start: 1, extra: 'x' },
    lastHeard: null,
    listeners: '2',
  });
  assert.deepStrictEqual(s, {
    mode: 'D-STAR', network: 'REF058 C', talkgroups: [], link: 'refused', linkNote: 'not registered',
    tune: { label: 'Tuesday net', until: 5 },
    onAir: { call: 'N0DEMO', name: 'Demo', tg: null, start: 1, secs: null },
    lastHeard: null, listeners: 2,
  });
  assert.strictEqual(summarizeLive({}).link, 'unknown');
});

test('Digital voice schedule form: room lists come from hamVCR', async () => {
  const http = require('http');
  const { HamvcrClient } = require('../src/hamvcr-client');
  let reply = (res) => res.end(JSON.stringify({ list: 'YSF', items: [{ id: 'GB-CQ-UK', name: 'GB-CQ-UK', desc: 'CQ-UK', host: '1.2.3.4', port: 42000 }] }));
  const seen = [];
  const srv = http.createServer((req, res) => {
    seen.push([req.url, req.headers.authorization || '']);
    reply(res);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const c = new HamvcrClient({ dataDir: '/nonexistent' }, { port: srv.address().port });
  try {
    assert.strictEqual((await c.rooms('YSF')).items[0].name, 'GB-CQ-UK');
    assert.deepStrictEqual(seen[0], ['/api/rooms?list=YSF', '']); // no key needed or sent
    await assert.rejects(c.rooms('../etc'), /Unknown room list/);
    reply = (res) => {
      res.statusCode = 404;
      res.end('Not found');
    };
    await assert.rejects(c.rooms('M17'), /update it .* to 0\.1\.6/);
  } finally {
    srv.close();
  }
});

'use strict';
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const { collect, Caster } = require('../src/cast');
const dlna = require('../src/dlna');

const SVC = '_googlecast._tcp.local';
const tv = (inst, target, txt) => [
  { type: 'PTR', name: SVC, data: `${inst}.${SVC}` },
  { type: 'SRV', name: `${inst}.${SVC}`, data: { target, port: 8009 } },
  { type: 'TXT', name: `${inst}.${SVC}`, data: txt.map((t) => Buffer.from(t)) },
];

test('a Chromecast that gives its address is listed', () => {
  const got = collect([...tv('Chromecast-abc', 'abc.local', ['id=abc', 'fn=Living Room', 'md=Chromecast']), { type: 'A', name: 'abc.local', data: '192.168.1.20' }]);
  assert.deepStrictEqual(got, [{ id: 'abc', name: 'Living Room', model: 'Chromecast', host: '192.168.1.20', port: 8009, kind: 'chromecast' }]);
});

test('a TV that answers without its address (as a Vizio may) is listed by where the answer came from', () => {
  const answers = tv('VizioCastDisplay-9f', '9f.local', ['id=9f', 'fn=Den Vizio', 'md=V505-J09']);
  assert.deepStrictEqual(collect(answers), [], 'without the fallback it is dropped');
  const got = collect(answers, new Map([['9f.local', '192.168.1.31']]));
  assert.strictEqual(got.length, 1);
  assert.strictEqual(got[0].host, '192.168.1.31');
  assert.strictEqual(got[0].name, 'Den Vizio');
});

test('SSDP answers and device descriptions are read; a TV with nothing to play on is skipped', () => {
  const a = dlna.parseSsdp('HTTP/1.1 200 OK\r\nCACHE-CONTROL: max-age=1800\r\nLocation: http://192.168.1.40:9197/dmr\r\nST: urn:schemas-upnp-org:service:AVTransport:1\r\n\r\n');
  assert.strictEqual(a.location, 'http://192.168.1.40:9197/dmr');
  const xml = (ctl) => `<?xml version="1.0"?><root xmlns="urn:schemas-upnp-org:device-1-0"><device><friendlyName>[TV] Samsung &amp; Sons</friendlyName><manufacturer>Samsung Electronics</manufacturer><modelName>UN55</modelName><UDN>uuid:1</UDN><serviceList><service><serviceType>urn:schemas-upnp-org:service:RenderingControl:1</serviceType><controlURL>/rc</controlURL></service>${ctl}</serviceList></device></root>`;
  const avt = (u) => `<service><serviceType>urn:schemas-upnp-org:service:AVTransport:1</serviceType><controlURL>${u}</controlURL></service>`;
  const d = dlna.parseDescription(xml(avt('/upnp/control/AVTransport1')), a.location);
  assert.strictEqual(d.name, '[TV] Samsung & Sons');
  assert.strictEqual(d.model, 'Samsung Electronics UN55');
  assert.strictEqual(d.control, 'http://192.168.1.40:9197/upnp/control/AVTransport1');
  assert.strictEqual(dlna.parseDescription(xml(''), a.location), null);
  assert.strictEqual(dlna.parseDescription(xml(avt('http://10.0.0.9/steal')), a.location), null, 'control address on another machine is refused');
});

test('descriptions are only fetched from home-network addresses over plain http', async () => {
  let asked = 0;
  const fetch = async () => (asked++, { ok: true, status: 200, text: async () => '' });
  assert.strictEqual(await dlna.describe('http://93.184.216.34/dmr', { fetch }), null);
  assert.strictEqual(await dlna.describe('https://192.168.1.40/dmr', { fetch }), null);
  assert.strictEqual(await dlna.describe('not a url', { fetch }), null);
  assert.strictEqual(asked, 0);
});

/** A stand-in DLNA TV: serves a description and takes AVTransport commands. */
function fakeTv({ refuse = false } = {}) {
  const calls = [];
  let state = 'NO_MEDIA_PRESENT';
  const srv = http.createServer((req, res) => {
    if (req.method === 'GET') {
      res.setHeader('Content-Type', 'text/xml');
      return res.end('<root><device><friendlyName>Bedroom LG</friendlyName><manufacturer>LG Electronics</manufacturer><modelName>OLED55</modelName><UDN>uuid:lg</UDN><serviceList><service><serviceType>urn:schemas-upnp-org:service:AVTransport:1</serviceType><controlURL>/ctl</controlURL></service></serviceList></device></root>');
    }
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const action = /#(\w+)"/.exec(req.headers.soapaction || '')?.[1];
      calls.push({ action, body });
      if (refuse && action === 'SetAVTransportURI') {
        res.statusCode = 500;
        return res.end('<s:Envelope><s:Body><s:Fault><detail><UPnPError><errorCode>716</errorCode><errorDescription>Resource not found</errorDescription></UPnPError></detail></s:Fault></s:Body></s:Envelope>');
      }
      if (action === 'Play') state = 'PLAYING';
      if (action === 'Stop') state = 'STOPPED';
      res.end(`<s:Envelope><s:Body><u:${action}Response><CurrentTransportState>${state}</CurrentTransportState></u:${action}Response></s:Body></s:Envelope>`);
    });
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ srv, calls, port: srv.address().port })));
}

test('a DLNA TV is described, told to play the stream, asked its state, and stopped', async () => {
  const t = await fakeTv();
  try {
    const dev = await dlna.describe(`http://127.0.0.1:${t.port}/desc.xml`);
    assert.strictEqual(dev.name, 'Bedroom LG');
    assert.strictEqual(dev.kind, 'dlna');
    const url = 'http://192.168.1.5:8088/scene-hls/k/1/master.m3u8?a=1&b=2';
    await dlna.play(dev.control, url, 'allstarVCR');
    assert.deepStrictEqual(t.calls.map((c) => c.action), ['Stop', 'SetAVTransportURI', 'Play']);
    const set = t.calls[1].body;
    assert.ok(set.includes('<CurrentURI>http://192.168.1.5:8088/scene-hls/k/1/master.m3u8?a=1&amp;b=2</CurrentURI>'), 'address is escaped once');
    assert.ok(set.includes('&lt;DIDL-Lite'), 'metadata travels as escaped text');
    assert.ok(set.includes('application/vnd.apple.mpegurl'));
    assert.strictEqual(await dlna.state(dev.control), 'PLAYING');
    await dlna.stop(dev.control);
    assert.strictEqual(await dlna.state(dev.control), 'STOPPED');
  } finally {
    t.srv.close();
  }
});

test("a TV that refuses the stream gives its own reason", async () => {
  const t = await fakeTv({ refuse: true });
  try {
    await assert.rejects(dlna.play(`http://127.0.0.1:${t.port}/ctl`, 'http://192.168.1.5/x.m3u8'), /Resource not found \(716\)/);
  } finally {
    t.srv.close();
  }
});

test('both kinds are listed once each, and play goes the right way for the TV picked', async () => {
  const t = await fakeTv();
  const c = new Caster();
  try {
    const control = `http://127.0.0.1:${t.port}/ctl`;
    const list = await c.devices({
      cast: async () => [{ id: 'v', name: 'Den Vizio', model: 'V505', host: '192.168.1.31', port: 8009, kind: 'chromecast' }],
      upnp: async () => [
        { id: 'v2', name: 'Den Vizio DLNA', model: 'Vizio', host: '192.168.1.31', port: 80, kind: 'dlna', control: 'http://192.168.1.31/c' },
        { id: 'lg', name: 'Bedroom LG', model: 'LG', host: '127.0.0.1', port: t.port, kind: 'dlna', control },
      ],
    });
    assert.deepStrictEqual(list.map((d) => [d.name, d.kind]), [['Den Vizio', 'chromecast'], ['Bedroom LG', 'dlna']]);
    assert.ok(list.every((d) => !('control' in d)), 'the command address is not sent to the browser');
    await c.play('127.0.0.1', 'Bedroom LG', 'http://192.168.1.5/x.m3u8');
    assert.deepStrictEqual(c.list().map((s) => [s.host, s.kind, s.state]), [['127.0.0.1', 'dlna', 'TRANSITIONING']]);
    await c.stop('127.0.0.1');
    assert.deepStrictEqual(c.list(), []);
    assert.strictEqual(t.calls.at(-1).action, 'Stop');
    // one way failing must not hide the TVs found the other way
    const one = await c.devices({ cast: async () => { throw new Error('no mDNS'); }, upnp: async () => [{ id: 'lg', name: 'Bedroom LG', model: 'LG', host: '127.0.0.1', port: 1, kind: 'dlna', control }] });
    assert.strictEqual(one.length, 1);
  } finally {
    c.close();
    t.srv.close();
  }
});

test('the SSDP search asks, ignores answers that point elsewhere, and describes the rest', async () => {
  const { EventEmitter } = require('events');
  const sent = [];
  const sock = new EventEmitter();
  sock.bind = (_p, cb) => cb();
  sock.close = () => {};
  sock.send = (buf) => {
    sent.push(buf.toString());
    const reply = (loc, address) => sock.emit('message', Buffer.from(`HTTP/1.1 200 OK\r\nLOCATION: ${loc}\r\nST: x\r\n\r\n`), { address });
    reply('http://192.168.1.40:9197/dmr', '192.168.1.40');
    reply('http://192.168.1.99/other', '192.168.1.41'); // points at another machine
    reply('http://8.8.8.8/dmr', '8.8.8.8'); // not a home address
  };
  const described = [];
  const got = await dlna.discover({ timeout: 50, socket: { createSocket: () => sock }, describeOne: async (loc) => (described.push(loc), { id: '1', name: 'TV', model: '', host: '192.168.1.40', port: 9197, kind: 'dlna', control: 'http://192.168.1.40:9197/c' }) });
  assert.ok(sent[0].startsWith('M-SEARCH * HTTP/1.1\r\n') && sent[0].includes('MAN: "ssdp:discover"'));
  assert.deepStrictEqual(described, ['http://192.168.1.40:9197/dmr']);
  assert.strictEqual(got.length, 1);
});

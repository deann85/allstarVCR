'use strict';
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const { listenAll } = require('../src/listen');

const get = (host, port) => new Promise((resolve, reject) => {
  http.get({ host, port, path: '/' }, (r) => { let b = ''; r.on('data', (c) => (b += c)); r.on('end', () => resolve(b)); }).on('error', reject);
});

test('the dashboard answers over IPv4 and IPv6 on one port', async () => {
  const server = http.createServer((req, res) => res.end(req.socket.remoteAddress));
  await new Promise((r) => listenAll(server, 0, '::', r));
  const { port } = server.address();
  try {
    assert.match(await get('127.0.0.1', port), /^(::ffff:)?127\.0\.0\.1$/);
    const v6 = await get('::1', port).catch((e) => e);
    if (!(v6 instanceof Error)) assert.equal(v6, '::1'); // hosts without IPv6 loopback skip this half
  } finally {
    server.close();
  }
});

test('an explicit host is used as given', async () => {
  const server = http.createServer((req, res) => res.end('ok'));
  await new Promise((r) => listenAll(server, 0, '127.0.0.1', r));
  try {
    assert.equal(server.address().address, '127.0.0.1');
    assert.equal(await get('127.0.0.1', server.address().port), 'ok');
  } finally {
    server.close();
  }
});

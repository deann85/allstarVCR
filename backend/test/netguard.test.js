'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { isPrivateAddress } = require('../src/netguard');

test('private, loopback, LAN and VPN-overlay addresses are allowed', () => {
  for (const a of ['127.0.0.1', '::1', '::ffff:127.0.0.1', '192.168.12.243', '::ffff:192.168.12.243', '10.1.2.3', '172.16.0.1', '172.31.255.1', '100.96.0.5', '169.254.1.1', 'fdfe:5e6c:2e69:98de::1', 'fe80::1']) {
    assert.ok(isPrivateAddress(a), a);
  }
});

test('public addresses (44Net, global IPv6, others) are refused', () => {
  for (const a of ['44.31.254.16', '::ffff:44.31.254.16', '2600:1f18:0:a1b2::d68e', '8.8.8.8', '172.32.0.1', '100.128.0.1', '', undefined]) {
    assert.ok(!isPrivateAddress(a), String(a));
  }
});

const { parseAllowList } = require('../src/netguard');
test('allow list matches exact IPv4, CIDR ranges and exact IPv6', () => {
  const ok = parseAllowList('198.51.100.140, 203.0.113.0/24 2001:db8::5');
  for (const a of ['198.51.100.140', '::ffff:198.51.100.140', '203.0.113.77', '2001:db8::5']) assert.ok(ok(a), a);
  for (const a of ['198.51.100.141', '192.0.2.224', '203.0.114.1', '2001:db8::6', '', undefined]) assert.ok(!ok(a), String(a));
  assert.ok(!parseAllowList('')('1.2.3.4'));
  assert.throws(() => parseAllowList('nonsense'), /Bad DASHBOARD_ALLOW_IPS/);
  assert.throws(() => parseAllowList('1.2.3.4/40'), /Bad DASHBOARD_ALLOW_IPS/);
});

const { onHomeSubnet, fromHomeNetwork } = require('../src/netguard');
test('IPv6 neighbours on the home network are home; tunnels and other networks are not', () => {
  const ifs = {
    lo: [{ address: '::1', family: 'IPv6', internal: true, cidr: '::1/128' }],
    wlan0: [
      { address: '10.0.0.40', family: 'IPv4', internal: false, cidr: '10.0.0.40/24' },
      { address: '2001:db8:aa:1:1111:2222:3333:4444', family: 'IPv6', internal: false, cidr: '2001:db8:aa:1:1111:2222:3333:4444/64' },
    ],
    wg44: [
      { address: '44.31.254.16', family: 'IPv4', internal: false, cidr: '44.31.254.16/24' },
      { address: '2001:db8:44::16', family: 'IPv6', internal: false, cidr: '2001:db8:44::16/64' },
    ],
  };
  const me = '2001:db8:aa:1:1111:2222:3333:4444';
  assert.ok(onHomeSubnet(me, '2001:db8:aa:1:9999:8888:7777:6666', ifs));
  assert.ok(!onHomeSubnet(me, '2001:db8:aa:2::1', ifs));
  assert.ok(!onHomeSubnet(me, '2600:1f18:0:a1b2::d68e', ifs));
  assert.ok(!onHomeSubnet('2001:db8:44::16', '2001:db8:44::99', ifs), 'WireGuard/44Net subnet');
  assert.ok(!onHomeSubnet('44.31.254.16', '44.31.254.99', ifs), 'IPv4 is not judged here');
  assert.ok(!onHomeSubnet('2001:db8:aa:1::5', '2001:db8:aa:1::6', ifs), 'not one of this host\'s addresses');
  assert.ok(!onHomeSubnet(me, 'nonsense', ifs));
  assert.ok(fromHomeNetwork({ localAddress: me, remoteAddress: '2001:db8:aa:1::77' }, ifs));
  assert.ok(fromHomeNetwork({ localAddress: '44.31.254.16', remoteAddress: '192.168.1.5' }, ifs));
  assert.ok(!fromHomeNetwork({ localAddress: '44.31.254.16', remoteAddress: '44.31.254.99' }, ifs));
});

'use strict';
const test = require('node:test');
const assert = require('node:assert');
const ci = require('../src/cron-import');

// ASL3's stock layout: [123456](node-main), functions table with the usual ilink codes.
const RPT = `
[functions]
1=ilink,1
2=ilink,2
3=ilink,3
4=ilink,4
70=ilink,5
76=ilink,6
[node-main](!)
functions = functions
[123456](node-main)
rxchannel = SimpleUSB/123456
[1999](node-main)
`;

const CRON = `# m h dom mon dow command
SHELL=/bin/bash
# Tuesday tech net, 7-8 pm
0 19 * * 2 /usr/sbin/asterisk -rx "rpt fun 123456 *32741853"
0 20 * * 2 /usr/sbin/asterisk -rx "rpt fun 123456 *12741853"
# weekday coffee net, monitor only, cleared by the nightly disconnect-all below
30 6 * * mon-fri asterisk -rx 'rpt cmd 123456 ilink 2 3086412' >/dev/null 2>&1
0 23 * * * /usr/sbin/asterisk -rx "rpt fun 123456 *76"
# drop everything and link the Sunday hub (stays linked)
0 18 * * 0 asterisk -rx "rpt fun 123456 *76" && sleep 2 && asterisk -rx "rpt fun 123456 *34419027"
# things to leave alone
15 3 1 * * /usr/sbin/asterisk -rx "rpt fun 123456 *35872360"
*/5 * * * * /usr/local/bin/check-links.sh rpt fun
0 12 * * 6 /usr/sbin/asterisk -rx "rpt fun 654321 *36630915"
`;

const src = [{ id: 'user:root', kind: 'user', user: 'root', text: CRON }];
const byNode = (p, n) => p.schedules.find((s) => s.node === n);
const line = (p, contains) => p.lines.find((l) => l.raw.includes(contains));

test('reads cron time fields', () => {
  assert.deepStrictEqual(ci.field('mon-fri', 0, 7, { mon: 1, fri: 5 }), [1, 2, 3, 4, 5]);
  assert.deepStrictEqual(ci.field('*/15', 0, 59), [0, 15, 30, 45]);
  assert.deepStrictEqual(ci.field('1,3,5', 0, 7), [1, 3, 5]);
  assert.strictEqual(ci.field('L', 0, 31), null);
  assert.deepStrictEqual(ci.when(ci.parseLine('0 19 * * 7 x rpt', 1)).days, [0], '7 is Sunday');
});

test('understands rpt fun (with the node\'s own function table) and rpt cmd', () => {
  const rpt = ci.parseRptConf(RPT);
  assert.deepStrictEqual(rpt.nodes, ['123456', '1999']);
  assert.deepStrictEqual(ci.rptAction('rpt fun 123456 *32741853', rpt), { local: '123456', target: '2741853', action: 'connect' });
  assert.deepStrictEqual(ci.rptAction('rpt fun 123456 *76', rpt), { local: '123456', action: 'disconnect-all' });
  assert.deepStrictEqual(ci.rptAction('rpt cmd 123456 ilink 2 3086412', rpt), { local: '123456', target: '3086412', action: 'monitor' });
  assert.strictEqual(ci.rptAction('rpt fun 123456 *70', rpt), null, 'status is not a link command');
  // A custom table: 9 = connect
  const custom = ci.parseRptConf(RPT.replace('3=ilink,3', '9=ilink,3'));
  assert.strictEqual(ci.rptAction('rpt fun 123456 *92741853', custom).action, 'connect');
});

test('turns a typical crontab into schedules and says what it leaves alone', () => {
  const p = ci.plan({ sources: src, rptConf: RPT, mainNode: '123456' });

  const tech = byNode(p, '2741853');
  assert.deepStrictEqual([tech.connect, tech.disconnect, tech.days, tech.mode, tech.localNode], ['19:00', '20:00', [2], 'transceive', '']);

  const coffee = byNode(p, '3086412');
  assert.deepStrictEqual([coffee.connect, coffee.disconnect, coffee.days, coffee.mode], ['06:30', '23:00', [1, 2, 3, 4, 5], 'monitor']);

  const hub = byNode(p, '4419027');
  assert.deepStrictEqual([hub.connect, hub.disconnect, hub.days], ['18:00', '23:00', [0]]);

  assert.strictEqual(p.schedules.length, 3);
  assert.strictEqual(line(p, '*32741853').status, 'imported');
  assert.strictEqual(line(p, '*12741853').status, 'imported');
  assert.strictEqual(line(p, 'ilink 2 3086412').status, 'imported');
  assert.strictEqual(line(p, '*34419027').status, 'imported', 'drop-all-then-connect is covered');
  // The nightly disconnect-all also runs on days without an imported net: it stays on.
  assert.strictEqual(line(p, '0 23 * * *').status, 'kept');
  assert.match(line(p, '15 3 1 * *').reason, /certain dates/);
  assert.match(line(p, 'check-links.sh').reason, /more than 24 times|script/);
  assert.match(line(p, '654321').reason, /not one of this station's nodes/);
});

test('a connect whose line must stay is not imported (it would link twice)', () => {
  const cron = '0 19 * * 2 asterisk -rx "rpt fun 123456 *32741853" && /usr/local/bin/announce.sh\n';
  const p = ci.plan({ sources: [{ id: 'f', kind: 'user', text: cron }], rptConf: RPT });
  assert.strictEqual(p.schedules.length, 0);
  assert.strictEqual(p.lines[0].status, 'kept');
});

test('/etc/crontab lines have a user column; @daily works', () => {
  const text = '0 19 * * 2 root /usr/sbin/asterisk -rx "rpt fun 123456 *32741853"\n@daily root /usr/sbin/asterisk -rx "rpt fun 123456 *12741853"\n';
  const p = ci.plan({ sources: [{ id: 'file:/etc/crontab', kind: 'file', path: '/etc/crontab', text }], rptConf: RPT });
  const s = byNode(p, '2741853');
  assert.deepStrictEqual([s.connect, s.disconnect], ['19:00', '00:00'], 'overnight end at midnight');
});

test('switching lines off and back on keeps everything else', () => {
  const text = 'A=1\n0 19 * * 2 x\n# note\n0 20 * * 2 y\n';
  const off = ci.comment(text, [2, 4], '2026-12-01');
  assert.strictEqual(off, 'A=1\n#allstarVCR-imported 2026-12-01# 0 19 * * 2 x\n# note\n#allstarVCR-imported 2026-12-01# 0 20 * * 2 y\n');
  assert.strictEqual(ci.uncomment(off), text);
  assert.strictEqual(ci.comment(off, [2], '2026-12-02'), off, 'never comments twice');
});

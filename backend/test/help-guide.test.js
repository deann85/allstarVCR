'use strict';
/**
 * The user guide (frontend/src/help/user-guide.md, read through frontend/src/lib/guide.js, plain ESM):
 * one file for the dashboard's Help page and for the guide page on allstarvcr.com.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

const md = fs.readFileSync(path.join(__dirname, '../../frontend/src/help/user-guide.md'), 'utf8');
let g;
let app;
let web;
test.before(async () => {
  g = await import(pathToFileURL(path.join(__dirname, '../../frontend/src/lib/guide.js')).href);
  app = g.parseGuide(md, 'app');
  web = g.parseGuide(md, 'web');
});

test('reads the Markdown the guide uses', () => {
  const doc = g.parseGuide(
    ['# T', '', 'Intro **bold** & `code`.', '', '## One (beta)', '<!-- index: Alpha; Zed, sub -->', '', '1. first', '2. second', '', '### Deep', '<!-- index-only: Beta -->', '', '- a', '- b', '', '| H1 | H2 |', '|---|---|', '| c | <d> |', ''].join('\n'),
  );
  assert.strictEqual(doc.title, 'T');
  assert.strictEqual(doc.intro, '<p>Intro <strong>bold</strong> &amp; <code>code</code>.</p>');
  assert.deepStrictEqual(doc.sections.map((s) => [s.id, s.level, s.parent]), [['one-beta', 2, null], ['one-beta--deep', 3, 'one-beta']]);
  assert.strictEqual(doc.sections[0].html, '<ol><li>first</li><li>second</li></ol>');
  assert.match(doc.sections[1].html, /<ul><li>a<\/li><li>b<\/li><\/ul>\n<div class="help-table"><table><thead><tr><th>H1<\/th><th>H2<\/th><\/tr><\/thead><tbody><tr><td>c<\/td><td>&lt;d&gt;<\/td><\/tr>/);
  const idx = g.buildIndex(doc.sections);
  assert.deepStrictEqual(idx.map((l) => l.letter), ['A', 'B', 'O', 'Z']);
  assert.strictEqual(idx[2].entries[0].term, 'One', 'the "(beta)" label stays out of the index');
  assert.deepStrictEqual(idx[3].entries[0], { term: 'Zed', id: null, subs: [{ sub: 'sub', id: 'one-beta' }] });
  assert.ok(!idx.some((l) => l.entries.some((e) => e.term === 'Deep')), 'index-only keeps the heading out');
});

test('the dashboard leaves the install steps out; the website keeps them', () => {
  const titles = (doc) => doc.sections.map((s) => s.title);
  for (const t of ['What you need', 'Pick a way to install', 'Raspberry Pi with the Windows Node Builder', 'Old PC with the USB installer', 'A node that already runs AllStarLink 3']) {
    assert.ok(titles(web).includes(t), `website has "${t}"`);
    assert.ok(!titles(app).includes(t), `dashboard has no "${t}"`);
  }
  assert.ok(!/Start-NodeBuilder|balenaEtcher|Initial Node Setup/.test(app.sections.map((s) => s.html).join('')));
  // Everything else is the same text in both.
  const webById = new Map(web.sections.map((s) => [s.id, s]));
  for (const s of app.sections) assert.strictEqual(webById.get(s.id)?.html, s.html, s.id);
  assert.match(app.intro, /install steps are on allstarvcr\.com/);
  assert.doesNotMatch(web.intro, /install steps are on allstarvcr\.com/);
});

test('every part has its own address, and every index and search entry leads to a real part', () => {
  for (const doc of [app, web]) {
    const ids = doc.sections.map((s) => s.id);
    assert.strictEqual(new Set(ids).size, ids.length, 'no two parts share an address');
    for (const id of ids) assert.match(id, /^[a-z0-9]+(-{1,2}[a-z0-9]+)*$/);
    const index = g.buildIndex(doc.sections);
    assert.ok(index.length >= 20, 'an index from A to Z');
    const letters = index.map((l) => l.letter);
    assert.deepStrictEqual(letters, [...letters].sort((a, b) => (a === '0–9' ? -1 : b === '0–9' ? 1 : a.localeCompare(b))));
    let n = 0;
    for (const l of index) {
      for (const e of l.entries) {
        assert.ok(e.id || e.subs.length, `"${e.term}" leads somewhere`);
        for (const id of [e.id, ...e.subs.map((s) => s.id)].filter(Boolean)) {
          assert.ok(ids.includes(id), `"${e.term}" → ${id}`);
          n++;
        }
      }
    }
    assert.ok(n > 250, `a full index (${n} entries)`);
    for (const s of doc.sections) assert.ok(s.html || s.children?.length, `"${s.title}" has text or parts under it`);
  }
  assert.deepStrictEqual(g.searchGuide(app.sections, 'talker timeline').map((s) => s.title), ['Play a recording']);
  assert.strictEqual(g.searchGuide(app.sections, 'record')[0].title.includes('ecord'), true, 'title matches come first');
  assert.deepStrictEqual(g.searchGuide(app.sections, 'zzzz'), []);
  assert.deepStrictEqual(g.searchGuide(app.sections, ''), []);
});

test('examples use the made-up node 123456 and nothing that points at a real station', () => {
  const numbers = md.match(/\b\d{5,7}\b/g) || [];
  assert.ok(numbers.length > 0);
  assert.deepStrictEqual([...new Set(numbers)], ['123456']);
  const links = md.match(/https?:\/\/[^\s`)]+/g) || [];
  assert.deepStrictEqual([...new Set(links)], ['http://node123456.local:8080']);
});

test('the website page is made from the same file', () => {
  const os = require('os');
  const { execFileSync } = require('child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avcr-guide-'));
  try {
    const out = path.join(dir, 'guide.html');
    execFileSync(process.execPath, [path.join(__dirname, '../../tools/build-guide-page.mjs'), out]);
    const page = fs.readFileSync(out, 'utf8');
    assert.match(page, /<title>AllStarVCR user guide<\/title>/);
    assert.match(page, /id="getting-started--pick-a-way-to-install"/);
    assert.match(page, /id="index"/);
    assert.doesNotMatch(page, /<script/i);
    for (const href of page.match(/href="#[^"]+"/g)) assert.ok(page.includes(`id="${href.slice(7, -1)}"`), href);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

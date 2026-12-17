'use strict';
/**
 * Screen choices kept on the node (src/ui-prefs.js): only known names with small, well-formed values get
 * stored, a browser's changes are laid over what the node has, and null removes a choice.
 */
const test = require('node:test');
const assert = require('node:assert');
const { merge, NAMES } = require('../src/ui-prefs');

test('keeps known choices with good values', () => {
  const out = merge({}, { theme: 'retro-green', h24: true, guideView: 'month', favView: 'list', mapView: 'web', schedulerView: 'coverage', annVoice: 'en_US-amy-low', annSpeaker: 3 });
  assert.deepStrictEqual(out, { theme: 'retro-green', h24: true, guideView: 'month', favView: 'list', mapView: 'web', schedulerView: 'coverage', annVoice: 'en_US-amy-low', annSpeaker: 3 });
});

test('lays changes over what the node has, leaving the rest', () => {
  assert.deepStrictEqual(merge({ theme: 'dark', h24: false, guideView: 'day' }, { h24: true }), { theme: 'dark', h24: true, guideView: 'day' });
});

test('null removes a choice', () => {
  assert.deepStrictEqual(merge({ theme: 'dark', favColor: 'red' }, { favColor: null }), { theme: 'dark' });
});

test('unknown names and bad values are dropped; the old value stays', () => {
  const out = merge({ theme: 'dark', h24: true }, { theme: '</style><script>', h24: 'yes', guideView: 'week', admin: true, __proto__x: 1, annSpeaker: -1, favColor: 'red;}' });
  assert.deepStrictEqual(out, { theme: 'dark', h24: true });
});

test('custom theme ids and names are checked', () => {
  assert.strictEqual(merge({}, { theme: 'custom:abc_1' }).theme, 'custom:abc_1');
  assert.strictEqual(merge({}, { theme: 'custom:a b' }).theme, undefined);
  assert.strictEqual(merge({}, { theme: 'system' }).theme, 'system');
});

test('custom themes: known recipe fields only, short values, no duplicates, at most 40', () => {
  const r = { light: true, accent: '#ff0000', neutral: 'slate', radius: 2, evil: 'x', over: { 200: '#ABCDEF', 999: '#000000', 400: 'red' }, scale: 'x'.repeat(500) };
  const out = merge({}, { customThemes: [{ id: 'a1', name: 'Mine\u0007', recipe: r }, { id: 'a1', name: 'dup' }, { id: 'bad id', name: 'x' }] }).customThemes;
  assert.strictEqual(out.length, 1);
  assert.strictEqual(out[0].name, 'Mine');
  assert.deepStrictEqual(Object.keys(out[0].recipe).sort(), ['accent', 'light', 'neutral', 'over', 'radius', 'scale']);
  assert.strictEqual(out[0].recipe.scale.length, 40);
  assert.deepStrictEqual(out[0].recipe.over, { 200: '#abcdef' });
  const many = Array.from({ length: 60 }, (_, i) => ({ id: `t${i}`, name: `T${i}`, recipe: {} }));
  assert.strictEqual(merge({}, { customThemes: many }).customThemes.length, 40);
});

test('folder lists, coverage options and radio presets are cleaned', () => {
  const out = merge({}, {
    favCollapsed: ['Nets', 'Nets', 'Local', 5, ''],
    recCollapsed: Array.from({ length: 300 }, (_, i) => `f${i}`),
    coverage: { zone: 'UTC', span: 14, onlyProblems: true, junk: 1 },
    radioPreset: { 123456: 'shari-pi', abc: 'x', 1234567: 'hotspotradio' },
  });
  assert.deepStrictEqual(out.favCollapsed, ['Nets', 'Local']);
  assert.strictEqual(out.recCollapsed.length, 200);
  assert.deepStrictEqual(out.coverage, { zone: 'UTC', span: 14, onlyProblems: true });
  assert.deepStrictEqual(out.radioPreset, { 123456: 'shari-pi', 1234567: 'hotspotradio' });
});

test('something that is not an object is refused with 400', () => {
  for (const bad of [null, 'x', [1], 5]) assert.throws(() => merge({}, bad), (e) => e.status === 400);
});

test('the per-computer things are not node choices', () => {
  for (const k of ['audioOutput', 'audioInput', 'listenVolume2', 'talkLatch', 'terminal.user', 'themeHere']) assert.ok(!NAMES.includes(k), k);
});

// ------------------------------------------------ the browser side (frontend/src/lib/node-prefs-core.js)
const path = require('path');
const { pathToFileURL } = require('url');
let core;
test.before(async () => {
  core = await import(pathToFileURL(path.join(__dirname, '../../frontend/src/lib/node-prefs-core.js')).href);
});

test('the browser shares exactly the names the node keeps', () => {
  assert.deepStrictEqual([...core.SHARED].sort(), [...NAMES].sort());
});

test("a cleared browser takes the node's choices", () => {
  const p = { h24: false, theme: 'dark', guideSource: 'all' }; // a fresh browser's defaults
  core.applyNode(p, { h24: true, theme: 'custom:abc', customThemes: [{ id: 'abc', name: 'Mine', recipe: {} }], guideSource: 'mine' }, new Set(), core.sharedKeys(p));
  assert.deepStrictEqual(p, { h24: true, theme: 'custom:abc', customThemes: [{ id: 'abc', name: 'Mine', recipe: {} }], guideSource: 'mine' });
});

test('a choice changed here and not yet sent is not overwritten', () => {
  const p = { h24: true, theme: 'retro' };
  core.applyNode(p, { h24: false, theme: 'dark' }, new Set(['theme']), core.sharedKeys(p));
  assert.deepStrictEqual(p, { h24: false, theme: 'retro' });
});

test('"this browser only" keeps the theme out, but still shares custom themes and the rest', () => {
  const p = { themeHere: true, theme: 'light', themeChosen: true, h24: false };
  core.applyNode(p, { theme: 'dark', themeChosen: false, h24: true, customThemes: [] }, new Set(), core.sharedKeys(p));
  assert.deepStrictEqual(p, { themeHere: true, theme: 'light', themeChosen: true, h24: true, customThemes: [] });
  assert.ok(!core.sharedKeys(p).includes('theme') && core.sharedKeys(p).includes('customThemes'));
});

test('only what differs from the node is sent', () => {
  const node = { h24: true, theme: 'dark', favCollapsed: ['A'] };
  assert.deepStrictEqual(core.changedFrom({ h24: true, theme: 'dark', favCollapsed: ['A', 'B'] }, node, core.SHARED), ['favCollapsed']);
  assert.deepStrictEqual(core.changedFrom({ ...node }, node, core.SHARED), []);
});

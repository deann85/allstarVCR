'use strict';
const test = require('node:test');
const assert = require('node:assert');
const f = require('../src/favorites');

const data = () => ({
  favorites: [
    { id: 'a', node: '1001', folder: '' },
    { id: 'b', node: '1002', folder: 'Nets' },
    { id: 'c', node: '1003', folder: 'nets' },
    { id: 'd', node: '1004' },
  ],
  favoriteFolders: ['Nets', 'Empty'],
});

test('normalize merges folder spellings and keeps empty folders', () => {
  const d = data();
  f.normalize(d);
  assert.deepEqual(d.favoriteFolders, ['Nets', 'Empty']);
  assert.deepEqual(d.favorites.map((x) => x.folder), ['', 'Nets', 'Nets', '']);
});

test('reorder sets order and folders; unlisted favorites go to the end', () => {
  const d = data();
  f.reorder(d, [{ id: 'c', folder: '' }, { id: 'a', folder: 'Work' }, { id: 'zz' }, { id: 'c' }]);
  assert.deepEqual(d.favorites.map((x) => x.id), ['c', 'a', 'b', 'd']);
  assert.equal(d.favorites[0].folder, '');
  assert.equal(d.favorites[1].folder, 'Work');
  assert.deepEqual(d.favoriteFolders, ['Nets', 'Empty', 'Work']);
  assert.throws(() => f.reorder(d, 'x'), /list/);
});

test('removing a folder un-files its favorites; renaming moves them; rename onto existing merges', () => {
  const d = data();
  f.setFolders(d, ['Empty']);
  assert.deepEqual(d.favorites.map((x) => x.folder), ['', '', '', '']);
  const e = data();
  f.renameFolder(e, 'nets', 'Hubs');
  assert.deepEqual(e.favoriteFolders, ['Hubs', 'Empty']);
  assert.equal(e.favorites[2].folder, 'Hubs');
  f.renameFolder(e, 'Hubs', 'empty');
  assert.deepEqual(e.favoriteFolders, ['Empty']);
  assert.equal(e.favorites[1].folder, 'Empty');
  assert.throws(() => f.renameFolder(e, 'nope', 'x'), /No folder/);
});

test('colors are limited to the palette', () => {
  assert.equal(f.color('red'), 'red');
  assert.equal(f.color('javascript:'), '');
  assert.equal(f.color(undefined), '');
});

test('color names keep only palette colors, trimmed', () => {
  assert.deepEqual(f.colorNames({ red: ' Emergency ', bogus: 'x', blue: '' }), { red: 'Emergency' });
});

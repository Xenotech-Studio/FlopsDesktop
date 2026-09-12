import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reconcilePinTabSelection as select } from '../pinTabSelection.js';

test('closing current tab selects its right neighbor, or the previous tab at the end', () => {
  assert.equal(select('b', ['a', 'b', 'c', 'd'], ['a', 'c', 'd']), 'c');
  assert.equal(select('d', ['a', 'b', 'c', 'd'], ['a', 'b', 'c']), 'c');
  assert.equal(select('a', ['a'], []), '');
});
test('reorder, remote additions and background closes keep the selected tab', () => {
  assert.equal(select('b', ['a', 'b', 'c'], ['c', 'b', 'a', 'd']), 'b');
});
test('passive snapshots do not leave an explicit welcome slot', () => {
  assert.equal(select('', ['a'], ['a', 'b'], 'a'), '');
});
test('initial restore honors the saved tab, with an ordered fallback', () => {
  assert.equal(select('', [], ['b', 'a'], 'a', true), 'a');
  assert.equal(select('', [], ['b', 'a'], 'missing', true), 'b');
  assert.equal(select('', [], [], 'a', true), '');
});

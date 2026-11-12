import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ZOOM_LADDER, nextZoom } from '../src/lib/cobrowserZoom.mjs';
test('native directions and wheel/menu steps share every ladder transition', () => {
  for (let i = 0; i < ZOOM_LADDER.length; i++) {
    for (const [direction, step] of [['in', 1], ['out', -1]]) {
      const expected = ZOOM_LADDER[Math.max(0, Math.min(ZOOM_LADDER.length - 1, i + step))];
      assert.equal(nextZoom(ZOOM_LADDER[i], direction), expected);
      assert.equal(nextZoom(ZOOM_LADDER[i], step), expected);
    }
  }
});
test('remembered off-ladder values use nearest-index policy', () => {
  assert.equal(nextZoom(0.84, 'in'), 0.9);
  assert.equal(nextZoom(0.25, 'out'), 0.5);
  assert.equal(nextZoom(1.5, 'in'), 1.25);
  assert.equal(nextZoom(1, 'unknown'), 1);
});
test('successive wheel steps advance through intermediate levels', () => {
  let zoom = 1;
  for (const direction of ['out', 'out', 'out']) zoom = nextZoom(zoom, direction);
  assert.equal(zoom, 0.75);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { adjacentConversation, conversationTabBadges } from '../src/utils/conversationTabNavigation.js';
import { actions, createDispatcher } from '../main/shortcuts.mjs';

const binding = id => actions.find(a => a.id === id)?.defaultBinding;
const tabs = Array.from({ length: 12 }, (_, i) => ({ id: String(i), collapsed: i === 2 }));
test('arrows follow full visual order including collapsed tabs, clamp, and match dispatched navigation', () => {
  for (const isMac of [true, false]) for (const active of tabs) {
    const hints = conversationTabBadges(tabs, active.id, binding);
    const dispatcher = createDispatcher({ getBinding: binding, mac: isMac });
    dispatcher.pushScope('chat');
    for (const [delta, action, direction, key] of [[-1, 'previous', 'left', 'ArrowLeft'], [1, 'next', 'right', 'ArrowRight']]) {
      let selected = active;
      dispatcher.register(`chat.tab.${action}`, () => { selected = adjacentConversation(tabs, active.id, delta) || selected; });
      const target = adjacentConversation(tabs, active.id, delta);
      assert.deepEqual([...hints].filter(([, h]) => h.direction === direction).map(([id]) => id), target ? [target.id] : []);
      dispatcher.dispatch({ key, code: key, metaKey: isMac, altKey: !isMac, ctrlKey: false, shiftKey: false, preventDefault() {}, stopPropagation() {}, target: {} });
      assert.equal(selected.id, target?.id || active.id);
    }
  }
});
test('numbering excludes collapsed tabs, stops at nine, and supports arrows beyond nine', () => {
  const hints = conversationTabBadges(tabs, '10', binding);
  assert.deepEqual([...hints.values()].filter(h => h.number).map(h => h.number), [1,2,3,4,5,6,7,8,9]);
  assert.equal(hints.has('2'), false);
  assert.deepEqual(hints.get('9'), { number: 9, direction: 'left' });
  assert.deepEqual(hints.get('11'), { direction: 'right' });
  assert.deepEqual(conversationTabBadges(tabs, '1', binding).get('2'), { direction: 'right' });
});
test('reordered lists, missing selection, empty lists, and rebound shortcuts', () => {
  const reordered = [tabs[5], tabs[2], tabs[0]];
  assert.equal(adjacentConversation(reordered, '2', -1), tabs[5]);
  assert.equal(adjacentConversation(reordered, '2', 1), tabs[0]);
  assert.equal(adjacentConversation(tabs, 'missing', 1), undefined);
  assert.equal(conversationTabBadges([], '', binding).size, 0);
  const hints = conversationTabBadges(tabs, '1', id => id === 'chat.tab.next' || id === 'chat.tab.select.1' ? '' : binding(id));
  assert.deepEqual(hints.get('0'), { direction: 'left' });
  assert.equal(hints.has('2'), false);
});

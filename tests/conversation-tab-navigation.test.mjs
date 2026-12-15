import { test } from 'node:test';
import assert from 'node:assert/strict';
import { adjacentConversation, conversationTabBadges } from '../src/utils/conversationTabNavigation.js';
import { actions, createDispatcher } from '../main/shortcuts.mjs';

const visible = list => list.filter(c => !c.collapsed);
const binding = id => actions.find(a => a.id === id)?.defaultBinding;
const tabs = Array.from({ length: 12 }, (_, i) => ({ id: String(i), collapsed: i === 2 }));
test('arrows skip collapsed tabs in visual order, clamp, and match dispatched navigation without rendering arrow badges', () => {
  for (const isMac of [true, false]) for (const active of tabs) {
    const hints = conversationTabBadges(visible(tabs), active.id, binding, tabs);
    assert.deepEqual([...hints.values()].filter(h => h.direction), []);
    const dispatcher = createDispatcher({ getBinding: binding, mac: isMac });
    dispatcher.pushScope('chat');
    for (const [delta, action, key] of [[-1, 'previous', 'ArrowLeft'], [1, 'next', 'ArrowRight']]) {
      let selected = active;
      dispatcher.register(`chat.tab.${action}`, () => { selected = adjacentConversation(visible(tabs), active.id, delta, tabs) || selected; });
      const target = adjacentConversation(visible(tabs), active.id, delta, tabs);
      dispatcher.dispatch({ key, code: key, metaKey: isMac, altKey: !isMac, ctrlKey: false, shiftKey: false, preventDefault() {}, stopPropagation() {}, target: {} });
      assert.equal(selected.id, target?.id || active.id);
    }
  }
});
test('numbering excludes collapsed tabs, stops at nine, and omits left/right arrow badges', () => {
  const hints = conversationTabBadges(visible(tabs), '10', binding, tabs);
  assert.deepEqual([...hints.values()].filter(h => h.number).map(h => h.number), [1,2,3,4,5,6,7,8,9]);
  assert.equal(hints.has('2'), false);
  assert.deepEqual(hints.get('9'), { number: 9 });
  assert.equal(hints.has('11'), false);
  assert.deepEqual(conversationTabBadges(visible(tabs), '1', binding, tabs).get('3'), { number: 3 });
});
test('reordered lists, missing selection, empty lists, and rebound shortcuts', () => {
  const reordered = [tabs[5], tabs[2], tabs[0]];
  assert.equal(adjacentConversation(visible(reordered), '2', -1, reordered), tabs[5]);
  assert.equal(adjacentConversation(visible(reordered), '2', 1, reordered), tabs[0]);
  assert.equal(adjacentConversation(tabs, 'missing', 1), undefined);
  assert.equal(conversationTabBadges([], '', binding).size, 0);
  const hints = conversationTabBadges(visible(tabs), '1', id => id === 'chat.tab.next' || id === 'chat.tab.select.1' ? '' : binding(id));
  assert.equal(hints.has('0'), false);
  assert.equal(hints.has('2'), false);
  assert.deepEqual(hints.get('1'), { number: 2 });
});

test('collapsed runs, end anchors, and zero or one visible tab never produce hidden destinations', () => {
  for (let mask = 0; mask < 32; mask++) {
    const ordered = Array.from({ length: 5 }, (_, i) => ({ id: String(i), collapsed: !!(mask & (1 << i)) }));
    const shown = visible(ordered);
    for (let i = 0; i < ordered.length; i++) {
      const badges = conversationTabBadges(shown, ordered[i].id, binding, ordered);
      assert.deepEqual([...badges.values()].filter(b => b.direction), []);
      for (const delta of [-1, 1]) {
        const candidates = delta < 0 ? ordered.slice(0, i).reverse() : ordered.slice(i + 1);
        const expected = shown.length < 2 ? undefined : candidates.find(c => !c.collapsed);
        assert.equal(adjacentConversation(shown, ordered[i].id, delta, ordered), expected);
      }
    }
  }
});

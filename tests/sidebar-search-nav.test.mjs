import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  isImeKeyEvent,
  matchSidebarProjectEqualShortcut,
  resolveSidebarHighlightIndex,
  resolveSidebarStepKey,
  sidebarProjectShortcutHint,
  stepSidebarHighlightIndex,
} from '../src/lib/sidebarSearchNav.mjs';

const makeItems = (...ids) => ids.map((id) => ({ key: `s:${id}`, kind: 'conv', conv: { id } }));

test('search mode auto-selects first item on query input and handles empty results', () => {
  const items = makeItems('a', 'b', 'c');
  assert.equal(
    resolveSidebarHighlightIndex({ searching: true, navItems: items, prevIndex: -1, queryChanged: true }),
    0,
  );
  assert.equal(
    resolveSidebarHighlightIndex({ searching: true, navItems: [], prevIndex: 0, queryChanged: true }),
    -1,
  );
  // Clearing query exits search highlight back to -1
  assert.equal(
    resolveSidebarHighlightIndex({ searching: false, navItems: items, prevIndex: 0, queryChanged: true }),
    -1,
  );
});

test('async search updates auto-select first item from empty, preserve navigated key, and fallback to 0 on removal', () => {
  // Empty -> async results arrive
  assert.equal(
    resolveSidebarHighlightIndex({
      searching: true,
      navItems: makeItems('x', 'y'),
      prevIndex: -1,
      prevKey: null,
      queryChanged: false,
    }),
    0,
  );
  // User moved to s:b, async refresh prepends s:z -> stays on s:b (index 2)
  assert.equal(
    resolveSidebarHighlightIndex({
      searching: true,
      navItems: makeItems('z', 'a', 'b'),
      prevIndex: 1,
      prevKey: 's:b',
      queryChanged: false,
    }),
    2,
  );
  // Previously highlighted item s:b removed -> cleanly falls back to 0
  assert.equal(
    resolveSidebarHighlightIndex({
      searching: true,
      navItems: makeItems('z', 'a'),
      prevIndex: 2,
      prevKey: 's:b',
      queryChanged: false,
    }),
    0,
  );
  // Query changed resets to 0 even if previous key still exists later in list
  assert.equal(
    resolveSidebarHighlightIndex({
      searching: true,
      navItems: makeItems('z', 'b'),
      prevIndex: 1,
      prevKey: 's:b',
      queryChanged: true,
    }),
    0,
  );
});

test('ArrowDown/ArrowUp step from first item in search mode without leaving search input, while keeping browse mode behavior', () => {
  const items = makeItems('a', 'b', 'c');
  // Search mode: starts at 0 -> ArrowDown goes to 1 -> 2 -> clamps at 2; ArrowUp goes 2 -> 1 -> 0 -> stays 0
  assert.deepEqual(
    stepSidebarHighlightIndex({ key: 'ArrowDown', searching: true, navItems: items, highlightIndex: 0 }),
    { index: 1, focusTarget: 'keep' },
  );
  assert.deepEqual(
    stepSidebarHighlightIndex({ key: 'ArrowDown', searching: true, navItems: items, highlightIndex: 2 }),
    { index: 2, focusTarget: 'keep' },
  );
  assert.deepEqual(
    stepSidebarHighlightIndex({ key: 'ArrowUp', searching: true, navItems: items, highlightIndex: 1 }),
    { index: 0, focusTarget: 'keep' },
  );
  assert.deepEqual(
    stepSidebarHighlightIndex({ key: 'ArrowUp', searching: true, navItems: items, highlightIndex: 0 }),
    { index: 0, focusTarget: 'keep' },
  );
  // Empty search results: no-op
  assert.deepEqual(
    stepSidebarHighlightIndex({ key: 'ArrowDown', searching: true, navItems: [], highlightIndex: -1 }),
    { index: -1, focusTarget: null },
  );
  // Browse mode: ArrowDown from -1 focuses body at 0; ArrowUp from 0 returns focus to search at -1
  assert.deepEqual(
    stepSidebarHighlightIndex({ key: 'ArrowDown', searching: false, navItems: items, highlightIndex: -1 }),
    { index: 0, focusTarget: 'body' },
  );
  assert.deepEqual(
    stepSidebarHighlightIndex({ key: 'ArrowUp', searching: false, navItems: items, highlightIndex: 0 }),
    { index: -1, focusTarget: 'search' },
  );
});

test('IME guard blocks active composition, keyCode 229, and Enter within 50ms of compositionend', () => {
  assert.equal(isImeKeyEvent({ key: 'Enter', isComposing: true }), true);
  assert.equal(isImeKeyEvent({ key: 'ArrowDown', nativeEvent: { isComposing: true } }), true);
  assert.equal(isImeKeyEvent({ key: 'Enter', nativeEvent: { keyCode: 229 } }), true);
  assert.equal(isImeKeyEvent({ key: 'Enter' }, { composing: true }), true);
  assert.equal(
    isImeKeyEvent({ key: 'Enter' }, { composing: false, compositionEndedAt: 1000, now: () => 1020 }),
    true,
  );
  assert.equal(
    isImeKeyEvent({ key: 'Enter' }, { composing: false, compositionEndedAt: 1000, now: () => 1060 }),
    false,
  );
  assert.equal(
    isImeKeyEvent({ key: 'ArrowDown' }, { composing: false, compositionEndedAt: 1000, now: () => 1010 }),
    false,
  );
});

test('matchSidebarProjectEqualShortcut uses physical Equal code across Mac/Windows and guards Shift, IME, repeat, and Alt', () => {
  // Mac: Command + physical Equal (regardless of event.key '=' or '+')
  assert.equal(
    matchSidebarProjectEqualShortcut({ code: 'Equal', key: '=', metaKey: true }, { mac: true }),
    'new-chat',
  );
  assert.equal(
    matchSidebarProjectEqualShortcut({ code: 'Equal', key: '+', metaKey: true }, { mac: true }),
    'new-chat',
  );
  assert.equal(
    matchSidebarProjectEqualShortcut({ code: 'Equal', key: '+', metaKey: true, shiftKey: true }, { mac: true }),
    'new-folder',
  );
  // Mac rejects Control+Equal
  assert.equal(
    matchSidebarProjectEqualShortcut({ code: 'Equal', key: '=', ctrlKey: true }, { mac: true }),
    null,
  );

  // Windows: Control + physical Equal / Control + Shift + physical Equal
  assert.equal(
    matchSidebarProjectEqualShortcut({ code: 'Equal', key: '=', ctrlKey: true }, { mac: false }),
    'new-chat',
  );
  assert.equal(
    matchSidebarProjectEqualShortcut({ code: 'Equal', key: '+', ctrlKey: true, shiftKey: true }, { mac: false }),
    'new-folder',
  );
  // Windows rejects Meta+Equal
  assert.equal(
    matchSidebarProjectEqualShortcut({ code: 'Equal', key: '=', metaKey: true }, { mac: false }),
    null,
  );

  // Non-Equal physical key (even if key === '+') must NOT match
  assert.equal(
    matchSidebarProjectEqualShortcut({ code: 'NumpadAdd', key: '+', metaKey: true }, { mac: true }),
    null,
  );
  assert.equal(
    matchSidebarProjectEqualShortcut({ code: 'BracketRight', key: '+', metaKey: true }, { mac: true }),
    null,
  );

  // Guards: IME, Dead, repeat, Alt, defaultPrevented
  assert.equal(
    matchSidebarProjectEqualShortcut({ code: 'Equal', key: '=', metaKey: true, isComposing: true }, { mac: true }),
    null,
  );
  assert.equal(
    matchSidebarProjectEqualShortcut({ code: 'Equal', key: '=', metaKey: true, keyCode: 229 }, { mac: true }),
    null,
  );
  assert.equal(
    matchSidebarProjectEqualShortcut({ code: 'Equal', key: 'Dead', metaKey: true }, { mac: true }),
    null,
  );
  assert.equal(
    matchSidebarProjectEqualShortcut({ code: 'Equal', key: '=', metaKey: true, repeat: true }, { mac: true }),
    null,
  );
  assert.equal(
    matchSidebarProjectEqualShortcut({ code: 'Equal', key: '=', metaKey: true, altKey: true }, { mac: true }),
    null,
  );
  assert.equal(
    matchSidebarProjectEqualShortcut({ code: 'Equal', key: '=', metaKey: true, defaultPrevented: true }, { mac: true }),
    null,
  );

  // Human-readable hints
  assert.equal(sidebarProjectShortcutHint('new-chat', true), 'Command =');
  assert.equal(sidebarProjectShortcutHint('new-folder', true), 'Command ⇧ =');
  assert.equal(sidebarProjectShortcutHint('new-chat', false), 'Ctrl =');
  assert.equal(sidebarProjectShortcutHint('new-folder', false), 'Ctrl ⇧ =');
});

test('resolveSidebarStepKey maps Tab/Shift+Tab to ArrowDown/ArrowUp while preserving Arrow keys and ignoring modified Tab', () => {
  assert.equal(resolveSidebarStepKey({ key: 'ArrowDown' }), 'ArrowDown');
  assert.equal(resolveSidebarStepKey({ key: 'ArrowUp' }), 'ArrowUp');
  assert.equal(resolveSidebarStepKey({ key: 'Tab', shiftKey: false }), 'ArrowDown');
  assert.equal(resolveSidebarStepKey({ key: 'Tab', shiftKey: true }), 'ArrowUp');
  // Modified Tab shortcuts (macOS Option+Tab catalog drawer, Ctrl+Tab, Cmd+Tab) must NOT be hijacked
  assert.equal(resolveSidebarStepKey({ key: 'Tab', altKey: true }), null);
  assert.equal(resolveSidebarStepKey({ key: 'Tab', ctrlKey: true }), null);
  assert.equal(resolveSidebarStepKey({ key: 'Tab', metaKey: true }), null);
  assert.equal(resolveSidebarStepKey({ key: 'Tab', shiftKey: true, altKey: true }), null);
  assert.equal(resolveSidebarStepKey({ key: 'Enter' }), null);
});

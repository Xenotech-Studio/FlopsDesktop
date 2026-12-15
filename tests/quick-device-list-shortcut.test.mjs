import test from "node:test";
import assert from "node:assert/strict";
import {
  hasOtherVisibleModal,
  isBlockedQuickDeviceListTarget,
  isComposerHostAvailable,
  isImeShortcutEvent,
  isQuickDeviceListShortcutEvent,
  isRestorableFocusTarget,
  resolveDeviceSearchHighlightIndex,
  shouldToggleCloseQuickDeviceListModal,
  shouldTriggerQuickDeviceListShortcut,
  stepDeviceSearchHighlightIndex,
} from "../src/utils/quickDeviceListShortcut.mjs";

function makeElement(selectors = [], extra = {}) {
  const set = new Set(selectors);
  return {
    isConnected: true,
    closest(selector) {
      const parts = String(selector)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      return parts.some((p) => set.has(p)) ? this : null;
    },
    checkVisibility() {
      return extra.visible !== false;
    },
    getClientRects() {
      return extra.visible === false ? [] : [{ width: 20, height: 20 }];
    },
    ...extra,
  };
}

function makeKeyEvent(overrides = {}) {
  return {
    key: "e",
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    repeat: false,
    defaultPrevented: false,
    isComposing: false,
    keyCode: 69,
    target: makeElement([]),
    ...overrides,
  };
}

test("macOS matches Command+E only and never steals Control+E or modifier chords", () => {
  assert.equal(
    isQuickDeviceListShortcutEvent(makeKeyEvent({ metaKey: true }), { platform: "darwin" }),
    true,
  );
  assert.equal(
    isQuickDeviceListShortcutEvent(makeKeyEvent({ key: "E", metaKey: true }), { platform: "darwin" }),
    true,
  );
  // macOS Ctrl+E is Emacs end-of-line in inputs — must NOT trigger
  assert.equal(
    isQuickDeviceListShortcutEvent(makeKeyEvent({ ctrlKey: true }), { platform: "darwin" }),
    false,
  );
  assert.equal(
    isQuickDeviceListShortcutEvent(makeKeyEvent({ metaKey: true, ctrlKey: true }), { platform: "darwin" }),
    false,
  );
  assert.equal(
    isQuickDeviceListShortcutEvent(makeKeyEvent({ metaKey: true, shiftKey: true }), { platform: "darwin" }),
    false,
  );
  assert.equal(
    isQuickDeviceListShortcutEvent(makeKeyEvent({ metaKey: true, altKey: true }), { platform: "darwin" }),
    false,
  );
});

test("Windows and Linux match Control+E only and never steal Meta+E / Win+E", () => {
  for (const platform of ["win32", "linux"]) {
    assert.equal(
      isQuickDeviceListShortcutEvent(makeKeyEvent({ ctrlKey: true }), { platform }),
      true,
    );
    assert.equal(
      isQuickDeviceListShortcutEvent(makeKeyEvent({ key: "E", ctrlKey: true }), { platform }),
      true,
    );
    // Win+E opens Explorer on Windows — must NOT trigger
    assert.equal(
      isQuickDeviceListShortcutEvent(makeKeyEvent({ metaKey: true }), { platform }),
      false,
    );
    assert.equal(
      isQuickDeviceListShortcutEvent(makeKeyEvent({ ctrlKey: true, altKey: true }), { platform }),
      false,
    );
    assert.equal(
      isQuickDeviceListShortcutEvent(makeKeyEvent({ ctrlKey: true, shiftKey: true }), { platform }),
      false,
    );
  }
});

test("rejects repeat, defaultPrevented, and IME composition events", () => {
  assert.equal(
    isQuickDeviceListShortcutEvent(makeKeyEvent({ metaKey: true, repeat: true }), { platform: "darwin" }),
    false,
  );
  assert.equal(
    isQuickDeviceListShortcutEvent(makeKeyEvent({ metaKey: true, defaultPrevented: true }), { platform: "darwin" }),
    false,
  );
  assert.equal(
    isQuickDeviceListShortcutEvent(makeKeyEvent({ metaKey: true, isComposing: true }), { platform: "darwin" }),
    false,
  );
  assert.equal(
    isQuickDeviceListShortcutEvent(makeKeyEvent({ metaKey: true, keyCode: 229 }), { platform: "darwin" }),
    false,
  );
  assert.equal(
    isQuickDeviceListShortcutEvent(makeKeyEvent({ metaKey: true, key: "Process" }), { platform: "darwin" }),
    false,
  );
  assert.equal(
    isQuickDeviceListShortcutEvent(makeKeyEvent({ metaKey: true }), { platform: "darwin", composing: true }),
    false,
  );
  assert.equal(
    isImeShortcutEvent({ key: "Enter" }, { compositionEndedAt: 1000, now: () => 1020 }),
    true,
  );
  assert.equal(
    isImeShortcutEvent({ key: "Enter" }, { compositionEndedAt: 1000, now: () => 1100 }),
    false,
  );
});

test("context priority: allows conversation composer and chat body, yields to editors, browser, sidebar, and modals", () => {
  // Allowed: conversation composer contenteditable / pill / wrap & plain chat body
  assert.equal(
    isBlockedQuickDeviceListTarget(
      makeElement(['[contenteditable]:not([contenteditable="false"])', ".composer-field", ".composer-pill", ".chat-composer-wrap"]),
    ),
    false,
  );
  assert.equal(isBlockedQuickDeviceListTarget(makeElement([])), false);

  // Blocked: code editors, terminals, built-in browser, document/task editors, sidebar, dialogs, external inputs
  const blockedCases = [
    [".cm-editor", '[contenteditable]:not([contenteditable="false"])'],
    [".monaco-editor", "textarea"],
    [".xterm", "textarea"],
    [".left-pane-cocoder"],
    ['[data-left-pane-mode="cocoder"]'],
    [".cobrowser-group-host"],
    [".browser-addressbar", "input"],
    ['[data-left-pane-mode="cobrowser"]'],
    ["webview"],
    ["iframe"],
    [".cowriter-rich-editor-wrap", '[contenteditable]:not([contenteditable="false"])'],
    ['[data-left-pane-mode="cowriter"]'],
    ['[data-left-pane-mode="coplanner"]'],
    [".conv-sidebar", "input"],
    ['[aria-modal="true"]'],
    ['[role="dialog"]'],
    ['[role="menu"]'],
    ["input"], // external input outside composer
    ["textarea"], // external textarea outside composer
  ];

  for (const selectors of blockedCases) {
    assert.equal(
      isBlockedQuickDeviceListTarget(makeElement(selectors)),
      true,
      `Expected blocked target for ${selectors.join(", ")}`,
    );
  }
});

test("host availability checks visibility, inert, aria-hidden, and connection", () => {
  assert.equal(isComposerHostAvailable(makeElement([])), true);
  assert.equal(isComposerHostAvailable(makeElement([], { isConnected: false })), false);
  assert.equal(isComposerHostAvailable(makeElement([], { visible: false })), false);
  assert.equal(isComposerHostAvailable(makeElement(["[inert]"])), false);
  assert.equal(isComposerHostAvailable(makeElement(['[aria-hidden="true"]'])), false);
});

test("shouldTriggerQuickDeviceListShortcut enforces active, modalOpen, overlay, host, and target", () => {
  const hostEl = makeElement([]);
  const composerTarget = makeElement(['[contenteditable]:not([contenteditable="false"])', ".chat-composer-wrap"]);
  const macCmdE = makeKeyEvent({ metaKey: true, target: composerTarget });

  assert.equal(
    shouldTriggerQuickDeviceListShortcut(macCmdE, { platform: "darwin", active: true, modalOpen: false, hostEl }),
    true,
  );
  assert.equal(
    shouldTriggerQuickDeviceListShortcut(macCmdE, { platform: "darwin", active: false, modalOpen: false, hostEl }),
    false,
  );
  assert.equal(
    shouldTriggerQuickDeviceListShortcut(macCmdE, { platform: "darwin", active: true, modalOpen: true, hostEl }),
    false,
  );
  assert.equal(
    shouldTriggerQuickDeviceListShortcut(macCmdE, {
      platform: "darwin",
      active: true,
      modalOpen: false,
      hostEl,
      isBlockedOverlay: () => true,
    }),
    false,
  );
  assert.equal(
    shouldTriggerQuickDeviceListShortcut(
      makeKeyEvent({ metaKey: true, target: makeElement([".cm-editor"]) }),
      { platform: "darwin", active: true, modalOpen: false, hostEl },
    ),
    false,
  );
});

test("device search highlight index reconciliation and Up/Down stepping", () => {
  const items = [
    { device_id: "d1", device_name: "Alpha" },
    { device_id: "d2", device_name: "Beta" },
    { device_id: "d3", device_name: "Gamma" },
  ];

  // Browse mode starts at -1
  assert.equal(
    resolveDeviceSearchHighlightIndex({ searching: false, items, prevIndex: -1, queryChanged: false }),
    -1,
  );
  // Entering search auto-selects first result
  assert.equal(
    resolveDeviceSearchHighlightIndex({ searching: true, items, prevIndex: -1, queryChanged: true }),
    0,
  );
  // Preserves highlighted device across live poll refresh when order shifts
  assert.equal(
    resolveDeviceSearchHighlightIndex({
      searching: true,
      items: [items[1], items[0], items[2]],
      prevIndex: 0,
      prevKey: "d1",
      queryChanged: false,
    }),
    1,
  );
  // Clearing query resets browse highlight to -1
  assert.equal(
    resolveDeviceSearchHighlightIndex({ searching: false, items, prevIndex: 1, prevKey: "d2", queryChanged: true }),
    -1,
  );
  // Empty result always yields -1
  assert.equal(
    resolveDeviceSearchHighlightIndex({ searching: true, items: [], prevIndex: 0, queryChanged: true }),
    -1,
  );

  // Stepping in browse mode
  assert.equal(stepDeviceSearchHighlightIndex({ key: "ArrowDown", searching: false, items, highlightIndex: -1 }), 0);
  assert.equal(stepDeviceSearchHighlightIndex({ key: "ArrowDown", searching: false, items, highlightIndex: 0 }), 1);
  assert.equal(stepDeviceSearchHighlightIndex({ key: "ArrowDown", searching: false, items, highlightIndex: 2 }), 0);
  assert.equal(stepDeviceSearchHighlightIndex({ key: "ArrowUp", searching: false, items, highlightIndex: 0 }), -1);
  assert.equal(stepDeviceSearchHighlightIndex({ key: "ArrowUp", searching: false, items, highlightIndex: -1 }), 2);

  // Stepping in search mode wraps cleanly instead of unselecting
  assert.equal(stepDeviceSearchHighlightIndex({ key: "ArrowUp", searching: true, items, highlightIndex: 0 }), 2);
});

test("shouldToggleCloseQuickDeviceListModal closes on Cmd+E (macOS) / Ctrl+E (Windows) regardless of search focus, while yielding to nested modals, IME, and editors/browsers", () => {
  const searchInput = makeElement(["input", ".composer-device-list-search-input", ".composer-device-list-modal"]);
  const cardSummary = makeElement(["summary", ".composer-device-list-modal"]);

  // macOS: Cmd+E closes from search input AND from non-search control inside modal
  assert.equal(
    shouldToggleCloseQuickDeviceListModal(makeKeyEvent({ metaKey: true, target: searchInput }), {
      platform: "darwin",
      open: true,
    }),
    true,
  );
  assert.equal(
    shouldToggleCloseQuickDeviceListModal(makeKeyEvent({ metaKey: true, target: cardSummary }), {
      platform: "darwin",
      open: true,
    }),
    true,
  );
  // macOS Ctrl+E must NOT close
  assert.equal(
    shouldToggleCloseQuickDeviceListModal(makeKeyEvent({ ctrlKey: true, target: searchInput }), {
      platform: "darwin",
      open: true,
    }),
    false,
  );

  // Windows: Ctrl+E closes regardless of focus; Meta+E does NOT
  assert.equal(
    shouldToggleCloseQuickDeviceListModal(makeKeyEvent({ ctrlKey: true, target: searchInput }), {
      platform: "win32",
      open: true,
    }),
    true,
  );
  assert.equal(
    shouldToggleCloseQuickDeviceListModal(makeKeyEvent({ ctrlKey: true, target: cardSummary }), {
      platform: "win32",
      open: true,
    }),
    true,
  );
  assert.equal(
    shouldToggleCloseQuickDeviceListModal(makeKeyEvent({ metaKey: true, target: searchInput }), {
      platform: "win32",
      open: true,
    }),
    false,
  );

  // Closed modal never claims toggle-close
  assert.equal(
    shouldToggleCloseQuickDeviceListModal(makeKeyEvent({ metaKey: true, target: searchInput }), {
      platform: "darwin",
      open: false,
    }),
    false,
  );

  // Nested sharing/auth modal open -> must yield
  assert.equal(
    shouldToggleCloseQuickDeviceListModal(makeKeyEvent({ metaKey: true, target: searchInput }), {
      platform: "darwin",
      open: true,
      hasNestedModal: true,
    }),
    false,
  );

  // IME composition -> must yield
  assert.equal(
    shouldToggleCloseQuickDeviceListModal(makeKeyEvent({ metaKey: true, target: searchInput }), {
      platform: "darwin",
      open: true,
      composing: true,
    }),
    false,
  );
  assert.equal(
    shouldToggleCloseQuickDeviceListModal(makeKeyEvent({ metaKey: true, isComposing: true, target: searchInput }), {
      platform: "darwin",
      open: true,
    }),
    false,
  );

  // Code editor / terminal / browser target -> must yield
  for (const selectors of [[".cm-editor"], [".xterm"], [".cobrowser-addressbar"], ["webview"]]) {
    assert.equal(
      shouldToggleCloseQuickDeviceListModal(makeKeyEvent({ metaKey: true, target: makeElement(selectors) }), {
        platform: "darwin",
        open: true,
      }),
      false,
    );
  }
});

test("hasOtherVisibleModal distinguishes own modal from nested share/auth dialogs", () => {
  const ownModal = makeElement(['[aria-modal="true"]']);
  const nestedDialog = makeElement(['[aria-modal="true"]']);

  const docOnlyOwn = {
    querySelector: () => null,
    querySelectorAll: () => [ownModal],
  };
  assert.equal(hasOtherVisibleModal(ownModal, docOnlyOwn), false);

  const docWithShareBackdrop = {
    querySelector: (sel) => (sel === ".device-share-modal-backdrop" ? {} : null),
    querySelectorAll: () => [ownModal],
  };
  assert.equal(hasOtherVisibleModal(ownModal, docWithShareBackdrop), true);

  const docWithNestedModal = {
    querySelector: () => null,
    querySelectorAll: () => [ownModal, nestedDialog],
  };
  assert.equal(hasOtherVisibleModal(ownModal, docWithNestedModal), true);
});

test("isRestorableFocusTarget rejects body, disconnected, hidden, inert, and modal-internal targets", () => {
  const body = { focus() {} };
  const doc = { body, documentElement: {} };
  assert.equal(isRestorableFocusTarget(body, doc), false);
  assert.equal(isRestorableFocusTarget(makeElement([], { focus() {}, isConnected: false }), doc), false);
  assert.equal(isRestorableFocusTarget(makeElement([], { focus() {}, visible: false }), doc), false);
  assert.equal(isRestorableFocusTarget(makeElement(["[inert]"], { focus() {} }), doc), false);
  assert.equal(isRestorableFocusTarget(makeElement([".composer-device-list-modal"], { focus() {} }), doc), false);
  assert.equal(isRestorableFocusTarget(makeElement([".composer-field"], { focus() {} }), doc), true);
});

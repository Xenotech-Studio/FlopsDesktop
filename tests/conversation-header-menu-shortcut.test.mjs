import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";

import {
  getNavigableMenuItems,
  isConversationHeaderMenuChord,
  resolveConversationHeaderMenuTriggerAction,
  shouldToggleConversationHeaderMenuShortcut,
  shouldYieldBackspaceToTextEditing,
  stepMenuIndex,
} from "../src/lib/conversationHeaderMenuShortcut.mjs";
import {
  acquireEscClaim,
  dispatchTopEscClaim,
  forceClearEscClaims,
  isEscClaimActive,
} from "../src/lib/escClaimRegistry.js";

test("isConversationHeaderMenuChord matches Command+Backspace on macOS and Control+Backspace on Win/Linux, rejecting IME, repeat, and extra modifiers", () => {
  assert.equal(isConversationHeaderMenuChord({ key: "Backspace", code: "Backspace", metaKey: true }, { mac: true }), true);
  assert.equal(isConversationHeaderMenuChord({ key: "Backspace", code: "Backspace", ctrlKey: true }, { mac: true }), false);
  assert.equal(isConversationHeaderMenuChord({ key: "Backspace", code: "Backspace", ctrlKey: true }, { mac: false }), true);
  assert.equal(isConversationHeaderMenuChord({ key: "Backspace", code: "Backspace", metaKey: true }, { mac: false }), false);
  // Reject repeat, IME, defaultPrevented, extra modifiers
  assert.equal(isConversationHeaderMenuChord({ key: "Backspace", metaKey: true, repeat: true }, { mac: true }), false);
  assert.equal(isConversationHeaderMenuChord({ key: "Backspace", metaKey: true, isComposing: true }, { mac: true }), false);
  assert.equal(isConversationHeaderMenuChord({ key: "Backspace", metaKey: true, keyCode: 229 }, { mac: true }), false);
  assert.equal(isConversationHeaderMenuChord({ key: "Backspace", metaKey: true, defaultPrevented: true }, { mac: true }), false);
  assert.equal(isConversationHeaderMenuChord({ key: "Backspace", metaKey: true, shiftKey: true }, { mac: true }), false);
  assert.equal(isConversationHeaderMenuChord({ key: "Backspace", metaKey: true, altKey: true }, { mac: true }), false);
});

test("text-deletion conflict guard yields in editors/inputs and non-empty composer, allows empty composer and non-editable chat area", () => {
  const dom = new JSDOM(`<!doctype html>
    <div id="chat-body">
      <button id="msg-btn">Message</button>
      <input id="search-input" type="search" value="" />
      <textarea id="other-textarea"></textarea>
      <div class="cm-editor"><div id="cm-content" contenteditable="true"></div></div>
      <div class="xterm"><textarea id="xterm-ta"></textarea></div>
      <div data-slate-editor="true" id="slate-ed" contenteditable="true"></div>
      <div class="composer-pill">
        <div id="composer-ed" class="composer-editable" contenteditable="true"></div>
      </div>
    </div>`);
  const doc = dom.window.document;

  // Non-editable elements -> allowed
  assert.equal(shouldYieldBackspaceToTextEditing(doc.getElementById("msg-btn")), false);
  assert.equal(shouldYieldBackspaceToTextEditing(doc.body), false);

  // Dedicated editors & standalone inputs -> ALWAYS yield even when empty
  assert.equal(shouldYieldBackspaceToTextEditing(doc.getElementById("search-input")), true);
  assert.equal(shouldYieldBackspaceToTextEditing(doc.getElementById("other-textarea")), true);
  assert.equal(shouldYieldBackspaceToTextEditing(doc.getElementById("cm-content")), true);
  assert.equal(shouldYieldBackspaceToTextEditing(doc.getElementById("xterm-ta")), true);
  assert.equal(shouldYieldBackspaceToTextEditing(doc.getElementById("slate-ed")), true);

  // Main composer: empty (or zero-width space only) -> allowed; non-empty -> yields to native line/word delete!
  const composer = doc.getElementById("composer-ed");
  assert.equal(shouldYieldBackspaceToTextEditing(composer), false);
  composer.textContent = "\u200b";
  assert.equal(shouldYieldBackspaceToTextEditing(composer), false);
  composer.textContent = "hello";
  assert.equal(shouldYieldBackspaceToTextEditing(composer), true);

  // Main composer with real Slate DOM (including [data-slate-editor="true"], placeholder text, and \uFEFF zero-width span!)
  const slateComposerDom = new JSDOM(`<!doctype html>
    <div class="composer-pill">
      <div class="composer-field composer-field--slate" data-composer-empty="true">
        <div id="real-slate" data-slate-editor="true" contenteditable="true">
          <div data-slate-node="element">
            <span data-slate-node="text">
              <span data-slate-leaf="true">
                <span data-slate-placeholder="true" contenteditable="false">给 Flops 发消息…</span>
                <span data-slate-zero-width="n" data-slate-length="0">\ufeff<br></span>
              </span>
            </span>
          </div>
        </div>
      </div>
    </div>
    <div class="user-bubble-edit-compose-shell">
      <div class="composer-field composer-field--slate" data-composer-empty="true">
        <div id="bubble-edit-slate" data-slate-editor="true" contenteditable="true"></div>
      </div>
    </div>`);
  const sDoc = slateComposerDom.window.document;
  const realSlate = sDoc.getElementById("real-slate");
  // Empty real Slate composer (even with placeholder text + \uFEFF!) -> MUST allow opening menu
  assert.equal(shouldYieldBackspaceToTextEditing(realSlate), false);
  // Even without data-composer-empty attr, pure Slate DOM inspection must still ignore placeholder & \uFEFF
  realSlate.closest(".composer-field--slate").removeAttribute("data-composer-empty");
  assert.equal(shouldYieldBackspaceToTextEditing(realSlate), false);
  // Bubble-edit Slate composer (outside .composer-pill) -> MUST yield
  assert.equal(shouldYieldBackspaceToTextEditing(sDoc.getElementById("bubble-edit-slate")), true);
  // Adding an inline void ref pill -> MUST yield to native delete
  realSlate.innerHTML = `<div data-slate-node="element"><span data-slate-void="true">doc.md</span><span data-slate-zero-width="n">\ufeff</span></div>`;
  assert.equal(shouldYieldBackspaceToTextEditing(realSlate), true);
  // Adding real text string -> MUST yield to native delete
  realSlate.innerHTML = `<div data-slate-node="element"><span data-slate-string="true">hello</span></div>`;
  assert.equal(shouldYieldBackspaceToTextEditing(realSlate), true);
  // Multi-paragraph empty lines -> MUST yield to native delete
  realSlate.innerHTML = `<div data-slate-node="element"><span data-slate-zero-width="n">\ufeff</span></div><div data-slate-node="element"><span data-slate-zero-width="n">\ufeff</span></div>`;
  assert.equal(shouldYieldBackspaceToTextEditing(realSlate), true);

  // Full shortcut guard checks blocking overlays & toggle-close when already open
  const ev = { key: "Backspace", code: "Backspace", metaKey: true, target: doc.getElementById("msg-btn") };
  assert.equal(shouldToggleConversationHeaderMenuShortcut(ev, { mac: true, enabled: true, ready: true, isOpen: false, hasBlockingOverlay: true }), false);
  assert.equal(shouldToggleConversationHeaderMenuShortcut(ev, { mac: true, enabled: true, ready: true, isOpen: false, hasBlockingOverlay: false }), true);
  // Already open -> toggles closed even while focus is inside menu / overlay claim active
  assert.equal(shouldToggleConversationHeaderMenuShortcut(ev, { mac: true, enabled: true, ready: true, isOpen: true, hasBlockingOverlay: true }), true);
});

test("resolveConversationHeaderMenuTriggerAction maps plain Enter/Space/ArrowDown/ArrowUp and ignores modifiers, IME, repeat, and not-ready", () => {
  // Closed menu: Enter/Space/ArrowDown open and focus first; ArrowUp opens and focuses last
  assert.equal(resolveConversationHeaderMenuTriggerAction({ key: "Enter" }, { isOpen: false, ready: true }), "open-first");
  assert.equal(resolveConversationHeaderMenuTriggerAction({ key: " " }, { isOpen: false, ready: true }), "open-first");
  assert.equal(resolveConversationHeaderMenuTriggerAction({ key: "ArrowDown" }, { isOpen: false, ready: true }), "open-first");
  assert.equal(resolveConversationHeaderMenuTriggerAction({ key: "ArrowUp" }, { isOpen: false, ready: true }), "open-last");

  // Open menu (e.g. mouse-opened with focus still on trigger): Enter/Space closes; ArrowDown/Up enters menu
  assert.equal(resolveConversationHeaderMenuTriggerAction({ key: "Enter" }, { isOpen: true, ready: true }), "close");
  assert.equal(resolveConversationHeaderMenuTriggerAction({ key: " " }, { isOpen: true, ready: true }), "close");
  assert.equal(resolveConversationHeaderMenuTriggerAction({ key: "ArrowDown" }, { isOpen: true, ready: true }), "focus-first");
  assert.equal(resolveConversationHeaderMenuTriggerAction({ key: "ArrowUp" }, { isOpen: true, ready: true }), "focus-last");

  // Reject unrelated keys, modifiers, repeat, IME, defaultPrevented, or not-ready
  assert.equal(resolveConversationHeaderMenuTriggerAction({ key: "Tab" }, { isOpen: false, ready: true }), null);
  assert.equal(resolveConversationHeaderMenuTriggerAction({ key: "Escape" }, { isOpen: true, ready: true }), null);
  assert.equal(resolveConversationHeaderMenuTriggerAction({ key: "Enter", metaKey: true }, { isOpen: false, ready: true }), null);
  assert.equal(resolveConversationHeaderMenuTriggerAction({ key: "Enter", ctrlKey: true }, { isOpen: false, ready: true }), null);
  assert.equal(resolveConversationHeaderMenuTriggerAction({ key: "Enter", altKey: true }, { isOpen: false, ready: true }), null);
  assert.equal(resolveConversationHeaderMenuTriggerAction({ key: " ", shiftKey: true }, { isOpen: false, ready: true }), null);
  assert.equal(resolveConversationHeaderMenuTriggerAction({ key: "Enter", repeat: true }, { isOpen: false, ready: true }), null);
  assert.equal(resolveConversationHeaderMenuTriggerAction({ key: "Enter", isComposing: true }, { isOpen: false, ready: true }), null);
  assert.equal(resolveConversationHeaderMenuTriggerAction({ key: "Enter", keyCode: 229 }, { isOpen: false, ready: true }), null);
  assert.equal(resolveConversationHeaderMenuTriggerAction({ key: "Enter", defaultPrevented: true }, { isOpen: false, ready: true }), null);
  assert.equal(resolveConversationHeaderMenuTriggerAction({ key: "Enter" }, { isOpen: false, ready: false }), null);
});

test("getNavigableMenuItems skips disabled/hidden items and excludes nested submenu buttons; stepMenuIndex wraps cleanly", () => {
  const dom = new JSDOM(`<!doctype html>
    <div id="menu">
      <button id="disabled-first" role="menuitem" disabled>Disabled First</button>
      <button id="hidden-first" role="menuitem" hidden>Hidden First</button>
      <button id="a" role="menuitem">A</button>
      <button id="b" role="menuitem" disabled>B</button>
      <div>
        <button id="more" role="menuitem" aria-haspopup="menu">More</button>
        <div class="conv-header-menu-submenu">
          <button id="sub1" role="menuitemcheckbox">Sub 1</button>
          <button id="sub2" role="menuitemcheckbox">Sub 2</button>
        </div>
      </div>
      <button id="c" role="menuitem">C</button>
    </div>`);
  const menu = dom.window.document.getElementById("menu");
  const top = getNavigableMenuItems(menu, { excludeSelector: ".conv-header-menu-submenu" });
  assert.deepEqual(top.map((el) => el.id), ["a", "more", "c"]);
  assert.equal(stepMenuIndex(top, 0, 1), 1);
  assert.equal(stepMenuIndex(top, 2, 1), 0);
  assert.equal(stepMenuIndex(top, 0, -1), 2);
  assert.equal(stepMenuIndex(top, -1, 1), 0);
  assert.equal(stepMenuIndex(top, -1, -1), 2);
});

test("escClaimRegistry dispatches Escape in strict LIFO order (Level 2 -> Level 1 -> Sidebar), defers isEscClaimActive release for same tick, and yields to top modal", async () => {
  const dom = new JSDOM("<!doctype html><div id='host'></div>");
  const origDoc = globalThis.document;
  globalThis.document = dom.window.document;
  forceClearEscClaims();
  try {
    const log = [];
    let releaseL1 = null;
    let releaseL2 = null;
    releaseL1 = acquireEscClaim({
      onEscape: () => {
        log.push("L1");
        releaseL1();
      },
    });
    releaseL2 = acquireEscClaim({
      onEscape: () => {
        log.push("L2");
        releaseL2();
      },
    });

    const mkEsc = () => ({
      key: "Escape",
      defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this.stopped = true; },
      stopImmediatePropagation() { this.stoppedImmediate = true; },
    });

    // 1st Esc closes Level 2 ONLY; isEscClaimActive stays true (blocks sidebar!)
    const e1 = mkEsc();
    assert.equal(dispatchTopEscClaim(e1), true);
    assert.deepEqual(log, ["L2"]);
    assert.equal(e1.defaultPrevented, true);
    assert.equal(e1.stoppedImmediate, true);
    assert.equal(isEscClaimActive(), true);

    // 2nd Esc (even synchronously before macrotask cleanup!) skips released L2 and closes Level 1 ONLY
    const e2 = mkEsc();
    assert.equal(dispatchTopEscClaim(e2), true);
    assert.deepEqual(log, ["L2", "L1"]);
    assert.equal(e2.defaultPrevented, true);
    // Same tick: isEscClaimActive is STILL true so ChatTab sidebar Esc gate blocks opening on this same Esc!
    assert.equal(isEscClaimActive(), true);

    // Next macrotask: both claims cleanly deleted -> 3rd Esc passes through to sidebar!
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(isEscClaimActive(), false);
    const e3 = mkEsc();
    assert.equal(dispatchTopEscClaim(e3), false);
    assert.equal(e3.defaultPrevented, false);

    // Topmost claim without onEscape (e.g. a modal opened over menu) prevents lower menu from stealing Esc
    const releaseLower = acquireEscClaim({ onEscape: () => log.push("LOWER_SHOULD_NOT_FIRE") });
    const releaseModal = acquireEscClaim();
    const e4 = mkEsc();
    assert.equal(dispatchTopEscClaim(e4), false);
    assert.deepEqual(log, ["L2", "L1"]);
    releaseModal();
    releaseLower();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(isEscClaimActive(), false);
  } finally {
    forceClearEscClaims();
    globalThis.document = origDoc;
  }
});

test("escClaimRegistry non-blocking (blocking: false) claims keep shortcuts unblocked at rest, yield to modals/blocking claims, and consume Esc once without opening sidebar", async () => {
  const dom = new JSDOM("<!doctype html><div id='host'></div>");
  const origDoc = globalThis.document;
  globalThis.document = dom.window.document;
  forceClearEscClaims();
  try {
    const log = [];
    let allowHandle = true;
    let releaseTabMode = null;
    releaseTabMode = acquireEscClaim({
      blocking: false,
      shouldHandle: () => allowHandle,
      onEscape: () => {
        log.push("TAB_MODE_EXIT");
        releaseTabMode();
      },
    });

    const mkEsc = () => ({
      key: "Escape",
      defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this.stopped = true; },
      stopImmediatePropagation() { this.stoppedImmediate = true; },
    });

    // At rest, blocking: false claim MUST NOT mark isEscClaimActive() true (preserves Cmd+T / Cmd+E / F1 / Cmd+1..9)
    assert.equal(isEscClaimActive(), false);

    // Higher-priority blocking claim (with or without onEscape) ALWAYS wins over blocking: false
    let releaseOverlay = null;
    releaseOverlay = acquireEscClaim({
      onEscape: () => {
        log.push("OVERLAY");
        releaseOverlay();
      },
    });
    assert.equal(isEscClaimActive(), true);
    const eOverlay = mkEsc();
    assert.equal(dispatchTopEscClaim(eOverlay), true);
    assert.deepEqual(log, ["OVERLAY"]);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(isEscClaimActive(), false);

    // Blocking claim WITHOUT onEscape yields without bypassing to blocking: false
    const releaseSilentOverlay = acquireEscClaim();
    const eSilent = mkEsc();
    assert.equal(dispatchTopEscClaim(eSilent), false);
    assert.deepEqual(log, ["OVERLAY"]);
    releaseSilentOverlay();
    await new Promise((r) => setTimeout(r, 10));

    // Visible aria-modal yields without hitting blocking: false
    const modal = dom.window.document.createElement("div");
    modal.setAttribute("aria-modal", "true");
    modal.getClientRects = () => [{ width: 200, height: 100 }];
    dom.window.document.body.appendChild(modal);
    const eModal = mkEsc();
    assert.equal(dispatchTopEscClaim(eModal), false);
    assert.deepEqual(log, ["OVERLAY"]);
    modal.remove();

    // When shouldHandle returns false (e.g. sidebar already open), yields cleanly
    allowHandle = false;
    const eYield = mkEsc();
    assert.equal(dispatchTopEscClaim(eYield), false);
    assert.equal(isEscClaimActive(), false);
    allowHandle = true;

    // Now with no higher layers: Esc consumes Tab focus mode, arms transient 1-macrotask sidebar guard, and clears cleanly
    const eExit = mkEsc();
    assert.equal(dispatchTopEscClaim(eExit), true);
    assert.deepEqual(log, ["OVERLAY", "TAB_MODE_EXIT"]);
    assert.equal(eExit.defaultPrevented, true);
    assert.equal(eExit.stoppedImmediate, true);
    // Same tick: transient guard keeps isEscClaimActive() === true so sidebar Esc gate cannot open!
    assert.equal(isEscClaimActive(), true);

    // Next macrotask: transient guard clears -> next Esc passes through to open sidebar!
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(isEscClaimActive(), false);
    const eSidebar = mkEsc();
    assert.equal(dispatchTopEscClaim(eSidebar), false);
    assert.equal(eSidebar.defaultPrevented, false);
  } finally {
    forceClearEscClaims();
    globalThis.document = origDoc;
  }
});

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";

import {
  actions,
  createDispatcher,
  defaultBindingFor,
} from "../main/shortcuts.mjs";
import {
  isFocusComposerKeyInput,
  installFocusComposerKeyRelay,
} from "../main/pageNavigationRelay.js";
import {
  createActiveComposerFocusRegistry,
  hasBlockingComposerFocusOverlay,
  isVisibleFocusableHost,
} from "../src/lib/focusActiveComposer.mjs";
import { parseMacWorkspaceFoldKey } from "../src/utils/navModifiers.js";

test("isFocusComposerKeyInput matches Mod+T per platform and rejects IME, repeat, and extra modifiers", () => {
  // macOS: Command+T only
  assert.equal(isFocusComposerKeyInput({ type: "keyDown", meta: true, control: false, alt: false, shift: false, code: "KeyT", key: "t" }, "darwin"), true);
  assert.equal(isFocusComposerKeyInput({ type: "keyDown", meta: true, control: false, alt: false, shift: false, code: "KeyT", key: "T" }, "darwin"), true);
  assert.equal(isFocusComposerKeyInput({ type: "keyDown", meta: false, control: true, alt: false, shift: false, code: "KeyT", key: "t" }, "darwin"), false);
  // Windows / Linux: Control+T only
  assert.equal(isFocusComposerKeyInput({ type: "keyDown", meta: false, control: true, alt: false, shift: false, code: "KeyT", key: "t" }, "win32"), true);
  assert.equal(isFocusComposerKeyInput({ type: "keyDown", meta: false, control: true, alt: false, shift: false, code: "KeyT", key: "t" }, "linux"), true);
  assert.equal(isFocusComposerKeyInput({ type: "keyDown", meta: true, control: false, alt: false, shift: false, code: "KeyT", key: "t" }, "win32"), false);
  // Reject keyUp, repeat, IME, Shift, Alt, other keys
  assert.equal(isFocusComposerKeyInput({ type: "keyUp", meta: true, code: "KeyT", key: "t" }, "darwin"), false);
  assert.equal(isFocusComposerKeyInput({ type: "keyDown", meta: true, isAutoRepeat: true, code: "KeyT", key: "t" }, "darwin"), false);
  assert.equal(isFocusComposerKeyInput({ type: "keyDown", meta: true, isComposing: true, code: "KeyT", key: "t" }, "darwin"), false);
  assert.equal(isFocusComposerKeyInput({ type: "keyDown", meta: true, code: "KeyT", key: "Process" }, "darwin"), false);
  assert.equal(isFocusComposerKeyInput({ type: "keyDown", meta: true, shift: true, code: "KeyT", key: "T" }, "darwin"), false);
  assert.equal(isFocusComposerKeyInput({ type: "keyDown", meta: true, alt: true, code: "KeyT", key: "t" }, "darwin"), false);
  assert.equal(isFocusComposerKeyInput({ type: "keyDown", meta: true, code: "KeyR", key: "r" }, "darwin"), false);
});

test("installFocusComposerKeyRelay relays Mod+T from webContents, honors onlySubframe and shouldRelay", () => {
  const host = new EventEmitter();
  host.ipc = new EventEmitter();
  host.isDestroyed = () => false;
  host.isFocused = () => false;
  host.focus = () => {};
  const relayed = [];
  host.send = (channel, data) => relayed.push({ channel, data });

  const pageWc = new EventEmitter();
  let allowRelay = true;
  const detachPage = installFocusComposerKeyRelay(pageWc, () => host, {
    platform: "darwin",
    shouldRelay: () => allowRelay,
  });

  // Fullscreen / blocked shouldRelay does NOT preventDefault or relay
  allowRelay = false;
  const blockedEv = { prevented: false, preventDefault() { this.prevented = true; } };
  pageWc.emit("before-input-event", blockedEv, { type: "keyDown", meta: true, control: false, alt: false, shift: false, code: "KeyT", key: "t" });
  assert.equal(blockedEv.prevented, false);
  assert.equal(relayed.length, 0);

  // Normal webpage relays and prevents default
  allowRelay = true;
  const okEv = { prevented: false, preventDefault() { this.prevented = true; } };
  pageWc.emit("before-input-event", okEv, { type: "keyDown", meta: true, control: false, alt: false, shift: false, code: "KeyT", key: "t" });
  assert.equal(okEv.prevented, true);
  assert.equal(relayed.length, 1);
  assert.deepEqual(relayed[0], {
    channel: "browser:navigation-key",
    data: { type: "keydown", key: "t", code: "KeyT", repeat: false, metaKey: true, altKey: false, ctrlKey: false, shiftKey: false },
  });
  detachPage();

  // onlySubframe on mainWindow: ignores mainFrame, relays subframes (iframes)
  const mainFrame = { id: "main" };
  const subFrame = { id: "iframe-1" };
  const winWc = new EventEmitter();
  winWc.mainFrame = mainFrame;
  winWc.focusedFrame = mainFrame;
  installFocusComposerKeyRelay(winWc, () => host, { platform: "win32", onlySubframe: true });

  const mainEv = { prevented: false, preventDefault() { this.prevented = true; } };
  winWc.emit("before-input-event", mainEv, { type: "keyDown", meta: false, control: true, alt: false, shift: false, code: "KeyT", key: "t" });
  assert.equal(mainEv.prevented, false);
  assert.equal(relayed.length, 1);

  winWc.focusedFrame = subFrame;
  const subEv = { prevented: false, preventDefault() { this.prevented = true; } };
  winWc.emit("before-input-event", subEv, { type: "keyDown", meta: false, control: true, alt: false, shift: false, code: "KeyT", key: "t" });
  assert.equal(subEv.prevented, true);
  assert.equal(relayed.length, 2);
  assert.equal(relayed[1].data.ctrlKey, true);
  assert.equal(relayed[1].data.metaKey, false);
});

test("dispatcher allows chat.composer.focus inside inputs on both platforms and blocks IME keyCode 229 / recording", () => {
  for (const mac of [true, false]) {
    let hits = 0;
    const d = createDispatcher({
      mac,
      getBinding: (id) => defaultBindingFor(actions.find((a) => a.id === id), mac),
    });
    d.register("chat.composer.focus", () => { hits += 1; });

    const mkEv = (extra = {}) => ({
      key: "t",
      code: "KeyT",
      metaKey: mac,
      ctrlKey: !mac,
      altKey: false,
      shiftKey: false,
      defaultPrevented: false,
      isComposing: false,
      keyCode: 84,
      repeat: false,
      target: { closest: () => ({ tagName: "INPUT" }) },
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() {},
      ...extra,
    });

    // Outside chat scope (e.g. Login / Settings): ignored
    assert.equal(d.dispatch(mkEv()), false);
    assert.equal(hits, 0);

    const releaseChat = d.pushScope("chat");
    // IME keyCode 229 rejected
    assert.equal(d.dispatch(mkEv({ keyCode: 229 })), false);
    assert.equal(d.dispatch(mkEv({ isComposing: true })), false);
    assert.equal(hits, 0);

    // Works inside input/editor when in chat scope
    assert.equal(d.dispatch(mkEv()), true);
    assert.equal(hits, 1);

    // Blocked while recording shortcuts
    const releaseRec = d.pushScope("recording");
    assert.equal(d.dispatch(mkEv()), false);
    assert.equal(hits, 1);
    releaseRec();
    releaseChat();
  }
});

test("activeComposerFocusRegistry picks only visible non-inert editable composer and respects blocking overlays", () => {
  const reg = createActiveComposerFocusRegistry();
  const makeContainer = ({ inert = false, visible = true, connected = true } = {}) => ({
    isConnected: connected,
    closest: (sel) => (inert && sel.includes("inert") ? {} : null),
    getClientRects: () => (visible ? [{ width: 100, height: 40 }] : []),
  });

  assert.equal(isVisibleFocusableHost(makeContainer({ inert: true })), false);
  assert.equal(isVisibleFocusableHost(makeContainer({ visible: false })), false);
  assert.equal(isVisibleFocusableHost(makeContainer({ connected: false })), false);
  assert.equal(isVisibleFocusableHost(makeContainer()), true);

  const focused = [];
  let reclaimCalls = 0;

  // Hidden main panel (inert + display:none behind Project workspace)
  const unregHiddenMain = reg.register({
    getContainer: () => makeContainer({ inert: true, visible: false }),
    canFocus: () => true,
    focus: () => focused.push("hidden-main"),
  });

  // No visible composer -> safe no-op, never reclaims native focus
  assert.equal(reg.focusActive({ reclaimNativeFocus: () => { reclaimCalls += 1; }, win: null }), false);
  assert.equal(reclaimCalls, 0);
  assert.deepEqual(focused, []);

  // Visible ProjectChatDock composer -> targeted cleanly
  const unregDock = reg.register({
    getContainer: () => makeContainer({ inert: false, visible: true }),
    canFocus: () => true,
    focus: () => focused.push("dock"),
  });

  // Blocked by modal -> safe no-op, never reclaims native focus
  assert.equal(
    reg.focusActive({
      isBlocked: () => true,
      reclaimNativeFocus: () => { reclaimCalls += 1; },
      win: null,
    }),
    false,
  );
  assert.equal(reclaimCalls, 0);
  assert.deepEqual(focused, []);

  // Unblocked -> reclaims native focus & focuses dock composer only
  assert.equal(
    reg.focusActive({
      isBlocked: () => false,
      reclaimNativeFocus: () => { reclaimCalls += 1; },
      win: null,
    }),
    true,
  );
  assert.equal(reclaimCalls, 1);
  assert.deepEqual(focused, ["dock"]);

  // Private browser permission dialog (.cobrowser-jsdialog) or native dialog:modal blocks focus
  const fakeDocWithPrivatePerm = {
    querySelector: () => null,
    querySelectorAll: (sel) => (sel === ".cobrowser-jsdialog" ? [{ getClientRects: () => [{ width: 200, height: 120 }] }] : []),
  };
  assert.equal(hasBlockingComposerFocusOverlay(fakeDocWithPrivatePerm), true);
  const fakeDocWithNativeModal = {
    querySelector: (sel) => (sel === "dialog:modal" ? {} : null),
    querySelectorAll: () => [],
  };
  assert.equal(hasBlockingComposerFocusOverlay(fakeDocWithNativeModal), true);
  const fakeDocClean = { querySelector: () => null, querySelectorAll: () => [] };
  assert.equal(hasBlockingComposerFocusOverlay(fakeDocClean), false);

  unregDock();
  unregHiddenMain();
});

test("parseMacWorkspaceFoldKey maps physical Equal to restore (expand) and Minus to minimize (collapse)", () => {
  const base = { metaKey: true, shiftKey: true, ctrlKey: false, altKey: false, isComposing: false, keyCode: 0 };
  assert.equal(parseMacWorkspaceFoldKey({ ...base, code: "Equal", key: "+" }, { isMac: true }), "restore");
  assert.equal(parseMacWorkspaceFoldKey({ ...base, code: "Equal", key: "=" }, { isMac: true }), "restore");
  assert.equal(parseMacWorkspaceFoldKey({ ...base, code: "Minus", key: "_" }, { isMac: true }), "minimize");
  assert.equal(parseMacWorkspaceFoldKey({ ...base, code: "Minus", key: "-" }, { isMac: true }), "minimize");
  assert.equal(parseMacWorkspaceFoldKey({ ...base, code: "Equal", key: "+" }, { isMac: false }), null);
  assert.equal(parseMacWorkspaceFoldKey({ ...base, code: "Minus", key: "_" }, { isMac: false }), null);
});

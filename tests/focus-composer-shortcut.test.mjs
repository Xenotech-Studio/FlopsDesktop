import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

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
  COMPOSER_FOCUS_CUE_CLASS,
  clearComposerPillFocusCue,
  createActiveComposerFocusRegistry,
  hasBlockingComposerFocusOverlay,
  isVisibleFocusableHost,
  resolveComposerEditableToBlurOnEscape,
  triggerComposerPillFocusCue,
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

test("triggerComposerPillFocusCue supports rapid repeat triggers, animationend cleanup, reduced-motion timeout, and clear", () => {
  const listeners = new Map();
  const classes = new Set();
  const pill = {
    matches: (sel) => sel === ".composer-pill",
    offsetWidth: 400,
    dataset: {},
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      has: (c) => classes.has(c),
    },
    addEventListener: (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener: (type, fn) => {
      listeners.get(type)?.delete(fn);
    },
  };
  const container = {
    matches: () => false,
    querySelector: (sel) => (sel === ".composer-pill" ? pill : null),
  };

  let nextId = 1;
  const timers = new Map();
  const setTimeoutFn = (fn, ms) => {
    const id = nextId++;
    timers.set(id, { fn, ms });
    return id;
  };
  const clearTimeoutFn = (id) => timers.delete(id);

  // Trigger 1 (normal motion)
  assert.equal(triggerComposerPillFocusCue(container, { win: { matchMedia: () => ({ matches: false }) }, setTimeoutFn, clearTimeoutFn }), true);
  assert.equal(classes.has(COMPOSER_FOCUS_CUE_CLASS), true);
  assert.equal(pill.dataset.focusCueSeq, "1");
  assert.equal(timers.size, 1);
  assert.equal([...timers.values()][0].ms, 720);

  // Child / unrelated animationend must NOT clear cue early
  for (const fn of [...(listeners.get("animationend") || [])]) {
    fn({ target: {}, animationName: "shortcutFocusCueHaloLight" });
    fn({ target: pill, animationName: "unrelatedAnim" });
  }
  assert.equal(classes.has(COMPOSER_FOCUS_CUE_CLASS), true);

  // Rapid repeat trigger cancels prior timer and increments seq
  assert.equal(triggerComposerPillFocusCue(container, { win: { matchMedia: () => ({ matches: false }) }, setTimeoutFn, clearTimeoutFn }), true);
  assert.equal(classes.has(COMPOSER_FOCUS_CUE_CLASS), true);
  assert.equal(pill.dataset.focusCueSeq, "2");
  assert.equal(timers.size, 1);

  // Matching animationend cleans up class and timer
  for (const fn of [...(listeners.get("animationend") || [])]) {
    fn({ target: pill, animationName: "shortcutFocusCueHaloLight" });
  }
  assert.equal(classes.has(COMPOSER_FOCUS_CUE_CLASS), false);
  assert.equal(timers.size, 0);

  // Reduced motion uses shorter fallback timer and clearComposerPillFocusCue cancels cleanly
  assert.equal(triggerComposerPillFocusCue(container, { win: { matchMedia: () => ({ matches: true }) }, setTimeoutFn, clearTimeoutFn }), true);
  assert.equal([...timers.values()][0].ms, 420);
  assert.equal(clearComposerPillFocusCue(container), true);
  assert.equal(classes.has(COMPOSER_FOCUS_CUE_CLASS), false);
  assert.equal(timers.size, 0);
});

test("focusActive fires triggerFocusCue once per shortcut activation and never when blocked or on follow-up refocus", () => {
  const reg = createActiveComposerFocusRegistry();
  let focusCount = 0;
  let cueCount = 0;
  const winListeners = new Map();
  const fakeWin = {
    addEventListener: (type, fn) => winListeners.set(type, fn),
    removeEventListener: (type) => winListeners.delete(type),
  };
  const timers = [];
  const unreg = reg.register({
    getContainer: () => ({ isConnected: true, closest: () => null, getClientRects: () => [{ width: 100, height: 40 }] }),
    canFocus: () => true,
    focus: () => { focusCount += 1; },
    triggerFocusCue: () => { cueCount += 1; },
  });

  // Blocked -> neither focus nor cue
  assert.equal(reg.focusActive({ isBlocked: () => true, win: fakeWin }), false);
  assert.equal(focusCount, 0);
  assert.equal(cueCount, 0);

  // Allowed -> focus + single cue; window focus follow-up refocuses WITHOUT double-triggering cue
  assert.equal(
    reg.focusActive({
      isBlocked: () => false,
      win: fakeWin,
      setTimeoutFn: (fn) => { timers.push(fn); return timers.length; },
      clearTimeoutFn: () => {},
    }),
    true,
  );
  assert.equal(focusCount, 1);
  assert.equal(cueCount, 1);
  winListeners.get("focus")?.();
  assert.equal(focusCount, 2);
  assert.equal(cueCount, 1);
  unreg();
});

test("shortcut-focus-cue.css & composer-focus-cue.css contract monotonically inward from large to small with no outward expansion", () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const sharedCss = fs.readFileSync(path.join(here, "../src/components/shortcut-focus-cue.css"), "utf8");
  const composerCss = fs.readFileSync(path.join(here, "../src/components/composer-focus-cue.css"), "utf8");
  assert.match(composerCss, /@import\s+["']\.\/shortcut-focus-cue\.css["']/);
  assert.equal(/@keyframes\b/.test(composerCss), false, "composer-focus-cue.css must reuse shared keyframes without duplicating @keyframes");

  for (const name of ["shortcutFocusCueConvergeLight", "shortcutFocusCueConvergeDark"]) {
    const start = sharedCss.indexOf(`@keyframes ${name}`);
    assert.ok(start >= 0, `missing @keyframes ${name}`);
    const end = sharedCss.indexOf("\n}\n", start);
    const block = sharedCss.slice(start, end);
    assert.match(block, /inset:\s*calc\(var\(--focus-cue-start-offset,\s*7px\)\s*\*\s*-1\)/);
    assert.match(block, /inset:\s*calc\(var\(--focus-cue-mid-offset,\s*1\.5px\)\s*\*\s*-1\)/);
    assert.match(block, /inset:\s*0px/);
  }
  for (const name of ["shortcutFocusCueHaloLight", "shortcutFocusCueHaloDark"]) {
    const start = sharedCss.indexOf(`@keyframes ${name}`);
    assert.ok(start >= 0, `missing @keyframes ${name}`);
    const end = sharedCss.indexOf("\n}\n", start);
    const block = sharedCss.slice(start, end);
    const spreads = [...block.matchAll(/0 0 0 (\d+(?:\.\d+)?)px/g)].map((m) => Number(m[1]));
    assert.ok(spreads.length >= 2, `${name} should define contracting halo spreads`);
    for (let i = 1; i < spreads.length; i += 1) {
      assert.ok(spreads[i] <= spreads[i - 1], `${name} spread must never expand outward: ${JSON.stringify(spreads)}`);
    }
  }
});

test("resolveComposerEditableToBlurOnEscape returns main composer editable only on unconsumed plain Escape without overlays/IME", () => {
  const cleanDoc = { querySelector: () => null, querySelectorAll: () => [] };
  const pill = {
    matches: (sel) => sel === ".composer-pill",
    contains: (node) => node === slateEl || node === innerLeaf || node === sendBtn,
  };
  const slateEl = {
    matches: (sel) => sel.includes('[data-slate-editor="true"]'),
    closest: (sel) => (sel === ".composer-pill" ? pill : sel.includes('[data-slate-editor="true"]') ? slateEl : null),
    blur: () => {},
  };
  const innerLeaf = {
    matches: () => false,
    closest: (sel) => (sel === ".composer-pill" ? pill : sel.includes('[data-slate-editor="true"]') ? slateEl : null),
  };
  const sendBtn = {
    matches: () => false,
    closest: (sel) => (sel === ".composer-pill" ? pill : null),
    blur: () => {},
  };
  const outsideSlate = {
    matches: (sel) => sel.includes('[data-slate-editor="true"]'),
    closest: () => null,
    blur: () => {},
  };

  const plainEsc = { key: "Escape", defaultPrevented: false, repeat: false, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, isComposing: false, keyCode: 27 };

  // Main composer Slate root or inner leaf -> resolves slateEl
  assert.equal(resolveComposerEditableToBlurOnEscape(plainEsc, { activeElement: slateEl, composerRoot: pill, doc: cleanDoc }), slateEl);
  assert.equal(resolveComposerEditableToBlurOnEscape(plainEsc, { activeElement: innerLeaf, composerRoot: pill, doc: cleanDoc }), slateEl);

  // Toolbar button inside .composer-pill (not editable text host) -> null (let Esc open sidebar)
  assert.equal(resolveComposerEditableToBlurOnEscape(plainEsc, { activeElement: sendBtn, composerRoot: pill, doc: cleanDoc }), null);

  // Outside composer (e.g. bubble-edit Slate or body) -> null
  assert.equal(resolveComposerEditableToBlurOnEscape(plainEsc, { activeElement: outsideSlate, composerRoot: pill, doc: cleanDoc }), null);

  // Already consumed by slash menu / recommendation preview / capture handler -> null
  assert.equal(resolveComposerEditableToBlurOnEscape({ ...plainEsc, defaultPrevented: true }, { activeElement: slateEl, composerRoot: pill, doc: cleanDoc }), null);
  assert.equal(resolveComposerEditableToBlurOnEscape({ ...plainEsc, nativeEvent: { defaultPrevented: true } }, { activeElement: slateEl, composerRoot: pill, doc: cleanDoc }), null);

  // IME composing / repeat / modifiers -> null
  assert.equal(resolveComposerEditableToBlurOnEscape({ ...plainEsc, isComposing: true }, { activeElement: slateEl, composerRoot: pill, doc: cleanDoc }), null);
  assert.equal(resolveComposerEditableToBlurOnEscape({ ...plainEsc, nativeEvent: { isComposing: true } }, { activeElement: slateEl, composerRoot: pill, doc: cleanDoc }), null);
  assert.equal(resolveComposerEditableToBlurOnEscape({ ...plainEsc, keyCode: 229 }, { activeElement: slateEl, composerRoot: pill, doc: cleanDoc }), null);
  assert.equal(resolveComposerEditableToBlurOnEscape({ ...plainEsc, repeat: true }, { activeElement: slateEl, composerRoot: pill, doc: cleanDoc }), null);
  assert.equal(resolveComposerEditableToBlurOnEscape({ ...plainEsc, metaKey: true }, { activeElement: slateEl, composerRoot: pill, doc: cleanDoc }), null);
  assert.equal(resolveComposerEditableToBlurOnEscape({ ...plainEsc, ctrlKey: true }, { activeElement: slateEl, composerRoot: pill, doc: cleanDoc }), null);
  assert.equal(resolveComposerEditableToBlurOnEscape({ ...plainEsc, altKey: true }, { activeElement: slateEl, composerRoot: pill, doc: cleanDoc }), null);
  assert.equal(resolveComposerEditableToBlurOnEscape({ ...plainEsc, shiftKey: true }, { activeElement: slateEl, composerRoot: pill, doc: cleanDoc }), null);

  // Higher-layer escClaim / aria-modal / dialog:modal -> null
  assert.equal(resolveComposerEditableToBlurOnEscape(plainEsc, { activeElement: slateEl, composerRoot: pill, doc: cleanDoc, isEscClaimActive: () => true }), null);
  assert.equal(resolveComposerEditableToBlurOnEscape(plainEsc, { activeElement: slateEl, composerRoot: pill, doc: cleanDoc, hasVisibleAriaModal: () => true }), null);
  const modalDoc = { querySelector: (sel) => (sel === "dialog:modal" ? {} : null), querySelectorAll: () => [] };
  assert.equal(resolveComposerEditableToBlurOnEscape(plainEsc, { activeElement: slateEl, composerRoot: pill, doc: modalDoc }), null);
});

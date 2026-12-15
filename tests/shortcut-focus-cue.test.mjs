import assert from "node:assert/strict";
import test from "node:test";

import {
  SHORTCUT_FOCUS_CUE_CLASS,
  SHORTCUT_FOCUS_CUE_PORTAL_CLASS,
  clearShortcutFocusCue,
  focusAndTriggerShortcutCue,
  hasClippingAncestorForFocusCue,
  scheduleShortcutFocusCueOnFocus,
  triggerShortcutFocusCue,
} from "../src/lib/shortcutFocusCue.mjs";

function makeFakeElement({
  connected = true,
  inert = false,
  rect = { left: 20, top: 44, right: 250, bottom: 74, width: 230, height: 30 },
  parentElement = null,
  tagName = "LABEL",
} = {}) {
  const classes = new Set();
  const listeners = new Map();
  let focused = false;
  const el = {
    tagName,
    isConnected: connected,
    parentElement,
    offsetWidth: rect.width,
    dataset: {},
    style: {
      props: {},
      setProperty(k, v) { this.props[k] = v; },
    },
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      contains: (c) => classes.has(c),
    },
    closest: (sel) => (inert && sel.includes("inert") ? {} : null),
    getClientRects: () => (rect.width > 0 && rect.height > 0 ? [rect] : []),
    getBoundingClientRect: () => rect,
    contains: (other) => other === el,
    addEventListener: (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener: (type, fn) => {
      listeners.get(type)?.delete(fn);
    },
    dispatchAnimationEnd: (target, animationName) => {
      for (const fn of [...(listeners.get("animationend") || [])]) {
        fn({ target, animationName });
      }
    },
    setInert: (next) => { inert = next; },
    setRect: (next) => { rect = next; el.offsetWidth = next.width; },
    isFocused: () => focused,
    setFocused: (next) => { focused = next; },
  };
  return el;
}

test("focusAndTriggerShortcutCue only fires when focus actually lands and target is visible", () => {
  const doc = { activeElement: null };
  const win = { matchMedia: () => ({ matches: false }), document: doc };
  const box = makeFakeElement();
  const input = makeFakeElement({ tagName: "INPUT" });
  box.contains = (other) => other === box || other === input;

  // Focus blocked / refused -> activeElement stays null -> must NOT trigger cue
  input.focus = () => {};
  const blockedRes = focusAndTriggerShortcutCue(input, box, { win, doc });
  assert.deepEqual(blockedRes, { focused: false, triggered: false });
  assert.equal(box.classList.contains(SHORTCUT_FOCUS_CUE_CLASS), false);
  assert.equal(box.dataset.focusCueSeq, undefined);

  // Target inert/hidden -> must NOT focus or trigger
  box.setInert(true);
  let focusCalls = 0;
  input.focus = () => { focusCalls += 1; doc.activeElement = input; };
  const inertRes = focusAndTriggerShortcutCue(input, box, { win, doc });
  assert.deepEqual(inertRes, { focused: false, triggered: false });
  assert.equal(focusCalls, 0);

  // Visible + focus succeeds -> focuses with preventScroll and triggers cue
  box.setInert(false);
  let lastFocusArg = null;
  input.focus = (arg) => { lastFocusArg = arg; doc.activeElement = input; };
  const okRes = focusAndTriggerShortcutCue(input, box, { win, doc, overlay: "pseudo" });
  assert.deepEqual(okRes, { focused: true, triggered: true });
  assert.deepEqual(lastFocusArg, { preventScroll: true });
  assert.equal(box.classList.contains(SHORTCUT_FOCUS_CUE_CLASS), true);
  assert.equal(box.dataset.focusCueSeq, "1");

  // Rapid re-trigger increments seq and animationend cleans up
  const okRes2 = focusAndTriggerShortcutCue(input, box, { win, doc, overlay: "pseudo" });
  assert.deepEqual(okRes2, { focused: true, triggered: true });
  assert.equal(box.dataset.focusCueSeq, "2");
  box.dispatchAnimationEnd(box, "shortcutFocusCueHaloLight");
  assert.equal(box.classList.contains(SHORTCUT_FOCUS_CUE_CLASS), false);
});

test("scheduleShortcutFocusCueOnFocus waits for async open + focus, fires once, and cancels cleanly on close or timeout", () => {
  const docListeners = new Map();
  const doc = {
    activeElement: null,
    addEventListener: (type, fn) => {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener: (type, fn) => {
      docListeners.get(type)?.delete(fn);
    },
    emitFocusIn: () => {
      for (const fn of [...(docListeners.get("focusin") || [])]) fn({});
    },
  };
  const win = { matchMedia: () => ({ matches: false }), document: doc };
  const timers = new Map();
  let nextTimer = 1;
  const setTimeoutFn = (fn, ms) => { const id = nextTimer++; timers.set(id, { fn, ms }); return id; };
  const clearTimeoutFn = (id) => { timers.delete(id); };
  const rafs = new Map();
  let nextRaf = 1;
  const requestAnimationFrameFn = (fn) => { const id = nextRaf++; rafs.set(id, fn); return id; };
  const cancelAnimationFrameFn = (id) => { rafs.delete(id); };

  const box = makeFakeElement({ inert: true, rect: { left: 0, top: 44, right: 0, bottom: 74, width: 0, height: 30 } });
  const input = makeFakeElement({ tagName: "INPUT" });

  // Case 1: async sidebar open -> inert at call time, then opens & focuses -> triggers exactly once
  const cancelOpen = scheduleShortcutFocusCueOnFocus({
    getFocusTarget: () => input,
    getCueTarget: () => box,
    win,
    doc,
    overlay: "pseudo",
    setTimeoutFn,
    clearTimeoutFn,
    requestAnimationFrameFn,
    cancelAnimationFrameFn,
  });
  assert.equal(box.dataset.focusCueSeq, undefined);

  // Sidebar becomes visible & focus lands
  box.setInert(false);
  box.setRect({ left: 20, top: 44, right: 250, bottom: 74, width: 230, height: 30 });
  doc.activeElement = input;
  doc.emitFocusIn();
  assert.equal(box.dataset.focusCueSeq, "1");
  assert.equal(box.classList.contains(SHORTCUT_FOCUS_CUE_CLASS), true);

  // Subsequent focusin must NOT double-trigger
  doc.emitFocusIn();
  assert.equal(box.dataset.focusCueSeq, "1");
  cancelOpen();
  clearShortcutFocusCue(box);

  // Case 2: cancelled before focus lands (e.g., user closes sidebar immediately) -> never triggers
  doc.activeElement = null;
  const cancelEarly = scheduleShortcutFocusCueOnFocus({
    getFocusTarget: () => input,
    getCueTarget: () => box,
    win,
    doc,
    overlay: "pseudo",
    setTimeoutFn,
    clearTimeoutFn,
    requestAnimationFrameFn,
    cancelAnimationFrameFn,
  });
  cancelEarly();
  doc.activeElement = input;
  doc.emitFocusIn();
  assert.equal(box.dataset.focusCueSeq, "1");
  assert.equal(box.classList.contains(SHORTCUT_FOCUS_CUE_CLASS), false);
});

test("hasClippingAncestorForFocusCue detects top-clipped sidebar ancestor and auto-switches to portal ring", () => {
  const sidebar = makeFakeElement({
    tagName: "ASIDE",
    rect: { left: 0, top: 44, right: 296, bottom: 700, width: 296, height: 656 },
  });
  const searchBox = makeFakeElement({
    tagName: "LABEL",
    parentElement: sidebar,
    rect: { left: 20, top: 44, right: 250, bottom: 74, width: 230, height: 30 },
  });
  const styles = new Map([
    [sidebar, { overflow: "hidden", overflowX: "hidden", overflowY: "hidden", contain: "layout paint", getPropertyValue: () => "" }],
    [searchBox, { borderTopLeftRadius: "999px", borderRadius: "999px", getPropertyValue: () => "" }],
  ]);
  const portals = [];
  const doc = {
    activeElement: searchBox,
    body: {
      appendChild: (node) => portals.push(node),
    },
    createElement: (tag) => {
      const node = {
        tagName: tag.toUpperCase(),
        className: "",
        attrs: {},
        removed: false,
        style: {
          props: {},
          setProperty(k, v) { this.props[k] = v; },
        },
        setAttribute(k, v) { this.attrs[k] = v; },
        remove() { this.removed = true; },
      };
      return node;
    },
  };
  const win = {
    document: doc,
    matchMedia: () => ({ matches: false }),
    getComputedStyle: (el) => styles.get(el) || { getPropertyValue: () => "" },
  };

  assert.equal(hasClippingAncestorForFocusCue(searchBox, win), true);
  const ok = triggerShortcutFocusCue(searchBox, {
    win,
    doc,
    overlay: "auto",
    requestAnimationFrameFn: () => 1,
    cancelAnimationFrameFn: () => {},
  });
  assert.equal(ok, true);
  assert.equal(searchBox.dataset.focusCueRing, "portal");
  assert.equal(portals.length, 1);
  assert.equal(portals[0].className, SHORTCUT_FOCUS_CUE_PORTAL_CLASS);
  assert.equal(portals[0].style.left, "20px");
  assert.equal(portals[0].style.top, "44px");
  assert.equal(portals[0].style.width, "230px");
  assert.equal(portals[0].style.height, "30px");

  clearShortcutFocusCue(searchBox);
  assert.equal(portals[0].removed, true);
  assert.equal(searchBox.dataset.focusCueRing, undefined);
});

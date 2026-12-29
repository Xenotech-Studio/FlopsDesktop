import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";

import { readFileSync } from "node:fs";
import {
  KEYBOARD_REPEAT_DELAY_MS,
  KEYBOARD_REPEAT_INTERVAL_MS,
  PREVIEW_CANCEL_EVENT,
  consumeActiveTabPreviewEscape,
  createConversationTabPreview,
  extractHeldModifiersForBinding,
  hasActiveTabPreviewSession,
} from "../src/lib/commandWheelTabPreview.mjs";
import {
  actions,
  canonical,
  createDispatcher,
  defaultBindingFor,
  eventBinding,
} from "../main/shortcuts.mjs";
import { mountBrowserNavigationKeys } from "../src/shortcuts/browserNavigationKeys.js";

function makeFixture({ activeKey = "A", keys = ["A", "B", "C"], mac = true, bindings = null } = {}) {
  const dom = new JSDOM(`<!doctype html>
    <div id="root" class="chat-tab-layout">
      <div class="conversation-tabs">
        ${keys.map((k) => `<button class="conversation-tab${k === activeKey ? " is-active" : ""}" data-tab-id="${k}">${k}</button>`).join("")}
      </div>
      <div id="chat-body" class="chat-body-main"><div id="msg">hello</div></div>
    </div>
  `);
  const { window } = dom;
  const { document, KeyboardEvent, WheelEvent, Event } = window;
  const root = document.getElementById("root");
  const msg = document.getElementById("msg");

  const activeBindings = bindings || {
    "chat.tab.previous": "Nav+ArrowLeft",
    "chat.tab.next": "Nav+ArrowRight",
  };
  let currentActive = activeKey;
  let items = keys.map((key) => ({ key }));
  const previews = [];
  const commits = [];
  let highlightedEl = null;

  const isStepEvent = (event) => {
    const raw = eventBinding(event, mac);
    if (!raw) return false;
    const stroke = canonical(raw, mac);
    return ["chat.tab.previous", "chat.tab.next"].some((id) => {
      const b = activeBindings[id];
      if (!b || b.trim().split(/\s+/).length !== 1) return false;
      try {
        return canonical(b, mac) === stroke;
      } catch {
        return false;
      }
    });
  };

  const ctrl = createConversationTabPreview({
    view: window,
    mac,
    enableWheel: mac,
    read: () => ({ activeKey: currentActive, items: [...items], root }),
    isStepEvent,
    preview: (item) => {
      previews.push(item?.key ?? null);
      highlightedEl?.removeAttribute("data-trackpad-preview");
      highlightedEl = item
        ? document.querySelector(`.conversation-tabs [data-tab-id="${item.key}"]`)
        : null;
      if (highlightedEl) highlightedEl.setAttribute("data-trackpad-preview", "");
    },
    commit: (item) => {
      commits.push(item.key);
      currentActive = item.key;
      document.querySelectorAll(".conversation-tab").forEach((el) => {
        el.classList.toggle("is-active", el.getAttribute("data-tab-id") === item.key);
      });
    },
  });

  return {
    window,
    document,
    msg,
    ctrl,
    previews,
    commits,
    activeBindings,
    getActive: () => currentActive,
    setActive: (k) => { currentActive = k; },
    setItems: (next) => { items = next.map((key) => ({ key })); },
    highlighted: () => document.querySelector("[data-trackpad-preview]")?.getAttribute("data-tab-id") ?? null,
    dispatchKey(type, init) {
      const e = new KeyboardEvent(type, { bubbles: true, cancelable: true, ...init });
      window.dispatchEvent(e);
      return e;
    },
    step(delta, init, actionId = delta < 0 ? "chat.tab.previous" : "chat.tab.next") {
      const e = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
      window.dispatchEvent(e);
      return ctrl.stepByKeyboard(delta, e, { binding: activeBindings[actionId] });
    },
    wheel(init = {}) {
      const e = new WheelEvent("wheel", { bubbles: true, cancelable: true, metaKey: true, ...init });
      msg.dispatchEvent(e);
      return e;
    },
    blur() { window.dispatchEvent(new Event("blur")); },
    dispose() { ctrl.dispose(); },
  };
}

test("extractHeldModifiersForBinding handles defaults, custom modifiers, modifierless keys, and chords", () => {
  assert.deepEqual(extractHeldModifiersForBinding("Nav+ArrowRight", { metaKey: true }, true), ["Meta"]);
  assert.deepEqual(extractHeldModifiersForBinding("Nav+ArrowRight", { altKey: true }, false), ["Alt"]);
  assert.deepEqual(extractHeldModifiersForBinding("Ctrl+Shift+[", { ctrlKey: true, shiftKey: true }, true), ["Ctrl", "Shift"]);
  assert.deepEqual(extractHeldModifiersForBinding("Mod+]", { ctrlKey: true }, false), ["Ctrl"]);
  assert.equal(extractHeldModifiersForBinding("F7", {}, true), null);
  assert.equal(extractHeldModifiersForBinding("Mod+K Mod+ArrowRight", { metaKey: true }, true), null);
  assert.equal(extractHeldModifiersForBinding("Nav+ArrowRight", { metaKey: false }, true), null);
  assert.equal(extractHeldModifiersForBinding("Nav+ArrowRight", null, true), null);
});

for (const mac of [true, false]) {
  test(`${mac ? "macOS Command+Arrows" : "Windows/Linux Alt+Arrows"}: previews on press, highlights active on return, commits once on release`, () => {
    const f = makeFixture({ activeKey: "A", keys: ["A", "B", "C"], mac });
    const modInit = mac ? { metaKey: true, altKey: false } : { metaKey: false, altKey: true };
    const modKey = mac ? "Meta" : "Alt";

    // Press right twice: A -> B -> C (no commit yet)
    f.dispatchKey("keydown", { key: modKey, ...modInit });
    assert.equal(f.step(1, { key: "ArrowRight", code: "ArrowRight", ...modInit }).handled, true);
    assert.equal(f.highlighted(), "B");
    assert.deepEqual(f.commits, []);

    assert.equal(f.step(1, { key: "ArrowRight", code: "ArrowRight", ...modInit }).handled, true);
    assert.equal(f.highlighted(), "C");
    assert.deepEqual(f.commits, []);

    // Arrow keyup while modifier stays held must NOT commit
    f.dispatchKey("keyup", { key: "ArrowRight", code: "ArrowRight", ...modInit });
    assert.equal(f.highlighted(), "C");
    assert.deepEqual(f.commits, []);

    // Long-press repeat on ArrowRight keeps session alive and prevents default without over-stepping
    const repEv = f.dispatchKey("keydown", { key: "ArrowRight", code: "ArrowRight", repeat: true, ...modInit });
    assert.equal(repEv.defaultPrevented, true);
    assert.equal(f.highlighted(), "C");

    // Step back twice: C -> B -> A (active tab A MUST also highlight!)
    f.step(-1, { key: "ArrowLeft", code: "ArrowLeft", ...modInit });
    assert.equal(f.highlighted(), "B");
    f.step(-1, { key: "ArrowLeft", code: "ArrowLeft", ...modInit });
    assert.equal(f.highlighted(), "A");

    // Release modifier while back on active tab A -> clears highlight, NO commit
    f.dispatchKey("keyup", { key: modKey, metaKey: false, altKey: false });
    assert.equal(f.highlighted(), null);
    assert.deepEqual(f.commits, []);
    assert.equal(f.getActive(), "A");

    // Step A -> B -> C and release modifier -> single commit C
    f.step(1, { key: "ArrowRight", code: "ArrowRight", ...modInit });
    f.step(1, { key: "ArrowRight", code: "ArrowRight", ...modInit });
    assert.deepEqual(f.commits, []);
    f.dispatchKey("keyup", { key: modKey, metaKey: false, altKey: false });
    assert.equal(f.highlighted(), null);
    assert.deepEqual(f.commits, ["C"]);
    assert.equal(f.getActive(), "C");

    // Non-mac platform must NOT attach wheel listener
    if (!mac) {
      const w = f.wheel({ deltaY: 120, metaKey: true });
      assert.equal(w.defaultPrevented, false);
    }

    f.dispose();
  });
}

test("blur, Escape, extra modifier, other shortcuts, IME, and PREVIEW_CANCEL_EVENT cancel without committing", () => {
  const cases = [
    ["blur", (f) => f.blur()],
    ["Escape", (f) => {
      const e = f.dispatchKey("keydown", { key: "Escape", code: "Escape" });
      assert.equal(e.defaultPrevented, true);
    }],
    ["Command+2", (f) => f.dispatchKey("keydown", { key: "2", code: "Digit2", metaKey: true })],
    ["Command+T", (f) => f.dispatchKey("keydown", { key: "t", code: "KeyT", metaKey: true })],
    ["Shift added", (f) => f.dispatchKey("keydown", { key: "Shift", code: "ShiftLeft", metaKey: true, shiftKey: true })],
    ["IME composing", (f) => f.dispatchKey("keydown", { key: "Process", keyCode: 229, isComposing: true, metaKey: true })],
    ["CoBrowser blur cancel event", (f) => f.window.dispatchEvent(new f.window.Event(PREVIEW_CANCEL_EVENT))],
  ];

  for (const [label, triggerCancel] of cases) {
    const f = makeFixture({ activeKey: "A", keys: ["A", "B", "C"], mac: true });
    f.step(1, { key: "ArrowRight", code: "ArrowRight", metaKey: true });
    assert.equal(f.highlighted(), "B", label);
    triggerCancel(f);
    assert.equal(f.highlighted(), null, `${label} must clear highlight`);
    f.dispatchKey("keyup", { key: "Meta", metaKey: false });
    assert.deepEqual(f.commits, [], `${label} must not commit`);
    f.dispose();
  }
});

test("custom single-stroke modifier binding commits on release; modifierless & two-stroke fall back to immediate switch", () => {
  // Custom Ctrl+Shift+[ / ]
  const f = makeFixture({
    activeKey: "A",
    keys: ["A", "B", "C"],
    mac: true,
    bindings: { "chat.tab.previous": "Ctrl+Shift+[", "chat.tab.next": "Ctrl+Shift+]" },
  });
  const res = f.step(1, { key: "]", code: "BracketRight", ctrlKey: true, shiftKey: true });
  assert.equal(res.handled, true);
  assert.equal(f.highlighted(), "B");
  assert.deepEqual(f.commits, []);
  f.dispatchKey("keyup", { key: "Control", ctrlKey: false, shiftKey: true });
  assert.deepEqual(f.commits, ["B"]);
  f.dispose();

  // Modifierless F7 -> fallbackImmediate
  const f2 = makeFixture({
    activeKey: "A",
    keys: ["A", "B", "C"],
    mac: true,
    bindings: { "chat.tab.previous": "F7", "chat.tab.next": "F8" },
  });
  const res2 = f2.step(1, { key: "F8", code: "F8" });
  assert.equal(res2.handled, false);
  assert.equal(res2.fallbackImmediate, true);
  assert.equal(f2.highlighted(), null);
  f2.dispose();
});

test("macOS Command+Arrow and Command+wheel share one unified preview session seamlessly", () => {
  const f = makeFixture({ activeKey: "A", keys: ["A", "B", "C"], mac: true });
  f.step(1, { key: "ArrowRight", code: "ArrowRight", metaKey: true });
  assert.equal(f.highlighted(), "B");
  assert.equal(f.wheel({ deltaY: 120, metaKey: true }).defaultPrevented, true);
  assert.equal(f.highlighted(), "C");
  f.step(-1, { key: "ArrowLeft", code: "ArrowLeft", metaKey: true });
  assert.equal(f.highlighted(), "B");
  f.dispatchKey("keyup", { key: "Meta", metaKey: false });
  assert.deepEqual(f.commits, ["B"]);
  f.dispose();
});

test("mountBrowserNavigationKeys emits PREVIEW_CANCEL_EVENT before synthetic blur-clear keyup Meta only", () => {
  const dom = new JSDOM("<!doctype html>");
  const origWindow = globalThis.window;
  const origEvent = globalThis.Event;
  const origKeyboardEvent = globalThis.KeyboardEvent;
  globalThis.window = dom.window;
  globalThis.Event = dom.window.Event;
  globalThis.KeyboardEvent = dom.window.KeyboardEvent;
  try {
    let listener = null;
    const events = [];
    dom.window.addEventListener(PREVIEW_CANCEL_EVENT, () => events.push("cancel"));
    dom.window.addEventListener("keyup", (e) => events.push(`keyup:${e.key}:${e.code}`));
    const unmount = mountBrowserNavigationKeys({
      onNavigationKey: (cb) => { listener = cb; return () => { listener = null; }; },
    });

    // Real Meta keyup from webpage preload (includes code + metaKey) -> must NOT cancel
    listener({ type: "keyup", key: "Meta", code: "MetaLeft", metaKey: false, repeat: false });
    assert.deepEqual(events, ["keyup:Meta:MetaLeft"]);

    // Synthetic blur clear from pageNavigationRelay (bare { type: 'keyup', key: 'Meta' }) -> cancels BEFORE keyup
    events.length = 0;
    listener({ type: "keyup", key: "Meta" });
    assert.deepEqual(events, ["cancel", "keyup:Meta:"]);
    unmount();
  } finally {
    globalThis.window = origWindow;
    globalThis.Event = origEvent;
    globalThis.KeyboardEvent = origKeyboardEvent;
  }
});

test("same-window capture order: useShortcutHost dispatcher before preview onKeyDown preserves session via canonical(eventBinding) and self-event guard", () => {
  for (const mac of [true, false]) {
    const dom = new JSDOM(`<!doctype html><div id="root"><button data-tab-id="A"></button><button data-tab-id="B"></button><button data-tab-id="C"></button></div>`);
    const root = dom.window.document.getElementById("root");
    const getBinding = (id) => defaultBindingFor(actions.find((a) => a.id === id), mac);
    const d = createDispatcher({ mac, getBinding });
    const releaseScope = d.pushScope("chat");

    // Mount dispatcher capture listener FIRST on window (exact production order: index.js -> ChatTab.jsx)
    const onHostKey = (e) => d.dispatch(e);
    dom.window.addEventListener("keydown", onHostKey, true);

    let activeKey = "A";
    let highlighted = null;
    const commits = [];
    const preview = createConversationTabPreview({
      view: dom.window,
      mac,
      enableWheel: mac,
      read: () => ({ activeKey, items: [{ key: "A" }, { key: "B" }, { key: "C" }], root }),
      preview: (item) => { highlighted = item?.key ?? null; },
      commit: (item) => { commits.push(item.key); activeKey = item.key; },
      isStepEvent: (event) => {
        const raw = eventBinding(event, mac);
        if (!raw) return false;
        const got = canonical(raw, mac);
        return ["chat.tab.previous", "chat.tab.next"].some((id) => {
          const b = canonical(getBinding(id), mac);
          return b && !b.includes(" ") && b === got;
        });
      },
    });
    const unregPrev = d.register("chat.tab.previous", (e) => preview.stepByKeyboard(-1, e, { binding: getBinding("chat.tab.previous") }));
    const unregNext = d.register("chat.tab.next", (e) => preview.stepByKeyboard(1, e, { binding: getBinding("chat.tab.next") }));

    const modInit = mac ? { metaKey: true } : { altKey: true };
    const modKey = mac ? "Meta" : "Alt";

    // Press Nav+ArrowRight twice, then Nav+ArrowLeft once (same-window capture listener #2 must NOT cancel!)
    dom.window.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "ArrowRight", code: "ArrowRight", bubbles: true, cancelable: true, ...modInit }));
    assert.equal(highlighted, "B", `mac=${mac}: first ArrowRight must keep B highlighted (not self-cancel)`);
    assert.deepEqual(commits, []);

    // Repeat event must keep preview alive without cancelling or over-stepping
    const repEv = new dom.window.KeyboardEvent("keydown", { key: "ArrowRight", code: "ArrowRight", repeat: true, bubbles: true, cancelable: true, ...modInit });
    dom.window.dispatchEvent(repEv);
    assert.equal(repEv.defaultPrevented, true, `mac=${mac}: repeat ArrowRight must be prevented`);
    assert.equal(highlighted, "B", `mac=${mac}: repeat ArrowRight must not cancel or over-step`);

    dom.window.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "ArrowRight", code: "ArrowRight", bubbles: true, cancelable: true, ...modInit }));
    assert.equal(highlighted, "C");
    dom.window.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "ArrowLeft", code: "ArrowLeft", bubbles: true, cancelable: true, ...modInit }));
    assert.equal(highlighted, "B");
    assert.deepEqual(commits, []);

    // Release modifier -> commits B once
    dom.window.dispatchEvent(new dom.window.KeyboardEvent("keyup", { key: modKey, code: `${modKey}Left`, bubbles: true, cancelable: true }));
    assert.deepEqual(commits, ["B"]);
    assert.equal(highlighted, null);

    unregPrev();
    unregNext();
    preview.dispose();
    dom.window.removeEventListener("keydown", onHostKey, true);
    releaseScope();
  }
});

test("Enter confirms active preview immediately (keyboard & wheel), prevents double-commit on release, allows fresh session while held, and never hijacks idle/IME Enter", () => {
  const f = makeFixture({ activeKey: "A", keys: ["A", "B", "C"], mac: true });
  let bubbleEnters = 0;
  f.window.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.defaultPrevented) bubbleEnters += 1;
  });

  // Idle (no preview active) -> Enter must NOT be intercepted
  const idleEnter = f.dispatchKey("keydown", { key: "Enter", code: "Enter", metaKey: true });
  assert.equal(idleEnter.defaultPrevented, false);
  assert.equal(bubbleEnters, 1);

  // Active keyboard preview (A -> B) -> Enter commits B immediately & blocks composer/editor bubble
  f.step(1, { key: "ArrowRight", code: "ArrowRight", metaKey: true });
  assert.equal(f.highlighted(), "B");
  const confirmEnter = f.dispatchKey("keydown", { key: "Enter", code: "Enter", metaKey: true });
  assert.equal(confirmEnter.defaultPrevented, true);
  assert.equal(bubbleEnters, 1, "confirm Enter must not leak to composer/editor");
  assert.deepEqual(f.commits, ["B"]);
  assert.equal(f.highlighted(), null);

  // Still holding Command -> stepping again opens a fresh preview session from new active tab B -> C
  f.step(1, { key: "ArrowRight", code: "ArrowRight", metaKey: true });
  assert.equal(f.highlighted(), "C");
  // Confirm via Enter again on C -> commits C immediately
  const confirmEnter2 = f.dispatchKey("keydown", { key: "Enter", code: "Enter", metaKey: true });
  assert.equal(confirmEnter2.defaultPrevented, true);
  assert.deepEqual(f.commits, ["B", "C"]);
  // Releasing Command after Enter confirm MUST NOT double-commit
  f.dispatchKey("keyup", { key: "Meta", metaKey: false });
  assert.deepEqual(f.commits, ["B", "C"]);

  // Shared Command+wheel preview -> Enter confirms immediately too, release does not double-commit
  assert.equal(f.wheel({ deltaY: -120, metaKey: true }).defaultPrevented, true);
  assert.equal(f.highlighted(), "B");
  const wheelEnter = f.dispatchKey("keydown", { key: "Enter", code: "Enter", metaKey: true });
  assert.equal(wheelEnter.defaultPrevented, true);
  assert.deepEqual(f.commits, ["B", "C", "B"]);
  f.dispatchKey("keyup", { key: "Meta", metaKey: false });
  assert.deepEqual(f.commits, ["B", "C", "B"]);

  // IME Enter during preview -> cancels preview WITHOUT preventing default (IME owns Enter)
  f.step(1, { key: "ArrowRight", code: "ArrowRight", metaKey: true });
  assert.equal(f.highlighted(), "C");
  const imeEnter = f.dispatchKey("keydown", { key: "Enter", code: "Enter", metaKey: true, isComposing: true });
  assert.equal(imeEnter.defaultPrevented, false);
  assert.equal(f.highlighted(), null);
  assert.deepEqual(f.commits, ["B", "C", "B"]);

  // Unrelated extra modifier (Ctrl+Enter during Meta-only preview) -> cancels without hijacking
  f.step(1, { key: "ArrowRight", code: "ArrowRight", metaKey: true });
  assert.equal(f.highlighted(), "C");
  const ctrlEnter = f.dispatchKey("keydown", { key: "Enter", code: "Enter", metaKey: true, ctrlKey: true });
  assert.equal(ctrlEnter.defaultPrevented, false);
  assert.equal(f.highlighted(), null);
  assert.deepEqual(f.commits, ["B", "C", "B"]);

  f.dispose();
});

test("Escape while holding preview modifier cancels preview and consumes event (blocking Command+Escape Settings and sidebar Esc), while idle Escape stays untouched", () => {
  const f = makeFixture({ activeKey: "A", keys: ["A", "B", "C"], mac: true });
  let bubbleEsc = 0;
  f.window.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !e.defaultPrevented) bubbleEsc += 1;
  });

  // Idle Escape -> NOT consumed
  assert.equal(hasActiveTabPreviewSession(), false);
  const idleEsc = f.dispatchKey("keydown", { key: "Escape", code: "Escape" });
  assert.equal(idleEsc.defaultPrevented, false);
  assert.equal(bubbleEsc, 1);

  // Active keyboard preview -> Command+Escape cancels & consumes before dispatcher/sidebar
  f.step(1, { key: "ArrowRight", code: "ArrowRight", metaKey: true });
  assert.equal(hasActiveTabPreviewSession(), true);
  assert.equal(f.highlighted(), "B");
  const cmdEsc = new f.window.KeyboardEvent("keydown", { key: "Escape", code: "Escape", metaKey: true, bubbles: true, cancelable: true });
  assert.equal(consumeActiveTabPreviewEscape(cmdEsc), true);
  assert.equal(cmdEsc.defaultPrevented, true);
  assert.equal(hasActiveTabPreviewSession(), false);
  assert.equal(f.highlighted(), null);
  // Releasing Meta afterwards must NOT commit
  f.dispatchKey("keyup", { key: "Meta", metaKey: false });
  assert.deepEqual(f.commits, []);
  assert.equal(bubbleEsc, 1);

  // Active Command+wheel preview -> Escape cancels & consumes cleanly
  assert.equal(f.wheel({ deltaY: 120, metaKey: true }).defaultPrevented, true);
  assert.equal(f.highlighted(), "B");
  const wheelEsc = f.dispatchKey("keydown", { key: "Escape", code: "Escape", metaKey: true });
  assert.equal(wheelEsc.defaultPrevented, true);
  assert.equal(f.highlighted(), null);
  f.dispatchKey("keyup", { key: "Meta", metaKey: false });
  assert.deepEqual(f.commits, []);
  assert.equal(bubbleEsc, 1);

  f.dispose();
});

function createFakeClock() {
  let now = 0;
  let nextId = 1;
  let maxConcurrentTimers = 0;
  const timers = new Map();

  const trackMax = () => {
    if (timers.size > maxConcurrentTimers) maxConcurrentTimers = timers.size;
  };

  return {
    get now() { return now; },
    get activeCount() { return timers.size; },
    get maxConcurrentTimers() { return maxConcurrentTimers; },
    setTimeout(fn, ms) {
      const id = nextId++;
      timers.set(id, { fn, at: now + Math.max(0, ms), interval: null });
      trackMax();
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    setInterval(fn, ms) {
      const id = nextId++;
      const step = Math.max(1, ms);
      timers.set(id, { fn, at: now + step, interval: step });
      trackMax();
      return id;
    },
    clearInterval(id) {
      timers.delete(id);
    },
    advance(ms) {
      const target = now + ms;
      while (true) {
        let earliestId = null;
        let earliest = null;
        for (const [id, entry] of timers.entries()) {
          if (entry.at <= target && (!earliest || entry.at < earliest.at || (entry.at === earliest.at && id < earliestId))) {
            earliestId = id;
            earliest = entry;
          }
        }
        if (!earliest) break;
        now = earliest.at;
        if (earliest.interval === null) {
          timers.delete(earliestId);
        } else {
          earliest.at += earliest.interval;
        }
        earliest.fn();
      }
      now = target;
    },
  };
}

function makeRepeatFixture({
  activeKey = "A",
  keys = ["A", "B", "C", "D", "E", "F", "G"],
  mac = true,
  bindings = null,
  enableKeyboardRepeat = true,
  repeatDelayMs = KEYBOARD_REPEAT_DELAY_MS,
  repeatIntervalMs = KEYBOARD_REPEAT_INTERVAL_MS,
} = {}) {
  const clock = createFakeClock();
  const dom = new JSDOM(`<!doctype html>
    <div id="root" class="chat-tab-layout">
      <div class="conversation-tabs">
        ${keys.map((k) => `<button class="conversation-tab${k === activeKey ? " is-active" : ""}" data-tab-id="${k}">${k}</button>`).join("")}
      </div>
      <div id="chat-body" class="chat-body-main"><div id="msg">hello</div></div>
    </div>
  `);
  const { window } = dom;
  const { document, KeyboardEvent, WheelEvent, Event } = window;
  const root = document.getElementById("root");
  const msg = document.getElementById("msg");

  const activeBindings = bindings || {
    "chat.tab.previous": "Nav+ArrowLeft",
    "chat.tab.next": "Nav+ArrowRight",
  };
  let currentActive = activeKey;
  let items = keys.map((key) => ({ key }));
  let blocked = false;
  const previews = [];
  const commits = [];
  let highlightedEl = null;

  const isStepEvent = (event) => {
    const raw = eventBinding(event, mac);
    if (!raw) return false;
    const stroke = canonical(raw, mac);
    return ["chat.tab.previous", "chat.tab.next"].some((id) => {
      const b = activeBindings[id];
      if (!b || b.trim().split(/\s+/).length !== 1) return false;
      try {
        return canonical(b, mac) === stroke;
      } catch {
        return false;
      }
    });
  };

  const ctrl = createConversationTabPreview({
    view: window,
    mac,
    enableWheel: mac,
    enableKeyboardRepeat,
    repeatDelayMs,
    repeatIntervalMs,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    setInterval: clock.setInterval,
    clearInterval: clock.clearInterval,
    read: () => (blocked ? null : { activeKey: currentActive, items: [...items], root }),
    isStepEvent,
    preview: (item) => {
      previews.push(item?.key ?? null);
      highlightedEl?.removeAttribute("data-trackpad-preview");
      highlightedEl = item
        ? document.querySelector(`.conversation-tabs [data-tab-id="${item.key}"]`)
        : null;
      if (highlightedEl) highlightedEl.setAttribute("data-trackpad-preview", "");
    },
    commit: (item) => {
      commits.push(item.key);
      currentActive = item.key;
    },
  });

  return {
    clock,
    window,
    document,
    msg,
    ctrl,
    previews,
    commits,
    getActive: () => currentActive,
    setActive: (k) => { currentActive = k; },
    setItems: (next) => { items = next.map((key) => ({ key })); },
    setBlocked: (v) => { blocked = v; },
    highlighted: () => document.querySelector("[data-trackpad-preview]")?.getAttribute("data-tab-id") ?? null,
    dispatchKey(type, init) {
      const e = new KeyboardEvent(type, { bubbles: true, cancelable: true, ...init });
      window.dispatchEvent(e);
      return e;
    },
    step(delta, init, actionId = delta < 0 ? "chat.tab.previous" : "chat.tab.next") {
      const e = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
      window.dispatchEvent(e);
      return ctrl.stepByKeyboard(delta, e, { binding: activeBindings[actionId] });
    },
    wheel(init = {}) {
      const e = new WheelEvent("wheel", { bubbles: true, cancelable: true, metaKey: true, ...init });
      msg.dispatchEvent(e);
      return e;
    },
    blur() { window.dispatchEvent(new Event("blur")); },
    dispose() { ctrl.dispose(); },
  };
}

for (const scenario of [
  { label: "macOS default Command+Arrows", mac: true, bindings: null, modInit: { metaKey: true }, modKey: "Meta", prev: { key: "ArrowLeft", code: "ArrowLeft" }, next: { key: "ArrowRight", code: "ArrowRight" } },
  { label: "Windows default Alt+Arrows", mac: false, bindings: null, modInit: { altKey: true }, modKey: "Alt", prev: { key: "ArrowLeft", code: "ArrowLeft" }, next: { key: "ArrowRight", code: "ArrowRight" } },
  { label: "Windows custom Mod(Ctrl)+Arrows", mac: false, bindings: { "chat.tab.previous": "Mod+ArrowLeft", "chat.tab.next": "Mod+ArrowRight" }, modInit: { ctrlKey: true }, modKey: "Control", prev: { key: "ArrowLeft", code: "ArrowLeft" }, next: { key: "ArrowRight", code: "ArrowRight" } },
  { label: "Custom Ctrl+Shift+[ / ]", mac: true, bindings: { "chat.tab.previous": "Ctrl+Shift+[", "chat.tab.next": "Ctrl+Shift+]" }, modInit: { ctrlKey: true, shiftKey: true }, modKey: "Control", prev: { key: "{", code: "BracketLeft" }, next: { key: "}", code: "BracketRight" } },
]) {
  test(`hold-repeat (${scenario.label}): quick tap moves 1, pre-delay release cancels, long hold steps at fixed cadence, keyup stops immediately, release commits once`, () => {
    const f = makeRepeatFixture({
      activeKey: "A",
      keys: ["A", "B", "C", "D", "E", "F", "G"],
      mac: scenario.mac,
      bindings: scenario.bindings,
    });

    // 1. Quick tap & release BEFORE startup delay -> moves exactly 1 tab (A -> B), no further steps
    f.step(1, { ...scenario.next, ...scenario.modInit });
    assert.equal(f.highlighted(), "B");
    assert.equal(f.clock.activeCount, 1);
    f.clock.advance(KEYBOARD_REPEAT_DELAY_MS - 1);
    assert.equal(f.highlighted(), "B", "must not repeat before startup delay");
    f.dispatchKey("keyup", { ...scenario.next, ...scenario.modInit });
    assert.equal(f.clock.activeCount, 0, "step keyup before delay must clear timer immediately");
    f.clock.advance(2000);
    assert.equal(f.highlighted(), "B", "no steps after pre-delay release");
    assert.deepEqual(f.commits, []);

    // Release modifier -> commits B once
    f.dispatchKey("keyup", { key: scenario.modKey, metaKey: false, altKey: false, ctrlKey: false, shiftKey: false });
    assert.deepEqual(f.commits, ["B"]);
    assert.equal(f.getActive(), "B");
    assert.equal(f.highlighted(), null);

    // 2. Long hold past delay -> fixed cadence B -> C (initial), D (delay), E (+interval), F (+interval)
    f.step(1, { ...scenario.next, ...scenario.modInit });
    assert.equal(f.highlighted(), "C");
    // OS key-repeat events during hold must be suppressed and must NOT double-trigger or create extra timers
    for (let i = 0; i < 4; i++) {
      const rep = f.dispatchKey("keydown", { ...scenario.next, ...scenario.modInit, repeat: true });
      assert.equal(rep.defaultPrevented, true);
    }
    const directRep = f.ctrl.stepByKeyboard(1, new f.window.KeyboardEvent("keydown", { ...scenario.next, ...scenario.modInit, repeat: true, cancelable: true }), { binding: scenario.bindings?.["chat.tab.next"] || "Nav+ArrowRight" });
    assert.equal(directRep.handled, true);
    assert.equal(f.highlighted(), "C", "OS repeat must never over-step");
    assert.equal(f.clock.maxConcurrentTimers, 1, "must never schedule multiple concurrent timers");

    f.clock.advance(KEYBOARD_REPEAT_DELAY_MS);
    assert.equal(f.highlighted(), "D", "first repeat step at startup delay");
    assert.equal(f.clock.maxConcurrentTimers, 1);

    // More OS repeat events mid-interval must not double-trigger
    f.dispatchKey("keydown", { ...scenario.next, ...scenario.modInit, repeat: true });
    assert.equal(f.highlighted(), "D");

    f.clock.advance(KEYBOARD_REPEAT_INTERVAL_MS);
    assert.equal(f.highlighted(), "E");
    f.clock.advance(KEYBOARD_REPEAT_INTERVAL_MS);
    assert.equal(f.highlighted(), "F");
    assert.deepEqual(f.commits, ["B"], "no commit while modifier remains held");

    // Release step key -> stops immediately on F while keeping preview highlight
    f.dispatchKey("keyup", { ...scenario.next, ...scenario.modInit });
    assert.equal(f.clock.activeCount, 0);
    f.clock.advance(1000);
    assert.equal(f.highlighted(), "F", "must stay on F after arrow keyup");

    // Release modifier -> commits F once
    f.dispatchKey("keyup", { key: scenario.modKey, metaKey: false, altKey: false, ctrlKey: false, shiftKey: false });
    assert.deepEqual(f.commits, ["B", "F"]);
    assert.equal(f.getActive(), "F");
    assert.equal(f.highlighted(), null);
    assert.equal(f.clock.activeCount, 0);
    assert.equal(f.clock.maxConcurrentTimers, 1);

    // 3. Long hold left (prev) back toward A
    f.step(-1, { ...scenario.prev, ...scenario.modInit });
    assert.equal(f.highlighted(), "E");
    f.clock.advance(KEYBOARD_REPEAT_DELAY_MS + KEYBOARD_REPEAT_INTERVAL_MS);
    assert.equal(f.highlighted(), "C");
    // Release modifier BEFORE releasing arrow key -> stops timers immediately and commits C once
    f.dispatchKey("keyup", { key: scenario.modKey, metaKey: false, altKey: false, ctrlKey: false, shiftKey: false });
    assert.equal(f.clock.activeCount, 0);
    assert.deepEqual(f.commits, ["B", "F", "C"]);
    f.clock.advance(1000);
    assert.deepEqual(f.commits, ["B", "F", "C"]);

    f.dispose();
  });
}

test("hold-repeat boundary behavior: clamps at edges, stops timer automatically, and does not spam preview", () => {
  const f = makeRepeatFixture({ activeKey: "B", keys: ["A", "B", "C", "D"], mac: true });
  // Hold right: B -> C (tap) -> D (delay) -> stops automatically at right edge
  f.step(1, { key: "ArrowRight", code: "ArrowRight", metaKey: true });
  assert.equal(f.highlighted(), "C");
  f.clock.advance(KEYBOARD_REPEAT_DELAY_MS);
  assert.equal(f.highlighted(), "D");
  assert.equal(f.clock.activeCount, 0, "timer must stop immediately upon reaching right edge");
  const previewsAtEdge = f.previews.length;
  f.clock.advance(1000);
  assert.equal(f.highlighted(), "D");
  assert.equal(f.previews.length, previewsAtEdge, "must not spam preview at boundary");
  f.dispatchKey("keyup", { key: "ArrowRight", code: "ArrowRight", metaKey: true });

  // Pressing right again at right edge highlights D without starting a background timer
  f.step(1, { key: "ArrowRight", code: "ArrowRight", metaKey: true });
  assert.equal(f.highlighted(), "D");
  assert.equal(f.clock.activeCount, 0);

  // Hold left from D -> C -> B -> A -> stops automatically at left edge
  f.step(-1, { key: "ArrowLeft", code: "ArrowLeft", metaKey: true });
  assert.equal(f.highlighted(), "C");
  f.clock.advance(KEYBOARD_REPEAT_DELAY_MS + KEYBOARD_REPEAT_INTERVAL_MS * 5);
  assert.equal(f.highlighted(), "A");
  assert.equal(f.clock.activeCount, 0, "timer must stop immediately upon reaching left edge");
  f.dispatchKey("keyup", { key: "Meta", metaKey: false });
  assert.deepEqual(f.commits, ["A"]);
  f.dispose();
});

test("holding both directions simultaneously stays stable without jitter or snap-back", () => {
  const f = makeRepeatFixture({ activeKey: "C", keys: ["A", "B", "C", "D", "E", "F"], mac: true });

  // Hold ArrowRight: C -> D (initial), E (after delay)
  f.step(1, { key: "ArrowRight", code: "ArrowRight", metaKey: true });
  assert.equal(f.highlighted(), "D");
  f.clock.advance(KEYBOARD_REPEAT_DELAY_MS);
  assert.equal(f.highlighted(), "E");

  // While ArrowRight is still held, press & hold ArrowLeft -> immediately steps E -> D, switches direction cleanly
  f.step(-1, { key: "ArrowLeft", code: "ArrowLeft", metaKey: true });
  assert.equal(f.highlighted(), "D");
  assert.equal(f.clock.activeCount, 1);

  // Interleaved OS repeats from BOTH keys must not oscillate or double-step
  f.dispatchKey("keydown", { key: "ArrowRight", code: "ArrowRight", metaKey: true, repeat: true });
  f.dispatchKey("keydown", { key: "ArrowLeft", code: "ArrowLeft", metaKey: true, repeat: true });
  assert.equal(f.highlighted(), "D");

  // Releasing older ArrowRight while still holding ArrowLeft keeps ArrowLeft smoothly running
  f.dispatchKey("keyup", { key: "ArrowRight", code: "ArrowRight", metaKey: true });
  assert.equal(f.clock.activeCount, 1);
  f.clock.advance(KEYBOARD_REPEAT_DELAY_MS);
  assert.equal(f.highlighted(), "C");
  f.clock.advance(KEYBOARD_REPEAT_INTERVAL_MS);
  assert.equal(f.highlighted(), "B");

  // Now press ArrowRight again while holding ArrowLeft (now ArrowRight is active: B -> C)
  f.step(1, { key: "ArrowRight", code: "ArrowRight", metaKey: true });
  assert.equal(f.highlighted(), "C");
  // Release active ArrowRight while ArrowLeft is still held -> stops immediately (no snap-back left!)
  f.dispatchKey("keyup", { key: "ArrowRight", code: "ArrowRight", metaKey: true });
  assert.equal(f.clock.activeCount, 0);
  f.clock.advance(1000);
  assert.equal(f.highlighted(), "C", "releasing active direction must stop immediately without snapping back");

  // Releasing remaining ArrowLeft leaves session intact on C; releasing Meta returns to active C (no commit)
  f.dispatchKey("keyup", { key: "ArrowLeft", code: "ArrowLeft", metaKey: true });
  assert.equal(f.highlighted(), "C");
  f.dispatchKey("keyup", { key: "Meta", metaKey: false });
  assert.deepEqual(f.commits, []);
  f.dispose();
});

test("hold-repeat stops cleanly on blur, visibilitychange, pointerdown, Escape, Enter, extra modifier, modal block, tab mutation, wheel takeover, and dispose", () => {
  const cancelCases = [
    ["blur", (f) => f.blur()],
    ["visibilitychange", (f) => f.document.dispatchEvent(new f.window.Event("visibilitychange"))],
    ["pointerdown", (f) => f.document.dispatchEvent(new f.window.Event("pointerdown", { bubbles: true }))],
    ["PREVIEW_CANCEL_EVENT", (f) => f.window.dispatchEvent(new f.window.Event(PREVIEW_CANCEL_EVENT))],
    ["Escape", (f) => f.dispatchKey("keydown", { key: "Escape", code: "Escape", metaKey: true })],
    ["extra Shift modifier", (f) => f.dispatchKey("keydown", { key: "Shift", code: "ShiftLeft", metaKey: true, shiftKey: true })],
    ["unrelated Command+T", (f) => f.dispatchKey("keydown", { key: "t", code: "KeyT", metaKey: true })],
    ["IME composing", (f) => f.dispatchKey("keydown", { key: "Process", keyCode: 229, isComposing: true, metaKey: true })],
    ["dispose / unmount", (f) => f.dispose()],
  ];

  for (const [label, interrupt] of cancelCases) {
    const f = makeRepeatFixture({ activeKey: "A", keys: ["A", "B", "C", "D", "E"], mac: true });
    f.step(1, { key: "ArrowRight", code: "ArrowRight", metaKey: true });
    f.clock.advance(KEYBOARD_REPEAT_DELAY_MS);
    assert.equal(f.highlighted(), "C", label);
    assert.equal(f.clock.activeCount, 1, label);

    interrupt(f);
    assert.equal(f.clock.activeCount, 0, `${label} must clear timers immediately`);
    assert.equal(f.highlighted(), null, `${label} must clear highlight`);
    f.clock.advance(1000);
    assert.deepEqual(f.commits, [], `${label} must not commit`);
    f.dispose();
  }

  // Enter confirms once and clears active repeat timers
  {
    const f = makeRepeatFixture({ activeKey: "A", keys: ["A", "B", "C", "D", "E"], mac: true });
    f.step(1, { key: "ArrowRight", code: "ArrowRight", metaKey: true });
    f.clock.advance(KEYBOARD_REPEAT_DELAY_MS);
    assert.equal(f.highlighted(), "C");
    const enterEv = f.dispatchKey("keydown", { key: "Enter", code: "Enter", metaKey: true });
    assert.equal(enterEv.defaultPrevented, true);
    assert.equal(f.clock.activeCount, 0);
    assert.deepEqual(f.commits, ["C"]);
    f.clock.advance(1000);
    assert.deepEqual(f.commits, ["C"]);
    f.dispose();
  }

  // Mid-repeat modal block (read() returns null) or tab list mutation cancels cleanly on next tick
  for (const mutate of [
    (f) => f.setBlocked(true),
    (f) => f.setItems(["A", "B", "X"]),
    (f) => f.setActive("B"),
  ]) {
    const f = makeRepeatFixture({ activeKey: "A", keys: ["A", "B", "C", "D", "E"], mac: true });
    f.step(1, { key: "ArrowRight", code: "ArrowRight", metaKey: true });
    assert.equal(f.clock.activeCount, 1);
    mutate(f);
    f.clock.advance(KEYBOARD_REPEAT_DELAY_MS);
    assert.equal(f.clock.activeCount, 0);
    assert.equal(f.highlighted(), null);
    assert.deepEqual(f.commits, []);
    f.dispose();
  }

  // Command+wheel takeover during keyboard hold stops keyboard repeat timer while keeping preview session
  {
    const f = makeRepeatFixture({ activeKey: "A", keys: ["A", "B", "C", "D", "E"], mac: true });
    f.step(1, { key: "ArrowRight", code: "ArrowRight", metaKey: true });
    assert.equal(f.highlighted(), "B");
    assert.equal(f.clock.activeCount, 1);
    assert.equal(f.wheel({ deltaY: 120, metaKey: true }).defaultPrevented, true);
    assert.equal(f.highlighted(), "C");
    assert.equal(f.clock.activeCount, 0, "wheel takeover must stop keyboard repeat timer");
    f.clock.advance(1000);
    assert.equal(f.highlighted(), "C");
    f.dispatchKey("keyup", { key: "Meta", metaKey: false });
    assert.deepEqual(f.commits, ["C"]);
    f.dispose();
  }
});

test("workspace tab preview & legacy callers stay unaffected (enableKeyboardRepeat defaults to false), and native macOS arrow keyup relay is wired", () => {
  const f = makeRepeatFixture({
    activeKey: "A",
    keys: ["A", "B", "C", "D", "E"],
    mac: true,
    enableKeyboardRepeat: false,
  });
  f.step(1, { key: "ArrowRight", code: "ArrowRight", metaKey: true });
  assert.equal(f.highlighted(), "B");
  assert.equal(f.clock.activeCount, 0);
  f.clock.advance(2000);
  assert.equal(f.highlighted(), "B", "disabled keyboard repeat must never auto-step");
  f.dispose();

  const convHookSrc = readFileSync(new URL("../src/components/useCommandWheelTabPreview.js", import.meta.url), "utf8");
  const wsHookSrc = readFileSync(new URL("../src/components/useWorkspaceTabPreview.js", import.meta.url), "utf8");
  const nativeMonitorSrc = readFileSync(new URL("../native/mac-workspace-keys/workspace_key_monitor.mm", import.meta.url), "utf8");
  assert.match(convHookSrc, /enableKeyboardRepeat:\s*true/);
  assert.doesNotMatch(wsHookSrc, /enableKeyboardRepeat:\s*true/);
  assert.match(nativeMonitorSrc, /kVK_LeftArrow\s*\|\|\s*keyCode\s*==\s*kVK_RightArrow/);
});

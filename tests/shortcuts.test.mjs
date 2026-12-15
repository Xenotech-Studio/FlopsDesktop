import { test } from "node:test";
import assert from "node:assert/strict";
import {
  actions,
  canonical,
  eventBinding,
  formatBinding,
  reserved,
  validateOverrides,
  createDispatcher,
  conversationCollapseMutation,
  defaultBindingFor,
  isCommandBackquotePress,
  isCommandBackquoteRelease,
  isPlainEscapePress,
  isEscapeRelease,
  createSidebarShortcutController,
  isMacCatalogDrawerShortcut,
  isSidebarSearchFocused,
  mountSidebarFindShortcut,
  resolveSidebarFindAction,
} from "../main/shortcuts.mjs";

function event(binding, mac = false, input = false) {
  const parts = canonical(binding, mac).split("+"),
    key = parts.pop();
  return {
    key: key === "=" && parts.includes("Shift") ? "+"
      : parts.includes("Shift") ? key.toUpperCase() : key,
    code:
      key === "="
        ? "Equal"
        : key === "-"
          ? "Minus"
          : /^[1-9]$/.test(key)
            ? "Digit" + key
            : "",
    metaKey: parts.includes("Meta"),
    ctrlKey: parts.includes("Ctrl"),
    altKey: parts.includes("Alt"),
    shiftKey: parts.includes("Shift"),
    target: { closest: () => (input ? {} : null) },
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {},
  };
}
for (const mac of [false, true]) {
  test(`${mac ? "macOS" : "Windows"}: literal DOM keys match shifted bindings and layout plus keys`, () => {
    let hits = 0;
    const d = createDispatcher({ mac, getBinding: (id) => actions.find(a => a.id === id).defaultBinding });
    d.pushScope("chat");
    d.register("chat.tab.expand", () => hits++);
    for (const [key, code, shiftKey] of [
      ["+", "Equal", true], ["=", "Equal", true],
      ["+", "BracketRight", true], ["=", "Digit0", true],
      ["=", "BracketRight", true],
      ["+", "Digit1", true], ["=", "Digit1", true],
      ["+", "NumpadAdd", false], ["+", "BracketRight", false],
      ["+", "", true], ["=", "", true],
    ]) {
      const e = { ...event("Mod+Shift+=", mac), key, code, shiftKey };
      assert.equal(d.dispatch(e), !(mac && code === "Equal" && shiftKey), JSON.stringify({ key, code, shiftKey }));
    }
    assert.equal(hits, mac ? 9 : 11);
    assert.equal(d.dispatch({ ...event("Mod+=", mac), key: "=", code: "Equal" }), true);
    const letters = createDispatcher({ mac, getBinding: () => "Mod+Shift+F" });
    letters.pushScope("chat");
    letters.register("chat.tab.expand", () => hits++);
    for (const key of ["f", "F"])
      assert.equal(letters.dispatch({ ...event("Mod+Shift+F", mac), key, code: "KeyF" }), true);
    assert.equal(hits, mac ? 12 : 14);
    for (const [key, code, base] of [
      ["_", "Minus", "-"], ["?", "Slash", "/"], [":", "Semicolon", ";"],
      ["{", "BracketLeft", "["], ["!", "Digit1", "1"], [")", "Digit0", "0"],
    ]) {
      for (const physicalCode of [code, ""])
        assert.equal(canonical(eventBinding({ ...event("Mod+Shift+F", mac), key, code: physicalCode }, mac), mac),
          canonical(`Mod+Shift+${base}`, mac));
    }
  });
}
test("shortcut labels preserve Shift and use spaces between key names", () => {
  assert.equal(formatBinding("Mod+Shift+="), "Ctrl ⇧ =");
  assert.equal(formatBinding("Mod+-"), "Ctrl -");
  assert.equal(formatBinding("Mod+K Mod+Shift+F"), "Ctrl K Ctrl ⇧ F");
});
for (const mac of [false, true]) {
  test(`${mac ? "macOS" : "Windows"}: all actions support defaults, rebind, disable and reset`, () => {
    for (const action of actions) {
      // Workspace presentation shortcuts are handled in conversation capture.
      if (action.id.startsWith("workspace.presentation.")) continue;
      let overrides = {},
        hits = 0;
      const d = createDispatcher({
        mac,
        getBinding: (id) =>
          overrides[id] ?? defaultBindingFor(actions.find((a) => a.id === id), mac),
      });
      d.pushScope("chat");
      d.register(action.id, () => hits++);
      const trigger = (b) => {
        d.setEscapeHeld(b.startsWith("EscapeHold+"));
        d.setCommandBackquoteHeld(b.startsWith("CommandBackquoteHold+"));
        return d.dispatch(event(b.replace(/^(?:EscapeHold|CommandBackquoteHold)\+/, ""), mac));
      };
      const def = defaultBindingFor(action, mac);
      if (def) {
        assert.equal(trigger(def), true, action.id);
        assert.equal(hits, 1);
      }
      overrides[action.id] = "Mod+Shift+J";
      if (def) assert.equal(trigger(def), false, action.id);
      assert.equal(trigger(overrides[action.id]), true);
      assert.equal(hits, def ? 2 : 1);
      overrides[action.id] = "";
      assert.equal(trigger("Mod+Shift+J"), false);
      delete overrides[action.id];
      if (def) {
        assert.equal(trigger(def), true);
        assert.equal(hits, 3);
      }
    }
  });
  test(`${mac ? "macOS" : "Windows"}: plus key, composer scope and strict collapse/expand`, () => {
    const rows = [
      { id: "a", collapsed: false },
      { id: "b", collapsed: false },
    ];
    let active = "a";
    const d = createDispatcher({
      mac,
      getBinding: (id) => actions.find((a) => a.id === id).defaultBinding,
    });
    d.register(
      "chat.tab.collapse",
      () => (rows.find((r) => r.id === active).collapsed = true),
    );
    d.register(
      "chat.tab.expand",
      () => (rows.find((r) => r.id === active).collapsed = false),
    );
    assert.equal(d.dispatch(event("Mod+-", mac)), false);
    const release = d.pushScope("chat");
    d.dispatch(event("Mod+-", mac));
    d.dispatch(event("Mod+-", mac));
    assert.equal(rows[0].collapsed, true);
    assert.equal(d.dispatch(event("Mod+Shift+=", mac, true)), false);
    assert.equal(rows[0].collapsed, true);
    if (mac) {
      assert.equal(d.dispatch({ ...event("Mod+Shift+=", mac), code: "Equal", key: "layout-specific" }), false);
      assert.equal(d.dispatch({ ...event("Mod+Shift+-", mac), code: "Minus", key: "_" }), false);
    }
    assert.equal(d.dispatch(event("Mod+=", mac)), true);
    d.dispatch(event("Mod+Shift+=", mac));
    d.dispatch(event("Mod+Shift+=", mac));
    assert.equal(rows[0].collapsed, false);
    active = "b";
    d.dispatch(event("Mod+-", mac));
    assert.deepEqual(
      rows.map((r) => r.collapsed),
      [false, true],
    );
    release();
    assert.equal(d.dispatch(event("Mod+-", mac)), false);
    assert.equal(eventBinding(event("Mod+Shift+=", mac), mac), "Mod+Shift+=");
  });
}
test("validation rejects reserved bindings, malformed imports, unknown actions on both platforms", () => {
  for (const mod of ["Mod", "Ctrl", "Meta"])
    for (const key of ["C", "V", "X", "Q", "Z", "A"]) {
      assert.equal(reserved(`${mod}+${key}`), true);
      assert.throws(() =>
        validateOverrides({ "chat.tab.collapse": `${mod}+${key}` }),
      );
    }
  assert.equal(reserved("Mod+W"), false);
  assert.deepEqual(validateOverrides({ "chat.tab.close": "Mod+W" }), {
    "chat.tab.close": "Mod+W",
  });
  for (const value of [
    null,
    [],
    { unknown: "Mod+J" },
    { "chat.tab.collapse": 32 },
    { "chat.tab.collapse": "Mod+Nope" },
    { "chat.tab.collapse": "Mod+K Mod+S Mod+J" },
  ])
    assert.throws(() => validateOverrides(value));
  assert.deepEqual(validateOverrides({ "chat.tab.collapse": "Mod+K Mod+S" }), {
    "chat.tab.collapse": "Mod+K Mod+S",
  });
});
test("chords expire, restart on mismatch, clear on blur, respect recording and IME", () => {
  let time = 0,
    hits = 0;
  const d = createDispatcher({
    now: () => time,
    getBinding: () => "Mod+K Mod+S",
  });
  d.pushScope("chat");
  d.register("chat.tab.collapse", () => hits++);
  d.dispatch(event("Mod+K"));
  d.dispatch(event("Mod+S"));
  assert.equal(hits, 1);
  d.dispatch(event("Mod+K"));
  time = 1600;
  assert.equal(d.dispatch(event("Mod+S")), false);
  d.dispatch(event("Mod+K"));
  d.clear();
  assert.equal(d.dispatch(event("Mod+S")), false);
  const release = d.pushScope("recording");
  assert.equal(d.dispatch(event("Mod+K")), false);
  release();
  assert.equal(d.dispatch({ ...event("Mod+K"), isComposing: true }), false);
  assert.equal(d.dispatch({ ...event("Mod+K"), repeat: true }), false);
  d.dispatch(event("Mod+K"));
  d.dispatch(event("Mod+K"));
  d.dispatch(event("Mod+S"));
  assert.equal(hits, 2);
});
test("scope precedence and stable conflict winner, disposed handlers do not fire", () => {
  const d = createDispatcher({ getBinding: () => "Mod+J" });
  const hits = [];
  d.register("app.theme.toggle", () => hits.push("global"));
  const dispose = d.register("chat.tab.collapse", () => hits.push("chat"));
  d.register("chat.tab.expand", () => hits.push("expand"));
  d.pushScope("chat");
  d.dispatch(event("Mod+J"));
  assert.deepEqual(hits, ["chat"]);
  dispose();
  d.dispatch(event("Mod+J"));
  assert.deepEqual(hits, ["chat", "expand"]);
});
test("held Escape expires and is cleared when released", () => {
  let time = 0,
    hits = 0;
  const d = createDispatcher({
    now: () => time,
    getBinding: () => "EscapeHold+1",
  });
  d.register("workspace.project.select.1", () => hits++);
  d.setEscapeHeld(true);
  d.dispatch(event("1"));
  d.dispatch(event("1"));
  assert.equal(hits, 2);
  time = 5001;
  assert.equal(d.dispatch(event("1")), false);
  d.setEscapeHeld(true);
  d.setEscapeHeld(false);
  assert.equal(d.dispatch(event("1")), false);
});
test("macOS defaults move project prefix and Docs without changing other platforms", () => {
  const project = actions.find((a) => a.id === "workspace.project.select.1");
  const docs = actions.find((a) => a.id === "workspace.docs.open");
  const executor = actions.find((a) => a.id === "settings.executor.open");
  assert.equal(defaultBindingFor(project, true), "CommandBackquoteHold+1");
  assert.equal(defaultBindingFor(project, false), "EscapeHold+1");
  assert.equal(defaultBindingFor(docs, true), "Mod+D");
  assert.equal(defaultBindingFor(docs, false), "EscapeHold+`");
  assert.equal(defaultBindingFor(executor, true), "Mod+Escape");
  assert.equal(defaultBindingFor(executor, false), "");
});
test("macOS Command+Escape opens settings Executor even from editable inputs", () => {
  let hits = 0;
  const executor = actions.find((a) => a.id === "settings.executor.open");
  const d = createDispatcher({
    mac: true,
    getBinding: (id) => (id === executor.id ? defaultBindingFor(executor, true) : ""),
  });
  d.register(executor.id, () => hits++);
  assert.equal(
    d.dispatch({ ...event("Mod+Escape", true, true), key: "Escape", code: "Escape" }),
    true,
  );
  assert.equal(hits, 1);
  assert.equal(
    d.dispatch({ ...event("Mod+Shift+Escape", true, true), key: "Escape", code: "Escape" }),
    false,
  );
  assert.equal(
    d.dispatch({ ...event("Escape", true, true), key: "Escape", code: "Escape" }),
    false,
  );
  assert.equal(hits, 1);
});
test("macOS catalog drawer shortcut accepts Option+Backquote and Option+Tab only", () => {
  assert.equal(isMacCatalogDrawerShortcut({ altKey: true, code: "Backquote", key: "Dead" }, true), true);
  assert.equal(isMacCatalogDrawerShortcut({ altKey: true, shiftKey: true, code: "Backquote", key: "~" }, true), true);
  assert.equal(isMacCatalogDrawerShortcut({ altKey: true, code: "Tab", key: "Tab" }, true), true);
  assert.equal(isMacCatalogDrawerShortcut({ altKey: true, shiftKey: true, code: "Tab", key: "Tab" }, true), false);
  assert.equal(isMacCatalogDrawerShortcut({ altKey: false, code: "Tab", key: "Tab" }, true), false);
  assert.equal(isMacCatalogDrawerShortcut({ altKey: true, metaKey: true, code: "Tab", key: "Tab" }, true), false);
  assert.equal(isMacCatalogDrawerShortcut({ altKey: true, ctrlKey: true, code: "Tab", key: "Tab" }, true), false);
  assert.equal(isMacCatalogDrawerShortcut({ altKey: true, code: "Tab", key: "Tab", repeat: true }, true), false);
  assert.equal(isMacCatalogDrawerShortcut({ altKey: true, code: "Tab", key: "Tab", isComposing: true }, true), false);
  assert.equal(isMacCatalogDrawerShortcut({ altKey: true, code: "Tab", key: "Tab", keyCode: 229 }, true), false);
  assert.equal(isMacCatalogDrawerShortcut({ altKey: true, code: "Tab", key: "Tab" }, false), false);
});
test("macOS Command+Backquote hold consumes a following project digit", () => {
  let hits = 0;
  const d = createDispatcher({
    mac: true,
    getBinding: () => "CommandBackquoteHold+1",
  });
  d.register("workspace.project.select.1", () => hits++);
  d.setCommandBackquoteHeld(true);
  assert.equal(d.dispatch(event("Mod+1", true)), true);
  assert.equal(hits, 1);
  d.setCommandBackquoteHeld(true);
  assert.equal(d.dispatch(event("Mod+Shift+1", true)), true);
  assert.equal(hits, 2);
  d.setCommandBackquoteHeld(false);
  assert.equal(d.dispatch(event("Mod+1", true)), false);
});
test("macOS physical Backquote gesture finishes whichever key is released first", () => {
  for (const key of ["`", "·", "~"])
    assert.equal(isCommandBackquotePress({ key, code: "Backquote", metaKey: true }, true), true);
  assert.equal(isCommandBackquotePress({ key: "·", code: "Backquote", metaKey: true, isComposing: true }, true), false);
  assert.equal(isCommandBackquotePress({ key: "·", code: "Backquote", metaKey: true, keyCode: 229 }, true), false);
  assert.equal(isCommandBackquoteRelease({ key: "Meta", code: "MetaLeft" }, true), true);
  assert.equal(isCommandBackquoteRelease({ key: "·", code: "Backquote" }, true), true);
  assert.equal(isCommandBackquoteRelease({ key: "Meta", code: "MetaLeft" }, false), false);
});
test("plain printable rebindings never steal composer text even for navigation actions", () => {
  const d = createDispatcher({ getBinding: () => "J" });
  d.pushScope("chat");
  d.register("chat.tab.select.1", () => assert.fail("must not navigate"));
  assert.equal(d.dispatch(event("J", false, true)), false);
});
test("native shell menu accelerators cannot be assigned renderer actions", () => {
  for (const key of ["Mod+Shift+R", "Ctrl+Shift+I", "Meta+Alt+I", "F12"])
    assert.throws(() => validateOverrides({ "chat.tab.collapse": key }));
});
test("real Pin mutation helper keeps explicit collapse/expand idempotent and preserves toggle callers", () => {
  const rows = [
    { id: "a", collapsed: false },
    { id: "b", collapsed: true },
  ];
  assert.equal(conversationCollapseMutation(rows, "missing", true), null);
  assert.equal(conversationCollapseMutation(rows, "a", false), null);
  assert.equal(conversationCollapseMutation(rows, "b", true), null);
  assert.deepEqual(conversationCollapseMutation(rows, "a", true), {
    op: "set_collapsed",
    id: "a",
    collapsed: true,
  });
  assert.deepEqual(conversationCollapseMutation(rows, "b", false), {
    op: "set_collapsed",
    id: "b",
    collapsed: false,
  });
  assert.deepEqual(conversationCollapseMutation(rows, "a"), {
    op: "set_collapsed",
    id: "a",
    collapsed: true,
  });
  assert.deepEqual(conversationCollapseMutation(rows, "b"), {
    op: "set_collapsed",
    id: "b",
    collapsed: false,
  });
});

for (const mac of [false, true]) {
  test(`${mac ? "macOS" : "Windows"}: shifted punctuation fallback respects explicit bindings and chords`, () => {
    let bindings = { "chat.tab.collapse": "Mod+/", "chat.tab.expand": "Mod+Shift+/" };
    const hits = [];
    const d = createDispatcher({ mac, getBinding: id => bindings[id] || "" });
    d.pushScope("chat");
    d.register("chat.tab.collapse", () => hits.push("base"));
    d.register("chat.tab.expand", () => hits.push("shift"));
    const question = { ...event("Mod+Shift+/", mac), key: "?", code: "Slash" };
    assert.equal(d.dispatch(question), true);
    assert.deepEqual(hits, ["shift"]);
    delete bindings["chat.tab.expand"];
    assert.equal(d.dispatch({ ...question, defaultPrevented: false }), true);
    assert.deepEqual(hits, ["shift", "base"]);
    bindings["chat.tab.collapse"] = "Mod+J";
    assert.equal(d.dispatch(event("Mod+Shift+J", mac)), false);
    bindings["chat.tab.collapse"] = "Mod+K Mod+/";
    assert.equal(d.dispatch(event("Mod+K", mac)), true);
    assert.equal(d.dispatch({ ...question, defaultPrevented: false }), true);
    assert.deepEqual(hits, ["shift", "base", "base"]);
    assert.equal(eventBinding({ ...event("Mod+=", mac), key: "+", code: "NumpadAdd" }, mac), "Mod+=");
  });
}

test('workspace navigation declares fixed Shift bindings without changing conversation defaults', () => {
  const workspace = actions.filter(a => a.id.startsWith('workspace.nav.'));
  assert.equal(workspace.length, 13);
  for (const a of workspace) {
    assert.equal(a.fixedBinding, true);
    assert.match(canonical(defaultBindingFor(a, true), true), /^Meta\+Shift\+/);
    assert.match(canonical(defaultBindingFor(a, false), false), /^Alt\+Shift\+/);
    assert.throws(() => validateOverrides({ [a.id]: 'Mod+J' }), /固定/);
  }
  const minimize = actions.find(a => a.id === 'workspace.presentation.minimize');
  const restore = actions.find(a => a.id === 'workspace.presentation.restore');
  assert.equal(defaultBindingFor(minimize, true), 'Mod+Shift+-');
  assert.equal(defaultBindingFor(restore, true), 'Mod+Shift+=');
  assert.equal(defaultBindingFor(minimize, false), '');
  assert.equal(defaultBindingFor(restore, false), '');
  const focusComposer = actions.find(a => a.id === 'chat.composer.focus');
  assert.equal(focusComposer.defaultBinding, 'Mod+T');
  assert.equal(focusComposer.scope, 'chat');
  assert.equal(focusComposer.allowInInput, true);
  assert.equal(canonical(defaultBindingFor(focusComposer, true), true), 'Meta+t');
  assert.equal(canonical(defaultBindingFor(focusComposer, false), false), 'Ctrl+t');
  assert.equal(defaultBindingFor(actions.find(a => a.id === 'workspace.nav.mode.previous'), true), 'Nav+Shift+,');
  assert.equal(defaultBindingFor(actions.find(a => a.id === 'workspace.nav.mode.next'), true), 'Nav+Shift+.');
  assert.equal(defaultBindingFor(actions.find(a => a.id === 'workspace.nav.mode.previous'), false), 'Nav+Shift+ArrowUp');
  assert.equal(defaultBindingFor(actions.find(a => a.id === 'workspace.nav.mode.next'), false), 'Nav+Shift+ArrowDown');
  assert.equal(actions.find(a => a.id === 'chat.tab.previous').defaultBinding, 'Nav+ArrowLeft');
  assert.equal(actions.find(a => a.id === 'chat.tab.select.1').defaultBinding, 'Nav+1');
});


test('Mac Option workspace aliases (digits, horizontal arrows, and Comma/Period modes) are centralized and cannot double dispatch old overrides', async () => {
  const { actionBindings } = await import('../main/shortcuts.mjs');
  for (const a of actions.filter(a => a.id.startsWith('workspace.nav.'))) {
    const digit = a.id.match(/jump\.([1-9])$/)?.[1];
    const horizontal = a.id === 'workspace.nav.tab.previous' ? 'ArrowLeft'
      : a.id === 'workspace.nav.tab.next' ? 'ArrowRight' : null;
    const modeKey = a.id === 'workspace.nav.mode.previous' ? ','
      : a.id === 'workspace.nav.mode.next' ? '.' : null;
    const alt = digit ? 'Alt+' + digit : horizontal ? 'Alt+' + horizontal : modeKey ? 'Alt+' + modeKey : null;
    const macDef = defaultBindingFor(a, true);
    const nonMacDef = defaultBindingFor(a, false);
    assert.deepEqual(actionBindings(a, macDef, true), alt ? [macDef, alt] : [macDef]);
    assert.deepEqual(actionBindings(a, nonMacDef, false), [nonMacDef]);
  }
  for (const [override, ev] of [
    ['Alt+1', { ...event('Alt+1', true), code: 'Digit1', key: '¡' }],
    ['Alt+ArrowLeft', { ...event('Alt+ArrowLeft', true), code: 'ArrowLeft', key: 'ArrowLeft' }],
    ['Alt+ArrowRight', { ...event('Alt+ArrowRight', true), code: 'ArrowRight', key: 'ArrowRight' }],
    ['Alt+,', { ...event('Alt+,', true), code: 'Comma', key: '≤' }],
    ['Alt+.', { ...event('Alt+.', true), code: 'Period', key: '≥' }],
    ['Alt+,', { ...event('Alt+,', true), code: 'Comma', key: '《' }],
    ['Alt+.', { ...event('Alt+.', true), code: 'Period', key: '》' }],
  ]) {
    const d = createDispatcher({ getBinding: () => override, mac: true });
    d.pushScope('chat');
    d.register('chat.refresh', () => assert.fail('alias double consumed: ' + override));
    assert.equal(d.dispatch(ev), false, override);
  }
});

test("isPlainEscapePress rejects modified, composing, repeated, and defaultPrevented Escape events", () => {
  assert.equal(isPlainEscapePress({ key: "Escape", code: "Escape" }), true);
  assert.equal(isPlainEscapePress({ key: "Escape", code: "CapsLock" }), true);
  assert.equal(isPlainEscapePress({ key: "Escape", code: "Escape", defaultPrevented: true }), false);
  assert.equal(isPlainEscapePress({ key: "Escape", code: "Escape", isComposing: true }), false);
  assert.equal(isPlainEscapePress({ key: "Escape", code: "Escape", keyCode: 229 }), false);
  assert.equal(isPlainEscapePress({ key: "Escape", code: "Escape", repeat: true }), false);
  assert.equal(isPlainEscapePress({ key: "Escape", code: "Escape", metaKey: true }), false);
  assert.equal(isPlainEscapePress({ key: "Escape", code: "Escape", ctrlKey: true }), false);
  assert.equal(isPlainEscapePress({ key: "Escape", code: "Escape", altKey: true }), false);
  assert.equal(isPlainEscapePress({ key: "Escape", code: "Escape", shiftKey: true }), false);
  assert.equal(isPlainEscapePress({ key: "CapsLock", code: "Escape" }), false);
  assert.equal(isEscapeRelease({ key: "Escape" }), true);
  assert.equal(isEscapeRelease({ key: "Meta" }), false);
});

test("macOS sidebar controller supports single-press Esc (Windows semantics) while keeping Command+Backquote and project jump", async () => {
  const { JSDOM } = await import("jsdom");
  const dom = new JSDOM(`<!doctype html>
    <div id="composer" contenteditable="true" tabindex="0"></div>
    <div id="sidebar"><div id="sidebar-inner" tabindex="0"></div></div>
    <div id="editor"><input id="find-input" /></div>
    <div class="xterm"><textarea id="xterm-ta"></textarea></div>
    <div id="modal-host"></div>
  `);
  const { window } = dom;
  const { document, KeyboardEvent } = window;

  let time = 1000;
  let open = false;
  let claimActive = false;
  let projectJumpConsumed = false;
  let clearWorkspaceCalls = 0;
  let executorOpens = 0;
  const armedElements = [];

  const hasVisibleAriaModal = () => !!document.querySelector('[aria-modal="true"]:not([aria-hidden="true"])');

  const executorAction = actions.find((a) => a.id === "settings.executor.open");
  const dispatcher = createDispatcher({
    mac: true,
    getBinding: (id) => (id === executorAction.id ? defaultBindingFor(executorAction, true) : ""),
  });
  dispatcher.register(executorAction.id, () => { executorOpens += 1; });

  const controller = createSidebarShortcutController({
    mac: true,
    isOpen: () => open,
    isBlocked: () => claimActive || hasVisibleAriaModal(),
    isProjectJumpConsumed: () => projectJumpConsumed,
    onArm: () => armedElements.push(document.activeElement?.id || ""),
    onOpen: () => { open = true; },
    onClose: () => { open = false; },
    onDoubleEscClose: () => { clearWorkspaceCalls += 1; },
    now: () => time,
  });

  window.addEventListener("keydown", (e) => {
    if (!claimActive && !hasVisibleAriaModal()) dispatcher.dispatch(e);
    if (isCommandBackquotePress(e, true)) projectJumpConsumed = false;
  }, true);
  window.addEventListener("keydown", controller.onCaptureKeyDown, true);
  window.addEventListener("keyup", controller.onCaptureKeyUp, true);
  window.addEventListener("keydown", controller.onBubbleKeyDown, false);
  window.addEventListener("keyup", controller.onBubbleKeyUp, false);
  window.addEventListener("blur", controller.clear);

  const pressKey = (target, init) => {
    const down = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
    target.dispatchEvent(down);
    const up = new KeyboardEvent("keyup", { bubbles: true, cancelable: true, ...init });
    target.dispatchEvent(up);
    return { down, up };
  };

  // 1. Plain Esc from idle composer opens on keyup, closes immediately on keydown (>500ms no clearWorkspace).
  const composer = document.getElementById("composer");
  composer.focus();
  const downOpen = new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true });
  composer.dispatchEvent(downOpen);
  assert.equal(open, false, "plain Esc must wait for keyup to open");
  assert.deepEqual(armedElements, ["composer"]);
  composer.dispatchEvent(new KeyboardEvent("keyup", { key: "Escape", code: "Escape", bubbles: true, cancelable: true }));
  assert.equal(open, true, "plain Esc keyup opens sidebar on macOS");

  time += 600;
  composer.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true }));
  assert.equal(open, false, "plain Esc keydown closes open sidebar immediately");
  assert.equal(clearWorkspaceCalls, 0);
  composer.dispatchEvent(new KeyboardEvent("keyup", { key: "Escape", code: "Escape", bubbles: true, cancelable: true }));
  assert.equal(open, false, "closing Esc keyup must not reopen sidebar");

  // 2. Double-tap Esc within 500ms clears workspace (Windows Esc semantics).
  pressKey(composer, { key: "Escape", code: "Escape" });
  assert.equal(open, true);
  time += 250;
  pressKey(composer, { key: "Escape", code: "Escape" });
  assert.equal(open, false);
  assert.equal(clearWorkspaceCalls, 1);

  // 3. IME composition & repeat must not toggle sidebar.
  pressKey(composer, { key: "Escape", code: "Escape", isComposing: true });
  assert.equal(open, false);
  const ime229 = new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true });
  Object.defineProperty(ime229, "keyCode", { value: 229 });
  composer.dispatchEvent(ime229);
  composer.dispatchEvent(new KeyboardEvent("keyup", { key: "Escape", code: "Escape", bubbles: true, cancelable: true }));
  assert.equal(open, false);
  pressKey(composer, { key: "Escape", code: "Escape", repeat: true });
  assert.equal(open, false);

  // 4. Command+Escape opens Executor and never opens sidebar.
  pressKey(composer, { key: "Escape", code: "Escape", metaKey: true });
  assert.equal(executorOpens, 1);
  assert.equal(open, false);

  // 5. useEscClaim blocks plain Esc (modal closes without opening sidebar).
  claimActive = true;
  pressKey(composer, { key: "Escape", code: "Escape" });
  assert.equal(open, false);
  claimActive = false;

  // 6. aria-modal dialog without useEscClaim that unmounts synchronously on Esc bubble without preventDefault.
  const modalHost = document.getElementById("modal-host");
  const modal = document.createElement("div");
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");
  const modalBtn = document.createElement("button");
  modal.appendChild(modalBtn);
  modalHost.appendChild(modal);
  let modalClosed = 0;
  modal.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      modalClosed += 1;
      modal.remove(); // synchronous unmount BEFORE window bubble, no preventDefault()
    }
  });
  pressKey(modalBtn, { key: "Escape", code: "Escape" });
  assert.equal(modalClosed, 1);
  assert.equal(open, false, "synchronously unmounted aria-modal must not leak Esc to sidebar");

  // 7. Local input/editor handler calling preventDefault (Find bar / EditableTitle / Composer Tab preview).
  const findInput = document.getElementById("find-input");
  let findClosed = 0;
  findInput.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      findClosed += 1;
      e.preventDefault();
    }
  });
  pressKey(findInput, { key: "Escape", code: "Escape" });
  assert.equal(findClosed, 1);
  assert.equal(open, false, "defaultPrevented Escape in editor/input must not open sidebar");

  // 8. xterm capture listener consumes Esc for PTY, while Command+Backquote still toggles sidebar.
  const xtermTa = document.getElementById("xterm-ta");
  let xtermEscCount = 0;
  xtermTa.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      xtermEscCount += 1;
      e.preventDefault();
      e.stopPropagation();
    }
  }, true);
  pressKey(xtermTa, { key: "Escape", code: "Escape" });
  assert.equal(xtermEscCount, 1);
  assert.equal(open, false, "xterm Esc must go to PTY and not open sidebar");
  pressKey(xtermTa, { key: "`", code: "Backquote", metaKey: true });
  assert.equal(open, true, "Command+Backquote still opens sidebar from xterm");

  // 9. Open sidebar keyboard highlight consumes first Esc without closing sidebar; second Esc closes it.
  const sidebarInner = document.getElementById("sidebar-inner");
  let highlightActive = true;
  sidebarInner.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && highlightActive) {
      highlightActive = false;
      e.preventDefault();
    }
  });
  pressKey(sidebarInner, { key: "Escape", code: "Escape" });
  assert.equal(highlightActive, false);
  assert.equal(open, true, "first Esc exits sidebar list highlight without closing sidebar");
  pressKey(sidebarInner, { key: "Escape", code: "Escape" });
  assert.equal(open, false, "second Esc closes sidebar");
  assert.equal(clearWorkspaceCalls, 1, "Esc closing a Command+Backquote-opened sidebar must not trigger double-Esc clear");

  // 10. ShortcutSettings recording (window capture listener stopping propagation) blocks plain Esc.
  let recordingCancelled = 0;
  const onRecordKey = (e) => {
    if (e.key === "Escape") {
      recordingCancelled += 1;
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  };
  window.addEventListener("keydown", onRecordKey, true);
  pressKey(composer, { key: "Escape", code: "Escape" });
  window.removeEventListener("keydown", onRecordKey, true);
  assert.equal(recordingCancelled, 1);
  assert.equal(open, false, "shortcut recording Esc must not open sidebar");

  // 11. Command+Backquote hold + project digit leaves projectJumpConsumed=true;
  //     releasing Command+Backquote does NOT open sidebar, and a following plain Esc STILL opens sidebar.
  composer.dispatchEvent(new KeyboardEvent("keydown", { key: "·", code: "Backquote", metaKey: true, bubbles: true, cancelable: true }));
  projectJumpConsumed = true;
  composer.dispatchEvent(new KeyboardEvent("keyup", { key: "Meta", code: "MetaLeft", metaKey: false, bubbles: true, cancelable: true }));
  assert.equal(open, false, "Command+Backquote+digit must not toggle sidebar");
  pressKey(composer, { key: "Escape", code: "Escape" });
  assert.equal(open, true, "plain Esc after Command+Backquote+digit must still open sidebar");

  // 12. Closing via Command+Backquote with Shift (~) works and window blur cancels held Esc.
  pressKey(composer, { key: "~", code: "Backquote", metaKey: true, shiftKey: true });
  assert.equal(open, false, "Command+Shift+Backquote closes sidebar");
  composer.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true }));
  window.dispatchEvent(new window.Event("blur"));
  composer.dispatchEvent(new KeyboardEvent("keyup", { key: "Escape", code: "Escape", bubbles: true, cancelable: true }));
  assert.equal(open, false, "blur must cancel held Esc so orphan keyup cannot open sidebar");
});

test("Windows sidebar controller preserves EscapeHold project jump suppression", () => {
  let open = false;
  let consumed = false;
  const c = createSidebarShortcutController({
    mac: false,
    isOpen: () => open,
    isBlocked: () => false,
    isProjectJumpConsumed: () => consumed,
    onOpen: () => { open = true; },
    onClose: () => { open = false; },
  });
  const mk = (extra = {}) => ({ key: "Escape", code: "Escape", preventDefault() {}, stopPropagation() {}, ...extra });
  c.onBubbleKeyDown(mk());
  consumed = true;
  c.onBubbleKeyUp(mk());
  assert.equal(open, false, "Windows EscapeHold+digit must suppress sidebar open on keyup");
  consumed = false;
  c.onBubbleKeyDown(mk());
  c.onBubbleKeyUp(mk());
  assert.equal(open, true, "Windows plain Esc opens sidebar");
});

test("DeleteConversationModal claims Esc and marks dialog aria-modal", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../src/components/DeleteConversationModal.jsx", import.meta.url), "utf8");
  assert.match(src, /useEscClaim\(open\)/);
  assert.match(src, /aria-modal="true"/);
  assert.match(src, /e\.preventDefault\(\)/);
});

test("Sidebar Find three-state helpers and controller.closeForFind toggle cleanly across Mac and Windows", async () => {
  const { JSDOM } = await import("jsdom");
  const searchInput = { id: "search" };
  const otherEl = { id: "body" };
  assert.equal(resolveSidebarFindAction({ isOpen: false, searchInput, activeElement: otherEl }), "open");
  assert.equal(resolveSidebarFindAction({ isOpen: false, searchInput, activeElement: searchInput }), "open");
  assert.equal(resolveSidebarFindAction({ isOpen: true, searchInput, activeElement: otherEl }), "focus");
  assert.equal(resolveSidebarFindAction({ isOpen: true, searchInput, activeElement: searchInput }), "close");
  assert.equal(
    isSidebarSearchFocused({ isOpen: true, searchInput, activeElement: otherEl, eventTarget: searchInput }),
    true,
  );
  assert.equal(
    isSidebarSearchFocused({ isOpen: false, searchInput, activeElement: searchInput, eventTarget: searchInput }),
    false,
  );

  // controller.closeForFind closes without triggering onDoubleEscClose even within 500ms of Esc open
  let open = false;
  let nowMs = 1000;
  let doubleEscCount = 0;
  let armCount = 0;
  const c = createSidebarShortcutController({
    mac: true,
    isOpen: () => open,
    isBlocked: () => false,
    onArm: () => { armCount += 1; },
    onOpen: () => { open = true; },
    onClose: () => { open = false; },
    onDoubleEscClose: () => { doubleEscCount += 1; },
    now: () => nowMs,
  });
  const esc = () => ({ key: "Escape", code: "Escape", preventDefault() {}, stopPropagation() {} });
  c.onBubbleKeyDown(esc());
  c.onBubbleKeyUp(esc());
  assert.equal(open, true);
  nowMs = 1100;
  c.closeForFind();
  assert.equal(open, false, "closeForFind must close open sidebar");
  assert.equal(doubleEscCount, 0, "closeForFind must never trigger double-Esc workspace clear");
  c.openForFind();
  assert.equal(open, true);
  assert.equal(armCount, 2, "openForFind arms previous focus");

  // mountSidebarFindShortcut respects owned search close vs background window/editor priority across darwin & win32
  for (const platform of ["darwin", "win32"]) {
    const mac = platform === "darwin";
    const dom = new JSDOM(
      '<!doctype html><textarea id="editor"></textarea><aside id="sb"><input id="search" /><button id="btn">x</button></aside>',
    );
    const { window } = dom;
    const { document, KeyboardEvent } = window;
    const editor = document.getElementById("editor");
    const sb = document.getElementById("sb");
    const search = document.getElementById("search");
    const btn = document.getElementById("btn");
    let sbOpen = false;
    let editorFindCalls = 0;
    let windowFindCalls = 0;
    let allowWindowFind = false;
    let allowEditorFind = false;
    const events = [];

    editor.addEventListener("keydown", (e) => {
      if (allowEditorFind && e.key.toLowerCase() === "f") {
        editorFindCalls += 1;
        e.preventDefault();
      }
    });
    window.addEventListener("keydown", (e) => {
      if (allowWindowFind && e.key.toLowerCase() === "f") {
        windowFindCalls += 1;
        e.preventDefault();
      }
    });

    const unmount = mountSidebarFindShortcut(window, {
      platform,
      isBlocked: () => false,
      isOwnedEvent: (e) =>
        sbOpen &&
        (isSidebarSearchFocused({ isOpen: sbOpen, searchInput: search, activeElement: document.activeElement, eventTarget: e?.target }) ||
          sb.contains(document.activeElement)),
      onFind: (e) => {
        const action = resolveSidebarFindAction({
          isOpen: sbOpen,
          searchInput: search,
          activeElement: document.activeElement,
          eventTarget: e?.target,
        });
        events.push(action);
        if (action === "open") { sbOpen = true; search.focus(); }
        else if (action === "close") { sbOpen = false; editor.focus(); }
        else { search.focus(); }
      },
    });

    const fireFind = (target, extra = {}) =>
      target.dispatchEvent(new KeyboardEvent("keydown", {
        key: "f",
        code: "KeyF",
        metaKey: mac,
        ctrlKey: !mac,
        bubbles: true,
        cancelable: true,
        ...extra,
      }));

    // 1. Closed -> opens and focuses search
    editor.focus();
    fireFind(editor);
    assert.deepEqual(events, ["open"]);
    assert.equal(sbOpen, true);
    assert.equal(document.activeElement, search);

    // 2. Repeat keydown while held must not toggle closed
    fireFind(search, { repeat: true });
    assert.equal(sbOpen, true, "repeat Cmd/Ctrl+F must not close");

    // 3. Open + focus on another sidebar element -> refocuses search without closing
    btn.focus();
    fireFind(btn);
    assert.deepEqual(events, ["open", "focus"]);
    assert.equal(sbOpen, true);
    assert.equal(document.activeElement, search);

    // 4. Open + focus in search with background window Find owner -> sidebar owns search and closes
    allowWindowFind = true;
    fireFind(search);
    assert.deepEqual(events, ["open", "focus", "close"]);
    assert.equal(sbOpen, false);
    assert.equal(windowFindCalls, 0, "background window Find must not steal Cmd/Ctrl+F from focused sidebar search");

    // 5. Closed + background window Find owner -> window Find takes priority
    editor.focus();
    fireFind(editor);
    assert.equal(sbOpen, false);
    assert.equal(windowFindCalls, 1, "window Find takes priority when sidebar is closed");

    // 6. Open + focus in code editor -> editor Find takes priority without closing or refocusing sidebar
    allowWindowFind = false;
    sbOpen = true;
    allowEditorFind = true;
    editor.focus();
    fireFind(editor);
    assert.equal(editorFindCalls, 1, "editor Find takes priority even when sidebar is open");
    assert.equal(sbOpen, true);
    assert.equal(document.activeElement, editor);

    unmount();
  }
});

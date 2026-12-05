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
  isMacCatalogDrawerShortcut,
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
    for (const key of ["C", "V", "X", "Q", "W", "Z", "A"]) {
      assert.equal(reserved(`${mod}+${key}`), true);
      assert.throws(() =>
        validateOverrides({ "chat.tab.collapse": `${mod}+${key}` }),
      );
    }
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

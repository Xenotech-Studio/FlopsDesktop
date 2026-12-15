import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";

import {
  actions,
  createDispatcher,
  defaultBindingFor,
  isTerminalCloseWordChord,
  isWindowCloseChord,
  reserved,
  shouldFallbackCloseWindowOnModW,
  validateOverrides,
} from "../main/shortcuts.mjs";
import {
  isCloseTabKeyInput,
  installFocusComposerKeyRelay,
} from "../main/pageNavigationRelay.js";
import {
  isModWKeyDownInput,
  installWindowCloseShortcut,
} from "../main/windowCloseShortcut.js";

function makeEvent({ key = "w", code = "KeyW", mac = true, targetSelector = "", extra = {} } = {}) {
  return {
    key,
    code,
    metaKey: mac,
    ctrlKey: !mac,
    altKey: false,
    shiftKey: false,
    defaultPrevented: false,
    isComposing: false,
    keyCode: 87,
    repeat: false,
    target: {
      closest: (sel) => (targetSelector && sel.includes(targetSelector) ? { selector: targetSelector } : null),
    },
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {},
    ...extra,
  };
}

test("chat.tab.close is grouped with collapse/expand under 对话, defaults to Mod+W, and allows input focus", () => {
  const collapseIdx = actions.findIndex((a) => a.id === "chat.tab.collapse");
  const expandIdx = actions.findIndex((a) => a.id === "chat.tab.expand");
  const closeIdx = actions.findIndex((a) => a.id === "chat.tab.close");
  assert.ok(collapseIdx >= 0 && expandIdx === collapseIdx + 1 && closeIdx === expandIdx + 1);
  const closeAction = actions[closeIdx];
  assert.equal(closeAction.scope, "chat");
  assert.equal(closeAction.category, "对话");
  assert.equal(closeAction.allowInInput, true);
  assert.equal(defaultBindingFor(closeAction, true), "Mod+W");
  assert.equal(defaultBindingFor(closeAction, false), "Mod+W");
  assert.equal(reserved("Mod+W"), false);
  assert.deepEqual(validateOverrides({ "chat.tab.close": "Mod+Shift+J" }), { "chat.tab.close": "Mod+Shift+J" });
  assert.deepEqual(validateOverrides({ "chat.tab.close": "" }), { "chat.tab.close": "" });
  assert.deepEqual(validateOverrides({ "chat.tab.close": "Mod+W" }), { "chat.tab.close": "Mod+W" });
});

test("dispatcher handles chat.tab.close on macOS Cmd+W and Windows Ctrl+W, including composer/editor, while yielding Windows xterm Ctrl+W", () => {
  for (const mac of [true, false]) {
    let closed = 0;
    const d = createDispatcher({
      mac,
      getBinding: (id) => defaultBindingFor(actions.find((a) => a.id === id), mac),
    });
    d.register("chat.tab.close", () => { closed += 1; });

    // Non-chat scope: ignored
    assert.equal(d.dispatch(makeEvent({ mac })), false);
    assert.equal(closed, 0);

    const releaseChat = d.pushScope("chat");

    // Normal conversation body
    const bodyEv = makeEvent({ mac });
    assert.equal(d.dispatch(bodyEv), true);
    assert.equal(bodyEv.defaultPrevented, true);
    assert.equal(closed, 1);

    // Chat composer (contenteditable) & CodeMirror editor (.cm-editor)
    assert.equal(d.dispatch(makeEvent({ mac, targetSelector: "contenteditable" })), true);
    assert.equal(d.dispatch(makeEvent({ mac, targetSelector: ".cm-editor" })), true);
    assert.equal(closed, 3);

    // Terminal (.xterm): Windows Ctrl+W yields to terminal; macOS Cmd+W closes tab while macOS Ctrl+W yields
    const xtermModEv = makeEvent({ mac, targetSelector: ".xterm" });
    assert.equal(isTerminalCloseWordChord(xtermModEv, mac), !mac);
    assert.equal(d.dispatch(xtermModEv), mac);
    assert.equal(closed, mac ? 4 : 3);
    if (mac) {
      const macCtrlW = makeEvent({ mac: true, targetSelector: ".xterm", extra: { metaKey: false, ctrlKey: true } });
      assert.equal(d.dispatch(macCtrlW), false);
      assert.equal(closed, 4);
    }

    // IME composition, repeat, Shift+Mod+W, and recording mode do not fire
    assert.equal(d.dispatch(makeEvent({ mac, extra: { isComposing: true } })), false);
    assert.equal(d.dispatch(makeEvent({ mac, extra: { keyCode: 229 } })), false);
    assert.equal(d.dispatch(makeEvent({ mac, extra: { repeat: true } })), false);
    assert.equal(d.dispatch(makeEvent({ mac, extra: { shiftKey: true, key: "W" } })), false);
    const releaseRec = d.pushScope("recording");
    assert.equal(d.dispatch(makeEvent({ mac })), false);
    releaseRec();

    releaseChat();
  }
});

test("shouldFallbackCloseWindowOnModW protects chat surface, modals, xterm, IME, repeat, and allows non-chat or rebound Mod+W", () => {
  for (const mac of [true, false]) {
    assert.equal(isWindowCloseChord(makeEvent({ mac }), mac), true);
    assert.equal(isWindowCloseChord(makeEvent({ mac, extra: { shiftKey: true } }), mac), false);
    assert.equal(isWindowCloseChord(makeEvent({ mac, extra: { repeat: true } }), mac), false);
    assert.equal(isWindowCloseChord(makeEvent({ mac, extra: { isComposing: true } }), mac), false);

    // Already handled by chat.tab.close -> never close window
    assert.equal(
      shouldFallbackCloseWindowOnModW({
        event: makeEvent({ mac, extra: { defaultPrevented: true } }),
        mac,
        chatSurfaceActive: true,
        closeTabBinding: "Mod+W",
      }),
      false,
    );

    // Chat surface active (even empty welcome page) with default Mod+W -> never close main window
    assert.equal(
      shouldFallbackCloseWindowOnModW({
        event: makeEvent({ mac }),
        mac,
        chatSurfaceActive: true,
        closeTabBinding: "Mod+W",
      }),
      false,
    );

    // Modal / EscClaim / safety popup open -> never close main window even on non-chat page
    assert.equal(
      shouldFallbackCloseWindowOnModW({
        event: makeEvent({ mac }),
        mac,
        blocked: true,
        chatSurfaceActive: false,
        closeTabBinding: "Mod+W",
      }),
      false,
    );

    // Windows xterm Ctrl+W -> never close main window
    assert.equal(
      shouldFallbackCloseWindowOnModW({
        event: makeEvent({ mac: false, targetSelector: ".xterm" }),
        mac: false,
        chatSurfaceActive: false,
        closeTabBinding: "",
      }),
      false,
    );

    // Non-chat page (Settings / Login / Project / Docs) -> preserves window-close fallback
    assert.equal(
      shouldFallbackCloseWindowOnModW({
        event: makeEvent({ mac }),
        mac,
        blocked: false,
        chatSurfaceActive: false,
        closeTabBinding: "Mod+W",
      }),
      true,
    );

    // User rebound or disabled chat.tab.close -> Mod+W falls back to window-close even on chat surface
    assert.equal(
      shouldFallbackCloseWindowOnModW({
        event: makeEvent({ mac }),
        mac,
        blocked: false,
        chatSurfaceActive: true,
        closeTabBinding: "Mod+Shift+J",
      }),
      true,
    );
    assert.equal(
      shouldFallbackCloseWindowOnModW({
        event: makeEvent({ mac }),
        mac,
        blocked: false,
        chatSurfaceActive: true,
        closeTabBinding: "",
      }),
      true,
    );
  }
});

test("key conflict resolution: chat scope wins over global on Mod+W, and custom global Mod+W works on non-chat page", () => {
  for (const mac of [true, false]) {
    const hits = [];
    const bindings = {
      "chat.tab.close": "Mod+W",
      "app.theme.toggle": "Mod+W",
    };
    const d = createDispatcher({ mac, getBinding: (id) => bindings[id] || "" });
    d.register("app.theme.toggle", () => hits.push("theme"));
    d.register("chat.tab.close", () => hits.push("close-tab"));

    // Outside chat scope: global action wins
    const ev1 = makeEvent({ mac });
    assert.equal(d.dispatch(ev1), true);
    assert.equal(ev1.defaultPrevented, true);
    assert.deepEqual(hits, ["theme"]);

    // Inside chat scope: chat action wins
    const release = d.pushScope("chat");
    const ev2 = makeEvent({ mac });
    assert.equal(d.dispatch(ev2), true);
    assert.deepEqual(hits, ["theme", "close-tab"]);
    release();
  }
});

test("pageNavigationRelay relays Mod+W from CoBrowser views and iframes, respecting shouldRelay", () => {
  assert.equal(isCloseTabKeyInput({ type: "keyDown", meta: true, control: false, alt: false, shift: false, code: "KeyW", key: "w" }, "darwin"), true);
  assert.equal(isCloseTabKeyInput({ type: "keyDown", meta: false, control: true, alt: false, shift: false, code: "KeyW", key: "w" }, "darwin"), false);
  assert.equal(isCloseTabKeyInput({ type: "keyDown", meta: false, control: true, alt: false, shift: false, code: "KeyW", key: "w" }, "win32"), true);
  assert.equal(isCloseTabKeyInput({ type: "keyDown", meta: true, control: false, alt: false, shift: false, code: "KeyW", key: "w" }, "win32"), false);
  assert.equal(isCloseTabKeyInput({ type: "keyDown", meta: true, shift: true, code: "KeyW", key: "W" }, "darwin"), false);

  const host = new EventEmitter();
  host.ipc = new EventEmitter();
  host.isDestroyed = () => false;
  host.isFocused = () => false;
  host.focus = () => {};
  const relayed = [];
  host.send = (channel, data) => relayed.push({ channel, data });

  const pageWc = new EventEmitter();
  let fullscreen = false;
  installFocusComposerKeyRelay(pageWc, () => host, {
    platform: "darwin",
    shouldRelay: () => !fullscreen,
  });

  // Normal CoBrowser page relays Cmd+W
  const ev1 = { prevented: false, preventDefault() { this.prevented = true; } };
  pageWc.emit("before-input-event", ev1, { type: "keyDown", meta: true, control: false, alt: false, shift: false, code: "KeyW", key: "w" });
  assert.equal(ev1.prevented, true);
  assert.deepEqual(relayed[0], {
    channel: "browser:navigation-key",
    data: { type: "keydown", key: "w", code: "KeyW", repeat: false, metaKey: true, altKey: false, ctrlKey: false, shiftKey: false },
  });

  // HTML fullscreen blocks relay
  fullscreen = true;
  const ev2 = { prevented: false, preventDefault() { this.prevented = true; } };
  pageWc.emit("before-input-event", ev2, { type: "keyDown", meta: true, control: false, alt: false, shift: false, code: "KeyW", key: "w" });
  assert.equal(ev2.prevented, false);
  assert.equal(relayed.length, 1);
});

test("installWindowCloseShortcut closes secondary windows, detached devtools, and offline page, but never closes mainWindow on normal UI", () => {
  for (const platform of ["darwin", "win32"]) {
    const mac = platform === "darwin";
    const keyInput = { type: "keyDown", meta: mac, control: !mac, alt: false, shift: false, code: "KeyW", key: "w" };
    assert.equal(isModWKeyDownInput(keyInput, platform), true);

    const app = new EventEmitter();
    const makeWin = (url = "http://localhost:4000") => {
      const wc = new EventEmitter();
      wc.isDestroyed = () => false;
      wc.getURL = () => url;
      wc.getType = () => "window";
      const win = {
        webContents: wc,
        contentView: { children: [] },
        closedCount: 0,
        isDestroyed: () => false,
        close() { this.closedCount += 1; },
      };
      return win;
    };

    const mainWin = makeWin("http://localhost:4000");
    const secondaryWin = makeWin("file:///passwords.html");
    const deskPetWin = makeWin("file:///floatball.html");
    const offlineWin = makeWin("file:///app/bridge/network-unavailable.html");
    const allWins = [mainWin, secondaryWin, deskPetWin];

    const BrowserWindow = {
      fromWebContents: (wc) => allWins.find((w) => w.webContents === wc) || null,
      getAllWindows: () => allWins,
    };

    let activeMain = mainWin;
    const dispose = installWindowCloseShortcut({
      app,
      BrowserWindow,
      getMainWindow: () => activeMain,
      isIgnoredWindow: (win) => win === deskPetWin,
      platform,
    });

    for (const w of allWins) app.emit("web-contents-created", {}, w.webContents);

    // 1. Main window normal UI -> NOT closed by main-process hook
    const evMain = { prevented: false, preventDefault() { this.prevented = true; } };
    mainWin.webContents.emit("before-input-event", evMain, keyInput);
    assert.equal(evMain.prevented, false);
    assert.equal(mainWin.closedCount, 0);

    // 2. Secondary BrowserWindow (e.g. Password Manager / Undocked DevTools) -> closed
    const evSec = { prevented: false, preventDefault() { this.prevented = true; } };
    secondaryWin.webContents.emit("before-input-event", evSec, keyInput);
    assert.equal(evSec.prevented, true);
    assert.equal(secondaryWin.closedCount, 1);

    // 3. DeskPet window -> ignored (handled by floatBall.js)
    const evPet = { prevented: false, preventDefault() { this.prevented = true; } };
    deskPetWin.webContents.emit("before-input-event", evPet, keyInput);
    assert.equal(evPet.prevented, false);
    assert.equal(deskPetWin.closedCount, 0);

    // 4. Detached DevTools -> closed via hostWebContents.closeDevTools
    let devtoolsClosed = 0;
    const dtWc = new EventEmitter();
    dtWc.isDestroyed = () => false;
    dtWc.getType = () => "devtools";
    dtWc.hostWebContents = { closeDevTools() { devtoolsClosed += 1; } };
    app.emit("web-contents-created", {}, dtWc);
    const evDt = { prevented: false, preventDefault() { this.prevented = true; } };
    dtWc.emit("before-input-event", evDt, keyInput);
    assert.equal(evDt.prevented, true);
    assert.equal(devtoolsClosed, 1);

    // 5. Offline network-unavailable page in mainWindow -> closed
    activeMain = offlineWin;
    allWins.push(offlineWin);
    app.emit("web-contents-created", {}, offlineWin.webContents);
    const evOff = { prevented: false, preventDefault() { this.prevented = true; } };
    offlineWin.webContents.emit("before-input-event", evOff, keyInput);
    assert.equal(evOff.prevented, true);
    assert.equal(offlineWin.closedCount, 1);

    dispose();
  }
});

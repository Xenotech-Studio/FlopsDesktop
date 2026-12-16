#!/usr/bin/env node
/**
 * Real webpack-bundled Electron regression test for the top-right conversation
 * three-dot menu (`ConversationHeaderMenu` + `ConversationMoreMenu`):
 *   1. macOS Command+Backspace (Windows/Linux Control+Backspace) opens the menu,
 *      initially highlights & focuses the 1st enabled item ("对话信息").
 *   2. ArrowDown/ArrowUp navigates all Level 1 items without trapping on "更多…".
 *   3. Tab (and ArrowRight) on "更多…" opens Level 2 submenu & highlights/focuses 1st item;
 *      ArrowDown/ArrowUp navigates Level 2; Enter activates toggle.
 *   4. Global escClaimRegistry LIFO stack:
 *      - Esc #1 closes ONLY Level 2 submenu & returns focus/highlight to "更多…" (Level 1 stays open, sidebar stays closed).
 *      - Esc #2 closes Level 1 & restores previous focus (sidebar STILL stays closed).
 *      - Esc #3 opens Esc sidebar!
 *   5. Text-deletion conflict protection:
 *      - Non-empty composer: Cmd/Ctrl+Backspace deletes text and does NOT open menu.
 *      - CodeMirror editor / standalone <input>: Cmd/Ctrl+Backspace does NOT open menu.
 *      - Blocking aria-modal dialog: Cmd/Ctrl+Backspace does NOT open menu.
 *      - Empty composer: Cmd/Ctrl+Backspace opens menu & Esc restores focus to composer.
 *   6. Mouse click + hover submenu open/close remains intact.
 *
 * Run: node scripts/test-conversation-header-menu-electron.cjs
 */

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const root = path.resolve(__dirname, "..");

if (!process.versions.electron) {
  const webpack = require("webpack");
  const baseConfig = require(path.join(root, "config/webpack.config.js"));
  const electronBin = require("electron");
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "flops-header-menu-kb-"));
  const probeUserData = path.join(os.tmpdir(), `flops-probe-header-menu-${crypto.randomUUID()}`);
  const entryPath = path.join(workDir, "entry.jsx");
  const bundleDir = path.join(workDir, "dist");
  const htmlPath = path.join(workDir, "index.html");

  fs.writeFileSync(
    entryPath,
    `
import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import ${JSON.stringify(path.join(root, "src/app.css"))};
import ${JSON.stringify(path.join(root, "src/theme-desktop.css"))};
import ${JSON.stringify(path.join(root, "src/cowriter-desktop.css"))};
import ConversationHeaderMenu from ${JSON.stringify(path.join(root, "src/components/ConversationHeaderMenu.jsx"))};
import MiniSlateComposer from ${JSON.stringify(path.join(root, "src/components/MiniSlateComposer.jsx"))};
import { shouldToggleConversationHeaderMenuShortcut } from ${JSON.stringify(path.join(root, "src/lib/conversationHeaderMenuShortcut.mjs"))};
import { createSidebarShortcutController, isMac } from ${JSON.stringify(path.join(root, "src/shortcuts/core.mjs"))};
import { hasVisibleAriaModal, isEscClaimActive } from ${JSON.stringify(path.join(root, "src/lib/escClaimRegistry.js"))};
import { getGlobalTabFocusMode, mountGlobalTabFocusNavigation } from ${JSON.stringify(path.join(root, "src/lib/globalTabFocusNav.mjs"))};

window.__EVENTS__ = [];
window.__SHOULD_TOGGLE__ = shouldToggleConversationHeaderMenuShortcut;
window.flopsCore = {
  apiFetch: async () => ({ ok: true, status: 200, json: async () => ({ enabled: false }) }),
};

function Harness() {
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [debug, setDebug] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  const composerRef = React.useRef(null);
  const sidebarRef = React.useRef(false);
  sidebarRef.current = sidebarOpen;
  window.__COMPOSER__ = composerRef;

  window.__GET_STATE__ = () => {
    const active = document.activeElement;
    const slateEl = document.querySelector('.composer-pill [data-slate-editor="true"]');
    const badge = document.querySelector('[data-global-tab-shortcut-badge="true"]');
    const badgeVisible = Boolean(badge && !badge.hidden && badge.textContent);
    return {
      menuOpen: !!document.querySelector('.conv-header-menu-dropdown'),
      submenuOpen: !!document.querySelector('.conv-header-menu-submenu'),
      sidebarOpen: sidebarRef.current,
      debug,
      navMode: getGlobalTabFocusMode(),
      triggerHasNavFocus: Boolean(document.querySelector('.conv-header-menu-trigger[data-global-tab-nav-focus="true"]')),
      badgeVisible,
      badgeText: badgeVisible ? badge.textContent : null,
      activeText: active?.textContent?.trim() || '',
      activeId: active?.id || '',
      activeInRealComposer: Boolean(slateEl && (active === slateEl || slateEl.contains(active))),
      composerEmptyAttr: document.querySelector('.composer-pill .composer-field--slate')?.getAttribute('data-composer-empty') || null,
      composerHasPlaceholder: !!document.querySelector('.composer-pill [data-slate-placeholder]'),
      activeClass: active?.className || '',
      topHighlighted: document.querySelector('.conv-header-menu-dropdown > [data-kb-highlight], .conv-header-menu-dropdown > div > .conv-header-menu-more[data-kb-highlight]')?.textContent?.trim() || null,
      subHighlighted: document.querySelector('.conv-header-menu-submenu [data-kb-highlight]')?.textContent?.trim() || null,
      events: [...window.__EVENTS__],
    };
  };
  window.__SET_MODAL__ = (v) => setModalOpen(Boolean(v));
  window.__CLEAR_EVENTS__ = () => { window.__EVENTS__ = []; };

  useEffect(() => {
    const unmountTabNav = mountGlobalTabFocusNavigation({
      win: window,
      doc: document,
      isBlocked: () => isEscClaimActive() || hasVisibleAriaModal() || Boolean(document.querySelector('dialog:modal')),
    });
    const controller = createSidebarShortcutController({
      mac: isMac(),
      isOpen: () => sidebarRef.current,
      isBlocked: () => isEscClaimActive() || hasVisibleAriaModal(),
      onOpen: () => setSidebarOpen(true),
      onClose: () => setSidebarOpen(false),
    });
    window.addEventListener('keydown', controller.onCaptureKeyDown, true);
    window.addEventListener('keyup', controller.onCaptureKeyUp, true);
    window.addEventListener('keydown', controller.onBubbleKeyDown, false);
    window.addEventListener('keyup', controller.onBubbleKeyUp, false);
    return () => {
      unmountTabNav();
      window.removeEventListener('keydown', controller.onCaptureKeyDown, true);
      window.removeEventListener('keyup', controller.onCaptureKeyUp, true);
      window.removeEventListener('keydown', controller.onBubbleKeyDown, false);
      window.removeEventListener('keyup', controller.onBubbleKeyUp, false);
    };
  }, []);

  return (
    <div style={{ padding: 20 }}>
      <div className="conversation-bar" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 20 }}>
        <div className="conversation-tabs" style={{ display: 'inline-flex', gap: 6 }}>
          <button id="conv-tab-1" type="button" data-tab-id="conv-1" className="conversation-tab is-active">测试对话</button>
        </div>
        <div className="conversation-bar-actions" style={{ display: 'inline-flex', gap: 6 }}>
          <ConversationHeaderMenu
            conversation={{ id: 'conv-1', title: 'Test Conv', encrypted: false }}
            hasKUser={true}
            showAgentLoopDebug={debug}
            onToggleAgentLoopDebug={() => {
              setDebug((v) => !v);
              window.__EVENTS__.push('toggle-debug');
            }}
            onOpenInfo={() => window.__EVENTS__.push('open-info')}
            onRefresh={() => window.__EVENTS__.push('refresh')}
            onContinue={() => window.__EVENTS__.push('continue')}
            onOpenDiag={() => window.__EVENTS__.push('open-diag')}
            onUpgrade={() => window.__EVENTS__.push('upgrade')}
            shortcutEnabled={true}
          />
        </div>
      </div>
      <div className="composer-pill">
        <div className="composer-input-wrap">
          <MiniSlateComposer
            ref={composerRef}
            placeholder="给 Flops 发消息…"
            onChange={() => {}}
            onSend={() => {}}
          />
        </div>
      </div>
      <div className="user-bubble-edit-compose-shell">
        <div className="composer-field composer-field--slate" data-composer-empty="true">
          <div id="bubble-edit-slate" data-slate-editor="true" contentEditable suppressContentEditableWarning />
        </div>
      </div>
      <input id="standalone-input" type="text" defaultValue="" />
      <div className="cm-editor"><div id="cm-content" contentEditable suppressContentEditableWarning /></div>
      {modalOpen ? <div role="dialog" aria-modal="true" style={{ width: 200, height: 100 }}><input id="modal-input" /></div> : null}
    </div>
  );
}

createRoot(document.getElementById('root')).render(<Harness />);
`,
  );
  fs.writeFileSync(
    htmlPath,
    `<!doctype html><html><head><meta charset="utf-8" /></head><body style="margin:0"><div id="root"></div><script src="dist/bundle.js"></script></body></html>`,
  );

  const compiler = webpack({
    ...baseConfig,
    mode: "development",
    devtool: false,
    entry: entryPath,
    output: { path: bundleDir, filename: "bundle.js" },
  });

  compiler.run((err, stats) => {
    try {
      if (err) throw err;
      if (stats.hasErrors()) throw new Error(stats.toString("errors-only"));
      fs.mkdirSync(probeUserData, { recursive: true });
      const res = spawnSync(
        electronBin,
        [`--user-data-dir=${probeUserData}`, __filename],
        {
          cwd: root,
          stdio: "inherit",
          env: { ...process.env, ELECTRON_RUN_AS_NODE: "", FLOPS_HEADER_MENU_HTML: htmlPath },
        },
      );
      process.exit(res.status ?? 1);
    } catch (e) {
      console.error(e);
      process.exit(1);
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
      fs.rmSync(probeUserData, { recursive: true, force: true });
    }
  });
  return;
}

const { app, BrowserWindow } = require("electron");
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

app.whenReady().then(async () => {
  const mac = process.platform === "darwin";
  const mod = mac ? "meta" : "control";
  let win;
  const errors = [];
  try {
    win = new BrowserWindow({
      width: 860,
      height: 540,
      show: false,
      x: -4000,
      y: -4000,
      webPreferences: { contextIsolation: false, nodeIntegration: false },
    });
    win.webContents.on("console-message", (_e, level, msg) => {
      if (level >= 3) errors.push(msg);
    });
    await win.loadFile(process.env.FLOPS_HEADER_MENU_HTML);
    await wait(200);
    win.webContents.focus();
    await wait(50);

    const js = (code) => win.webContents.executeJavaScript(code, true);
    const getState = () => js(`window.__GET_STATE__()`);
    const tapKey = async (keyCode, modifiers = []) => {
      win.webContents.sendInputEvent({ type: "keyDown", keyCode, modifiers });
      win.webContents.sendInputEvent({ type: "keyUp", keyCode, modifiers });
      await wait(45);
    };

    // 1) REAL empty MiniSlateComposer (with live Slate placeholder & \uFEFF!) -> Command/Control+Backspace opens menu & highlights/focuses 1st item ("对话信息")
    await js(`window.__COMPOSER__.current.focus()`);
    await wait(40);
    let st = await getState();
    assert.equal(st.activeInRealComposer, true, "real MiniSlateComposer must hold focus");
    assert.equal(st.composerEmptyAttr, "true", "real empty Slate composer must expose data-composer-empty=true");
    assert.equal(st.composerHasPlaceholder, true, "real empty Slate composer must render live [data-slate-placeholder]");
    await tapKey("Backspace", [mod]);
    st = await getState();
    assert.equal(st.menuOpen, true, "Mod+Backspace from real empty MiniSlateComposer must open ⋯ menu");
    assert.equal(st.activeText, "对话信息", "1st enabled item must be focused on open");
    assert.equal(st.topHighlighted, "对话信息", "1st enabled item must be highlighted on open");

    // 2) ArrowDown walks through ALL Level 1 items, including walking past "更多…" without auto-opening submenu!
    await tapKey("Down");
    assert.equal((await getState()).activeText, "刷新对话");
    await tapKey("Down");
    assert.equal((await getState()).activeText, "在新对话续聊");
    await tapKey("Down");
    assert.equal((await getState()).activeText, "复制诊断资料发给开发者");
    await tapKey("Down");
    st = await getState();
    assert.equal(st.activeText, "更多…");
    assert.equal(st.submenuOpen, false, "ArrowDown onto 更多… must NOT prematurely open submenu");
    await tapKey("Down");
    assert.equal((await getState()).activeText, "升级为端到端加密", "ArrowDown past 更多… must move cleanly to next item");
    await tapKey("Up");
    assert.equal((await getState()).activeText, "更多…", "ArrowUp returns to 更多…");

    // 3) Tab on "更多…" enters Level 2 submenu, ArrowDown/Up navigates Level 2, Enter toggles debug item!
    await tapKey("Tab");
    await wait(50);
    st = await getState();
    assert.equal(st.submenuOpen, true, "Tab on 更多… must open Level 2 submenu");
    assert.equal(st.activeText, "显示代理循环调试", "entering Level 2 must focus 1st submenu item");
    assert.equal(st.subHighlighted, "显示代理循环调试");

    await tapKey("Down");
    assert.match((await getState()).activeText, /请求原文记录/, "ArrowDown inside Level 2 moves to next submenu item");
    await tapKey("Up");
    assert.equal((await getState()).activeText, "显示代理循环调试", "ArrowUp inside Level 2 returns to 1st item");
    await tapKey("Return");
    st = await getState();
    assert.equal(st.debug, true, "Enter on Level 2 item must activate toggle");
    assert.ok(st.events.includes("toggle-debug"));

    // 4) Global escClaimRegistry LIFO stack:
    //    Esc #1 -> closes ONLY Level 2 submenu, focuses "更多…", Level 1 stays open, sidebar stays closed!
    await tapKey("Escape");
    st = await getState();
    assert.equal(st.submenuOpen, false, "Esc #1 must close Level 2 submenu");
    assert.equal(st.menuOpen, true, "Esc #1 must leave Level 1 menu open");
    assert.equal(st.activeText, "更多…", "Esc #1 must restore focus to 更多…");
    assert.equal(st.sidebarOpen, false, "Esc #1 must NOT open sidebar");

    //    Esc #2 -> closes Level 1 menu, restores focus to real MiniSlateComposer, sidebar STILL stays closed!
    await tapKey("Escape");
    st = await getState();
    assert.equal(st.menuOpen, false, "Esc #2 must close Level 1 menu");
    assert.equal(st.activeInRealComposer, true, "Esc #2 must restore focus back to real MiniSlateComposer");
    assert.equal(st.sidebarOpen, false, "Esc #2 closing Level 1 must NOT open sidebar");

    //    Esc #3 -> claims released -> sidebar NOW opens cleanly!
    await tapKey("Escape");
    assert.equal((await getState()).sidebarOpen, true, "Esc #3 after claims released must open sidebar");
    await tapKey("Escape");
    assert.equal((await getState()).sidebarOpen, false, "Esc #4 closes sidebar");

    // 5) Activate Level 1 item via Enter ("刷新对话")
    await tapKey("Backspace", [mod]);
    assert.equal((await getState()).menuOpen, true);
    await tapKey("Down");
    assert.equal((await getState()).activeText, "刷新对话");
    await tapKey("Return");
    st = await getState();
    assert.equal(st.menuOpen, false, "Enter activating Level 1 item closes menu");
    assert.ok(st.events.includes("refresh"), "Enter must invoke item action");

    // 6) Toggle close via Command/Control+Backspace while open restores focus to real MiniSlateComposer
    await js(`window.__COMPOSER__.current.focus()`);
    await wait(30);
    await tapKey("Backspace", [mod]);
    assert.equal((await getState()).menuOpen, true);
    await tapKey("Backspace", [mod]);
    st = await getState();
    assert.equal(st.menuOpen, false, "second Mod+Backspace closes open menu");
    assert.equal(st.activeInRealComposer, true, "closing via Mod+Backspace restores focus to real MiniSlateComposer");

    // 7) Text-deletion conflict protection in REAL MiniSlateComposer (non-empty text, void ref pill, Win/Linux Ctrl+Backspace parity, IME, bubble-edit Slate, CodeMirror, standalone input, modal):
    // First check Windows/Linux Control+Backspace semantics against the live empty MiniSlateComposer DOM:
    assert.equal(
      await js(`(() => {
        const ed = document.querySelector('.composer-pill [data-slate-editor="true"]');
        return window.__SHOULD_TOGGLE__(
          { key: 'Backspace', code: 'Backspace', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false, target: ed },
          { mac: false, open: false, activeElement: ed },
        );
      })()`),
      true,
      "Windows/Linux Control+Backspace on real empty MiniSlateComposer must match",
    );

    await js(`(() => {
      window.__COMPOSER_MOD_BS__ = [];
      const ed = document.querySelector('.composer-pill [data-slate-editor="true"]');
      ed.addEventListener('keydown', (e) => {
        if (e.key === 'Backspace') window.__COMPOSER_MOD_BS__.push({ prevented: e.defaultPrevented });
      });
      window.__COMPOSER__.current.setPlainText('hello world');
      window.__COMPOSER__.current.focus();
    })()`);
    await wait(40);
    assert.equal((await getState()).composerEmptyAttr, "false");
    assert.equal(
      await js(`(() => {
        const ed = document.querySelector('.composer-pill [data-slate-editor="true"]');
        return window.__SHOULD_TOGGLE__(
          { key: 'Backspace', code: 'Backspace', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false, target: ed },
          { mac: false, open: false, activeElement: ed },
        );
      })()`),
      false,
      "Windows/Linux Control+Backspace on real non-empty MiniSlateComposer must yield to native word-delete",
    );
    await tapKey("Backspace", [mod]);
    assert.equal((await getState()).menuOpen, false, "Mod+Backspace in non-empty MiniSlateComposer must yield to native text delete");
    assert.deepEqual(
      await js(`window.__COMPOSER_MOD_BS__`),
      [{ prevented: false }],
      "Mod+Backspace in non-empty MiniSlateComposer must reach Slate untouched (defaultPrevented === false)",
    );

    // Real keyboard typing into empty MiniSlateComposer -> non-empty -> Mod+Backspace yields -> Backspace back to empty -> Mod+Backspace opens!
    await js(`window.__COMPOSER__.current.clear(); window.__COMPOSER__.current.focus();`);
    await wait(40);
    assert.equal((await getState()).composerEmptyAttr, "true");
    win.webContents.sendInputEvent({ type: "keyDown", keyCode: "A" });
    win.webContents.sendInputEvent({ type: "char", keyCode: "a" });
    win.webContents.sendInputEvent({ type: "keyUp", keyCode: "A" });
    await wait(60);
    assert.equal((await getState()).composerEmptyAttr, "false", "real typing into MiniSlateComposer must immediately mark composer non-empty");
    await tapKey("Backspace", [mod]);
    assert.equal((await getState()).menuOpen, false, "Mod+Backspace after real typing must yield to native text delete");
    await tapKey("Backspace");
    await wait(50);
    assert.equal((await getState()).composerEmptyAttr, "true", "deleting typed char back to empty must restore data-composer-empty=true");
    await tapKey("Backspace", [mod]);
    assert.equal((await getState()).menuOpen, true, "Mod+Backspace immediately after deleting typed char to empty must open ⋯ menu");
    await tapKey("Escape");
    assert.equal((await getState()).menuOpen, false);

    // Inline ref pill only (no plain text) in real MiniSlateComposer must still count as non-empty:
    await js(`(() => {
      window.__COMPOSER__.current.clear();
      window.__COMPOSER__.current.insertRefPill({ key: 'ref-1', kind: 'file', title: 'README.md', mention_text: '@README.md' });
      window.__COMPOSER__.current.focus();
    })()`);
    await wait(40);
    assert.equal((await getState()).composerEmptyAttr, "false", "inline ref pill must make MiniSlateComposer non-empty");
    await tapKey("Backspace", [mod]);
    assert.equal((await getState()).menuOpen, false, "Mod+Backspace with inline ref pill in MiniSlateComposer must yield to native delete");

    // Clear back to empty -> Mod+Backspace works again!
    await js(`window.__COMPOSER__.current.clear(); window.__COMPOSER__.current.focus();`);
    await wait(40);
    assert.equal((await getState()).composerEmptyAttr, "true");
    await tapKey("Backspace", [mod]);
    assert.equal((await getState()).menuOpen, true, "after clearing MiniSlateComposer back to empty, Mod+Backspace opens menu again");
    await tapKey("Escape");
    assert.equal((await getState()).menuOpen, false);

    // IME composing in empty MiniSlateComposer must NOT open menu
    await js(`(() => {
      const ed = document.querySelector('.composer-pill [data-slate-editor="true"]');
      ed.focus();
      ed.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', code: 'Backspace', metaKey: ${mac}, ctrlKey: ${!mac}, isComposing: true, bubbles: true, cancelable: true }));
    })()`);
    await wait(30);
    assert.equal((await getState()).menuOpen, false, "IME composing Mod+Backspace must NOT open menu");

    // Bubble-edit Slate (outside .composer-pill), CodeMirror, standalone input, and modal MUST NOT open menu!
    await js(`document.getElementById('bubble-edit-slate').focus()`);
    await tapKey("Backspace", [mod]);
    assert.equal((await getState()).menuOpen, false, "Mod+Backspace inside bubble-edit Slate must NOT open menu");

    await js(`document.getElementById('cm-content').focus()`);
    await tapKey("Backspace", [mod]);
    assert.equal((await getState()).menuOpen, false, "Mod+Backspace inside CodeMirror must NOT open menu");

    await js(`document.getElementById('standalone-input').focus()`);
    await tapKey("Backspace", [mod]);
    assert.equal((await getState()).menuOpen, false, "Mod+Backspace inside standalone input must NOT open menu");

    await js(`window.__SET_MODAL__(true);`);
    await wait(40);
    await js(`window.__COMPOSER__.current.focus()`);
    await tapKey("Backspace", [mod]);
    assert.equal((await getState()).menuOpen, false, "Mod+Backspace must NOT bypass visible aria-modal");
    await js(`window.__SET_MODAL__(false);`);
    await wait(40);

    // 8) Global Tab -> ⋯ trigger -> Enter / Space / ArrowDown / ArrowUp immediately focuses first (or last) enabled menu item!
    await js(`document.activeElement?.blur?.(); window.__CLEAR_EVENTS__();`);
    await wait(30);
    // Global Tab Stop #1 = conv-tab-1, Stop #2 = .conv-header-menu-trigger
    await tapKey("Tab");
    assert.equal((await getState()).activeId, "conv-tab-1", "Global Tab #1 lands on conversation tab");
    await tapKey("Tab");
    st = await getState();
    assert.match(st.activeClass, /conv-header-menu-trigger/, "Global Tab #2 must land on ⋯ trigger");
    assert.equal(st.triggerHasNavFocus, true, "⋯ trigger must have global Tab nav focus");
    assert.equal(st.badgeText, mac ? "⌘⌫" : "Ctrl+Backspace", "⋯ trigger must show shortcut badge in Tab mode");

    // 8a) Enter (with real Return + \r char sequence!) opens menu and IMMEDIATELY focuses & highlights 1st item without extra Tab, and does NOT prematurely trigger it!
    win.webContents.sendInputEvent({ type: "keyDown", keyCode: "Return" });
    win.webContents.sendInputEvent({ type: "char", keyCode: "\r" });
    win.webContents.sendInputEvent({ type: "keyUp", keyCode: "Return" });
    await wait(55);
    st = await getState();
    assert.equal(st.menuOpen, true, "Enter on ⋯ trigger must open menu");
    assert.equal(st.activeText, "对话信息", "Enter on ⋯ trigger must immediately focus 1st enabled item without extra Tab");
    assert.equal(st.topHighlighted, "对话信息", "Enter on ⋯ trigger must immediately highlight 1st enabled item");
    assert.deepEqual(st.events, [], "Enter opening menu must NOT prematurely activate 1st item");
    assert.equal(st.badgeVisible, false, "global Tab shortcut badge must hide while inside menu");

    // ArrowDown -> "更多…" -> ArrowRight enters submenu -> ArrowDown/Up -> Esc #1 (closes submenu to "更多…") -> Esc #2 (closes Level 1 to trigger, restores Tab mode) -> Esc #3 (exits Tab mode, sidebar stays closed) -> Esc #4 (opens sidebar)
    await tapKey("Down");
    assert.equal((await getState()).activeText, "刷新对话");
    await tapKey("Up");
    assert.equal((await getState()).activeText, "对话信息");
    await tapKey("End");
    assert.equal((await getState()).activeText, "升级为端到端加密");
    await tapKey("Up");
    assert.equal((await getState()).activeText, "更多…");
    await tapKey("Right");
    await wait(50);
    st = await getState();
    assert.equal(st.submenuOpen, true, "ArrowRight on 更多… opens Level 2 submenu");
    assert.equal(st.activeText, "显示代理循环调试", "entering Level 2 focuses 1st submenu item");
    await tapKey("Down");
    assert.match((await getState()).activeText, /请求原文记录/);
    await tapKey("Up");
    assert.equal((await getState()).activeText, "显示代理循环调试");

    await tapKey("Escape");
    st = await getState();
    assert.equal(st.submenuOpen, false, "Esc #1 closes ONLY Level 2 submenu");
    assert.equal(st.menuOpen, true, "Esc #1 keeps Level 1 menu open");
    assert.equal(st.activeText, "更多…", "Esc #1 returns focus to 更多…");
    assert.equal(st.sidebarOpen, false, "Esc #1 must NOT open sidebar");

    await tapKey("Escape");
    await wait(45);
    st = await getState();
    assert.equal(st.menuOpen, false, "Esc #2 closes Level 1 menu");
    assert.match(st.activeClass, /conv-header-menu-trigger/, "Esc #2 restores focus back to ⋯ trigger");
    assert.equal(st.triggerHasNavFocus, true, "Esc #2 restores global Tab nav focus on ⋯ trigger");
    assert.equal(st.badgeText, mac ? "⌘⌫" : "Ctrl+Backspace", "Esc #2 restores shortcut badge on ⋯ trigger");
    assert.equal(st.sidebarOpen, false, "Esc #2 must NOT open sidebar");

    // 8b) Space (with realistic hold delay before keyUp!) opens menu and IMMEDIATELY focuses 1st item without firing keyUp click on 1st item!
    await js(`window.__CLEAR_EVENTS__();`);
    win.webContents.sendInputEvent({ type: "keyDown", keyCode: "Space" });
    await wait(60);
    win.webContents.sendInputEvent({ type: "keyUp", keyCode: "Space" });
    await wait(55);
    st = await getState();
    assert.equal(st.menuOpen, true, "Space on ⋯ trigger must open menu");
    assert.equal(st.activeText, "对话信息", "Space on ⋯ trigger must immediately focus 1st enabled item");
    assert.equal(st.topHighlighted, "对话信息", "Space on ⋯ trigger must immediately highlight 1st enabled item");
    assert.deepEqual(st.events, [], "Space keyUp on newly focused 1st item must NOT accidentally activate it");

    // Esc closes menu back to ⋯ trigger, then Esc #3 exits global Tab mode (sidebar STILL closed), Esc #4 opens sidebar!
    await tapKey("Escape");
    await wait(45);
    st = await getState();
    assert.equal(st.menuOpen, false);
    assert.match(st.activeClass, /conv-header-menu-trigger/);
    assert.equal(st.triggerHasNavFocus, true);
    assert.equal(st.sidebarOpen, false);

    await tapKey("Escape");
    await wait(30);
    st = await getState();
    assert.equal(st.triggerHasNavFocus, false, "Esc #3 exits global Tab focus mode");
    assert.equal(st.sidebarOpen, false, "Esc #3 exiting global Tab mode must NOT open sidebar");

    await tapKey("Escape");
    assert.equal((await getState()).sidebarOpen, true, "Esc #4 after exiting Tab mode opens sidebar");
    await tapKey("Escape");
    assert.equal((await getState()).sidebarOpen, false, "Esc #5 closes sidebar");

    // 8c) ArrowUp on focused ⋯ trigger opens menu and focuses last enabled item ("升级为端到端加密")
    await tapKey("Tab");
    await tapKey("Tab");
    assert.match((await getState()).activeClass, /conv-header-menu-trigger/);
    await tapKey("Up");
    st = await getState();
    assert.equal(st.menuOpen, true, "ArrowUp on ⋯ trigger opens menu");
    assert.equal(st.activeText, "升级为端到端加密", "ArrowUp on ⋯ trigger focuses last enabled item");
    await tapKey("Escape");
    await wait(45);
    assert.equal((await getState()).menuOpen, false);

    // 9) Real mouse click on ⋯ trigger must NOT regress: opens WITHOUT forced 1st-item focus/highlight, hover opens/closes submenu, second click closes
    const triggerCenter = await js(`(() => {
      const r = document.querySelector('.conv-header-menu-trigger').getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`);
    win.webContents.sendInputEvent({ type: "mouseDown", x: triggerCenter.x, y: triggerCenter.y, button: "left", clickCount: 1 });
    win.webContents.sendInputEvent({ type: "mouseUp", x: triggerCenter.x, y: triggerCenter.y, button: "left", clickCount: 1 });
    await wait(60);
    st = await getState();
    assert.equal(st.menuOpen, true, "real mouse click must open ⋯ menu");
    assert.equal(st.topHighlighted, null, "mouse click open must NOT force keyboard highlight on 1st item");
    assert.notEqual(st.activeText, "对话信息", "mouse click open must NOT steal focus onto 1st menu item");

    const moreCenter = await js(`(() => {
      const r = document.querySelector('.conv-header-menu-more').getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`);
    win.webContents.sendInputEvent({ type: "mouseMove", x: moreCenter.x, y: moreCenter.y });
    await wait(80);
    assert.equal((await getState()).submenuOpen, true, "mouse hover on 更多… must still open submenu");
    win.webContents.sendInputEvent({ type: "mouseMove", x: 10, y: 10 });
    await wait(240);
    assert.equal((await getState()).submenuOpen, false, "mouse leave must still close submenu");

    win.webContents.sendInputEvent({ type: "mouseDown", x: triggerCenter.x, y: triggerCenter.y, button: "left", clickCount: 1 });
    win.webContents.sendInputEvent({ type: "mouseUp", x: triggerCenter.x, y: triggerCenter.y, button: "left", clickCount: 1 });
    await wait(60);
    assert.equal((await getState()).menuOpen, false, "second real mouse click on ⋯ trigger must close menu");

    assert.equal(errors.length, 0, `unexpected console errors: ${errors.join(" | ")}`);
    console.log("PASS: real Electron ConversationHeaderMenu (Global Tab + Enter/Space/ArrowUp, Mod+Backspace, text-delete safety, Level 1/2 Arrow/Tab/Enter, escClaimRegistry LIFO stack, focus restore, real mouse click & hover)");
    app.exit(0);
  } catch (err) {
    console.error("FAIL:", err);
    if (errors.length) console.error("Renderer errors:", errors);
    app.exit(1);
  } finally {
    if (win && !win.isDestroyed()) win.destroy();
  }
});

#!/usr/bin/env node
/**
 * Real webpack-bundled Electron regression test for:
 *   "First Esc in main chat composer blurs composer only (does not open Esc sidebar),
 *    allowing native Tab focus traversal across the UI; second Esc opens Esc sidebar."
 *
 * Mounts REAL `DesktopChatComposerPill` + REAL `MiniSlateComposer` + `ConversationHeaderMenu`
 * + `createSidebarShortcutController` + `commandWheelTabPreview` + `activeComposerFocusRegistry`
 * + real focusable page buttons and verifies via real `webContents.sendInputEvent`:
 *   1. Focused composer -> 1st Esc blurs composer only (sidebar stays closed).
 *   2. After blur -> native Tab / Shift+Tab flows freely across page controls (no global Tab hijack).
 *   3. 2nd Esc -> opens Esc sidebar cleanly; 3rd Esc -> closes sidebar.
 *   4. Mod+T refocuses composer cleanly; composer Tab business behavior (recommendation cycling) stays intact.
 *   5. Higher-layer consumers ALWAYS take priority without force-blurring composer:
 *      - Reply recommendation preview: Esc #1 clears recommendation (composer stays focused) -> Esc #2 blurs -> Esc #3 opens sidebar.
 *      - Slash completion menu: Esc #1 closes slash menu (composer stays focused) -> Esc #2 blurs -> Esc #3 opens sidebar; Tab selects skill.
 *      - ConversationHeaderMenu (`escClaimRegistry` LIFO): Esc #1 closes menu & restores focus -> Esc #2 blurs -> Esc #3 opens sidebar.
 *      - Tab preview session (`commandWheelTabPreview`): Esc #1 cancels preview (composer stays focused) -> Esc #2 blurs.
 *      - Visible `aria-modal` & IME composing: Esc does not blur composer or open sidebar.
 *      - Modified Escape (Command/Control+Escape): does not blur composer.
 *
 * Run: node scripts/test-composer-esc-blur-electron.cjs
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
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "flops-composer-esc-blur-"));
  const probeUserData = path.join(os.tmpdir(), `flops-probe-composer-esc-${crypto.randomUUID()}`);
  const entryPath = path.join(workDir, "entry.jsx");
  const bundleDir = path.join(workDir, "dist");
  const htmlPath = path.join(workDir, "index.html");

  fs.writeFileSync(
    entryPath,
    `
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import ${JSON.stringify(path.join(root, "src/app.css"))};
import ${JSON.stringify(path.join(root, "src/theme-desktop.css"))};
import DesktopChatComposerPill from ${JSON.stringify(path.join(root, "src/components/DesktopChatComposerPill.jsx"))};
import ConversationHeaderMenu from ${JSON.stringify(path.join(root, "src/components/ConversationHeaderMenu.jsx"))};
import { LocalDictationProvider } from ${JSON.stringify(path.join(root, "src/lib/localDictationStore.jsx"))};
import { RemoteMicProvider } from ${JSON.stringify(path.join(root, "src/lib/remoteMicStore.jsx"))};
import { activeComposerFocusRegistry, hasBlockingComposerFocusOverlay } from ${JSON.stringify(path.join(root, "src/lib/focusActiveComposer.mjs"))};
import { hasVisibleAriaModal, isEscClaimActive } from ${JSON.stringify(path.join(root, "src/lib/escClaimRegistry.js"))};
import { createConversationTabPreview, hasActiveTabPreviewSession } from ${JSON.stringify(path.join(root, "src/lib/commandWheelTabPreview.mjs"))};
import { createSidebarShortcutController, isMac } from ${JSON.stringify(path.join(root, "src/shortcuts/core.mjs"))};

window.flopsCore = {
  platform: navigator.platform.toLowerCase().includes('mac') ? 'darwin' : 'win32',
  apiFetch: async () => ({ ok: true, status: 200, json: async () => ({ enabled: false }) }),
};

// Stub fetch for /api/global-skills so real DesktopChatComposerPill slash menu loads deterministic skills
window.fetch = async (url) => {
  if (String(url).includes('/api/global-skills')) {
    return {
      ok: true,
      status: 200,
      json: async () => ({
        native_skills: [{ slug: 'research', description: 'Deep research' }],
        global_skills: [{ slug: 'summary', description: 'Quick summary' }],
      }),
    };
  }
  return { ok: true, status: 200, json: async () => ({}) };
};

const RECOMMENDATIONS = ['帮我总结一下', '列出下一步计划'];

function Harness() {
  const composerRef = useRef(null);
  const hostRef = useRef(null);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  const [recIdx, setRecIdx] = useState(-1);
  const [previewId, setPreviewId] = useState(null);
  const sidebarRef = useRef(false);
  sidebarRef.current = sidebarOpen;
  const recIdxRef = useRef(-1);
  recIdxRef.current = recIdx;
  const previewCtrlRef = useRef(null);

  window.__COMPOSER__ = composerRef;
  window.__SET_MODAL__ = (v) => setModalOpen(Boolean(v));
  window.__START_TAB_PREVIEW__ = () => {
    const mac = isMac();
    previewCtrlRef.current?.stepByKeyboard(
      1,
      { metaKey: mac, altKey: !mac, ctrlKey: false, shiftKey: false },
      { binding: mac ? 'Meta+arrowright' : 'Alt+arrowright' },
    );
  };
  window.__GET_STATE__ = () => {
    const active = document.activeElement;
    const slateEl = document.querySelector('.composer-pill [data-slate-editor="true"]');
    return {
      activeInComposer: Boolean(slateEl && (active === slateEl || slateEl.contains(active))),
      activeTag: active?.tagName || '',
      activeId: active?.id || '',
      sidebarOpen: sidebarRef.current,
      menuOpen: !!document.querySelector('.conv-header-menu-dropdown'),
      slashMenuOpen: !!document.querySelector('.slash-skill-menu'),
      recommendationIdx: recIdxRef.current,
      composerText: composerRef.current?.getText?.() || '',
      composerSkillSlug: composerRef.current?.getSkillSlug?.() || '',
      previewActive: hasActiveTabPreviewSession(),
      previewId,
    };
  };

  useEffect(() => {
    const previewCtrl = createConversationTabPreview({
      view: window,
      mac: isMac(),
      read: () => ({
        items: [{ key: 'c1' }, { key: 'c2' }],
        activeKey: 'c1',
      }),
      preview: (key) => setPreviewId(key),
      commit: () => {},
    });
    previewCtrlRef.current = previewCtrl;
    return () => {
      previewCtrl.dispose();
    };
  }, []);

  useEffect(() => {
    return activeComposerFocusRegistry.register({
      getContainer: () => hostRef.current,
      canFocus: () => true,
      focus: () => composerRef.current?.focus?.(),
    });
  }, []);

  useEffect(() => {
    const onModT = (e) => {
      const mac = isMac();
      const modMatch = mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
      if (modMatch && !e.altKey && !e.shiftKey && e.code === 'KeyT') {
        e.preventDefault();
        activeComposerFocusRegistry.focusActive({
          isBlocked: () => hasBlockingComposerFocusOverlay(document, { isEscClaimActive, hasVisibleAriaModal }),
        });
      }
    };
    window.addEventListener('keydown', onModT, true);
    return () => window.removeEventListener('keydown', onModT, true);
  }, []);

  useEffect(() => {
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
      window.removeEventListener('keydown', controller.onCaptureKeyDown, true);
      window.removeEventListener('keyup', controller.onCaptureKeyUp, true);
      window.removeEventListener('keydown', controller.onBubbleKeyDown, false);
      window.removeEventListener('keyup', controller.onBubbleKeyUp, false);
    };
  }, []);

  const handleComposerKeyDown = useCallback((e) => {
    if (e.key === 'Escape' && !e.defaultPrevented && recIdxRef.current >= 0) {
      setRecIdx(-1);
      composerRef.current?.clear?.();
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if (e.key === 'Tab' && !e.defaultPrevented && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey) {
      if (composerRef.current?.isEmpty?.() || recIdxRef.current >= 0) {
        const nextIdx = (recIdxRef.current + 1) % RECOMMENDATIONS.length;
        setRecIdx(nextIdx);
        composerRef.current?.setPlainText?.(RECOMMENDATIONS[nextIdx]);
        e.preventDefault();
      }
    }
  }, []);

  return (
    <RemoteMicProvider>
      <LocalDictationProvider>
        <div style={{ padding: 20 }}>
          <div style={{ display: 'flex', gap: 12, marginBottom: 16 }}>
            <button id="top-nav-btn-1" type="button">顶部按钮1</button>
            <button id="top-nav-btn-2" type="button">顶部按钮2</button>
            <ConversationHeaderMenu
              conversation={{ id: 'conv-1', title: 'Test', encrypted: false }}
              hasKUser={true}
              shortcutEnabled={true}
              onOpenInfo={() => {}}
              onRefresh={() => {}}
              onContinue={() => {}}
              onOpenDiag={() => {}}
              onUpgrade={() => {}}
            />
          </div>
          <div ref={hostRef}>
            <DesktopChatComposerPill
              composerRef={composerRef}
              recommendationPreview={recIdx >= 0}
              onComposerKeyDown={handleComposerKeyDown}
              onSubmit={(e) => e?.preventDefault?.()}
              placeholder="给 Flops 发消息…"
              serverBaseUrl="http://127.0.0.1"
              canSend={true}
            />
          </div>
          <div style={{ display: 'flex', gap: 12, marginTop: 16 }}>
            <button id="footer-btn-1" type="button">底部按钮1</button>
            <button id="footer-btn-2" type="button">底部按钮2</button>
          </div>
          {modalOpen ? (
            <div role="dialog" aria-modal="true" style={{ position: 'fixed', inset: 40, background: '#fff' }}>
              <button id="modal-close-btn" type="button">关闭弹窗</button>
            </div>
          ) : null}
        </div>
      </LocalDictationProvider>
    </RemoteMicProvider>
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
          env: { ...process.env, ELECTRON_RUN_AS_NODE: "", FLOPS_COMPOSER_ESC_HTML: htmlPath },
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
      width: 900,
      height: 600,
      show: false,
      x: -4000,
      y: -4000,
      webPreferences: { contextIsolation: false, nodeIntegration: false },
    });
    win.webContents.on("console-message", (_e, level, msg) => {
      if (level >= 3) errors.push(msg);
    });
    await win.loadFile(process.env.FLOPS_COMPOSER_ESC_HTML);
    await wait(250);
    win.webContents.focus();
    await wait(60);

    const js = (code) => win.webContents.executeJavaScript(code, true);
    const getState = () => js(`window.__GET_STATE__()`);
    const tapKey = async (keyCode, modifiers = []) => {
      win.webContents.sendInputEvent({ type: "keyDown", keyCode, modifiers });
      win.webContents.sendInputEvent({ type: "keyUp", keyCode, modifiers });
      await wait(55);
    };
    const typeChar = async (char) => {
      win.webContents.sendInputEvent({ type: "keyDown", keyCode: char });
      win.webContents.sendInputEvent({ type: "char", keyCode: char });
      win.webContents.sendInputEvent({ type: "keyUp", keyCode: char });
      await wait(60);
    };

    // 1) Focus real composer -> 1st Esc blurs composer ONLY (sidebar stays closed)
    await js(`window.__COMPOSER__.current.focus()`);
    await wait(50);
    let st = await getState();
    assert.equal(st.activeInComposer, true, "composer must initially hold focus");
    assert.equal(st.sidebarOpen, false);

    await tapKey("Escape");
    st = await getState();
    assert.equal(st.activeInComposer, false, "1st Esc in composer must blur composer");
    assert.equal(st.activeTag, "BODY", "blurred composer must drop focus to body");
    assert.equal(st.sidebarOpen, false, "1st Esc blurring composer must NOT open Esc sidebar");

    // 2) After blur, native Tab flows across real UI controls (no global Tab hijack!)
    const visitedIds = new Set();
    const visitedTags = new Set();
    for (let i = 0; i < 8; i += 1) {
      await tapKey("Tab");
      const cur = await getState();
      if (cur.activeId) visitedIds.add(cur.activeId);
      if (cur.activeTag) visitedTags.add(cur.activeTag);
    }
    assert.ok(
      visitedIds.has("footer-btn-1") || visitedIds.has("top-nav-btn-1"),
      `native Tab after Esc blur must traverse surrounding UI controls, got ids=${[...visitedIds]} tags=${[...visitedTags]}`,
    );
    assert.ok(visitedIds.size >= 2, `native Tab must visit multiple controls, got ${[...visitedIds]}`);

    // Shift+Tab moves backward cleanly
    await js(`document.getElementById('footer-btn-2').focus()`);
    await wait(30);
    await tapKey("Tab", ["shift"]);
    assert.equal((await getState()).activeId, "footer-btn-1", "Shift+Tab must traverse backward naturally");

    // 3) 2nd Esc (now not in composer) opens Esc sidebar; 3rd Esc closes sidebar!
    await tapKey("Escape");
    assert.equal((await getState()).sidebarOpen, true, "2nd Esc after composer blur must open Esc sidebar");
    await tapKey("Escape");
    assert.equal((await getState()).sidebarOpen, false, "next Esc closes Esc sidebar");

    // 4) Mod+T refocuses composer cleanly, and existing composer Tab recommendation cycling still works!
    await tapKey("T", [mod]);
    st = await getState();
    assert.equal(st.activeInComposer, true, "Mod+T must refocus composer cleanly after blur");
    await tapKey("Tab");
    st = await getState();
    assert.equal(st.recommendationIdx, 0, "Tab inside focused composer must still trigger reply recommendation");
    assert.equal(st.composerText, "帮我总结一下");
    assert.equal(st.activeInComposer, true, "composer stays focused on recommendation Tab");

    // 5) Reply recommendation preview priority: Esc #1 clears preview (stays focused) -> Esc #2 blurs -> Esc #3 opens sidebar!
    await tapKey("Escape");
    st = await getState();
    assert.equal(st.recommendationIdx, -1, "Esc #1 must clear recommendation preview first");
    assert.equal(st.composerText, "", "cleared recommendation preview empties composer");
    assert.equal(st.activeInComposer, true, "Esc #1 clearing recommendation must NOT blur composer");
    assert.equal(st.sidebarOpen, false, "Esc #1 clearing recommendation must NOT open sidebar");

    await tapKey("Escape");
    st = await getState();
    assert.equal(st.activeInComposer, false, "Esc #2 after recommendation cleared blurs composer");
    assert.equal(st.sidebarOpen, false, "Esc #2 blurring composer must NOT open sidebar");

    await tapKey("Escape");
    assert.equal((await getState()).sidebarOpen, true, "Esc #3 opens Esc sidebar");
    await tapKey("Escape");
    assert.equal((await getState()).sidebarOpen, false);

    // 6) Slash completion menu priority: Esc #1 closes slash menu (stays focused) -> Esc #2 blurs -> Esc #3 opens sidebar; Tab selects skill!
    await tapKey("T", [mod]);
    assert.equal((await getState()).activeInComposer, true);
    await typeChar("/");
    await wait(120);
    st = await getState();
    assert.equal(st.slashMenuOpen, true, "typing / must open slash completion menu");

    await tapKey("Escape");
    await wait(50);
    st = await getState();
    assert.equal(st.slashMenuOpen, false, "Esc #1 must close slash menu and keep it closed");
    assert.equal(st.activeInComposer, true, "Esc #1 closing slash menu must NOT blur composer");
    assert.equal(st.sidebarOpen, false, "Esc #1 closing slash menu must NOT open sidebar");

    await tapKey("Escape");
    st = await getState();
    assert.equal(st.activeInComposer, false, "Esc #2 after slash menu closed blurs composer");
    assert.equal(st.sidebarOpen, false);

    await tapKey("Escape");
    assert.equal((await getState()).sidebarOpen, true, "Esc #3 opens Esc sidebar");
    await tapKey("Escape");
    assert.equal((await getState()).sidebarOpen, false);

    // Verify slash menu Tab completion still works
    await js(`window.__COMPOSER__.current.clear(); window.__COMPOSER__.current.focus();`);
    await wait(40);
    await typeChar("/");
    await wait(120);
    assert.equal((await getState()).slashMenuOpen, true);
    await tapKey("Tab");
    await wait(60);
    st = await getState();
    assert.equal(st.composerSkillSlug, "research", "Tab in slash menu must still select highlighted skill");
    assert.equal(st.slashMenuOpen, false);

    // 7) escClaimRegistry LIFO menu (`⋯` menu) priority over composer blur
    await js(`window.__COMPOSER__.current.clear(); window.__COMPOSER__.current.focus();`);
    await wait(40);
    await tapKey("Backspace", [mod]);
    assert.equal((await getState()).menuOpen, true, "Mod+Backspace opens ⋯ menu from empty composer");
    await tapKey("Escape");
    st = await getState();
    assert.equal(st.menuOpen, false, "Esc #1 closes ⋯ menu");
    assert.equal(st.activeInComposer, true, "closing ⋯ menu restores focus to composer");
    assert.equal(st.sidebarOpen, false);
    await tapKey("Escape");
    st = await getState();
    assert.equal(st.activeInComposer, false, "Esc #2 blurs composer");
    assert.equal(st.sidebarOpen, false);
    await tapKey("Escape");
    assert.equal((await getState()).sidebarOpen, true, "Esc #3 opens sidebar");
    await tapKey("Escape");
    assert.equal((await getState()).sidebarOpen, false);

    // 8) Tab preview session (`commandWheelTabPreview`) priority over composer blur
    await tapKey("T", [mod]);
    await js(`window.__START_TAB_PREVIEW__()`);
    await wait(30);
    assert.equal((await getState()).previewActive, true);
    await tapKey("Escape");
    st = await getState();
    assert.equal(st.previewActive, false, "Esc #1 cancels active tab preview");
    assert.equal(st.activeInComposer, true, "canceling tab preview must NOT blur composer");
    assert.equal(st.sidebarOpen, false);
    await tapKey("Escape");
    assert.equal((await getState()).activeInComposer, false, "Esc #2 blurs composer");
    assert.equal((await getState()).sidebarOpen, false);

    // 9) Visible aria-modal & IME composing protection
    await tapKey("T", [mod]);
    await js(`window.__SET_MODAL__(true)`);
    await wait(40);
    await js(`window.__COMPOSER__.current.focus()`);
    await wait(30);
    await tapKey("Escape");
    st = await getState();
    assert.equal(st.activeInComposer, true, "Esc with visible aria-modal must NOT force-blur composer");
    assert.equal(st.sidebarOpen, false);
    await js(`window.__SET_MODAL__(false)`);
    await wait(40);

    await js(`(() => {
      const ed = document.querySelector('.composer-pill [data-slate-editor="true"]');
      ed.focus();
      ed.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', isComposing: true, bubbles: true, cancelable: true }));
    })()`);
    await wait(40);
    st = await getState();
    assert.equal(st.activeInComposer, true, "IME composing Esc must NOT blur composer");
    assert.equal(st.sidebarOpen, false);

    // 10) Modified Escape (Command+Escape / Control+Escape) must NOT blur composer
    await tapKey("Escape", [mod]);
    assert.equal((await getState()).activeInComposer, true, "Mod+Escape must NOT blur composer");
    assert.equal((await getState()).sidebarOpen, false);

    assert.equal(errors.length, 0, `unexpected renderer console errors: ${errors.join(" | ")}`);
    console.log("PASS: real Electron first-Esc composer blur -> native Tab traversal -> second-Esc sidebar, with slash/recommendation/menu/preview/modal/IME priorities");
    app.exit(0);
  } catch (err) {
    console.error("FAIL:", err);
    if (errors.length) console.error("Renderer errors:", errors);
    app.exit(1);
  } finally {
    if (win && !win.isDestroyed()) win.destroy();
  }
});

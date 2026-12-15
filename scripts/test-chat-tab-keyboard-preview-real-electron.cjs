#!/usr/bin/env node
/**
 * Real production-pipeline Electron regression test for top conversation tab
 * left/right keyboard preview-then-commit on modifier release.
 *
 * Mounts the ACTUAL `src/components/ChatTab.jsx` + ACTUAL `useShortcutHost`
 * (`src/shortcuts/store.js`) bundled by webpack in a real Electron BrowserWindow,
 * exercising real `win.webContents.sendInputEvent` key sequences (NO mocked
 * shortcut dispatcher or hand-rolled `isStepEvent`):
 *   1. Hold Command (Win/Linux Alt) + tap ArrowRight -> ArrowRight -> ArrowLeft:
 *      verifies `data-trackpad-preview` highlights each candidate while active tab
 *      stays unchanged, then releasing modifier commits ONCE and clears highlight.
 *   2. Step out and back onto the active tab: active tab gets `data-trackpad-preview`,
 *      releasing modifier commits 0 times and clears highlight.
 *   3. Focus inside composer `contenteditable`: Command/Alt + ArrowRight + key-repeat
 *      keeps preview alive without cancelling or over-stepping, and commits once on release.
 *   4. Command/Alt + digit (1..9) still switches immediately and cancels active preview cleanly.
 *   5. macOS Command + Arrow + wheel interop shares one unified preview session seamlessly.
 *
 * Run: node scripts/test-chat-tab-keyboard-preview-real-electron.cjs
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
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "flops-chattab-kb-preview-"));
  const probeUserData = path.join(os.tmpdir(), `flops-probe-chattab-kb-preview-${crypto.randomUUID()}`);
  const stubDir = path.join(workDir, "stubs");
  const entryPath = path.join(workDir, "entry.jsx");
  const bundleDir = path.join(workDir, "dist");
  const htmlPath = path.join(workDir, "index.html");

  fs.mkdirSync(stubDir, { recursive: true });
  fs.writeFileSync(
    path.join(stubDir, "ChatConversationPanel.jsx"),
    `import React from 'react';
export default function ChatConversationPanelStub({ conversationId, isActive }) {
  return (
    <div data-testid="panel-stub" data-conv-id={conversationId || ''} data-active={isActive ? '1' : '0'}>
      <div
        id={'composer-' + conversationId}
        className="composer-editable"
        contentEditable
        suppressContentEditableWarning
      >
        hello world
      </div>
    </div>
  );
}
`,
  );
  fs.writeFileSync(path.join(stubDir, "ProjectWorkspace.jsx"), `import React from 'react'; export default function Stub() { return null; }`);
  fs.writeFileSync(path.join(stubDir, "ProjectChatDock.jsx"), `import React from 'react'; export default function Stub() { return null; }`);
  fs.writeFileSync(path.join(stubDir, "DocsWorkspace.jsx"), `import React from 'react'; export default function Stub() { return null; }`);

  fs.writeFileSync(
    entryPath,
    `
import React, { useCallback, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import ${JSON.stringify(path.join(root, "src/app.css"))};
import ${JSON.stringify(path.join(root, "src/theme-desktop.css"))};
import { useShortcut, useShortcutHost } from ${JSON.stringify(path.join(root, "src/shortcuts/store.js"))};
import ChatTab from ${JSON.stringify(path.join(root, "src/components/ChatTab.jsx"))};

window.__SELECT_LOG__ = [];
window.__OPEN_LOG__ = [];

const INITIAL_CONVS = [
  { id: 'c1', title: 'Alpha One', updated_at: '2026-12-15T07:00:00Z' },
  { id: 'c2', title: 'Beta Two', updated_at: '2026-12-15T06:50:00Z' },
  { id: 'c3', title: 'Gamma Three', updated_at: '2026-12-15T06:40:00Z' },
];

const mockCoreApi = {
  platform: ${JSON.stringify(process.platform === "darwin" ? "darwin" : "win32")},
  getKeymap: async () => ({ overrides: {} }),
  setKeymap: async ({ overrides }) => ({ overrides }),
  getLayoutPreferences: async () => ({ ok: true, preferences: {} }),
  setLayoutPreferences: async () => ({ ok: true }),
  browser: {
    onNavigationKey: () => () => {},
  },
};

function Harness() {
  useShortcutHost(mockCoreApi);
  useShortcut('settings.open', () => {
    window.__SETTINGS_OPEN_COUNT__ = (window.__SETTINGS_OPEN_COUNT__ || 0) + 1;
  }, true);
  const [conversationId, setConversationId] = useState('c1');
  const [historyDropdownOpen, setHistoryDropdownOpen] = useState(false);
  const historyDropdownRef = useRef(null);
  const noop = useCallback(() => {}, []);
  window.__SETTINGS_OPEN_COUNT__ = window.__SETTINGS_OPEN_COUNT__ || 0;
  window.__GET_SIDEBAR_OPEN__ = () => historyDropdownOpen;

  const selectConversation = useCallback((id) => {
    window.__SELECT_LOG__.push(id);
    setConversationId(id);
  }, []);

  const openOrSelectConversation = useCallback((id) => {
    window.__OPEN_LOG__.push(id);
    setConversationId(id);
  }, []);

  window.__GET_ACTIVE_ID__ = () => conversationId;

  return (
    <div style={{ width: '100vw', height: '100vh', display: 'flex', flexDirection: 'column' }}>
      <ChatTab
        hidden={false}
        session={{ server_base_url: 'http://127.0.0.1:1', access_token: 'tok', user_id: 'u1' }}
        coreApi={mockCoreApi}
        conversationId={conversationId}
        conversationList={INITIAL_CONVS}
        historyConversations={INITIAL_CONVS}
        openTabIds={['c1', 'c2', 'c3']}
        historyDropdownOpen={historyDropdownOpen}
        setHistoryDropdownOpen={setHistoryDropdownOpen}
        historyDropdownRef={historyDropdownRef}
        selectConversation={selectConversation}
        openOrSelectConversation={openOrSelectConversation}
        onNewConversation={noop}
        onCloseConversation={noop}
        onDeleteConversation={noop}
        onRenameConversation={noop}
        onReorderConversationTabs={noop}
        onRefreshConversation={noop}
        panelStreamingById={{}}
        panelRunningTasksById={{}}
        panelUnreadById={{}}
        audibleConversations={new Set()}
        availableModels={[]}
        availableAgents={[]}
        defaultModel=""
        defaultAgent=""
        ttsAutoplay={false}
        bootRestoring={false}
        restoreError=""
      />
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
    plugins: [
      ...(baseConfig.plugins || []),
      new webpack.NormalModuleReplacementPlugin(/^\.\/ChatConversationPanel\.jsx$/, path.join(stubDir, "ChatConversationPanel.jsx")),
      new webpack.NormalModuleReplacementPlugin(/^\.\/ProjectWorkspace\.jsx$/, path.join(stubDir, "ProjectWorkspace.jsx")),
      new webpack.NormalModuleReplacementPlugin(/^\.\/ProjectChatDock\.jsx$/, path.join(stubDir, "ProjectChatDock.jsx")),
      new webpack.NormalModuleReplacementPlugin(/^\.\/DocsWorkspace\.jsx$/, path.join(stubDir, "DocsWorkspace.jsx")),
    ],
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
          env: { ...process.env, ELECTRON_RUN_AS_NODE: "", FLOPS_REAL_PREVIEW_HTML: htmlPath },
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
  const modName = mac ? "meta" : "alt";
  const modKeyCode = mac ? "Meta" : "Alt";
  let win;
  const errors = [];
  try {
    win = new BrowserWindow({
      width: 980,
      height: 620,
      show: false,
      x: -4000,
      y: -4000,
      webPreferences: { contextIsolation: false, nodeIntegration: false },
    });
    win.webContents.on("console-message", (_e, level, msg) => {
      if (level >= 3) {
        console.error("[renderer]", msg);
        errors.push(msg);
      }
    });
    await win.loadFile(process.env.FLOPS_REAL_PREVIEW_HTML);
    await wait(250);
    win.webContents.focus();
    await wait(50);

    const js = (code) => win.webContents.executeJavaScript(code, true);
    const snapshot = () =>
      js(`(() => {
        const previewEl = document.querySelector('.conversation-tab[data-trackpad-preview]');
        const previewCs = previewEl ? getComputedStyle(previewEl) : null;
        return {
          active: document.querySelector('.conversation-tab.is-active')?.dataset?.tabId || '',
          preview: previewEl?.dataset?.tabId || null,
          previewCount: document.querySelectorAll('.conversation-tab[data-trackpad-preview]').length,
          previewBoxShadow: previewCs?.boxShadow || '',
          previewOutlineStyle: previewCs?.outlineStyle || '',
          previewOutlineWidth: previewCs?.outlineWidth || '',
          hoverCardText: document.querySelector('.conversation-tab-hover-card')?.textContent?.trim() || null,
          hoverCardRect: document.querySelector('.conversation-tab-hover-card')?.getBoundingClientRect()?.toJSON() || null,
          activeElementClass: document.activeElement?.className || '',
          sidebarOpen: !!window.__GET_SIDEBAR_OPEN__?.(),
          settingsOpenCount: window.__SETTINGS_OPEN_COUNT__ || 0,
          badgeCount: document.querySelectorAll('.conversation-tab .conversation-tab-cmd-badge').length,
          arrowBadgeCount: document.querySelectorAll('.conversation-tab .conversation-tab-cmd-arrow').length,
          selects: [...window.__SELECT_LOG__],
          opens: [...window.__OPEN_LOG__],
        };
      })()`);

    const sendKey = async (type, keyCode, modifiers = []) => {
      win.webContents.sendInputEvent({ type, keyCode, modifiers });
      await wait(35);
    };

    // Wait until tabs render
    let st = await snapshot();
    assert.equal(st.active, "c1", `expected initial active tab c1, got ${JSON.stringify(st)}`);

    // 1) Hold Command (Win/Linux Alt) -> ArrowRight -> ArrowRight -> ArrowLeft -> release modifier
    await sendKey("keyDown", modKeyCode, [modName]);
    await sendKey("keyDown", "Right", [modName]);
    await sendKey("keyUp", "Right", [modName]);
    st = await snapshot();
    assert.equal(st.preview, "c2", "1st ArrowRight must preview c2 (NOT self-cancel!)");
    assert.equal(st.previewCount, 1);
    assert.match(st.previewBoxShadow, /rgba\(23,\s*23,\s*23,\s*0\.28\).*1\.5px\s+inset|inset.*1\.5px.*rgba\(23,\s*23,\s*23,\s*0\.28\)/, `light theme inactive preview must use 1.5px muted gray inset ring, got ${st.previewBoxShadow}`);
    assert.equal(st.badgeCount, 3, "holding Command/Alt must still show digit badges 1..3");
    assert.equal(st.arrowBadgeCount, 0, "holding Command/Alt must NOT render left/right arrow badges on top tabs");
    assert.equal(st.active, "c1", "active tab must NOT switch before modifier release");
    assert.deepEqual(st.selects, []);
    if (process.env.FLOPS_SHOT_DIR) {
      const img = await win.webContents.capturePage({ x: 0, y: 0, width: 560, height: 80 });
      fs.writeFileSync(path.join(process.env.FLOPS_SHOT_DIR, "light-preview.png"), img.toPNG());
    }
    await js(`document.documentElement.setAttribute('data-theme', 'dark')`);
    await wait(25);
    st = await snapshot();
    assert.match(st.previewBoxShadow, /rgba\(255,\s*255,\s*255,\s*0\.3\).*1\.5px\s+inset|inset.*1\.5px.*rgba\(255,\s*255,\s*255,\s*0\.3\)/, `dark theme inactive preview must use 1.5px muted gray inset ring, got ${st.previewBoxShadow}`);
    if (process.env.FLOPS_SHOT_DIR) {
      const img = await win.webContents.capturePage({ x: 0, y: 0, width: 560, height: 80 });
      fs.writeFileSync(path.join(process.env.FLOPS_SHOT_DIR, "dark-preview.png"), img.toPNG());
    }
    // Verify forced-colors: active restores solid Highlight outline
    win.webContents.debugger.attach("1.3");
    try {
      await win.webContents.debugger.sendCommand("Emulation.setEmulatedMedia", {
        features: [{ name: "forced-colors", value: "active" }],
      });
      await wait(30);
      const forcedSt = await snapshot();
      assert.equal(forcedSt.previewOutlineStyle, "solid", "forced-colors must restore solid outline on top preview tab");
      assert.equal(forcedSt.previewOutlineWidth, "2px", "forced-colors outline width must be 2px");
      await win.webContents.debugger.sendCommand("Emulation.setEmulatedMedia", { features: [] });
    } finally {
      win.webContents.debugger.detach();
    }
    await js(`document.documentElement.removeAttribute('data-theme')`);
    await wait(20);

    await sendKey("keyDown", "Right", [modName]);
    await sendKey("keyUp", "Right", [modName]);
    st = await snapshot();
    assert.equal(st.preview, "c3", "2nd ArrowRight must preview c3");
    assert.equal(st.active, "c1", "active tab must remain c1");

    await sendKey("keyDown", "Left", [modName]);
    await sendKey("keyUp", "Left", [modName]);
    st = await snapshot();
    assert.equal(st.preview, "c2", "ArrowLeft must step preview back to c2");
    assert.equal(st.active, "c1");
    assert.deepEqual(st.selects, []);

    await sendKey("keyUp", modKeyCode, []);
    await wait(40);
    st = await snapshot();
    assert.equal(st.active, "c2", "releasing modifier must commit c2 once");
    assert.equal(st.preview, null, "highlight must clear after commit");
    assert.deepEqual(st.selects, ["c2"]);

    // 2) Step out (c2 -> c3) and back onto active tab (c3 -> c2): active tab gets highlighted, release commits 0 times
    await sendKey("keyDown", modKeyCode, [modName]);
    await sendKey("keyDown", "Right", [modName]);
    await sendKey("keyUp", "Right", [modName]);
    assert.equal((await snapshot()).preview, "c3");
    await sendKey("keyDown", "Left", [modName]);
    await sendKey("keyUp", "Left", [modName]);
    st = await snapshot();
    assert.equal(st.preview, "c2", "returning to active tab must highlight active tab too");
    await sendKey("keyUp", modKeyCode, []);
    await wait(40);
    st = await snapshot();
    assert.equal(st.active, "c2");
    assert.equal(st.preview, null);
    assert.deepEqual(st.selects, ["c2"], "returning to active tab must NOT trigger redundant select");

    // 3) Focus inside composer contenteditable -> hold modifier + ArrowRight + OS auto-repeat -> release commits once
    await js(`document.querySelector('[data-testid="panel-stub"][data-active="1"] .composer-editable').focus()`);
    await sendKey("keyDown", modKeyCode, [modName]);
    await sendKey("keyDown", "Right", [modName]);
    await sendKey("keyDown", "Right", [modName, "isAutoRepeat"]);
    await sendKey("keyDown", "Right", [modName, "isAutoRepeat"]);
    await sendKey("keyUp", "Right", [modName]);
    st = await snapshot();
    assert.equal(st.preview, "c3", "ArrowRight from focused composer + auto-repeat must keep c3 highlighted");
    assert.equal(st.active, "c2");
    await sendKey("keyUp", modKeyCode, []);
    await wait(40);
    st = await snapshot();
    assert.equal(st.active, "c3", "releasing modifier from composer must commit c3 once");
    assert.deepEqual(st.selects, ["c2", "c3"]);

    // 4) Command/Alt + digit (1) switches immediately, and pressing digit during preview cancels preview cleanly
    await sendKey("keyDown", modKeyCode, [modName]);
    await sendKey("keyDown", "Left", [modName]);
    await sendKey("keyUp", "Left", [modName]);
    assert.equal((await snapshot()).preview, "c2");
    await sendKey("keyDown", "1", [modName]);
    await sendKey("keyUp", "1", [modName]);
    await wait(40);
    st = await snapshot();
    assert.equal(st.active, "c1", "Command/Alt+1 must switch immediately to c1");
    assert.equal(st.preview, null, "Command/Alt+1 must cancel active preview");
    await sendKey("keyUp", modKeyCode, []);
    await wait(40);
    st = await snapshot();
    assert.equal(st.active, "c1", "releasing modifier after Command/Alt+1 must NOT commit cancelled preview");

    // 5) macOS Command+Arrow + Command+wheel interop in the same hold
    if (mac) {
      await sendKey("keyDown", "Meta", ["meta"]);
      await sendKey("keyDown", "Right", ["meta"]);
      await sendKey("keyUp", "Right", ["meta"]);
      assert.equal((await snapshot()).preview, "c2", "macOS Command+ArrowRight previews c2");
      await js(`(() => {
        const el = document.querySelector('[data-testid="panel-stub"][data-active="1"]');
        el.dispatchEvent(new WheelEvent('wheel', { deltaY: 120, metaKey: true, bubbles: true, cancelable: true }));
      })()`);
      await wait(30);
      assert.equal((await snapshot()).preview, "c3", "Command+wheel in same hold advances preview c2 -> c3");
      await sendKey("keyUp", "Meta", []);
      await wait(40);
      st = await snapshot();
      assert.equal(st.active, "c3", "releasing Command after Arrow+wheel interop commits c3 once");
      assert.equal(st.preview, null);
    }

    // 6) Enter during active preview confirms immediately, blocks composer bubble, prevents double-commit on release,
    //    and allows opening a new preview session while modifier stays held; idle Enter still reaches composer!
    await js(`(() => {
      window.__COMPOSER_ENTER_COUNT__ = 0;
      const el = document.querySelector('[data-testid="panel-stub"][data-active="1"] .composer-editable');
      el.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.defaultPrevented) window.__COMPOSER_ENTER_COUNT__ += 1;
      });
      el.focus();
    })()`);
    // Idle Enter with no preview active -> MUST reach composer normally
    await sendKey("keyDown", "Return", []);
    await sendKey("keyUp", "Return", []);
    assert.equal(await js(`window.__COMPOSER_ENTER_COUNT__`), 1, "idle Enter must reach composer untouched");

    // Hold Command/Alt -> ArrowLeft (c3 -> c2) -> Enter confirms immediately without leaking to composer
    const selectsBeforeEnter = (await snapshot()).selects.length;
    await sendKey("keyDown", modKeyCode, [modName]);
    await sendKey("keyDown", "Left", [modName]);
    await sendKey("keyUp", "Left", [modName]);
    assert.equal((await snapshot()).preview, "c2");
    await sendKey("keyDown", "Return", [modName]);
    await sendKey("keyUp", "Return", [modName]);
    await wait(40);
    st = await snapshot();
    assert.equal(st.active, "c2", "Enter during preview must commit c2 immediately");
    assert.equal(st.preview, null, "Enter confirm must clear preview highlight");
    assert.equal(st.selects.length, selectsBeforeEnter + 1);
    assert.equal(await js(`window.__COMPOSER_ENTER_COUNT__`), 1, "confirm Enter must NOT leak to composer");

    // Still holding modifier -> ArrowLeft again starts a fresh preview session (c2 -> c1), then Enter confirms c1, then release does NOT double-commit
    await sendKey("keyDown", "Left", [modName]);
    await sendKey("keyUp", "Left", [modName]);
    assert.equal((await snapshot()).preview, "c1", "continuing with modifier held must start a new preview session");
    await sendKey("keyDown", "Return", [modName]);
    await sendKey("keyUp", "Return", [modName]);
    await wait(40);
    assert.equal((await snapshot()).active, "c1");
    const countAfterSecondEnter = (await snapshot()).selects.length;
    await sendKey("keyUp", modKeyCode, []);
    await wait(40);
    assert.equal((await snapshot()).selects.length, countAfterSecondEnter, "releasing modifier after Enter confirm must NOT double-commit");

    // 7) Delayed ConversationTabHoverCard during top-tab keyboard preview:
    //    - Does NOT appear immediately (< 120ms), appears after TAB_HOVER_DELAY_MS (300ms) right below previewed tab
    //    - Stepping immediately closes old card & restarts 300ms timer for new candidate
    //    - Confirm (release or Enter) & cancel (Escape / blur) close card immediately & cancel pending timer
    //    - Does NOT steal focus; real mouse hover still works identically
    await js(`document.querySelector('[data-testid="panel-stub"][data-active="1"] .composer-editable').focus()`);
    await sendKey("keyDown", modKeyCode, [modName]);
    await sendKey("keyDown", "Right", [modName]);
    await sendKey("keyUp", "Right", [modName]);
    st = await snapshot();
    assert.equal(st.preview, "c2");
    assert.equal(st.hoverCardText, null, "hover card must wait for delay instead of flashing immediately");
    assert.equal(st.activeElementClass, "composer-editable", "preview must not steal focus");

    await wait(340);
    st = await snapshot();
    assert.match(st.hoverCardText || "", /Beta Two/, "hover card must appear after 300ms delay for previewed tab c2");
    assert.equal(st.badgeCount, 3, "digit badges must remain visible alongside hover card");
    assert.equal(st.activeElementClass, "composer-editable", "opening hover card must not steal focus");
    const c2Rect = await js(`document.querySelector('.conversation-tab[data-tab-id="c2"]').getBoundingClientRect().toJSON()`);
    assert.ok(st.hoverCardRect && Math.abs(st.hoverCardRect.left - c2Rect.left) <= 2, "hover card left must align with previewed tab c2");
    assert.ok(st.hoverCardRect && st.hoverCardRect.top >= c2Rect.bottom, "hover card must appear below previewed tab c2");

    // Step c2 -> c3: old hover card closes IMMEDIATELY, then new card for c3 appears after 300ms
    await sendKey("keyDown", "Right", [modName]);
    await sendKey("keyUp", "Right", [modName]);
    st = await snapshot();
    assert.equal(st.preview, "c3");
    assert.equal(st.hoverCardText, null, "moving preview must immediately close previous hover card");
    await wait(340);
    st = await snapshot();
    assert.match(st.hoverCardText || "", /Gamma Three/, "hover card must appear for c3 after restarted 300ms delay");

    // Escape cancel WHILE STILL HOLDING Command/Alt: immediately hides hover card + outline,
    // does NOT open Esc sidebar, does NOT trigger Command+Escape Settings, and releasing modifier afterwards does NOT switch!
    await sendKey("keyDown", "Escape", [modName]);
    await sendKey("keyUp", "Escape", [modName]);
    st = await snapshot();
    assert.equal(st.preview, null, "Escape while holding modifier must clear preview outline");
    assert.equal(st.hoverCardText, null, "Escape cancel must immediately hide hover card");
    assert.equal(st.active, "c1", "Escape cancel must keep active tab c1 unchanged");
    assert.equal(st.sidebarOpen, false, "Escape cancelling preview must NOT open Esc sidebar");
    assert.equal(st.settingsOpenCount, 0, "Command+Escape cancelling preview must NOT open Settings");
    await sendKey("keyUp", modKeyCode, []);
    await wait(340);
    st = await snapshot();
    assert.equal(st.active, "c1", "releasing Command/Alt after Escape cancel must NOT switch tab");
    assert.equal(st.hoverCardText, null, "cancelled hover card timer must not reopen later");
    assert.equal(st.sidebarOpen, false, "sidebar must remain closed after Escape cancel");

    // macOS Command+wheel preview -> press Escape while holding Command -> cancels cleanly without opening sidebar or switching on release
    if (mac) {
      await sendKey("keyDown", "Meta", ["meta"]);
      await js(`(() => {
        const el = document.querySelector('[data-testid="panel-stub"][data-active="1"]');
        el.dispatchEvent(new WheelEvent('wheel', { deltaY: 120, metaKey: true, bubbles: true, cancelable: true }));
      })()`);
      await wait(340);
      assert.equal((await snapshot()).preview, "c2");
      assert.match((await snapshot()).hoverCardText || "", /Beta Two/);
      await sendKey("keyDown", "Escape", ["meta"]);
      await sendKey("keyUp", "Escape", ["meta"]);
      await sendKey("keyUp", "Meta", []);
      await wait(40);
      st = await snapshot();
      assert.equal(st.preview, null, "Escape during Command+wheel preview must clear outline");
      assert.equal(st.hoverCardText, null, "Escape during Command+wheel preview must close hover card");
      assert.equal(st.active, "c1", "Escape during Command+wheel preview must keep c1 active after Meta release");
      assert.equal(st.sidebarOpen, false, "Escape during Command+wheel preview must NOT open sidebar");
    }

    // Normal plain Escape when NO preview is active MUST still open the Esc sidebar cleanly!
    await sendKey("keyDown", "Escape", []);
    await sendKey("keyUp", "Escape", []);
    await wait(60);
    assert.equal((await snapshot()).sidebarOpen, true, "normal Escape with no active preview must still open sidebar");
    await sendKey("keyDown", "Escape", []);
    await sendKey("keyUp", "Escape", []);
    await wait(60);
    assert.equal((await snapshot()).sidebarOpen, false, "second plain Escape closes sidebar");

    // Step c1 -> c2 -> release BEFORE 300ms -> commits c2 & cancels pending hover card timer (never pops up!)
    await sendKey("keyDown", modKeyCode, [modName]);
    await sendKey("keyDown", "Right", [modName]);
    await sendKey("keyUp", "Right", [modName]);
    await sendKey("keyUp", modKeyCode, []);
    assert.equal((await snapshot()).active, "c2");
    await wait(340);
    assert.equal((await snapshot()).hoverCardText, null, "confirming on release must cancel pending hover card timer");

    // Step c2 -> c3, wait for card to open, then Enter confirm -> immediately closes hover card!
    await sendKey("keyDown", modKeyCode, [modName]);
    await sendKey("keyDown", "Right", [modName]);
    await sendKey("keyUp", "Right", [modName]);
    await wait(340);
    assert.match((await snapshot()).hoverCardText || "", /Gamma Three/);
    await sendKey("keyDown", "Return", [modName]);
    await sendKey("keyUp", "Return", [modName]);
    await wait(30);
    assert.equal((await snapshot()).active, "c3");
    assert.equal((await snapshot()).hoverCardText, null, "Enter confirm must immediately close hover card");
    await sendKey("keyUp", modKeyCode, []);

    // Real mouse hover on tab c1 still works identically (300ms delay -> shows Alpha One -> mouseleave closes)
    const c1Center = await js(`(() => {
      const r = document.querySelector('.conversation-tab[data-tab-id="c1"]').getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`);
    win.webContents.sendInputEvent({ type: "mouseMove", x: c1Center.x, y: c1Center.y });
    await wait(350);
    assert.match((await snapshot()).hoverCardText || "", /Alpha One/, "real mouse hover must still open ConversationTabHoverCard after delay");
    win.webContents.sendInputEvent({ type: "mouseMove", x: 10, y: 300 });
    await wait(60);
    assert.equal((await snapshot()).hoverCardText, null, "real mouse leave must still close ConversationTabHoverCard");

    assert.equal(errors.length, 0, `unexpected renderer console errors: ${errors.join(" | ")}`);
    console.log("PASS: real production ChatTab + useShortcutHost Electron keyboard preview (Arrow preview, release-commit, composer focus, repeat, Command+digit, Command+wheel interop)");
    app.exit(0);
  } catch (err) {
    console.error("FAIL:", err);
    app.exit(1);
  } finally {
    if (win && !win.isDestroyed()) win.destroy();
  }
});

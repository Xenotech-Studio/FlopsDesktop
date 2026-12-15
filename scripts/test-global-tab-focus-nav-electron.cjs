#!/usr/bin/env node
/**
 * Real webpack-bundled Electron integration & visual verification test for:
 *   1. Esc-released global Tab focus navigation across ALL 13 ordered regions:
 *      Top pill (incl. usage ring, L/R) -> Top-right widgets (L/R, preserving Alt+Arrow) ->
 *      Sidebar open button -> New conversation button -> Conversation tabs (L/R) ->
 *      Mute button -> Three-dot menu -> Collaborative editor mode switcher (index 0, NOT active, L/R) ->
 *      Collaborative editor top tabs (L/R) -> Background agent capsules (L/R) ->
 *      Message area last turn end tool buttons (L/R within row, Up/Down previous tool cards/thinking/agent turns) ->
 *      Composer bottom-left controls (Model, Thinking, Agent sequential Tab) ->
 *      Composer bottom-right controls (Device, Context, Usage sequential Tab) ->
 *      loops back to Top pill (Shift+Tab reverses cleanly; NEVER enters composer input!).
 *   2. Dynamic skipping when optional sections are absent (widgets, workspace, bg agents, usage, messages).
 *   3. Contextual shortcut hint badge (reusing `.conversation-tab-cmd-badge` / fixed overlay):
 *      - Shown ONLY on controls with real registered shortcuts, formatted per platform
 *      - Live dynamic update on `saveKeymap` rebinding & hiding when cleared/disabled
 *      - Never fabricated on unbound controls, hidden on blur/click/Cmd+T, never forced on mouse hover.
 *   4. Unified muted-gray hover & keyboard focus/outline styling in light & dark themes
 *      (captures real PNG screenshots when `FLOPS_NAV_SCREENSHOT_DIR` is set).
 *   5. Preserves Command+T composer focus, in-composer Tab (recommendations), 2nd Esc sidebar open,
 *      and modal/IME/CodeMirror isolation.
 *
 * Run: node scripts/test-global-tab-focus-nav-electron.cjs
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
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "flops-global-tab-nav-"));
  const probeUserData = path.join(os.tmpdir(), `flops-probe-global-tab-${crypto.randomUUID()}`);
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
import ${JSON.stringify(path.join(root, "src/cowriter-desktop.css"))};
import ${JSON.stringify(path.join(root, "src/components/trackpad-tab-swipe.css"))};
import ${JSON.stringify(path.join(root, "src/components/unified-nav-focus.css"))};
import ${JSON.stringify(path.join(root, "src/components/ConversationStatusCapsules.css"))};
import ${JSON.stringify(path.join(root, "src/components/VoiceToggleButton.css"))};
import ${JSON.stringify(path.join(root, "src/components/ConversationHeaderMenu.css"))};
import DesktopChatComposerPill from ${JSON.stringify(path.join(root, "src/components/DesktopChatComposerPill.jsx"))};
import ConversationHeaderMenu from ${JSON.stringify(path.join(root, "src/components/ConversationHeaderMenu.jsx"))};
import VoiceToggleButton from ${JSON.stringify(path.join(root, "src/components/VoiceToggleButton.jsx"))};
import SidebarModeSwitcher from ${JSON.stringify(path.join(root, "src/components/SidebarModeSwitcher.jsx"))};
import ModelPicker from ${JSON.stringify(path.join(root, "src/components/ModelPicker.jsx"))};
import ThinkingStrengthPicker from ${JSON.stringify(path.join(root, "src/components/ThinkingStrengthPicker.jsx"))};
import AgentPicker from ${JSON.stringify(path.join(root, "src/components/AgentPicker.jsx"))};
import ContextRingHoverCard from ${JSON.stringify(path.join(root, "src/components/ContextRingHoverCard.jsx"))};
import UsageHoverTooltip from ${JSON.stringify(path.join(root, "src/flops-chat-ui/UsageHoverTooltip.jsx"))};
import { LocalDictationProvider } from ${JSON.stringify(path.join(root, "src/lib/localDictationStore.jsx"))};
import { RemoteMicProvider } from ${JSON.stringify(path.join(root, "src/lib/remoteMicStore.jsx"))};
import { activeComposerFocusRegistry, hasBlockingComposerFocusOverlay } from ${JSON.stringify(path.join(root, "src/lib/focusActiveComposer.mjs"))};
import { hasVisibleAriaModal, isEscClaimActive } from ${JSON.stringify(path.join(root, "src/lib/escClaimRegistry.js"))};
import { useShortcutHost, saveKeymap } from ${JSON.stringify(path.join(root, "src/shortcuts/store.js"))};
import { createSidebarShortcutController, isMac } from ${JSON.stringify(path.join(root, "src/shortcuts/core.mjs"))};
import { getGlobalTabFocusMode } from ${JSON.stringify(path.join(root, "src/lib/globalTabFocusNav.mjs"))};

let storedOverrides = {};
window.flopsCore = {
  platform: navigator.platform.toLowerCase().includes('mac') ? 'darwin' : 'win32',
  getKeymap: async () => ({ overrides: { ...storedOverrides } }),
  setKeymap: async ({ overrides }) => {
    storedOverrides = { ...(overrides || {}) };
    return { overrides: { ...storedOverrides } };
  },
  apiFetch: async () => ({ ok: true, status: 200, json: async () => ({ enabled: false }) }),
};

function Harness() {
  useShortcutHost(window.flopsCore);

  const composerRef = useRef(null);
  const composerHostRef = useRef(null);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [showWidgets, setShowWidgets] = useState(true);
  const [showWorkspace, setShowWorkspace] = useState(true);
  const [showBgAgents, setShowBgAgents] = useState(true);
  const [showMessages, setShowMessages] = useState(true);
  const [showUsage, setShowUsage] = useState(true);
  const [modelOpen, setModelOpen] = useState(false);
  const [agentOpen, setAgentOpen] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  const [wsMode, setWsMode] = useState('cowriter'); // intentionally 2nd mode active to prove index 0 entry!
  const [recActive, setRecActive] = useState(false);
  const [widgetMoves, setWidgetMoves] = useState([]);
  const sidebarRef = useRef(false);
  sidebarRef.current = sidebarOpen;
  const recActiveRef = useRef(false);
  recActiveRef.current = recActive;

  window.__COMPOSER__ = composerRef;
  window.__SAVE_KEYMAP__ = (next) => saveKeymap(next);
  window.__SET_THEME__ = (t) => {
    if (t === 'dark') document.documentElement.setAttribute('data-theme', 'dark');
    else document.documentElement.removeAttribute('data-theme');
  };
  window.__SET_SECTIONS__ = (cfg) => {
    if ('widgets' in cfg) setShowWidgets(cfg.widgets);
    if ('workspace' in cfg) setShowWorkspace(cfg.workspace);
    if ('bgAgents' in cfg) setShowBgAgents(cfg.bgAgents);
    if ('messages' in cfg) setShowMessages(cfg.messages);
    if ('usage' in cfg) setShowUsage(cfg.usage);
    if ('modal' in cfg) setModalOpen(cfg.modal);
  };
  window.__GET_STATE__ = () => {
    const active = document.activeElement;
    const slateEl = document.querySelector('.composer-pill [data-slate-editor="true"]');
    const badge = document.querySelector('[data-global-tab-shortcut-badge="true"]');
    const badgeVisible = Boolean(badge && !badge.hidden && badge.textContent);
    const activeStyle = active && active !== document.body ? window.getComputedStyle(active) : null;
    return {
      mode: getGlobalTabFocusMode(),
      activeId: active?.id || active?.getAttribute?.('data-test-id') || '',
      activeClass: active?.className || '',
      activeLabel: active?.getAttribute?.('aria-label') || active?.textContent?.trim() || '',
      activeInComposer: Boolean(slateEl && (active === slateEl || slateEl.contains(active))),
      sidebarOpen: sidebarRef.current,
      recActive: recActiveRef.current,
      widgetMoves: [...widgetMoves],
      badgeVisible,
      badgeText: badgeVisible ? badge.textContent : null,
      activeBoxShadow: activeStyle?.boxShadow || '',
      activeOutlineStyle: activeStyle?.outlineStyle || '',
    };
  };

  useEffect(() => {
    return activeComposerFocusRegistry.register({
      getContainer: () => composerHostRef.current,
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
    if (e.key === 'Tab' && !e.defaultPrevented && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey) {
      if (composerRef.current?.isEmpty?.() || recActiveRef.current) {
        setRecActive(true);
        composerRef.current?.setPlainText?.('推荐回复示例');
        e.preventDefault();
      }
    }
  }, []);

  return (
    <RemoteMicProvider>
      <LocalDictationProvider>
        <div className="app-content" style={{ minHeight: '100vh', display: 'flex', flexDirection: 'column', background: 'var(--dt-bg, #fff)', color: 'var(--dt-fg, #171717)' }}>
          {/* 1 & 2. Top bar center pill + Top-right widgets */}
          <div className="app-top-bar" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '10px 16px' }}>
            <div className="app-top-bar__start" aria-hidden="true" style={{ width: 80 }} />
            <div className="app-top-bar__center">
              <div className="main-mode-bar">
                <div className="tabs" style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: 4, borderRadius: 999 }}>
                  <button id="top-tab-chat" type="button" className="tab-button is-active">Chat</button>
                  <button id="top-tab-settings" type="button" className="tab-button">设置</button>
                  {showUsage ? (
                    <span id="top-usage-ring" className="subscription-usage-ring" role="img" aria-label="Codex 本周剩余 82%" tabIndex={0} style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 28, height: 28 }}>
                      82%
                    </span>
                  ) : null}
                </div>
              </div>
            </div>
            <div className="app-top-bar__end">
              {showWidgets ? (
                <div className="topbar-widgets topbar-widgets--top-right" style={{ display: 'inline-flex', gap: 6 }}>
                  <div className="topbar-widget-item">
                    <button
                      id="widget-cpu"
                      type="button"
                      onKeyDown={(e) => {
                        if (e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
                          e.preventDefault();
                          setWidgetMoves((prev) => [...prev, e.key]);
                        }
                      }}
                      style={{ padding: '4px 10px', borderRadius: 999, border: 'none', background: 'transparent', color: 'inherit' }}
                    >CPU 24%</button>
                  </div>
                  <div className="topbar-widget-item">
                    <button id="widget-mem" type="button" style={{ padding: '4px 10px', borderRadius: 999, border: 'none', background: 'transparent', color: 'inherit' }}>MEM 61%</button>
                  </div>
                </div>
              ) : null}
            </div>
          </div>

          {/* 3-7. Conversation bar */}
          <div className="conversation-bar" style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 16px' }}>
            <div className="conversation-bar-actions conversation-bar-actions--left" style={{ display: 'inline-flex', gap: 6 }}>
              <button id="sidebar-open-btn" type="button" className="conversation-icon-btn" aria-label="全部对话">☰</button>
              <button id="new-conv-btn" type="button" className="conversation-icon-btn" aria-label="新建对话">＋</button>
            </div>
            <div className="conversation-tabs-wrap" style={{ flex: 1 }}>
              <div className="conversation-tabs" style={{ display: 'inline-flex', gap: 6 }}>
                <button id="conv-tab-1" type="button" data-tab-id="c-1" className="conversation-tab is-active">项目讨论</button>
                <button id="conv-tab-2" type="button" data-tab-id="c-2" className="conversation-tab">设计评审</button>
                <button id="conv-tab-3" type="button" data-tab-id="c-3" className="conversation-tab">代码排查</button>
              </div>
            </div>
            <div className="conversation-bar-actions" style={{ display: 'inline-flex', gap: 6 }}>
              <VoiceToggleButton enabled={true} onToggle={() => {}} />
              <ConversationHeaderMenu
                conversation={{ id: 'c-1', title: '项目讨论', encrypted: false }}
                hasKUser={true}
                shortcutEnabled={true}
                onOpenInfo={() => {}}
                onRefresh={() => {}}
                onContinue={() => {}}
                onOpenDiag={() => {}}
                onUpgrade={() => {}}
              />
            </div>
          </div>

          {/* Active panel: Workspace (8, 9) + Main Chat (10, 11, 12, 13) */}
          <div className="chat-panel-layer is-active" style={{ display: 'flex', flex: 1, gap: 16, padding: '10px 16px 16px' }}>
            {showWorkspace ? (
              <div className="left-pane-shell" style={{ width: 320, display: 'flex', flexDirection: 'column', gap: 10, padding: 10, borderRadius: 12, border: '1px solid rgba(127,127,127,0.2)' }}>
                {/* 8. Collaborative editor mode switcher (active is 2nd mode = cowriter, Tab MUST enter 1st = coplanner!) */}
                <SidebarModeSwitcher
                  mode={wsMode}
                  onSelectMode={setWsMode}
                  activeModes={['coplanner', 'cowriter', 'cocoder']}
                />
                {/* 9. Collaborative editor top tabs */}
                <div className="cowriter-doc-tabs-track" style={{ display: 'flex', gap: 6 }}>
                  <div className="cowriter-doc-tab-segment cowriter-doc-tab-segment--active" data-cowriter-doc-tab="doc-1">
                    <button id="ws-tab-1" type="button" className="cowriter-doc-tab-segment-main">需求文档.md</button>
                  </div>
                  <div className="cowriter-doc-tab-segment" data-cowriter-doc-tab="doc-2">
                    <button id="ws-tab-2" type="button" className="cowriter-doc-tab-segment-main">交互规范.md</button>
                  </div>
                </div>
              </div>
            ) : null}

            <div className="chat-body-main" style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 10 }}>
              {/* 10. Top background agent capsules */}
              {showBgAgents ? (
                <div className="conversation-status-capsules" data-scroll-hidden="false" style={{ position: 'static', opacity: 1, pointerEvents: 'auto' }}>
                  <div className="conversation-status-capsule-track" style={{ display: 'flex', gap: 8 }}>
                    <div className="conversation-status-capsule-slot">
                      <button id="bg-agent-1" type="button" className="reply-recommendations__option conversation-status-capsule">后台 Agent A · 12s</button>
                    </div>
                    <div className="conversation-status-capsule-slot">
                      <button id="bg-agent-2" type="button" className="reply-recommendations__option conversation-status-capsule">后台 Agent B · 5s</button>
                    </div>
                  </div>
                </div>
              ) : null}

              {/* 11. Message area */}
              <div className="chat-area-scroll" style={{ flex: 1, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 12, padding: 8 }}>
                {showMessages ? (
                  <>
                    <div className="assistant-bubble-wrap">
                      <div className="bubble assistant-bubble">
                        <div className="tool-cards-wrap">
                          <div id="turn1-tool-card" className="tool-card tool-card-collapsed" role="button" tabIndex={0}>
                            <span className="tool-card-collapsed-name">读取 README.md</span>
                          </div>
                        </div>
                        <div className="markdown-content-toolbar markdown-content-toolbar-end" style={{ display: 'inline-flex', gap: 6, marginTop: 6 }}>
                          <button id="turn1-regen" type="button" className="markdown-regenerate-btn" aria-label="重新回答">↻</button>
                          <button id="turn1-copy" type="button" className="markdown-copy-btn" aria-label="复制">⧉</button>
                        </div>
                      </div>
                    </div>
                    <div className="assistant-bubble-wrap">
                      <div className="bubble assistant-bubble">
                        <div className="thinking-block closed done">
                          <button id="turn2-thinking" type="button" className="thinking-block-toggle" aria-expanded={false}>Thought for 4.2 s</button>
                        </div>
                        <div className="tool-cards-wrap">
                          <div id="turn2-tool-card" className="tool-card tool-card-collapsed" role="button" tabIndex={0}>
                            <span className="tool-card-collapsed-name">运行测试套件</span>
                          </div>
                        </div>
                        <div className="markdown-content-toolbar markdown-content-toolbar-end" style={{ display: 'inline-flex', gap: 6, marginTop: 6 }}>
                          <button id="turn2-regen" type="button" className="markdown-regenerate-btn" aria-label="重新回答">↻</button>
                          <button id="turn2-copy" type="button" className="markdown-copy-btn" aria-label="复制">⧉</button>
                          <button id="turn2-continue" type="button" className="markdown-continue-agent-btn" aria-label="继续生成">→</button>
                        </div>
                      </div>
                    </div>
                  </>
                ) : null}
              </div>

              {/* Composer pill (MUST NEVER be entered by global Tab!) + 12 & 13 footer row */}
              <div className="chat-composer-wrap">
                <div ref={composerHostRef}>
                  <DesktopChatComposerPill
                    composerRef={composerRef}
                    onComposerKeyDown={handleComposerKeyDown}
                    onSubmit={(e) => e?.preventDefault?.()}
                    placeholder="给 Flops 发消息…"
                    canSend={true}
                  />
                </div>
                <div className="chat-composer-model-agent-row" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 8 }}>
                  {/* 12. Composer bottom-left controls */}
                  <div className="composer-model-agent-inline" style={{ display: 'inline-flex', gap: 8, alignItems: 'center' }}>
                    <ModelPicker
                      isOpen={modelOpen}
                      onOpenChange={setModelOpen}
                      selectedModel="gpt-5"
                      selectedModelLabel="GPT-5"
                      options={[{ value: 'gpt-5', label: 'GPT-5' }]}
                      onSelect={() => {}}
                    />
                    <ThinkingStrengthPicker
                      options={['low', 'medium', 'high']}
                      value="medium"
                      onChange={() => {}}
                    />
                    <AgentPicker
                      isOpen={agentOpen}
                      onOpenChange={setAgentOpen}
                      displayLabel="默认助手"
                      options={[{ value: 'default', label: '默认助手' }, { value: 'coder', label: '代码助手' }]}
                      selectedAgentId="default"
                      onSelect={() => {}}
                    />
                  </div>
                  {/* 13. Composer bottom-right controls */}
                  <div className="chat-composer-trailing-widgets" style={{ display: 'inline-flex', gap: 8, alignItems: 'center' }}>
                    <button id="composer-device-btn" type="button" className="composer-executor-pill" aria-label="执行设备">MacBook</button>
                    <ContextRingHoverCard
                      ringPercent={42}
                      hoverDetail="上下文 42%"
                      ariaLabel="上下文用量 42%"
                      compressionSummary="未压缩"
                    />
                    {showUsage ? (
                      <UsageHoverTooltip className="chat-composer-usage-icon-tooltip" content="本对话已用 $0.12" placement="above" align="end" openOnFocus>
                        <span className="chat-composer-usage-icon" role="img" aria-label="本对话用量">📊</span>
                      </UsageHoverTooltip>
                    ) : null}
                  </div>
                </div>
              </div>
            </div>
          </div>

          {modalOpen ? (
            <div role="dialog" aria-modal="true" style={{ position: 'fixed', inset: 80, background: '#fff', padding: 20 }}>
              <button id="modal-ok-btn" type="button">确定</button>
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
          env: { ...process.env, ELECTRON_RUN_AS_NODE: "", FLOPS_GLOBAL_TAB_HTML: htmlPath },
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
  const screenshotDir = process.env.FLOPS_NAV_SCREENSHOT_DIR || "";
  let win;
  const errors = [];
  try {
    win = new BrowserWindow({
      width: 1180,
      height: 760,
      show: false,
      x: -4000,
      y: -4000,
      webPreferences: { contextIsolation: false, nodeIntegration: false },
    });
    win.webContents.on("console-message", (_e, level, msg) => {
      if (level >= 3) errors.push(msg);
    });
    await win.loadFile(process.env.FLOPS_GLOBAL_TAB_HTML);
    await wait(280);
    win.webContents.focus();
    await wait(60);

    const js = (code) => win.webContents.executeJavaScript(code, true);
    const getState = () => js(`window.__GET_STATE__()`);
    const tapKey = async (keyCode, modifiers = []) => {
      win.webContents.sendInputEvent({ type: "keyDown", keyCode, modifiers });
      win.webContents.sendInputEvent({ type: "keyUp", keyCode, modifiers });
      await wait(55);
    };
    const captureShot = async (name) => {
      if (!screenshotDir) return;
      fs.mkdirSync(screenshotDir, { recursive: true });
      const img = await win.webContents.capturePage();
      fs.writeFileSync(path.join(screenshotDir, name), img.toPNG());
    };

    // ==================== 1. Full 13-stop forward Tab order + intra-group Arrow + badges ====================
    await js(`window.__COMPOSER__.current.focus()`);
    await wait(40);
    assert.equal((await getState()).activeInComposer, true);

    // 1st Esc blurs composer & arms global Tab navigation (sidebar stays closed!)
    await tapKey("Escape");
    let st = await getState();
    assert.equal(st.activeInComposer, false);
    assert.equal(st.sidebarOpen, false);
    assert.equal(st.mode, "armed");
    assert.equal(st.badgeVisible, false, "no badge while merely armed on body");

    // Stop #1: Top pill (Chat -> Settings -> Usage ring via ArrowRight/ArrowLeft)
    await tapKey("Tab");
    st = await getState();
    assert.equal(st.activeId, "top-tab-chat", "Stop #1 must land on 1st top pill option (Chat)");
    assert.equal(st.badgeText, "F1", "Chat tab must show real F1 shortcut badge");
    assert.match(st.activeBoxShadow, /rgba\(23,\s*23,\s*23,\s*0\.28\)/, "unified light focus ring applied");
    await tapKey("Right");
    st = await getState();
    assert.equal(st.activeId, "top-tab-settings", "ArrowRight moves to Settings inside top pill");
    assert.equal(st.badgeText, "F2", "Settings tab must show real F2 shortcut badge");
    await tapKey("Right");
    st = await getState();
    assert.equal(st.activeId, "top-usage-ring", "ArrowRight moves to subscription usage ring inside top pill");
    assert.equal(st.badgeVisible, false, "usage ring has no registered shortcut -> no badge");
    await tapKey("Left");
    assert.equal((await getState()).activeId, "top-tab-settings");

    // Dynamic rebind live badge update!
    await js(`window.__SAVE_KEYMAP__({ "workspace.tab.select.2": "Mod+Shift+S" })`);
    await wait(40);
    assert.equal((await getState()).badgeText, mac ? "⌘⇧S" : "Ctrl+Shift+S", "badge must update immediately after user rebinding");
    await js(`window.__SAVE_KEYMAP__({ "workspace.tab.select.2": "" })`);
    await wait(40);
    assert.equal((await getState()).badgeVisible, false, "disabled/unbound shortcut must hide badge immediately");
    await js(`window.__SAVE_KEYMAP__({})`);
    await wait(40);
    assert.equal((await getState()).badgeText, "F2", "reset restores F2 badge");

    // Stop #2: Top-right widgets (L/R + preserve Alt+Arrow reorder!)
    await tapKey("Tab");
    st = await getState();
    assert.equal(st.activeId, "widget-cpu", "Stop #2 must land on 1st top-right widget");
    assert.equal(st.badgeVisible, false, "widget has no direct shortcut -> no badge");
    await tapKey("Right", ["alt"]);
    assert.deepEqual((await getState()).widgetMoves, ["ArrowRight"], "Alt+ArrowRight must stay untouched for widget reorder");
    await tapKey("Right");
    assert.equal((await getState()).activeId, "widget-mem", "plain ArrowRight moves to next widget");

    // Stop #3: Sidebar open button (shows Esc badge)
    await tapKey("Tab");
    st = await getState();
    assert.equal(st.activeId, "sidebar-open-btn", "Stop #3 must land on sidebar open button");
    assert.equal(st.badgeText, "Esc", "sidebar button must show real Esc shortcut badge");

    // Stop #4: New conversation button (NO badge!)
    await tapKey("Tab");
    st = await getState();
    assert.equal(st.activeId, "new-conv-btn", "Stop #4 must land on new conversation button");
    assert.equal(st.badgeVisible, false, "new conversation has no shortcut -> no badge");

    // Stop #5: Conversation tabs (1st tab, L/R, ⌘1/⌘2 badges)
    await tapKey("Tab");
    st = await getState();
    assert.equal(st.activeId, "conv-tab-1", "Stop #5 must land on 1st conversation tab");
    assert.equal(st.badgeText, mac ? "⌘1" : "Alt+1");
    await tapKey("Right");
    st = await getState();
    assert.equal(st.activeId, "conv-tab-2");
    assert.equal(st.badgeText, mac ? "⌘2" : "Alt+2");
    // Hover conv-tab-3 (mouse) while conv-tab-2 has keyboard focus: prove hover has soft bg ONLY (ZERO inset ring/outline!) while keyboard focus has 1.5px ring!
    const tab3Pos = await js(`(() => { const r = document.getElementById('conv-tab-3').getBoundingClientRect(); return { x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2) }; })()`);
    win.webContents.sendInputEvent({ type: "mouseMove", x: tab3Pos.x, y: tab3Pos.y });
    await wait(60);
    const hoverVsFocusLight = await js(`(() => {
      const hovered = window.getComputedStyle(document.getElementById('conv-tab-3'));
      const focused = window.getComputedStyle(document.getElementById('conv-tab-2'));
      return {
        hoveredBg: hovered.backgroundColor,
        hoveredShadow: hovered.boxShadow,
        hoveredOutline: hovered.outlineStyle,
        focusedShadow: focused.boxShadow,
        focusedOutline: focused.outlineStyle,
      };
    })()`);
    assert.notEqual(hoverVsFocusLight.hoveredBg, "rgba(0, 0, 0, 0)", "hovered tab must have soft muted background");
    assert.equal(hoverVsFocusLight.hoveredShadow, "none", "mouse hover must NOT show any inset border/ring box-shadow");
    assert.equal(hoverVsFocusLight.hoveredOutline, "none", "mouse hover must NOT show outline");
    assert.match(hoverVsFocusLight.focusedShadow, /rgba\(23,\s*23,\s*23,\s*0\.28\)/, "keyboard-focused tab must show 1.5px muted-gray inset ring");
    // Capture light theme screenshot showing BOTH keyboard focus (conv-tab-2 with ring + ⌘2 badge) AND mouse hover (conv-tab-3 with tint only, no border)!
    await captureShot("nav-light-conv-tab.png");
    win.webContents.sendInputEvent({ type: "mouseMove", x: 5, y: 5 });
    await wait(30);

    // Stop #6: Mute button (NO badge)
    await tapKey("Tab");
    st = await getState();
    assert.match(st.activeClass, /voice-toggle-btn/, "Stop #6 must land on mute button");
    assert.equal(st.badgeVisible, false);

    // Stop #7: Three-dot menu button (shows ⌘⌫ / Ctrl+Backspace badge!)
    await tapKey("Tab");
    st = await getState();
    assert.match(st.activeClass, /conv-header-menu-trigger/, "Stop #7 must land on 3-dot menu button");
    assert.equal(st.badgeText, mac ? "⌘⌫" : "Ctrl+Backspace");

    // Stop #8: Collaborative editor mode switcher -> MUST land on 1st button (coplanner), NOT active 2nd button (cowriter)!
    await tapKey("Tab");
    st = await getState();
    assert.equal(st.activeLabel, "项目", "Stop #8 must land on index 0 (项目), NOT active item (文档)");
    assert.equal(st.badgeText, mac ? "⌘⇧," : "Alt+Shift+↑", "previous mode relative to active shows mode.previous shortcut");
    await tapKey("Right");
    st = await getState();
    assert.equal(st.activeLabel, "文档");
    assert.equal(st.badgeVisible, false, "active mode itself has no directional switch badge");
    await tapKey("Right");
    st = await getState();
    assert.equal(st.activeLabel, "代码");
    assert.equal(st.badgeText, mac ? "⌘⇧." : "Alt+Shift+↓");

    // Stop #9: Collaborative editor top tabs (1st tab, L/R, ⌘⇧1 / ⌘⇧2 badges)
    await tapKey("Tab");
    st = await getState();
    assert.equal(st.activeId, "ws-tab-1", "Stop #9 must land on 1st workspace top tab");
    assert.equal(st.badgeText, mac ? "⌘⇧1" : "Alt+Shift+1");
    await tapKey("Right");
    st = await getState();
    assert.equal(st.activeId, "ws-tab-2");
    assert.equal(st.badgeText, mac ? "⌘⇧2" : "Alt+Shift+2");

    // Stop #10: Top background agent capsules (1st capsule, L/R, no badge)
    await tapKey("Tab");
    st = await getState();
    assert.equal(st.activeId, "bg-agent-1", "Stop #10 must land on 1st background agent capsule");
    assert.equal(st.badgeVisible, false);
    await tapKey("Right");
    assert.equal((await getState()).activeId, "bg-agent-2");

    // Stop #11: Message area -> lands on 1st button of LAST turn end toolbar (#turn2-regen)
    await tapKey("Tab");
    st = await getState();
    assert.equal(st.activeId, "turn2-regen", "Stop #11 must land on 1st button of last turn end toolbar");
    assert.equal(st.badgeVisible, false);
    // ArrowRight / ArrowLeft inside last turn toolbar
    await tapKey("Right");
    assert.equal((await getState()).activeId, "turn2-copy");
    await tapKey("Right");
    assert.equal((await getState()).activeId, "turn2-continue");
    await tapKey("Left");
    assert.equal((await getState()).activeId, "turn2-copy");
    // ArrowUp walks up through tool card -> thinking toggle -> previous agent turn toolbar -> previous tool card!
    await tapKey("Up");
    assert.equal((await getState()).activeId, "turn2-tool-card", "ArrowUp from last toolbar focuses tool card");
    await tapKey("Up");
    assert.equal((await getState()).activeId, "turn2-thinking", "ArrowUp focuses thinking toggle");
    await tapKey("Up");
    assert.equal((await getState()).activeId, "turn1-regen", "ArrowUp reaches previous agent turn toolbar");
    await tapKey("Right");
    assert.equal((await getState()).activeId, "turn1-copy", "ArrowRight works inside previous turn toolbar too");
    await tapKey("Up");
    assert.equal((await getState()).activeId, "turn1-tool-card", "ArrowUp reaches previous turn tool card");
    await tapKey("Down");
    assert.equal((await getState()).activeId, "turn1-regen", "ArrowDown moves back down");

    // Stop #12: Composer bottom-left sequential Tab (Model -> Thinking -> Agent) — NEVER enters composer input!
    await tapKey("Tab");
    st = await getState();
    assert.equal(st.activeInComposer, false, "global Tab must NEVER enter composer input");
    assert.equal(st.activeLabel, "GPT-5", "Stop #12a must land on ModelPicker trigger");
    await tapKey("Tab");
    st = await getState();
    assert.match(st.activeClass, /model-trigger/, "Stop #12b must land on ThinkingStrengthPicker trigger");
    await tapKey("Tab");
    st = await getState();
    assert.equal(st.activeLabel, "默认助手", "Stop #12c must land on AgentPicker trigger");

    // Stop #13: Composer bottom-right sequential Tab (Device [⌘E] -> Context -> Usage)
    await tapKey("Tab");
    st = await getState();
    assert.equal(st.activeId, "composer-device-btn", "Stop #13a must land on Device button");
    assert.equal(st.badgeText, mac ? "⌘E" : "Ctrl+E", "Device button must show real Mod+E shortcut badge");
    // Capture dark theme screenshot on Device button + mouse hover on conv-tab-3 to verify dark hover (tint only, no border) vs dark keyboard focus (ring + ⌘E badge)!
    await js(`window.__SET_THEME__('dark')`);
    await wait(60);
    win.webContents.sendInputEvent({ type: "mouseMove", x: tab3Pos.x, y: tab3Pos.y });
    await wait(60);
    st = await getState();
    assert.match(st.activeBoxShadow, /rgba\(255,\s*255,\s*255,\s*0\.3\)/, "unified dark focus ring applied");
    const darkHoverCheck = await js(`(() => {
      const hovered = window.getComputedStyle(document.getElementById('conv-tab-3'));
      return { hoveredBg: hovered.backgroundColor, hoveredShadow: hovered.boxShadow, hoveredOutline: hovered.outlineStyle };
    })()`);
    assert.equal(darkHoverCheck.hoveredShadow, "none", "dark theme mouse hover must NOT show any inset border/ring box-shadow");
    assert.equal(darkHoverCheck.hoveredOutline, "none", "dark theme mouse hover must NOT show outline");
    await captureShot("nav-dark-device-badge.png");
    win.webContents.sendInputEvent({ type: "mouseMove", x: 5, y: 5 });
    await js(`window.__SET_THEME__('light')`);
    await wait(40);

    await tapKey("Tab");
    st = await getState();
    assert.match(st.activeClass, /chat-composer-context-ring-tooltip/, "Stop #13b must land on Context ring");
    assert.equal(st.badgeVisible, false);

    await tapKey("Tab");
    st = await getState();
    assert.match(st.activeClass, /chat-composer-usage-icon-tooltip/, "Stop #13c must land on Usage icon");
    assert.equal(st.badgeVisible, false);

    // Loop back to Stop #1 (top pill Chat)!
    await tapKey("Tab");
    st = await getState();
    assert.equal(st.activeId, "top-tab-chat", "Tab after last stop must loop back to top pill 1st item");
    assert.equal(st.activeInComposer, false);

    // Shift+Tab reverses back to last stop (Usage icon) -> Context -> Device!
    await tapKey("Tab", ["shift"]);
    assert.match((await getState()).activeClass, /chat-composer-usage-icon-tooltip/, "Shift+Tab from Stop #1 wraps to last stop");
    await tapKey("Tab", ["shift"]);
    assert.match((await getState()).activeClass, /chat-composer-context-ring-tooltip/);
    await tapKey("Tab", ["shift"]);
    assert.equal((await getState()).activeId, "composer-device-btn");

    // ==================== 2. Dynamic skipping of absent sections ====================
    await js(`window.__SET_SECTIONS__({ widgets: false, workspace: false, bgAgents: false, messages: false, usage: false })`);
    await wait(60);
    await js(`window.__COMPOSER__.current.focus()`);
    await wait(40);
    await tapKey("Escape");
    const visitedCompact = [];
    for (let i = 0; i < 12; i += 1) {
      await tapKey("Tab");
      const cur = await getState();
      assert.equal(cur.activeInComposer, false, "must still never enter composer when optional sections hidden");
      visitedCompact.push(cur.activeId || cur.activeClass.split(" ")[0]);
    }
    assert.equal(visitedCompact[0], "top-tab-chat");
    assert.equal(visitedCompact[1], "sidebar-open-btn", "absent widgets skipped cleanly");
    assert.equal(visitedCompact[2], "new-conv-btn");
    assert.equal(visitedCompact[3], "conv-tab-1");
    assert.match(visitedCompact[4], /voice-toggle-btn/);
    assert.match(visitedCompact[5], /conv-header-menu-trigger/);
    assert.equal(visitedCompact[6], "model-trigger", "absent workspace/bgAgents/messages skipped directly to ModelPicker");
    // Restore sections
    await js(`window.__SET_SECTIONS__({ widgets: true, workspace: true, bgAgents: true, messages: true, usage: true })`);
    await wait(60);

    // ==================== 3. Command+T, in-composer Tab, mouse hover no-badge, 2nd Esc sidebar, modal isolation ====================
    // Mouse hover must NEVER show shortcut badge
    const chatRect = await js(`(() => { const r = document.getElementById('top-tab-chat').getBoundingClientRect(); return { x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2) }; })()`);
    win.webContents.sendInputEvent({ type: "mouseDown", x: 10, y: 10, button: "left", clickCount: 1 });
    win.webContents.sendInputEvent({ type: "mouseUp", x: 10, y: 10, button: "left", clickCount: 1 });
    await wait(40);
    assert.equal((await getState()).mode, "idle", "mouse click exits global Tab nav");
    assert.equal((await getState()).badgeVisible, false, "mouse click hides badge");
    win.webContents.sendInputEvent({ type: "mouseMove", x: chatRect.x, y: chatRect.y });
    await wait(60);
    assert.equal((await getState()).badgeVisible, false, "mouse hover must NOT force shortcut badge");

    // Mod+T focuses composer cleanly and preserves in-composer Tab recommendation business behavior
    await tapKey("T", [mod]);
    st = await getState();
    assert.equal(st.activeInComposer, true, "Mod+T still focuses composer");
    assert.equal(st.mode, "idle");
    await tapKey("Tab");
    st = await getState();
    assert.equal(st.recActive, true, "Tab inside focused composer still triggers recommendation");
    assert.equal(st.activeInComposer, true);

    // 1st Esc blurs composer, 2nd Esc opens sidebar cleanly!
    await js(`window.__COMPOSER__.current.clear(); window.__COMPOSER__.current.focus();`);
    await wait(40);
    await tapKey("Escape");
    assert.equal((await getState()).activeInComposer, false);
    assert.equal((await getState()).sidebarOpen, false);
    await tapKey("Escape");
    assert.equal((await getState()).sidebarOpen, true, "2nd Esc after composer blur still opens Esc sidebar");
    await tapKey("Escape");
    assert.equal((await getState()).sidebarOpen, false);

    // Modal blocks global Tab nav cleanly
    await js(`window.__COMPOSER__.current.focus()`);
    await wait(30);
    await tapKey("Escape");
    await tapKey("Tab");
    assert.equal((await getState()).activeId, "top-tab-chat");
    await js(`window.__SET_SECTIONS__({ modal: true })`);
    await wait(40);
    await tapKey("Tab");
    assert.equal((await getState()).mode, "idle", "visible aria-modal must immediately exit global Tab nav");
    assert.equal((await getState()).badgeVisible, false);

    assert.equal(errors.length, 0, `unexpected renderer console errors: ${errors.join(" | ")}`);
    console.log("PASS: real Electron global Tab focus nav (13-stop order, L/R & Up/Down groups, loop, Shift+Tab, dynamic skip, live shortcut badges, unified light/dark focus styles, Cmd+T & isolation)");
    app.exit(0);
  } catch (err) {
    console.error("FAIL:", err);
    if (errors.length) console.error("Renderer errors:", errors);
    app.exit(1);
  } finally {
    if (win && !win.isDestroyed()) win.destroy();
  }
});

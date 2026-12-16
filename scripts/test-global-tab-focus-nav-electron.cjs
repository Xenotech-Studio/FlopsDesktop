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
import ${JSON.stringify(path.join(root, "src/flops-chat-ui/BackgroundTasksPill.css"))};
import DesktopChatComposerPill from ${JSON.stringify(path.join(root, "src/components/DesktopChatComposerPill.jsx"))};
import ConversationHeaderMenu from ${JSON.stringify(path.join(root, "src/components/ConversationHeaderMenu.jsx"))};
import VoiceToggleButton from ${JSON.stringify(path.join(root, "src/components/VoiceToggleButton.jsx"))};
import SidebarModeSwitcher from ${JSON.stringify(path.join(root, "src/components/SidebarModeSwitcher.jsx"))};
import ModelPicker from ${JSON.stringify(path.join(root, "src/components/ModelPicker.jsx"))};
import ThinkingStrengthPicker from ${JSON.stringify(path.join(root, "src/components/ThinkingStrengthPicker.jsx"))};
import AgentPicker from ${JSON.stringify(path.join(root, "src/components/AgentPicker.jsx"))};
import BackgroundTasksPill from ${JSON.stringify(path.join(root, "src/flops-chat-ui/BackgroundTasksPill.jsx"))};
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
  const [welcomeLayout, setWelcomeLayout] = useState(false);
  const [modelOpen, setModelOpen] = useState(false);
  const [agentOpen, setAgentOpen] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  const [wsMode, setWsMode] = useState('cowriter'); // intentionally 2nd mode active to prove index 0 entry!
  const [recActive, setRecActive] = useState(false);
  const [hasRecSuggestions, setHasRecSuggestions] = useState(true);
  const [continuationCount, setContinuationCount] = useState(0);
  const [directMenuOpen, setDirectMenuOpen] = useState(false);
  const [directSelectedCount, setDirectSelectedCount] = useState(0);
  const [widgetMoves, setWidgetMoves] = useState([]);
  const [compactCalls, setCompactCalls] = useState(0);
  const [summaryCalls, setSummaryCalls] = useState(0);
  const [selectedModel, setSelectedModel] = useState('gpt-5');
  const sidebarRef = useRef(false);
  sidebarRef.current = sidebarOpen;
  const recActiveRef = useRef(false);
  recActiveRef.current = recActive;
  const hasRecSuggestionsRef = useRef(true);
  hasRecSuggestionsRef.current = hasRecSuggestions;
  const directMenuOpenRef = useRef(false);
  directMenuOpenRef.current = directMenuOpen;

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
    if ('welcomeLayout' in cfg) setWelcomeLayout(cfg.welcomeLayout);
    if ('hasRecSuggestions' in cfg) {
      setHasRecSuggestions(Boolean(cfg.hasRecSuggestions));
      if (!cfg.hasRecSuggestions) setRecActive(false);
    }
    if ('directMenuOpen' in cfg) setDirectMenuOpen(Boolean(cfg.directMenuOpen));
  };
  window.__GET_STATE__ = () => {
    const active = document.activeElement;
    const slateEl = document.querySelector('.composer-pill [data-slate-editor="true"]');
    const badge = document.querySelector('[data-global-tab-shortcut-badge="true"]');
    const badgeVisible = Boolean(badge && !badge.hidden && badge.textContent);
    const activeStyle = active && active !== document.body ? window.getComputedStyle(active) : null;
    const leftInline = document.querySelector('.composer-model-agent-inline');
    const contextPanel = document.querySelector('.context-ring-hover-panel');
    const extremeMenu = document.querySelector('.context-ring-compact-menu');
    const activeSettleEl = document.querySelector('[data-global-tab-nav-settle="true"]');
    return {
      mode: getGlobalTabFocusMode(),
      activeId: active?.id || active?.getAttribute?.('data-test-id') || '',
      activeTag: active?.tagName || '',
      activeIsBody: active === document.body || active === document.documentElement || !active,
      activeHasNavFocusAttr: Boolean(document.querySelector('[data-global-tab-nav-focus="true"]')),
      activeClass: active?.className || '',
      activeLabel: active?.getAttribute?.('aria-label') || active?.textContent?.trim() || '',
      activeInComposer: Boolean(slateEl && (active === slateEl || slateEl.contains(active))),
      activeInContextPanel: Boolean(contextPanel && active && contextPanel.contains(active)),
      activeInDeviceTrigger: Boolean(active?.closest?.('.composer-executor-pill-wrap')),
      contextCardOpen: Boolean(contextPanel),
      extremeMenuOpen: Boolean(extremeMenu),
      modelMenuOpen: Boolean(document.querySelector('.model-menu')),
      selectedModel,
      compactCalls,
      summaryCalls,
      leftInlineDisplay: leftInline ? window.getComputedStyle(leftInline).display : null,
      leftInlineRectCount: leftInline ? leftInline.getClientRects().length : null,
      sidebarOpen: sidebarRef.current,
      recActive: recActiveRef.current,
      continuationCount,
      directSelectedCount,
      composerText: composerRef.current?.getText?.() || '',
      widgetMoves: [...widgetMoves],
      badgeVisible,
      badgeText: badgeVisible ? badge.textContent : null,
      activeBoxShadow: activeStyle?.boxShadow || '',
      activeOutlineStyle: activeStyle?.outlineStyle || '',
      activeAnimName: activeSettleEl ? window.getComputedStyle(activeSettleEl).animationName : null,
      settleTargetId: activeSettleEl?.id || activeSettleEl?.className || null,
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
      if (hasRecSuggestionsRef.current && (composerRef.current?.isEmpty?.() || recActiveRef.current)) {
        setRecActive(true);
        composerRef.current?.setPlainText?.('推荐回复示例');
        e.preventDefault();
        return;
      }
      if (composerRef.current && !composerRef.current.isEmpty() && composerRef.current.getText().trim().length > 0) {
        setContinuationCount((c) => c + 1);
        e.preventDefault();
      }
    }
  }, []);

  const mockDirectSubagent = directMenuOpen
    ? {
        stage: 'device',
        menuOpen: true,
        hasSelection: false,
        handleKeyDown: (e) => {
          if (e.key === 'Tab' && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey) {
            e.preventDefault();
            setDirectSelectedCount((c) => c + 1);
            setDirectMenuOpen(false);
            return true;
          }
          return false;
        },
      }
    : null;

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

              {/* EXACT production .chat-composer-wrap > .chat-composer-chrome-parent > .chat-composer-chrome hierarchy
                  so .composer-model-agent-inline genuinely gets display:contents from app.css AND real BackgroundTasksPill & ContextRingHoverCard mount! */}
              <div className="chat-composer-wrap">
                <div className="chat-composer-chrome-parent">
                  <div className="chat-composer-chrome">
                    <div className="chat-input-container" ref={composerHostRef}>
                      <DesktopChatComposerPill
                        composerRef={composerRef}
                        directSubagent={mockDirectSubagent}
                        onComposerKeyDown={handleComposerKeyDown}
                        onSubmit={(e) => e?.preventDefault?.()}
                        placeholder="给 Flops 发消息…"
                        canSend={true}
                      />
                    </div>
                    {welcomeLayout ? (
                      <div className="chat-composer-model-agent-row chat-empty-model-agent-row">
                        <ModelPicker
                          isOpen={modelOpen}
                          onOpenChange={setModelOpen}
                          selectedModel={selectedModel}
                          selectedModelLabel={selectedModel === 'gpt-5' ? 'GPT-5' : 'Claude'}
                          options={[{ value: 'gpt-5', label: 'GPT-5' }, { value: 'claude', label: 'Claude' }]}
                          onSelect={(v) => { setSelectedModel(v); setModelOpen(false); }}
                          extraClassName="model-row-empty"
                        />
                        <ThinkingStrengthPicker
                          options={['low', 'medium', 'high']}
                          value="medium"
                          onChange={() => {}}
                          extraClassName="model-row-empty"
                        />
                        <div className="welcome-agent-picker-shake">
                          <AgentPicker
                            isOpen={agentOpen}
                            onOpenChange={setAgentOpen}
                            displayLabel="默认助手"
                            options={[{ value: 'default', label: '默认助手' }, { value: 'coder', label: '代码助手' }]}
                            selectedAgentId="default"
                            onSelect={() => {}}
                          />
                        </div>
                      </div>
                    ) : (
                      <div className="chat-composer-model-agent-row">
                        {/* 12. Composer bottom-left controls (NO inline display override -> real app.css display:contents!) */}
                        <div className="composer-model-agent-inline">
                          <ModelPicker
                            isOpen={modelOpen}
                            onOpenChange={setModelOpen}
                            selectedModel={selectedModel}
                            selectedModelLabel={selectedModel === 'gpt-5' ? 'GPT-5' : 'Claude'}
                            options={[{ value: 'gpt-5', label: 'GPT-5' }, { value: 'claude', label: 'Claude' }]}
                            onSelect={(v) => { setSelectedModel(v); setModelOpen(false); }}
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
                        {/* 13. Composer bottom-right controls (REAL BackgroundTasksPill + REAL ContextRingHoverCard + REAL UsageHoverTooltip) */}
                        <div className="chat-composer-trailing-widgets">
                          <BackgroundTasksPill
                            deviceIds={['dev-mac']}
                            coreApi={window.flopsCore}
                            active={true}
                            conversationId="c-1"
                            runningTasks={{}}
                            DetailModal={() => null}
                            onOpenDeviceList={() => {}}
                          />
                          <ContextRingHoverCard
                            ringPercent={42}
                            hoverDetail="上下文 42% · 210k / 500k"
                            ariaLabel="上下文用量 42%"
                            compressionSummary="已压缩 10 条"
                            scrollable={true}
                            onScrollToSummary={() => setSummaryCalls((n) => n + 1)}
                            canCompact={true}
                            onCompactNow={() => setCompactCalls((n) => n + 1)}
                            canExtremeCompact={true}
                            onExtremeCompact={() => setCompactCalls((n) => n + 10)}
                          />
                          {showUsage ? (
                            <UsageHoverTooltip className="chat-composer-usage-icon-tooltip" content="本对话已用 $0.12" placement="above" align="end" openOnFocus>
                              <span className="chat-composer-usage-icon" role="img" aria-label="本对话用量">📊</span>
                            </UsageHoverTooltip>
                          ) : null}
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            </div>
          </div>

          <div className={'conv-sidebar' + (sidebarOpen ? ' is-open' : '')} aria-hidden={!sidebarOpen} />

          {modalOpen ? (
            <div
              role="dialog"
              aria-modal="true"
              style={{ position: 'fixed', inset: 80, background: '#fff', padding: 20 }}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.preventDefault();
                  e.stopPropagation();
                  setModalOpen(false);
                }
              }}
            >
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
      if (keyCode === "Return" && modifiers.length === 0) {
        win.webContents.sendInputEvent({ type: "char", keyCode: "\r", modifiers });
      }
      win.webContents.sendInputEvent({ type: "keyUp", keyCode, modifiers });
      await wait(55);
    };
    const captureShot = async (name) => {
      if (!screenshotDir) return;
      fs.mkdirSync(screenshotDir, { recursive: true });
      const img = await win.webContents.capturePage();
      fs.writeFileSync(path.join(screenshotDir, name), img.toPNG());
    };

    // ==================== 1. Full 13-stop NATIVE-TAB-FIRST order + roving tabindex proof + intra-group Arrow + badges ====================
    // Prove roving tabindex sets ONLY 1 native Tab entry ("0") per group and NEVER mutates composer input or unrelated controls!
    const rovingProof = await js(`(() => ({
      topChatTabIndex: document.getElementById('top-tab-chat')?.getAttribute('tabindex'),
      topSettingsTabIndex: document.getElementById('top-tab-settings')?.getAttribute('tabindex'),
      topUsageTabIndex: document.getElementById('top-usage-ring')?.getAttribute('tabindex'),
      widget1TabIndex: document.getElementById('widget-cpu')?.getAttribute('tabindex'),
      widget2TabIndex: document.getElementById('widget-mem')?.getAttribute('tabindex'),
      conv1TabIndex: document.getElementById('conv-tab-1')?.getAttribute('tabindex'),
      conv2TabIndex: document.getElementById('conv-tab-2')?.getAttribute('tabindex'),
      wsMode0TabIndex: document.querySelector('[data-workspace-mode="coplanner"]')?.getAttribute('tabindex'),
      wsMode1TabIndex: document.querySelector('[data-workspace-mode="cowriter"]')?.getAttribute('tabindex'),
      composerSlateManaged: document.querySelector('.composer-pill [data-slate-editor="true"]')?.hasAttribute('data-roving-tab-managed'),
    }))()`);
    assert.equal(rovingProof.topChatTabIndex, "0", "top pill 1st item must be the sole native Tab entry (0)");
    assert.equal(rovingProof.topSettingsTabIndex, "-1", "top pill 2nd item must be roving -1");
    assert.equal(rovingProof.topUsageTabIndex, "-1", "top pill usage ring must be roving -1");
    assert.equal(rovingProof.widget1TabIndex, "0");
    assert.equal(rovingProof.widget2TabIndex, "-1");
    assert.equal(rovingProof.conv1TabIndex, "0");
    assert.equal(rovingProof.conv2TabIndex, "-1");
    assert.equal(rovingProof.wsMode0TabIndex, "0", "workspace mode switcher index 0 (NOT active mode) must be roving 0");
    assert.equal(rovingProof.wsMode1TabIndex, "-1", "active 2nd workspace mode must be roving -1");
    assert.equal(rovingProof.composerSlateManaged, false, "composer Slate editor tabindex must NEVER be mutated");

    // Track whether Tab transitions #1->#2->#3->#4->#5->#6->#7 and #12a->#13c run via 100% NATIVE browser Tab (defaultPrevented === false)!
    await js(`(() => {
      window.__LAST_TAB_PREVENTED__ = null;
      window.addEventListener('keydown', (e) => {
        if (e.key === 'Tab') window.__LAST_TAB_PREVENTED__ = e.defaultPrevented;
      }, false);
    })()`);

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
    assert.equal(st.activeAnimName, "navFocusRingSettleLight", "Stop #1 arrival plays light focus settle animation");
    await wait(360);
    st = await getState();
    assert.match(st.activeBoxShadow, /rgba\(23,\s*23,\s*23,\s*0\.28\)/, "unified light focus ring settles to 1.5px muted gray");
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

    // Stop #2: Top-right widgets (L/R + preserve Alt+Arrow reorder!) — MUST arrive via 100% NATIVE browser Tab!
    await tapKey("Tab");
    assert.equal(await js(`window.__LAST_TAB_PREVENTED__`), false, "Stop #1 -> #2 must run via 100% native browser Tab (defaultPrevented === false)");
    st = await getState();
    assert.equal(st.activeId, "widget-cpu", "Stop #2 must land on 1st top-right widget");
    assert.equal(st.badgeVisible, false, "widget has no direct shortcut -> no badge");
    await tapKey("Right", ["alt"]);
    assert.deepEqual((await getState()).widgetMoves, ["ArrowRight"], "Alt+ArrowRight must stay untouched for widget reorder");
    await tapKey("Right");
    assert.equal((await getState()).activeId, "widget-mem", "plain ArrowRight moves to next widget");

    // Stop #3: Sidebar open button (shows Esc badge) — 100% NATIVE Tab!
    await tapKey("Tab");
    assert.equal(await js(`window.__LAST_TAB_PREVENTED__`), false, "Stop #2 -> #3 must run via 100% native browser Tab");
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
    // Hover conv-tab-3 (mouse) while conv-tab-2 has keyboard focus: wait for settle to finish, then prove hover has soft bg ONLY (ZERO inset ring/outline!) while keyboard focus has 1.5px ring!
    await wait(360);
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

    // Stop #12: Composer bottom-left sequential Tab (Model -> Thinking -> Agent) under REAL production `display: contents`!
    st = await getState();
    assert.equal(st.leftInlineDisplay, "contents", "production app.css must apply display:contents to .composer-model-agent-inline");
    assert.equal(st.leftInlineRectCount, 0, "display:contents wrapper genuinely has 0 client rects in Chromium");
    await tapKey("Tab");
    st = await getState();
    assert.equal(st.activeInComposer, false, "global Tab must NEVER enter composer input");
    assert.equal(st.activeLabel, "GPT-5", "Stop #12a must land on ModelPicker trigger even under display:contents");
    assert.equal(st.activeAnimName, "navFocusRingSettleLight", "keyboard focus switch must trigger light settle animation");
    await wait(360);
    // Verify outward breathing room on Model/Thinking/Agent with zero overlap between adjacent triggers!
    const bottomLeftGeometry = await js(`(() => {
      const btns = Array.from(document.querySelectorAll('.chat-composer-model-agent-row button.model-trigger'));
      const rects = btns.map((b) => b.getBoundingClientRect());
      const style0 = window.getComputedStyle(btns[0]);
      return {
        count: btns.length,
        padding: style0.padding,
        margin: style0.margin,
        borderRadius: style0.borderRadius,
        gap01: rects[1] ? rects[1].left - rects[0].right : null,
        gap12: rects[2] ? rects[2].left - rects[1].right : null,
      };
    })()`);
    assert.equal(bottomLeftGeometry.count, 3);
    assert.equal(bottomLeftGeometry.padding, "3px 6px", "Model/Thinking/Agent triggers must have outward breathing room");
    assert.ok(bottomLeftGeometry.gap01 > 0, `Model and Thinking rings must not overlap, gap=${bottomLeftGeometry.gap01}`);
    assert.ok(bottomLeftGeometry.gap12 > 0, `Thinking and Agent rings must not overlap, gap=${bottomLeftGeometry.gap12}`);
    await captureShot("nav-light-model-picker.png");
    // Verify ModelPicker is keyboard-operable (Enter opens menu, Escape closes back to trigger, next Tab moves to Thinking!)
    await tapKey("Return");
    await wait(40);
    assert.equal((await getState()).modelMenuOpen, true, "Enter on focused ModelPicker must open model menu");
    await tapKey("Escape");
    await wait(40);
    assert.equal((await getState()).modelMenuOpen, false, "Esc closes model menu");
    await tapKey("Tab");
    st = await getState();
    assert.match(st.activeClass, /model-trigger/, "Stop #12b must land on ThinkingStrengthPicker trigger");
    await tapKey("Tab");
    st = await getState();
    assert.equal(st.activeLabel, "默认助手", "Stop #12c must land on AgentPicker trigger");

    // Stop #13a: REAL production BackgroundTasksPill Device icon (`.composer-executor-pill-wrap > .usage-hover-tooltip-trigger`)
    await tapKey("Tab");
    st = await getState();
    assert.equal(st.activeInDeviceTrigger, true, "Stop #13a must land on real BackgroundTasksPill device trigger");
    assert.equal(st.badgeText, mac ? "⌘E" : "Ctrl+E", "real Device trigger must show Mod+E shortcut badge");
    assert.equal(st.activeOutlineStyle, "none", "real Device trigger must NOT show native blue browser outline");
    // Wait for settle animation to complete, then verify resting 1.5px ring + dark theme settle animation + mouse hover no-border!
    await wait(380);
    st = await getState();
    assert.equal(st.settleTargetId, null, "settle attribute must clean up automatically after animationend");
    assert.match(st.activeBoxShadow, /rgba\(23,\s*23,\s*23,\s*0\.28\)/, "Device trigger settles to 1.5px light muted ring");
    await js(`window.__SET_THEME__('dark')`);
    await wait(50);
    // Switch away & back in dark mode to trigger dark settle animation AND capture dark screenshot!
    await tapKey("Tab", ["shift"]);
    await tapKey("Tab");
    st = await getState();
    assert.equal(st.activeInDeviceTrigger, true);
    assert.equal(st.activeAnimName, "navFocusRingSettleDark", "dark theme focus switch must trigger navFocusRingSettleDark");
    await wait(380);
    win.webContents.sendInputEvent({ type: "mouseMove", x: tab3Pos.x, y: tab3Pos.y });
    await wait(60);
    st = await getState();
    assert.match(st.activeBoxShadow, /rgba\(255,\s*255,\s*255,\s*0\.3\)/, "real Device trigger settles to 1.5px dark muted ring");
    assert.equal(st.activeOutlineStyle, "none", "real Device trigger must have NO native blue outline in dark mode");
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

    // Stop #13b: REAL ContextRingHoverCard -> hover card opens on focus, Tab MUST continue to Usage (NOT enter card!),
    //            Shift+Tab goes back to Device, Enter enters card, internal Tab navigates options, Esc exits to ring!
    await tapKey("Tab");
    await wait(40);
    st = await getState();
    assert.match(st.activeClass, /chat-composer-context-ring-tooltip/, "Stop #13b must land on real ContextRingHoverCard trigger");
    assert.equal(st.contextCardOpen, true, "keyboard focus on ContextRing allows hover card detail preview to open");
    assert.equal(st.activeOutlineStyle, "none", "ContextRing must use unified subtle ring, NOT old blue outline");
    assert.equal(st.badgeVisible, false);

    // Tab on ContextRing MUST NOT leak into card buttons — 100% NATIVE Tab advances straight to Stop #13c Usage icon & closes card!
    await tapKey("Tab");
    assert.equal(await js(`window.__LAST_TAB_PREVENTED__`), false, "Stop #13b ContextRing -> #13c Usage must run via 100% native browser Tab");
    await wait(60);
    st = await getState();
    assert.match(st.activeClass, /chat-composer-usage-icon-tooltip/, "Tab from ContextRing must advance to Stop #13c Usage icon, NOT enter card");
    assert.equal(st.activeInContextPanel, false);
    assert.equal(st.contextCardOpen, false, "leaving ContextRing closes hover card cleanly");
    assert.equal(st.badgeVisible, false);

    // Loop back to Stop #1 (top pill Chat)!
    await tapKey("Tab");
    st = await getState();
    assert.equal(st.activeId, "top-tab-chat", "Tab after last stop must loop back to top pill 1st item");
    assert.equal(st.activeInComposer, false);

    // Shift+Tab reverses cleanly: Stop #1 -> Usage -> ContextRing -> Device (never trapped in ContextRing card!)
    await tapKey("Tab", ["shift"]);
    assert.match((await getState()).activeClass, /chat-composer-usage-icon-tooltip/, "Shift+Tab from Stop #1 wraps to last stop");
    await tapKey("Tab", ["shift"]);
    await wait(40);
    st = await getState();
    assert.match(st.activeClass, /chat-composer-context-ring-tooltip/);
    assert.equal(st.contextCardOpen, true);

    // Enter on ContextRing actively enters card internal option navigation!
    await tapKey("Return");
    await wait(50);
    st = await getState();
    assert.equal(st.activeInContextPanel, true, "Enter on ContextRing must enter internal card options");
    assert.equal(st.activeLabel, "跳转到压缩位置", "1st enabled option inside card receives focus");
    await tapKey("Tab");
    assert.equal((await getState()).activeLabel, "立刻压缩", "Tab inside entered card moves to next card option");
    await tapKey("Tab");
    assert.equal((await getState()).activeLabel, "更多压缩方式", "Tab moves to more-compression menu button");
    await tapKey("Return");
    await wait(40);
    assert.equal((await getState()).extremeMenuOpen, true, "Enter opens extreme compression submenu");
    // Esc #1 inside card closes ONLY extreme submenu (via escClaimRegistry LIFO stack!)
    await tapKey("Escape");
    await wait(40);
    st = await getState();
    assert.equal(st.extremeMenuOpen, false, "Esc #1 closes extreme submenu only");
    assert.equal(st.contextCardOpen, true, "Esc #1 keeps card open");
    assert.equal(st.activeInContextPanel, true);
    assert.equal(st.sidebarOpen, false, "Esc #1 must NOT open sidebar");
    // Esc #2 closes card and returns focus cleanly to ContextRing trigger (sidebar STILL closed!)
    await tapKey("Escape");
    await wait(40);
    st = await getState();
    assert.equal(st.contextCardOpen, false, "Esc #2 closes ContextRing card");
    assert.match(st.activeClass, /chat-composer-context-ring-tooltip/, "Esc #2 restores focus to ContextRing trigger");
    assert.equal(st.sidebarOpen, false, "Esc #2 must NOT open sidebar");
    assert.equal(st.mode, "active", "global Tab nav seamlessly resumes on ContextRing trigger");
    // Continuing Tab right after Esc from card moves straight to Usage icon, and Shift+Tab back -> Device!
    await tapKey("Tab");
    assert.match((await getState()).activeClass, /chat-composer-usage-icon-tooltip/, "Tab after Esc from card advances cleanly to Usage");
    await tapKey("Tab", ["shift"]);
    // Esc #3 from resumed Tab focus mode on ContextRing MUST ONLY exit Tab focus mode (blurs to body, sidebar STILL closed, composer NOT focused!)
    assert.match((await getState()).activeClass, /chat-composer-context-ring-tooltip/);
    assert.equal((await getState()).mode, "active");
    await tapKey("Escape");
    await wait(40);
    st = await getState();
    assert.equal(st.mode, "idle", "Esc #3 exits Tab focus mode from ContextRing");
    assert.equal(st.activeIsBody, true, "Esc exiting Tab focus mode blurs control cleanly to body");
    assert.equal(st.activeInComposer, false, "Esc exiting Tab focus mode must NOT auto-focus composer");
    assert.equal(st.activeHasNavFocusAttr, false, "Esc exiting Tab focus mode clears focus ring attribute");
    assert.equal(st.badgeVisible, false, "Esc exiting Tab focus mode hides shortcut badge");
    assert.equal(st.sidebarOpen, false, "Esc exiting Tab focus mode must NOT open sidebar");
    // Esc #4 (next Esc after exiting Tab focus mode) opens Esc sidebar!
    await tapKey("Escape");
    await wait(40);
    assert.equal((await getState()).sidebarOpen, true, "Esc after exiting Tab focus mode opens Esc sidebar");
    // Esc #5 closes Esc sidebar cleanly
    await tapKey("Escape");
    await wait(40);
    assert.equal((await getState()).sidebarOpen, false, "Esc closes Esc sidebar");
    // Re-enter via Shift+Tab -> last stop (Usage) -> Shift+Tab -> ContextRing -> Shift+Tab -> Device!
    await tapKey("Tab", ["shift"]);
    assert.match((await getState()).activeClass, /chat-composer-usage-icon-tooltip/, "Shift+Tab after exiting Tab focus mode re-enters last stop (Usage)");
    await tapKey("Tab", ["shift"]);
    await tapKey("Tab", ["shift"]);
    assert.equal((await getState()).activeInDeviceTrigger, true, "Shift+Tab past ContextRing moves cleanly to Device");

    // ==================== 2. Top Tab Bar Anti-Leakage (mouse click / Windows button focus / body focus / modal close) ====================
    // Mouse pointerdown exits keyboard visual mode; even when focus lands on Chat or Settings (Windows mouse-focus / programmatic focus),
    // pressing Tab MUST jump directly to Stop #2 (widget-cpu) and NEVER step Chat -> Settings -> Usage!
    const clickAt = async (x, y) => {
      win.webContents.sendInputEvent({ type: "mouseMove", x, y });
      win.webContents.sendInputEvent({ type: "mouseDown", x, y, button: "left", clickCount: 1 });
      win.webContents.sendInputEvent({ type: "mouseUp", x, y, button: "left", clickCount: 1 });
      await wait(50);
    };
    const chatPos = await js(`(() => { const r = document.getElementById('top-tab-chat').getBoundingClientRect(); return { x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2) }; })()`);
    await clickAt(chatPos.x, chatPos.y);
    // Simulate Windows button-focus-on-click (macOS Chromium blurs buttons on mouse click per HIG)
    await js(`document.getElementById('top-tab-chat').focus()`);
    await wait(30);
    assert.equal((await getState()).activeId, "top-tab-chat");
    assert.equal((await getState()).mode, "idle", "mouse click exits keyboard visual mode");
    await tapKey("Tab");
    assert.equal((await getState()).activeId, "widget-cpu", "Tab after clicking top-pill Chat must jump directly to Stop #2, NOT step into Settings");

    // Focusing Settings in top pill after mouse click then pressing Shift+Tab wraps cleanly to last stop (Usage), NOT back to Chat!
    const settingsPos = await js(`(() => { const r = document.getElementById('top-tab-settings').getBoundingClientRect(); return { x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2) }; })()`);
    await clickAt(settingsPos.x, settingsPos.y);
    await js(`document.getElementById('top-tab-settings').focus()`);
    await wait(30);
    assert.equal((await getState()).activeId, "top-tab-settings");
    await tapKey("Tab", ["shift"]);
    assert.match((await getState()).activeClass, /chat-composer-usage-icon-tooltip/, "Shift+Tab from clicked Settings jumps to previous region (Usage)");

    // Clicking empty background (body) then pressing Tab enters Stop #1 (Chat), next Tab jumps to Stop #2 (widget-cpu)
    // Also inject a Windows caption button before .app-top-bar to prove Windows Esc/body -> Tab skips caption controls straight to Stop #1!
    await js(`(() => {
      const cap = document.createElement('button');
      cap.id = 'win-cap-min';
      cap.className = 'window-caption-btn';
      cap.textContent = '—';
      document.querySelector('.app-content').prepend(cap);
    })()`);
    await clickAt(10, 10);
    await tapKey("Tab");
    assert.equal((await getState()).activeId, "top-tab-chat", "Tab from body enters top pill 1st item even with Windows caption buttons above");
    await tapKey("Tab");
    assert.equal((await getState()).activeId, "widget-cpu", "2nd Tab leaves top pill directly to Stop #2");
    await js(`document.getElementById('win-cap-min')?.remove()`);

    // ==================== 3. Focus Settle Animation Edge Cases (boundary clamp, repeat, hover, reduced-motion) ====================
    await tapKey("Tab", ["shift"]); // back to top-tab-chat (index 0)
    await wait(380); // let settle animation finish
    assert.equal((await getState()).settleTargetId, null);
    // Boundary clamp: ArrowLeft at index 0 does NOT move focus and MUST NOT re-trigger settle animation!
    await tapKey("Left");
    assert.equal((await getState()).activeId, "top-tab-chat");
    assert.equal((await getState()).settleTargetId, null, "boundary clamp staying on same element must NOT re-trigger settle animation");
    // Switching right -> left back to top-tab-chat RE-TRIGGERS settle animation!
    await tapKey("Right");
    assert.equal((await getState()).activeId, "top-tab-settings");
    assert.equal((await getState()).activeAnimName, "navFocusRingSettleLight");
    await tapKey("Left");
    assert.equal((await getState()).activeId, "top-tab-chat");
    assert.equal((await getState()).activeAnimName, "navFocusRingSettleLight", "returning to previous control must re-trigger settle animation");

    // Active dark conversation tab uses active-dark settle keyframe
    await tapKey("Tab"); // widgets
    await tapKey("Tab"); // sidebar
    await tapKey("Tab"); // new conv
    await tapKey("Tab"); // conv-tab-1 (is-active dark pill!)
    st = await getState();
    assert.equal(st.activeId, "conv-tab-1");
    assert.equal(st.activeAnimName, "navFocusRingSettleActiveDarkLight", "active dark conv tab must use pure-white settle keyframe");

    // Emulate prefers-reduced-motion: reduce -> settle animation stays static (no data-global-tab-nav-settle)
    await js(`(() => {
      window.__ORIG_MATCH_MEDIA__ = window.matchMedia.bind(window);
      window.matchMedia = (q) => q.includes('prefers-reduced-motion') ? { matches: true, media: q, addEventListener() {}, removeEventListener() {} } : window.__ORIG_MATCH_MEDIA__(q);
    })()`);
    await tapKey("Right");
    st = await getState();
    assert.equal(st.activeId, "conv-tab-2");
    assert.equal(st.settleTargetId, null, "prefers-reduced-motion: reduce must stay static with no settle animation");
    await js(`window.matchMedia = window.__ORIG_MATCH_MEDIA__; true;`);

    // ==================== 4. Welcome layout (no .composer-model-agent-inline wrapper) + Dynamic skipping ====================
    await js(`window.__SET_SECTIONS__({ widgets: false, workspace: false, bgAgents: false, messages: false, usage: false, welcomeLayout: true })`);
    await wait(60);
    await js(`window.__COMPOSER__.current.focus()`);
    await wait(40);
    await tapKey("Escape");
    const visitedWelcome = [];
    for (let i = 0; i < 10; i += 1) {
      await tapKey("Tab");
      const cur = await getState();
      assert.equal(cur.activeInComposer, false, "must never enter composer on welcome layout");
      visitedWelcome.push(cur.activeId || cur.activeLabel || cur.activeClass.split(" ")[0]);
    }
    assert.equal(visitedWelcome[0], "top-tab-chat");
    assert.equal(visitedWelcome[1], "sidebar-open-btn", "absent widgets skipped cleanly");
    assert.equal(visitedWelcome[2], "new-conv-btn");
    assert.equal(visitedWelcome[3], "conv-tab-1");
    assert.equal(visitedWelcome[6], "GPT-5", "welcome layout without .composer-model-agent-inline still reaches ModelPicker");
    assert.equal(visitedWelcome[8], "默认助手", "welcome layout reaches AgentPicker sequentially");
    assert.equal(visitedWelcome[9], "top-tab-chat", "welcome layout loops cleanly back to top pill");

    // Restore sections
    await js(`window.__SET_SECTIONS__({ widgets: true, workspace: true, bgAgents: true, messages: true, usage: true, welcomeLayout: false })`);
    await wait(60);

    // ==================== 5. Command+T, in-composer Tab, mouse hover no-badge/no-anim, 2nd Esc sidebar, modal isolation ====================
    win.webContents.sendInputEvent({ type: "mouseDown", x: 10, y: 10, button: "left", clickCount: 1 });
    win.webContents.sendInputEvent({ type: "mouseUp", x: 10, y: 10, button: "left", clickCount: 1 });
    await wait(40);
    assert.equal((await getState()).mode, "idle", "mouse click exits global Tab nav");
    assert.equal((await getState()).badgeVisible, false, "mouse click hides badge");
    // Mouse hover on real Device trigger must NEVER show outline/ring, settle anim, or badge!
    const devicePos = await js(`(() => { const r = document.querySelector('.composer-executor-pill-wrap > .usage-hover-tooltip-trigger').getBoundingClientRect(); return { x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2) }; })()`);
    win.webContents.sendInputEvent({ type: "mouseMove", x: devicePos.x, y: devicePos.y });
    await wait(60);
    const deviceHover = await js(`(() => {
      const el = document.querySelector('.composer-executor-pill-wrap > .usage-hover-tooltip-trigger');
      const s = window.getComputedStyle(el);
      return { bg: s.backgroundColor, shadow: s.boxShadow, outline: s.outlineStyle, settle: el.getAttribute('data-global-tab-nav-settle') };
    })()`);
    assert.notEqual(deviceHover.bg, "rgba(0, 0, 0, 0)", "hovered device trigger gets soft muted tint");
    assert.equal(deviceHover.shadow, "none", "hovered device trigger must NOT show border/ring");
    assert.equal(deviceHover.outline, "none", "hovered device trigger must NOT show outline");
    assert.equal(deviceHover.settle, null, "mouse hover must NOT trigger focus settle animation");
    assert.equal((await getState()).badgeVisible, false, "mouse hover must NOT force shortcut badge");
    win.webContents.sendInputEvent({ type: "mouseMove", x: 5, y: 5 });

    // Mod+T focuses composer cleanly and preserves in-composer Tab recommendation business behavior
    await tapKey("T", [mod]);
    st = await getState();
    assert.equal(st.activeInComposer, true, "Mod+T still focuses composer");
    assert.equal(st.mode, "idle");
    await tapKey("Tab");
    st = await getState();
    assert.equal(st.recActive, true, "Tab inside focused composer still triggers recommendation");
    assert.equal(st.activeInComposer, true);

    // 1st Esc blurs composer, 2nd Esc opens sidebar cleanly (when NOT in Tab focus mode)!
    await js(`window.__COMPOSER__.current.clear(); window.__COMPOSER__.current.focus();`);
    await wait(40);
    await tapKey("Escape");
    assert.equal((await getState()).activeInComposer, false);
    assert.equal((await getState()).sidebarOpen, false);
    await tapKey("Escape");
    assert.equal((await getState()).sidebarOpen, true, "2nd Esc after composer blur still opens Esc sidebar");
    await tapKey("Escape");
    assert.equal((await getState()).sidebarOpen, false);

    // ==================== 6. Esc exits Tab focus mode cleanly -> next Esc opens sidebar ====================
    // 6a. Tab into Stop #1 (Chat) -> Esc #1 exits Tab focus mode (blurs to body, clears ring/badge, no composer focus, NO sidebar!) -> Esc #2 opens sidebar -> Esc #3 closes sidebar
    await tapKey("Tab");
    st = await getState();
    assert.equal(st.activeId, "top-tab-chat");
    assert.equal(st.mode, "active");
    assert.equal(st.activeHasNavFocusAttr, true);
    assert.equal(st.badgeText, "F1");
    await tapKey("Escape");
    st = await getState();
    assert.equal(st.mode, "idle", "Esc in Tab focus mode exits to idle");
    assert.equal(st.activeIsBody, true, "Esc in Tab focus mode blurs control to body");
    assert.equal(st.activeInComposer, false, "Esc in Tab focus mode must NOT auto-focus composer");
    assert.equal(st.activeHasNavFocusAttr, false, "Esc clears focus ring visual state");
    assert.equal(st.settleTargetId, null, "Esc clears settle cue");
    assert.equal(st.badgeVisible, false, "Esc hides shortcut badge");
    assert.equal(st.sidebarOpen, false, "Esc exiting Tab focus mode must NOT open Esc sidebar");
    await tapKey("Escape");
    assert.equal((await getState()).sidebarOpen, true, "2nd Esc after exiting Tab focus mode opens Esc sidebar");
    await tapKey("Escape");
    assert.equal((await getState()).sidebarOpen, false, "Esc closes Esc sidebar");

    // 6b. Shift+Tab into last stop (Usage) -> Esc #1 exits Tab focus mode cleanly -> Esc #2 opens sidebar
    await tapKey("Tab", ["shift"]);
    st = await getState();
    assert.match(st.activeClass, /chat-composer-usage-icon-tooltip/);
    assert.equal(st.mode, "active");
    await tapKey("Escape");
    st = await getState();
    assert.equal(st.mode, "idle");
    assert.equal(st.activeIsBody, true);
    assert.equal(st.activeInComposer, false);
    assert.equal(st.sidebarOpen, false, "Esc exiting Shift+Tab focus mode must NOT open sidebar");
    await tapKey("Escape");
    assert.equal((await getState()).sidebarOpen, true, "next Esc opens sidebar after Shift+Tab exit");
    await tapKey("Escape");
    assert.equal((await getState()).sidebarOpen, false);

    // 6c. Mod+T while actively in Tab focus mode MUST STILL focus composer immediately (non-blocking Esc claim!)
    await tapKey("Tab");
    assert.equal((await getState()).activeId, "top-tab-chat");
    assert.equal((await getState()).mode, "active");
    await tapKey("T", [mod]);
    st = await getState();
    assert.equal(st.activeInComposer, true, "Mod+T while in Tab focus mode must immediately focus composer");
    assert.equal(st.mode, "idle", "Mod+T exits Tab focus mode cleanly");
    assert.equal(st.badgeVisible, false);
    // And Esc from composer still blurs composer cleanly without opening sidebar!
    await tapKey("Escape");
    assert.equal((await getState()).activeInComposer, false);
    assert.equal((await getState()).sidebarOpen, false);

    // 6d. Mouse click on nav button does NOT enter Tab focus mode -> Esc immediately opens sidebar!
    await clickAt(chatPos.x, chatPos.y);
    await js(`document.getElementById('top-tab-chat').focus()`);
    await wait(30);
    assert.equal((await getState()).mode, "idle");
    await tapKey("Escape");
    assert.equal((await getState()).sidebarOpen, true, "Esc after mouse click (not Tab focus mode) opens sidebar immediately");
    await tapKey("Escape");
    assert.equal((await getState()).sidebarOpen, false);

    // 6e. Modal priority over Tab focus mode: visible aria-modal handles Esc FIRST without breaking stack or opening sidebar
    await tapKey("Tab");
    assert.equal((await getState()).activeId, "widget-cpu", "Tab from focused top-tab-chat advances cleanly to widget-cpu in active Tab mode");
    assert.equal((await getState()).mode, "active");
    await js(`window.__SET_SECTIONS__({ modal: true })`);
    await wait(40);
    await js(`document.getElementById('modal-ok-btn')?.focus()`);
    await wait(30);
    await tapKey("Escape");
    await wait(40);
    st = await getState();
    assert.equal(st.sidebarOpen, false, "Esc closing aria-modal must NOT open sidebar");
    assert.equal(await js(`Boolean(document.querySelector('[aria-modal="true"]'))`), false, "Esc closes aria-modal cleanly");
    await js(`document.getElementById('top-tab-chat').focus()`);
    await wait(40);
    await tapKey("Tab");
    assert.equal((await getState()).activeId, "widget-cpu", "after modal closes returning focus to top-tab-chat, Tab cleanly advances to Stop #2 without leaking inside top pill");

    // ==================== 7. Empty Composer + No Suggestion: plain Tab exits to global Stop #1 (Top Tab Switcher), NOT Composer bottom-left! ====================
    // 7a. Disable reply recommendations -> focus empty composer -> press plain Tab -> MUST jump directly to #top-tab-chat (Stop #1)!
    await js(`window.__SET_SECTIONS__({ hasRecSuggestions: false })`);
    await js(`window.__COMPOSER__.current.clear();`);
    await wait(40);
    await tapKey("T", [mod]);
    st = await getState();
    assert.equal(st.activeInComposer, true, "7a: composer focused via Mod+T");
    assert.equal(st.composerText, "", "7a: composer is empty");

    await tapKey("Tab");
    st = await getState();
    assert.equal(st.activeInComposer, false, "7a: empty composer + no suggestions plain Tab MUST exit composer");
    assert.equal(st.activeId, "top-tab-chat", "7a: MUST jump directly to global first focusable stop (top Tab switcher), NOT Composer bottom-left!");
    assert.equal(st.mode, "active", "7a: activates global Tab focus navigation mode");
    assert.equal(st.activeHasNavFocusAttr, true, "7a: applies keyboard nav focus visual attribute");
    assert.equal(st.badgeText, "F1", "7a: shows shortcut hint badge on top Tab switcher");

    // ArrowRight moves within top Tab switcher, next Tab advances to Stop #2 (#widget-cpu), Esc exits Tab nav without opening sidebar
    await tapKey("Right");
    assert.equal((await getState()).activeId, "top-tab-settings", "7a: ArrowRight steps across top Tab switcher");
    await tapKey("Tab");
    assert.equal((await getState()).activeId, "widget-cpu", "7a: next Tab advances to Stop #2");
    await tapKey("Escape");
    st = await getState();
    assert.equal(st.mode, "idle", "7a: Esc exits Tab nav cleanly");
    assert.equal(st.sidebarOpen, false, "7a: Esc exiting Tab nav must NOT open sidebar");

    // 7b. Empty Composer in Welcome layout + plain Tab -> ALSO jumps directly to #top-tab-chat (Stop #1)!
    await js(`window.__SET_SECTIONS__({ welcomeLayout: true, hasRecSuggestions: false })`);
    await wait(50);
    await tapKey("T", [mod]);
    assert.equal((await getState()).activeInComposer, true);
    await tapKey("Tab");
    st = await getState();
    assert.equal(st.activeId, "top-tab-chat", "7b: welcome layout empty composer plain Tab jumps directly to top Tab switcher");
    assert.equal(st.mode, "active");
    await js(`window.__SET_SECTIONS__({ welcomeLayout: false })`);
    await wait(50);

    // 7c. Empty Composer + Shift+Tab MUST NOT jump to #top-tab-chat (preserves native Shift+Tab!)
    await tapKey("T", [mod]);
    assert.equal((await getState()).activeInComposer, true);
    await tapKey("Tab", ["shift"]);
    st = await getState();
    assert.notEqual(st.activeId, "top-tab-chat", "7c: Shift+Tab in empty composer MUST NOT hijack to top Tab switcher");

    // 7d. Empty Composer + IME composing Tab MUST NOT exit composer!
    await tapKey("T", [mod]);
    assert.equal((await getState()).activeInComposer, true);
    await js(`(() => {
      const el = document.querySelector('.composer-pill [data-slate-editor="true"]');
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', isComposing: true, bubbles: true, cancelable: true }));
    })()`);
    await wait(40);
    st = await getState();
    assert.equal(st.activeInComposer, true, "7d: IME composing Tab MUST keep focus inside composer");

    // 7e. Non-empty Composer + plain Tab triggers draft continuation & stays inside composer (NEVER jumps to #top-tab-chat)!
    await js(`window.__COMPOSER__.current.setPlainText('hello draft'); window.__COMPOSER__.current.focus();`);
    await wait(40);
    const contBefore = (await getState()).continuationCount;
    await tapKey("Tab");
    st = await getState();
    assert.equal(st.continuationCount, contBefore + 1, "7e: non-empty composer Tab triggers draft continuation");
    assert.equal(st.activeInComposer, true, "7e: non-empty composer Tab stays inside composer");
    assert.notEqual(st.activeId, "top-tab-chat");

    // 7f. Direct-subagent `@` menu open -> plain Tab selects menu item & stays inside composer!
    await js(`window.__COMPOSER__.current.clear(); window.__SET_SECTIONS__({ directMenuOpen: true });`);
    await wait(40);
    await tapKey("T", [mod]);
    const dsBefore = (await getState()).directSelectedCount;
    await tapKey("Tab");
    st = await getState();
    assert.equal(st.directSelectedCount, dsBefore + 1, "7f: @ direct-subagent menu Tab selects item");
    assert.equal(st.activeInComposer, true, "7f: @ menu Tab stays inside composer");
    assert.notEqual(st.activeId, "top-tab-chat");

    // 7g. Re-enable reply recommendations -> empty composer + plain Tab fills recommendation & stays inside composer!
    await js(`window.__SET_SECTIONS__({ hasRecSuggestions: true }); window.__COMPOSER__.current.clear();`);
    await wait(40);
    await tapKey("T", [mod]);
    await tapKey("Tab");
    st = await getState();
    assert.equal(st.recActive, true, "7g: reply recommendation Tab still fills suggestion");
    assert.equal(st.activeInComposer, true, "7g: reply recommendation Tab stays inside composer");
    assert.notEqual(st.activeId, "top-tab-chat");

    // 7h. Slash menu `/` open (with recommendations disabled) -> plain Tab stays inside composer & selects item (NEVER jumps to #top-tab-chat)!
    await js(`window.__SET_SECTIONS__({ hasRecSuggestions: false }); window.__COMPOSER__.current.clear();`);
    await wait(40);
    await tapKey("T", [mod]);
    win.webContents.sendInputEvent({ type: "keyDown", keyCode: "/" });
    win.webContents.sendInputEvent({ type: "char", keyCode: "/" });
    win.webContents.sendInputEvent({ type: "keyUp", keyCode: "/" });
    await wait(80);
    assert.equal(await js(`Boolean(document.querySelector('.slash-skill-menu'))`), true, "7h: slash menu opened on /");
    await tapKey("Tab");
    st = await getState();
    assert.equal(st.activeInComposer, true, "7h: slash menu Tab stays inside composer");
    assert.notEqual(st.activeId, "top-tab-chat", "7h: slash menu Tab MUST NOT jump to top Tab switcher");

    assert.equal(errors.length, 0, `unexpected renderer console errors: ${errors.join(" | ")}`);
    console.log("PASS: real production-component Electron global Tab nav (display:contents bottom-left, real BackgroundTasksPill device ring, real ContextRingHoverCard Tab-pass/Enter-in/Esc-out, top-pill anti-leakage, focus settle animation light/dark/reduced-motion, hover no-border)");
    app.exit(0);
  } catch (err) {
    console.error("FAIL:", err);
    if (errors.length) console.error("Renderer errors:", errors);
    app.exit(1);
  } finally {
    if (win && !win.isDestroyed()) win.destroy();
  }
});

#!/usr/bin/env node
'use strict';

/**
 * Real Electron integration test for Settings tab keyboard shortcuts:
 * 1. F2 enters Settings tab; Esc on clean Settings main page returns to Chat tab,
 *    restores composer focus via composerFocusTickle, and NEVER opens global sidebar.
 * 2. Chat state Esc preserves global sidebar open/close behavior; Project & Docs
 *    workspaces preserve F2/Esc behavior; exiting Settings opened from Project returns
 *    to Project without clobbering workspace state.
 * 3. Nested modals, dropdowns, shortcut recording, IME composition, focused text
 *    inputs, and unsaved drafts (agent SOUL / timezone) take priority over Settings Esc
 *    and Settings tab navigation without losing unsaved data.
 * 4. Settings tab Command+1..9 (macOS) / Control+1..9 (Windows/Linux) jump directly
 *    in actual visual tab order; Command/Control+ArrowUp/ArrowDown immediately cycle
 *    and wrap across all 12 tabs including Executor; holding Command/Control shows
 *    reused ConversationTabBadge hints (1..9, Esc on Executor for macOS, cyclic up/down
 *    arrows) and hides them on release; Cmd/Ctrl+0 and textarea Cmd/Ctrl+Up/Down yield.
 *
 * Usage:
 *   node scripts/test-settings-shortcuts-electron.cjs
 */

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');

if (!process.versions.electron) {
  const electronBin = path.join(root, 'node_modules/.bin/electron');
  const userDataDir = path.join(os.tmpdir(), `flops-probe-settings-kb-${crypto.randomUUID()}`);
  fs.mkdirSync(userDataDir, { recursive: true });
  try {
    const res = spawnSync(
      electronBin,
      [`--user-data-dir=${userDataDir}`, __filename],
      {
        cwd: root,
        stdio: 'inherit',
        timeout: 120000,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '' },
      },
    );
    process.exit(res.status ?? 1);
  } finally {
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
}

const { app, BrowserWindow } = require('electron');
const webpack = require('webpack');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function buildFixtureBundle(workDir) {
  const entryPath = path.join(workDir, 'fixture-entry.jsx');
  const outPath = path.join(workDir, 'bundle.js');

  fs.writeFileSync(
    entryPath,
    `
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import SettingsTab from ${JSON.stringify(path.join(root, 'src/components/SettingsTab.jsx'))};
import WelcomeDialog from ${JSON.stringify(path.join(root, 'src/components/WelcomeDialog.jsx'))};
import { dispatcher, useShortcutHost } from ${JSON.stringify(path.join(root, 'src/shortcuts/store.js'))};
import { createSidebarShortcutController } from ${JSON.stringify(path.join(root, 'main/shortcuts.mjs'))};
import { hasVisibleAriaModal, isEscClaimActive } from ${JSON.stringify(path.join(root, 'src/lib/escClaimRegistry.js'))};
import { createRuntimeInfoStore } from ${JSON.stringify(path.join(root, 'src/lib/runtimeInfoStore.js'))};
import ${JSON.stringify(path.join(root, 'src/app.css'))};
import ${JSON.stringify(path.join(root, 'src/theme-desktop.css'))};

function makeCoreApi(platform) {
  return {
    platform,
    setModel: async () => ({ ok: true }),
    getKeymap: async () => ({ overrides: {} }),
    setKeymap: async ({ overrides }) => ({ overrides }),
    getAgentIds: async () => ({ agent_ids: ['default'] }),
    getAgentProfile: async () => ({ display_name: 'FLOPS', call_name: 'Flops' }),
    getAgentFile: async ({ file }) => ({ content: file.includes('SOUL') ? 'Original soul' : '', max_chars: 32000 }),
    setAgentProfile: async () => ({ ok: true }),
    setAgentFile: async () => ({ ok: true }),
    cancelAgentRead: async () => ({ ok: true }),
    getSessions: async () => ({ sessions: [{ access_token: 'tok-1', device_name: 'Mac', is_current: true }] }),
    deskPet: {
      getSettings: async () => ({ enabled: false, floatBallStyle: 'orb', floatBallSize: 56, styleOptions: [{ id: 'orb', label: 'Orb' }] }),
    },
    getExecutorSkillsShow: async () => ({ workspace_root: '/tmp/ws', effective_for_model: [] }),
    localExecutorDevices: async () => ({ devices: [] }),
    networkGet: async () => ({ saved: false, gui_effective: false, core_effective: false }),
    oauth: async () => ({ connected: false }),
  };
}

const MODEL_CONFIG = {
  allowlist_provider_catalog: [
    { key: 'official', label: '官方' },
    { key: 'openai', label: 'OpenAI' },
    { key: 'anthropic', label: 'Anthropic' },
  ],
  all_models: {
    'GPT-5': 'openai:gpt-5',
    'Claude 4': 'anthropic:claude-4',
  },
  provider_key_status: {},
  model_capabilities: {},
  model_thinking_strengths: {},
};

const MODEL_OPTIONS = [
  { label: 'GPT-5', value: 'openai:gpt-5' },
  { label: 'Claude 4', value: 'anthropic:claude-4' },
];

function Harness() {
  const [platform, setPlatform] = useState('darwin');
  const coreApi = useMemo(() => {
    const api = makeCoreApi(platform);
    window.flopsCore = api;
    return api;
  }, [platform]);

  useShortcutHost(coreApi);

  const [activeTab, setActiveTab] = useState('chat');
  const [activeSettingsSection, setActiveSettingsSection] = useState('general');
  const [selectedProject, setSelectedProject] = useState(null);
  const [projectSubTab, setProjectSubTab] = useState('chat');
  const [docsOpen, setDocsOpen] = useState(false);
  const [historyDropdownOpen, setHistoryDropdownOpen] = useState(false);
  const [welcomeDialogOpen, setWelcomeDialogOpen] = useState(false);
  const [composerFocusTickle, setComposerFocusTickle] = useState(0);
  const [defaultModel, setDefaultModel] = useState('openai:gpt-5');
  const [timeZone, setTimeZone] = useState('Asia/Shanghai');
  const [runtimeInfoStore] = useState(() => createRuntimeInfoStore());

  const composerRef = useRef(null);
  const chatHiddenRef = useRef(false);
  chatHiddenRef.current = activeTab !== 'chat';
  const historyOpenRef = useRef(false);
  historyOpenRef.current = historyDropdownOpen;

  // Mirror src/index.js prevChatReachableRef -> composerFocusTickle
  const prevChatReachableRef = useRef(null);
  useEffect(() => {
    const reachable = activeTab === 'chat' && !selectedProject && !docsOpen;
    if (prevChatReachableRef.current === false && reachable) {
      setComposerFocusTickle((n) => n + 1);
    }
    prevChatReachableRef.current = reachable;
  }, [activeTab, selectedProject, docsOpen]);

  // Mirror ChatConversationPanel composerFocusTickle focus restoration
  const prevTickleRef = useRef(composerFocusTickle);
  useEffect(() => {
    if (composerFocusTickle === prevTickleRef.current) return;
    prevTickleRef.current = composerFocusTickle;
    const focusNow = () => composerRef.current?.focus?.();
    focusNow();
    const t = setTimeout(focusNow, 0);
    return () => clearTimeout(t);
  }, [composerFocusTickle]);

  // Mirror src/index.js F1/F2/F3 tab registration
  useEffect(() => {
    const PROJECT_SUBTABS = ['chat', 'graph', 'info'];
    const cleanups = [1, 2, 3].map((n) =>
      dispatcher.register(\`workspace.tab.select.\${n}\`, () => {
        if (activeTab === 'chat' && selectedProject) {
          const k = PROJECT_SUBTABS[n - 1];
          if (k) setProjectSubTab(k);
          return;
        }
        if (activeTab === 'chat' && !selectedProject && !docsOpen) {
          if (n === 1) setActiveTab('chat');
          else if (n === 2) {
            setHistoryDropdownOpen(false);
            setActiveTab('settings');
          }
          return;
        }
        if (activeTab === 'settings') {
          if (n === 1) setActiveTab('chat');
        }
      }),
    );
    return () => cleanups.forEach((fn) => fn());
  }, [activeTab, selectedProject, docsOpen]);

  // Mirror ChatTab.jsx createSidebarShortcutController with chatHiddenRef guard
  useEffect(() => {
    const isBlocked = () => isEscClaimActive() || hasVisibleAriaModal();
    const controller = createSidebarShortcutController({
      mac: platform === 'darwin',
      isOpen: () => historyOpenRef.current,
      isBlocked: () => chatHiddenRef.current || isBlocked(),
      onOpen: () => setHistoryDropdownOpen(true),
      onClose: () => setHistoryDropdownOpen(false),
      onDoubleEscClose: () => {
        setSelectedProject(null);
        setDocsOpen(false);
      },
    });
    window.addEventListener('keydown', controller.onCaptureKeyDown, true);
    window.addEventListener('keyup', controller.onCaptureKeyUp, true);
    window.addEventListener('keydown', controller.onBubbleKeyDown, false);
    window.addEventListener('keyup', controller.onBubbleKeyUp, false);
    window.addEventListener('blur', controller.clear);
    return () => {
      window.removeEventListener('keydown', controller.onCaptureKeyDown, true);
      window.removeEventListener('keyup', controller.onCaptureKeyUp, true);
      window.removeEventListener('keydown', controller.onBubbleKeyDown, false);
      window.removeEventListener('keyup', controller.onBubbleKeyUp, false);
      window.removeEventListener('blur', controller.clear);
    };
  }, [platform]);

  const handleExitSettings = useCallback(() => {
    setActiveTab('chat');
  }, []);

  window.__harness = {
    getState: () => ({
      platform,
      activeTab,
      activeSettingsSection,
      selectedProject,
      projectSubTab,
      docsOpen,
      historyDropdownOpen,
      welcomeDialogOpen,
      composerFocusTickle,
      activeElementId: document.activeElement?.id || '',
      activeElementTag: document.activeElement?.tagName || '',
      composerFocused: document.activeElement === composerRef.current,
    }),
    setPlatform,
    setActiveTab,
    setActiveSettingsSection,
    setSelectedProject,
    setProjectSubTab,
    setDocsOpen,
    setHistoryDropdownOpen,
    setWelcomeDialogOpen,
    focusComposer: () => composerRef.current?.focus?.(),
    blurActive: () => document.activeElement?.blur?.(),
  };

  const session = useMemo(() => ({ user_id: 'test-user', device_id: 'dev-1', server_base_url: '' }), []);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100vh' }}>
      <div id="chat-tab" style={activeTab !== 'chat' ? { display: 'none' } : { flex: 1 }}>
        <div id="sidebar" data-open={String(historyDropdownOpen)} />
        <textarea id="chat-composer" ref={composerRef} defaultValue="" />
      </div>
      {activeTab === 'settings' ? (
        <SettingsTab
          coreApi={coreApi}
          activeSection={activeSettingsSection}
          onSectionChange={setActiveSettingsSection}
          onExitSettings={handleExitSettings}
          showModelPriceInDropdown={true}
          onShowModelPriceChange={() => {}}
          allowlistSaveError=""
          modelConfigForSettings={MODEL_CONFIG}
          modelCatalogueRefreshing={false}
          modelCatalogueRefreshError=""
          onRefreshModelCatalogue={() => {}}
          onOAuthModelsChanged={() => {}}
          defaultModel={defaultModel}
          defaultModelOptions={MODEL_OPTIONS}
          defaultModelLoading={false}
          defaultModelSaving={false}
          defaultModelError=""
          onDefaultModelChange={setDefaultModel}
          allowlistSelectedIds={[]}
          allowlistProviderKeys={['official', 'openai', 'anthropic']}
          onAllowlistProviderKeyToggle={() => {}}
          onAllowlistModelToggle={() => {}}
          allowlistProvidersExpanded={{}}
          onAllowlistProviderToggle={() => {}}
          startupSetting={{ supported: false, enabled: false }}
          onToggleStartup={() => {}}
          startupCtlLoading={false}
          windowCloseBehavior={{ destroyWindowOnClose: true }}
          onToggleWindowClose={() => {}}
          windowCloseCtlLoading={false}
          quickOpenGlobalShortcut={{ primaryAccelerator: 'Shift+Space', secondaryAccelerator: 'Control+Shift+G', primaryRegistered: true }}
          onApplyQuickOpenGlobalShortcut={async () => ({ ok: true })}
          appIcon={{ appIcon: 'tray-icon' }}
          onSelectAppIcon={() => {}}
          appIconOptions={[{ id: 'tray-icon', label: 'Default' }]}
          appIconCtlLoading={false}
          appearanceMode="light"
          onAppearanceModeChange={() => {}}
          appVersion="0.6.0"
          onCheckForUpdates={() => {}}
          updateStatus="idle"
          updateNewVersion=""
          updateProgress={0}
          updateError=""
          clientOutdated={null}
          onQuitAndInstall={() => {}}
          versionHistoryExpanded={false}
          onVersionHistoryExpandToggle={() => {}}
          versionHistory={[]}
          onLoadVersionHistory={() => {}}
          versionHistoryLoading={false}
          versionHistoryError=""
          changelogByVersion={{}}
          bundledManifest={null}
          runtimeInfoStore={runtimeInfoStore}
          expandedChangelogVersion={null}
          onExpandedChangelogVersionChange={() => {}}
          onOpenWelcomeDialog={() => setWelcomeDialogOpen(true)}
          downloadingVersion=""
          downloadingPercent={0}
          onDownloadVersion={() => {}}
          showTokenUsageInChat={true}
          onShowTokenUsageInChatChange={() => {}}
          hideShortThinking={false}
          onHideShortThinkingChange={() => {}}
          midGenerationSendMode="enter_interject"
          onMidGenerationSendModeChange={() => {}}
          ttsAutoplay={false}
          onTtsAutoplayChange={() => {}}
          usageCurrencyDisplay="usd"
          onUsageCurrencyDisplayChange={() => {}}
          timeZone={timeZone}
          onTimeZoneChange={async (tz) => { setTimeZone(tz); return tz; }}
          usageSummary={null}
          usageSummaryLoading={false}
          usageSummaryError={null}
          onRefreshUsageSummary={() => {}}
          onGoToExecutorTab={() => setActiveSettingsSection('executor')}
          runtimeUp={false}
          executorConfigLoading={false}
          executorConfigSaveLoading={false}
          executorWorkspaceRoot=""
          onExecutorWorkspaceChange={() => {}}
          onExecutorWorkspaceBlur={() => {}}
          executorAllowOutside={false}
          onExecutorAllowOutsideToggle={() => {}}
          executorConfigSaveError=""
          onExecutorDeviceNameSave={async () => ({ ok: true })}
          executorWorkspacePlaceholder="/tmp"
          onRuntimeStart={() => {}}
          onRuntimeRestart={() => {}}
          onRuntimeStop={() => {}}
          onRefreshRuntimeInfo={() => {}}
          runtimeCtlLoading={false}
          runtimeInfoRefreshing={false}
          runtimeControlError=""
          session={session}
          onLogout={() => {}}
        />
      ) : null}
      <WelcomeDialog
        open={welcomeDialogOpen}
        onClose={() => setWelcomeDialogOpen(false)}
        kind="upgrade"
        prevVersion="0.5.0"
        displayVersion="0.6.0"
        appVersion="0.6.0"
        fromDoubleClick={true}
        changelogByVersion={{}}
      />
    </div>
  );
}

createRoot(document.getElementById('root')).render(<Harness />);
`,
  );

  return new Promise((resolve, reject) => {
    const compiler = webpack({
      mode: 'development',
      devtool: false,
      context: root,
      entry: entryPath,
      output: {
        path: workDir,
        filename: 'bundle.js',
      },
      resolve: {
        modules: [path.join(root, 'node_modules'), 'node_modules'],
        extensions: ['.js', '.jsx', '.mjs', '.json'],
        alias: {
          '@flops/overlay-events': path.join(root, 'src/flowtask-core/ui/overlay/overlayEvents.js'),
          '@': path.join(root, 'src'),
        },
      },
      module: {
        rules: [
          {
            test: /\.(js|jsx)$/,
            exclude: /node_modules/,
            use: {
              loader: 'babel-loader',
              options: {
                presets: [
                  '@babel/preset-env',
                  ['@babel/preset-react', { runtime: 'automatic' }],
                ],
              },
            },
          },
          {
            test: /\.css$/,
            use: ['style-loader', 'css-loader'],
          },
        ],
      },
    });
    compiler.run((err, stats) => {
      compiler.close(() => {});
      if (err) return reject(err);
      if (stats.hasErrors()) {
        return reject(new Error(stats.toString({ all: false, errors: true })));
      }
      resolve(outPath);
    });
  });
}

app.dock?.hide();

app.whenReady().then(async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flops-settings-kb-'));
  let win = null;
  let exitCode = 1;
  try {
    const bundlePath = await buildFixtureBundle(workDir);
    const htmlPath = path.join(workDir, 'index.html');
    fs.writeFileSync(
      htmlPath,
      `<!doctype html><html><head><meta charset="utf-8" /></head><body style="margin:0"><div id="root"></div><script src="./bundle.js"></script></body></html>`,
    );

    win = new BrowserWindow({
      width: 1080,
      height: 760,
      show: false,
      x: -4000,
      y: -4000,
      webPreferences: {
        contextIsolation: false,
        nodeIntegration: false,
      },
    });
    win.webContents.on('console-message', (_e, level, msg) => {
      if (level >= 3) console.error('[renderer error]', msg);
    });

    await win.loadFile(htmlPath);
    await wait(250);

    const evalJs = (code) => win.webContents.executeJavaScript(code, true);
    const getState = () => evalJs('window.__harness.getState()');

    const sendKey = async (keyCode, modifiers = []) => {
      win.webContents.sendInputEvent({ type: 'rawKeyDown', keyCode, modifiers });
      await wait(20);
      win.webContents.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
      await wait(60);
    };

    // Wait for keymap ready
    await evalJs(`new Promise((r) => setTimeout(r, 100))`);

    // 1. Start on Chat with composer focused -> F2 enters Settings -> Esc returns to Chat + restores focus without opening sidebar
    await evalJs('window.__harness.focusComposer()');
    await wait(30);
    assert.equal((await getState()).composerFocused, true, 'Composer should start focused');

    await sendKey('F2');
    let st = await getState();
    assert.equal(st.activeTab, 'settings', 'F2 in Chat must enter Settings tab');
    assert.equal(st.historyDropdownOpen, false, 'Sidebar must remain closed after F2');

    await sendKey('Escape');
    await wait(60);
    st = await getState();
    assert.equal(st.activeTab, 'chat', 'Esc on Settings main page must return to Chat tab');
    assert.equal(st.historyDropdownOpen, false, 'Esc returning from Settings must NOT open global sidebar');
    assert.equal(st.composerFocused, true, 'Returning from Settings via Esc must restore composer focus');
    assert.ok(st.composerFocusTickle >= 1, 'composerFocusTickle must fire on Settings -> Chat');

    // 2. Chat state Esc preserves old global sidebar open/close behavior
    await sendKey('Escape');
    st = await getState();
    assert.equal(st.activeTab, 'chat', 'Esc in Chat must stay in Chat');
    assert.equal(st.historyDropdownOpen, true, 'Esc in Chat must still open global sidebar');

    await sendKey('Escape');
    st = await getState();
    assert.equal(st.historyDropdownOpen, false, 'Second Esc in Chat must close global sidebar');

    // 3. Other workspaces (Project & Docs) preserve existing F2/Esc behavior
    await evalJs('window.__harness.setSelectedProject({ id: "p1", name: "Proj 1" })');
    await wait(40);
    await sendKey('F2');
    st = await getState();
    assert.equal(st.activeTab, 'chat', 'F2 in Project workspace must NOT open Settings');
    assert.equal(st.projectSubTab, 'graph', 'F2 in Project workspace must switch to Tasks sub-tab');

    await sendKey('Escape');
    st = await getState();
    assert.equal(st.historyDropdownOpen, true, 'Esc in Project workspace must still open sidebar');
    await sendKey('Escape');
    await wait(40);
    st = await getState();
    assert.equal(st.historyDropdownOpen, false, 'Second Esc must close sidebar');
    assert.equal(st.selectedProject, null, 'Double-Esc (<500ms) in Project workspace must preserve clearing project');

    // Entering Settings while selectedProject is active -> Esc returns to Project workspace intact
    await evalJs('window.__harness.setSelectedProject({ id: "p1", name: "Proj 1" }); window.__harness.setActiveTab("settings");');
    await wait(40);
    await sendKey('Escape');
    st = await getState();
    assert.equal(st.activeTab, 'chat', 'Esc from Settings must return to prior workspace');
    assert.equal(st.selectedProject?.id, 'p1', 'Selected project must remain intact');

    // Docs workspace: F2 no-op, Esc opens sidebar
    await evalJs('window.__harness.setSelectedProject(null); window.__harness.setDocsOpen(true);');
    await wait(40);
    await sendKey('F2');
    st = await getState();
    assert.equal(st.activeTab, 'chat', 'F2 in Docs workspace must be a no-op');
    await sendKey('Escape');
    st = await getState();
    assert.equal(st.historyDropdownOpen, true, 'Esc in Docs workspace must open sidebar');
    await sendKey('Escape');
    await evalJs('window.__harness.setDocsOpen(false)');
    await wait(50);

    // 4. Enter Settings via F2: test macOS Command+Digit (1..9), Command+Up/Down cyclic, and Hold Badges
    await sendKey('F2');
    assert.equal((await getState()).activeTab, 'settings');
    assert.equal((await getState()).activeSettingsSection, 'general');

    // Hold Command (Meta) -> badges appear in exact visual order
    await evalJs(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Meta', code: 'MetaLeft', metaKey: true, bubbles: true }))`);
    await wait(40);
    const macBadges = await evalJs(`
      Array.from(document.querySelectorAll('[data-settings-tab-badge]')).map((el) => {
        const rect = el.getBoundingClientRect();
        return {
          tab: el.getAttribute('data-settings-tab-badge'),
          text: el.textContent.trim(),
          direction: el.getAttribute('data-direction') || '',
          execHint: el.getAttribute('data-executor-cmd-badge') || '',
          visible: rect.width > 0 && rect.height > 0,
        };
      })
    `);
    assert.equal(macBadges.length, 10, 'Holding Command on general should show 9 numbered tabs + Executor badge');
    assert.deepEqual(
      macBadges.slice(0, 9).map((b) => [b.tab, b.text, b.direction]),
      [
        ['general', '1', ''],
        ['models', '2', 'down'],
        ['usage', '3', ''],
        ['agents', '4', ''],
        ['devices', '5', ''],
        ['skills', '6', ''],
        ['account', '7', ''],
        ['desktop', '8', ''],
        ['deskPet', '9', ''],
      ],
    );
    assert.deepEqual(macBadges[9], {
      tab: 'executor',
      text: 'Esc',
      direction: 'up',
      execHint: 'Esc',
      visible: true,
    });
    assert.ok(macBadges.every((b) => b.visible), 'Every rendered badge must have positive layout rect');

    // Release Command -> badges immediately vanish
    await evalJs(`window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Meta', code: 'MetaLeft', metaKey: false, bubbles: true }))`);
    await wait(40);
    assert.equal(await evalJs(`document.querySelectorAll('[data-settings-tab-badge]').length`), 0, 'Releasing Command must hide all badges');

    // Command + Digit direct jump
    await sendKey('2', ['meta']);
    assert.equal((await getState()).activeSettingsSection, 'models', 'Cmd+2 must jump to models');

    await sendKey('9', ['meta']);
    assert.equal((await getState()).activeSettingsSection, 'deskPet', 'Cmd+9 must jump to deskPet');

    // Command + 0 must NOT hijack system zoom reset
    await sendKey('0', ['meta']);
    assert.equal((await getState()).activeSettingsSection, 'deskPet', 'Cmd+0 must be ignored');

    // Command + ArrowDown immediate cyclic switch (deskPet -> shortcuts -> updates -> executor -> general)
    await sendKey('Down', ['meta']);
    assert.equal((await getState()).activeSettingsSection, 'shortcuts', 'Cmd+Down from deskPet -> shortcuts');
    await sendKey('Down', ['meta']);
    assert.equal((await getState()).activeSettingsSection, 'updates', 'Cmd+Down from shortcuts -> updates');
    await sendKey('Down', ['meta']);
    assert.equal((await getState()).activeSettingsSection, 'executor', 'Cmd+Down from updates -> executor');
    await sendKey('Down', ['meta']);
    assert.equal((await getState()).activeSettingsSection, 'general', 'Cmd+Down from executor must wrap to general');

    // Command + ArrowUp from general wraps immediately to executor
    await sendKey('Up', ['meta']);
    assert.equal((await getState()).activeSettingsSection, 'executor', 'Cmd+Up from general must wrap to executor');

    // 5. Nested modal & dropdown priority in Models section
    await sendKey('2', ['meta']);
    assert.equal((await getState()).activeSettingsSection, 'models');

    // 5a. ModelPicker dropdown
    await evalJs(`document.getElementById('default-model-select').click()`);
    await wait(40);
    assert.equal(await evalJs(`Boolean(document.querySelector('.model-menu'))`), true, 'ModelPicker menu must open');
    await sendKey('Escape');
    await wait(40);
    assert.equal(await evalJs(`Boolean(document.querySelector('.model-menu'))`), false, 'First Esc must close ModelPicker menu');
    assert.equal((await getState()).activeTab, 'settings', 'Closing ModelPicker must NOT exit Settings');

    // 5b. Add Provider modal (blocks both Esc exit AND Cmd+digit/badges)
    await evalJs(`document.querySelector('.allowlist-add-provider-btn').click()`);
    await wait(40);
    assert.equal(await evalJs(`Boolean(document.querySelector('.allowlist-modal[aria-modal="true"]'))`), true, 'Add provider modal must be aria-modal');

    // Hold Command while modal open -> badges must NOT show, Cmd+1 must NOT switch section
    await evalJs(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Meta', code: 'MetaLeft', metaKey: true, bubbles: true }))`);
    await wait(30);
    assert.equal(await evalJs(`document.querySelectorAll('[data-settings-tab-badge]').length`), 0, 'Badges must stay hidden while modal is open');
    await sendKey('1', ['meta']);
    assert.equal((await getState()).activeSettingsSection, 'models', 'Cmd+1 must yield while modal is open');

    await sendKey('Escape');
    await wait(40);
    assert.equal(await evalJs(`Boolean(document.querySelector('.allowlist-modal'))`), false, 'First Esc must close Add Provider modal');
    assert.equal((await getState()).activeTab, 'settings', 'Closing Add Provider modal must NOT exit Settings');

    // 5c. Account modals (ChangePasswordModal & AccountSecurityModal)
    await sendKey('7', ['meta']);
    assert.equal((await getState()).activeSettingsSection, 'account');
    await evalJs(`Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim() === '修改密码').click()`);
    await wait(40);
    assert.equal(await evalJs(`Boolean(document.querySelector('#user-system-change-password-title'))`), true, 'ChangePasswordModal must open');
    await sendKey('Escape');
    await wait(40);
    assert.equal(await evalJs(`Boolean(document.querySelector('#user-system-change-password-title'))`), false, 'Esc must close ChangePasswordModal');
    assert.equal((await getState()).activeTab, 'settings', 'Closing ChangePasswordModal must NOT exit Settings');

    await evalJs(`Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim() === '账号与安全').click()`);
    await wait(60);
    assert.equal(await evalJs(`Boolean(document.querySelector('[aria-modal="true"]'))`), true, 'AccountSecurityModal must open');
    await sendKey('Escape');
    await wait(40);
    assert.equal(await evalJs(`Boolean(document.querySelector('[aria-modal="true"]'))`), false, 'Esc must close AccountSecurityModal');
    assert.equal((await getState()).activeTab, 'settings', 'Closing AccountSecurityModal must NOT exit Settings');

    // 5d. WelcomeDialog modal priority
    await evalJs('window.__harness.setWelcomeDialogOpen(true)');
    await wait(40);
    assert.equal(await evalJs(`Boolean(document.querySelector('#welcome-dialog-title'))`), true);
    await sendKey('Escape');
    await wait(40);
    assert.equal((await getState()).welcomeDialogOpen, false, 'Esc must close WelcomeDialog first');
    assert.equal((await getState()).activeTab, 'settings', 'Closing WelcomeDialog must NOT exit Settings');

    // 6. ShortcutSettings recording priority (blocks Esc exit, Cmd+digit, and badges)
    await sendKey('9', ['meta']); // deskPet
    await sendKey('Down', ['meta']); // shortcuts
    assert.equal((await getState()).activeSettingsSection, 'shortcuts');
    await evalJs(`Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim() === '修改').click()`);
    await wait(40);
    assert.equal(await evalJs(`document.body.textContent.includes('Esc 取消')`), true, 'Shortcut recording prompt must appear');

    await sendKey('2', ['meta']);
    assert.equal((await getState()).activeSettingsSection, 'shortcuts', 'Cmd+2 during recording must NOT switch Settings tab');
    assert.equal(await evalJs(`document.body.textContent.includes('Command 2')`), true, 'Cmd+2 must be captured by recorder');

    await sendKey('Escape');
    await wait(40);
    assert.equal(await evalJs(`document.body.textContent.includes('Esc 取消')`), false, 'First Esc must cancel shortcut recording');
    assert.equal((await getState()).activeTab, 'settings', 'Cancelling recording must NOT exit Settings');

    // 7. IME composition & unsaved drafts protection (Timezone & Agent SOUL.md)
    await sendKey('1', ['meta']); // general
    assert.equal((await getState()).activeSettingsSection, 'general');

    // Focus timezone input, simulate IME composition Esc -> stays focused and stays in Settings
    await evalJs(`(() => {
      const inp = document.getElementById('desktop-settings-time-zone');
      inp.focus();
      inp.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true }));
    })()`);
    await wait(30);
    st = await getState();
    assert.equal(st.activeTab, 'settings', 'IME Esc must NOT exit Settings');
    assert.equal(st.activeElementId, 'desktop-settings-time-zone', 'IME Esc must NOT blur input');

    // End composition and immediately fire Esc within post-composition guard
    await evalJs(`(() => {
      const inp = document.getElementById('desktop-settings-time-zone');
      inp.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
      inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    })()`);
    await wait(30);
    assert.equal((await getState()).activeTab, 'settings', 'Post-compositionend Esc must NOT exit Settings');
    await wait(70);

    // Clean focused text input: first Esc blurs input, stays in Settings; second Esc exits to Chat
    await sendKey('Escape');
    st = await getState();
    assert.equal(st.activeTab, 'settings', 'First Esc in focused text input must blur without exiting');
    assert.notEqual(st.activeElementId, 'desktop-settings-time-zone', 'First Esc must blur clean text input');

    // Edit timezone draft (unsaved!) -> Esc must NOT lose unsaved draft or exit Settings
    await evalJs(`(() => {
      const inp = document.getElementById('desktop-settings-time-zone');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(inp, 'America/New_York');
      inp.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await wait(40);
    await sendKey('Escape');
    st = await getState();
    assert.equal(st.activeTab, 'settings', 'Unsaved timezone draft must block Esc exit');
    assert.equal(await evalJs(`document.getElementById('desktop-settings-time-zone').value`), 'America/New_York');

    // Revert timezone draft to saved value
    await evalJs(`(() => {
      const inp = document.getElementById('desktop-settings-time-zone');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(inp, 'Asia/Shanghai');
      inp.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await wait(40);

    // Agents SOUL.md: Cmd+Up/Down inside textarea yields; unsaved SOUL draft blocks Esc exit
    await sendKey('4', ['meta']);
    assert.equal((await getState()).activeSettingsSection, 'agents');
    await wait(120);
    await evalJs(`(() => {
      const ta = document.querySelector('.settings-agent-code-editor');
      ta.focus();
    })()`);
    await wait(30);
    await sendKey('Up', ['meta']);
    assert.equal((await getState()).activeSettingsSection, 'agents', 'Cmd+Up inside SOUL textarea must yield to native text navigation');

    await evalJs(`(() => {
      const ta = document.querySelector('.settings-agent-code-editor');
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(ta, 'Unsaved SOUL change');
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      ta.blur();
    })()`);
    await wait(40);
    await sendKey('Escape');
    assert.equal((await getState()).activeTab, 'settings', 'Unsaved SOUL draft must block Esc exit even after blur');
    assert.equal(await evalJs(`document.querySelector('.settings-agent-code-editor').value`), 'Unsaved SOUL change');

    // Reset SOUL draft via Cancel button -> now Esc exits cleanly back to Chat
    await evalJs(`Array.from(document.querySelectorAll('.settings-agents-footer-actions button')).find(b => b.textContent.trim() === '取消').click()`);
    await wait(40);
    await sendKey('Escape');
    await wait(60);
    st = await getState();
    assert.equal(st.activeTab, 'chat', 'Esc after clearing unsaved draft must return to Chat');
    assert.equal(st.composerFocused, true, 'Composer focus must be restored');
    assert.equal(st.historyDropdownOpen, false, 'Sidebar must remain closed');

    // 8. Windows / Linux Control modifier parity (Control+Digit, Control+Up/Down, Control hold badges)
    await evalJs('window.__harness.setPlatform("win32")');
    await wait(50);
    await sendKey('F2');
    await evalJs('window.__harness.setActiveSettingsSection("general")');
    await wait(50);

    // Hold Control -> badges appear (1..9 + cyclic up on executor, no Esc hint on Windows)
    await evalJs(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Control', code: 'ControlLeft', ctrlKey: true, bubbles: true }))`);
    await wait(40);
    const winBadges = await evalJs(`
      Array.from(document.querySelectorAll('[data-settings-tab-badge]')).map((el) => ({
        tab: el.getAttribute('data-settings-tab-badge'),
        text: el.textContent.trim(),
        direction: el.getAttribute('data-direction') || '',
      }))
    `);
    assert.equal(winBadges.length, 10, 'Holding Control on Win/Linux should show 1..9 + cyclic up on executor');
    assert.deepEqual(winBadges[0], { tab: 'general', text: '1', direction: '' });
    assert.deepEqual(winBadges[1], { tab: 'models', text: '2', direction: 'down' });
    assert.deepEqual(winBadges[9], { tab: 'executor', text: '', direction: 'up' });

    await evalJs(`window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Control', code: 'ControlLeft', ctrlKey: false, bubbles: true }))`);
    await wait(40);
    assert.equal(await evalJs(`document.querySelectorAll('[data-settings-tab-badge]').length`), 0, 'Releasing Control must hide badges');

    // Meta+5 must NOT jump on Windows/Linux; Control+5 MUST jump to devices
    await sendKey('5', ['meta']);
    assert.equal((await getState()).activeSettingsSection, 'general', 'Meta+5 must be ignored on Win/Linux');

    await sendKey('5', ['control']);
    assert.equal((await getState()).activeSettingsSection, 'devices', 'Control+5 must jump to devices on Win/Linux');

    await sendKey('1', ['control']);
    assert.equal((await getState()).activeSettingsSection, 'general', 'Control+1 must jump to general');

    await sendKey('Up', ['control']);
    assert.equal((await getState()).activeSettingsSection, 'executor', 'Control+Up from general must wrap to executor');

    await sendKey('Down', ['control']);
    assert.equal((await getState()).activeSettingsSection, 'general', 'Control+Down from executor must wrap to general');

    // Esc on Win/Linux Settings returns to Chat without opening sidebar
    await sendKey('Escape');
    await wait(60);
    st = await getState();
    assert.equal(st.activeTab, 'chat', 'Win/Linux Esc in Settings must return to Chat');
    assert.equal(st.historyDropdownOpen, false, 'Win/Linux Esc returning from Settings must NOT open sidebar');
    assert.equal(st.composerFocused, true, 'Win/Linux Esc returning from Settings must restore composer focus');

    console.log('PASS: Settings Esc return, modal/IME/recording/draft priority, Cmd/Ctrl+Digit, Cmd/Ctrl+Up/Down wrap, and hold badges verified in real Electron.');
    exitCode = 0;
  } catch (err) {
    console.error('FAIL:', err);
    exitCode = 1;
  } finally {
    try {
      if (win && !win.isDestroyed()) win.destroy();
    } catch {}
    try {
      fs.rmSync(workDir, { recursive: true, force: true });
    } catch {}
    app.exit(exitCode);
  }
});

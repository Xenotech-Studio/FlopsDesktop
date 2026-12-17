import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  OUTSIDE_CLOSE_DRAG_THRESHOLD_PX,
  createSidebarOutsideCloseController,
} from '../src/lib/sidebarOutsideClose.mjs';

const require = createRequire(import.meta.url);
const webpack = require('webpack');

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = dirname(__dirname);
const baseWebpackConfig = require(join(root, 'config/webpack.config.js'));

function makeFakeElement({ inside = false, matchesSelector = null } = {}) {
  return {
    __inside: inside,
    closest(sel) {
      if (!matchesSelector) return null;
      return sel.includes(matchesSelector) ? this : null;
    },
  };
}

function makeFakeEnv({ selectionText = '' } = {}) {
  let currentSelection = selectionText;
  let nowMs = 1000;
  let closeCalls = 0;
  let open = true;
  let blockingModal = false;
  const scheduled = [];
  let nextTimerId = 1;

  const rootEl = {
    contains(el) {
      return Boolean(el && el.__inside);
    },
  };

  const doc = {
    defaultView: {
      getSelection: () => ({
        isCollapsed: !currentSelection,
        toString: () => currentSelection,
      }),
    },
    addEventListener() {},
    removeEventListener() {},
  };

  const ctrl = createSidebarOutsideCloseController({
    getRootEl: () => rootEl,
    onClose: () => {
      closeCalls += 1;
      open = false;
    },
    isOpen: () => open,
    hasBlockingModal: () => blockingModal,
    doc,
    win: { addEventListener() {}, removeEventListener() {} },
    now: () => nowMs,
    scheduleFallback: (fn) => {
      const id = nextTimerId++;
      scheduled.push({ id, fn, cancelled: false });
      return id;
    },
    cancelFallback: (id) => {
      const entry = scheduled.find((item) => item.id === id);
      if (entry) entry.cancelled = true;
    },
  });

  const flushFallbacks = () => {
    for (const item of scheduled.splice(0)) {
      if (!item.cancelled) item.fn();
    }
  };

  return {
    ctrl,
    getCloseCalls: () => closeCalls,
    setOpen: (v) => { open = v; },
    setBlockingModal: (v) => { blockingModal = v; },
    setSelection: (s) => { currentSelection = s; },
    advanceTime: (ms) => { nowMs += ms; },
    flushFallbacks,
  };
}

test('sidebarOutsideClose: closes on release/click, never on mousedown, and handles touch fallback', () => {
  const env = makeFakeEnv();
  const outsideEl = makeFakeElement({ inside: false });

  // Normal pointer click: down does NOT close; up + click DOES close
  env.ctrl.onPointerDown({ button: 0, pointerId: 1, clientX: 500, clientY: 200, target: outsideEl });
  env.ctrl.onMouseDown({ button: 0, clientX: 500, clientY: 200, target: outsideEl });
  assert.equal(env.getCloseCalls(), 0, 'must not close on pointerdown/mousedown');

  env.ctrl.onPointerUp({ button: 0, pointerId: 1, clientX: 502, clientY: 201, target: outsideEl });
  assert.equal(env.getCloseCalls(), 0, 'waits for click before fallback timer');
  env.ctrl.handleClick({ target: outsideEl });
  assert.equal(env.getCloseCalls(), 1, 'closes on click release');
  env.flushFallbacks();
  assert.equal(env.getCloseCalls(), 1, 'fallback does not double-close after click');

  // Touch tap without subsequent click closes via fallback right after pointerup
  env.setOpen(true);
  env.advanceTime(500);
  env.ctrl.onPointerDown({ button: 0, pointerId: 2, pointerType: 'touch', clientX: 420, clientY: 180, target: outsideEl });
  assert.equal(env.getCloseCalls(), 1);
  env.ctrl.onPointerUp({ button: 0, pointerId: 2, pointerType: 'touch', clientX: 421, clientY: 181, target: outsideEl });
  env.flushFallbacks();
  assert.equal(env.getCloseCalls(), 2, 'touch pointerup closes via fallback');

  // Mouse-only sequence without PointerEvents closes on release
  env.setOpen(true);
  env.advanceTime(500);
  env.ctrl.onMouseDown({ button: 0, clientX: 600, clientY: 300, target: outsideEl });
  assert.equal(env.getCloseCalls(), 2);
  env.ctrl.onMouseUp({ button: 0, clientX: 600, clientY: 300, target: outsideEl });
  env.ctrl.handleClick({ target: outsideEl });
  assert.equal(env.getCloseCalls(), 3, 'mouse-only click closes on release');
});

test('sidebarOutsideClose: suppresses close on drags, outside->inside drops, inside->outside drags, selection, exempt controls, and modals', () => {
  const env = makeFakeEnv();
  const outsideEl = makeFakeElement({ inside: false });
  const insideEl = makeFakeElement({ inside: true });
  const toggleBtn = makeFakeElement({ inside: false, matchesSelector: 'aria-label="全部对话"' });
  const modalEl = makeFakeElement({ inside: false, matchesSelector: '[role="dialog"]' });

  // 1. Outside drag > threshold released outside (plus trailing browser click) must NOT close
  env.ctrl.onPointerDown({ button: 0, pointerId: 1, clientX: 500, clientY: 100, target: outsideEl });
  env.ctrl.onPointerMove({ pointerId: 1, clientX: 500 + OUTSIDE_CLOSE_DRAG_THRESHOLD_PX + 10, clientY: 100, target: outsideEl });
  env.ctrl.onPointerUp({ button: 0, pointerId: 1, clientX: 520, clientY: 100, target: outsideEl });
  env.ctrl.handleClick({ target: outsideEl });
  env.flushFallbacks();
  assert.equal(env.getCloseCalls(), 0, 'drag outside must not close');

  // 2. HTML5 drag from outside (top tab) dropped inside sidebar + trailing click must NOT close
  env.advanceTime(500);
  env.ctrl.onPointerDown({ button: 0, pointerId: 2, clientX: 500, clientY: 20, target: outsideEl });
  env.ctrl.handleDragStart();
  env.ctrl.handleCancel();
  env.ctrl.handleDragFinish();
  env.ctrl.handleClick({ target: outsideEl });
  env.flushFallbacks();
  assert.equal(env.getCloseCalls(), 0, 'HTML5 tab drag/drop must not close');

  // 3. Inside-sidebar press dragged out and released outside must NOT close
  env.advanceTime(500);
  env.ctrl.onPointerDown({ button: 0, pointerId: 3, clientX: 100, clientY: 20, target: insideEl });
  env.ctrl.onPointerUp({ button: 0, pointerId: 3, clientX: 400, clientY: 20, target: outsideEl });
  env.ctrl.handleClick({ target: outsideEl });
  env.flushFallbacks();
  assert.equal(env.getCloseCalls(), 0, 'inside->outside drag must not close');

  // 4. Outside press creating a new text selection must NOT close
  env.advanceTime(500);
  env.setSelection('');
  env.ctrl.onPointerDown({ button: 0, pointerId: 4, clientX: 500, clientY: 200, target: outsideEl });
  env.setSelection('selected word');
  env.ctrl.onPointerUp({ button: 0, pointerId: 4, clientX: 502, clientY: 200, target: outsideEl });
  env.ctrl.handleClick({ target: outsideEl });
  env.flushFallbacks();
  assert.equal(env.getCloseCalls(), 0, 'new text selection must not close');

  // 5. Exempt toggle button & dialog modal & blocking modal flag must NOT close
  env.advanceTime(500);
  env.setSelection('');
  env.ctrl.onPointerDown({ button: 0, pointerId: 5, clientX: 310, clientY: 20, target: toggleBtn });
  env.ctrl.onPointerUp({ button: 0, pointerId: 5, clientX: 310, clientY: 20, target: toggleBtn });
  env.ctrl.handleClick({ target: toggleBtn });
  env.flushFallbacks();
  assert.equal(env.getCloseCalls(), 0, 'toggle button must not trigger outside-close');

  env.advanceTime(500);
  env.ctrl.onPointerDown({ button: 0, pointerId: 6, clientX: 500, clientY: 200, target: modalEl });
  env.ctrl.onPointerUp({ button: 0, pointerId: 6, clientX: 500, clientY: 200, target: modalEl });
  env.ctrl.handleClick({ target: modalEl });
  env.flushFallbacks();
  assert.equal(env.getCloseCalls(), 0, 'dialog modal must not trigger outside-close');

  env.advanceTime(500);
  env.setBlockingModal(true);
  env.ctrl.onPointerDown({ button: 0, pointerId: 7, clientX: 500, clientY: 200, target: outsideEl });
  env.ctrl.onPointerUp({ button: 0, pointerId: 7, clientX: 500, clientY: 200, target: outsideEl });
  env.ctrl.handleClick({ target: outsideEl });
  env.flushFallbacks();
  assert.equal(env.getCloseCalls(), 0, 'blocking modal must suppress outside-close');

  // 6. Right-click must NOT close
  env.setBlockingModal(false);
  env.advanceTime(500);
  env.ctrl.onPointerDown({ button: 2, pointerId: 8, clientX: 500, clientY: 200, target: outsideEl });
  env.ctrl.onPointerUp({ button: 2, pointerId: 8, clientX: 500, clientY: 200, target: outsideEl });
  env.flushFallbacks();
  assert.equal(env.getCloseCalls(), 0, 'right-click must not close');
});

test('Real Electron E2E: Cmd/Ctrl+F -> top tab drag to project & nested folder (with spring-loaded expand), drag cancel, dedupe/error rollback, toggle/modal guards, and release-to-close', async () => {
  const electronPath = require('electron');
  const workDir = mkdtempSync(join(tmpdir(), 'flops-sidebar-tabdrop-'));
  const probeUserData = join(tmpdir(), `flops-probe-sidebar-tabdrop-${crypto.randomUUID()}`);
  const entryPath = join(workDir, 'entry.jsx');
  const bundleDir = join(workDir, 'dist');
  const htmlPath = join(workDir, 'index.html');
  const runnerPath = join(workDir, 'probe.cjs');
  const stubChatPanel = join(workDir, 'stubChatPanel.jsx');
  const stubProjectWs = join(workDir, 'stubProjectWs.jsx');
  const stubProjectDock = join(workDir, 'stubProjectDock.jsx');
  const stubDocsWs = join(workDir, 'stubDocsWs.jsx');
  const stubNewConvMenu = join(workDir, 'stubNewConvMenu.jsx');

  try {
    writeFileSync(
      stubChatPanel,
      `export default function StubChatPanel() {
        return <div className="chat-area" style={{ flex: 1, height: '100%', padding: 24 }}>Right Chat Area</div>;
      }\n`,
    );
    writeFileSync(stubProjectWs, 'export default function StubProjectWs() { return null; }\n');
    writeFileSync(stubProjectDock, 'export default function StubProjectDock() { return null; }\n');
    writeFileSync(stubDocsWs, 'export default function StubDocsWs() { return null; }\n');
    writeFileSync(
      stubNewConvMenu,
      'export default function StubNewConvMenu() { return <button type="button" className="conversation-icon-btn">+</button>; }\n',
    );

    writeFileSync(
      entryPath,
      `
import React, { useCallback, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import ${JSON.stringify(join(root, 'src/app.css'))};
import ${JSON.stringify(join(root, 'src/theme-desktop.css'))};
import ChatTab from ${JSON.stringify(join(root, 'src/components/ChatTab.jsx'))};

const PROJECTS = [
  { id: 'p1', name: 'Alpha Project' },
  { id: 'p2', name: 'Beta Project' },
];
const FOLDERS_BY_PID = {
  p1: [{ id: 'f1', name: 'P1 Folder', project_id: 'p1' }],
  p2: [{ id: 'f-nested', name: 'Nested Target Folder', project_id: 'p2' }],
};

const INITIAL_TABS = [
  { id: 'tab-alpha', title: 'Top Tab Alpha', updated_at: '2026-12-17T06:00:00.000Z' },
  { id: 'tab-beta', title: 'Top Tab Beta', updated_at: '2026-12-17T05:50:00.000Z' },
  { id: 'tab-fresh', title: 'Fresh Unsynced Tab', updated_at: '2026-12-17T06:10:00.000Z' },
];
// Intentionally omit tab-fresh from historyList to verify dropping a newly created top tab still succeeds
const INITIAL_HISTORY = [
  { id: 'tab-alpha', title: 'Top Tab Alpha', updated_at: '2026-12-17T06:00:00.000Z', flowtask_project_id: null, flowtask_folder_id: null },
  { id: 'tab-beta', title: 'Top Tab Beta', updated_at: '2026-12-17T05:50:00.000Z', flowtask_project_id: null, flowtask_folder_id: null },
  { id: 'p1-existing', title: 'Existing In P1', updated_at: '2026-12-17T05:00:00.000Z', flowtask_project_id: 'p1', flowtask_folder_id: null },
];

window.localStorage.setItem('flowuser_kUser', 'dGVzdC1rLXVzZXI=');
window.localStorage.setItem('uiState.convSidebarExpandedProjects', JSON.stringify([]));
window.localStorage.setItem('uiState.convSidebarExpandedFolders', JSON.stringify([]));

window.__E2E__ = {
  placementRequests: [],
  deleteCalls: [],
  reorderCalls: [],
  failNextPlacement: null, // { status, detail, defer }
  pendingPlacementResolvers: [],
};

window.fetch = async (url, init) => {
  const s = String(url);
  if (s.endsWith('/api/flowtask/projects')) {
    return { ok: true, status: 200, json: async () => ({ projects: PROJECTS }) };
  }
  if (s.includes('/folders')) {
    const m = /\\/projects\\/([^/]+)\\/folders/.exec(s);
    const pid = m ? decodeURIComponent(m[1]) : '';
    return { ok: true, status: 200, json: async () => ({ folders: FOLDERS_BY_PID[pid] || [] }) };
  }
  if (s.includes('/placement')) {
    const m = /\\/conversations\\/([^/]+)\\/placement/.exec(s);
    const cid = m ? decodeURIComponent(m[1]) : '';
    const body = JSON.parse(init?.body || '{}');
    window.__E2E__.placementRequests.push({ cid, body });
    const failCfg = window.__E2E__.failNextPlacement;
    if (failCfg) {
      if (failCfg.defer) {
        await new Promise((resolve) => {
          window.__E2E__.pendingPlacementResolvers.push(resolve);
        });
      }
      window.__E2E__.failNextPlacement = null;
      return {
        ok: false,
        status: failCfg.status || 500,
        json: async () => ({ detail: failCfg.detail || '服务器错误' }),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        flowtask_project_id: body.flowtask_project_id ?? null,
        flowtask_folder_id: body.flowtask_folder_id ?? null,
      }),
    };
  }
  return { ok: true, status: 200, json: async () => ({ ok: true }) };
};

const mockCoreApi = {
  platform: ${JSON.stringify(process.platform)},
  getLayoutPreferences: async () => ({ ok: true, preferences: { conv_sidebar_recent_filter: 'non-project' } }),
  setLayoutPreferences: async () => ({ ok: true, preferences: { conv_sidebar_recent_filter: 'non-project' } }),
  getConversation: async (id) => ({ conversation: { id, messages: [] } }),
  getConversationMeta: async (id) => ({ conversation: { id } }),
  getAgentIds: async () => ({ agent_ids: ['default'] }),
};

function Harness() {
  const historyDropdownRef = useRef(null);
  const tabContextMenuRef = useRef(null);
  const modelMenuRef = useRef(null);
  const agentMenuRef = useRef(null);

  const [historyDropdownOpen, setHistoryDropdownOpen] = useState(false);
  const [conversationList, setConversationList] = useState(INITIAL_TABS);
  const [historyList, setHistoryList] = useState(INITIAL_HISTORY);
  const [conversationId, setConversationId] = useState('tab-alpha');
  const [selectedProject, setSelectedProject] = useState(null);
  const [docsOpen, setDocsOpen] = useState(false);

  const session = useMemo(() => ({
    server_base_url: 'https://flops.example.test',
    access_token: 'tok-e2e',
    user_id: 'u-e2e',
  }), []);

  const reorderConversationTab = useCallback((fromId, targetId, after) => {
    window.__E2E__.reorderCalls.push({ fromId, targetId, after });
    setConversationList((prev) => {
      const idx = prev.findIndex((c) => c.id === fromId);
      if (idx < 0) return prev;
      const next = prev.slice();
      const [moved] = next.splice(idx, 1);
      const tIdx = next.findIndex((c) => c.id === targetId);
      if (tIdx < 0) return prev;
      next.splice(after ? tIdx + 1 : tIdx, 0, moved);
      return next;
    });
  }, []);

  window.__E2E__.isSidebarOpen = () => historyDropdownOpen;
  window.__E2E__.getTabOrder = () => conversationList.map((c) => c.id);

  return (
    <div className="app-page" style={{ width: '100vw', height: '100vh', display: 'flex' }}>
      <ChatTab
        active={true}
        activeTab="chat"
        hidden={false}
        coreApi={mockCoreApi}
        session={session}
        conversationId={conversationId}
        conversationList={conversationList}
        historyList={historyList}
        historyDropdownOpen={historyDropdownOpen}
        setHistoryDropdownOpen={setHistoryDropdownOpen}
        historyDropdownRef={historyDropdownRef}
        tabContextMenuRef={tabContextMenuRef}
        modelMenuRef={modelMenuRef}
        agentMenuRef={agentMenuRef}
        selectedProject={selectedProject}
        setSelectedProject={setSelectedProject}
        docsOpen={docsOpen}
        setDocsOpen={setDocsOpen}
        onSelectConversation={(id) => setConversationId(id)}
        openOrSelectConversation={(id) => setConversationId(id)}
        handleDeleteConversation={(id) => { window.__E2E__.deleteCalls.push(id); }}
        reorderConversationTab={reorderConversationTab}
        availableModels={{}}
        selectedModel=""
        setSelectedModel={() => {}}
        modelMenuOpen={false}
        setModelMenuOpen={() => {}}
        agentMenuOpen={false}
        setAgentMenuOpen={() => {}}
        tabContextMenu={null}
        setTabContextMenu={() => {}}
      />
    </div>
  );
}

createRoot(document.getElementById('root')).render(<Harness />);
`,
    );

    writeFileSync(
      htmlPath,
      '<!doctype html><html><head><meta charset="utf-8"></head><body><div id="root"></div><script src="./dist/bundle.js"></script></body></html>',
    );

    await new Promise((resolve, reject) => {
      webpack(
        {
          mode: 'development',
          devtool: false,
          context: root,
          entry: entryPath,
          output: { path: bundleDir, filename: 'bundle.js' },
          resolve: {
            ...baseWebpackConfig.resolve,
            alias: {
              ...(baseWebpackConfig.resolve?.alias || {}),
              './ChatConversationPanel.jsx': stubChatPanel,
              './ProjectWorkspace.jsx': stubProjectWs,
              './ProjectChatDock.jsx': stubProjectDock,
              './DocsWorkspace.jsx': stubDocsWs,
              './NewConversationMenu.jsx': stubNewConvMenu,
            },
          },
          module: {
            rules: [
              {
                test: /\.(js|jsx|mjs)$/,
                exclude: /node_modules/,
                use: {
                  loader: 'babel-loader',
                  options: {
                    presets: ['@babel/preset-env', ['@babel/preset-react', { runtime: 'automatic' }]],
                  },
                },
              },
              {
                test: /\.css$/,
                use: ['style-loader', 'css-loader'],
              },
            ],
          },
        },
        (err, stats) => {
          if (err) return reject(err);
          if (stats.hasErrors()) return reject(new Error(stats.toString('errors-only')));
          resolve();
        },
      );
    });

    writeFileSync(
      runnerPath,
      `
const assert = require('node:assert/strict');
const { app, BrowserWindow } = require('electron');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function run() {
  const win = new BrowserWindow({
    width: 1100,
    height: 700,
    show: false,
    webPreferences: {
      contextIsolation: false,
      nodeIntegration: false,
    },
  });
  win.webContents.on('console-message', (_e, level, msg) => {
    if (level >= 2) console.error('[renderer]', msg);
  });

  await win.loadFile(${JSON.stringify(htmlPath)});
  win.webContents.focus();
  await sleep(120);
  const evalJS = (code) => win.webContents.executeJavaScript(code, true);
  const findMod = process.platform === 'darwin' ? 'meta' : 'control';
  const sendCmdF = async () => {
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'F', modifiers: [findMod] });
    await sleep(20);
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'F', modifiers: [findMod] });
    await sleep(100);
  };

  // Wait for tabs and preloaded projects
  for (let i = 0; i < 40; i += 1) {
    const ok = await evalJS('document.querySelectorAll(".conversation-tab").length === 3 && document.querySelectorAll(".conv-sidebar-project--row").length === 2');
    if (ok) break;
    await sleep(50);
  }

  // 1. Real Electron Cmd/Ctrl+F opens sidebar
  const beforeCmdF = await evalJS('document.querySelector(".conv-sidebar").classList.contains("is-open")');
  await sendCmdF();
  const afterCmdF = await evalJS('document.querySelector(".conv-sidebar").classList.contains("is-open")');
  assert.equal(beforeCmdF, false);
  assert.equal(afterCmdF, true, 'Cmd/Ctrl+F opens sidebar');

  // 2. Mousedown / pointerdown on right chat area must NOT close sidebar; dragging > 6px and releasing must NOT close
  const pressAndDragOutside = await evalJS(\`(async () => {
    const area = document.querySelector('.chat-area');
    const r = area.getBoundingClientRect();
    const x = Math.round(r.left + 80);
    const y = Math.round(r.top + 80);
    area.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 1, clientX: x, clientY: y }));
    area.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, clientX: x, clientY: y }));
    await new Promise((r) => setTimeout(r, 40));
    const openWhileDown = document.querySelector('.conv-sidebar').classList.contains('is-open');

    // Drag 24px on right area and release + synthetic click
    area.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 1, clientX: x + 24, clientY: y }));
    area.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId: 1, clientX: x + 24, clientY: y }));
    area.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0, clientX: x + 24, clientY: y }));
    area.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0, clientX: x + 24, clientY: y }));
    await new Promise((r) => setTimeout(r, 60));
    return {
      openWhileDown,
      openAfterRightDrag: document.querySelector('.conv-sidebar').classList.contains('is-open'),
    };
  })()\`);
  assert.equal(pressAndDragOutside.openWhileDown, true, 'mousedown on right must NOT close sidebar');
  assert.equal(pressAndDragOutside.openAfterRightDrag, true, 'drag on right must NOT close sidebar');

  // 3. Drag top conversation tab (tab-alpha) across tab bar onto collapsed Project p1 -> drop sets placement, keeps sidebar open, no reorder, no delete
  const dropOnProject = await evalJS(\`(async () => {
    const dt = new DataTransfer();
    const tabAlpha = document.querySelector('.conversation-tab[data-tab-id="tab-alpha"]');
    const tabBeta = document.querySelector('.conversation-tab[data-tab-id="tab-beta"]');
    const tabsWrap = document.querySelector('.conversation-tabs-wrap');
    const p1Row = document.querySelector('.conv-sidebar-project--row[data-project-id="p1"]');
    const tabRect = tabAlpha.getBoundingClientRect();
    const betaRect = tabBeta.getBoundingClientRect();

    // Pointer down + dragstart on tab-alpha
    tabAlpha.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 10, clientX: tabRect.left + 10, clientY: tabRect.top + 10 }));
    tabAlpha.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, clientX: tabRect.left + 10, clientY: tabRect.top + 10 }));
    tabAlpha.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
    tabAlpha.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true, pointerId: 10 }));
    await new Promise((r) => setTimeout(r, 30));

    // Cross over tab-beta so top reorder indicator activates first
    tabsWrap.dispatchEvent(new DragEvent('dragover', {
      bubbles: true,
      cancelable: true,
      dataTransfer: dt,
      clientX: betaRect.right - 2,
      clientY: betaRect.top + 10,
    }));
    await new Promise((r) => setTimeout(r, 30));
    const hadTopReorderIndicator = Boolean(document.querySelector('.conversation-tab-drop-indicator'));

    // Enter Project p1 in sidebar
    p1Row.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
    await new Promise((r) => setTimeout(r, 30));
    const p1Highlighted = p1Row.classList.contains('is-drop-target');
    const topIndicatorClearedOnSidebarHover = !document.querySelector('.conversation-tab-drop-indicator');
    const openDuringDragOver = document.querySelector('.conv-sidebar').classList.contains('is-open');

    // Drop on Project p1
    p1Row.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
    tabAlpha.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: dt }));
    await new Promise((r) => setTimeout(r, 80));

    return {
      hadTopReorderIndicator,
      p1Highlighted,
      topIndicatorClearedOnSidebarHover,
      openDuringDragOver,
      openAfterDrop: document.querySelector('.conv-sidebar').classList.contains('is-open'),
      p1HighlightClearedAfterDrop: !p1Row.classList.contains('is-drop-target'),
      p1CountAfterDrop: p1Row.dataset.projectCount,
      placementRequests: window.__E2E__.placementRequests.slice(),
      reorderCalls: window.__E2E__.reorderCalls.slice(),
      deleteCalls: window.__E2E__.deleteCalls.slice(),
      tabOrder: window.__E2E__.getTabOrder(),
    };
  })()\`);
  assert.equal(dropOnProject.hadTopReorderIndicator, true, 'tab track initially armed reorder indicator');
  assert.equal(dropOnProject.p1Highlighted, true, 'project row highlights as drop target for top tab');
  assert.equal(dropOnProject.topIndicatorClearedOnSidebarHover, true, 'top reorder indicator clears when entering sidebar target');
  assert.equal(dropOnProject.openDuringDragOver, true, 'sidebar remains open during top tab drag');
  assert.equal(dropOnProject.openAfterDrop, true, 'sidebar remains open after dropping tab on project');
  assert.equal(dropOnProject.p1HighlightClearedAfterDrop, true);
  assert.equal(dropOnProject.p1CountAfterDrop, '2', 'p1 now has existing + tab-alpha');
  assert.deepEqual(dropOnProject.placementRequests, [
    { cid: 'tab-alpha', body: { flowtask_project_id: 'p1', flowtask_folder_id: null } },
  ]);
  assert.deepEqual(dropOnProject.reorderCalls, [], 'dropping tab in sidebar must NOT reorder top tabs');
  assert.deepEqual(dropOnProject.deleteCalls, [], 'dropping tab must NEVER delete conversation');
  assert.deepEqual(dropOnProject.tabOrder, ['tab-alpha', 'tab-beta', 'tab-fresh']);

  // 4. Drag fresh top tab (tab-fresh, not yet in historyList) -> hover collapsed Project p2 to spring-load expand -> drop on nested folder f-nested
  const dropOnNestedFolder = await evalJS(\`(async () => {
    const dt = new DataTransfer();
    const tabFresh = document.querySelector('.conversation-tab[data-tab-id="tab-fresh"]');
    const p2Row = document.querySelector('.conv-sidebar-project--row[data-project-id="p2"]');
    const p2ExpandedBefore = p2Row.querySelector('.conv-sidebar-project-main').getAttribute('aria-expanded');

    tabFresh.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 11, clientX: 520, clientY: 16 }));
    tabFresh.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
    tabFresh.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true, pointerId: 11 }));

    // Hover over collapsed p2 for >450ms -> spring-loaded auto-expand loads f-nested
    p2Row.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
    await new Promise((r) => setTimeout(r, 560));
    const p2ExpandedAfterHover = p2Row.querySelector('.conv-sidebar-project-main').getAttribute('aria-expanded');
    const folderRow = document.querySelector('.conv-sidebar-folder[data-folder-id="f-nested"]');
    if (!folderRow) throw new Error('nested folder f-nested not rendered after spring-loaded project expand');

    // Leave p2, enter f-nested, verify internal child dragleave does not flicker off highlight
    p2Row.dispatchEvent(new DragEvent('dragleave', { bubbles: true, relatedTarget: folderRow }));
    folderRow.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
    await new Promise((r) => setTimeout(r, 30));
    const childBtn = folderRow.querySelector('.conv-sidebar-project-main');
    folderRow.dispatchEvent(new DragEvent('dragleave', { bubbles: true, relatedTarget: childBtn }));
    await new Promise((r) => setTimeout(r, 20));
    const folderStillHighlightedAcrossChild = folderRow.classList.contains('is-drop-target');

    // Drop on f-nested
    folderRow.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
    tabFresh.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: dt }));
    await new Promise((r) => setTimeout(r, 90));

    const freshRowInFolder = document.querySelector('.conv-sidebar-item.is-indented2[data-conv-id="tab-fresh"]');
    return {
      p2ExpandedBefore,
      p2ExpandedAfterHover,
      folderStillHighlightedAcrossChild,
      openAfterFolderDrop: document.querySelector('.conv-sidebar').classList.contains('is-open'),
      folderExpandedAfterDrop: folderRow.querySelector('.conv-sidebar-project-main').getAttribute('aria-expanded'),
      freshRowVisibleInNestedFolder: Boolean(freshRowInFolder),
      lastRequest: window.__E2E__.placementRequests.at(-1),
      requestCount: window.__E2E__.placementRequests.length,
      reorderCallsCount: window.__E2E__.reorderCalls.length,
      deleteCallsCount: window.__E2E__.deleteCalls.length,
    };
  })()\`);
  assert.equal(dropOnNestedFolder.p2ExpandedBefore, 'false');
  assert.equal(dropOnNestedFolder.p2ExpandedAfterHover, 'true', 'hovering collapsed project during drag auto-expands it');
  assert.equal(dropOnNestedFolder.folderStillHighlightedAcrossChild, true, 'dragleave to child element does not flicker highlight');
  assert.equal(dropOnNestedFolder.openAfterFolderDrop, true, 'sidebar stays open after folder drop');
  assert.equal(dropOnNestedFolder.folderExpandedAfterDrop, 'true', 'target nested folder auto-expands');
  assert.equal(dropOnNestedFolder.freshRowVisibleInNestedFolder, true, 'fresh top tab appears inside target nested folder');
  assert.deepEqual(dropOnNestedFolder.lastRequest, {
    cid: 'tab-fresh',
    body: { flowtask_project_id: 'p2', flowtask_folder_id: 'f-nested' },
  });
  assert.equal(dropOnNestedFolder.requestCount, 2);
  assert.equal(dropOnNestedFolder.reorderCallsCount, 0);
  assert.equal(dropOnNestedFolder.deleteCallsCount, 0);

  // 5. Drag cancel (drag over project then Escape / dragend without drop) -> keeps sidebar open, clears highlight, zero requests
  const cancelCheck = await evalJS(\`(async () => {
    const beforeReqs = window.__E2E__.placementRequests.length;
    const dt = new DataTransfer();
    const tabBeta = document.querySelector('.conversation-tab[data-tab-id="tab-beta"]');
    const p1Row = document.querySelector('.conv-sidebar-project--row[data-project-id="p1"]');
    tabBeta.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 12, clientX: 460, clientY: 16 }));
    tabBeta.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
    tabBeta.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true, pointerId: 12 }));
    p1Row.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
    await new Promise((r) => setTimeout(r, 30));
    const highlightedBeforeCancel = p1Row.classList.contains('is-drop-target');
    // Cancel via Escape + dragend
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    tabBeta.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: dt }));
    await new Promise((r) => setTimeout(r, 60));
    return {
      highlightedBeforeCancel,
      highlightedAfterCancel: p1Row.classList.contains('is-drop-target'),
      openAfterCancel: document.querySelector('.conv-sidebar').classList.contains('is-open'),
      reqDelta: window.__E2E__.placementRequests.length - beforeReqs,
      reorderCallsCount: window.__E2E__.reorderCalls.length,
    };
  })()\`);
  assert.equal(cancelCheck.highlightedBeforeCancel, true);
  assert.equal(cancelCheck.highlightedAfterCancel, false, 'cancel clears drop target highlight');
  assert.equal(cancelCheck.openAfterCancel, true, 'drag cancel keeps sidebar open');
  assert.equal(cancelCheck.reqDelta, 0, 'drag cancel sends zero placement requests');
  assert.equal(cancelCheck.reorderCallsCount, 0);

  // 6. Duplicate in-flight guard + API failure rollback + visible error alert (and NEVER deletes conv)
  const dedupeAndFail = await evalJS(\`(async () => {
    const beforeReqs = window.__E2E__.placementRequests.length;
    const p1Row = document.querySelector('.conv-sidebar-project--row[data-project-id="p1"]');
    const tabBeta = document.querySelector('.conversation-tab[data-tab-id="tab-beta"]');
    const p1CountBefore = p1Row.dataset.projectCount;
    window.__E2E__.failNextPlacement = { status: 500, detail: '模拟归属写入失败', defer: true };

    const dropOnce = () => {
      const dt = new DataTransfer();
      tabBeta.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
      p1Row.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
      p1Row.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
      tabBeta.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: dt }));
    };

    // Fire two identical drops rapidly while first is in flight
    dropOnce();
    dropOnce();
    await new Promise((r) => setTimeout(r, 50));
    const reqDeltaWhileInFlight = window.__E2E__.placementRequests.length - beforeReqs;
    const p1CountOptimistic = p1Row.dataset.projectCount;

    // Resolve deferred 500 failure
    const resolve = window.__E2E__.pendingPlacementResolvers.shift();
    resolve?.();
    await new Promise((r) => setTimeout(r, 80));

    const alertText = document.querySelector('.conv-sidebar-empty--error[role="alert"]')?.textContent?.trim() || null;
    const p1CountAfterRollback = p1Row.dataset.projectCount;
    const betaStillInRecent = Boolean(document.querySelector('.conv-sidebar-item[data-conv-id="tab-beta"]'));
    return {
      p1CountBefore,
      reqDeltaWhileInFlight,
      p1CountOptimistic,
      p1CountAfterRollback,
      alertText,
      betaStillInRecent,
      deleteCallsCount: window.__E2E__.deleteCalls.length,
    };
  })()\`);
  assert.equal(dedupeAndFail.reqDeltaWhileInFlight, 1, 'identical in-flight placement request is deduplicated');
  assert.equal(dedupeAndFail.p1CountOptimistic, '3', 'optimistic update applied immediately');
  assert.equal(dedupeAndFail.p1CountAfterRollback, dedupeAndFail.p1CountBefore, 'failed placement rolls back cleanly');
  assert.match(dedupeAndFail.alertText || '', /设置对话归属失败.*模拟归属写入失败/);
  assert.equal(dedupeAndFail.betaStillInRecent, true, 'conversation remains intact after rollback');
  assert.equal(dedupeAndFail.deleteCallsCount, 0, 'failed placement NEVER deletes conversation');

  // 7. Inside-sidebar drag releasing outside + modal click + toggle button click
  const guardsCheck = await evalJS(\`(async () => {
    const searchInput = document.querySelector('.conv-sidebar-search-input');
    const area = document.querySelector('.chat-area');
    const sr = searchInput.getBoundingClientRect();
    const ar = area.getBoundingClientRect();

    // Start inside sidebar search box, release outside on right area -> MUST stay open
    searchInput.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 20, clientX: sr.left + 10, clientY: sr.top + 10 }));
    area.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId: 20, clientX: ar.left + 40, clientY: ar.top + 40 }));
    area.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0, clientX: ar.left + 40, clientY: ar.top + 40 }));
    await new Promise((r) => setTimeout(r, 60));
    const openAfterInsideOutDrag = document.querySelector('.conv-sidebar').classList.contains('is-open');

    // Open folder modal from project row -> clicking inside modal MUST keep sidebar open
    document.querySelector('.conv-sidebar-project--row[data-project-id="p1"] .conv-sidebar-project-action').click();
    await new Promise((r) => setTimeout(r, 60));
    const modalInput = document.querySelector('.project-folder-field-input');
    const mr = modalInput.getBoundingClientRect();
    modalInput.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 21, clientX: mr.left + 10, clientY: mr.top + 10 }));
    modalInput.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId: 21, clientX: mr.left + 10, clientY: mr.top + 10 }));
    modalInput.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0, clientX: mr.left + 10, clientY: mr.top + 10 }));
    await new Promise((r) => setTimeout(r, 60));
    const openAfterModalClick = document.querySelector('.conv-sidebar').classList.contains('is-open');
    document.querySelector('.project-folder-modal-close').click();
    await new Promise((r) => setTimeout(r, 60));

    // Toggle button ("全部对话") cleanly closes on first click and reopens on second click (no race!)
    const toggleBtn = document.querySelector('.conversation-icon-btn[aria-label="全部对话"]');
    const tr = toggleBtn.getBoundingClientRect();
    toggleBtn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 22, clientX: tr.left + 5, clientY: tr.top + 5 }));
    toggleBtn.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId: 22, clientX: tr.left + 5, clientY: tr.top + 5 }));
    toggleBtn.click();
    await new Promise((r) => setTimeout(r, 60));
    const openAfterToggleClose = document.querySelector('.conv-sidebar').classList.contains('is-open');
    toggleBtn.click();
    await new Promise((r) => setTimeout(r, 60));
    const openAfterToggleReopen = document.querySelector('.conv-sidebar').classList.contains('is-open');

    return {
      openAfterInsideOutDrag,
      openAfterModalClick,
      openAfterToggleClose,
      openAfterToggleReopen,
    };
  })()\`);
  assert.equal(guardsCheck.openAfterInsideOutDrag, true, 'inside->outside drag keeps sidebar open');
  assert.equal(guardsCheck.openAfterModalClick, true, 'modal click keeps sidebar open');
  assert.equal(guardsCheck.openAfterToggleClose, false, 'toggle button closes sidebar without double-toggle race');
  assert.equal(guardsCheck.openAfterToggleReopen, true, 'toggle button reopens sidebar');

  // 8. Normal right-side click closes ONLY on release (mouseup/click), NOT on mousedown
  const normalRightClick = await evalJS(\`(async () => {
    await new Promise((r) => setTimeout(r, 280)); // past dragend guard
    const area = document.querySelector('.chat-area');
    const r = area.getBoundingClientRect();
    const x = Math.round(r.left + 120);
    const y = Math.round(r.top + 120);
    area.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 30, clientX: x, clientY: y }));
    area.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, clientX: x, clientY: y }));
    await new Promise((r) => setTimeout(r, 40));
    const openOnDown = document.querySelector('.conv-sidebar').classList.contains('is-open');

    area.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId: 30, clientX: x + 1, clientY: y + 1 }));
    area.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0, clientX: x + 1, clientY: y + 1 }));
    area.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0, clientX: x + 1, clientY: y + 1 }));
    await new Promise((r) => setTimeout(r, 60));
    const openOnRelease = document.querySelector('.conv-sidebar').classList.contains('is-open');
    return { openOnDown, openOnRelease };
  })()\`);
  assert.equal(normalRightClick.openOnDown, true, 'normal right click does NOT close on mousedown');
  assert.equal(normalRightClick.openOnRelease, false, 'normal right click DOES close on release');

  // 9. Re-open with real Cmd/Ctrl+F, verify touch pointerdown + pointerup (without click) closes after release
  await sendCmdF();
  const touchClose = await evalJS(\`(async () => {
    const openedAgain = document.querySelector('.conv-sidebar').classList.contains('is-open');
    const area = document.querySelector('.chat-area');
    const r = area.getBoundingClientRect();
    const x = Math.round(r.left + 100);
    const y = Math.round(r.top + 100);
    area.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 31, pointerType: 'touch', clientX: x, clientY: y }));
    await new Promise((r) => setTimeout(r, 30));
    const openOnTouchDown = document.querySelector('.conv-sidebar').classList.contains('is-open');
    area.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId: 31, pointerType: 'touch', clientX: x, clientY: y }));
    await new Promise((r) => setTimeout(r, 60));
    const openOnTouchUp = document.querySelector('.conv-sidebar').classList.contains('is-open');
    return { openedAgain, openOnTouchDown, openOnTouchUp };
  })()\`);
  assert.equal(touchClose.openedAgain, true);
  assert.equal(touchClose.openOnTouchDown, true, 'touch pointerdown keeps sidebar open');
  assert.equal(touchClose.openOnTouchUp, false, 'touch pointerup closes sidebar on release');

  console.log('ELECTRON_SIDEBAR_OUTSIDE_CLOSE_TAB_DROP_OK');
  win.destroy();
  app.quit();
}

app.whenReady().then(run).catch((err) => {
  console.error(err);
  process.exit(1);
});
      `,
    );

    const res = spawnSync(electronPath, [runnerPath, `--user-data-dir=${probeUserData}`], {
      cwd: root,
      encoding: 'utf8',
      timeout: 60000,
      env: { ...process.env, ELECTRON_ENABLE_LOGGING: '1' },
    });

    if (res.status !== 0) {
      console.error('STDOUT:', res.stdout);
      console.error('STDERR:', res.stderr);
    }
    assert.equal(res.status, 0, `Electron sidebar outside-close & tab-drop E2E failed with status ${res.status}`);
    assert.match(res.stdout, /ELECTRON_SIDEBAR_OUTSIDE_CLOSE_TAB_DROP_OK/);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
    rmSync(probeUserData, { recursive: true, force: true });
  }
});

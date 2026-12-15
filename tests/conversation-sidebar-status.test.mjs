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
  CONVERSATION_STATUS_ORDER,
  buildCollapsedProjectAriaLabel,
  resolveConversationStatus,
  summarizeProjectConversationStatuses,
} from '../src/lib/conversationSidebarStatus.mjs';

const require = createRequire(import.meta.url);
const webpack = require('webpack');

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = dirname(__dirname);
const baseWebpackConfig = require(join(root, 'config/webpack.config.js'));

test('resolveConversationStatus: matches top-tab priority, orthogonal audio, and active/manual unread semantics', () => {
  const streamingAndTasksAndUnread = resolveConversationStatus('c1', {
    panelStreamingById: { c1: true },
    panelRunningTasksById: { c1: { t1: { status: 'running' } } },
    panelUnreadById: { c1: true },
    audibleConversations: new Set(['c1']),
    activeConversationId: 'other',
  });
  assert.equal(streamingAndTasksAndUnread.primaryStatus, 'streaming');
  assert.equal(streamingAndTasksAndUnread.audible, true);
  assert.equal(streamingAndTasksAndUnread.statusLabel, '回复生成中');
  assert.equal(streamingAndTasksAndUnread.ariaDescription, '回复生成中，正在播放声音');

  const tasksOverUnread = resolveConversationStatus('c2', {
    panelStreamingById: {},
    panelRunningTasksById: { c2: { t1: true } },
    panelUnreadById: { c2: true },
    audibleConversations: new Set(),
    activeConversationId: 'other',
  });
  assert.equal(tasksOverUnread.primaryStatus, 'tasks');
  assert.equal(tasksOverUnread.audible, false);
  assert.equal(tasksOverUnread.ariaDescription, '有未完成后台任务');

  const unreadNonActive = resolveConversationStatus('c3', {
    panelUnreadById: { c3: true },
    activeConversationId: 'other',
  });
  assert.equal(unreadNonActive.primaryStatus, 'unread');
  assert.equal(unreadNonActive.ariaDescription, '有新回复');

  const unreadActiveWithoutHold = resolveConversationStatus('c3', {
    panelUnreadById: { c3: true },
    manualUnreadHoldById: {},
    activeConversationId: 'c3',
  });
  assert.equal(unreadActiveWithoutHold.primaryStatus, null);
  assert.equal(unreadActiveWithoutHold.ariaDescription, undefined);

  const unreadActiveWithHold = resolveConversationStatus('c3', {
    panelUnreadById: { c3: true },
    manualUnreadHoldById: { c3: true },
    activeConversationId: 'c3',
  });
  assert.equal(unreadActiveWithHold.primaryStatus, 'unread');
  assert.equal(unreadActiveWithHold.ariaDescription, '有新回复');

  const audioOnly = resolveConversationStatus('c4', {
    audibleConversations: new Set(['c4']),
    activeConversationId: 'c4',
  });
  assert.equal(audioOnly.primaryStatus, null);
  assert.equal(audioOnly.audible, true);
  assert.equal(audioOnly.ariaDescription, '正在播放声音');
});

test('summarizeProjectConversationStatuses: deduplicates by ID across folders, enforces top-tab semantics, omits zeros, and guards incomplete data', () => {
  const convs = [
    // Duplicate IDs (unfoldered + folder) must count once
    { id: 'c-stream', flowtask_project_id: 'p1', flowtask_folder_id: null },
    { id: ' c-stream ', flowtask_project_id: 'p1', flowtask_folder_id: 'f1' },
    // Audio + streaming counts in both audible and streaming, NOT tasks/unread
    { id: 'c-stream-audio', flowtask_project_id: 'p1', flowtask_folder_id: 'f1' },
    // Tasks overrides unread
    { id: 'c-task', flowtask_project_id: 'p1', flowtask_folder_id: 'f2' },
    // Unread non-active
    { id: 'c-unread', flowtask_project_id: 'p1', flowtask_folder_id: 'f2' },
    // Active unread without hold does NOT count
    { id: 'c-active-unread', flowtask_project_id: 'p1', flowtask_folder_id: null },
    // Idle conversation
    { id: 'c-idle', flowtask_project_id: 'p1', flowtask_folder_id: null },
  ];

  const statusCtx = {
    panelStreamingById: { 'c-stream': true, 'c-stream-audio': true },
    panelRunningTasksById: {
      'c-stream-audio': { t0: true },
      'c-task': { t1: true },
    },
    panelUnreadById: {
      'c-stream-audio': true,
      'c-task': true,
      'c-unread': true,
      'c-active-unread': true,
    },
    manualUnreadHoldById: {},
    audibleConversations: new Set(['c-stream-audio']),
    activeConversationId: 'c-active-unread',
  };

  const summary = summarizeProjectConversationStatuses(convs, statusCtx);
  assert.equal(summary.complete, true);
  assert.deepEqual(summary.counts, { audible: 1, streaming: 2, tasks: 1, unread: 1 });
  assert.deepEqual(
    summary.items.map((item) => [item.key, item.count]),
    [
      ['audible', 1],
      ['streaming', 2],
      ['tasks', 1],
      ['unread', 1],
    ],
  );
  assert.equal(
    buildCollapsedProjectAriaLabel('核心研发', 6, summary),
    '核心研发，1 个对话正在播放声音，2 个对话回复生成中，1 个对话有未完成后台任务，1 个对话有新回复，共 6 个对话',
  );

  // Zero counts omitted
  const onlyUnread = summarizeProjectConversationStatuses(
    [{ id: 'c-unread' }],
    statusCtx,
  );
  assert.deepEqual(onlyUnread.items.map((i) => i.key), ['unread']);
  assert.deepEqual(CONVERSATION_STATUS_ORDER, ['audible', 'streaming', 'tasks', 'unread']);

  // Incomplete / paginated data guard: never fabricates partial counts
  const incomplete = summarizeProjectConversationStatuses(convs, statusCtx, { complete: false });
  assert.equal(incomplete.complete, false);
  assert.deepEqual(incomplete.items, []);
  assert.equal(incomplete.ariaSummary, '');
  assert.equal(buildCollapsedProjectAriaLabel('核心研发', 6, incomplete), undefined);
});

test('Real Electron: ConversationSidebar + ChatTab live status parity, reuse paths, collapsed project badges, transfer/delete/dedup, hover/truncation/drag/locked, and dark/light themes', async () => {
  const electronPath = require('electron');
  const workDir = mkdtempSync(join(tmpdir(), 'flops-sidebar-status-'));
  const probeUserData = join(tmpdir(), `flops-probe-sidebar-status-${crypto.randomUUID()}`);
  const entryPath = join(workDir, 'entry.jsx');
  const bundleDir = join(workDir, 'dist');
  const htmlPath = join(workDir, 'index.html');
  const runnerPath = join(workDir, 'probe.cjs');
  const stubChatPanel = join(workDir, 'stubChatPanel.jsx');
  const stubProjectWs = join(workDir, 'stubProjectWs.jsx');
  const stubProjectDock = join(workDir, 'stubProjectDock.jsx');
  const stubDocsWs = join(workDir, 'stubDocsWs.jsx');
  const screenshotDir = process.env.FLOPS_SIDEBAR_STATUS_SCREENSHOT_DIR || '';

  try {
    writeFileSync(stubChatPanel, 'export default function StubChatPanel() { return null; }\n');
    writeFileSync(stubProjectWs, 'export default function StubProjectWs() { return null; }\n');
    writeFileSync(stubProjectDock, 'export default function StubProjectDock() { return null; }\n');
    writeFileSync(stubDocsWs, 'export default function StubDocsWs() { return null; }\n');
    writeFileSync(
      entryPath,
      `
import React, { useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import ${JSON.stringify(join(root, 'src/app.css'))};
import ${JSON.stringify(join(root, 'src/theme-desktop.css'))};
import ChatTab from ${JSON.stringify(join(root, 'src/components/ChatTab.jsx'))};

const PROJECTS = [
  { id: 'p1', name: 'Alpha Long Project Name That Should Truncate Smoothly' },
  { id: 'p2', name: 'Beta Project' },
  { id: 'p3', name: 'Quiet Project' },
];

const FOLDERS_BY_PID = {
  p1: [{ id: 'f1', name: 'Backend Folder', project_id: 'p1' }],
  p2: [],
  p3: [],
};

const INITIAL_HISTORY = [
  {
    id: 'p1-stream-audio',
    title: 'Alpha Very Long Streaming And Audible Conversation Title That Must Ellipsis Cleanly',
    updated_at: '2026-12-15T10:10:00.000Z',
    flowtask_project_id: 'p1',
    flowtask_folder_id: null,
  },
  // Duplicate ID entry to prove deduplication across folder/unfoldered
  {
    id: 'p1-stream-audio',
    title: 'Alpha Very Long Streaming And Audible Conversation Title That Must Ellipsis Cleanly',
    updated_at: '2026-12-15T10:09:30.000Z',
    flowtask_project_id: 'p1',
    flowtask_folder_id: 'f1',
  },
  {
    id: 'p1-folder-task',
    title: 'Folder Background Task Conv',
    updated_at: '2026-12-15T10:09:00.000Z',
    flowtask_project_id: 'p1',
    flowtask_folder_id: 'f1',
  },
  {
    id: 'p1-folder-unread',
    title: 'Folder Unread Conv',
    updated_at: '2026-12-15T10:08:00.000Z',
    flowtask_project_id: 'p1',
    flowtask_folder_id: 'f1',
  },
  {
    id: 'p1-locked-unread',
    title: '[encrypted title]',
    locked_reason: 'need_parent',
    encrypted: true,
    updated_at: '2026-12-15T10:07:00.000Z',
    flowtask_project_id: 'p1',
    flowtask_folder_id: null,
  },
  {
    id: 'p2-unread',
    title: 'Beta Unread Conv',
    updated_at: '2026-12-15T10:06:00.000Z',
    flowtask_project_id: 'p2',
    flowtask_folder_id: null,
  },
  {
    id: 'p3-idle',
    title: 'Quiet Idle Conv',
    updated_at: '2026-12-15T10:05:00.000Z',
    flowtask_project_id: 'p3',
    flowtask_folder_id: null,
  },
  {
    id: 'free-active',
    title: 'Active Conversation',
    updated_at: '2026-12-15T10:04:00.000Z',
    flowtask_project_id: null,
    flowtask_folder_id: null,
  },
  {
    id: 'free-audio-only',
    title: 'Free Audio Only Conv',
    updated_at: '2026-12-15T10:03:00.000Z',
    flowtask_project_id: null,
    flowtask_folder_id: null,
  },
];

// Mock window.flopsCore.conversationAudio for real-time audio events
const audioListeners = new Set();
let audioRev = 1;
const audioState = {
  'p1-stream-audio': { audible: true },
  'free-audio-only': { audible: true },
};
window.flopsCore = {
  conversationAudio: {
    snapshot: async () => ({ revision: audioRev, conversations: { ...audioState } }),
    onChanged: (cb) => {
      audioListeners.add(cb);
      return () => audioListeners.delete(cb);
    },
    report: () => {},
    release: () => {},
  },
};
window.__EMIT_AUDIO__ = (conversationId, audible) => {
  audioRev += 1;
  if (audible) audioState[conversationId] = { audible: true };
  else delete audioState[conversationId];
  const payload = { revision: audioRev, conversationId, audible };
  for (const cb of audioListeners) cb(payload);
};

window.localStorage.setItem('flowuser_kUser', 'dGVzdC1rLXVzZXI=');
window.localStorage.setItem('uiState.convSidebarExpandedProjects', JSON.stringify([]));
window.localStorage.setItem('uiState.convSidebarExpandedFolders', JSON.stringify(['f1']));

window.fetch = async (url, init) => {
  const s = String(url);
  if (s.endsWith('/api/flowtask/projects')) {
    return { ok: true, status: 200, json: async () => ({ projects: PROJECTS }) };
  }
  if (s.includes('/folders')) {
    const m = /\\/projects\\/([^/]+)\\/folders/.exec(s);
    const pid = m ? decodeURIComponent(m[1]) : 'p1';
    return { ok: true, status: 200, json: async () => ({ folders: FOLDERS_BY_PID[pid] || [] }) };
  }
  if (s.includes('/placement')) {
    window.__LAST_PLACEMENT__ = JSON.parse(init?.body || '{}');
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  }
  return { ok: true, status: 200, json: async () => ({ ok: true }) };
};

const mockCoreApi = {
  getLayoutPreferences: async () => ({ ok: true, preferences: { conv_sidebar_recent_filter: 'all' } }),
  setLayoutPreferences: async () => ({ ok: true, preferences: { conv_sidebar_recent_filter: 'all' } }),
  getConversation: async () => ({ conversation: { id: 'free-active', messages: [] } }),
  getConversationMeta: async (id) => ({ conversation: { id } }),
  getAgentIds: async () => ({ agent_ids: ['default'] }),
};

function Harness() {
  const historyDropdownRef = useRef(null);
  const tabContextMenuRef = useRef(null);
  const modelMenuRef = useRef(null);
  const agentMenuRef = useRef(null);

  const [historyDropdownOpen, setHistoryDropdownOpen] = useState(true);
  const [historyList, setHistoryList] = useState(INITIAL_HISTORY);
  const [conversationId, setConversationId] = useState('free-active');
  const [selectedProject, setSelectedProject] = useState(null);
  const [docsOpen, setDocsOpen] = useState(false);

  const [panelStreamingById, setPanelStreamingById] = useState({ 'p1-stream-audio': true });
  const [panelRunningTasksById, setPanelRunningTasksById] = useState({
    'p1-stream-audio': { t0: { status: 'running' } },
    'p1-folder-task': { t1: { status: 'running' } },
  });
  const [panelUnreadById, setPanelUnreadById] = useState({
    'p1-stream-audio': true,
    'p1-folder-task': true,
    'p1-folder-unread': true,
    'p1-locked-unread': true,
    'p2-unread': true,
    'free-active': true,
  });
  const [manualUnreadHoldById, setManualUnreadHoldById] = useState({});

  const conversationList = useMemo(
    () => [
      { id: 'free-active', title: 'Active Conversation' },
      { id: 'p1-stream-audio', title: 'Alpha Very Long Streaming And Audible Conversation Title That Must Ellipsis Cleanly' },
      { id: 'p1-folder-task', title: 'Folder Background Task Conv' },
      { id: 'p1-folder-unread', title: 'Folder Unread Conv' },
      { id: 'free-audio-only', title: 'Free Audio Only Conv' },
    ],
    [],
  );

  window.__CTRL__ = {
    setHistoryList,
    setConversationId,
    setSelectedProject,
    setDocsOpen,
    setPanelStreamingById,
    setPanelRunningTasksById,
    setPanelUnreadById,
    setManualUnreadHoldById,
    setHistoryDropdownOpen,
  };

  return (
    <div style={{ width: '1080px', height: '680px', display: 'flex', flexDirection: 'column', overflow: 'hidden', background: 'var(--color-bg)' }}>
      <ChatTab
        session={{ server_base_url: 'https://flops.example.test', access_token: 'tok', user_id: 'u1' }}
        coreApi={mockCoreApi}
        historyDropdownOpen={historyDropdownOpen}
        setHistoryDropdownOpen={setHistoryDropdownOpen}
        historyDropdownRef={historyDropdownRef}
        historyList={historyList}
        conversationList={conversationList}
        conversationId={conversationId}
        persistedOpenConversations={[]}
        selectConversation={(id) => setConversationId(id)}
        openOrSelectConversation={(id) => setConversationId(id)}
        reorderConversationTab={() => {}}
        toggleConversationTabCollapsed={() => {}}
        closeConversationTab={() => {}}
        handleDeleteConversation={(id) => setHistoryList((prev) => prev.filter((c) => c.id !== id))}
        handleStartConversation={() => {}}
        tabContextMenu={null}
        setTabContextMenu={() => {}}
        tabContextMenuRef={tabContextMenuRef}
        modelMenuRef={modelMenuRef}
        modelMenuOpen={false}
        setModelMenuOpen={() => {}}
        selectedModel="gpt-5"
        selectedModelLabel="GPT-5"
        effectiveModelOptions={[]}
        handleSelectModel={() => {}}
        updateConversationMeta={() => {}}
        onPanelError={() => {}}
        panelStreamingById={panelStreamingById}
        panelUnreadById={panelUnreadById}
        manualUnreadHoldById={manualUnreadHoldById}
        panelRunningTasksById={panelRunningTasksById}
        clearPanelUnread={() => {}}
        onMarkConversationUnread={() => {}}
        onPanelStreamingChange={() => {}}
        agentMenuRef={agentMenuRef}
        agentMenuOpen={false}
        setAgentMenuOpen={() => {}}
        agentPickerOptions={[]}
        selectedProject={selectedProject}
        setSelectedProject={setSelectedProject}
        docsOpen={docsOpen}
        setDocsOpen={setDocsOpen}
      />
    </div>
  );
}

const rootEl = document.getElementById('root');
createRoot(rootEl).render(<Harness />);
      `,
    );

    await new Promise((resolvePromise, rejectPromise) => {
      const compiler = webpack({
        ...baseWebpackConfig,
        context: root,
        mode: 'development',
        devtool: false,
        entry: { harness: entryPath },
        output: { path: bundleDir, filename: '[name].js' },
        plugins: [
          new webpack.NormalModuleReplacementPlugin(/^\.\/ChatConversationPanel\.jsx$/, stubChatPanel),
          new webpack.NormalModuleReplacementPlugin(/^\.\/ProjectWorkspace\.jsx$/, stubProjectWs),
          new webpack.NormalModuleReplacementPlugin(/^\.\/ProjectChatDock\.jsx$/, stubProjectDock),
          new webpack.NormalModuleReplacementPlugin(/^\.\/DocsWorkspace\.jsx$/, stubDocsWs),
        ],
      });
      compiler.run((err, stats) => {
        compiler.close(() => {
          if (err) return rejectPromise(err);
          if (stats?.hasErrors()) {
            return rejectPromise(new Error(stats.toString({ all: false, errors: true })));
          }
          resolvePromise();
        });
      });
    });

    writeFileSync(
      htmlPath,
      `<!doctype html>
<html data-theme="light">
<head>
  <meta charset="utf-8" />
  <style>html, body, #root { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; }</style>
</head>
<body>
  <div id="root"></div>
  <script src="file://${join(bundleDir, 'harness.js')}"></script>
</body>
</html>`,
    );

    writeFileSync(
      runnerPath,
      `
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const { join } = require('node:path');
const { writeFileSync } = require('node:fs');

app.commandLine.appendSwitch('user-data-dir', ${JSON.stringify(probeUserData)});
app.commandLine.appendSwitch('disable-gpu');

const screenshotDir = ${JSON.stringify(screenshotDir)};

async function run() {
  const win = new BrowserWindow({
    width: 1120,
    height: 720,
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

  const evalJS = (code) => win.webContents.executeJavaScript(code, true);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // Wait for projects & recent filter hydration
  for (let i = 0; i < 40; i += 1) {
    const ready = await evalJS(\`
      document.querySelectorAll('.conv-sidebar-project--row').length === 3 &&
      document.querySelectorAll('.conv-sidebar-item').length >= 6
    \`);
    if (ready) break;
    await sleep(50);
  }

  // 1. Verify Top Tab <-> Sidebar exact parity for all statuses
  const parity1 = await evalJS(\`(() => {
    const readTab = (id) => {
      const el = document.querySelector('.conversation-tab[data-tab-id="' + id + '"]');
      if (!el) return null;
      return {
        streaming: el.classList.contains('is-streaming'),
        tasks: el.classList.contains('is-tasks-running'),
        unread: el.classList.contains('is-unread'),
        audible: Boolean(el.querySelector('.conversation-tab-audio')),
        ariaDesc: el.getAttribute('aria-description') || null,
      };
    };
    const readRow = (id) => {
      const el = document.querySelector('.conv-sidebar-item[data-conv-id="' + id + '"]');
      if (!el) return null;
      const btn = el.querySelector('.conv-sidebar-item-main');
      return {
        streaming: el.classList.contains('is-streaming'),
        tasks: el.classList.contains('is-tasks-running'),
        unread: el.classList.contains('is-unread'),
        audible: Boolean(el.querySelector('[data-status-kind="audible"]')),
        ariaDesc: btn?.getAttribute('aria-description') || null,
        statusOrder: [...el.querySelectorAll('.conv-sidebar-item-statuses > span')].map((s) => s.dataset.statusKind),
      };
    };
    return {
      tabs: {
        'p1-stream-audio': readTab('p1-stream-audio'),
        'p1-folder-task': readTab('p1-folder-task'),
        'p1-folder-unread': readTab('p1-folder-unread'),
        'free-active': readTab('free-active'),
        'free-audio-only': readTab('free-audio-only'),
      },
      rows: {
        'p1-stream-audio': readRow('p1-stream-audio'),
        'p1-folder-task': readRow('p1-folder-task'),
        'p1-folder-unread': readRow('p1-folder-unread'),
        'free-active': readRow('free-active'),
        'free-audio-only': readRow('free-audio-only'),
        'p1-locked-unread': readRow('p1-locked-unread'),
      },
    };
  })()\`);

  for (const id of ['p1-stream-audio', 'p1-folder-task', 'p1-folder-unread', 'free-active', 'free-audio-only']) {
    assert.equal(parity1.rows[id].streaming, parity1.tabs[id].streaming, id + ' streaming parity');
    assert.equal(parity1.rows[id].tasks, parity1.tabs[id].tasks, id + ' tasks parity');
    assert.equal(parity1.rows[id].unread, parity1.tabs[id].unread, id + ' unread parity');
    assert.equal(parity1.rows[id].audible, parity1.tabs[id].audible, id + ' audible parity');
    assert.equal(parity1.rows[id].ariaDesc, parity1.tabs[id].ariaDesc, id + ' aria-description parity');
  }
  assert.deepEqual(parity1.rows['p1-stream-audio'].statusOrder, ['audible', 'streaming']);
  assert.equal(parity1.rows['free-active'].unread, false, 'active conv unread suppressed without hold');
  assert.equal(parity1.rows['p1-locked-unread'].unread, true, 'locked encrypted subagent still shows real status');

  // 2. Verify collapsed project badges (counts across unfoldered + folder, deduplicated by ID, zero hidden, accessible name)
  const projCollapsed = await evalJS(\`(() => {
    const readProj = (pid) => {
      const row = document.querySelector('.conv-sidebar-project--row[data-project-id="' + pid + '"]');
      const main = row.querySelector('.conv-sidebar-project-main');
      const badges = [...row.querySelectorAll('.conv-sidebar-project-status-badge')].map((b) => {
        const countEl = b.querySelector('.conv-sidebar-project-status-count');
        const iconEl = b.querySelector('.conv-sidebar-project-status-icon');
        const spinnerEl = b.querySelector('.conv-sidebar-status-spinner');
        const badgeRect = b.getBoundingClientRect();
        const iconRect = iconEl.getBoundingClientRect();
        const countRect = countEl.getBoundingClientRect();
        return {
          key: b.dataset.projectStatus,
          count: Number(b.dataset.projectStatusCount),
          text: countEl.textContent,
          countColor: getComputedStyle(countEl).color,
          iconColor: spinnerEl ? getComputedStyle(spinnerEl).borderTopColor : getComputedStyle(iconEl).color,
          countAtBottomRight: countRect.right >= iconRect.right - 2 && countRect.bottom >= iconRect.bottom - 2,
          badgeRightInsideRow: badgeRect.right <= row.getBoundingClientRect().right,
        };
      });
      return {
        expanded: main.getAttribute('aria-expanded'),
        ariaLabel: main.getAttribute('aria-label'),
        projCount: row.querySelector('.conv-sidebar-project-count')?.textContent,
        badges,
      };
    };
    return { p1: readProj('p1'), p2: readProj('p2'), p3: readProj('p3') };
  })()\`);

  // p1 has: p1-stream-audio (duplicated -> 1 audible, 1 streaming), p1-folder-task (1 tasks), p1-folder-unread (1 unread), p1-locked-unread (1 unread) => 4 unique convs
  assert.equal(projCollapsed.p1.projCount, '4', 'p1 deduplicated total count');
  assert.deepEqual(
    projCollapsed.p1.badges.map((b) => [b.key, b.count]),
    [['audible', 1], ['streaming', 1], ['tasks', 1], ['unread', 2]],
  );
  for (const b of projCollapsed.p1.badges) {
    assert.equal(b.countColor, b.iconColor, 'light theme same color for ' + b.key);
    assert.equal(b.countAtBottomRight, true, 'count positioned bottom-right of icon for ' + b.key);
    assert.equal(b.badgeRightInsideRow, true, 'badge fits inside row for ' + b.key);
  }
  assert.equal(
    projCollapsed.p1.ariaLabel,
    'Alpha Long Project Name That Should Truncate Smoothly，1 个对话正在播放声音，1 个对话回复生成中，1 个对话有未完成后台任务，2 个对话有新回复，共 4 个对话',
  );
  // p2 has 1 unread only
  assert.deepEqual(projCollapsed.p2.badges.map((b) => [b.key, b.count]), [['unread', 1]]);
  // p3 has 0 active statuses -> no badges rendered at all
  assert.deepEqual(projCollapsed.p3.badges, []);
  assert.equal(projCollapsed.p3.ariaLabel, null);

  // 3. Truncation, locked styling, drag attributes, hover/focus hide/reveal compatibility
  const layoutCheck = await evalJS(\`(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const longItem = document.querySelector('.conv-sidebar-item[data-conv-id="p1-stream-audio"]');
    const titleEl = longItem.querySelector('.conv-sidebar-item-title');
    const statusesEl = longItem.querySelector('.conv-sidebar-item-statuses');
    const titleRect = titleEl.getBoundingClientRect();
    const statusesRect = statusesEl.getBoundingClientRect();
    const lockedItem = document.querySelector('.conv-sidebar-item[data-conv-id="p1-locked-unread"]');
    const lockedTitle = lockedItem.querySelector('.conv-sidebar-item-title');
    // Focus action button inside row to verify focus-within hides statuses and reveals actions
    const renameBtn = longItem.querySelector('.conv-sidebar-item-action');
    renameBtn.focus();
    await wait(180);
    const focusedRowStatusesOpacity = getComputedStyle(statusesEl).opacity;
    const focusedRowActionsOpacity = getComputedStyle(longItem.querySelector('.conv-sidebar-item-actions')).opacity;
    renameBtn.blur();
    await wait(180);
    const blurredRowStatusesOpacity = getComputedStyle(statusesEl).opacity;

    // Focus action button inside collapsed project row to verify project statuses + count fade out while actions show
    const p1Row = document.querySelector('.conv-sidebar-project--row[data-project-id="p1"]');
    const p1Action = p1Row.querySelector('.conv-sidebar-project-action');
    p1Action.focus();
    await wait(180);
    const focusedProjStatusesOpacity = getComputedStyle(p1Row.querySelector('.conv-sidebar-project-statuses')).opacity;
    const focusedProjCountOpacity = getComputedStyle(p1Row.querySelector('.conv-sidebar-project-count')).opacity;
    const focusedProjActionsOpacity = getComputedStyle(p1Row.querySelector('.conv-sidebar-project-actions')).opacity;
    p1Action.blur();
    await wait(180);
    const blurredProjStatusesOpacity = getComputedStyle(p1Row.querySelector('.conv-sidebar-project-statuses')).opacity;

    return {
      titleTruncated: titleEl.scrollWidth > titleEl.clientWidth,
      statusesNotOverlappingTitle: statusesRect.left >= titleRect.right - 1,
      draggableAttr: longItem.getAttribute('draggable'),
      lockedHasClass: lockedTitle.classList.contains('is-locked'),
      lockedText: lockedTitle.textContent,
      focusedRowStatusesOpacity,
      focusedRowActionsOpacity,
      blurredRowStatusesOpacity,
      focusedProjStatusesOpacity,
      focusedProjCountOpacity,
      focusedProjActionsOpacity,
      blurredProjStatusesOpacity,
    };
  })()\`);

  assert.equal(layoutCheck.titleTruncated, true, 'long conversation title truncates cleanly');
  assert.equal(layoutCheck.statusesNotOverlappingTitle, true, 'statuses do not overlap title');
  assert.equal(layoutCheck.draggableAttr, 'true', 'drag-and-drop preserved');
  assert.equal(layoutCheck.lockedHasClass, true, 'locked encrypted title style preserved');
  assert.equal(layoutCheck.lockedText, '子对话 · 待解锁');
  assert.equal(layoutCheck.focusedRowStatusesOpacity, '0', 'row statuses yield to hover/focus actions');
  assert.equal(layoutCheck.focusedRowActionsOpacity, '1', 'row actions visible on focus-within');
  assert.equal(layoutCheck.blurredRowStatusesOpacity, '1', 'row statuses reappear after blur');
  assert.equal(layoutCheck.focusedProjStatusesOpacity, '0', 'collapsed project statuses yield to project actions');
  assert.equal(layoutCheck.focusedProjCountOpacity, '0', 'project count yields to project actions');
  assert.equal(layoutCheck.focusedProjActionsOpacity, '1', 'project actions visible on focus-within');
  assert.equal(layoutCheck.blurredProjStatusesOpacity, '1', 'collapsed project statuses reappear after blur');

  if (screenshotDir) {
    const img = await win.webContents.capturePage();
    writeFileSync(join(screenshotDir, 'sidebar-status-light-collapsed.png'), img.toPNG());
  }

  // 4. Expand Project 1 -> collapsed badges disappear, folder + unfoldered rows show exact statuses simultaneously with Recent
  await evalJS(\`document.querySelector('.conv-sidebar-project--row[data-project-id="p1"] .conv-sidebar-project-main').click()\`);
  await sleep(120);
  const expandedCheck = await evalJS(\`(() => {
    const p1Row = document.querySelector('.conv-sidebar-project--row[data-project-id="p1"]');
    const allFolderTaskRows = [...document.querySelectorAll('.conv-sidebar-item[data-conv-id="p1-folder-task"]')];
    const allStreamAudioRows = [...document.querySelectorAll('.conv-sidebar-item[data-conv-id="p1-stream-audio"]')];
    return {
      p1Expanded: p1Row.querySelector('.conv-sidebar-project-main').getAttribute('aria-expanded'),
      p1CollapsedBadgesCount: p1Row.querySelectorAll('.conv-sidebar-project-status-badge').length,
      folderTaskRowCount: allFolderTaskRows.length,
      folderTaskStatuses: allFolderTaskRows.map((el) => el.dataset.convStatus),
      streamAudioRowCount: allStreamAudioRows.length,
      streamAudioStatuses: allStreamAudioRows.map((el) => [el.dataset.convAudible, el.dataset.convStatus]),
      hasIndented2TaskRow: allFolderTaskRows.some((el) => el.classList.contains('is-indented2')),
      hasIndented1StreamRow: allStreamAudioRows.some((el) => el.classList.contains('is-indented')),
    };
  })()\`);

  assert.equal(expandedCheck.p1Expanded, 'true');
  assert.equal(expandedCheck.p1CollapsedBadgesCount, 0, 'expanded project hides summary badges');
  assert.equal(expandedCheck.folderTaskRowCount, 2, 'same conv appears in folder AND recent (all)');
  assert.deepEqual(expandedCheck.folderTaskStatuses, ['tasks', 'tasks']);
  assert.equal(expandedCheck.hasIndented2TaskRow, true, 'folder nested row rendered with status');
  assert.equal(expandedCheck.streamAudioRowCount, 2, 'same conv appears in project unfoldered AND recent');
  assert.deepEqual(expandedCheck.streamAudioStatuses, [['true', 'streaming'], ['true', 'streaming']]);
  assert.equal(expandedCheck.hasIndented1StreamRow, true);

  // Collapse Project 1 again -> badges reappear
  await evalJS(\`document.querySelector('.conv-sidebar-project--row[data-project-id="p1"] .conv-sidebar-project-main').click()\`);
  await sleep(80);
  const recollapsedCount = await evalJS(\`document.querySelectorAll('.conv-sidebar-project--row[data-project-id="p1"] .conv-sidebar-project-status-badge').length\`);
  assert.equal(recollapsedCount, 4);

  // 5. Search path: verify statuses render in search results too
  await evalJS(\`(() => {
    const input = document.querySelector('.conv-sidebar-search-input');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(input, 'Folder');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()\`);
  await sleep(80);
  const searchStatuses = await evalJS(\`
    [...document.querySelectorAll('.conv-sidebar-item')].map((el) => [el.dataset.convId, el.dataset.convStatus])
  \`);
  assert.deepEqual(searchStatuses, [
    ['p1-folder-task', 'tasks'],
    ['p1-folder-unread', 'unread'],
  ]);
  // Clear search
  await evalJS(\`(() => {
    const input = document.querySelector('.conv-sidebar-search-input');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(input, '');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()\`);
  await sleep(80);

  // 6. Real-time state transitions: manual unread hold, streaming->tasks->unread, audio toggle, project transfer, deletion
  await evalJS(\`(() => {
    window.__CTRL__.setManualUnreadHoldById({ 'free-active': true });
    window.__CTRL__.setPanelStreamingById({});
    window.__EMIT_AUDIO__('p1-stream-audio', false);
  })()\`);
  await sleep(80);

  const afterTransition = await evalJS(\`(() => {
    const activeTabUnread = document.querySelector('.conversation-tab[data-tab-id="free-active"]').classList.contains('is-unread');
    const activeRowUnread = document.querySelector('.conv-sidebar-item[data-conv-id="free-active"]').classList.contains('is-unread');
    // p1-stream-audio stopped streaming & audio, still has running task t0 -> becomes tasks (so p1 now has 2 tasks, 2 unread, 0 streaming, 0 audible)
    const p1Badges = [...document.querySelectorAll('.conv-sidebar-project--row[data-project-id="p1"] .conv-sidebar-project-status-badge')]
      .map((b) => [b.dataset.projectStatus, Number(b.dataset.projectStatusCount)]);
    return { activeTabUnread, activeRowUnread, p1Badges };
  })()\`);
  assert.equal(afterTransition.activeTabUnread, true);
  assert.equal(afterTransition.activeRowUnread, true, 'manual unread hold parity with top tab');
  assert.deepEqual(afterTransition.p1Badges, [['tasks', 2], ['unread', 2]]);

  // Move p1-folder-unread from p1 -> p2, and delete p1-folder-task -> verify real-time transfer & delete updates
  await evalJS(\`(() => {
    window.__CTRL__.setHistoryList((prev) =>
      prev
        .filter((c) => c.id !== 'p1-folder-task')
        .map((c) => (c.id === 'p1-folder-unread' ? { ...c, flowtask_project_id: 'p2', flowtask_folder_id: null } : c))
    );
  })()\`);
  await sleep(80);

  const afterMoveDelete = await evalJS(\`(() => {
    const readBadges = (pid) =>
      [...document.querySelectorAll('.conv-sidebar-project--row[data-project-id="' + pid + '"] .conv-sidebar-project-status-badge')]
        .map((b) => [b.dataset.projectStatus, Number(b.dataset.projectStatusCount)]);
    return { p1: readBadges('p1'), p2: readBadges('p2') };
  })()\`);
  assert.deepEqual(afterMoveDelete.p1, [['tasks', 1], ['unread', 1]], 'p1 decremented after delete + move');
  assert.deepEqual(afterMoveDelete.p2, [['unread', 2]], 'p2 incremented after move');

  // 7. Dark theme verification: distinct dark colors and icon === corner count color parity
  await evalJS(\`(() => {
    window.__CTRL__.setPanelStreamingById({ 'p1-stream-audio': true });
    window.__EMIT_AUDIO__('p1-stream-audio', true);
    document.documentElement.setAttribute('data-theme', 'dark');
  })()\`);
  await sleep(100);

  const darkColors = await evalJS(\`(() => {
    const p1Row = document.querySelector('.conv-sidebar-project--row[data-project-id="p1"]');
    const badges = [...p1Row.querySelectorAll('.conv-sidebar-project-status-badge')].map((b) => {
      const countEl = b.querySelector('.conv-sidebar-project-status-count');
      const iconEl = b.querySelector('.conv-sidebar-project-status-icon');
      const spinnerEl = b.querySelector('.conv-sidebar-status-spinner');
      return {
        key: b.dataset.projectStatus,
        countColor: getComputedStyle(countEl).color,
        iconColor: spinnerEl ? getComputedStyle(spinnerEl).borderTopColor : getComputedStyle(iconEl).color,
      };
    });
    const p2UnreadColor = getComputedStyle(
      document.querySelector('.conv-sidebar-project--row[data-project-id="p2"] [data-project-status="unread"] .conv-sidebar-project-status-count')
    ).color;
    return { badges, p2UnreadColor };
  })()\`);

  for (const b of darkColors.badges) {
    assert.equal(b.countColor, b.iconColor, 'dark theme same color for ' + b.key);
  }
  // #4ade80 -> rgb(74, 222, 128)
  assert.equal(darkColors.p2UnreadColor, 'rgb(74, 222, 128)', 'dark theme unread green matches top tab');

  if (screenshotDir) {
    // Expand p2 in dark mode so screenshot shows both collapsed p1 badges AND expanded rows
    await evalJS(\`document.querySelector('.conv-sidebar-project--row[data-project-id="p2"] .conv-sidebar-project-main').click()\`);
    await sleep(100);
    const img = await win.webContents.capturePage();
    writeFileSync(join(screenshotDir, 'sidebar-status-dark.png'), img.toPNG());
  }

  console.log('ELECTRON_SIDEBAR_STATUS_OK');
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
    assert.equal(res.status, 0, `Electron sidebar status test failed with status ${res.status}`);
    assert.match(res.stdout, /ELECTRON_SIDEBAR_STATUS_OK/);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
    rmSync(probeUserData, { recursive: true, force: true });
  }
});

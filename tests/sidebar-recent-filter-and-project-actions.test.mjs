import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import crypto from 'node:crypto';

import {
  DEFAULT_RECENT_FILTER,
  MISSING_KUSER_ERROR,
  RECENT_FILTER_ALL,
  RECENT_FILTER_NON_PROJECT,
  RECENT_FILTER_PREF_KEY,
  buildSidebarConversationDragDescriptor,
  createProjectConversation,
  filterRecentConversations,
  isNonProjectConversation,
  normalizeRecentFilter,
  paginateRecentConversations,
  parseSavedRecentFilter,
  readRecentFilterPreference,
  saveRecentFilterPreference,
} from '../src/lib/sidebarRecentFilter.mjs';
import { LS_KEYS } from '../src/lib/localSettings.js';

const require = createRequire(import.meta.url);
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const webSidebarModelPath = resolve(root, '../FlopsWeb/src/components/sidebarRowsModel.js');

function bundleHarness(entryFile, outDir) {
  const webpack = require('webpack');
  const baseWebpackConfig = require(join(root, 'config/webpack.config.js'));
  return new Promise((resolvePromise, rejectPromise) => {
    const compiler = webpack({
      ...baseWebpackConfig,
      mode: 'development',
      devtool: false,
      entry: { harness: entryFile },
      output: { path: outDir, filename: '[name].js' },
      plugins: [],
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
}

test('layout-preferences parser distinguishes missing, unknown, and explicit values, defaulting to non-project without conflicting localStorage key', async () => {
  assert.equal(DEFAULT_RECENT_FILTER, RECENT_FILTER_NON_PROJECT);
  assert.equal(RECENT_FILTER_PREF_KEY, 'conv_sidebar_recent_filter');
  assert.equal('convSidebarRecentFilter' in LS_KEYS, false, 'must NOT create a conflicting localStorage LS_KEYS entry');

  assert.deepEqual(parseSavedRecentFilter(undefined), { status: 'missing', value: 'non-project' });
  assert.deepEqual(parseSavedRecentFilter(null), { status: 'missing', value: 'non-project' });
  assert.deepEqual(parseSavedRecentFilter(''), { status: 'missing', value: 'non-project' });
  assert.deepEqual(parseSavedRecentFilter('   '), { status: 'missing', value: 'non-project' });

  assert.deepEqual(parseSavedRecentFilter('legacy-v0'), { status: 'unknown', value: 'non-project' });
  assert.deepEqual(parseSavedRecentFilter(42), { status: 'unknown', value: 'non-project' });
  assert.deepEqual(parseSavedRecentFilter(true), { status: 'unknown', value: 'non-project' });
  assert.deepEqual(parseSavedRecentFilter({}), { status: 'unknown', value: 'non-project' });

  assert.deepEqual(parseSavedRecentFilter('all'), { status: 'valid', value: 'all' });
  assert.deepEqual(parseSavedRecentFilter(' all '), { status: 'valid', value: 'all' });
  assert.deepEqual(parseSavedRecentFilter('non-project'), { status: 'valid', value: 'non-project' });
  assert.deepEqual(parseSavedRecentFilter(' non-project '), { status: 'valid', value: 'non-project' });

  assert.equal(normalizeRecentFilter(undefined), RECENT_FILTER_NON_PROJECT);
  assert.equal(normalizeRecentFilter('unknown'), RECENT_FILTER_NON_PROJECT);
  assert.equal(normalizeRecentFilter('all'), RECENT_FILTER_ALL);

  // Core IPC read/write
  const savedPatches = [];
  const coreApi = {
    getLayoutPreferences: async () => ({
      ok: true,
      preferences: { show_token_usage_in_chat: true, [RECENT_FILTER_PREF_KEY]: 'all' },
    }),
    setLayoutPreferences: async (patch) => {
      savedPatches.push(patch);
      return { ok: true };
    },
  };
  assert.deepEqual(await readRecentFilterPreference({ coreApi }), {
    ok: true,
    status: 'valid',
    value: 'all',
  });
  assert.deepEqual(await saveRecentFilterPreference('non-project', { coreApi }), {
    ok: true,
    value: 'non-project',
  });
  assert.deepEqual(savedPatches, [{ conv_sidebar_recent_filter: 'non-project' }]);

  // Rejects unknown values on save
  const badSave = await saveRecentFilterPreference('bogus', { coreApi });
  assert.equal(badSave.ok, false);
  assert.equal(savedPatches.length, 1);

  // HTTP fallback read/write
  const httpCalls = [];
  const fetchImpl = async (url, init) => {
    httpCalls.push({ url, method: init?.method || 'GET', body: init?.body });
    if ((init?.method || 'GET') === 'GET') {
      return { ok: true, status: 200, json: async () => ({}) };
    }
    return { ok: true, status: 200, json: async () => ({ message: 'ok' }) };
  };
  assert.deepEqual(
    await readRecentFilterPreference({
      sessionBase: 'https://flops.example.test',
      buildAuthHeaders: () => ({ Authorization: 'Bearer tok' }),
      fetchImpl,
    }),
    { ok: true, status: 'missing', value: 'non-project' },
  );
  assert.deepEqual(
    await saveRecentFilterPreference('all', {
      sessionBase: 'https://flops.example.test',
      buildAuthHeaders: () => ({ Authorization: 'Bearer tok' }),
      fetchImpl,
    }),
    { ok: true, value: 'all' },
  );
  assert.deepEqual(httpCalls, [
    { url: 'https://flops.example.test/api/user/layout-preferences', method: 'GET', body: undefined },
    {
      url: 'https://flops.example.test/api/user/layout-preferences',
      method: 'POST',
      body: JSON.stringify({ conv_sidebar_recent_filter: 'all' }),
    },
  ]);
});

test('non-project filter strictly matches FlopsWeb sidebarRowsModel across missing, whitespace, non-string, and orphan project ids', async () => {
  const conversations = [
    { id: 'c-proj', title: 'Assigned', flowtask_project_id: 'p1' },
    { id: 'c-proj-padded', title: 'Padded', flowtask_project_id: ' p2 ' },
    { id: 'c-orphan', title: 'Orphan Project', flowtask_project_id: 'deleted-project' },
    { id: 'c-null', title: 'Null', flowtask_project_id: null },
    { id: 'c-undef', title: 'Undefined', flowtask_project_id: undefined },
    { id: 'c-missing', title: 'Missing Field' },
    { id: 'c-empty', title: 'Empty String', flowtask_project_id: '' },
    { id: 'c-spaces', title: 'Whitespace', flowtask_project_id: '   \t ' },
    { id: 'c-num', title: 'Non-string Number', flowtask_project_id: 999 },
    { id: 'c-obj', title: 'Non-string Object', flowtask_project_id: { id: 'p1' } },
  ];

  const expectedNonProjectIds = [
    'c-null',
    'c-undef',
    'c-missing',
    'c-empty',
    'c-spaces',
    'c-num',
    'c-obj',
  ];

  assert.deepEqual(
    filterRecentConversations(conversations, RECENT_FILTER_NON_PROJECT).map((c) => c.id),
    expectedNonProjectIds,
  );
  assert.deepEqual(
    filterRecentConversations(conversations, RECENT_FILTER_ALL).map((c) => c.id),
    conversations.map((c) => c.id),
  );
  assert.equal(isNonProjectConversation(null), true);

  if (existsSync(webSidebarModelPath)) {
    const { buildSidebarRows } = await import(pathToFileURL(webSidebarModelPath).href);
    const webRows = buildSidebarRows({
      projects: [{ id: 'p1', name: 'P1' }, { id: 'p2', name: 'P2' }],
      conversations,
      archivedIds: new Set(),
      expandedProjectIds: new Set(),
      projectArchivedExpandedIds: new Set(),
      globalArchivedExpanded: false,
      foldersByProject: {},
      expandedFolderIds: new Set(),
    });
    const webRecentIds = webRows
      .filter((r) => r.type === 'conversation' && r.key.startsWith('rconv-'))
      .map((r) => r.conv.id);
    assert.deepEqual(
      filterRecentConversations(conversations, RECENT_FILTER_NON_PROJECT).map((c) => c.id),
      webRecentIds,
    );
  }
});

test('filter runs BEFORE pagination so non-project items beyond page 1 appear immediately', () => {
  const mixed = [
    ...Array.from({ length: 35 }, (_, i) => ({
      id: `proj-${i}`,
      title: `Proj ${i}`,
      flowtask_project_id: 'p1',
    })),
    ...Array.from({ length: 45 }, (_, i) => ({
      id: `free-${i}`,
      title: `Free ${i}`,
      flowtask_project_id: i % 2 === 0 ? null : '   ',
    })),
  ];

  const nonProjectAll = filterRecentConversations(mixed, RECENT_FILTER_NON_PROJECT);
  assert.equal(nonProjectAll.length, 45);
  assert.equal(paginateRecentConversations(nonProjectAll, 30).length, 30);
  assert.equal(paginateRecentConversations(nonProjectAll, 30)[0].id, 'free-0');
  assert.equal(paginateRecentConversations(nonProjectAll, 60).length, 45);
  assert.equal(paginateRecentConversations(nonProjectAll, 60)[44].id, 'free-44');
});

test('createProjectConversation enforces K_user, creates encrypted conversation, binds project with placement fallback, and opens it', async () => {
  let started = 0;
  const missingKeyRes = await createProjectConversation({
    coreApi: { startConversation: async () => { started += 1; return {}; } },
    projectId: 'p1',
    hasKUser: () => false,
  });
  assert.deepEqual(missingKeyRes, { ok: false, stage: 'validate', error: MISSING_KUSER_ERROR });
  assert.equal(started, 0);

  const calls = [];
  const opened = [];
  const happyRes = await createProjectConversation({
    coreApi: {
      startConversation: async (payload) => {
        calls.push(['start', payload]);
        return {
          conversation: {
            id: 'conv-new-1',
            encrypted: true,
            updated_at: '2026-12-15T10:00:00Z',
            bound_agent_id: 'default',
          },
        };
      },
      setConversationFlowtaskProject: async (payload) => {
        calls.push(['bind', payload]);
        return { ok: true };
      },
    },
    projectId: ' p1 ',
    hasKUser: () => true,
    resolveAgentId: async () => 'default',
    onOpenConversation: (id, seed) => opened.push({ id, seed }),
  });
  assert.equal(happyRes.ok, true);
  assert.equal(happyRes.id, 'conv-new-1');
  assert.equal(happyRes.bound, true);
  assert.deepEqual(calls, [
    ['start', { encrypted: true, bound_agent_id: 'default' }],
    ['bind', { conversation_id: 'conv-new-1', flowtask_project_id: 'p1' }],
  ]);
  assert.equal(opened.length, 1);
  assert.equal(opened[0].id, 'conv-new-1');

  const fetchCalls = [];
  const fallbackRes = await createProjectConversation({
    coreApi: {
      startConversation: async () => ({ conversation: { id: 'conv-new-2', encrypted: true } }),
      setConversationFlowtaskProject: async () => {
        throw new Error('ipc unavailable');
      },
    },
    projectId: 'p2',
    sessionBase: 'https://flops.example.test',
    buildAuthHeaders: () => ({ Authorization: 'Bearer tok' }),
    hasKUser: () => true,
    resolveAgentId: async () => '',
    fetchImpl: async (url, init) => {
      fetchCalls.push({ url, init });
      return { ok: true, status: 200 };
    },
    onOpenConversation: (id, seed) => opened.push({ id, seed }),
  });
  assert.equal(fallbackRes.ok, true);
  assert.equal(fallbackRes.bound, true);
  assert.equal(fallbackRes.bindError, null);
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].url, 'https://flops.example.test/api/conversations/conv-new-2/placement');
});

test('buildSidebarConversationDragDescriptor builds identical conversation_full payload to top tab, preserves encryption, and rejects invalid IDs without spoofing title', () => {
  assert.deepEqual(
    buildSidebarConversationDragDescriptor({ id: 'conv-1', title: '普通对话', encrypted: false }),
    { kind: 'conversation_full', conversationId: 'conv-1', title: '普通对话', encrypted: false },
  );
  assert.deepEqual(
    buildSidebarConversationDragDescriptor({ id: ' conv-enc ', title: '加密对话', encrypted: true }),
    { kind: 'conversation_full', conversationId: 'conv-enc', title: '加密对话', encrypted: true },
  );
  assert.deepEqual(
    buildSidebarConversationDragDescriptor({
      id: 'conv-child',
      title: '[encrypted title]',
      encrypted: true,
      locked_reason: 'need_parent',
    }),
    { kind: 'conversation_full', conversationId: 'conv-child', title: '', encrypted: true },
  );
  assert.equal(buildSidebarConversationDragDescriptor({ id: '', title: 'Title Must Not Become ID' }), null);
  assert.equal(buildSidebarConversationDragDescriptor({ id: '   ', title: 'Blank ID' }), null);
  assert.equal(buildSidebarConversationDragDescriptor({ title: 'Missing ID' }), null);
  assert.equal(buildSidebarConversationDragDescriptor({ id: null, title: 'Null ID' }), null);
  assert.equal(buildSidebarConversationDragDescriptor(null), null);
});

test('ConversationSidebar UI: layout-preferences hydration anti-flash, default non-project, cross-device sync, explicit-choice race protection, pagination, search, project hover actions, narrow width, and dark/light themes', async () => {
  const electronPath = require('electron');
  const workDir = mkdtempSync(join(tmpdir(), 'flops-sidebar-ui-'));
  const probeUserData = join(tmpdir(), `flops-probe-sidebar-${crypto.randomUUID()}`);
  const entryPath = join(workDir, 'entry.jsx');
  const bundleDir = join(workDir, 'dist');
  const htmlPath = join(workDir, 'index.html');
  const runnerPath = join(workDir, 'probe.cjs');

  try {
    writeFileSync(
      entryPath,
      `
import React, { useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import ${JSON.stringify(join(root, 'src/app.css'))};
import ${JSON.stringify(join(root, 'src/theme-desktop.css'))};
import ConversationSidebar from ${JSON.stringify(join(root, 'src/components/ConversationSidebar.jsx'))};

const PROJECTS = [
  { id: 'p1', name: 'Alpha Project With A Very Long Name That Should Truncate Cleanly' },
  { id: 'p2', name: 'Beta Project' },
];

function makeInitialHistory() {
  const list = [];
  let ts = 1765700000000;
  for (let i = 0; i < 20; i += 1) {
    list.push({
      id: 'p1-c' + i,
      title: 'Alpha Conv ' + i,
      updated_at: new Date(ts -= 60000).toISOString(),
      flowtask_project_id: 'p1',
      flowtask_folder_id: null,
    });
  }
  for (let i = 0; i < 10; i += 1) {
    list.push({
      id: 'p2-c' + i,
      title: 'Beta Conv ' + i,
      updated_at: new Date(ts -= 60000).toISOString(),
      flowtask_project_id: ' p2 ',
      flowtask_folder_id: null,
    });
  }
  list.push({
    id: 'orphan-c1',
    title: 'Orphan Project Conv',
    updated_at: new Date(ts -= 60000).toISOString(),
    flowtask_project_id: 'deleted-proj',
    flowtask_folder_id: null,
  });
  const nonProjValues = [null, undefined, 'MISSING', '', '   ', 12345];
  for (let i = 0; i < 35; i += 1) {
    const v = nonProjValues[i % nonProjValues.length];
    const item = {
      id: 'free-c' + i,
      title: 'Free Conv ' + i,
      updated_at: new Date(ts -= 60000).toISOString(),
      flowtask_folder_id: null,
    };
    if (v !== 'MISSING') item.flowtask_project_id = v;
    list.push(item);
  }
  return list;
}

const telemetry = {
  fetchUrls: [],
  selectedProjects: [],
  openedConvs: [],
  startedPayloads: [],
  boundPayloads: [],
  prefReads: 0,
  prefWrites: [],
  serverPrefs: {},
  deferNextPrefRead: true,
  pendingPrefResolvers: [],
};
window.__SIDEBAR_TEST__ = telemetry;

window.localStorage.setItem('flowuser_kUser', 'dGVzdC1rLXVzZXI=');
window.localStorage.removeItem('uiState.convSidebarRecentFilter');

window.fetch = async (url, init) => {
  telemetry.fetchUrls.push(String(url));
  if (String(url).endsWith('/api/flowtask/projects')) {
    return { ok: true, status: 200, json: async () => ({ projects: PROJECTS }) };
  }
  if (String(url).includes('/folders')) {
    if ((init?.method || 'GET').toUpperCase() === 'POST') {
      const body = JSON.parse(init?.body || '{}');
      telemetry.folderCreates = telemetry.folderCreates || [];
      telemetry.folderCreates.push({ url: String(url), name: body.name });
      if (telemetry.failNextFolderCreate) {
        telemetry.failNextFolderCreate = false;
        return { ok: false, status: 400, json: async () => ({ detail: '同名文件夹已存在' }) };
      }
      const m = new RegExp('/projects/([^/]+)/folders').exec(String(url));
      const pid = m ? decodeURIComponent(m[1]) : 'p1';
      const id = 'folder-' + telemetry.folderCreates.length;
      telemetry.foldersByPid = telemetry.foldersByPid || {};
      telemetry.foldersByPid[pid] = [...(telemetry.foldersByPid[pid] || []), { id, name: body.name, project_id: pid }];
      return { ok: true, status: 200, json: async () => ({ folder: { id, name: body.name, project_id: pid } }) };
    }
    const m = new RegExp('/projects/([^/]+)/folders').exec(String(url));
    const pid = m ? decodeURIComponent(m[1]) : 'p1';
    return { ok: true, status: 200, json: async () => ({ folders: (telemetry.foldersByPid || {})[pid] || [] }) };
  }
  return { ok: true, status: 200, json: async () => ({ ok: true }) };
};
window.__SIDEBAR_TEST__.folderChangedEvents = [];
window.addEventListener('flowtask-folders-changed', (ev) => {
  window.__SIDEBAR_TEST__.folderChangedEvents.push(ev?.detail || null);
});

let seq = 0;
const mockCoreApi = {
  getAgentIds: async () => ({ agent_ids: ['default'] }),
  getLayoutPreferences: async () => {
    telemetry.prefReads += 1;
    if (telemetry.deferNextPrefRead) {
      telemetry.deferNextPrefRead = false;
      return new Promise((resolve) => {
        telemetry.pendingPrefResolvers.push(() =>
          resolve({ ok: true, preferences: { ...telemetry.serverPrefs } }),
        );
      });
    }
    return { ok: true, preferences: { ...telemetry.serverPrefs } };
  },
  setLayoutPreferences: async (patch) => {
    telemetry.prefWrites.push(patch);
    telemetry.serverPrefs = { ...telemetry.serverPrefs, ...patch };
    return { ok: true, preferences: { ...telemetry.serverPrefs } };
  },
  startConversation: async (payload) => {
    telemetry.startedPayloads.push(payload);
    seq += 1;
    return {
      conversation: {
        id: 'created-conv-' + seq,
        encrypted: true,
        updated_at: new Date().toISOString(),
        bound_agent_id: payload?.bound_agent_id || 'default',
      },
    };
  },
  setConversationFlowtaskProject: async (payload) => {
    telemetry.boundPayloads.push(payload);
    return { ok: true };
  },
};

function Harness() {
  const rootRef = useRef(null);
  const searchInputRef = useRef(null);
  const [open, setOpen] = useState(true);
  const [userId, setUserId] = useState('user-a');
  const [historyList, setHistoryList] = useState(() => makeInitialHistory());
  const [sidebarWidth, setSidebarWidth] = useState(296);

  window.__SET_HISTORY__ = setHistoryList;
  window.__SET_SIDEBAR_WIDTH__ = setSidebarWidth;
  window.__SET_OPEN__ = setOpen;
  window.__SET_USER_ID__ = setUserId;

  return (
    <div style={{ width: sidebarWidth + 'px', height: '520px', display: 'flex', overflow: 'hidden' }}>
      <style>{\`.conv-sidebar.is-open, .conv-sidebar-inner { width: \${sidebarWidth}px; flex-basis: \${sidebarWidth}px; }\`}</style>
      <ConversationSidebar
        open={open}
        rootRef={rootRef}
        searchInputRef={searchInputRef}
        coreApi={mockCoreApi}
        session={{ server_base_url: 'https://flops.example.test', access_token: 'tok', user_id: userId }}
        historyList={historyList}
        conversationList={[]}
        conversationId={null}
        onOpenConversation={(id, seed) => telemetry.openedConvs.push({ id, seed })}
        onDeleteConversation={() => {}}
        onRenameConversation={() => {}}
        onClose={() => setOpen(false)}
        onSelectProject={(p) => telemetry.selectedProjects.push(String(p.id))}
        onSelectDocs={() => {}}
      />
    </div>
  );
}

createRoot(document.getElementById('root')).render(<Harness />);
      `,
    );

    await bundleHarness(entryPath, bundleDir);
    writeFileSync(
      htmlPath,
      `<!doctype html><html><head><meta charset="utf-8" /></head><body><div id="root"></div><script src="file://${join(bundleDir, 'harness.js')}"></script></body></html>`,
    );

    writeFileSync(
      runnerPath,
      `
const assert = require('node:assert/strict');
const { app, BrowserWindow } = require('electron');

app.dock?.hide();
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

app.whenReady().then(async () => {
  let win = null;
  let exitCode = 1;
  try {
    win = new BrowserWindow({
      width: 480,
      height: 600,
      show: false,
      x: -4000,
      y: -4000,
      webPreferences: {
        contextIsolation: false,
        nodeIntegration: false,
      },
    });
    await win.loadFile(${JSON.stringify(htmlPath)});
    await wait(200);

    const run = (code) => win.webContents.executeJavaScript(\`(async () => { \${code} })()\`);

    // 1. While initial layout-preferences GET is in-flight: anti-flash loading state (aria-busy=true, neither radio checked, no wrong list flash)
    const hydrating = await run(\`
      const group = document.querySelector('.conv-sidebar-recent-filter');
      const radios = [...group.querySelectorAll('[role="radio"]')];
      const recentSection = document.querySelector('.conv-sidebar-section-header').closest('.conv-sidebar-section');
      return {
        ariaBusy: group.getAttribute('aria-busy'),
        radioChecked: radios.map((r) => r.getAttribute('aria-checked')),
        recentItemCount: recentSection.querySelectorAll('.conv-sidebar-item-title').length,
        loadingText: recentSection.querySelector('.conv-sidebar-empty--loading')?.textContent?.trim(),
        pendingCount: window.__SIDEBAR_TEST__.pendingPrefResolvers.length,
      };
    \`);
    assert.equal(hydrating.ariaBusy, 'true');
    assert.deepEqual(hydrating.radioChecked, ['false', 'false']);
    assert.equal(hydrating.recentItemCount, 0);
    assert.equal(hydrating.loadingText, '正在加载偏好…');
    assert.equal(hydrating.pendingCount, 1);

    // 2. Resolve initial GET with empty {} -> first-time default is "非项目", zero localStorage writes, 30 paginated non-project convs, scroll loads 35
    const afterDefaultHydrate = await run(\`
      const resolve = window.__SIDEBAR_TEST__.pendingPrefResolvers.shift();
      resolve();
      await new Promise((r) => setTimeout(r, 60));
      const group = document.querySelector('.conv-sidebar-recent-filter');
      const radios = [...group.querySelectorAll('[role="radio"]')];
      const recentSection = document.querySelector('.conv-sidebar-section-header').closest('.conv-sidebar-section');
      const page1Titles = [...recentSection.querySelectorAll('.conv-sidebar-item-title')].map((el) => el.textContent);
      const projectCounts = [...document.querySelectorAll('.conv-sidebar-project--row')].map((el) => el.dataset.projectCount);
      const projectTitles = [...document.querySelectorAll('.conv-sidebar-project--row')].map((el) => el.getAttribute('title'));
      const visualProjectCountEls = document.querySelectorAll('.conv-sidebar-project--row .conv-sidebar-project-count').length;
      const body = document.querySelector('.conv-sidebar-body');
      body.scrollTop = body.scrollHeight;
      body.dispatchEvent(new Event('scroll', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 50));
      const afterScrollTitles = [...recentSection.querySelectorAll('.conv-sidebar-item-title')].map((el) => el.textContent);
      return {
        ariaBusy: group.getAttribute('aria-busy'),
        radioLabels: radios.map((r) => r.textContent.trim()),
        radioChecked: radios.map((r) => r.getAttribute('aria-checked')),
        page1Count: page1Titles.length,
        page1First: page1Titles[0],
        hasProjectConv: page1Titles.some((t) => t.startsWith('Alpha') || t.startsWith('Beta') || t.startsWith('Orphan')),
        afterScrollCount: afterScrollTitles.length,
        afterScrollLast: afterScrollTitles[afterScrollTitles.length - 1],
        projectCounts,
        projectTitles,
        visualProjectCountEls,
        localStorageKey: window.localStorage.getItem('uiState.convSidebarRecentFilter'),
        prefWritesOnRead: window.__SIDEBAR_TEST__.prefWrites.length,
      };
    \`);
    assert.equal(afterDefaultHydrate.ariaBusy, null);
    assert.deepEqual(afterDefaultHydrate.radioLabels, ['全部', '非项目']);
    assert.deepEqual(afterDefaultHydrate.radioChecked, ['false', 'true']);
    assert.equal(afterDefaultHydrate.page1Count, 30);
    assert.equal(afterDefaultHydrate.page1First, 'Free Conv 0');
    assert.equal(afterDefaultHydrate.hasProjectConv, false);
    assert.equal(afterDefaultHydrate.afterScrollCount, 35);
    assert.equal(afterDefaultHydrate.afterScrollLast, 'Free Conv 34');
    assert.deepEqual(afterDefaultHydrate.projectCounts, ['20', '10']);
    assert.equal(afterDefaultHydrate.visualProjectCountEls, 0);
    assert.deepEqual(afterDefaultHydrate.projectTitles, [
      'Alpha Project With A Very Long Name That Should Truncate Cleanly · 共 20 个对话',
      'Beta Project · 共 10 个对话',
    ]);
    assert.equal(afterDefaultHydrate.localStorageKey, null);
    assert.equal(afterDefaultHydrate.prefWritesOnRead, 0);

    // 3. Switch to "全部": persists to authoritative layout-preferences (zero list HTTP refetch), resets page to 30 starting with Alpha Conv 0
    const switchToAll = await run(\`
      const beforeFetch = window.__SIDEBAR_TEST__.fetchUrls.length;
      const allBtn = [...document.querySelectorAll('.conv-sidebar-recent-filter [role="radio"]')][0];
      allBtn.click();
      await new Promise((r) => setTimeout(r, 60));
      const recentSection = document.querySelector('.conv-sidebar-section-header').closest('.conv-sidebar-section');
      const titles = [...recentSection.querySelectorAll('.conv-sidebar-item-title')].map((el) => el.textContent);
      return {
        fetchDelta: window.__SIDEBAR_TEST__.fetchUrls.length - beforeFetch,
        checked: allBtn.getAttribute('aria-checked'),
        prefWrites: window.__SIDEBAR_TEST__.prefWrites.slice(),
        count: titles.length,
        first: titles[0],
      };
    \`);
    assert.equal(switchToAll.fetchDelta, 0);
    assert.equal(switchToAll.checked, 'true');
    assert.deepEqual(switchToAll.prefWrites, [{ conv_sidebar_recent_filter: 'all' }]);
    assert.equal(switchToAll.count, 30);
    assert.equal(switchToAll.first, 'Alpha Conv 0');

    // 4. Cross-device sync on reopen + unknown remote value does NOT clobber user's valid choice
    const crossDevice = await run(\`
      // Simulate unknown/corrupt remote value on reopen: must NOT overwrite user's 'all'
      window.__SIDEBAR_TEST__.serverPrefs = { conv_sidebar_recent_filter: 'corrupt-value' };
      window.__SET_OPEN__(false);
      await new Promise((r) => setTimeout(r, 40));
      window.__SET_OPEN__(true);
      await new Promise((r) => setTimeout(r, 60));
      const [allBtn, nonProjBtn] = [...document.querySelectorAll('.conv-sidebar-recent-filter [role="radio"]')];
      const afterUnknown = [allBtn.getAttribute('aria-checked'), nonProjBtn.getAttribute('aria-checked')];

      // Simulate another device saving explicit 'non-project': reopen syncs to 'non-project'
      window.__SIDEBAR_TEST__.serverPrefs = { conv_sidebar_recent_filter: 'non-project' };
      window.__SET_OPEN__(false);
      await new Promise((r) => setTimeout(r, 40));
      window.__SET_OPEN__(true);
      await new Promise((r) => setTimeout(r, 60));
      const afterRemoteSync = [allBtn.getAttribute('aria-checked'), nonProjBtn.getAttribute('aria-checked')];
      return { afterUnknown, afterRemoteSync };
    \`);
    assert.deepEqual(crossDevice.afterUnknown, ['true', 'false']);
    assert.deepEqual(crossDevice.afterRemoteSync, ['false', 'true']);

    // 5. Stale in-flight GET must NOT overwrite an explicit user click made during hydration
    const raceCheck = await run(\`
      window.__SIDEBAR_TEST__.serverPrefs = {};
      window.__SIDEBAR_TEST__.deferNextPrefRead = true;
      window.__SET_USER_ID__('user-b');
      await new Promise((r) => setTimeout(r, 50));
      // User clicks "全部" while user-b's GET is still pending
      const allBtn = [...document.querySelectorAll('.conv-sidebar-recent-filter [role="radio"]')][0];
      allBtn.click();
      await new Promise((r) => setTimeout(r, 40));
      // Now resolve the earlier stale GET (which has empty {} -> default non-project)
      const resolveStale = window.__SIDEBAR_TEST__.pendingPrefResolvers.shift();
      resolveStale?.();
      await new Promise((r) => setTimeout(r, 50));
      return {
        allChecked: allBtn.getAttribute('aria-checked'),
        lastWrite: window.__SIDEBAR_TEST__.prefWrites.at(-1),
      };
    \`);
    assert.equal(raceCheck.allChecked, 'true');
    assert.deepEqual(raceCheck.lastWrite, { conv_sidebar_recent_filter: 'all' });

    // 6. Keyboard ArrowRight switches back to "非项目"; search still finds project convs; empty non-project shows Web copy
    const searchAndEmpty = await run(\`
      const [allBtn, nonProjBtn] = [...document.querySelectorAll('.conv-sidebar-recent-filter [role="radio"]')];
      allBtn.focus();
      allBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
      await new Promise((r) => setTimeout(r, 40));
      const focusedNonProj = document.activeElement === nonProjBtn && nonProjBtn.getAttribute('aria-checked') === 'true';

      const input = document.querySelector('.conv-sidebar-search-input');
      const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      nativeSetter.call(input, 'Alpha Conv 3');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 40));
      const foundTitles = [...document.querySelectorAll('.conv-sidebar-item-title')].map((el) => el.textContent);
      nativeSetter.call(input, '');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 40));

      window.__SET_HISTORY__([
        { id: 'only-p1', title: 'Only Proj', updated_at: new Date().toISOString(), flowtask_project_id: 'p1', flowtask_folder_id: null },
      ]);
      await new Promise((r) => setTimeout(r, 40));
      const recentSection = document.querySelector('.conv-sidebar-section-header').closest('.conv-sidebar-section');
      return {
        focusedNonProj,
        foundTitles,
        emptyCopy: recentSection.querySelector('.conv-sidebar-empty')?.textContent,
      };
    \`);
    assert.equal(searchAndEmpty.focusedNonProj, true);
    assert.deepEqual(searchAndEmpty.foundTitles, ['Alpha Conv 3']);
    assert.equal(searchAndEmpty.emptyCopy, '暂无未归项目的对话');

    // 7. Project row click expands/collapses, hover/focus-within swaps count for FolderPlus + MessageSquarePlus + ExternalLink without bubbling;
    //    folder creation modal (error + success + project ownership + auto-expand); keyboard highlight contrast & Cmd+Equal / Cmd+Shift+Equal context precedence
    const projActions = await run(\`
      const row = document.querySelectorAll('.conv-sidebar-project--row')[0];
      const mainBtn = row.querySelector('.conv-sidebar-project-main');
      const [folderBtn, createBtn, openPageBtn] = [...row.querySelectorAll('.conv-sidebar-project-action')];
      const folderIconSvg = folderBtn.querySelector('svg');
      const createIconSvg = createBtn.querySelector('svg');
      const openPageIconSvg = openPageBtn.querySelector('svg');
      const folderRect = folderBtn.getBoundingClientRect();
      const createRect = createBtn.getBoundingClientRect();
      const openPageRect = openPageBtn.getBoundingClientRect();
      const iconMeta = {
        folderIsFolderPlus: Boolean(folderIconSvg?.classList.contains('lucide-folder-plus')),
        createIsMessageSquarePlus: Boolean(createIconSvg?.classList.contains('lucide-message-square-plus')),
        openIsExternalLink: Boolean(openPageIconSvg?.classList.contains('lucide-external-link')),
        folderTitle: folderBtn.getAttribute('title'),
        folderAriaLabel: folderBtn.getAttribute('aria-label'),
        createTitle: createBtn.getAttribute('title'),
        createAriaLabel: createBtn.getAttribute('aria-label'),
        openTitle: openPageBtn.getAttribute('title'),
        sameButtonBox:
          Math.abs(folderRect.width - createRect.width) <= 0.5 &&
          Math.abs(createRect.width - openPageRect.width) <= 0.5 &&
          Math.abs(createRect.height - openPageRect.height) <= 0.5 &&
          Math.abs(createRect.top - openPageRect.top) <= 0.5,
      };

      // Click FolderPlus while collapsed -> must NOT expand row; opens ProjectFolderModal; test error then success
      folderBtn.click();
      await new Promise((r) => setTimeout(r, 60));
      const expandedAfterFolderBtn = mainBtn.getAttribute('aria-expanded');
      const modalInput = document.querySelector('.project-folder-field-input');
      const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      window.__SIDEBAR_TEST__.failNextFolderCreate = true;
      nativeSetter.call(modalInput, '需求评审');
      modalInput.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 30));
      document.querySelector('.project-folder-modal-btn--primary').click();
      await new Promise((r) => setTimeout(r, 60));
      const folderErrorText = document.querySelector('.project-folder-modal-error')?.textContent?.trim() || null;
      // Retry submit -> succeeds, closes modal, inserts folder under p1 & auto-expands p1
      document.querySelector('.project-folder-modal-btn--primary').click();
      await new Promise((r) => setTimeout(r, 80));
      const modalClosedAfterSuccess = !document.querySelector('.project-folder-modal');
      const createdFolderVisible = [...document.querySelectorAll('.conv-sidebar-folder .conv-sidebar-project-name')]
        .some((el) => el.textContent.trim() === '需求评审');

      // Collapse p1 back, then test click-to-expand and hover actions
      mainBtn.click();
      await new Promise((r) => setTimeout(r, 40));
      mainBtn.click();
      await new Promise((r) => setTimeout(r, 40));
      const afterExpand = mainBtn.getAttribute('aria-expanded');
      const selectedAfterRowClick = window.__SIDEBAR_TEST__.selectedProjects.slice();

      createBtn.focus();
      await new Promise((r) => setTimeout(r, 150));
      const focusedActionsOpacity = getComputedStyle(row.querySelector('.conv-sidebar-project-actions')).opacity;

      createBtn.click();
      await new Promise((r) => setTimeout(r, 80));
      const expandedAfterCreate = mainBtn.getAttribute('aria-expanded');

      openPageBtn.click();
      await new Promise((r) => setTimeout(r, 40));
      const expandedAfterOpenPage = mainBtn.getAttribute('aria-expanded');

      mainBtn.click();
      await new Promise((r) => setTimeout(r, 40));
      return {
        expandedAfterFolderBtn,
        folderErrorText,
        modalClosedAfterSuccess,
        createdFolderVisible,
        folderCreates: window.__SIDEBAR_TEST__.folderCreates,
        folderChangedEvents: window.__SIDEBAR_TEST__.folderChangedEvents,
        afterExpand,
        selectedAfterRowClick,
        focusedActionsOpacity,
        expandedAfterCreate,
        expandedAfterOpenPage,
        afterCollapse: mainBtn.getAttribute('aria-expanded'),
        iconMeta,
        boundPayloads: window.__SIDEBAR_TEST__.boundPayloads,
        openedConvs: window.__SIDEBAR_TEST__.openedConvs,
        selectedProjects: window.__SIDEBAR_TEST__.selectedProjects,
      };
    \`);
    assert.equal(projActions.expandedAfterFolderBtn, 'false', 'clicking FolderPlus must NOT bubble to toggle project row');
    assert.equal(projActions.folderErrorText, '同名文件夹已存在');
    assert.equal(projActions.modalClosedAfterSuccess, true);
    assert.equal(projActions.createdFolderVisible, true);
    assert.equal(projActions.folderCreates.at(-1).url, 'https://flops.example.test/api/flowtask/projects/p1/folders');
    assert.equal(projActions.folderCreates.at(-1).name, '需求评审');
    assert.deepEqual(projActions.folderChangedEvents.at(-1), { project_id: 'p1' });
    assert.equal(projActions.afterExpand, 'true');
    assert.deepEqual(projActions.selectedAfterRowClick, []);
    assert.equal(projActions.focusedActionsOpacity, '1');
    assert.equal(projActions.expandedAfterCreate, 'true');
    assert.equal(projActions.expandedAfterOpenPage, 'true');
    assert.equal(projActions.afterCollapse, 'false');
    assert.equal(projActions.iconMeta.folderIsFolderPlus, true);
    assert.equal(projActions.iconMeta.createIsMessageSquarePlus, true);
    assert.equal(projActions.iconMeta.openIsExternalLink, true);
    assert.match(projActions.iconMeta.folderTitle, /新建文件夹/);
    assert.match(projActions.iconMeta.folderAriaLabel, /新建文件夹/);
    assert.match(projActions.iconMeta.createTitle, /新建对话/);
    assert.match(projActions.iconMeta.createAriaLabel, /新建对话/);
    assert.equal(projActions.iconMeta.openTitle, '打开项目页面');
    assert.equal(projActions.iconMeta.sameButtonBox, true);
    assert.deepEqual(projActions.boundPayloads, [{ conversation_id: 'created-conv-1', flowtask_project_id: 'p1' }]);
    assert.equal(projActions.openedConvs[0].id, 'created-conv-1');
    assert.equal(projActions.openedConvs[0].seed.insertAtStart, true);
    assert.deepEqual(projActions.selectedProjects, ['p1']);

    // 7b. Keyboard highlight visibility & contextual Mod+Equal / Mod+Shift+Equal precedence vs workspace fold listener
    const kbShortcutCheck = await run(\`
      const isMac = /Mac/i.test(navigator.platform || '');
      const modProp = isMac ? 'metaKey' : 'ctrlKey';
      let externalFoldHits = 0;
      const onExternalFold = (ev) => {
        if (!ev.defaultPrevented && ev.code === 'Equal' && ev[modProp] && ev.shiftKey) {
          externalFoldHits += 1;
        }
      };
      window.addEventListener('keydown', onExternalFold, true);

      const searchInput = document.querySelector('.conv-sidebar-search-input');
      searchInput.focus();
      // ArrowDown once -> highlights Docs (index 0, NOT a project)
      searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
      await new Promise((r) => setTimeout(r, 40));
      const docsHighlighted = Boolean(document.querySelector('.conv-sidebar-docs[data-kb-highlight]'));
      // On Docs row, Mod+Shift+Equal must pass through to external workspace fold listener (NOT open folder modal)
      document.querySelector('.conv-sidebar-body').dispatchEvent(
        new KeyboardEvent('keydown', { code: 'Equal', key: '+', [modProp]: true, shiftKey: true, bubbles: true, cancelable: true }),
      );
      await new Promise((r) => setTimeout(r, 40));
      const foldHitsOnDocs = externalFoldHits;
      const modalOpenedOnDocs = Boolean(document.querySelector('.project-folder-modal'));

      // ArrowDown again -> highlights Project 1 (p1)
      document.querySelector('.conv-sidebar-body').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
      await new Promise((r) => setTimeout(r, 160));
      const p1Row = document.querySelectorAll('.conv-sidebar-project--row')[0];
      const p1Highlighted = p1Row.hasAttribute('data-kb-highlight');
      const lightKbBg = getComputedStyle(p1Row).backgroundColor;
      const lightKbShadow = getComputedStyle(p1Row).boxShadow;
      document.documentElement.setAttribute('data-theme', 'dark');
      await new Promise((r) => setTimeout(r, 180));
      const darkKbBg = getComputedStyle(p1Row).backgroundColor;
      const darkKbShadow = getComputedStyle(p1Row).boxShadow;
      document.documentElement.removeAttribute('data-theme');
      await new Promise((r) => setTimeout(r, 180));

      // On Project 1 row: ArrowRight expands, ArrowLeft collapses, Space toggles (tree keyboard accessibility)
      const bodyEl = document.querySelector('.conv-sidebar-body');
      const p1Main = p1Row.querySelector('.conv-sidebar-project-main');
      const expandedBeforeArrowRight = p1Main.getAttribute('aria-expanded');
      bodyEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
      await new Promise((r) => setTimeout(r, 40));
      const expandedAfterArrowRight = p1Main.getAttribute('aria-expanded');
      bodyEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }));
      await new Promise((r) => setTimeout(r, 40));
      const expandedAfterArrowLeft = p1Main.getAttribute('aria-expanded');
      bodyEl.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }));
      await new Promise((r) => setTimeout(r, 40));
      const expandedAfterSpaceOpen = p1Main.getAttribute('aria-expanded');
      bodyEl.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }));
      await new Promise((r) => setTimeout(r, 40));
      const expandedAfterSpaceClose = p1Main.getAttribute('aria-expanded');

      // On Project 1 row: Mod+Equal -> creates conversation in p1
      const beforeCreates = window.__SIDEBAR_TEST__.startedPayloads.length;
      document.querySelector('.conv-sidebar-body').dispatchEvent(
        new KeyboardEvent('keydown', { code: 'Equal', key: '=', [modProp]: true, bubbles: true, cancelable: true }),
      );
      await new Promise((r) => setTimeout(r, 80));
      const createsAfterModEqual = window.__SIDEBAR_TEST__.startedPayloads.length - beforeCreates;

      // On Project 1 row: Mod+Shift+Equal -> opens ProjectFolderModal AND blocks external workspace fold listener
      const foldBefore = externalFoldHits;
      document.querySelector('.conv-sidebar-body').dispatchEvent(
        new KeyboardEvent('keydown', { code: 'Equal', key: '+', [modProp]: true, shiftKey: true, bubbles: true, cancelable: true }),
      );
      await new Promise((r) => setTimeout(r, 60));
      const modalOpenedOnProj = Boolean(document.querySelector('.project-folder-modal'));
      const foldBlockedOnProj = externalFoldHits === foldBefore;

      // While folder modal is open, Mod+Equal must NOT create another conversation
      const beforeWhileModal = window.__SIDEBAR_TEST__.startedPayloads.length;
      document.querySelector('.project-folder-field-input').dispatchEvent(
        new KeyboardEvent('keydown', { code: 'Equal', key: '=', [modProp]: true, bubbles: true, cancelable: true }),
      );
      await new Promise((r) => setTimeout(r, 50));
      const createsWhileModal = window.__SIDEBAR_TEST__.startedPayloads.length - beforeWhileModal;
      document.querySelector('.project-folder-modal-close').click();
      await new Promise((r) => setTimeout(r, 40));

      window.removeEventListener('keydown', onExternalFold, true);
      return {
        docsHighlighted,
        foldHitsOnDocs,
        modalOpenedOnDocs,
        p1Highlighted,
        lightKbBg,
        lightKbShadow,
        darkKbBg,
        darkKbShadow,
        createsAfterModEqual,
        modalOpenedOnProj,
        foldBlockedOnProj,
        createsWhileModal,
        expandedBeforeArrowRight,
        expandedAfterArrowRight,
        expandedAfterArrowLeft,
        expandedAfterSpaceOpen,
        expandedAfterSpaceClose,
      };
    \`);
    assert.equal(kbShortcutCheck.docsHighlighted, true);
    assert.equal(kbShortcutCheck.foldHitsOnDocs, 1);
    assert.equal(kbShortcutCheck.modalOpenedOnDocs, false);
    assert.equal(kbShortcutCheck.p1Highlighted, true);
    assert.equal(kbShortcutCheck.lightKbBg, 'rgb(231, 233, 238)');
    assert.equal(kbShortcutCheck.darkKbBg, 'rgb(50, 50, 50)');
    assert.notEqual(kbShortcutCheck.lightKbShadow, 'none');
    assert.notEqual(kbShortcutCheck.darkKbShadow, 'none');
    assert.equal(kbShortcutCheck.createsAfterModEqual, 1);
    assert.equal(kbShortcutCheck.modalOpenedOnProj, true);
    assert.equal(kbShortcutCheck.foldBlockedOnProj, true);
    assert.equal(kbShortcutCheck.createsWhileModal, 0);
    assert.equal(kbShortcutCheck.expandedBeforeArrowRight, 'false');
    assert.equal(kbShortcutCheck.expandedAfterArrowRight, 'true');
    assert.equal(kbShortcutCheck.expandedAfterArrowLeft, 'false');
    assert.equal(kbShortcutCheck.expandedAfterSpaceOpen, 'true');
    assert.equal(kbShortcutCheck.expandedAfterSpaceClose, 'false');

    // 8. Narrow width (220px), right-edge alignment with sidebar content boundary, active color === title color,
    //    inactive dimmer, underline active indicator, clickable area, + dark & light themes
    const layoutAndTheme = await run(\`
      window.__SET_HISTORY__([
        { id: 'free-align-1', title: '持续语音实验', updated_at: new Date().toISOString(), flowtask_project_id: null, flowtask_folder_id: null },
        { id: 'free-align-2', title: 'ServerMonitor', updated_at: new Date().toISOString(), flowtask_project_id: null, flowtask_folder_id: null },
      ]);
      window.__SET_SIDEBAR_WIDTH__(220);
      await new Promise((r) => setTimeout(r, 50));
      const header = document.querySelector('.conv-sidebar-section-header');
      const title = header.querySelector('.conv-sidebar-section-title');
      const filter = header.querySelector('.conv-sidebar-recent-filter');
      const activeBtn = filter.querySelector('.conv-sidebar-recent-filter-btn.is-active');
      const inactiveBtn = filter.querySelector('.conv-sidebar-recent-filter-btn:not(.is-active)');
      const row = document.querySelectorAll('.conv-sidebar-project--row')[0];
      const actions = row.querySelector('.conv-sidebar-project-actions');
      const recentSection = header.closest('.conv-sidebar-section');
      const recentItem = recentSection.querySelector('.conv-sidebar-item');
      const hRect = header.getBoundingClientRect();
      const tRect = title.getBoundingClientRect();
      const fRect = filter.getBoundingClientRect();
      const aBtnRect = activeBtn.getBoundingClientRect();
      const rRect = row.getBoundingClientRect();
      const aRect = actions.getBoundingClientRect();
      const itemRect = recentItem.getBoundingClientRect();

      const titleStyle = getComputedStyle(title);
      const filterStyle = getComputedStyle(filter);
      const activeStyle = getComputedStyle(activeBtn);
      const inactiveStyle = getComputedStyle(inactiveBtn);
      const activeUnderline = getComputedStyle(activeBtn, '::after');
      const inactiveUnderline = getComputedStyle(inactiveBtn, '::after');
      const activePadRight = parseFloat(activeStyle.paddingRight) || 0;
      const visibleTextRight = aBtnRect.right - activePadRight;
      const lightTitleColor = titleStyle.color;
      const lightActiveColor = activeStyle.color;
      const lightInactiveColor = inactiveStyle.color;

      document.documentElement.setAttribute('data-theme', 'dark');
      await new Promise((r) => setTimeout(r, 180));
      const darkTitleColor = getComputedStyle(title).color;
      const darkActiveColor = getComputedStyle(activeBtn).color;
      const darkInactiveColor = getComputedStyle(inactiveBtn).color;
      const darkActiveBg = getComputedStyle(activeBtn).backgroundColor;
      return {
        filterFitsInHeader: visibleTextRight <= hRect.right + 1 && fRect.left >= tRect.right - 1,
        alignedWithItemRightEdge: Math.abs(visibleTextRight - itemRect.right) <= 1,
        headerSingleLine: hRect.height <= 36,
        actionsFitInRow: aRect.right <= rRect.right + 1 && aRect.left >= rRect.left,
        clickableHeightOk: aBtnRect.height >= 22,
        fontMatchesTitle:
          activeStyle.fontSize === titleStyle.fontSize &&
          activeStyle.fontWeight === titleStyle.fontWeight &&
          activeStyle.letterSpacing === titleStyle.letterSpacing,
        noCapsuleChrome:
          filterStyle.borderTopWidth === '0px' &&
          filterStyle.backgroundColor === 'rgba(0, 0, 0, 0)' &&
          activeStyle.backgroundColor === 'rgba(0, 0, 0, 0)' &&
          darkActiveBg === 'rgba(0, 0, 0, 0)' &&
          activeStyle.boxShadow === 'none',
        underlineIndicatesActive:
          Number(activeUnderline.opacity) > 0.5 && Number(inactiveUnderline.opacity) === 0,
        activeMatchesTitleLight: lightActiveColor === lightTitleColor,
        activeMatchesTitleDark: darkActiveColor === darkTitleColor,
        lightDistinct: lightActiveColor !== lightInactiveColor,
        darkDistinct: darkActiveColor !== darkInactiveColor,
        themeSwitched: lightActiveColor !== darkActiveColor && lightInactiveColor !== darkInactiveColor,
      };
    \`);
    assert.equal(layoutAndTheme.filterFitsInHeader, true);
    assert.equal(layoutAndTheme.alignedWithItemRightEdge, true);
    assert.equal(layoutAndTheme.headerSingleLine, true);
    assert.equal(layoutAndTheme.actionsFitInRow, true);
    assert.equal(layoutAndTheme.clickableHeightOk, true);
    assert.equal(layoutAndTheme.fontMatchesTitle, true);
    assert.equal(layoutAndTheme.noCapsuleChrome, true);
    assert.equal(layoutAndTheme.underlineIndicatesActive, true);
    assert.equal(layoutAndTheme.activeMatchesTitleLight, true);
    assert.equal(layoutAndTheme.activeMatchesTitleDark, true);
    assert.equal(layoutAndTheme.lightDistinct, true);
    assert.equal(layoutAndTheme.darkDistinct, true);
    assert.equal(layoutAndTheme.themeSwitched, true);

    exitCode = 0;
  } finally {
    if (win && !win.isDestroyed()) win.destroy();
    app.exit(exitCode);
  }
});
      `,
    );

    const res = spawnSync(
      electronPath,
      [runnerPath, `--user-data-dir=${probeUserData}`],
      { cwd: root, encoding: 'utf8', timeout: 60000 },
    );
    if (res.stdout) process.stdout.write(res.stdout);
    if (res.stderr) process.stderr.write(res.stderr);
    assert.equal(res.status, 0, `Electron ConversationSidebar UI test failed with status ${res.status}`);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
    rmSync(probeUserData, { recursive: true, force: true });
  }
});

test('ChatTab real entry: creating a project conversation or opening an existing conversation from sidebar while on Project or Docs workspace exits the workspace and enters the conversation directly', async () => {
  const electronPath = require('electron');
  const webpack = require('webpack');
  const baseWebpackConfig = require(join(root, 'config/webpack.config.js'));
  const workDir = mkdtempSync(join(tmpdir(), 'flops-chattab-sidebar-nav-'));
  const probeUserData = join(tmpdir(), `flops-probe-chattab-nav-${crypto.randomUUID()}`);
  const entryPath = join(workDir, 'entry.jsx');
  const bundleDir = join(workDir, 'dist');
  const htmlPath = join(workDir, 'index.html');
  const runnerPath = join(workDir, 'probe.cjs');

  const stubChatPanel = join(workDir, 'StubChatPanel.jsx');
  const stubProjectWs = join(workDir, 'StubProjectWs.jsx');
  const stubProjectDock = join(workDir, 'StubProjectDock.jsx');
  const stubDocsWs = join(workDir, 'StubDocsWs.jsx');

  try {
    writeFileSync(
      stubChatPanel,
      `import React from 'react';
export default function StubChatPanel({ panelId, isActive }) {
  return <div data-stub="chat-panel" data-conv-id={String(panelId || '')} data-active={isActive ? 'true' : 'false'}>{panelId}</div>;
}
`,
    );
    writeFileSync(
      stubProjectWs,
      `import React from 'react';
export default function StubProjectWs({ projectId }) {
  return <div data-stub="project-workspace" data-project-id={String(projectId || '')}>Project {projectId}</div>;
}
`,
    );
    writeFileSync(
      stubProjectDock,
      `import React from 'react';
export default function StubProjectDock() {
  return <div data-stub="project-dock" />;
}
`,
    );
    writeFileSync(
      stubDocsWs,
      `import React from 'react';
export default function StubDocsWs() {
  return <div data-stub="docs-workspace">Docs</div>;
}
`,
    );

    writeFileSync(
      entryPath,
      `
import React, { useCallback, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import ${JSON.stringify(join(root, 'src/app.css'))};
import ${JSON.stringify(join(root, 'src/theme-desktop.css'))};
import ChatTab from ${JSON.stringify(join(root, 'src/components/ChatTab.jsx'))};

const PROJECTS = [
  { id: 'p1', name: 'Alpha Project' },
  { id: 'p2', name: 'Beta Project' },
];
const INITIAL_HISTORY = [
  { id: 'tab-1', title: 'Tab 1', updated_at: '2026-12-15T07:00:00Z', flowtask_project_id: null, flowtask_folder_id: null },
  { id: 'tab-2', title: 'Tab 2', updated_at: '2026-12-15T06:30:00Z', flowtask_project_id: null, flowtask_folder_id: null },
  { id: 'tab-3', title: 'Tab 3', updated_at: '2026-12-15T06:00:00Z', flowtask_project_id: null, flowtask_folder_id: null },
  { id: 'conv-unopened', title: 'Unopened Chat', updated_at: '2026-12-15T05:30:00Z', flowtask_project_id: null, flowtask_folder_id: null },
  { id: 'conv-in-p1', title: 'Alpha Chat', updated_at: '2026-12-15T05:00:00Z', flowtask_project_id: 'p1', flowtask_folder_id: null },
];

const telemetry = {
  boundPayloads: [],
  startedPayloads: [],
  deferStart: false,
  deferBind: false,
  failNextBind: false,
  pendingStartResolvers: [],
  pendingBindResolvers: [],
};
window.__CHATTAB_TEST__ = telemetry;
window.localStorage.setItem('flowuser_kUser', 'dGVzdC1rLXVzZXI=');

window.fetch = async (url) => {
  if (String(url).endsWith('/api/flowtask/projects')) {
    return { ok: true, status: 200, json: async () => ({ projects: PROJECTS }) };
  }
  if (String(url).includes('/placement')) {
    if (telemetry.failBind) {
      return { ok: false, status: 500, json: async () => ({ detail: 'placement bind failed' }) };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  }
  return { ok: true, status: 200, json: async () => ({ folders: [] }) };
};

let seq = 0;
const mockCoreApi = {
  platform: 'darwin',
  getAgentIds: async () => ({ agent_ids: ['default'] }),
  getLayoutPreferences: async () => ({ ok: true, preferences: {} }),
  setLayoutPreferences: async () => ({ ok: true }),
  startConversation: async (payload) => {
    telemetry.startedPayloads.push(payload);
    seq += 1;
    const result = {
      conversation: {
        id: 'created-from-proj-' + seq,
        encrypted: true,
        updated_at: new Date().toISOString(),
        bound_agent_id: payload?.bound_agent_id || 'default',
      },
    };
    if (telemetry.deferStart) {
      telemetry.deferStart = false;
      return new Promise((resolve) => {
        telemetry.pendingStartResolvers.push(() => resolve(result));
      });
    }
    return result;
  },
  setConversationFlowtaskProject: async (payload) => {
    telemetry.boundPayloads.push(payload);
    const runBind = () => {
      if (telemetry.failBind) {
        return { ok: false, error: 'project bind failed' };
      }
      return { ok: true };
    };
    if (telemetry.deferBind) {
      telemetry.deferBind = false;
      return new Promise((resolve) => {
        telemetry.pendingBindResolvers.push(() => resolve(runBind()));
      });
    }
    return runBind();
  },
};

function Harness() {
  const historyDropdownRef = useRef(null);
  const tabContextMenuRef = useRef(null);
  const modelMenuRef = useRef(null);
  const agentMenuRef = useRef(null);
  const [historyDropdownOpen, setHistoryDropdownOpen] = useState(true);
  const [selectedProject, setSelectedProject] = useState(PROJECTS[0]);
  const [projectSubTab, setProjectSubTab] = useState('chat');
  const [docsOpen, setDocsOpen] = useState(false);
  const [conversationList, setConversationList] = useState([
    { id: 'tab-1', title: 'Tab 1' },
    { id: 'tab-2', title: 'Tab 2' },
    { id: 'tab-3', title: 'Tab 3' },
  ]);
  const [conversationId, setConversationId] = useState('tab-2');
  const [tabContextMenu, setTabContextMenu] = useState(null);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const [agentMenuOpen, setAgentMenuOpen] = useState(false);

  // Mirrors index.js openOrSelectConversation verbatim:
  // - already open -> select without moving
  // - seed.insertAtStart -> prepend to index 0 (same as + button)
  // - otherwise -> insert right of active anchor tab
  const openOrSelectConversation = useCallback((id, seed = null) => {
    if (!id) return;
    setHistoryDropdownOpen(false);
    setDocsOpen(false);
    const anchorId = conversationId;
    setConversationId(id);
    setConversationList((prev) => {
      if (prev.some((c) => c.id === id)) return prev;
      const newTab = { id, title: seed?.title || '新对话', updated_at: seed?.updated_at || '' };
      if (seed?.insertAtStart) return [newTab, ...prev];
      const anchorIdx = prev.findIndex((c) => c.id === anchorId);
      if (anchorIdx < 0) return [newTab, ...prev];
      const next = prev.slice();
      next.splice(anchorIdx + 1, 0, newTab);
      return next;
    });
  }, [conversationId]);

  window.__OPEN_SIDEBAR__ = () => setHistoryDropdownOpen(true);
  window.__GET_STATE__ = () => ({
    historyDropdownOpen,
    selectedProjectId: selectedProject ? String(selectedProject.id) : null,
    docsOpen,
    conversationId,
    tabIds: conversationList.map((c) => c.id),
  });

  return (
    <div style={{ width: '960px', height: '600px', display: 'flex' }}>
      <ChatTab
        hidden={false}
        session={{ server_base_url: 'https://flops.example.test', access_token: 'tok', user_id: 'u1' }}
        coreApi={mockCoreApi}
        historyDropdownOpen={historyDropdownOpen}
        setHistoryDropdownOpen={setHistoryDropdownOpen}
        historyDropdownRef={historyDropdownRef}
        historyList={INITIAL_HISTORY}
        conversationList={conversationList}
        cowriterLayoutById={{}}
        conversationId={conversationId}
        selectConversation={(id) => setConversationId(id)}
        openOrSelectConversation={openOrSelectConversation}
        reorderConversationTab={() => {}}
        toggleConversationTabCollapsed={() => {}}
        closeConversationTab={() => {}}
        handleDeleteConversation={() => {}}
        handleStartConversation={() => {}}
        tabContextMenu={tabContextMenu}
        setTabContextMenu={setTabContextMenu}
        tabContextMenuRef={tabContextMenuRef}
        modelMenuRef={modelMenuRef}
        modelMenuOpen={modelMenuOpen}
        setModelMenuOpen={setModelMenuOpen}
        selectedModel="gpt"
        selectedModelLabel="GPT"
        effectiveModelOptions={[]}
        handleSelectModel={() => {}}
        updateConversationMeta={() => {}}
        panelStreamingById={{}}
        panelUnreadById={{}}
        manualUnreadHoldById={{}}
        panelRunningTasksById={{}}
        clearPanelUnread={() => {}}
        onPanelStreamingChange={() => {}}
        onPanelError={() => {}}
        agentMenuRef={agentMenuRef}
        agentMenuOpen={agentMenuOpen}
        setAgentMenuOpen={setAgentMenuOpen}
        agentPickerOptions={[]}
        selectedProject={selectedProject}
        setSelectedProject={setSelectedProject}
        projectSubTab={projectSubTab}
        setProjectSubTab={setProjectSubTab}
        projectChatOpen={false}
        setProjectChatOpen={() => {}}
        docsOpen={docsOpen}
        setDocsOpen={setDocsOpen}
        docsChatOpen={false}
        setDocsChatOpen={() => {}}
        onClearWorkspace={() => { setSelectedProject(null); setDocsOpen(false); }}
      />
    </div>
  );
}

createRoot(document.getElementById('root')).render(<Harness />);
      `,
    );

    await new Promise((resolvePromise, rejectPromise) => {
      const compiler = webpack({
        ...baseWebpackConfig,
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
      `<!doctype html><html><head><meta charset="utf-8" /></head><body><div id="root"></div><script src="file://${join(bundleDir, 'harness.js')}"></script></body></html>`,
    );
    writeFileSync(
      runnerPath,
      `
const assert = require('node:assert/strict');
const { app, BrowserWindow } = require('electron');

app.dock?.hide();
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

app.whenReady().then(async () => {
  let win = null;
  let exitCode = 1;
  try {
    win = new BrowserWindow({
      width: 1000,
      height: 640,
      show: false,
      x: -4000,
      y: -4000,
      webPreferences: { contextIsolation: false, nodeIntegration: false },
    });
    await win.loadFile(${JSON.stringify(htmlPath)});
    await wait(250);

    const run = (code) => win.webContents.executeJavaScript(\`(async () => { \${code} })()\`);

    // 1. Initial: on Project Page (p1) with sidebar open
    const initial = await run(\`
      return {
        state: window.__GET_STATE__(),
        hasProjectWs: Boolean(document.querySelector('[data-stub="project-workspace"]')),
        hasConvBar: Boolean(document.querySelector('.conversation-bar')),
      };
    \`);
    assert.equal(initial.state.selectedProjectId, 'p1');
    assert.equal(initial.hasProjectWs, true);
    assert.equal(initial.hasConvBar, false);

    // 2. Delayed API: click project MessageSquarePlus while on Project Page (p1) with tabs [tab-1, tab-2*, tab-3]
    //    -> 0ms leftmost placeholder tab appears, exits Project Page, duplicate click is deduped,
    //    -> remains bind-gated until BOTH startConversation and setConversationFlowtaskProject succeed,
    //    -> hands off seamlessly to leftmost real tab ['created-from-proj-1', 'tab-1', 'tab-2', 'tab-3']!
    const delayedFlow = await run(\`
      window.__CHATTAB_TEST__.deferStart = true;
      window.__CHATTAB_TEST__.deferBind = true;
      const row = document.querySelectorAll('.conv-sidebar-project--row')[0];
      const createBtn = row.querySelectorAll('.conv-sidebar-project-action')[1];
      createBtn.click();
      await new Promise((r) => setTimeout(r, 40));
      const domTabsCreating = [...document.querySelectorAll('.conversation-tabs > [data-tab-id]')].map((el) => el.getAttribute('data-tab-id'));
      const phaseCreating = document.querySelector('[data-pending-project-chat]')?.getAttribute('data-pending-phase');
      const activeRealPanelDuringCreate = document.querySelector('[data-stub="chat-panel"][data-active="true"]');

      // Duplicate click while creating must NOT start a second conversation
      window.__OPEN_SIDEBAR__();
      await new Promise((r) => setTimeout(r, 30));
      document.querySelectorAll('.conv-sidebar-project--row')[0].querySelectorAll('.conv-sidebar-project-action')[1].click();
      await new Promise((r) => setTimeout(r, 30));
      const startCallsAfterDup = window.__CHATTAB_TEST__.startedPayloads.length;

      // Resolve startConversation -> moves to 'binding' phase, STILL bind-gated (no real panel active yet)
      window.__CHATTAB_TEST__.pendingStartResolvers.shift()();
      await new Promise((r) => setTimeout(r, 50));
      const phaseBinding = document.querySelector('[data-pending-project-chat]')?.getAttribute('data-pending-phase');
      const activeRealPanelDuringBind = document.querySelector('[data-stub="chat-panel"][data-active="true"]');

      // Resolve bind -> placeholder hands off seamlessly to leftmost real tab!
      window.__CHATTAB_TEST__.pendingBindResolvers.shift()();
      await new Promise((r) => setTimeout(r, 60));
      const domTabsDone = [...document.querySelectorAll('.conversation-tabs > [data-tab-id]')].map((el) => el.getAttribute('data-tab-id'));
      const activePanel = document.querySelector('[data-stub="chat-panel"][data-active="true"]');
      return {
        domTabsCreating,
        phaseCreating,
        hasActiveRealDuringCreate: Boolean(activeRealPanelDuringCreate),
        startCallsAfterDup,
        phaseBinding,
        hasActiveRealDuringBind: Boolean(activeRealPanelDuringBind),
        domTabsDone,
        state: window.__GET_STATE__(),
        hasProjectWs: Boolean(document.querySelector('[data-stub="project-workspace"]')),
        activePanelConvId: activePanel?.getAttribute('data-conv-id') || null,
        boundPayloads: window.__CHATTAB_TEST__.boundPayloads.slice(),
      };
    \`);
    assert.deepEqual(delayedFlow.domTabsCreating, ['__pending_project_create__', 'tab-1', 'tab-2', 'tab-3']);
    assert.equal(delayedFlow.phaseCreating, 'creating');
    assert.equal(delayedFlow.hasActiveRealDuringCreate, false);
    assert.equal(delayedFlow.startCallsAfterDup, 1, 'duplicate click must NOT fire a second startConversation');
    assert.equal(delayedFlow.phaseBinding, 'binding');
    assert.equal(delayedFlow.hasActiveRealDuringBind, false, 'must NOT allow sending before project binding succeeds');
    assert.deepEqual(delayedFlow.domTabsDone, ['created-from-proj-1', 'tab-1', 'tab-2', 'tab-3']);
    assert.deepEqual(delayedFlow.state.tabIds, ['created-from-proj-1', 'tab-1', 'tab-2', 'tab-3']);
    assert.equal(delayedFlow.state.selectedProjectId, null);
    assert.equal(delayedFlow.state.conversationId, 'created-from-proj-1');
    assert.equal(delayedFlow.hasProjectWs, false);
    assert.equal(delayedFlow.activePanelConvId, 'created-from-proj-1');
    assert.deepEqual(delayedFlow.boundPayloads, [{ conversation_id: 'created-from-proj-1', flowtask_project_id: 'p1' }]);

    // 3. Sidebar opening an ALREADY-OPEN tab (tab-3) must NOT move it; opening an UNOPENED existing conversation
    //    inserts right of active anchor (tab-2), NOT leftmost!
    const existingOrder = await run(\`
      // Select tab-2 first
      document.querySelector('[data-tab-id="tab-2"]').click();
      await new Promise((r) => setTimeout(r, 40));
      // Open sidebar -> click already-open tab-3 -> tab order unchanged
      window.__OPEN_SIDEBAR__();
      await new Promise((r) => setTimeout(r, 40));
      const recentSection = document.querySelector('.conv-sidebar-section-header').closest('.conv-sidebar-section');
      const tab3Row = [...recentSection.querySelectorAll('.conv-sidebar-item-main')].find((b) => b.textContent.includes('Tab 3'));
      tab3Row.click();
      await new Promise((r) => setTimeout(r, 40));
      const tabsAfterExisting = window.__GET_STATE__().tabIds.slice();

      // Switch back to tab-2, then open unopened 'Unopened Chat' -> inserted right of tab-2, NOT index 0
      document.querySelector('[data-tab-id="tab-2"]').click();
      await new Promise((r) => setTimeout(r, 40));
      window.__OPEN_SIDEBAR__();
      await new Promise((r) => setTimeout(r, 40));
      const recentSection2 = document.querySelector('.conv-sidebar-section-header').closest('.conv-sidebar-section');
      const unopenedRow = [...recentSection2.querySelectorAll('.conv-sidebar-item-main')].find((b) => b.textContent.includes('Unopened Chat'));
      unopenedRow.click();
      await new Promise((r) => setTimeout(r, 40));
      return {
        tabsAfterExisting,
        tabsAfterUnopened: window.__GET_STATE__().tabIds.slice(),
      };
    \`);
    assert.deepEqual(existingOrder.tabsAfterExisting, ['created-from-proj-1', 'tab-1', 'tab-2', 'tab-3']);
    assert.deepEqual(existingOrder.tabsAfterUnopened, ['created-from-proj-1', 'tab-1', 'tab-2', 'conv-unopened', 'tab-3']);

    // 4. Bind failure -> stays in error state (no false success), retry-bind reuses existing cid without duplicate startConversation!
    const bindFailRetry = await run(\`
      const startsBefore = window.__CHATTAB_TEST__.startedPayloads.length;
      window.__CHATTAB_TEST__.failBind = true;
      window.__OPEN_SIDEBAR__();
      await new Promise((r) => setTimeout(r, 40));
      document.querySelectorAll('.conv-sidebar-project--row')[0].querySelectorAll('.conv-sidebar-project-action')[1].click();
      await new Promise((r) => setTimeout(r, 80));
      const phaseErr = document.querySelector('[data-pending-project-chat]')?.getAttribute('data-pending-phase');
      const retryLabel = document.querySelector('.chat-pending-create-btn--primary')?.textContent?.trim();
      const tabIdsDuringErr = window.__GET_STATE__().tabIds.slice();
      // Click "重试绑定项目" -> rebinds existing cid without calling startConversation again
      window.__CHATTAB_TEST__.failBind = false;
      document.querySelector('.chat-pending-create-btn--primary').click();
      await new Promise((r) => setTimeout(r, 80));
      return {
        phaseErr,
        retryLabel,
        tabIdsDuringErr,
        startsDelta: window.__CHATTAB_TEST__.startedPayloads.length - startsBefore,
        tabIdsAfterRetry: window.__GET_STATE__().tabIds.slice(),
        activeConvAfterRetry: window.__GET_STATE__().conversationId,
      };
    \`);
    assert.equal(bindFailRetry.phaseErr, 'error');
    assert.equal(bindFailRetry.retryLabel, '重试绑定项目');
    assert.equal(bindFailRetry.tabIdsDuringErr.includes('created-from-proj-2'), false);
    assert.equal(bindFailRetry.startsDelta, 1, 'retry-bind must NOT create a duplicate conversation');
    assert.equal(bindFailRetry.tabIdsAfterRetry[0], 'created-from-proj-2');
    assert.equal(bindFailRetry.activeConvAfterRetry, 'created-from-proj-2');

    // 5. Async race: switching to Project p2 while creation is in-flight -> completion must NOT yank user away from p2
    const switchProjRace = await run(\`
      window.__CHATTAB_TEST__.deferStart = true;
      window.__OPEN_SIDEBAR__();
      await new Promise((r) => setTimeout(r, 40));
      document.querySelectorAll('.conv-sidebar-project--row')[0].querySelectorAll('.conv-sidebar-project-action')[1].click();
      await new Promise((r) => setTimeout(r, 40));
      // User reopens sidebar and switches to Project p2 before creation finishes
      window.__OPEN_SIDEBAR__();
      await new Promise((r) => setTimeout(r, 40));
      document.querySelectorAll('.conv-sidebar-project--row')[1].querySelectorAll('.conv-sidebar-project-action')[2].click();
      await new Promise((r) => setTimeout(r, 40));
      // Now resolve the delayed creation
      window.__CHATTAB_TEST__.pendingStartResolvers.shift()();
      await new Promise((r) => setTimeout(r, 80));
      return {
        state: window.__GET_STATE__(),
        hasProjectWsP2: Boolean(document.querySelector('[data-stub="project-workspace"][data-project-id="p2"]')),
        hasPendingPlaceholder: Boolean(document.querySelector('[data-tab-id="__pending_project_create__"]')),
      };
    \`);
    assert.equal(switchProjRace.state.selectedProjectId, 'p2', 'async completion must NOT hijack user away from Project p2');
    assert.equal(switchProjRace.hasProjectWsP2, true);
    assert.equal(switchProjRace.hasPendingPlaceholder, false);

    // 6. Open Docs workspace -> reopen sidebar -> click project MessageSquarePlus -> exits Docs cleanly and prepends new conversation at index 0
    const afterDocsToNewConv = await run(\`
      window.__OPEN_SIDEBAR__();
      await new Promise((r) => setTimeout(r, 60));
      document.querySelector('.conv-sidebar-docs .conv-sidebar-project-main').click();
      await new Promise((r) => setTimeout(r, 60));
      const onDocs = window.__GET_STATE__().docsOpen === true && Boolean(document.querySelector('[data-stub="docs-workspace"]'));
      window.__OPEN_SIDEBAR__();
      await new Promise((r) => setTimeout(r, 60));
      const row1 = document.querySelectorAll('.conv-sidebar-project--row')[0];
      row1.querySelectorAll('.conv-sidebar-project-action')[1].click();
      await new Promise((r) => setTimeout(r, 100));
      return {
        onDocs,
        state: window.__GET_STATE__(),
        hasDocsWs: Boolean(document.querySelector('[data-stub="docs-workspace"]')),
        hasProjectWs: Boolean(document.querySelector('[data-stub="project-workspace"]')),
      };
    \`);
    assert.equal(afterDocsToNewConv.onDocs, true);
    assert.equal(afterDocsToNewConv.state.docsOpen, false);
    assert.equal(afterDocsToNewConv.state.selectedProjectId, null);
    assert.equal(afterDocsToNewConv.state.tabIds[0], 'created-from-proj-4');
    assert.equal(afterDocsToNewConv.state.conversationId, 'created-from-proj-4');
    assert.equal(afterDocsToNewConv.hasDocsWs, false);
    assert.equal(afterDocsToNewConv.hasProjectWs, false);

    exitCode = 0;
  } finally {
    if (win && !win.isDestroyed()) win.destroy();
    app.exit(exitCode);
  }
});
      `,
    );

    const res = spawnSync(
      electronPath,
      [runnerPath, `--user-data-dir=${probeUserData}`],
      { cwd: root, encoding: 'utf8', timeout: 60000 },
    );
    if (res.stdout) process.stdout.write(res.stdout);
    if (res.stderr) process.stderr.write(res.stderr);
    assert.equal(res.status, 0, `Electron ChatTab entry test failed with status ${res.status}`);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
    rmSync(probeUserData, { recursive: true, force: true });
  }
});

test('ConversationSidebar drag-to-composer: project, non-project, encrypted/locked, already-referenced, invalid ID guard, and existing sidebar placement drag-and-drop', async () => {
  const electronPath = require('electron');
  const workDir = mkdtempSync(join(tmpdir(), 'flops-sidebar-drag-ref-'));
  const probeUserData = join(tmpdir(), `flops-probe-sidebar-drag-${crypto.randomUUID()}`);
  const entryPath = join(workDir, 'entry.jsx');
  const bundleDir = join(workDir, 'dist');
  const htmlPath = join(workDir, 'index.html');
  const runnerPath = join(workDir, 'probe.cjs');

  try {
    writeFileSync(
      entryPath,
      `
import React, { useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import ${JSON.stringify(join(root, 'src/app.css'))};
import ${JSON.stringify(join(root, 'src/theme-desktop.css'))};
import ConversationSidebar from ${JSON.stringify(join(root, 'src/components/ConversationSidebar.jsx'))};
import MiniSlateComposer from ${JSON.stringify(join(root, 'src/components/MiniSlateComposer.jsx'))};
import { TAB_DRAG_MIMES, tabDragSession } from ${JSON.stringify(join(root, 'src/flops-chat-ui/tabDragSession.js'))};

const PROJECTS = [
  { id: 'p1', name: 'Alpha Project' },
];
const PROJECT_FOLDERS = [
  { id: 'f1', name: 'Specs Folder' },
];
const INITIAL_HISTORY = [
  { id: 'conv-proj-1', title: '项目内加密对话', updated_at: '2026-12-15T07:00:00Z', encrypted: true, flowtask_project_id: 'p1', flowtask_folder_id: null },
  { id: 'conv-locked-1', title: '[encrypted title]', updated_at: '2026-12-15T06:50:00Z', encrypted: true, locked_reason: 'need_parent', flowtask_project_id: 'p1', flowtask_folder_id: null },
  { id: 'conv-free-1', title: '非项目对话', updated_at: '2026-12-15T06:40:00Z', encrypted: false, flowtask_project_id: null, flowtask_folder_id: null },
  { id: 'conv-already-ref', title: '已引用对话', updated_at: '2026-12-15T06:30:00Z', encrypted: true, flowtask_project_id: null, flowtask_folder_id: null },
  { id: '   ', title: '无效ID对话标题', updated_at: '2026-12-15T06:20:00Z', encrypted: false, flowtask_project_id: null, flowtask_folder_id: null },
];

const telemetry = {
  placementCalls: [],
  droppedRefs: [],
  referencedIds: new Set(['conv-already-ref']),
};
window.__DRAG_TEST__ = telemetry;
window.__TAB_DRAG_SESSION__ = tabDragSession;
window.__TAB_DRAG_MIMES__ = TAB_DRAG_MIMES;

window.fetch = async (url, init) => {
  if (String(url).endsWith('/api/flowtask/projects')) {
    return { ok: true, status: 200, json: async () => ({ projects: PROJECTS }) };
  }
  if (String(url).includes('/folders')) {
    return { ok: true, status: 200, json: async () => ({ folders: PROJECT_FOLDERS }) };
  }
  if (String(url).includes('/placement')) {
    telemetry.placementCalls.push({ url: String(url), body: JSON.parse(init?.body || '{}') });
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  }
  return { ok: true, status: 200, json: async () => ({ ok: true }) };
};

const mockCoreApi = {
  getLayoutPreferences: async () => ({ ok: true, preferences: { conv_sidebar_recent_filter: 'non-project' } }),
  setLayoutPreferences: async () => ({ ok: true }),
};

function Harness() {
  const rootRef = useRef(null);
  const searchInputRef = useRef(null);
  const composerRef = useRef(null);
  const [historyList] = useState(INITIAL_HISTORY);

  // Mirrors ChatConversationPanel.jsx handleDropTabRef -> insertConversationRef(cid, null)
  const handleDropTabRef = (refDesc) => {
    if (!refDesc || refDesc.kind !== 'conversation_full') return;
    const cid = String(refDesc.conversationId || '').trim();
    if (!cid) return;
    const alreadyReferenced = telemetry.referencedIds.has(cid);
    telemetry.droppedRefs.push({
      ...refDesc,
      alreadyReferenced,
    });
    telemetry.referencedIds.add(cid);
    const label = refDesc.title || cid;
    composerRef.current?.insertRefPill?.({
      key: \`conv_full:\${cid}\`,
      kind: 'conversation_full',
      title: label,
      mention_text: \`@\${label}\`,
      content_md: '',
      source: { conversation_id: cid, encrypted: Boolean(refDesc.encrypted) },
    });
  };

  return (
    <div style={{ display: 'flex', width: '760px', height: '520px' }}>
      <ConversationSidebar
        open={true}
        rootRef={rootRef}
        searchInputRef={searchInputRef}
        coreApi={mockCoreApi}
        session={{ server_base_url: 'https://flops.example.test', access_token: 'tok', user_id: 'u1' }}
        historyList={historyList}
        conversationList={[]}
        conversationId={null}
        onOpenConversation={() => {}}
        onDeleteConversation={() => {}}
        onRenameConversation={() => {}}
        onClose={() => {}}
        onSelectProject={() => {}}
        onSelectDocs={() => {}}
      />
      <div className="composer-pill" style={{ flex: 1, height: '140px', padding: '12px', position: 'relative' }}>
        <MiniSlateComposer
          ref={composerRef}
          placeholder="输入消息..."
          onChange={() => {}}
          onDropTabRef={handleDropTabRef}
        />
      </div>
    </div>
  );
}

createRoot(document.getElementById('root')).render(<Harness />);
      `,
    );

    await bundleHarness(entryPath, bundleDir);
    writeFileSync(
      htmlPath,
      `<!doctype html><html><head><meta charset="utf-8" /></head><body><div id="root"></div><script src="file://${join(bundleDir, 'harness.js')}"></script></body></html>`,
    );
    writeFileSync(
      runnerPath,
      `
const assert = require('node:assert/strict');
const { app, BrowserWindow } = require('electron');

app.dock?.hide();
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

app.whenReady().then(async () => {
  let win = null;
  let exitCode = 1;
  try {
    win = new BrowserWindow({
      width: 760,
      height: 560,
      show: false,
      x: -4000,
      y: -4000,
      webPreferences: { contextIsolation: false, nodeIntegration: false },
    });
    await win.loadFile(${JSON.stringify(htmlPath)});
    await wait(250);

    const run = (code) => win.webContents.executeJavaScript(\`(async () => { \${code} })()\`);

    const result = await run(\`
      function makeDT() {
        const store = new Map();
        return {
          effectAllowed: '',
          dropEffect: '',
          setData(k, v) { store.set(k, String(v)); },
          getData(k) { return store.get(k) || ''; },
          get types() { return [...store.keys()]; },
        };
      }
      function dispatchDrag(el, type, dt, coords) {
        const ev = new Event(type, { bubbles: true, cancelable: true });
        Object.defineProperty(ev, 'dataTransfer', { value: dt });
        if (coords) {
          Object.defineProperty(ev, 'clientX', { value: coords.x });
          Object.defineProperty(ev, 'clientY', { value: coords.y });
        }
        el.dispatchEvent(ev);
        return ev;
      }

      const composer = document.querySelector('.composer-slate-field') || document.querySelector('[data-slate-editor="true"]');
      const composerRect = composer.getBoundingClientRect();
      const composerCoords = { x: composerRect.left + 24, y: composerRect.top + 16 };
      // Expand Alpha Project so its folders & conversations are visible
      document.querySelector('.conv-sidebar-project--row .conv-sidebar-project-main').click();
      await new Promise((r) => setTimeout(r, 80));

      const findConvItem = (label) =>
        [...document.querySelectorAll('.conv-sidebar-item')].find((el) =>
          el.querySelector('.conv-sidebar-item-title')?.textContent?.includes(label),
        );

      // 1. Drag non-project conversation (initiated from inner main button!) into real MiniSlateComposer
      const freeItem = findConvItem('非项目对话');
      const freeBtn = freeItem.querySelector('.conv-sidebar-item-main');
      const dt1 = makeDT();
      dispatchDrag(freeBtn, 'dragstart', dt1);
      const snap1 = window.__TAB_DRAG_SESSION__.getSnapshot();
      dispatchDrag(composer, 'dragover', dt1, composerCoords);
      await new Promise((r) => setTimeout(r, 20));
      const composerActiveDuringDrag = Boolean(
        window.__TAB_DRAG_SESSION__.getSnapshot()?.activeComposerId ||
        document.querySelector('.composer-drop-caret'),
      );
      dispatchDrag(composer, 'drop', dt1, composerCoords);
      dispatchDrag(freeBtn, 'dragend', dt1);

      // 2. Drag project encrypted conversation into real MiniSlateComposer
      const projItem = findConvItem('项目内加密对话');
      const dt2 = makeDT();
      dispatchDrag(projItem, 'dragstart', dt2);
      dispatchDrag(composer, 'dragover', dt2, composerCoords);
      dispatchDrag(composer, 'drop', dt2, composerCoords);
      dispatchDrag(projItem, 'dragend', dt2);

      // 3. Drag locked encrypted child conversation into real MiniSlateComposer (must preserve real ID and empty title, not sentinel)
      const lockedItem = findConvItem('子对话 · 待解锁');
      const dt3 = makeDT();
      dispatchDrag(lockedItem, 'dragstart', dt3);
      dispatchDrag(composer, 'dragover', dt3, composerCoords);
      dispatchDrag(composer, 'drop', dt3, composerCoords);
      dispatchDrag(lockedItem, 'dragend', dt3);

      // 4. Drag already-referenced conversation into real MiniSlateComposer
      const alreadyItem = findConvItem('已引用对话');
      const dt4 = makeDT();
      dispatchDrag(alreadyItem, 'dragstart', dt4);
      dispatchDrag(composer, 'dragover', dt4, composerCoords);
      dispatchDrag(composer, 'drop', dt4, composerCoords);
      dispatchDrag(alreadyItem, 'dragend', dt4);
      await new Promise((r) => setTimeout(r, 40));
      const renderedRefPillTitles = [...document.querySelectorAll('.ref-chip--composer .ref-chip__title')].map((el) => el.textContent);

      // 5. Invalid/blank ID conversation: must NOT be draggable (row or button) and must NOT start tabDragSession or spoof title
      const invalidItem = findConvItem('无效ID对话标题');
      const invalidDraggable = invalidItem.getAttribute('draggable');
      const invalidBtnDraggable = invalidItem.querySelector('.conv-sidebar-item-main')?.getAttribute('draggable') ?? null;
      const dtBad = makeDT();
      dispatchDrag(invalidItem, 'dragstart', dtBad);
      const badSnap = window.__TAB_DRAG_SESSION__.getSnapshot();
      dispatchDrag(composer, 'drop', dtBad, composerCoords);

      // 6. Existing sidebar internal drag-and-drop: drag non-project conv onto Project row -> placement POST, session cleared
      const dtPlaceProj = makeDT();
      const projRow = document.querySelector('.conv-sidebar-project--row');
      dispatchDrag(freeItem, 'dragstart', dtPlaceProj);
      dispatchDrag(projRow, 'dragover', dtPlaceProj);
      dispatchDrag(projRow, 'drop', dtPlaceProj);
      dispatchDrag(freeItem, 'dragend', dtPlaceProj);
      await new Promise((r) => setTimeout(r, 60));
      const snapAfterPlaceProj = window.__TAB_DRAG_SESSION__.getSnapshot();

      // 7. Existing sidebar internal drag-and-drop: drag conv onto Folder row -> placement POST with folder_id
      const dtPlaceFolder = makeDT();
      const folderRow = document.querySelector('.conv-sidebar-folder');
      const freeItemInProj = findConvItem('非项目对话');
      dispatchDrag(freeItemInProj, 'dragstart', dtPlaceFolder);
      dispatchDrag(folderRow, 'dragover', dtPlaceFolder);
      dispatchDrag(folderRow, 'drop', dtPlaceFolder);
      dispatchDrag(freeItemInProj, 'dragend', dtPlaceFolder);
      await new Promise((r) => setTimeout(r, 60));
      const snapAfterPlaceFolder = window.__TAB_DRAG_SESSION__.getSnapshot();

      // 8. Drag project conv back to Recent section -> placement null/null, immediately appears under "非项目"
      const dtUnplace = makeDT();
      const recentSection = document.querySelector('.conv-sidebar-section-header').closest('.conv-sidebar-section');
      const projItem2 = findConvItem('项目内加密对话');
      dispatchDrag(projItem2, 'dragstart', dtUnplace);
      dispatchDrag(recentSection, 'dragover', dtUnplace);
      dispatchDrag(recentSection, 'drop', dtUnplace);
      dispatchDrag(projItem2, 'dragend', dtUnplace);
      await new Promise((r) => setTimeout(r, 60));
      const recentTitlesAfterUnplace = [...recentSection.querySelectorAll('.conv-sidebar-item-title')].map((el) => el.textContent);

      return {
        dt1Effect: dt1.effectAllowed,
        dt1DropEffect: dt1.dropEffect,
        dt1TabMime: dt1.getData(window.__TAB_DRAG_MIMES__.CONVERSATION),
        dt1SidebarMime: dt1.getData('application/x-flops-conversation-id'),
        snap1Ref: snap1?.refDescriptor,
        composerActiveDuringDrag,
        renderedRefPillTitles,
        droppedRefs: window.__DRAG_TEST__.droppedRefs,
        invalidDraggable,
        invalidBtnDraggable,
        badSnap,
        placementCalls: window.__DRAG_TEST__.placementCalls,
        snapAfterPlaceProj,
        snapAfterPlaceFolder,
        recentTitlesAfterUnplace,
      };
    \`);

    assert.equal(result.dt1Effect, 'copyMove');
    assert.equal(result.dt1DropEffect, 'copy');
    assert.equal(result.dt1TabMime, 'conv-free-1');
    assert.equal(result.dt1SidebarMime, 'conv-free-1');
    assert.deepEqual(result.snap1Ref, {
      kind: 'conversation_full',
      conversationId: 'conv-free-1',
      title: '非项目对话',
      encrypted: false,
    });
    assert.equal(result.composerActiveDuringDrag, true);
    assert.deepEqual(result.renderedRefPillTitles, ['对话：非项目对话', '项目内加密对话', 'conv-locked-1', '已引用对话']);
    assert.deepEqual(result.droppedRefs, [
      { kind: 'conversation_full', conversationId: 'conv-free-1', title: '非项目对话', encrypted: false, alreadyReferenced: false },
      { kind: 'conversation_full', conversationId: 'conv-proj-1', title: '项目内加密对话', encrypted: true, alreadyReferenced: false },
      { kind: 'conversation_full', conversationId: 'conv-locked-1', title: '', encrypted: true, alreadyReferenced: false },
      { kind: 'conversation_full', conversationId: 'conv-already-ref', title: '已引用对话', encrypted: true, alreadyReferenced: true },
    ]);
    assert.equal(result.invalidDraggable, null);
    assert.equal(result.invalidBtnDraggable, null);
    assert.equal(result.badSnap, null);
    assert.equal(result.snapAfterPlaceProj, null);
    assert.equal(result.snapAfterPlaceFolder, null);
    assert.deepEqual(result.placementCalls, [
      { url: 'https://flops.example.test/api/conversations/conv-free-1/placement', body: { flowtask_project_id: 'p1', flowtask_folder_id: null } },
      { url: 'https://flops.example.test/api/conversations/conv-free-1/placement', body: { flowtask_project_id: 'p1', flowtask_folder_id: 'f1' } },
      { url: 'https://flops.example.test/api/conversations/conv-proj-1/placement', body: { flowtask_project_id: null, flowtask_folder_id: null } },
    ]);
    assert.equal(result.recentTitlesAfterUnplace.includes('项目内加密对话'), true);

    exitCode = 0;
  } finally {
    if (win && !win.isDestroyed()) win.destroy();
    app.exit(exitCode);
  }
});
      `,
    );

    const res = spawnSync(
      electronPath,
      [runnerPath, `--user-data-dir=${probeUserData}`],
      { cwd: root, encoding: 'utf8', timeout: 60000 },
    );
    if (res.stdout) process.stdout.write(res.stdout);
    if (res.stderr) process.stderr.write(res.stderr);
    assert.equal(res.status, 0, `Electron sidebar drag-to-composer test failed with status ${res.status}`);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
    rmSync(probeUserData, { recursive: true, force: true });
  }
});

test('Real ChatTab + ConversationSidebar Electron: Cmd/Ctrl+F three-state toggle, editor Find priority, and Tab/Shift+Tab navigation with modal/IME/control guards', async () => {
  const electronPath = require('electron');
  const workDir = mkdtempSync(join(tmpdir(), 'flops-sidebar-find-tab-'));
  const probeUserData = join(tmpdir(), `flops-probe-sidebar-find-tab-${crypto.randomUUID()}`);
  const entryPath = join(workDir, 'entry.jsx');
  const bundleDir = join(workDir, 'dist');
  const htmlPath = join(workDir, 'index.html');
  const runnerPath = join(workDir, 'probe.cjs');
  const stubDir = join(workDir, 'stubs');

  try {
    mkdirSync(stubDir, { recursive: true });
    writeFileSync(
      join(stubDir, 'ChatConversationPanel.jsx'),
      `import React from 'react';
export default function ChatConversationPanelStub({ conversationId }) {
  return (
    <div data-testid="panel-stub" data-conv-id={conversationId || ''}>
      <textarea id="stub-composer" />
      <div className="cm-editor">
        <div
          id="stub-cm-content"
          className="cm-content"
          tabIndex={0}
          onKeyDown={(e) => {
            if (e.key.toLowerCase() === 'f' && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              window.__CM_FIND_COUNT__ = (window.__CM_FIND_COUNT__ || 0) + 1;
            }
          }}
        >
          code
        </div>
      </div>
    </div>
  );
}
`,
    );
    writeFileSync(join(stubDir, 'ProjectWorkspace.jsx'), `import React from 'react'; export default function Stub() { return null; }`);
    writeFileSync(join(stubDir, 'ProjectChatDock.jsx'), `import React from 'react'; export default function Stub() { return null; }`);
    writeFileSync(join(stubDir, 'DocsWorkspace.jsx'), `import React from 'react'; export default function Stub() { return null; }`);

    writeFileSync(
      entryPath,
      `
import React, { useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import ${JSON.stringify(join(root, 'src/app.css'))};
import ${JSON.stringify(join(root, 'src/theme-desktop.css'))};
import ChatTab from ${JSON.stringify(join(root, 'src/components/ChatTab.jsx'))};

window.__CM_FIND_COUNT__ = 0;

const PROJECTS = [{ id: 'p1', name: 'Alpha Project' }];
const HISTORY = [
  { id: 'c1', title: 'Beta One', updated_at: '2026-12-15T07:00:00Z', flowtask_project_id: null, flowtask_folder_id: null },
  { id: 'c2', title: 'Beta Two', updated_at: '2026-12-15T06:50:00Z', flowtask_project_id: null, flowtask_folder_id: null },
  { id: 'c3', title: 'Gamma Three', updated_at: '2026-12-15T06:40:00Z', flowtask_project_id: null, flowtask_folder_id: null },
];

window.fetch = async (url) => {
  if (String(url).endsWith('/api/flowtask/projects')) {
    return { ok: true, status: 200, json: async () => ({ projects: PROJECTS }) };
  }
  if (String(url).includes('/folders')) {
    return { ok: true, status: 200, json: async () => ({ folders: [{ id: 'f1', name: 'Sub Folder' }] }) };
  }
  return { ok: true, status: 200, json: async () => ({ ok: true }) };
};

const mockCoreApi = {
  platform: ${JSON.stringify(process.platform === 'darwin' ? 'darwin' : 'win32')},
  getLayoutPreferences: async () => ({ ok: true, preferences: { conv_sidebar_recent_filter: 'non-project' } }),
  setLayoutPreferences: async () => ({ ok: true }),
  browser: {
    claimSidebarFocus: async () => ({ ok: true, reclaimedFromWebView: false }),
    restoreSidebarFocus: async () => ({ ok: true, restored: false }),
    clearSidebarFocus: async () => ({ ok: true }),
  },
};

function Harness() {
  const [historyDropdownOpen, setHistoryDropdownOpen] = useState(false);
  const [conversationId, setConversationId] = useState('c1');
  const historyDropdownRef = useRef(null);
  window.__GET_SIDEBAR_OPEN__ = () => historyDropdownOpen;

  return (
    <ChatTab
      hidden={false}
      coreApi={mockCoreApi}
      session={{ server_base_url: 'https://flops.example.test', access_token: 'tok', user_id: 'u1' }}
      conversationId={conversationId}
      conversationList={[{ id: 'c1', title: 'Beta One' }]}
      historyList={HISTORY}
      historyDropdownOpen={historyDropdownOpen}
      setHistoryDropdownOpen={setHistoryDropdownOpen}
      historyDropdownRef={historyDropdownRef}
      openOrSelectConversation={(id) => setConversationId(id)}
      createNewConversation={() => {}}
      deleteConversation={() => {}}
      renameConversation={() => {}}
      closeConversationTab={() => {}}
      reorderConversationTabs={() => {}}
      toggleConversationTabCollapsed={() => {}}
      selectedProject={null}
      setSelectedProject={() => {}}
      docsOpen={false}
      setDocsOpen={() => {}}
      projectSubTab="overview"
      setProjectSubTab={() => {}}
      onClearWorkspace={() => {}}
      activeTab="chat"
    />
  );
}

createRoot(document.getElementById('root')).render(<Harness />);
      `,
    );

    const webpack = require('webpack');
    const baseWebpackConfig = require(join(root, 'config/webpack.config.js'));
    await new Promise((resolvePromise, rejectPromise) => {
      const compiler = webpack({
        ...baseWebpackConfig,
        mode: 'development',
        devtool: false,
        entry: { harness: entryPath },
        output: { path: bundleDir, filename: '[name].js' },
        plugins: [
          new webpack.NormalModuleReplacementPlugin(/^\.\/ChatConversationPanel\.jsx$/, join(stubDir, 'ChatConversationPanel.jsx')),
          new webpack.NormalModuleReplacementPlugin(/^\.\/ProjectWorkspace\.jsx$/, join(stubDir, 'ProjectWorkspace.jsx')),
          new webpack.NormalModuleReplacementPlugin(/^\.\/ProjectChatDock\.jsx$/, join(stubDir, 'ProjectChatDock.jsx')),
          new webpack.NormalModuleReplacementPlugin(/^\.\/DocsWorkspace\.jsx$/, join(stubDir, 'DocsWorkspace.jsx')),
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
      `<!doctype html><html><head><meta charset="utf-8" /></head><body><div id="root"></div><script src="file://${join(bundleDir, 'harness.js')}"></script></body></html>`,
    );

    const isDarwin = process.platform === 'darwin';
    const findMod = isDarwin ? 'meta' : 'control';

    writeFileSync(
      runnerPath,
      `
const assert = require('node:assert/strict');
const { app, BrowserWindow } = require('electron');

app.dock?.hide();
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

app.whenReady().then(async () => {
  let win = null;
  let exitCode = 1;
  try {
    win = new BrowserWindow({
      width: 960,
      height: 620,
      show: false,
      x: -4000,
      y: -4000,
      webPreferences: { contextIsolation: false, nodeIntegration: false },
    });
    await win.loadFile(${JSON.stringify(htmlPath)});
    await wait(300);
    win.webContents.focus();
    await wait(50);

    const run = (code) => win.webContents.executeJavaScript(\`(async () => { \${code} })()\`);
    const sendKey = async (keyCode, modifiers = []) => {
      win.webContents.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
      await wait(15);
      win.webContents.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
      await wait(50);
    };
    const typeText = async (text) => {
      for (const ch of text) {
        win.webContents.sendInputEvent({ type: 'keyDown', keyCode: ch });
        win.webContents.sendInputEvent({ type: 'char', keyCode: ch });
        win.webContents.sendInputEvent({ type: 'keyUp', keyCode: ch });
        await wait(15);
      }
      await wait(50);
    };
    const snapshot = () => run(\`
      const hl = document.querySelector('[data-kb-highlight]');
      const active = document.activeElement;
      return {
        open: !!window.__GET_SIDEBAR_OPEN__(),
        activeId: active?.id || '',
        activeClass: active?.className || '',
        activeTag: active?.tagName || '',
        searchValue: document.querySelector('.conv-sidebar-search-input')?.value || '',
        searchCueSeq: document.querySelector('.conv-sidebar-search')?.dataset?.focusCueSeq || '',
        searchCueActive: !!document.querySelector('.conv-sidebar-search')?.classList?.contains('shortcut-focus-cue--active'),
        portalCount: document.querySelectorAll('.shortcut-focus-cue-portal').length,
        highlightedText: hl?.textContent?.trim() || null,
        projectExpanded: document.querySelector('.conv-sidebar-project--row .conv-sidebar-project-main')?.getAttribute('aria-expanded') || null,
        cmFindCount: window.__CM_FIND_COUNT__,
      };
    \`);

    // 1. Focus composer -> Cmd/Ctrl+F opens sidebar and focuses search input (+ plays shared inward focus cue)
    await run('document.getElementById("stub-composer").focus()');
    await sendKey('F', [${JSON.stringify(findMod)}]);
    let st = await snapshot();
    assert.equal(st.open, true, 'Cmd/Ctrl+F from closed opens sidebar');
    assert.match(st.activeClass, /conv-sidebar-search-input/, 'search input must be focused');
    assert.equal(st.searchCueSeq, '1', 'Cmd/Ctrl+F opening sidebar must trigger shared focus cue once after real focus lands');

    // 2. Browse mode Tab / Shift+Tab navigation:
    //    Tab 1: moves from search input -> item 0 (文档) with focus in conv-sidebar-body
    await sendKey('Tab');
    st = await snapshot();
    assert.match(st.activeClass, /conv-sidebar-body/, 'Tab from search in browse mode focuses sidebar body');
    assert.match(st.highlightedText || '', /Docs/, 'Tab 1 highlights 1st item (Docs)');

    //    Tab 2: highlights Project row (Alpha Project)
    await sendKey('Tab');
    st = await snapshot();
    assert.match(st.highlightedText || '', /Alpha Project/, 'Tab 2 highlights Project row');
    assert.equal(st.projectExpanded, 'false');

    //    Tab 3: moves to next item (Beta One) WITHOUT expanding Alpha Project!
    await sendKey('Tab');
    st = await snapshot();
    assert.match(st.highlightedText || '', /Beta One/, 'Tab on Project row must move to next item instead of toggling expand');
    assert.equal(st.projectExpanded, 'false', 'Project row must remain collapsed when pressing Tab');

    //    Shift+Tab walks back: Beta One -> Alpha Project -> 文档 -> search input
    await sendKey('Tab', ['shift']);
    st = await snapshot();
    assert.match(st.highlightedText || '', /Alpha Project/, 'Shift+Tab moves to previous item');
    await sendKey('Tab', ['shift']);
    st = await snapshot();
    assert.match(st.highlightedText || '', /Docs/, 'Shift+Tab moves to 1st item');
    await sendKey('Tab', ['shift']);
    st = await snapshot();
    assert.equal(st.highlightedText, null, 'Shift+Tab from 1st item in browse mode returns to search');
    assert.match(st.activeClass, /conv-sidebar-search-input/, 'focus returns to search input');

    //    Extra Shift+Tab at top stays in search input (does not leak focus outside sidebar)
    await sendKey('Tab', ['shift']);
    st = await snapshot();
    assert.match(st.activeClass, /conv-sidebar-search-input/, 'Shift+Tab at top keeps focus in search input');

    // 3. Cmd/Ctrl+F three-state check with Tab focus shift:
    //    Move focus to body via Tab -> Cmd/Ctrl+F must NOT close, must refocus search input!
    await sendKey('Tab');
    st = await snapshot();
    assert.match(st.activeClass, /conv-sidebar-body/);
    await sendKey('F', [${JSON.stringify(findMod)}]);
    st = await snapshot();
    assert.equal(st.open, true, 'Cmd/Ctrl+F while focus is on sidebar body must NOT close sidebar');
    assert.match(st.activeClass, /conv-sidebar-search-input/, 'Cmd/Ctrl+F must refocus sidebar search input');
    assert.equal(st.searchCueSeq, '2', 'Cmd/Ctrl+F refocusing sidebar search must re-trigger shared focus cue');

    //    Now search input IS focused (empty text) -> Cmd/Ctrl+F closes sidebar & restores focus to composer (NO cue on close!)
    await sendKey('F', [${JSON.stringify(findMod)}]);
    st = await snapshot();
    assert.equal(st.open, false, 'Cmd/Ctrl+F while focused in empty search input must close sidebar');
    assert.equal(st.activeId, 'stub-composer', 'closing via Cmd/Ctrl+F restores focus to composer');
    assert.equal(st.searchCueSeq, '2', 'closing sidebar via Cmd/Ctrl+F must NOT trigger focus cue');
    assert.equal(st.portalCount, 0, 'closing sidebar must immediately clean up any focus cue portal');

    // 4. Search mode Tab / Shift+Tab + non-empty Cmd/Ctrl+F close + IME guard
    await sendKey('F', [${JSON.stringify(findMod)}]);
    await typeText('Beta');
    st = await snapshot();
    assert.equal(st.searchValue, 'Beta');
    assert.match(st.highlightedText || '', /Beta One/, 'search auto-highlights 1st match');
    assert.match(st.activeClass, /conv-sidebar-search-input/);

    //    Tab steps to 2nd match keeping focus in search input; Shift+Tab steps back to 1st match
    await sendKey('Tab');
    st = await snapshot();
    assert.match(st.highlightedText || '', /Beta Two/, 'Tab in search mode highlights 2nd result');
    assert.match(st.activeClass, /conv-sidebar-search-input/, 'focus stays in search input during search Tab nav');
    await sendKey('Tab', ['shift']);
    st = await snapshot();
    assert.match(st.highlightedText || '', /Beta One/, 'Shift+Tab in search mode returns to 1st result');
    assert.match(st.activeClass, /conv-sidebar-search-input/);

    //    IME composition blocks Tab from stepping (real browser compositionstart bubbles to React root)
    await run('document.querySelector(".conv-sidebar-search-input").dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }))');
    await sendKey('Tab');
    st = await snapshot();
    assert.match(st.highlightedText || '', /Beta One/, 'Tab during IME composition must not move highlight');
    await run('document.querySelector(".conv-sidebar-search-input").dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }))');
    await run('document.querySelector(".conv-sidebar-search-input").focus()');

    //    Alt+Tab / Ctrl+Tab / Meta+Tab must not move highlight
    await run(\`
      const el = document.querySelector('.conv-sidebar-search-input');
      for (const mod of [{ altKey: true }, { ctrlKey: true }, { metaKey: true }]) {
        el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true, ...mod }));
      }
    \`);
    st = await snapshot();
    assert.match(st.highlightedText || '', /Beta One/, 'modified Tab must not move highlight');

    //    Cmd/Ctrl+F while focused in NON-EMPTY search input closes sidebar regardless of text
    await sendKey('F', [${JSON.stringify(findMod)}]);
    st = await snapshot();
    assert.equal(st.open, false, 'Cmd/Ctrl+F while focused in non-empty search input must close sidebar');
    assert.equal(st.activeId, 'stub-composer');

    // 5. Sub-control native Tab & ProjectFolderModal native Tab + CodeMirror editor Find priority
    await sendKey('F', [${JSON.stringify(findMod)}]);
    const radioTabPrevented = await run(\`
      const radio = document.querySelector('.conv-sidebar-recent-filter-btn');
      radio.focus();
      const ev = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
      radio.dispatchEvent(ev);
      return ev.defaultPrevented;
    \`);
    assert.equal(radioTabPrevented, false, 'native Tab on sidebar sub-control (filter radio) must NOT be prevented');

    //    Open ProjectFolderModal and verify Tab inside folder naming input moves natively (not intercepted by sidebar)
    await run('document.querySelector(".conv-sidebar-project-action[aria-label*=文件夹]").click()');
    await wait(120);
    const modalInputFocused = await run(\`
      const modal = document.querySelector('[aria-modal="true"]');
      const input = modal?.querySelector('input');
      return Boolean(input && document.activeElement === input);
    \`);
    assert.equal(modalInputFocused, true, 'ProjectFolderModal input must receive focus');
    await sendKey('Tab');
    const activeInModalAfterTab = await run(\`
      const modal = document.querySelector('[aria-modal="true"]');
      const input = modal?.querySelector('input');
      return Boolean(modal && modal.contains(document.activeElement) && document.activeElement !== input);
    \`);
    assert.equal(activeInModalAfterTab, true, 'Tab inside ProjectFolderModal must advance natively to modal controls');
    //    Cmd/Ctrl+F while ProjectFolderModal is open must NOT close sidebar
    await sendKey('F', [${JSON.stringify(findMod)}]);
    st = await snapshot();
    assert.equal(st.open, true, 'Cmd/Ctrl+F must yield while ProjectFolderModal is open');
    //    Close modal via Escape
    await sendKey('Escape');
    await wait(60);

    //    Focus CodeMirror editor while sidebar is open -> Cmd/Ctrl+F goes to code editor, NOT sidebar!
    await run('document.getElementById("stub-cm-content").focus()');
    await sendKey('F', [${JSON.stringify(findMod)}]);
    st = await snapshot();
    assert.equal(st.cmFindCount, 1, 'code editor Find must take priority while sidebar is open');
    assert.equal(st.open, true, 'code editor Find must not close open sidebar');
    assert.equal(st.activeId, 'stub-cm-content', 'code editor must retain focus');

    exitCode = 0;
  } finally {
    if (win && !win.isDestroyed()) win.destroy();
    app.exit(exitCode);
  }
});
      `,
    );

    const res = spawnSync(
      electronPath,
      [runnerPath, `--user-data-dir=${probeUserData}`],
      { cwd: root, encoding: 'utf8', timeout: 60000 },
    );
    if (res.stdout) process.stdout.write(res.stdout);
    if (res.stderr) process.stderr.write(res.stderr);
    assert.equal(res.status, 0, `Electron ChatTab Find+Tab test failed with status ${res.status}`);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
    rmSync(probeUserData, { recursive: true, force: true });
  }
});

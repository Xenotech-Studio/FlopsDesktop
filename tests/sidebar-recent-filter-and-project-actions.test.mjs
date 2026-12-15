import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
  assert.deepEqual(missingKeyRes, { ok: false, error: MISSING_KUSER_ERROR });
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

window.fetch = async (url) => {
  telemetry.fetchUrls.push(String(url));
  if (String(url).endsWith('/api/flowtask/projects')) {
    return { ok: true, status: 200, json: async () => ({ projects: PROJECTS }) };
  }
  if (String(url).includes('/folders')) {
    return { ok: true, status: 200, json: async () => ({ folders: [] }) };
  }
  return { ok: true, status: 200, json: async () => ({ ok: true }) };
};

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
      const projectCounts = [...document.querySelectorAll('.conv-sidebar-project--row .conv-sidebar-project-count')].map((el) => el.textContent);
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

    // 7. Project row click expands/collapses, hover/focus-within swaps count for + and ExternalLink without bubbling
    const projActions = await run(\`
      const row = document.querySelectorAll('.conv-sidebar-project--row')[0];
      const mainBtn = row.querySelector('.conv-sidebar-project-main');
      const [createBtn, openPageBtn] = [...row.querySelectorAll('.conv-sidebar-project-action')];
      const createIconSvg = createBtn.querySelector('svg');
      const openPageIconSvg = openPageBtn.querySelector('svg');
      const createRect = createBtn.getBoundingClientRect();
      const openPageRect = openPageBtn.getBoundingClientRect();
      const iconMeta = {
        createIsMessageSquarePlus: Boolean(createIconSvg?.classList.contains('lucide-message-square-plus')),
        openIsExternalLink: Boolean(openPageIconSvg?.classList.contains('lucide-external-link')),
        createTitle: createBtn.getAttribute('title'),
        createAriaLabel: createBtn.getAttribute('aria-label'),
        openTitle: openPageBtn.getAttribute('title'),
        sameButtonBox:
          Math.abs(createRect.width - openPageRect.width) <= 0.5 &&
          Math.abs(createRect.height - openPageRect.height) <= 0.5 &&
          Math.abs(createRect.top - openPageRect.top) <= 0.5,
      };

      mainBtn.click();
      await new Promise((r) => setTimeout(r, 40));
      const afterExpand = mainBtn.getAttribute('aria-expanded');
      const selectedAfterRowClick = window.__SIDEBAR_TEST__.selectedProjects.slice();

      createBtn.focus();
      await new Promise((r) => setTimeout(r, 150));
      const focusedActionsOpacity = getComputedStyle(row.querySelector('.conv-sidebar-project-actions')).opacity;
      const focusedCountOpacity = getComputedStyle(row.querySelector('.conv-sidebar-project-count')).opacity;

      createBtn.click();
      await new Promise((r) => setTimeout(r, 80));
      const expandedAfterCreate = mainBtn.getAttribute('aria-expanded');

      openPageBtn.click();
      await new Promise((r) => setTimeout(r, 40));
      const expandedAfterOpenPage = mainBtn.getAttribute('aria-expanded');

      mainBtn.click();
      await new Promise((r) => setTimeout(r, 40));
      return {
        afterExpand,
        selectedAfterRowClick,
        focusedActionsOpacity,
        focusedCountOpacity,
        expandedAfterCreate,
        expandedAfterOpenPage,
        afterCollapse: mainBtn.getAttribute('aria-expanded'),
        iconMeta,
        boundPayloads: window.__SIDEBAR_TEST__.boundPayloads,
        openedConvs: window.__SIDEBAR_TEST__.openedConvs,
        selectedProjects: window.__SIDEBAR_TEST__.selectedProjects,
      };
    \`);
    assert.equal(projActions.afterExpand, 'true');
    assert.deepEqual(projActions.selectedAfterRowClick, []);
    assert.equal(projActions.focusedActionsOpacity, '1');
    assert.equal(projActions.focusedCountOpacity, '0');
    assert.equal(projActions.expandedAfterCreate, 'true');
    assert.equal(projActions.expandedAfterOpenPage, 'true');
    assert.equal(projActions.afterCollapse, 'false');
    assert.equal(projActions.iconMeta.createIsMessageSquarePlus, true);
    assert.equal(projActions.iconMeta.openIsExternalLink, true);
    assert.equal(projActions.iconMeta.createTitle, '在该项目下新建对话');
    assert.match(projActions.iconMeta.createAriaLabel, /新建对话/);
    assert.equal(projActions.iconMeta.openTitle, '打开项目页面');
    assert.equal(projActions.iconMeta.sameButtonBox, true);
    assert.deepEqual(projActions.boundPayloads, [{ conversation_id: 'created-conv-1', flowtask_project_id: 'p1' }]);
    assert.equal(projActions.openedConvs[0].id, 'created-conv-1');
    assert.deepEqual(projActions.selectedProjects, ['p1']);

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
  { id: 'conv-existing', title: 'Existing Chat', updated_at: '2026-12-15T06:00:00Z', flowtask_project_id: null, flowtask_folder_id: null },
  { id: 'conv-in-p1', title: 'Alpha Chat', updated_at: '2026-12-15T05:00:00Z', flowtask_project_id: 'p1', flowtask_folder_id: null },
];

const telemetry = { boundPayloads: [], startedPayloads: [] };
window.__CHATTAB_TEST__ = telemetry;
window.localStorage.setItem('flowuser_kUser', 'dGVzdC1rLXVzZXI=');

window.fetch = async (url) => {
  if (String(url).endsWith('/api/flowtask/projects')) {
    return { ok: true, status: 200, json: async () => ({ projects: PROJECTS }) };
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
    return {
      conversation: {
        id: 'created-from-proj-' + seq,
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
  const historyDropdownRef = useRef(null);
  const tabContextMenuRef = useRef(null);
  const modelMenuRef = useRef(null);
  const agentMenuRef = useRef(null);
  const [historyDropdownOpen, setHistoryDropdownOpen] = useState(true);
  const [selectedProject, setSelectedProject] = useState(PROJECTS[0]);
  const [projectSubTab, setProjectSubTab] = useState('chat');
  const [docsOpen, setDocsOpen] = useState(false);
  const [conversationList, setConversationList] = useState([{ id: 'conv-existing', title: 'Existing Chat' }]);
  const [conversationId, setConversationId] = useState('conv-existing');
  const [tabContextMenu, setTabContextMenu] = useState(null);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const [agentMenuOpen, setAgentMenuOpen] = useState(false);

  // Mirrors index.js openOrSelectConversation verbatim (clears historyDropdownOpen + docsOpen, NOT selectedProject)
  const openOrSelectConversation = useCallback((id, seed = null) => {
    if (!id) return;
    setHistoryDropdownOpen(false);
    setDocsOpen(false);
    setConversationId(id);
    setConversationList((prev) => {
      if (prev.some((c) => c.id === id)) return prev;
      return [{ id, title: seed?.title || '新对话', updated_at: seed?.updated_at || '' }, ...prev];
    });
  }, []);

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

    // 2. Click project "新建对话" (MessageSquarePlus) while on Project Page -> exits project workspace and enters new conversation directly
    const afterCreateInProj = await run(\`
      const row = document.querySelectorAll('.conv-sidebar-project--row')[0];
      const createBtn = row.querySelectorAll('.conv-sidebar-project-action')[0];
      createBtn.click();
      await new Promise((r) => setTimeout(r, 100));
      const activePanel = document.querySelector('[data-stub="chat-panel"][data-active="true"]');
      return {
        state: window.__GET_STATE__(),
        hasProjectWs: Boolean(document.querySelector('[data-stub="project-workspace"]')),
        hasConvBar: Boolean(document.querySelector('.conversation-bar')),
        activePanelConvId: activePanel?.getAttribute('data-conv-id') || null,
        boundPayloads: window.__CHATTAB_TEST__.boundPayloads,
      };
    \`);
    assert.equal(afterCreateInProj.state.selectedProjectId, null, 'must exit project workspace after creating project conversation');
    assert.equal(afterCreateInProj.state.historyDropdownOpen, false);
    assert.equal(afterCreateInProj.state.conversationId, 'created-from-proj-1');
    assert.equal(afterCreateInProj.hasProjectWs, false);
    assert.equal(afterCreateInProj.hasConvBar, true);
    assert.equal(afterCreateInProj.activePanelConvId, 'created-from-proj-1');
    assert.deepEqual(afterCreateInProj.boundPayloads, [{ conversation_id: 'created-from-proj-1', flowtask_project_id: 'p1' }]);

    // 3. Open Project Page (p2) via ExternalLink, reopen sidebar, click an existing conversation -> exits project workspace and opens that conversation
    const afterOpenExistingFromProj = await run(\`
      window.__OPEN_SIDEBAR__();
      await new Promise((r) => setTimeout(r, 60));
      const row2 = document.querySelectorAll('.conv-sidebar-project--row')[1];
      row2.querySelectorAll('.conv-sidebar-project-action')[1].click();
      await new Promise((r) => setTimeout(r, 60));
      const onP2 = window.__GET_STATE__().selectedProjectId === 'p2' && Boolean(document.querySelector('[data-stub="project-workspace"][data-project-id="p2"]'));
      window.__OPEN_SIDEBAR__();
      await new Promise((r) => setTimeout(r, 60));
      const recentSection = document.querySelector('.conv-sidebar-section-header').closest('.conv-sidebar-section');
      recentSection.querySelector('.conv-sidebar-item-main').click();
      await new Promise((r) => setTimeout(r, 60));
      return {
        onP2,
        state: window.__GET_STATE__(),
        hasProjectWs: Boolean(document.querySelector('[data-stub="project-workspace"]')),
      };
    \`);
    assert.equal(afterOpenExistingFromProj.onP2, true);
    assert.equal(afterOpenExistingFromProj.state.selectedProjectId, null);
    assert.equal(afterOpenExistingFromProj.state.conversationId, 'conv-existing');
    assert.equal(afterOpenExistingFromProj.hasProjectWs, false);

    // 4. Open Docs workspace -> reopen sidebar -> click project "新建对话" -> exits Docs workspace cleanly and opens new conversation
    const afterDocsToNewConv = await run(\`
      window.__OPEN_SIDEBAR__();
      await new Promise((r) => setTimeout(r, 60));
      document.querySelector('.conv-sidebar-docs .conv-sidebar-project-main').click();
      await new Promise((r) => setTimeout(r, 60));
      const onDocs = window.__GET_STATE__().docsOpen === true && Boolean(document.querySelector('[data-stub="docs-workspace"]'));
      window.__OPEN_SIDEBAR__();
      await new Promise((r) => setTimeout(r, 60));
      const row1 = document.querySelectorAll('.conv-sidebar-project--row')[0];
      row1.querySelectorAll('.conv-sidebar-project-action')[0].click();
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
    assert.equal(afterDocsToNewConv.state.conversationId, 'created-from-proj-2');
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

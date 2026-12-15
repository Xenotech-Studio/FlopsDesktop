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
  MISSING_KUSER_ERROR,
  RECENT_FILTER_ALL,
  RECENT_FILTER_NON_PROJECT,
  createProjectConversation,
  filterRecentConversations,
  isNonProjectConversation,
  normalizeRecentFilter,
  paginateRecentConversations,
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

  assert.equal(normalizeRecentFilter('non-project'), RECENT_FILTER_NON_PROJECT);
  assert.equal(normalizeRecentFilter('all'), RECENT_FILTER_ALL);
  assert.equal(normalizeRecentFilter('unknown'), RECENT_FILTER_ALL);
  assert.equal(normalizeRecentFilter(null), RECENT_FILTER_ALL);
  assert.equal(LS_KEYS.convSidebarRecentFilter, 'uiState.convSidebarRecentFilter');

  assert.deepEqual(
    filterRecentConversations(conversations, RECENT_FILTER_NON_PROJECT).map((c) => c.id),
    expectedNonProjectIds,
  );
  assert.deepEqual(
    filterRecentConversations(conversations, RECENT_FILTER_ALL).map((c) => c.id),
    conversations.map((c) => c.id),
  );
  assert.equal(isNonProjectConversation(null), true);

  // Direct differential check against FlopsWeb's actual sidebarRowsModel.js when present in the monorepo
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
  // 1. Missing K_user blocks creation
  let started = 0;
  const missingKeyRes = await createProjectConversation({
    coreApi: { startConversation: async () => { started += 1; return {}; } },
    projectId: 'p1',
    hasKUser: () => false,
  });
  assert.deepEqual(missingKeyRes, { ok: false, error: MISSING_KUSER_ERROR });
  assert.equal(started, 0);

  // 2. Happy path via coreApi.setConversationFlowtaskProject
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
  assert.equal(opened[0].seed.encrypted, true);
  assert.equal(opened[0].seed.bound_agent_id, 'default');

  // 3. Fallback to POST /api/conversations/:id/placement if setConversationFlowtaskProject fails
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
  assert.deepEqual(JSON.parse(fetchCalls[0].init.body), {
    flowtask_project_id: 'p2',
    flowtask_folder_id: null,
  });
});

test('ConversationSidebar UI: recent all/non-project filter, pagination, search, drag-drop, project click expand/collapse, hover actions, keyboard, narrow width, and dark/light themes', async () => {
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
  // 32 project conversations (p1: 20, p2: 10, orphan: 2)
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
  // 35 non-project conversations (mix of null, undefined, missing, empty, spaces, non-string)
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
};
window.__SIDEBAR_TEST__ = telemetry;

window.localStorage.setItem('flowuser_kUser', 'dGVzdC1rLXVzZXI=');

window.fetch = async (url, init) => {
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
  const [historyList, setHistoryList] = useState(() => makeInitialHistory());
  const [sidebarWidth, setSidebarWidth] = useState(296);

  window.__SET_HISTORY__ = setHistoryList;
  window.__SET_SIDEBAR_WIDTH__ = setSidebarWidth;

  return (
    <div style={{ width: sidebarWidth + 'px', height: '520px', display: 'flex', overflow: 'hidden' }}>
      <style>{\`.conv-sidebar.is-open, .conv-sidebar-inner { width: \${sidebarWidth}px; flex-basis: \${sidebarWidth}px; }\`}</style>
      <ConversationSidebar
        open={true}
        rootRef={rootRef}
        searchInputRef={searchInputRef}
        coreApi={mockCoreApi}
        session={{ server_base_url: 'https://flops.example.test', access_token: 'tok' }}
        historyList={historyList}
        conversationList={[]}
        conversationId={null}
        onOpenConversation={(id, seed) => telemetry.openedConvs.push({ id, seed })}
        onDeleteConversation={() => {}}
        onRenameConversation={() => {}}
        onClose={() => {}}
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
    await wait(250);

    const run = (code) => win.webContents.executeJavaScript(\`(async () => { \${code} })()\`);

    // 1. Verify initial state: "全部" active, 30 paginated items (starting with project conv p1-c0), projects loaded with exact counts
    const init = await run(\`
      const waitTick = () => new Promise((r) => setTimeout(r, 40));
      await waitTick();
      const radios = [...document.querySelectorAll('.conv-sidebar-recent-filter [role="radio"]')];
      const recentSection = document.querySelector('.conv-sidebar-section-header').closest('.conv-sidebar-section');
      const recentTitles = [...recentSection.querySelectorAll('.conv-sidebar-item-title')].map((el) => el.textContent);
      const projectRows = [...document.querySelectorAll('.conv-sidebar-project--row')];
      const projectCounts = projectRows.map((row) => row.querySelector('.conv-sidebar-project-count')?.textContent);
      const firstActionsStyle = getComputedStyle(projectRows[0].querySelector('.conv-sidebar-project-actions'));
      const firstCountStyle = getComputedStyle(projectRows[0].querySelector('.conv-sidebar-project-count'));
      return {
        radioLabels: radios.map((r) => r.textContent.trim()),
        radioChecked: radios.map((r) => r.getAttribute('aria-checked')),
        recentCount: recentTitles.length,
        firstRecent: recentTitles[0],
        projectCounts,
        actionsOpacity: firstActionsStyle.opacity,
        actionsPointerEvents: firstActionsStyle.pointerEvents,
        countOpacity: firstCountStyle.opacity,
        fetchCount: window.__SIDEBAR_TEST__.fetchUrls.length,
      };
    \`);
    assert.deepEqual(init.radioLabels, ['全部', '非项目']);
    assert.deepEqual(init.radioChecked, ['true', 'false']);
    assert.equal(init.recentCount, 30);
    assert.equal(init.firstRecent, 'Alpha Conv 0');
    assert.deepEqual(init.projectCounts, ['20', '10']);
    assert.equal(init.actionsOpacity, '0');
    assert.equal(init.actionsPointerEvents, 'none');
    assert.equal(init.countOpacity, '1');

    // 2. Switch to "非项目": zero extra network requests, immediate 30 non-project convs (filtered BEFORE pagination), project counts unchanged, persisted
    const nonProj = await run(\`
      const beforeFetch = window.__SIDEBAR_TEST__.fetchUrls.length;
      const nonProjBtn = [...document.querySelectorAll('.conv-sidebar-recent-filter [role="radio"]')][1];
      nonProjBtn.click();
      await new Promise((r) => setTimeout(r, 40));
      const recentSection = document.querySelector('.conv-sidebar-section-header').closest('.conv-sidebar-section');
      const recentTitles = [...recentSection.querySelectorAll('.conv-sidebar-item-title')].map((el) => el.textContent);
      const projectCounts = [...document.querySelectorAll('.conv-sidebar-project--row .conv-sidebar-project-count')].map((el) => el.textContent);
      // Scroll to bottom to paginate remaining 5 non-project convs (30 -> 35)
      const body = document.querySelector('.conv-sidebar-body');
      body.scrollTop = body.scrollHeight;
      body.dispatchEvent(new Event('scroll', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 40));
      const recentAfterScroll = [...recentSection.querySelectorAll('.conv-sidebar-item-title')].map((el) => el.textContent);
      return {
        fetchDelta: window.__SIDEBAR_TEST__.fetchUrls.length - beforeFetch,
        checked: nonProjBtn.getAttribute('aria-checked'),
        stored: window.localStorage.getItem('uiState.convSidebarRecentFilter'),
        page1Count: recentTitles.length,
        page1First: recentTitles[0],
        hasAnyProjectConv: recentTitles.some((t) => t.startsWith('Alpha') || t.startsWith('Beta') || t.startsWith('Orphan')),
        afterScrollCount: recentAfterScroll.length,
        afterScrollLast: recentAfterScroll[recentAfterScroll.length - 1],
        projectCounts,
      };
    \`);
    assert.equal(nonProj.fetchDelta, 0, 'switching recent filter must NOT fire any network requests');
    assert.equal(nonProj.checked, 'true');
    assert.equal(nonProj.stored, 'non-project');
    assert.equal(nonProj.page1Count, 30);
    assert.equal(nonProj.page1First, 'Free Conv 0');
    assert.equal(nonProj.hasAnyProjectConv, false);
    assert.equal(nonProj.afterScrollCount, 35);
    assert.equal(nonProj.afterScrollLast, 'Free Conv 34');
    assert.deepEqual(nonProj.projectCounts, ['20', '10']);

    // 3. Search while in "非项目" mode still finds project conversations, clearing returns to "非项目"
    const searchCheck = await run(\`
      const input = document.querySelector('.conv-sidebar-search-input');
      const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      nativeSetter.call(input, 'Alpha Conv 3');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 40));
      const foundTitles = [...document.querySelectorAll('.conv-sidebar-item-title')].map((el) => el.textContent);
      nativeSetter.call(input, '');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 40));
      const recentSection = document.querySelector('.conv-sidebar-section-header').closest('.conv-sidebar-section');
      const restoredFirst = recentSection.querySelector('.conv-sidebar-item-title')?.textContent;
      return { foundTitles, restoredFirst };
    \`);
    assert.deepEqual(searchCheck.foundTitles, ['Alpha Conv 3']);
    assert.equal(searchCheck.restoredFirst, 'Free Conv 0');

    // 4. Keyboard ArrowLeft/ArrowRight inside radiogroup switches mode and moves focus
    const radioKeyCheck = await run(\`
      const [allBtn, nonProjBtn] = [...document.querySelectorAll('.conv-sidebar-recent-filter [role="radio"]')];
      nonProjBtn.focus();
      nonProjBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
      await new Promise((r) => setTimeout(r, 30));
      const afterLeft = {
        allChecked: allBtn.getAttribute('aria-checked'),
        focusedAll: document.activeElement === allBtn,
      };
      allBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
      await new Promise((r) => setTimeout(r, 30));
      const afterRight = {
        nonProjChecked: nonProjBtn.getAttribute('aria-checked'),
        focusedNonProj: document.activeElement === nonProjBtn,
      };
      return { afterLeft, afterRight };
    \`);
    assert.deepEqual(radioKeyCheck.afterLeft, { allChecked: 'true', focusedAll: true });
    assert.deepEqual(radioKeyCheck.afterRight, { nonProjChecked: 'true', focusedNonProj: true });

    // 5. Empty non-project state shows exact Web copy '暂无未归项目的对话'
    const emptyCopy = await run(\`
      window.__SET_HISTORY__([
        { id: 'only-p1', title: 'Only Proj', updated_at: new Date().toISOString(), flowtask_project_id: 'p1', flowtask_folder_id: null },
      ]);
      await new Promise((r) => setTimeout(r, 40));
      const recentSection = document.querySelector('.conv-sidebar-section-header').closest('.conv-sidebar-section');
      return recentSection.querySelector('.conv-sidebar-empty')?.textContent;
    \`);
    assert.equal(emptyCopy, '暂无未归项目的对话');

    // 6. Project row: click row -> expand/collapse (NOT open project page); hover/focus-within -> actions replace count;
    //    click + -> creates project conversation without folding; click ExternalLink -> opens project page without folding.
    const projActions = await run(\`
      const row = document.querySelectorAll('.conv-sidebar-project--row')[0];
      const mainBtn = row.querySelector('.conv-sidebar-project-main');
      const [createBtn, openPageBtn] = [...row.querySelectorAll('.conv-sidebar-project-action')];

      // Click project row itself -> expands, does NOT call onSelectProject
      const beforeExpand = mainBtn.getAttribute('aria-expanded');
      mainBtn.click();
      await new Promise((r) => setTimeout(r, 40));
      const afterExpand = mainBtn.getAttribute('aria-expanded');
      const selectedAfterRowClick = window.__SIDEBAR_TEST__.selectedProjects.slice();

      // Focus an action button (keyboard accessibility): actions visible, count hidden
      createBtn.focus();
      await new Promise((r) => setTimeout(r, 150));
      const focusedActionsOpacity = getComputedStyle(row.querySelector('.conv-sidebar-project-actions')).opacity;
      const focusedActionsPointer = getComputedStyle(row.querySelector('.conv-sidebar-project-actions')).pointerEvents;
      const focusedCountOpacity = getComputedStyle(row.querySelector('.conv-sidebar-project-count')).opacity;

      // Click "+" button: stops propagation (stays expanded!), creates encrypted conv bound to p1 and opens it
      createBtn.click();
      await new Promise((r) => setTimeout(r, 80));
      const expandedAfterCreate = mainBtn.getAttribute('aria-expanded');

      // Click "ExternalLink" button: stops propagation (stays expanded!), calls onSelectProject(p1)
      openPageBtn.click();
      await new Promise((r) => setTimeout(r, 40));
      const expandedAfterOpenPage = mainBtn.getAttribute('aria-expanded');

      // Click row again -> collapses back to false
      mainBtn.click();
      await new Promise((r) => setTimeout(r, 40));
      const afterCollapse = mainBtn.getAttribute('aria-expanded');

      return {
        beforeExpand,
        afterExpand,
        selectedAfterRowClick,
        focusedActionsOpacity,
        focusedActionsPointer,
        focusedCountOpacity,
        expandedAfterCreate,
        expandedAfterOpenPage,
        afterCollapse,
        startedPayloads: window.__SIDEBAR_TEST__.startedPayloads,
        boundPayloads: window.__SIDEBAR_TEST__.boundPayloads,
        openedConvs: window.__SIDEBAR_TEST__.openedConvs,
        selectedProjects: window.__SIDEBAR_TEST__.selectedProjects,
      };
    \`);
    assert.equal(projActions.beforeExpand, 'false');
    assert.equal(projActions.afterExpand, 'true');
    assert.deepEqual(projActions.selectedAfterRowClick, []);
    assert.equal(projActions.focusedActionsOpacity, '1');
    assert.equal(projActions.focusedActionsPointer, 'auto');
    assert.equal(projActions.focusedCountOpacity, '0');
    assert.equal(projActions.expandedAfterCreate, 'true', 'clicking + must NOT bubble to toggle project expand/collapse');
    assert.equal(projActions.expandedAfterOpenPage, 'true', 'clicking open-project must NOT bubble to toggle project expand/collapse');
    assert.equal(projActions.afterCollapse, 'false');
    assert.equal(projActions.startedPayloads.length, 1);
    assert.equal(projActions.startedPayloads[0].encrypted, true);
    assert.equal(projActions.startedPayloads[0].bound_agent_id, 'default');
    assert.deepEqual(projActions.boundPayloads, [{ conversation_id: 'created-conv-1', flowtask_project_id: 'p1' }]);
    assert.equal(projActions.openedConvs.length, 1);
    assert.equal(projActions.openedConvs[0].id, 'created-conv-1');
    assert.deepEqual(projActions.selectedProjects, ['p1']);

    // 7. Narrow width (220px) + dark & light theme geometry / contrast check
    const layoutAndTheme = await run(\`
      window.__SET_SIDEBAR_WIDTH__(220);
      await new Promise((r) => setTimeout(r, 50));
      const header = document.querySelector('.conv-sidebar-section-header');
      const title = header.querySelector('.conv-sidebar-section-title');
      const filter = header.querySelector('.conv-sidebar-recent-filter');
      const activeBtn = filter.querySelector('.conv-sidebar-recent-filter-btn.is-active');
      const row = document.querySelectorAll('.conv-sidebar-project--row')[0];
      const actions = row.querySelector('.conv-sidebar-project-actions');
      const hRect = header.getBoundingClientRect();
      const tRect = title.getBoundingClientRect();
      const fRect = filter.getBoundingClientRect();
      const rRect = row.getBoundingClientRect();
      const aRect = actions.getBoundingClientRect();
      const lightTrackBg = getComputedStyle(filter).backgroundColor;
      const lightActiveBg = getComputedStyle(activeBtn).backgroundColor;

      document.documentElement.setAttribute('data-theme', 'dark');
      await new Promise((r) => setTimeout(r, 40));
      const darkTrackBg = getComputedStyle(filter).backgroundColor;
      const darkActiveBg = getComputedStyle(activeBtn).backgroundColor;

      return {
        filterFitsInHeader: fRect.right <= hRect.right + 1 && fRect.left >= tRect.right - 1,
        headerSingleLine: hRect.height <= 36,
        actionsFitInRow: aRect.right <= rRect.right + 1 && aRect.left >= rRect.left,
        lightDistinct: lightTrackBg !== lightActiveBg,
        darkDistinct: darkTrackBg !== darkActiveBg,
        themeSwitched: lightTrackBg !== darkTrackBg && lightActiveBg !== darkActiveBg,
      };
    \`);
    assert.equal(layoutAndTheme.filterFitsInHeader, true);
    assert.equal(layoutAndTheme.headerSingleLine, true);
    assert.equal(layoutAndTheme.actionsFitInRow, true);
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

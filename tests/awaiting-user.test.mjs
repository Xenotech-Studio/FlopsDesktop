import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CONVERSATION_STATUS_ORDER,
  buildCollapsedProjectAriaLabel,
  mergeAwaitingUserFromConversations,
  reduceAwaitingUserFromInboxEvent,
  resolveConversationStatus,
  summarizeProjectConversationStatuses,
} from '../src/lib/conversationSidebarStatus.mjs';

const require = createRequire(import.meta.url);
const webpack = require('webpack');

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = dirname(__dirname);
const baseWebpackConfig = require(join(root, 'config/webpack.config.js'));

test('Desktop awaiting_user priority: overrides streaming, tasks, unread, and stays visible when active', () => {
  const activeAwaiting = resolveConversationStatus('c1', {
    panelAwaitingUserById: { c1: true },
    panelStreamingById: { c1: true },
    panelRunningTasksById: { c1: { t1: true } },
    panelUnreadById: { c1: true },
    audibleConversations: new Set(['c1']),
    activeConversationId: 'c1',
  });
  assert.equal(activeAwaiting.primaryStatus, 'awaiting_user');
  assert.equal(activeAwaiting.audible, true);
  assert.equal(activeAwaiting.statusLabel, '等待你回应');
  assert.equal(activeAwaiting.ariaDescription, '等待你回应，正在播放声音');

  const summary = summarizeProjectConversationStatuses(
    [{ id: 'c1' }, { id: 'c2' }],
    {
      panelAwaitingUserById: { c1: true },
      panelStreamingById: { c1: true, c2: true },
    },
  );
  assert.deepEqual(summary.counts, {
    audible: 0,
    awaiting_user: 1,
    streaming: 1,
    tasks: 0,
    unread: 0,
  });
  assert.equal(
    buildCollapsedProjectAriaLabel('项目 A', 2, summary),
    '项目 A，1 个对话等待你回应，1 个对话回复生成中，共 2 个对话',
  );
  assert.deepEqual(CONVERSATION_STATUS_ORDER, [
    'audible',
    'awaiting_user',
    'streaming',
    'tasks',
    'unread',
  ]);
});

test('Desktop inbox SSE & list merge: null/missing snapshot never wipes awaiting_user', () => {
  const prev = { c1: true, c2: true };

  // P1-2: 不完整快照 awaiting_user: null 不误清
  assert.equal(
    reduceAwaitingUserFromInboxEvent(prev, { type: 'inbox_snapshot', awaiting_user: null }),
    prev,
  );
  // 兼容旧服务端缺 awaiting_user 字段
  assert.equal(
    reduceAwaitingUserFromInboxEvent(prev, { type: 'inbox_snapshot', running: { c1: true } }),
    prev,
  );
  // 完整快照替换
  assert.deepEqual(
    reduceAwaitingUserFromInboxEvent(prev, {
      type: 'inbox_snapshot',
      awaiting_user: { c2: true, c3: false },
    }),
    { c2: true },
  );
  // 增量事件
  assert.deepEqual(
    reduceAwaitingUserFromInboxEvent({ c2: true }, {
      type: 'conversation_awaiting_user',
      conversation_id: 'c4',
      awaiting: true,
    }),
    { c2: true, c4: true },
  );
  assert.deepEqual(
    reduceAwaitingUserFromInboxEvent({ c2: true, c4: true }, {
      type: 'conversation_awaiting_user',
      conversation_id: 'c2',
      awaiting: false,
    }),
    { c4: true },
  );

  // 列表合并：忽略旧后端缺字段项
  assert.deepEqual(
    mergeAwaitingUserFromConversations({ c1: true, c2: true }, [
      { id: 'c1', chat_v2_awaiting_user: false },
      { id: 'c2' },
      { id: 'c5', chat_v2_awaiting_user: true },
    ]),
    { c2: true, c5: true },
  );
});

test('Desktop index.js / ChatTab / HoverCard / ProjectChatDock wiring: accountKey bucketing, no dead code, logout reset, delete cleanup, and incomplete snapshot guard', () => {
  const indexSrc = readFileSync(join(root, 'src/index.js'), 'utf8');

  // P2 #4: accountKey bucketing (matching historySnapshot) & logout reset
  assert.match(indexSrc, /awaitingUserBucket\.accountKey === sessionAccountKey/);
  const logoutBlock = indexSrc.slice(indexSrc.indexOf('async function handleLogout()'), indexSrc.indexOf('async function refreshRuntimeInfo'));
  assert.match(logoutBlock, /setAwaitingUserBucket\(\{\s*accountKey:\s*""/, 'P2-8/P2-4: handleLogout must reset awaitingUserBucket');

  // P2 #4: ZERO stray ev.awaiting_user handling inside cloud_background or task_status branches
  const cloudBgStart = indexSrc.indexOf('ev.type === "cloud_background"');
  const taskStatusStart = indexSrc.indexOf('ev.type === "task_status"');
  const awaitingEventStart = indexSrc.indexOf('ev.type === "conversation_awaiting_user"');
  assert.ok(cloudBgStart > 0 && taskStatusStart > cloudBgStart && awaitingEventStart > taskStatusStart);
  const cloudBgBranch = indexSrc.slice(cloudBgStart, taskStatusStart);
  const taskStatusBranch = indexSrc.slice(taskStatusStart, awaitingEventStart);
  assert.doesNotMatch(cloudBgBranch, /ev\.awaiting_user/, 'cloud_background branch must not contain dead awaiting_user block');
  assert.doesNotMatch(taskStatusBranch, /ev\.awaiting_user/, 'task_status branch must not contain dead awaiting_user block');

  // inbox_snapshot awaiting_user appears exactly once
  const snapshotAwaitingMatches = indexSrc.match(/ev\.awaiting_user && typeof ev\.awaiting_user === "object" && !Array\.isArray\(ev\.awaiting_user\)/g) || [];
  assert.equal(snapshotAwaitingMatches.length, 1, 'inbox_snapshot awaiting_user handler must appear exactly once');

  const deleteBlock = indexSrc.slice(indexSrc.indexOf('async function handleDeleteConversation'), indexSrc.indexOf('const onKConvCacheUpdated'));
  assert.match(deleteBlock, /setPanelAwaitingUserById/, 'delete conversation must clean panelAwaitingUserById');

  const hoverSrc = readFileSync(join(root, 'src/components/ConversationTabHoverCard.jsx'), 'utf8');
  assert.match(hoverSrc, /等待你回应/);

  const dockSrc = readFileSync(join(root, 'src/components/ProjectChatDock.jsx'), 'utf8');
  assert.match(dockSrc, /project-chat-dock__tab-awaiting-user/);
  assert.match(dockSrc, /panelAwaitingUserById/);
  assert.match(dockSrc, /M7\.9 20A9 9 0 1 0 4 16\.1L2 22Z/);
  assert.doesNotMatch(dockSrc, /M9\.4 9\.2a2\.7/);

  const chatTabSrc = readFileSync(join(root, 'src/components/ChatTab.jsx'), 'utf8');
  assert.match(chatTabSrc, /M7\.9 20A9 9 0 1 0 4 16\.1L2 22Z/);
  assert.doesNotMatch(chatTabSrc, /M9\.4 9\.2a2\.7/);

  const sidebarSrc = readFileSync(join(root, 'src/components/ConversationSidebar.jsx'), 'utf8');
  assert.match(sidebarSrc, /M7\.9 20A9 9 0 1 0 4 16\.1L2 22Z/);
  assert.doesNotMatch(sidebarSrc, /M9\.4 9\.2a2\.7/);
});

test('Real Electron: ConversationTabHoverCard and ProjectChatDock render awaiting-user status over streaming in tab and picker', async () => {
  const electronPath = require('electron');
  const workDir = mkdtempSync(join(tmpdir(), 'flops-awaiting-dock-'));
  const probeUserData = join(tmpdir(), `flops-probe-awaiting-dock-${crypto.randomUUID()}`);
  const entryPath = join(workDir, 'entry.jsx');
  const bundleDir = join(workDir, 'dist');
  const htmlPath = join(workDir, 'index.html');
  const runnerPath = join(workDir, 'probe.cjs');
  const stubChatPanel = join(workDir, 'stubChatPanel.jsx');

  try {
    writeFileSync(stubChatPanel, 'export default function StubChatPanel() { return null; }\n');
    writeFileSync(
      entryPath,
      `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import ${JSON.stringify(join(root, 'src/app.css'))};
import ${JSON.stringify(join(root, 'src/theme-desktop.css'))};
import ConversationTabHoverCard from ${JSON.stringify(join(root, 'src/components/ConversationTabHoverCard.jsx'))};
import ProjectChatDock from ${JSON.stringify(join(root, 'src/components/ProjectChatDock.jsx'))};

const MOCK_CONVS = [
  { id: 'c_wait', title: '等待对话', flowtask_project_id: 'proj_1', chat_v2_awaiting_user: true, updated_at: '2026-12-16T08:00:00.000Z' },
  { id: 'c_stream', title: '运行中对话', flowtask_project_id: 'proj_1', chat_v2_running: true, updated_at: '2026-12-16T07:59:00.000Z' },
];
window.fetch = async () => ({
  ok: true,
  status: 200,
  json: async () => MOCK_CONVS,
});

function Harness() {
  const [awaitingMap, setAwaitingMap] = useState({ c_wait: true });
  const [streamingMap, setStreamingMap] = useState({ c_wait: true, c_stream: true });
  const [hoverAwaiting, setHoverAwaiting] = useState(true);

  window.__setDockState = (patch) => {
    if (patch.awaitingMap) setAwaitingMap(patch.awaitingMap);
    if (patch.streamingMap) setStreamingMap(patch.streamingMap);
    if (typeof patch.hoverAwaiting === 'boolean') setHoverAwaiting(patch.hoverAwaiting);
  };

  return (
    <div style={{ width: 960, height: 680, position: 'relative' }}>
      <ConversationTabHoverCard
        conversation={{
          id: 'c_wait',
          title: '等待用户确认的对话',
          updated_at: '2026-12-16T08:00:00.000Z',
          encrypted: true,
        }}
        tasks={[]}
        awaitingUser={hoverAwaiting}
        unread={false}
        streaming={true}
        now={Date.now()}
        style={{ left: 16, top: 16 }}
      />
      <ProjectChatDock
        projectId="proj_1"
        projectName="测试项目"
        session={{ server_base_url: 'http://127.0.0.1:9', access_token: 'tok', user: { id: 'u1' } }}
        conversations={[
          { id: 'c_wait', title: '等待对话', flowtask_project_id: 'proj_1', chat_v2_awaiting_user: true },
          { id: 'c_stream', title: '运行中对话', flowtask_project_id: 'proj_1', chat_v2_running: true },
        ]}
        folders={[]}
        allProjects={[{ id: 'proj_1', name: '测试项目' }]}
        panelProps={{}}
        panelStreamingById={streamingMap}
        panelAwaitingUserById={awaitingMap}
      />
    </div>
  );
}

createRoot(document.getElementById('root')).render(<Harness />);
window.__HARNESS_READY__ = true;
`,
    );

    const compiler = webpack({
      ...baseWebpackConfig,
      mode: 'development',
      devtool: false,
      entry: entryPath,
      output: { path: bundleDir, filename: 'bundle.js' },
      resolve: {
        ...(baseWebpackConfig.resolve || {}),
        alias: {
          ...((baseWebpackConfig.resolve && baseWebpackConfig.resolve.alias) || {}),
          [join(root, 'src/components/ChatConversationPanel.jsx')]: stubChatPanel,
          [join(root, 'src/components/ChatConversationPanel')]: stubChatPanel,
        },
      },
    });
    await new Promise((resolve, reject) => {
      compiler.run((err, stats) => {
        compiler.close(() => {
          if (err) return reject(err);
          if (stats?.hasErrors()) return reject(new Error(stats.toString('errors-only')));
          resolve();
        });
      });
    });

    writeFileSync(
      htmlPath,
      '<!doctype html><html><head><meta charset="utf-8"></head><body><div id="root"></div><script src="./dist/bundle.js"></script></body></html>',
    );
    writeFileSync(
      runnerPath,
      `
const { app, BrowserWindow } = require('electron');
const path = require('path');

app.commandLine.appendSwitch('user-data-dir', ${JSON.stringify(probeUserData)});
app.commandLine.appendSwitch('disable-gpu');
app.commandLine.appendSwitch('no-sandbox');

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 1000,
    height: 760,
    show: process.platform === 'linux' && Boolean(process.env.DISPLAY),
    webPreferences: { contextIsolation: false, nodeIntegration: false },
  });
  await win.loadFile(${JSON.stringify(htmlPath)});
  const result = await win.webContents.executeJavaScript(\`
    (async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      for (let i = 0; i < 40 && !window.__HARNESS_READY__; i++) await wait(50);

      // 1) HoverCard shows 等待你回应 when awaitingUser=true
      const hoverInitial = Boolean(document.querySelector('.conversation-tab-hover-awaiting'));
      const hoverInitialText = document.querySelector('.conversation-tab-hover-awaiting')?.textContent?.trim() || '';

      // 2) Open dock picker (click + / picker button) and select c_wait to open dock tab
      const addBtn = document.querySelector('button[title*="打开"], button[title*="对话"], .project-chat-dock__picker-trigger, .project-chat-dock__add-btn');
      if (addBtn) addBtn.click();
      await wait(120);

      // Check picker row awaiting icon
      const pickerAwaitingCount = document.querySelectorAll('.project-chat-dock__picker .project-chat-dock__tab-awaiting-user, .project-chat-dock__picker-list .project-chat-dock__tab-awaiting-user, ul .project-chat-dock__tab-awaiting-user').length;

      // Click the waiting conversation button in picker to open it as a dock tab
      const buttons = Array.from(document.querySelectorAll('button'));
      const waitPickBtn = buttons.find((b) => (b.textContent || '').includes('等待对话'));
      if (waitPickBtn) waitPickBtn.click();
      await wait(120);

      // Verify dock tab shows awaiting-user speech-bubble-ellipsis icon and NOT streaming spinner
      const tabAwaitingEl = document.querySelector('[role="tab"] .project-chat-dock__tab-awaiting-user');
      const tabAwaiting = Boolean(tabAwaitingEl);
      const tabAwaitingBubblePath = tabAwaitingEl?.querySelector('path')?.getAttribute('d') || '';
      const tabAwaitingDotCount = tabAwaitingEl ? tabAwaitingEl.querySelectorAll('circle[cy="12"]').length : 0;
      const tabAwaitingSvg = tabAwaitingEl?.querySelector('svg');
      const tabAwaitingSvgSize = tabAwaitingSvg ? { w: tabAwaitingSvg.getAttribute('width'), h: tabAwaitingSvg.getAttribute('height') } : null;
      const tabSpinnerWhileAwaiting = Boolean(document.querySelector('[role="tab"] .project-chat-dock__tab-spinner'));
      const tabAwaitingLightColor = tabAwaitingEl ? getComputedStyle(tabAwaitingEl).color : null;
      const tabAwaitingLightBg = tabAwaitingEl ? getComputedStyle(tabAwaitingEl).backgroundColor : null;
      document.documentElement.setAttribute('data-theme', 'dark');
      await wait(40);
      const tabAwaitingDarkColor = tabAwaitingEl ? getComputedStyle(tabAwaitingEl).color : null;
      const tabAwaitingDarkBg = tabAwaitingEl ? getComputedStyle(tabAwaitingEl).backgroundColor : null;
      document.documentElement.removeAttribute('data-theme');
      await wait(40);

      // Clear awaiting -> HoverCard hides 等待你回应, dock tab switches from awaiting icon to streaming spinner
      window.__setDockState({ awaitingMap: {}, hoverAwaiting: false });
      await wait(120);
      const hoverAfterClear = Boolean(document.querySelector('.conversation-tab-hover-awaiting'));
      const tabAwaitingAfterClear = Boolean(document.querySelector('[role="tab"] .project-chat-dock__tab-awaiting-user'));
      const tabSpinnerAfterClear = Boolean(document.querySelector('[role="tab"] .project-chat-dock__tab-spinner'));

      return {
        hoverInitial,
        hoverInitialText,
        pickerAwaitingCount,
        tabAwaiting,
        tabAwaitingBubblePath,
        tabAwaitingDotCount,
        tabAwaitingSvgSize,
        tabSpinnerWhileAwaiting,
        tabAwaitingLightColor,
        tabAwaitingLightBg,
        tabAwaitingDarkColor,
        tabAwaitingDarkBg,
        hoverAfterClear,
        tabAwaitingAfterClear,
        tabSpinnerAfterClear,
      };
    })()
  \`);
  process.stdout.write('RESULT:' + JSON.stringify(result) + '\\n');
  win.destroy();
  app.quit();
}).catch((err) => {
  console.error(err);
  process.exit(1);
});
`,
    );

    const proc = spawnSync(electronPath, [runnerPath], {
      cwd: root,
      encoding: 'utf8',
      timeout: 60000,
    });
    assert.equal(proc.status, 0, `Electron probe failed:\nSTDOUT:\n${proc.stdout}\nSTDERR:\n${proc.stderr}`);
    const line = (proc.stdout || '').split('\n').find((l) => l.startsWith('RESULT:'));
    assert.ok(line, `Missing RESULT line:\n${proc.stdout}\n${proc.stderr}`);
    const res = JSON.parse(line.slice('RESULT:'.length));

    assert.equal(res.hoverInitial, true, 'ConversationTabHoverCard must render .conversation-tab-hover-awaiting');
    assert.equal(res.hoverInitialText, '等待你回应');
    assert.ok(res.pickerAwaitingCount >= 1, 'ProjectChatDock picker must render awaiting-user icon on waiting conversation');
    assert.equal(res.tabAwaiting, true, 'ProjectChatDock tab must render awaiting-user icon');
    assert.equal(res.tabAwaitingBubblePath, 'M7.9 20A9 9 0 1 0 4 16.1L2 22Z', 'ProjectChatDock tab must render speech bubble path');
    assert.equal(res.tabAwaitingDotCount, 3, 'ProjectChatDock tab must render 3 dots inside speech bubble');
    assert.deepEqual(res.tabAwaitingSvgSize, { w: '14', h: '14' }, 'ProjectChatDock awaiting bubble enlarged to 14x14');
    assert.equal(res.tabSpinnerWhileAwaiting, false, 'ProjectChatDock tab must hide streaming spinner while awaiting');
    assert.equal(res.tabAwaitingLightColor, 'rgb(176, 133, 0)', 'ProjectChatDock light tab awaiting icon uses #b08500');
    assert.equal(res.tabAwaitingLightBg, 'rgba(0, 0, 0, 0)', 'ProjectChatDock light tab awaiting icon uses transparent backing');
    assert.equal(res.tabAwaitingDarkColor, 'rgb(253, 196, 51)', 'ProjectChatDock dark tab awaiting icon uses #fdc433');
    assert.equal(res.tabAwaitingDarkBg, 'rgba(0, 0, 0, 0)', 'ProjectChatDock dark tab awaiting icon uses transparent backing');
    assert.equal(res.hoverAfterClear, false, 'ConversationTabHoverCard must hide 等待你回应 after clear');
    assert.equal(res.tabAwaitingAfterClear, false, 'ProjectChatDock tab must hide awaiting icon after clear');
    assert.equal(res.tabSpinnerAfterClear, true, 'ProjectChatDock tab must fall back to streaming spinner after clear');
  } finally {
    rmSync(workDir, { recursive: true, force: true });
    rmSync(probeUserData, { recursive: true, force: true });
  }
});

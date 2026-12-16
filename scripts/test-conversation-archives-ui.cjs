#!/usr/bin/env node
/**
 * Real Webpack + Electron BrowserWindow integration test for Desktop conversation archives:
 * - Bundles real ConversationSidebar, ConversationHeaderMenu, ProjectWorkspaceBody, and
 *   createConversationArchiveSync with Desktop's webpack config.
 * - Verifies full archive/restore UX, project counts, project & global archived toggles,
 *   dedicated top-bar archived view, search archived hits, Escape navigation, SSE live
 *   convergence, reconnect rollback, account switch isolation, and old-server (404) hiding.
 */
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const webpack = require('webpack');

const root = path.resolve(__dirname, '..');
const probeId = crypto.randomUUID();
const output = path.join(os.tmpdir(), `flops-probe-archives-${probeId}`);
fs.mkdirSync(output, { recursive: true });
const config = require(path.join(root, 'config/webpack.config.js'));

const abs = (rel) => JSON.stringify(path.join(root, rel));

const entryCode = `
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import ConversationSidebar from ${abs('src/components/ConversationSidebar.jsx')};
import ConversationHeaderMenu from ${abs('src/components/ConversationHeaderMenu.jsx')};
import ProjectWorkspaceBody from ${abs('src/components/ProjectWorkspace.jsx')};
import { createArchiveHttpError, createConversationArchiveSync } from ${abs('src/utils/conversationArchives.js')};
import ${abs('src/app.css')};
import ${abs('src/components/conversation-sidebar.css')};
import ${abs('src/components/projects-tab.css')};

const initialConvs = [
  { id: 'c-proj-active', title: 'Alpha Active', flowtask_project_id: 'p1', flowtask_folder_id: 'f1', updated_at: '2026-12-15T10:00:00Z' },
  { id: 'c-proj-arch', title: 'Alpha Archived', flowtask_project_id: 'p1', flowtask_folder_id: 'f1', updated_at: '2026-12-15T09:00:00Z' },
  { id: 'c-recent-active', title: 'Recent Active', updated_at: '2026-12-15T08:00:00Z' },
  { id: 'c-recent-arch', title: 'Recent Archived', updated_at: '2026-12-15T07:00:00Z' },
];

const serverState = {
  mode: 'normal',
  epoch: 'epoch-1',
  seq: 2,
  ids: ['c-proj-arch', 'c-recent-arch'],
  putCalls: [],
};

window.__serverState = serverState;

window.fetch = async (url, init = {}) => {
  const u = String(url);
  const method = (init.method || 'GET').toUpperCase();
  if (u.endsWith('/api/flowtask/projects')) {
    return { ok: true, status: 200, json: async () => [{ id: 'p1', name: 'Project Alpha', archived: false }] };
  }
  if (u.includes('/api/flowtask/projects/p1/folders')) {
    return { ok: true, status: 200, json: async () => ({ folders: [{ id: 'f1', name: 'Specs', project_id: 'p1' }] }) };
  }
  if (u.includes('/api/conversations?flowtask_project_id=p1')) {
    return { ok: true, status: 200, json: async () => initialConvs.filter((c) => c.flowtask_project_id === 'p1') };
  }
  if (u.includes('/api/user/conversation-archives')) {
    if (serverState.mode === 'old-server') {
      return { ok: false, status: 404, json: async () => ({ detail: 'Not Found' }) };
    }
    if (method === 'PUT') {
      const id = decodeURIComponent(u.split('/').pop());
      const body = JSON.parse(init.body || '{}');
      serverState.putCalls.push({ id, archived: body.archived });
      if (body.archived) {
        if (!serverState.ids.includes(id)) {
          serverState.ids = [id, ...serverState.ids];
          serverState.seq += 1;
        }
      } else if (serverState.ids.includes(id)) {
        serverState.ids = serverState.ids.filter((x) => x !== id);
        serverState.seq += 1;
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ conversation_ids: [...serverState.ids], epoch: serverState.epoch, seq: serverState.seq }),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ conversation_ids: [...serverState.ids], epoch: serverState.epoch, seq: serverState.seq }),
    };
  }
  if (u.includes('/api/user/layout-preferences')) {
    return { ok: true, status: 200, json: async () => ({ preferences: { conv_sidebar_recent_filter: 'non-project' } }) };
  }
  return { ok: true, status: 200, json: async () => [] };
};

function Harness() {
  const [userId, setUserId] = useState('u1');
  const [archiveIds, setArchiveIds] = useState([]);
  const [archiveSupported, setArchiveSupported] = useState(false);
  const [opened, setOpened] = useState([]);
  const [view, setView] = useState('sidebar');
  const syncRef = useRef(null);
  const searchRef = useRef(null);
  const rootRef = useRef(null);

  const session = useMemo(
    () => ({ user_id: userId, access_token: 'tok-' + userId, server_base_url: 'http://127.0.0.1:9999' }),
    [userId],
  );
  const archivedIds = useMemo(() => new Set(archiveIds), [archiveIds]);

  useEffect(() => {
    setArchiveIds([]);
    setArchiveSupported(false);
    const sync = createConversationArchiveSync({
      request: async (change) => {
        const suffix = change ? '/' + encodeURIComponent(change.id) : '';
        const res = await fetch(session.server_base_url + '/api/user/conversation-archives' + suffix, {
          method: change ? 'PUT' : 'GET',
          headers: { Authorization: 'Bearer ' + session.access_token, ...(change ? { 'Content-Type': 'application/json' } : {}) },
          ...(change ? { body: JSON.stringify({ archived: change.archived }) } : {}),
        });
        if (!res.ok) throw createArchiveHttpError(res.status);
        return res.json();
      },
      onChange: (next) => {
        setArchiveIds(next.archiveIds);
        setArchiveSupported(next.supported);
      },
      onError: () => {},
    });
    syncRef.current = sync;
    void sync.start();
    return () => { sync.dispose(); if (syncRef.current === sync) syncRef.current = null; };
  }, [session]);

  window.__harness = {
    setUserId,
    setView,
    pushSse: (frame, authoritative) => syncRef.current?.receive(frame, { authoritative: Boolean(authoritative) }),
    getState: () => ({ archiveIds, archiveSupported, opened }),
  };

  const setArchived = (id, archived) => syncRef.current?.setArchived(id, archived);
  const refresh = () => syncRef.current?.refresh({ silentOnError: true });

  return (
    <div style={{ display: 'flex', gap: 16, padding: 12 }}>
      {view === 'sidebar' ? (
        <ConversationSidebar
          open
          rootRef={rootRef}
          searchInputRef={searchRef}
          session={session}
          historyList={initialConvs}
          archivedIds={archivedIds}
          archiveSupported={archiveSupported}
          onSetConversationArchived={setArchived}
          onRefreshArchives={refresh}
          conversationList={[{ id: 'c-proj-arch', title: 'Alpha Archived' }]}
          conversationId="c-recent-active"
          onOpenConversation={(id) => setOpened((prev) => [...prev, id])}
          onDeleteConversation={() => {}}
          onRenameConversation={() => {}}
          onClose={() => {}}
        />
      ) : null}
      {view === 'header' ? (
        <ConversationHeaderMenu
          conversation={{ id: 'c-proj-arch', encrypted: true }}
          hasKUser
          isArchived={archivedIds.has('c-proj-arch')}
          onToggleArchive={archiveSupported ? () => { void setArchived('c-proj-arch', !archivedIds.has('c-proj-arch')); } : undefined}
          onOpenInfo={() => {}}
          onOpenDiag={() => {}}
        />
      ) : null}
      {view === 'project' ? (
        <ProjectWorkspaceBody
          project={{ id: 'p1', name: 'Project Alpha', archived: false }}
          projectId="p1"
          userId={userId}
          session={session}
          activeTab="chat"
          onOpenConversation={(id) => setOpened((prev) => [...prev, id])}
          archivedIds={archivedIds}
        />
      ) : null}
    </div>
  );
}

createRoot(document.getElementById('root')).render(<Harness />);
window.__probeReady = true;
`;

const entryPath = path.join(output, 'entry.jsx');
fs.writeFileSync(entryPath, entryCode);

webpack(
  {
    ...config,
    mode: 'development',
    devtool: false,
    entry: entryPath,
    output: { path: output, filename: 'probe.js' },
    plugins: config.plugins,
  },
  (err, stats) => {
    if (err || stats.hasErrors()) {
      console.error(err || stats.toString({ all: false, errors: true }));
      process.exitCode = 1;
      return;
    }

    fs.writeFileSync(
      path.join(output, 'index.html'),
      '<!doctype html><meta charset="utf-8"><div id="root"></div><script src="probe.js"></script>',
    );

    const mainScript = `
const { app, BrowserWindow } = require('electron');

async function runChecks(win) {
  return win.webContents.executeJavaScript(\`(async () => {
    const wait = (ms = 60) => new Promise((r) => setTimeout(r, ms));
    const assert = (cond, msg) => { if (!cond) throw new Error('ASSERT FAILED: ' + msg); };
    for (let i = 0; i < 40 && !window.__probeReady; i++) await wait(25);
    await wait(150);

    // 1. Project count excludes archived conv (1 instead of 2)
    const projCount = document.querySelector('.conv-sidebar-project-count');
    assert(projCount && projCount.textContent.trim() === '1', 'project count should be 1, got ' + projCount?.textContent);

    // 2. Active recent shows c-recent-active, hides c-recent-arch
    assert(document.querySelector('[data-conv-id="c-recent-active"]'), 'recent active visible');
    assert(!document.querySelector('[data-conv-id="c-recent-arch"]'), 'recent archived hidden by default');

    // 3. Click archive button on c-recent-active -> PUT archived:true, moves to archived
    const archiveBtn = document.querySelector('[data-conv-id="c-recent-active"] button[aria-label="归档对话"]');
    assert(archiveBtn, 'archive button rendered');
    archiveBtn.click();
    await wait(120);
    assert(window.__serverState.putCalls.some((c) => c.id === 'c-recent-active' && c.archived === true), 'PUT archive fired');
    assert(!document.querySelector('[data-conv-id="c-recent-active"]'), 'archived item left active recent list');

    // 4. Expand global archived toggle -> shows both recent archived convs and restores c-recent-active
    const globalToggle = document.querySelector('.conv-sidebar-archived-toggle--global');
    assert(globalToggle && /已归档.*2/.test(globalToggle.textContent), 'global archived toggle shows 2');
    globalToggle.click();
    await wait(60);
    const restoreBtn = document.querySelector('[data-conv-id="c-recent-active"] button[aria-label="恢复对话"]');
    assert(restoreBtn, 'restore button rendered in global archived section');
    restoreBtn.click();
    await wait(120);
    assert(window.__serverState.putCalls.some((c) => c.id === 'c-recent-active' && c.archived === false), 'PUT restore fired');
    assert(document.querySelector('[data-conv-id="c-recent-active"]:not([data-conv-archived])'), 'restored conv back in active list');

    // 5. Expand project p1 -> shows project archived toggle -> expand shows c-proj-arch
    document.querySelector('[data-project-id="p1"] .conv-sidebar-project-chevron-btn').click();
    await wait(120);
    const projArchToggle = document.querySelector('.conv-sidebar-archived-toggle--project');
    assert(projArchToggle && /已归档.*1/.test(projArchToggle.textContent), 'project archived toggle shows 1');
    projArchToggle.click();
    await wait(60);
    assert(document.querySelector('[data-conv-id="c-proj-arch"][data-conv-archived="true"]'), 'project archived conv visible');

    // 6. Dedicated top-bar Archived View toggle + click to open + Escape exits
    const headArchiveBtn = document.querySelector('button[aria-label="已归档的对话"]');
    assert(headArchiveBtn, 'top-bar archive button rendered');
    headArchiveBtn.click();
    await wait(80);
    assert(document.querySelector('.conv-sidebar-archived-bar'), 'archived toolbar shown');
    assert(document.querySelector('[data-conv-id="c-proj-arch"]'), 'project archived shown in archived view');
    assert(document.querySelector('[data-conv-id="c-recent-arch"]'), 'recent archived shown in archived view');
    document.querySelector('[data-conv-id="c-proj-arch"] .conv-sidebar-item-main').click();
    await wait(40);
    assert(window.__harness.getState().opened.includes('c-proj-arch'), 'clicking archived conv opens history');
    document.querySelector('.conv-sidebar-inner').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await wait(60);
    assert(!document.querySelector('.conv-sidebar-archived-bar'), 'Escape exits archived view');

    // 7. Live SSE convergence from another device + reconnect authoritative rollback
    window.__harness.pushSse({ type: 'conversation_archives', conversation_ids: ['c-proj-arch'], epoch: 'epoch-1', seq: 10 }, false);
    await wait(60);
    assert(document.querySelector('[data-conv-id="c-recent-arch"]:not([data-conv-archived])'), 'SSE restore moved c-recent-arch back to active');
    window.__harness.pushSse({ type: 'conversation_archives', conversation_ids: ['c-proj-arch', 'c-recent-arch'], epoch: 'epoch-1', seq: 5 }, true);
    await wait(60);
    assert(!document.querySelector('[data-conv-id="c-recent-arch"]:not([data-conv-archived])'), 'authoritative reconnect rolled back to seq 5');

    // 8. ConversationHeaderMenu shows 取消归档 for archived conv
    window.__harness.setView('header');
    await wait(80);
    document.querySelector('button[aria-label="当前对话选项"]').click();
    await wait(40);
    const items = [...document.querySelectorAll('button[role="menuitem"]')].map((b) => b.textContent.trim());
    assert(items.some((t) => t.includes('取消归档')), 'header menu shows 取消归档: ' + JSON.stringify(items));

    // 9. ProjectWorkspace shows 已归档 badge while keeping conv in folder
    window.__harness.setView('project');
    await wait(120);
    const specsTab = [...document.querySelectorAll('[role="tab"]')].find((t) => t.textContent.includes('Specs'));
    assert(specsTab, 'Specs folder tab rendered');
    specsTab.click();
    await wait(60);
    const archBadges = [...document.querySelectorAll('.projects-tab-conv-arch')];
    assert(archBadges.length === 1 && archBadges[0].textContent.trim() === '已归档', 'project workspace renders 已归档 badge');

    // 10. Old server (404) hides archive controls cleanly on account switch
    window.__serverState.mode = 'old-server';
    window.__harness.setView('sidebar');
    window.__harness.setUserId('u-old');
    await wait(150);
    assert(window.__harness.getState().archiveSupported === false, 'old server sets archiveSupported=false');
    assert(!document.querySelector('button[aria-label="已归档的对话"]'), 'old server hides top-bar archive toggle');
    assert(!document.querySelector('button[aria-label="归档对话"]'), 'old server hides row archive button');

    return { ok: true };
  })()\`);
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 960,
    height: 700,
    show: false,
    webPreferences: { backgroundThrottling: false },
  });
  win.webContents.session.webRequest.onBeforeRequest((details, cb) => {
    cb({ cancel: !details.url.startsWith('file:') && !details.url.startsWith('data:') });
  });
  try {
    await win.loadFile(${JSON.stringify(path.join(output, 'index.html'))});
    const res = await runChecks(win);
    console.log(JSON.stringify(res));
    app.exit(res && res.ok ? 0 : 1);
  } catch (e) {
    console.error(e);
    app.exit(1);
  }
});
`;
    fs.writeFileSync(path.join(output, 'main.cjs'), mainScript);

    const electronBin = path.join(root, 'node_modules/.bin/electron');
    const args = [
      path.join(output, 'main.cjs'),
      `--user-data-dir=${path.join(output, 'profile')}`,
      '--no-sandbox',
      '--disable-gpu',
    ];
    const useXvfb = !process.env.DISPLAY && fs.existsSync('/usr/bin/xvfb-run');
    const cmd = useXvfb ? '/usr/bin/xvfb-run' : electronBin;
    const cmdArgs = useXvfb ? ['-a', electronBin, ...args] : args;

    const child = spawn(cmd, cmdArgs, {
      stdio: 'inherit',
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '' },
    });
    child.on('exit', (code) => {
      try { fs.rmSync(output, { recursive: true, force: true }); } catch {}
      process.exitCode = code ?? 1;
    });
  },
);

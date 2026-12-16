#!/usr/bin/env node
/**
 * Real Webpack + Electron BrowserWindow + Real HTTP/SSE Loopback integration test
 * for Desktop conversation archives:
 * - Starts a real Node HTTP+SSE server on 127.0.0.1:<ephemeral-port> (no mocked archive fetch).
 * - Bundles real ConversationSidebar, ConversationHeaderMenu, ProjectWorkspaceBody,
 *   createConversationArchiveSync, and runInboxStreamLoop with Desktop's webpack config.
 * - Verifies:
 *   1. Real HTTP GET/PUT + real SSE runInboxStreamLoop connectionId plumbing (no manual authoritative flag).
 *   2. Duplicate inbox_snapshot on the same SSE connection never triggers rollback or extra GET.
 *   3. Concurrent GET seq=12 followed by delayed SSE first frame seq=11 does not roll back.
 *   4. Real SSE disconnect + reconnect rollback (epoch/seq) confirmed via fresh post-frame GET.
 *   5. In-flight PUT across a real SSE disconnect/reconnect is never dropped.
 *   6. Delete conversation reconciles archive state via GET refresh even without SSE.
 *   7. Synchronous frame-0 account & server switch isolation (zero old history/archive/project/view flash).
 *   8. Project counts, project & global archived toggles, dedicated top-bar archived view,
 *      Escape exit, ConversationHeaderMenu, ProjectWorkspace badge, and old-server (404) degradation.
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
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import ConversationSidebar from ${abs('src/components/ConversationSidebar.jsx')};
import ConversationHeaderMenu from ${abs('src/components/ConversationHeaderMenu.jsx')};
import ProjectWorkspaceBody from ${abs('src/components/ProjectWorkspace.jsx')};
import {
  buildArchiveGuardItemKey,
  createArchiveHttpError,
  createConversationArchiveSync,
  readDeleteTombstoneGen,
  readPersistedUnconfirmedArchives,
  removePersistedUnconfirmedArchive,
} from ${abs('src/utils/conversationArchives.js')};
import { runInboxStreamLoop } from ${abs('src/lib/streamInbox.js')};
import ${abs('src/app.css')};
import ${abs('src/components/conversation-sidebar.css')};
import ${abs('src/components/projects-tab.css')};

const SERVER_ORIGIN = new URLSearchParams(window.location.search).get('server');
if (!SERVER_ORIGIN) throw new Error('Missing ?server= query param');

function makeAccountKey(session) {
  const uid = session?.user_id != null ? String(session.user_id).trim() : '';
  const base = session?.server_base_url ? String(session.server_base_url).trim().replace(/\\/$/, '') : '';
  return uid && base ? base + '|' + uid : '';
}

function Harness() {
  const [session, setSession] = useState(() => ({
    user_id: 'u1',
    access_token: 'tok-u1',
    server_base_url: SERVER_ORIGIN,
  }));
  const sessionAccountKey = makeAccountKey(session);
  const activeKeyRef = useRef(sessionAccountKey);
  activeKeyRef.current = sessionAccountKey;

  const [historySnapshot, setHistorySnapshot] = useState({ accountKey: '', list: [] });
  const historyList = historySnapshot.accountKey === sessionAccountKey ? historySnapshot.list : [];

  const [archiveSnapshot, setArchiveSnapshot] = useState(null);
  const activeArchiveSnapshot = archiveSnapshot && archiveSnapshot.accountKey === sessionAccountKey ? archiveSnapshot : null;
  const hydratedUnconfirmed = useMemo(
    () => (sessionAccountKey ? readPersistedUnconfirmedArchives(sessionAccountKey) : []),
    [sessionAccountKey],
  );
  const hydratedHiddenIds = useMemo(
    () => hydratedUnconfirmed.filter((op) => op.keepHidden).map((op) => op.id),
    [hydratedUnconfirmed],
  );
  const archiveIds = activeArchiveSnapshot ? activeArchiveSnapshot.ids : hydratedHiddenIds;
  const archiveSupported = Boolean(activeArchiveSnapshot?.supported);
  const archivedIds = useMemo(() => new Set(archiveIds), [archiveIds]);
  const unconfirmedArchiveIds = useMemo(
    () => new Set(activeArchiveSnapshot ? activeArchiveSnapshot.unconfirmedIds : hydratedUnconfirmed.map((op) => op.id)),
    [activeArchiveSnapshot, hydratedUnconfirmed],
  );
  const emitLogRef = useRef([]);

  const [opened, setOpened] = useState([]);
  const [view, setView] = useState('sidebar');
  const syncRef = useRef(null);
  const searchRef = useRef(null);
  const rootRef = useRef(null);
  const historyLoadSeqRef = useRef(0);

  const loadHistory = useCallback(async (sess, capturedKey) => {
    const reqSeq = ++historyLoadSeqRef.current;
    const res = await fetch(sess.server_base_url + '/api/conversations', {
      headers: { Authorization: 'Bearer ' + sess.access_token },
    });
    if (!res.ok) return;
    const data = await res.json();
    if (activeKeyRef.current !== capturedKey || reqSeq !== historyLoadSeqRef.current) return;
    setHistorySnapshot({ accountKey: capturedKey, list: Array.isArray(data) ? data : [] });
  }, []);

  useEffect(() => {
    const capturedKey = sessionAccountKey;
    if (!capturedKey) return undefined;
    void loadHistory(session, capturedKey);

    const sync = createConversationArchiveSync({
      accountScopeKey: capturedKey,
      request: async (change, opts = {}) => {
        const suffix = change ? '/' + encodeURIComponent(change.id) : '';
        const res = await fetch(session.server_base_url + '/api/user/conversation-archives' + suffix, {
          method: change ? 'PUT' : 'GET',
          headers: {
            Authorization: 'Bearer ' + session.access_token,
            ...(change ? { 'Content-Type': 'application/json' } : {}),
          },
          ...(change ? { body: JSON.stringify({ archived: change.archived }) } : {}),
          signal: opts.signal,
        });
        if (!res.ok) throw createArchiveHttpError(res.status);
        return res.json();
      },
      onChange: (next) => {
        if (activeKeyRef.current !== capturedKey) return;
        emitLogRef.current.push({
          accountKey: capturedKey,
          archiveIds: [...next.archiveIds],
          unconfirmedIds: [...(next.unconfirmedIds || [])],
          epoch: next.epoch,
          seq: next.seq,
        });
        setArchiveSnapshot({
          accountKey: capturedKey,
          ids: next.archiveIds,
          unconfirmedIds: [...(next.unconfirmedIds || [])],
          supported: next.supported,
        });
      },
      onError: () => {},
      confirmRetryDelaysMs: [40, 40],
    });
    syncRef.current = sync;
    void sync.start();

    const stopInbox = runInboxStreamLoop(session.server_base_url, (event, meta) => {
      if (activeKeyRef.current !== capturedKey) return;
      if (event && event.type === 'conversation_archives') {
        sync.receive(event, { connectionId: meta?.connectionId });
      }
    });

    return () => {
      stopInbox();
      sync.dispose();
      if (syncRef.current === sync) syncRef.current = null;
    };
  }, [session, sessionAccountKey, loadHistory]);

  const setArchived = useCallback((id, archived) => syncRef.current?.setArchived(id, archived), []);
  const refreshArchives = useCallback(() => syncRef.current?.refresh({ silentOnError: true }), []);

  const handleDeleteConversation = useCallback(async (convId) => {
    const capturedKey = activeKeyRef.current;
    const res = await fetch(session.server_base_url + '/api/conversations/' + encodeURIComponent(convId), {
      method: 'DELETE',
      headers: { Authorization: 'Bearer ' + session.access_token },
    });
    if (!res.ok) throw new Error('delete failed ' + res.status);
    if (activeKeyRef.current !== capturedKey) return;
    historyLoadSeqRef.current += 1;
    setHistorySnapshot((prev) => ({
      accountKey: capturedKey,
      list: (prev.accountKey === capturedKey ? prev.list : []).filter((c) => c.id !== convId),
    }));
    if (syncRef.current) {
      syncRef.current.clearConversation(convId);
      await syncRef.current.refresh({ silentOnError: true });
    } else {
      removePersistedUnconfirmedArchive(capturedKey, convId);
    }
  }, [session]);

  window.__harness = {
    switchSessionSync(nextSession) {
      let frame0 = null;
      flushSync(() => {
        setSession(nextSession);
      });
      frame0 = {
        convIds: [...document.querySelectorAll('[data-conv-id]')].map((el) => el.getAttribute('data-conv-id')),
        projectIds: [...document.querySelectorAll('[data-project-id]')].map((el) => el.getAttribute('data-project-id')),
        hasArchivedBar: Boolean(document.querySelector('.conv-sidebar-archived-bar')),
        hasArchiveToggle: Boolean(document.querySelector('button[aria-label="已归档的对话"]')),
        persistedUnconfirmed: readPersistedUnconfirmedArchives(makeAccountKey(nextSession)),
      };
      return frame0;
    },
    getEmitLog: () => emitLogRef.current.slice(),
    clearEmitLog: () => { emitLogRef.current = []; },
    createExtraSync: (opts) => createConversationArchiveSync(opts),
    readPersisted: (scope) => readPersistedUnconfirmedArchives(scope),
    readTombstoneGen: (scope, id) => readDeleteTombstoneGen(scope, id),
    guardKey: (scope, id) => buildArchiveGuardItemKey(scope, id),
    getScopeKey: () => activeKeyRef.current,
    setView: (v) => flushSync(() => setView(v)),
    setArchived,
    refreshArchives,
    reloadHistory: () => loadHistory(session, activeKeyRef.current),
    deleteConversation: handleDeleteConversation,
    getState: () => ({
      archiveIds,
      unconfirmedIds: [...unconfirmedArchiveIds],
      archiveSupported,
      opened,
      historyIds: historyList.map((c) => c.id),
    }),
  };

  return (
    <div style={{ display: 'flex', gap: 16, padding: 12 }}>
      {view === 'sidebar' ? (
        <ConversationSidebar
          open
          rootRef={rootRef}
          searchInputRef={searchRef}
          session={session}
          historyList={historyList}
          archivedIds={archivedIds}
          unconfirmedArchiveIds={unconfirmedArchiveIds}
          archiveSupported={archiveSupported}
          onSetConversationArchived={setArchived}
          onRefreshArchives={refreshArchives}
          conversationList={historyList.slice(0, 1)}
          conversationId="c-recent-active"
          onOpenConversation={(id) => setOpened((prev) => [...prev, id])}
          onDeleteConversation={handleDeleteConversation}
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
          userId={session.user_id}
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
const http = require('node:http');
const { app, BrowserWindow } = require('electron');

function startRealServer() {
  const accounts = {
    u1: {
      projects: [{ id: 'p1', name: 'Project Alpha', archived: false }],
      folders: { p1: [{ id: 'f1', name: 'Specs', project_id: 'p1' }] },
      convs: [
        { id: 'c-proj-active', title: 'Alpha Active', flowtask_project_id: 'p1', flowtask_folder_id: 'f1', updated_at: '2026-12-15T10:00:00Z' },
        { id: 'c-proj-arch', title: 'Alpha Archived', flowtask_project_id: 'p1', flowtask_folder_id: 'f1', updated_at: '2026-12-15T09:00:00Z' },
        { id: 'c-recent-active', title: 'Recent Active', updated_at: '2026-12-15T08:00:00Z' },
        { id: 'c-recent-arch', title: 'Recent Archived', updated_at: '2026-12-15T07:00:00Z' },
      ],
      epoch: 'epoch-1',
      seq: 2,
      archivedIds: ['c-proj-arch', 'c-recent-arch'],
    },
    u2: {
      projects: [{ id: 'p2', name: 'Project Beta', archived: false }],
      folders: { p2: [{ id: 'f2', name: 'Notes', project_id: 'p2' }] },
      convs: [
        { id: 'u2-active', title: 'User2 Active', flowtask_project_id: 'p2', flowtask_folder_id: 'f2', updated_at: '2026-12-15T11:00:00Z' },
      ],
      epoch: 'epoch-u2',
      seq: 1,
      archivedIds: [],
    },
  };

  const state = {
    getArchiveCalls: 0,
    putCalls: [],
    sseConnections: [],
    sseConnCounter: 0,
    nextSseInitialFrame: null,
    holdNextPut: false,
    heldPutRelease: null,
    heldPutArrived: null,
    holdNextArchiveGet: false,
    heldArchiveGetRelease: null,
    heldArchiveGetPayload: null,
    overrideArchiveGetPayload: null,
    failNextArchiveGets503: 0,
    failNextPutStatus: 0,
    nextPutEpochOverride: null,
    holdNextConvsGet: false,
    heldConvsGetRelease: null,
    suppressDeleteSse: false,
    delayProjectsMs: 0,
    delayArchivesMs: 0,
    delayConvsMs: 0,
  };

  function writeSse(res, payload) {
    if (!res.writableEnded) {
      res.write('data: ' + JSON.stringify(payload) + '\\n\\n');
    }
  }

  function broadcastSse(payload) {
    for (const entry of [...state.sseConnections]) {
      writeSse(entry.res, payload);
    }
  }

  function accountForReq(req) {
    const auth = String(req.headers.authorization || '');
    if (auth.includes('tok-u2')) return accounts.u2;
    return accounts.u1;
  }

  function readBody(req) {
    return new Promise((resolve) => {
      let data = '';
      req.on('data', (c) => { data += c; });
      req.on('end', () => resolve(data));
    });
  }

  const server = http.createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const parsed = new URL(req.url, 'http://127.0.0.1');
    const isOldPrefix = parsed.pathname.startsWith('/old/');
    const pathname = isOldPrefix ? parsed.pathname.slice(4) : parsed.pathname;
    const acc = accountForReq(req);

    // Control plane for test orchestration
    if (pathname.startsWith('/__ctrl/')) {
      const bodyRaw = await readBody(req);
      const body = bodyRaw ? JSON.parse(bodyRaw) : {};
      if (pathname === '/__ctrl/stats') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          getArchiveCalls: state.getArchiveCalls,
          putCalls: state.putCalls,
          sseConnCount: state.sseConnCounter,
          liveSseCount: state.sseConnections.length,
          u1Archived: accounts.u1.archivedIds,
          u1Seq: accounts.u1.seq,
          u1Epoch: accounts.u1.epoch,
        }));
        return;
      }
      if (pathname === '/__ctrl/push-sse') {
        broadcastSse(body.frame);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, deliveredTo: state.sseConnections.length }));
        return;
      }
      if (pathname === '/__ctrl/set-u1-archives') {
        if (body.epoch !== undefined) accounts.u1.epoch = body.epoch;
        if (body.seq !== undefined) accounts.u1.seq = body.seq;
        if (body.archivedIds !== undefined) accounts.u1.archivedIds = [...body.archivedIds];
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (pathname === '/__ctrl/config') {
        if (body.nextSseInitialFrame !== undefined) state.nextSseInitialFrame = body.nextSseInitialFrame;
        if (body.holdNextPut !== undefined) state.holdNextPut = Boolean(body.holdNextPut);
        if (body.holdNextArchiveGet !== undefined) state.holdNextArchiveGet = Boolean(body.holdNextArchiveGet);
        if (body.heldArchiveGetPayload !== undefined) state.heldArchiveGetPayload = body.heldArchiveGetPayload;
        if (body.overrideArchiveGetPayload !== undefined) state.overrideArchiveGetPayload = body.overrideArchiveGetPayload;
        if (body.failNextArchiveGets503 !== undefined) state.failNextArchiveGets503 = Number(body.failNextArchiveGets503) || 0;
        if (body.failNextPutStatus !== undefined) state.failNextPutStatus = Number(body.failNextPutStatus) || 0;
        if (body.nextPutEpochOverride !== undefined) state.nextPutEpochOverride = body.nextPutEpochOverride;
        if (body.holdNextConvsGet !== undefined) state.holdNextConvsGet = Boolean(body.holdNextConvsGet);
        if (body.suppressDeleteSse !== undefined) state.suppressDeleteSse = Boolean(body.suppressDeleteSse);
        if (body.delayProjectsMs !== undefined) state.delayProjectsMs = Number(body.delayProjectsMs) || 0;
        if (body.delayArchivesMs !== undefined) state.delayArchivesMs = Number(body.delayArchivesMs) || 0;
        if (body.delayConvsMs !== undefined) state.delayConvsMs = Number(body.delayConvsMs) || 0;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (pathname === '/__ctrl/release-archive-get') {
        const fn = state.heldArchiveGetRelease;
        state.heldArchiveGetRelease = null;
        if (fn) fn();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, hadHeld: Boolean(fn) }));
        return;
      }
      if (pathname === '/__ctrl/release-convs-get') {
        const fn = state.heldConvsGetRelease;
        state.heldConvsGetRelease = null;
        if (fn) fn();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, hadHeld: Boolean(fn) }));
        return;
      }
      if (pathname === '/__ctrl/drop-sse') {
        for (const entry of [...state.sseConnections]) {
          try { entry.res.end(); } catch {}
        }
        state.sseConnections = [];
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (pathname === '/__ctrl/release-put') {
        const fn = state.heldPutRelease;
        state.heldPutRelease = null;
        if (fn) fn();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, hadHeld: Boolean(fn) }));
        return;
      }
      res.writeHead(404);
      res.end();
      return;
    }

    if (pathname === '/core/chat/inbox/stream' && req.method === 'POST') {
      await readBody(req);
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      state.sseConnCounter += 1;
      const entry = { id: state.sseConnCounter, res };
      state.sseConnections.push(entry);
      req.on('close', () => {
        state.sseConnections = state.sseConnections.filter((e) => e !== entry);
      });
      writeSse(res, { type: 'inbox_snapshot', running: {}, unread: {} });
      if (!isOldPrefix) {
        if (state.nextSseInitialFrame) {
          const custom = state.nextSseInitialFrame;
          state.nextSseInitialFrame = null;
          writeSse(res, custom);
        } else {
          writeSse(res, {
            type: 'conversation_archives',
            conversation_ids: [...accounts.u1.archivedIds],
            epoch: accounts.u1.epoch,
            seq: accounts.u1.seq,
          });
        }
      }
      return;
    }

    if (pathname === '/api/user/conversation-archives' && req.method === 'GET') {
      state.getArchiveCalls += 1;
      if (state.failNextArchiveGets503 > 0) {
        state.failNextArchiveGets503 -= 1;
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ detail: 'Transient 503' }));
        return;
      }
      if (state.delayArchivesMs > 0) {
        await new Promise((r) => setTimeout(r, state.delayArchivesMs));
      }
      if (state.overrideArchiveGetPayload && acc === accounts.u1) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(state.overrideArchiveGetPayload));
        return;
      }
      if (state.holdNextArchiveGet) {
        state.holdNextArchiveGet = false;
        const frozenPayload = state.heldArchiveGetPayload || {
          conversation_ids: [...acc.archivedIds],
          epoch: acc.epoch,
          seq: acc.seq,
        };
        state.heldArchiveGetPayload = null;
        await new Promise((resolve) => {
          state.heldArchiveGetRelease = resolve;
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(frozenPayload));
        return;
      }
      if (isOldPrefix) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ detail: 'Not Found' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        conversation_ids: [...acc.archivedIds],
        epoch: acc.epoch,
        seq: acc.seq,
      }));
      return;
    }

    if (pathname.startsWith('/api/user/conversation-archives/') && req.method === 'PUT') {
      const bodyRaw = await readBody(req);
      if (isOldPrefix) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ detail: 'Not Found' }));
        return;
      }
      if (state.failNextPutStatus > 0) {
        const code = state.failNextPutStatus;
        state.failNextPutStatus = 0;
        res.writeHead(code, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ detail: 'Injected HTTP ' + code }));
        return;
      }
      const id = decodeURIComponent(pathname.split('/').pop());
      const body = JSON.parse(bodyRaw || '{}');
      state.putCalls.push({ id, archived: Boolean(body.archived) });
      if (state.holdNextPut) {
        state.holdNextPut = false;
        await new Promise((resolve) => {
          state.heldPutRelease = resolve;
        });
      }
      if (state.nextPutEpochOverride) {
        acc.epoch = state.nextPutEpochOverride.epoch;
        acc.seq = state.nextPutEpochOverride.seq;
        state.nextPutEpochOverride = null;
      } else if (body.archived) {
        if (!acc.archivedIds.includes(id)) {
          acc.archivedIds = [id, ...acc.archivedIds];
          acc.seq += 1;
        }
      } else if (acc.archivedIds.includes(id)) {
        acc.archivedIds = acc.archivedIds.filter((x) => x !== id);
        acc.seq += 1;
      }
      if (body.archived && !acc.archivedIds.includes(id)) {
        acc.archivedIds = [id, ...acc.archivedIds];
      } else if (!body.archived && acc.archivedIds.includes(id)) {
        acc.archivedIds = acc.archivedIds.filter((x) => x !== id);
      }
      const snap = { conversation_ids: [...acc.archivedIds], epoch: acc.epoch, seq: acc.seq };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(snap));
      return;
    }

    if (pathname === '/api/flowtask/projects' && req.method === 'GET') {
      if (state.delayProjectsMs > 0) {
        await new Promise((r) => setTimeout(r, state.delayProjectsMs));
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(acc.projects));
      return;
    }

    if (pathname.startsWith('/api/flowtask/projects/') && pathname.endsWith('/folders') && req.method === 'GET') {
      const pid = pathname.split('/')[4];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ folders: acc.folders[pid] || [] }));
      return;
    }

    if (pathname === '/api/conversations' && req.method === 'GET') {
      const pid = parsed.searchParams.get('flowtask_project_id');
      const snapshotList = (pid ? acc.convs.filter((c) => c.flowtask_project_id === pid) : acc.convs).map((c) => ({ ...c }));
      if (!pid && state.holdNextConvsGet) {
        state.holdNextConvsGet = false;
        await new Promise((resolve) => {
          state.heldConvsGetRelease = resolve;
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(snapshotList));
        return;
      }
      if (state.delayConvsMs > 0) {
        await new Promise((r) => setTimeout(r, state.delayConvsMs));
      }
      const list = pid ? acc.convs.filter((c) => c.flowtask_project_id === pid) : acc.convs;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(list));
      return;
    }

    if (pathname.startsWith('/api/conversations/') && req.method === 'DELETE') {
      const id = decodeURIComponent(pathname.split('/').pop());
      acc.convs = acc.convs.filter((c) => c.id !== id);
      if (acc.archivedIds.includes(id)) {
        acc.archivedIds = acc.archivedIds.filter((x) => x !== id);
        acc.seq += 1;
      }
      if (!state.suppressDeleteSse) {
        broadcastSse({
          type: 'conversation_archives',
          conversation_ids: [...acc.archivedIds],
          epoch: acc.epoch,
          seq: acc.seq,
        });
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (pathname === '/api/user/layout-preferences' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ preferences: { conv_sidebar_recent_filter: 'non-project' } }));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify([]));
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port });
    });
  });
}

async function runChecks(win, serverOrigin) {
  return win.webContents.executeJavaScript(\`(async () => {
    const ORIGIN = \${JSON.stringify(serverOrigin)};
    const wait = (ms = 60) => new Promise((r) => setTimeout(r, ms));
    const assert = (cond, msg) => { if (!cond) throw new Error('ASSERT FAILED: ' + msg); };
    const ctrl = async (path, body) => {
      const res = await fetch(ORIGIN + '/__ctrl/' + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return res.json();
    };
    const waitUntil = async (fn, msg, timeoutMs = 6000) => {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        if (await fn()) return;
        await wait(30);
      }
      throw new Error('TIMEOUT: ' + msg);
    };

    for (let i = 0; i < 60 && !window.__probeReady; i++) await wait(25);
    await waitUntil(async () => {
      const st = await ctrl('stats');
      const hs = window.__harness.getState();
      return st.liveSseCount >= 1 && hs.historyIds.length >= 4 && hs.archiveSupported && document.querySelector('.conv-sidebar-project-count');
    }, 'initial HTTP + real SSE connect');

    // 1. Project count excludes archived conv (1 instead of 2); active recent shows c-recent-active
    const projCount = document.querySelector('.conv-sidebar-project-count');
    assert(projCount && projCount.textContent.trim() === '1', 'project count should be 1, got ' + projCount?.textContent);
    assert(document.querySelector('[data-conv-id="c-recent-active"]'), 'recent active visible');
    assert(!document.querySelector('[data-conv-id="c-recent-arch"]'), 'recent archived hidden by default');

    // 2. Click archive button -> real HTTP PUT -> moves to archived; restore returns to active
    const archiveBtn = document.querySelector('[data-conv-id="c-recent-active"] button[aria-label="归档对话"]');
    assert(archiveBtn, 'archive button rendered');
    archiveBtn.click();
    await waitUntil(() => !document.querySelector('[data-conv-id="c-recent-active"]'), 'archived item leaves active list');
    let stats = await ctrl('stats');
    assert(stats.putCalls.some((c) => c.id === 'c-recent-active' && c.archived === true), 'real HTTP PUT archive fired');

    const globalToggle = document.querySelector('.conv-sidebar-archived-toggle--global');
    assert(globalToggle && /已归档.*2/.test(globalToggle.textContent), 'global archived toggle shows 2');
    globalToggle.click();
    await wait(50);
    document.querySelector('[data-conv-id="c-recent-active"] button[aria-label="恢复对话"]').click();
    await waitUntil(() => document.querySelector('[data-conv-id="c-recent-active"]:not([data-conv-archived])'), 'restored back to active');

    // 3. Project archived toggle + Top-bar Archived View + Escape exit
    document.querySelector('[data-project-id="p1"] .conv-sidebar-project-chevron-btn').click();
    await waitUntil(() => document.querySelector('.conv-sidebar-archived-toggle--project'), 'project archived toggle shown');
    document.querySelector('.conv-sidebar-archived-toggle--project').click();
    await wait(50);
    assert(document.querySelector('[data-conv-id="c-proj-arch"][data-conv-archived="true"]'), 'project archived conv visible');

    document.querySelector('button[aria-label="已归档的对话"]').click();
    await wait(60);
    assert(document.querySelector('.conv-sidebar-archived-bar'), 'archived toolbar shown');
    assert(document.querySelector('[data-conv-id="c-proj-arch"]'), 'project archived shown in archived view');
    assert(document.querySelector('[data-conv-id="c-recent-arch"]'), 'recent archived shown in archived view');
    document.querySelector('[data-conv-id="c-proj-arch"] .conv-sidebar-item-main').click();
    await wait(40);
    assert(window.__harness.getState().opened.includes('c-proj-arch'), 'clicking archived conv opens history');
    document.querySelector('.conv-sidebar-inner').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await wait(50);
    assert(!document.querySelector('.conv-sidebar-archived-bar'), 'Escape exits archived view');

    // 4A. Real SSE live convergence + duplicate inbox_snapshot on SAME connection does NOT trigger rollback or extra GET
    await ctrl('set-u1-archives', { seq: 10, archivedIds: ['c-proj-arch'] });
    await ctrl('push-sse', { frame: { type: 'conversation_archives', conversation_ids: ['c-proj-arch'], epoch: 'epoch-1', seq: 10 } });
    await waitUntil(() => document.querySelector('[data-conv-id="c-recent-arch"]:not([data-conv-archived])'), 'real SSE restored c-recent-arch');

    const getsBeforeDup = (await ctrl('stats')).getArchiveCalls;
    await ctrl('push-sse', { frame: { type: 'inbox_snapshot', running: {}, unread: {} } });
    await ctrl('push-sse', { frame: { type: 'conversation_archives', conversation_ids: ['c-proj-arch', 'c-recent-arch'], epoch: 'epoch-1', seq: 9 } });
    await wait(120);
    const getsAfterDup = (await ctrl('stats')).getArchiveCalls;
    assert(getsAfterDup === getsBeforeDup, 'duplicate inbox_snapshot must NOT trigger confirmation GET: ' + getsBeforeDup + ' -> ' + getsAfterDup);
    assert(document.querySelector('[data-conv-id="c-recent-arch"]:not([data-conv-archived])'), 'stale seq=9 after duplicate inbox_snapshot did NOT roll back');

    // 4B. Concurrent GET seq=12 followed by delayed SSE first frame seq=11 on a NEW connection does NOT roll back
    await ctrl('set-u1-archives', { seq: 12, archivedIds: ['c-proj-arch'] });
    await window.__harness.refreshArchives();
    await ctrl('config', {
      nextSseInitialFrame: { type: 'conversation_archives', conversation_ids: ['c-proj-arch', 'c-recent-arch'], epoch: 'epoch-1', seq: 11 },
    });
    const connBeforeDelayed = (await ctrl('stats')).sseConnCount;
    await ctrl('drop-sse', {});
    await waitUntil(async () => (await ctrl('stats')).sseConnCount > connBeforeDelayed, 'real SSE reconnected after drop (delayed first frame)');
    await wait(120);
    assert(document.querySelector('[data-conv-id="c-recent-arch"]:not([data-conv-archived])'), 'delayed SSE first frame seq=11 must NOT roll back GET seq=12');

    // 4C. Real server rollback (epoch-2, seq=1) on real SSE reconnect IS confirmed via fresh GET
    await ctrl('set-u1-archives', { epoch: 'epoch-2', seq: 1, archivedIds: ['c-proj-arch', 'c-recent-arch'] });
    const connBeforeRollback = (await ctrl('stats')).sseConnCount;
    await ctrl('drop-sse', {});
    await waitUntil(async () => (await ctrl('stats')).sseConnCount > connBeforeRollback, 'real SSE reconnected for rollback');
    await waitUntil(() => !document.querySelector('[data-conv-id="c-recent-arch"]:not([data-conv-archived])'), 'confirmed epoch-2 rollback re-archived c-recent-arch');

    // 4D. In-flight PUT across a real SSE disconnect/reconnect is NEVER dropped
    await ctrl('config', { holdNextPut: true });
    const putPromise = window.__harness.setArchived('c-recent-active', true);
    await wait(80);
    const connBeforeMidPut = (await ctrl('stats')).sseConnCount;
    await ctrl('drop-sse', {});
    await waitUntil(async () => (await ctrl('stats')).sseConnCount > connBeforeMidPut, 'real SSE reconnected while PUT was in flight');
    await wait(80);
    await ctrl('release-put', {});
    await putPromise;
    await waitUntil(() => window.__harness.getState().archiveIds.includes('c-recent-active'), 'in-flight PUT across real SSE reconnect converged without dropping');

    // 4E. R2 Finding 1: GET seq=12 -> delayed SSE seq=11 triggers held confirm GET -> normal SSE seq=13 -> confirm GET returns stale seq=12 -> MUST stay at seq=13!
    await ctrl('set-u1-archives', { epoch: 'epoch-2', seq: 12, archivedIds: ['c-proj-arch'] });
    await window.__harness.refreshArchives();
    await ctrl('config', {
      nextSseInitialFrame: { type: 'conversation_archives', conversation_ids: ['c-proj-arch', 'c-recent-arch'], epoch: 'epoch-2', seq: 11 },
      holdNextArchiveGet: true,
      heldArchiveGetPayload: { conversation_ids: ['c-proj-arch'], epoch: 'epoch-2', seq: 12 },
    });
    const getsBeforeR2F1 = (await ctrl('stats')).getArchiveCalls;
    const connBeforeR2F1 = (await ctrl('stats')).sseConnCount;
    await ctrl('drop-sse', {});
    await waitUntil(async () => (await ctrl('stats')).sseConnCount > connBeforeR2F1 && (await ctrl('stats')).getArchiveCalls > getsBeforeR2F1, 'confirm GET started after delayed seq=11');
    // Push normal SSE seq=13 (archiving c-recent-arch) while confirm GET is held
    await ctrl('push-sse', { frame: { type: 'conversation_archives', conversation_ids: ['c-proj-arch', 'c-recent-arch'], epoch: 'epoch-2', seq: 13 } });
    await waitUntil(() => window.__harness.getState().archiveIds.includes('c-recent-arch'), 'normal SSE seq=13 applied');
    // Release held confirm GET returning stale seq=12 -> MUST be discarded, NEVER roll back seq=13!
    await ctrl('release-archive-get', {});
    await wait(100);
    assert(window.__harness.getState().archiveIds.includes('c-recent-arch'), 'R2 Finding 1: stale confirm GET seq=12 MUST NOT roll back SSE seq=13');

    // 4F. R2 Finding 2: Cross-epoch PUT returns epoch-3 seq=2 while confirm GET #1 returns 503 -> stays pending, keeps optimistic state, retries GET #2 (200) and converges!
    await ctrl('config', {
      nextPutEpochOverride: { epoch: 'epoch-3', seq: 2 },
      failNextArchiveGets503: 1,
    });
    let r2f2Resolved = false;
    const r2f2Put = window.__harness.setArchived('c-recent-active', true).then(() => { r2f2Resolved = true; });
    await waitUntil(() => window.__harness.getState().archiveIds.includes('c-recent-active'), 'optimistic c-recent-active shown during 503 retry');
    await r2f2Put;
    assert(r2f2Resolved === true, 'cross-epoch PUT resolved after retry GET 200');
    assert(window.__harness.getState().archiveIds.includes('c-recent-active'), 'c-recent-active archived after cross-epoch 503 retry');

    // 4G. R3 Finding 1: Cross-epoch PUT returns epoch-4 seq=2 -> confirm GET held while superseding refresh GET gets 503 ->
    // confirm GET returns epoch-4 seq=2 -> MUST NOT settle with cached epoch-3 or drop c-proj-active, retries and converges!
    await ctrl('config', {
      nextPutEpochOverride: { epoch: 'epoch-4', seq: 2 },
      holdNextArchiveGet: true,
    });
    const getsBeforeR3F1 = (await ctrl('stats')).getArchiveCalls;
    let r3f1Resolved = false;
    const r3f1Put = window.__harness.setArchived('c-proj-active', true).then(() => { r3f1Resolved = true; });
    await waitUntil(async () => (await ctrl('stats')).getArchiveCalls > getsBeforeR3F1, 'R3F1 confirm GET started');
    // Launch a superseding refresh that will fail with 503 while confirm GET is held!
    await ctrl('config', { failNextArchiveGets503: 1 });
    const supersedingRefresh = window.__harness.refreshArchives().catch(() => null);
    await wait(60);
    // Release held confirm GET (which returns epoch-4 seq=2) AFTER superseding refresh failed with 503 -> must retry & succeed!
    await ctrl('release-archive-get', {});
    await supersedingRefresh;
    await r3f1Put;
    assert(r3f1Resolved === true, 'R3 Finding 1: resolved after retry confirmation succeeded');
    assert(window.__harness.getState().archiveIds.includes('c-proj-active'), 'R3 Finding 1: c-proj-active never dropped');
    // Restore c-proj-active so Project Alpha keeps 1 active + 1 archived for downstream checks
    await window.__harness.setArchived('c-proj-active', false);

    // 4H. R4 Finding 1: Same-epoch PUT e4/4 [c-proj-active] superseded by SSE e4/5 [] -> rejects as authoritativeConflict!
    await ctrl('config', { holdNextPut: true });
    let r4f1Err = null;
    const r4f1Put = window.__harness.setArchived('c-proj-active', true).catch((e) => { r4f1Err = e; });
    await wait(60);
    await ctrl('push-sse', {
      frame: {
        type: 'conversation_archives',
        conversation_ids: (await ctrl('stats')).u1Archived.filter((id) => id !== 'c-proj-active'),
        epoch: 'epoch-4',
        seq: 50,
      },
    });
    await wait(60);
    await ctrl('release-put', {});
    await r4f1Put;
    assert(r4f1Err && r4f1Err.authoritativeConflict === true, 'R4 Finding 1: same-epoch SSE negation rejects PUT as authoritativeConflict');
    await waitUntil(() => !window.__harness.getState().archiveIds.includes('c-proj-active'), 'R4 Finding 1: UI matches authoritative SSE without c-proj-active');
    // Align server u1Archived/seq back cleanly to epoch-4 seq=50 without c-proj-active
    await ctrl('set-u1-archives', { epoch: 'epoch-4', seq: 50, archivedIds: (await ctrl('stats')).u1Archived.filter((id) => id !== 'c-proj-active') });

    // 4I. R4 Finding 2: Cross-epoch unarchive PUT e5/2 [] -> authoritative confirm GET returns e5/3 [c-proj-arch] ->
    // rejects as authoritativeConflict and KEEPS c-proj-arch archived (NOT removed from archiveIds)!
    await ctrl('config', {
      nextPutEpochOverride: { epoch: 'epoch-5', seq: 2 },
      holdNextArchiveGet: true,
      heldArchiveGetPayload: {
        conversation_ids: ['c-proj-arch', 'c-recent-arch', 'c-recent-active'],
        epoch: 'epoch-5',
        seq: 3,
      },
    });
    let r4f2Err = null;
    const getsBeforeR4F2 = (await ctrl('stats')).getArchiveCalls;
    const r4f2Unarch = window.__harness.setArchived('c-proj-arch', false).catch((e) => { r4f2Err = e; });
    await waitUntil(async () => (await ctrl('stats')).getArchiveCalls > getsBeforeR4F2, 'R4F2 confirm GET started');
    await ctrl('set-u1-archives', { epoch: 'epoch-5', seq: 3, archivedIds: ['c-proj-arch', 'c-recent-arch', 'c-recent-active'] });
    await ctrl('release-archive-get', {});
    await r4f2Unarch;
    assert(r4f2Err && r4f2Err.authoritativeConflict === true, 'R4 Finding 2: unarchive conflict rejects as authoritativeConflict');
    await waitUntil(() => window.__harness.getState().archiveIds.includes('c-proj-arch'), 'R4 Finding 2: c-proj-arch stays archived per authoritative e5/3');

    // 4J. R5 & R6 Unified Invariant: e5/3 [c-proj-arch] -> unarchive PUT e6/2 [] -> confirm GET returns different empty epoch e7/0 [] ->
    // MUST NEVER briefly expose c-proj-arch on ANY in-flight emit (before PUT OR during accept(e7/0)),
    // MUST survive failed 422 retry, MUST isolate u1 -> u2 with zero leak, MUST restore on u1 frame-0 re-entry,
    // AND MUST show item-level 待确认 + 对账 button in real DOM!
    window.__harness.clearEmitLog();
    await ctrl('config', {
      nextPutEpochOverride: { epoch: 'epoch-6', seq: 2 },
      overrideArchiveGetPayload: { conversation_ids: [], epoch: 'epoch-7', seq: 0 },
    });
    let r5Err = null;
    await window.__harness.setArchived('c-proj-arch', false).catch((e) => { r5Err = e; });
    assert(r5Err && r5Err.confirmationPending === true && !r5Err.authoritativeConflict, 'R5/R6: foreign empty epoch rejects as confirmationPending');
    const r6Emits = window.__harness.getEmitLog();
    assert(r6Emits.length >= 2, 'R6: recorded intermediate emits during unarchive + e7/0 confirm');
    for (let i = 0; i < r6Emits.length; i += 1) {
      assert(r6Emits[i].archiveIds.includes('c-proj-arch'), 'R6: emit #' + i + ' MUST NOT briefly expose c-proj-arch');
    }
    await waitUntil(
      () =>
        window.__harness.getState().archiveIds.includes('c-proj-arch') &&
        window.__harness.getState().unconfirmedIds.includes('c-proj-arch'),
      'R5/R6: c-proj-arch stays hidden in archiveIds & marked in unconfirmedIds despite e7/0',
    );

    // R6: Failed 422 retry MUST NOT drop existing persisted protection!
    await ctrl('config', { failNextPutStatus: 422 });
    let r6Err422 = null;
    await window.__harness.setArchived('c-proj-arch', false).catch((e) => { r6Err422 = e; });
    assert(r6Err422 && r6Err422.status === 422, 'R6: injected 422 rejected');
    assert(
      window.__harness.getState().archiveIds.includes('c-proj-arch') &&
      window.__harness.getState().unconfirmedIds.includes('c-proj-arch'),
      'R6: failed 422 retry preserved hidden & unconfirmed protection',
    );

    // R6: Switch u1 -> u2 (zero leak!) -> back to u1 with slow GET (frame-0 restores persisted guard!)
    const r6U2Frame0 = window.__harness.switchSessionSync({
      user_id: 'u2',
      access_token: 'tok-u2',
      server_base_url: ORIGIN,
    });
    assert(!r6U2Frame0.convIds.includes('c-proj-arch'), 'R6: u2 frame-0 has ZERO leak of u1 convs');
    assert(r6U2Frame0.persistedUnconfirmed.length === 0, 'R6: u2 has ZERO persisted unconfirmed guards from u1');
    await waitUntil(() => window.__harness.getState().historyIds.includes('u2-active'), 'R6: u2 settled cleanly');
    assert(window.__harness.getState().unconfirmedIds.length === 0, 'R6: u2 unconfirmedIds stays empty');

    await ctrl('config', {
      delayArchivesMs: 120,
      nextSseInitialFrame: { type: 'conversation_archives', conversation_ids: [], epoch: 'epoch-7', seq: 0 },
    });
    const r6U1Frame0 = window.__harness.switchSessionSync({
      user_id: 'u1',
      access_token: 'tok-u1',
      server_base_url: ORIGIN,
    });
    assert(
      r6U1Frame0.persistedUnconfirmed.some((op) => op.id === 'c-proj-arch' && op.keepHidden === true),
      'R6: u1 frame-0 synchronously hydrated persisted hidden guard',
    );
    assert(
      window.__harness.getState().archiveIds.includes('c-proj-arch') &&
      window.__harness.getState().unconfirmedIds.includes('c-proj-arch'),
      'R6: u1 re-entry frame-0 keeps c-proj-arch hidden & unconfirmed BEFORE slow GET finishes',
    );
    await ctrl('config', { delayArchivesMs: 0, nextSseInitialFrame: null });
    await waitUntil(() => window.__harness.getState().historyIds.includes('c-proj-arch') && window.__harness.getState().archiveSupported, 'R6: u1 re-entry settled with e7/0');
    assert(
      window.__harness.getState().archiveIds.includes('c-proj-arch') &&
      window.__harness.getState().unconfirmedIds.includes('c-proj-arch'),
      'R6: u1 keeps c-proj-arch protected after re-entry e7/0 GET',
    );

    // Open archived view -> verify real DOM shows item-level 待确认 badge + 对账 button!
    document.querySelector('button[aria-label="已归档的对话"]').click();
    await waitUntil(
      () => document.querySelector('[data-conv-id="c-proj-arch"][data-archive-unconfirmed="true"] [data-archive-unconfirmed-badge="true"]'),
      'R5/R6: Desktop DOM renders item-level 待确认 badge on c-proj-arch',
    );
    const reconcileBtn = document.querySelector('[data-conv-id="c-proj-arch"] button[aria-label="重新对账归档状态"]');
    assert(reconcileBtn, 'R5/R6: Desktop DOM renders item-level 对账 button');
    // Click 对账 after clearing override and returning authoritative e6/2 -> clears unconfirmed badge!
    await ctrl('config', { overrideArchiveGetPayload: null });
    await ctrl('set-u1-archives', { epoch: 'epoch-6', seq: 2, archivedIds: ['c-recent-arch', 'c-recent-active'] });
    reconcileBtn.click();
    await waitUntil(() => !window.__harness.getState().unconfirmedIds.includes('c-proj-arch'), 'R5/R6: clicking 对账 reconciles and clears unconfirmed');
    // Re-archive c-proj-arch cleanly so downstream HeaderMenu / ProjectWorkspace checks see c-proj-arch archived
    await window.__harness.setArchived('c-proj-arch', true);
    document.querySelector('.conv-sidebar-inner').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await wait(50);

    // 4K. R7 Full Persistence Lifecycle in real Electron Chromium:
    // (i) Dispose/switch away AFTER PUT returned epoch-8/2 WHILE confirm GET is HELD -> re-entry restores c-proj-arch hidden & 待确认 on frame 0!
    // (ii) Two concurrent sync instances on real window.localStorage writing A & B never clobber each other;
    //      cross-instance delete tombstone fences late confirm; QuotaExceededError blocks PUT before remote call!
    await ctrl('config', {
      nextPutEpochOverride: { epoch: 'epoch-8', seq: 2 },
      holdNextArchiveGet: true,
      heldArchiveGetPayload: { conversation_ids: [], epoch: 'epoch-9', seq: 0 },
      nextSseInitialFrame: { type: 'conversation_archives', conversation_ids: [], epoch: 'epoch-9', seq: 0 },
    });
    const getsBefore4K = (await ctrl('stats')).getArchiveCalls;
    const midConfirmP = window.__harness.setArchived('c-proj-arch', false).catch((e) => e);
    await waitUntil(async () => (await ctrl('stats')).getArchiveCalls > getsBefore4K, 'R7: confirm GET held in flight');
    const u1ScopeKey = window.__harness.getScopeKey();
    const persistedMidConfirm = window.__harness.readPersisted(u1ScopeKey);
    assert(
      persistedMidConfirm.some((g) => g.id === 'c-proj-arch' && g.phase === 'confirming' && g.keepHidden === true),
      'R7: confirming guard durably written to Chromium localStorage BEFORE confirm GET completes',
    );
    // Dispose u1 instance mid-confirm-GET by switching to u2!
    const r7U2Frame0 = window.__harness.switchSessionSync({
      user_id: 'u2',
      access_token: 'tok-u2',
      server_base_url: ORIGIN,
    });
    assert(r7U2Frame0.persistedUnconfirmed.length === 0, 'R7: u2 frame-0 isolated after mid-confirm dispose');
    await ctrl('release-archive-get', {});
    await midConfirmP;

    // Re-enter u1 with foreign empty epoch-9/0 -> frame 0 restores c-proj-arch hidden & unconfirmed!
    await ctrl('config', {
      delayArchivesMs: 100,
      overrideArchiveGetPayload: { conversation_ids: [], epoch: 'epoch-9', seq: 0 },
      nextSseInitialFrame: { type: 'conversation_archives', conversation_ids: [], epoch: 'epoch-9', seq: 0 },
    });
    const r7U1ReFrame0 = window.__harness.switchSessionSync({
      user_id: 'u1',
      access_token: 'tok-u1',
      server_base_url: ORIGIN,
    });
    assert(
      r7U1ReFrame0.persistedUnconfirmed.some((g) => g.id === 'c-proj-arch' && g.keepHidden === true),
      'R7: u1 frame-0 restored mid-confirm-GET guard after dispose',
    );
    assert(
      window.__harness.getState().archiveIds.includes('c-proj-arch') &&
      window.__harness.getState().unconfirmedIds.includes('c-proj-arch'),
      'R7: u1 keeps c-proj-arch hidden & unconfirmed BEFORE slow GET resolves',
    );
    await ctrl('config', { delayArchivesMs: 0, overrideArchiveGetPayload: null, nextSseInitialFrame: null });
    await ctrl('set-u1-archives', { epoch: 'epoch-8', seq: 2, archivedIds: ['c-recent-arch', 'c-recent-active'] });
    await window.__harness.refreshArchives();
    await waitUntil(() => !window.__harness.getState().unconfirmedIds.includes('c-proj-arch'), 'R7: authoritative epoch-8/2 unlocked guard');
    await window.__harness.setArchived('c-proj-arch', true);

    // (ii) Two concurrent instances on real Chromium window.localStorage writing conv-r7-a & conv-r7-b + cross-instance delete tombstone + quota block!
    const r7Scope = ORIGIN + '|u-r7-multi';
    const r7A = window.__harness.createExtraSync({
      accountScopeKey: r7Scope,
      confirmRetryDelaysMs: [10],
      request: async (change) => {
        if (!change) return { conversation_ids: ['conv-r7-a', 'conv-r7-b'], epoch: 'er7-1', seq: 5 };
        return { conversation_ids: ['conv-r7-b'], epoch: 'er7-2', seq: 2 };
      },
      onChange: () => {},
      onError: () => {},
    });
    const r7B = window.__harness.createExtraSync({
      accountScopeKey: r7Scope,
      confirmRetryDelaysMs: [10],
      request: async (change) => {
        if (!change) return { conversation_ids: ['conv-r7-a', 'conv-r7-b'], epoch: 'er7-1', seq: 5 };
        return { conversation_ids: ['conv-r7-a'], epoch: 'er7-3', seq: 2 };
      },
      onChange: () => {},
      onError: () => {},
    });
    await Promise.all([r7A.start(), r7B.start()]);
    await Promise.all([
      r7A.setArchived('conv-r7-a', false).catch(() => {}),
      r7B.setArchived('conv-r7-b', false).catch(() => {}),
    ]);
    const bothIds = window.__harness.readPersisted(r7Scope).map((g) => g.id).sort();
    assert(bothIds.length === 2 && bothIds[0] === 'conv-r7-a' && bothIds[1] === 'conv-r7-b', 'R7: real Chromium localStorage per-item keys preserve concurrent A & B');
    r7B.clearConversation('conv-r7-a');
    assert(window.__harness.readTombstoneGen(r7Scope, 'conv-r7-a') === 1, 'R7: delete tombstone persisted in Chromium localStorage');
    assert(window.__harness.readPersisted(r7Scope).map((g) => g.id).join(',') === 'conv-r7-b', 'R7: deleting A leaves B intact');
    r7A.dispose();
    r7B.dispose();

    // QuotaExceededError blocks unarchive BEFORE remote PUT!
    let quotaPutCalls = 0;
    const r7Quota = window.__harness.createExtraSync({
      accountScopeKey: ORIGIN + '|u-r7-quota',
      storage: { length: 0, key: () => null, getItem: () => null, setItem() { throw new Error('QuotaExceededError'); }, removeItem() {} },
      storageEvents: null,
      request: async (change) => {
        if (!change) return { conversation_ids: ['conv-q'], epoch: 'eq-1', seq: 1 };
        quotaPutCalls += 1;
        return { conversation_ids: [], epoch: 'eq-1', seq: 2 };
      },
      onChange: () => {},
      onError: () => {},
    });
    await r7Quota.start();
    let qErr = null;
    await r7Quota.setArchived('conv-q', false).catch((e) => { qErr = e; });
    assert(qErr && qErr.persistenceFailed === true && quotaPutCalls === 0, 'R7: storage failure blocks remote PUT explicitly');
    r7Quota.dispose();

    // 5. Delete conversation reconciles archiveIds via GET refresh without SSE AND invalidates pre-delete in-flight GET /conversations!
    await ctrl('config', { suppressDeleteSse: true, holdNextConvsGet: true });
    const preDeleteListPromise = window.__harness.reloadHistory();
    await wait(60);
    await window.__harness.deleteConversation('c-recent-active');
    await waitUntil(() => !window.__harness.getState().archiveIds.includes('c-recent-active'), 'delete reconciled archiveIds via GET even without SSE');
    assert(!window.__harness.getState().historyIds.includes('c-recent-active'), 'deleted conv removed from history');
    // Release the earlier pre-delete GET /conversations that still contained c-recent-active -> MUST NOT resurrect it!
    await ctrl('release-convs-get', {});
    await preDeleteListPromise;
    await wait(60);
    assert(!window.__harness.getState().historyIds.includes('c-recent-active'), 'R2 Finding 4: pre-delete in-flight GET /conversations MUST NOT resurrect deleted row');

    // 6. ConversationHeaderMenu shows 取消归档 for archived conv; ProjectWorkspace keeps folder + 已归档 badge
    window.__harness.setView('header');
    await wait(60);
    document.querySelector('button[aria-label="当前对话选项"]').click();
    await wait(40);
    const items = [...document.querySelectorAll('button[role="menuitem"]')].map((b) => b.textContent.trim());
    assert(items.some((t) => t.includes('取消归档')), 'header menu shows 取消归档: ' + JSON.stringify(items));

    window.__harness.setView('project');
    await waitUntil(() => [...document.querySelectorAll('[role="tab"]')].some((t) => t.textContent.includes('Specs')), 'Specs tab loaded');
    [...document.querySelectorAll('[role="tab"]')].find((t) => t.textContent.includes('Specs')).click();
    await wait(60);
    const archBadges = [...document.querySelectorAll('.projects-tab-conv-arch')];
    assert(archBadges.length === 1 && archBadges[0].textContent.trim() === '已归档', 'project workspace renders 已归档 badge');

    // 7. Synchronous Frame-0 account switch isolation (with delayed network for u2): ZERO u1 leak!
    window.__harness.setView('sidebar');
    await waitUntil(() => document.querySelector('button[aria-label="已归档的对话"]'), 'back in sidebar on u1');
    document.querySelector('button[aria-label="已归档的对话"]').click();
    await wait(50);
    assert(document.querySelector('.conv-sidebar-archived-bar'), 'u1 archived view open before switch');

    await ctrl('config', { delayProjectsMs: 250, delayArchivesMs: 250, delayConvsMs: 250 });
    const frame0 = window.__harness.switchSessionSync({
      user_id: 'u2',
      access_token: 'tok-u2',
      server_base_url: ORIGIN,
    });
    assert(frame0.convIds.length === 0, 'frame-0 MUST NOT show u1 conversations, got: ' + JSON.stringify(frame0.convIds));
    assert(frame0.projectIds.length === 0, 'frame-0 MUST NOT show u1 projects, got: ' + JSON.stringify(frame0.projectIds));
    assert(frame0.hasArchivedBar === false, 'frame-0 MUST NOT keep u1 archivedViewOpen');
    assert(frame0.hasArchiveToggle === false, 'frame-0 MUST NOT leak u1 archiveSupported before u2 loads');

    await waitUntil(() => document.querySelector('[data-project-id="p2"]'), 'u2 project loaded after delay');
    assert(!document.querySelector('[data-project-id="p1"]'), 'u1 project never leaked after u2 loaded');

    // 8. Old server (404 on /old) hides archive controls cleanly
    await ctrl('config', { delayProjectsMs: 0, delayArchivesMs: 0, delayConvsMs: 0 });
    window.__harness.switchSessionSync({
      user_id: 'u2',
      access_token: 'tok-u2',
      server_base_url: ORIGIN + '/old',
    });
    await wait(180);
    assert(window.__harness.getState().archiveSupported === false, 'old server sets archiveSupported=false');
    assert(!document.querySelector('button[aria-label="已归档的对话"]'), 'old server hides top-bar archive toggle');
    assert(!document.querySelector('button[aria-label="归档对话"]'), 'old server hides row archive button');

    return { ok: true, frame0 };
  })()\`);
}

app.whenReady().then(async () => {
  const { server, port } = await startRealServer();
  const serverOrigin = 'http://127.0.0.1:' + port;
  const win = new BrowserWindow({
    width: 960,
    height: 700,
    show: false,
    webPreferences: { backgroundThrottling: false },
  });
  win.webContents.session.webRequest.onBeforeRequest((details, cb) => {
    const allowed =
      details.url.startsWith('file:') ||
      details.url.startsWith('data:') ||
      details.url.startsWith(serverOrigin + '/');
    cb({ cancel: !allowed });
  });
  try {
    await win.loadFile(${JSON.stringify(path.join(output, 'index.html'))}, {
      query: { server: serverOrigin },
    });
    const res = await runChecks(win, serverOrigin);
    console.log(JSON.stringify(res));
    server.close();
    app.exit(res && res.ok ? 0 : 1);
  } catch (e) {
    console.error(e);
    server.close();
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

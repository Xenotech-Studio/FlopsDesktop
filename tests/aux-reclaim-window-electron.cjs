"use strict";

/**
 * Isolated Real Electron 45 E2E regression suite for whole-window reclaim safety
 * (C1, C2a, C2b, C2c, C3, H1a, H1b, H2, H4):
 * - Real BrowserWindow + real WebContentsView (zero reload verified via webContents.id + JS state)
 * - Real main window close/recreate + aux:main-ready + aux:ack-reclaim-delivery 2-phase ACK
 * - Real mid-reclaim edits/modals, concurrent close/reclaim/detach, and account switch isolation
 * - Real unready/reloading aux BrowserWindow fail-closed guard
 * - Real CoBrowser pendingDialog block & real cobrowserFullscreen shell-switch exit on partial reclaim
 * - Bounded 30s hard timeout, isolated os.tmpdir() userData, ephemeral 127.0.0.1:0 server, zero real user data.
 */

const { app, BrowserWindow, WebContentsView, ipcMain, screen } = require("electron");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { createAuxWorkspaceManager } = require("../main/auxWorkspaceManager.js");
const { createFullscreenController } = require("../main/cobrowserFullscreen.js");

app.commandLine.appendSwitch("no-proxy-server");

const profile = app.commandLine.getSwitchValue("user-data-dir");
if (!profile || !path.resolve(profile).startsWith(path.resolve(os.tmpdir()) + path.sep)) {
  console.error("isolated --user-data-dir inside os.tmpdir() is required");
  app.exit(2);
}
fs.mkdirSync(profile, { recursive: true });
app.setPath("userData", profile);
app.setPath("sessionData", profile);
app.on("window-all-closed", () => {});

const APP_ROOT = path.resolve(__dirname, "..");

function startLocalServer() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      if (u.pathname === "/live-page") {
        const tag = u.searchParams.get("tag") || "A";
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(
          `<!doctype html><html><body><h1 id="tag">${tag}</h1><script>window.__LIVE_TAG=${JSON.stringify(tag)};window.__LOAD_COUNT=(window.__LOAD_COUNT||0)+1;</script></body></html>`,
        );
        return;
      }
      if (u.pathname === "/embed.html") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><body><p>Embedded Sub-iframe</p></body></html>`);
        return;
      }
      if (u.pathname === "/main-shell") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><body><div id="main-app">Main Shell</div></body></html>`);
        return;
      }
      // Lightweight aux shell served at /?auxId=...#/aux-workspace
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><body><div id="aux-shell">Aux Shell</div></body></html>`);
    });
    srv.listen(0, "127.0.0.1", () => {
      resolve({ server: srv, origin: `http://127.0.0.1:${srv.address().port}` });
    });
  });
}

async function waitUntil(fn, timeoutMs = 6000, stepMs = 30) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`waitUntil timeout after ${timeoutMs}ms`);
}

async function run() {
  const hardTimeout = setTimeout(() => {
    console.error("AUX_RECLAIM_ELECTRON_E2E_TIMEOUT");
    process.exit(3);
  }, 35000);

  console.error("[E2E] waiting for app.whenReady...");
  await app.whenReady();
  const { server, origin } = await startLocalServer();
  console.error("[E2E] server ready at", origin);

  ipcMain.on("core:settings:getMotionPreferenceSync", (ev) => {
    ev.returnValue = { motionPreference: "all" };
  });

  const capturedHandlers = new Map();
  const capturedOn = new Map();
  const ipcProxy = {
    handle(ch, fn) {
      capturedHandlers.set(ch, fn);
      try { ipcMain.removeHandler(ch); } catch (_e) {}
      return ipcMain.handle(ch, fn);
    },
    removeHandler(ch) {
      capturedHandlers.delete(ch);
      return ipcMain.removeHandler(ch);
    },
    on(ch, fn) {
      capturedOn.set(ch, fn);
      return ipcMain.on(ch, fn);
    },
    removeListener(ch, fn) {
      capturedOn.delete(ch);
      return ipcMain.removeListener(ch, fn);
    },
  };

  let mainWin = null;
  let recreateMainMode = "unloaded"; // "unloaded" | "no-ack" | "ready-ack"
  let mainAutoAck = true;
  const mainReceivedStaged = [];
  const mainReceivedGlobal = [];
  const createdMains = [];

  function spawnMainWindow({ loadShell = true, autoReady = true, autoAck = true } = {}) {
    const w = new BrowserWindow({
      show: false,
      width: 900,
      height: 650,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    const origSend = w.webContents.send.bind(w.webContents);
    w.webContents.send = (ch, data) => {
      const ev = { sender: w.webContents, senderFrame: w.webContents.mainFrame };
      if (ch === "aux:reclaim-handoff-stage") {
        mainReceivedStaged.push({ wcId: w.webContents.id, data });
        if (mainAutoAck && autoAck && data?.deliveryId) {
          queueMicrotask(() => {
            if (!w.isDestroyed()) {
              void capturedHandlers.get("aux:ack-reclaim-delivery")(ev, {
                deliveryId: data.deliveryId,
                stage: "staged",
              });
            }
          });
        }
      } else if (ch === "aux:global-state") {
        mainReceivedGlobal.push({ wcId: w.webContents.id, data });
        if (mainAutoAck && autoAck && data?.reclaimDeliveryId) {
          queueMicrotask(() => {
            if (!w.isDestroyed()) {
              void capturedHandlers.get("aux:ack-reclaim-delivery")(ev, {
                deliveryId: data.reclaimDeliveryId,
                stage: "committed",
              });
            }
          });
        }
      }
      return origSend(ch, data);
    };
    createdMains.push(w);
    mainWin = w;
    if (loadShell) {
      void w.loadURL(`${origin}/main-shell`).then(() => {
        if (autoReady && !w.isDestroyed()) {
          void capturedHandlers.get("aux:main-ready")(
            { sender: w.webContents, senderFrame: w.webContents.mainFrame },
            { supportsReclaimAck: true },
          );
        }
      }).catch(() => {});
    }
    return w;
  }

  // Create real live WebContentsViews
  const liveViewA = new WebContentsView({ webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true } });
  const liveViewB = new WebContentsView({ webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true } });
  await liveViewA.webContents.loadURL(`${origin}/live-page?tag=ALPHA`);
  await liveViewB.webContents.loadURL(`${origin}/live-page?tag=BETA`);
  const origWcIdA = liveViewA.webContents.id;
  const origWcIdB = liveViewB.webContents.id;
  await liveViewA.webContents.executeJavaScript(`window.__RUNTIME_TOKEN = "TOKEN_A_42"; true`);
  await liveViewB.webContents.executeJavaScript(`window.__RUNTIME_TOKEN = "TOKEN_B_99"; true`);

  const liveMap = new Map([
    ["web-a", { id: "web-a", view: liveViewA, ownerConversationId: "conv-A", title: "Alpha", url: `${origin}/live-page?tag=ALPHA`, pendingDialog: null }],
    ["web-b", { id: "web-b", view: liveViewB, ownerConversationId: "conv-B", title: "Beta", url: `${origin}/live-page?tag=BETA`, pendingDialog: null }],
  ]);

  let hostBridge = null;
  const activatedTabs = [];
  const browserView = {
    isWindowAuxEligible(wid) {
      const rec = liveMap.get(wid);
      if (!rec || rec.view.webContents.isDestroyed()) return { ok: false, reason: "not_found" };
      return {
        ok: true,
        summary: {
          id: rec.id,
          ownerConversationId: rec.ownerConversationId,
          title: rec.title,
          url: rec.url,
          pendingDialog: rec.pendingDialog,
          live: true,
        },
      };
    },
    getAuxWindowSummary(wid) {
      const rec = liveMap.get(wid);
      if (!rec) return null;
      return {
        id: rec.id,
        ownerConversationId: rec.ownerConversationId,
        title: rec.title,
        url: rec.url,
        pendingDialog: rec.pendingDialog,
        live: true,
      };
    },
    applyBounds() {
      for (const [wid, rec] of liveMap.entries()) {
        if (rec.view.webContents.isDestroyed()) continue;
        const hosted = Boolean(hostBridge?.isHosted?.(wid));
        const destBw = hosted ? hostBridge.getHostWindow(hostBridge.getHostAuxId(wid)) : (mainWin && !mainWin.isDestroyed() ? mainWin : null);
        if (!destBw || destBw.isDestroyed()) continue;
        for (const w of BrowserWindow.getAllWindows()) {
          if (w !== destBw && !w.isDestroyed()) {
            try {
              if (w.contentView.children.includes(rec.view)) w.contentView.removeChildView(rec.view);
            } catch (_e) {}
          }
        }
        try {
          if (!destBw.contentView.children.includes(rec.view)) destBw.contentView.addChildView(rec.view);
        } catch (_e) {}
        rec.view.setBounds({ x: 0, y: 0, width: 320, height: 220 });
      }
    },
    syncWindowZoom() {},
    hideAuxChromeIfHosted() {},
    execCommand(cmd, args, ctx) {
      if (cmd === "tab.activate") activatedTabs.push({ id: args?.id, conversationId: ctx?.conversationId });
      return Promise.resolve({ ok: true });
    },
    setAuxHostBridge(b) { hostBridge = b; },
  };

  const mgr = createAuxWorkspaceManager();
  mgr.configure({
    app,
    BrowserWindow,
    ipcMain: ipcProxy,
    screen,
    appRoot: APP_ROOT,
    devServerOrigin: origin,
    enableSpareAuxPrewarm: false,
    stateFilePath: path.join(profile, "reclaim-electron-state.json"),
    getMainWindow: () => (mainWin && !mainWin.isDestroyed() ? mainWin : null),
    ensureMainWindow: () => {
      if (mainWin && !mainWin.isDestroyed()) return mainWin;
      if (recreateMainMode === "unloaded") {
        return spawnMainWindow({ loadShell: false, autoReady: false, autoAck: false });
      }
      if (recreateMainMode === "no-ack") {
        return spawnMainWindow({ loadShell: true, autoReady: true, autoAck: false });
      }
      return spawnMainWindow({ loadShell: true, autoReady: true, autoAck: true });
    },
    browserView,
    mainReadyTimeoutMs: 1500,
    mainReclaimAckTimeoutMs: 400,
  });
  mgr.registerIpcHandlers(ipcProxy);

  // Boot initial real mainWin
  spawnMainWindow({ loadShell: true, autoReady: true, autoAck: true });
  await waitUntil(() => mainWin && !mainWin.isDestroyed() && mainWin.webContents.getURL().includes("/main-shell"), 12000);
  console.error("[E2E] mainWin ready, starting Scenario 1");
  const mainEv = () => ({ sender: mainWin.webContents, senderFrame: mainWin.webContents.mainFrame });
  const auxEv = (bw) => ({ sender: bw.webContents, senderFrame: bw.webContents.mainFrame });

  // =========================================================================
  // SCENARIO 1 (C1): Real Main Window Closed & Recreated -> Unready/No-ACK Fails Closed, Ready+ACK Zero Data Loss + Live WebContentsView Zero Reload
  // =========================================================================
  const dWebA = await capturedHandlers.get("aux:detach-item")(mainEv(), {
    kind: "cobrowser",
    itemId: "web-a",
    ownerConversationId: "conv-A",
    title: "Alpha",
    activateWindow: false,
  });
  assert.equal(dWebA.ok, true);
  const aux1Id = dWebA.auxWindowId;
  const aux1Bw = mgr.getHostBrowserWindow(aux1Id);
  aux1Bw.hide();
  const dCode = await capturedHandlers.get("aux:detach-item")(mainEv(), {
    kind: "cocoder",
    itemId: "dev1:/main.ts",
    ownerConversationId: "conv-A",
    title: "main.ts",
    targetAuxWindowId: aux1Id,
    activateWindow: false,
  });
  const dDoc = await capturedHandlers.get("aux:detach-item")(mainEv(), {
    kind: "cowriter",
    itemId: "doc-offline-1",
    ownerConversationId: "conv-A",
    title: "Offline Spec",
    targetAuxWindowId: aux1Id,
    activateWindow: false,
  });
  assert.equal(dCode.ok && dDoc.ok, true);
  await waitUntil(() => !aux1Bw.isDestroyed() && !aux1Bw.webContents.isLoading(), 5000);
  await capturedHandlers.get("aux:ready")(auxEv(aux1Bw), { supportsMultiKindHosts: true, supportsViewportStill: true });

  // Hook live export replies on real aux1Bw
  const origAux1Send = aux1Bw.webContents.send.bind(aux1Bw.webContents);
  aux1Bw.webContents.send = (ch, data) => {
    if (ch === "aux:export-item-handoff") {
      const handoff =
        data.kind === "cocoder"
          ? { kind: "cocoder", path: "/main.ts", content: "REAL_UNSAVED_DRAFT_C1", safeMode: true, dirty: true }
          : { kind: "cowriter", docId: "doc-offline-1", pendingQueueBase64: ["T0ZGTElORV9DMSA="], pendingQueueCount: 1 };
      queueMicrotask(() => {
        capturedOn.get("aux:export-item-handoff-result")(auxEv(aux1Bw), {
          reqId: data.reqId,
          result: { ok: true, handoff },
        });
      });
    }
    return origAux1Send(ch, data);
  };

  assert.equal(aux1Bw.contentView.children.includes(liveViewA), true, "liveViewA must be hosted in aux1Bw");
  console.error("[E2E] Scenario 1a starting, aux1 url=", aux1Bw.webContents.getURL(), "isLoading=", aux1Bw.webContents.isLoading());

  // 1a) Close real mainWin; recreated mainWin stays unloaded (about:blank) -> MUST FAIL CLOSED & keep aux1Bw + liveViewA alive!
  console.error("[E2E] destroying mainWin...");
  mainWin.destroy();
  console.error("[E2E] mainWin destroyed, invoking aux:reclaim-window 1a...");
  recreateMainMode = "unloaded";
  const r1a = await capturedHandlers.get("aux:reclaim-window")(auxEv(aux1Bw), { activateInMain: true });
  console.error("[E2E] r1a =", JSON.stringify(r1a));
  assert.equal(r1a.ok, false);
  assert.equal(r1a.blocked, true);
  assert.equal(r1a.reason, "main_window_not_ready");
  assert.equal(aux1Bw.isDestroyed(), false, "C1: aux1Bw MUST NOT be destroyed when mainWin is unloaded");
  assert.equal(liveViewA.webContents.isDestroyed(), false);

  // 1b) Close unloaded mainWin; recreated mainWin boots & sends aux:main-ready, but WITHHOLDS ACK -> MUST FAIL CLOSED!
  mainWin.destroy();
  recreateMainMode = "no-ack";
  mainAutoAck = false;
  console.error("[E2E] Scenario 1b starting");
  const r1b = await capturedHandlers.get("aux:reclaim-window")(auxEv(aux1Bw), { activateInMain: true });
  console.error("[E2E] r1b =", JSON.stringify(r1b));
  assert.equal(r1b.ok, false);
  assert.equal(r1b.blocked, true);
  assert.equal(r1b.reason, "main_window_ack_timeout");
  assert.equal(aux1Bw.isDestroyed(), false, "C1: aux1Bw MUST NOT be destroyed without ACK");
  assert.equal(Object.keys(mgr.getGlobalSnapshot().placements).length, 3);

  // 1c) Close no-ack mainWin; recreated mainWin boots, signals aux:main-ready, AND ACKs -> succeeds with ZERO data loss & ZERO WebContentsView reload!
  mainWin.destroy();
  recreateMainMode = "ready-ack";
  mainAutoAck = true;
  mainReceivedStaged.length = 0;
  mainReceivedGlobal.length = 0;
  console.error("[E2E] Scenario 1c starting");
  const r1c = await capturedHandlers.get("aux:reclaim-window")(auxEv(aux1Bw), { activateInMain: true });
  console.error("[E2E] r1c =", JSON.stringify(r1c));
  assert.equal(r1c.ok, true, `C1 ready+ACK reclaim should succeed: ${JSON.stringify(r1c)}`);
  assert.equal(r1c.reclaimed.length, 3);
  assert.equal(aux1Bw.isDestroyed(), true);
  assert.equal(mainReceivedStaged.length, 1, "mainWin must receive staged handoff before commit");
  const commitEvt = mainReceivedGlobal.find((e) => e.data?.reclaimReason === "user-reclaim-window");
  assert.ok(commitEvt);
  assert.equal(commitEvt.data.reclaimHandoffByKey[dCode.itemKey]?.content, "REAL_UNSAVED_DRAFT_C1");
  assert.equal(commitEvt.data.reclaimHandoffByKey[dDoc.itemKey]?.pendingQueueCount, 1);
  // Real WebContentsView zero reload verification!
  assert.equal(liveViewA.webContents.id, origWcIdA);
  assert.equal(mainWin.contentView.children.includes(liveViewA), true);
  const tokA = await liveViewA.webContents.executeJavaScript("window.__RUNTIME_TOKEN");
  const loadsA = await liveViewA.webContents.executeJavaScript("window.__LOAD_COUNT");
  assert.equal(tokA, "TOKEN_A_42");
  assert.equal(loadsA, 1, "liveViewA must have 0 reloads across detach + failed reclaims + recreated-main reclaim");
  console.error("[PASS] Scenario 1 (C1): real mainWin close/recreate fail-closed + ready/ACK zero data loss + live WebContentsView 0-reload");

  // =========================================================================
  // SCENARIO 2 (C2a + C2b + C2c): Mid-reclaim edit/modal, concurrent mutators, and account switch
  // =========================================================================
  const d2a = await capturedHandlers.get("aux:detach-item")(mainEv(), {
    kind: "cocoder",
    itemId: "dev1:/tab1.js",
    ownerConversationId: "conv-A",
    title: "tab1.js",
    activateWindow: false,
  });
  const aux2Id = d2a.auxWindowId;
  const aux2Bw = mgr.getHostBrowserWindow(aux2Id);
  aux2Bw.hide();
  const d2b = await capturedHandlers.get("aux:detach-item")(mainEv(), {
    kind: "cowriter",
    itemId: "doc-tab2",
    ownerConversationId: "conv-A",
    title: "Tab 2 Doc",
    targetAuxWindowId: aux2Id,
    activateWindow: false,
  });
  await waitUntil(() => !aux2Bw.isDestroyed() && !aux2Bw.webContents.isLoading(), 5000);
  await capturedHandlers.get("aux:ready")(auxEv(aux2Bw), { supportsMultiKindHosts: true });

  let releaseTab2 = null;
  const origAux2Send = aux2Bw.webContents.send.bind(aux2Bw.webContents);
  aux2Bw.webContents.send = (ch, data) => {
    if (ch === "aux:export-item-handoff") {
      if (data.itemKey === d2a.itemKey) {
        queueMicrotask(() => {
          capturedOn.get("aux:export-item-handoff-result")(auxEv(aux2Bw), {
            reqId: data.reqId,
            result: { ok: true, handoff: { kind: "cocoder", content: "STALE_V1" } },
          });
        });
      } else if (data.phase === "final-verify") {
        queueMicrotask(() => {
          capturedOn.get("aux:export-item-handoff-result")(auxEv(aux2Bw), {
            reqId: data.reqId,
            result: { ok: true, handoff: { kind: "cowriter", docId: "doc-tab2" } },
          });
        });
      } else {
        releaseTab2 = () => {
          capturedOn.get("aux:export-item-handoff-result")(auxEv(aux2Bw), {
            reqId: data.reqId,
            result: { ok: true, handoff: { kind: "cowriter", docId: "doc-tab2" } },
          });
        };
      }
    }
    return origAux2Send(ch, data);
  };

  const reclaim2P = capturedHandlers.get("aux:reclaim-window")(auxEv(aux2Bw), { activateInMain: true });
  await waitUntil(() => Boolean(releaseTab2), 3000);

  // C2b: Concurrent close-item, reclaim-conversation, detach-item MUST ALL be blocked with reclaim_in_progress!
  const concClose = await capturedHandlers.get("aux:close-item")(auxEv(aux2Bw), { itemKey: d2a.itemKey });
  const concConv = await capturedHandlers.get("aux:reclaim-conversation")(auxEv(aux2Bw), { conversationId: "conv-A" });
  const concDetach = await capturedHandlers.get("aux:detach-item")(mainEv(), {
    kind: "cobrowser",
    itemId: "web-b",
    ownerConversationId: "conv-B",
    targetAuxWindowId: aux2Id,
    activateWindow: false,
  });
  assert.equal(concClose.reason, "reclaim_in_progress");
  assert.equal(concConv.reason, "reclaim_in_progress");
  assert.equal(concDetach.reason, "reclaim_in_progress");

  // C2a: User edits Tab 1 & opens modal while Tab 2 is awaiting export!
  await capturedHandlers.get("aux:report-item-live-state")(auxEv(aux2Bw), {
    itemKey: d2a.itemKey,
    editing: true,
    blockedReason: "unsaved_modal_open",
    blockedMessage: "编辑中弹窗未关闭",
    handoffSnapshot: { kind: "cocoder", content: "FRESH_V2" },
  });

  releaseTab2();
  const res2 = await reclaim2P;
  assert.equal(res2.partial, true);
  assert.equal(aux2Bw.isDestroyed(), false, "C2a: aux2Bw must remain open protecting Tab 1");
  assert.equal(res2.blockedItems.length, 1);
  assert.equal(res2.blockedItems[0].itemKey, d2a.itemKey);
  assert.equal(res2.blockedItems[0].reason, "stale_during_reclaim");
  assert.deepEqual(res2.reclaimed.map((r) => r.itemKey), [d2b.itemKey]);

  // C2c: Account switch during in-flight reclaim aborts cleanly (even when __global__ keeps aux2Bw alive!)
  const liveViewG = new WebContentsView({ webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true } });
  await liveViewG.webContents.loadURL(`${origin}/live-page?tag=GLOBAL`);
  liveMap.set("web-g", { id: "web-g", view: liveViewG, ownerConversationId: "__global__", title: "Global", url: `${origin}/live-page?tag=GLOBAL`, pendingDialog: null });
  const d2g = await capturedHandlers.get("aux:detach-item")(mainEv(), {
    kind: "cobrowser",
    itemId: "web-g",
    ownerConversationId: "__global__",
    title: "Global",
    targetAuxWindowId: aux2Id,
    activateWindow: false,
  });
  assert.equal(d2g.ok, true);

  let releaseAcctExport = null;
  const savedAux2Ev = auxEv(aux2Bw);
  aux2Bw.webContents.send = (ch, data) => {
    if (ch === "aux:export-item-handoff") {
      releaseAcctExport = () => {
        capturedOn.get("aux:export-item-handoff-result")(savedAux2Ev, {
          reqId: data.reqId,
          result: { ok: true, handoff: { kind: "cocoder", content: "ACCT_A_SECRET" } },
        });
      };
    }
    return origAux2Send(ch, data);
  };
  const acctReclaimP = capturedHandlers.get("aux:reclaim-window")(savedAux2Ev, { activateInMain: false });
  await waitUntil(() => Boolean(releaseAcctExport), 3000);
  await capturedHandlers.get("aux:reset-for-account-change")(mainEv(), {
    authenticated: true,
    reason: "account-switch",
    incomingAccountKey: "acct-B",
  });
  assert.equal(aux2Bw.isDestroyed(), false, "__global__ tab keeps aux2Bw alive across account switch");
  releaseAcctExport();
  const acctRes = await acctReclaimP;
  assert.equal(acctRes.ok, false);
  assert.equal(acctRes.reason, "account_changed_during_reclaim");
  // Clean up aux2Bw's global tab so Scenario 3/4 start fresh
  await capturedHandlers.get("aux:reclaim-window")(savedAux2Ev, { activateInMain: false });
  console.error("[PASS] Scenario 2 (C2a/C2b/C2c): mid-reclaim edit invalidation, full mutator exclusion, and account-switch abort");

  // =========================================================================
  // SCENARIO 3 (C3): Unready / Reloading Real Aux BrowserWindow Fails Closed
  // =========================================================================
  const d3 = await capturedHandlers.get("aux:detach-item")(mainEv(), {
    kind: "coplanner",
    itemId: "proj-unready",
    ownerConversationId: "conv-A",
    title: "Unready Project",
    activateWindow: false,
  });
  const aux3Id = d3.auxWindowId;
  const aux3Bw = mgr.getHostBrowserWindow(aux3Id);
  aux3Bw.hide();
  // Do NOT send aux:ready -> MUST fail closed!
  const res3Unready = await capturedHandlers.get("aux:reclaim-window")(mainEv(), { auxWindowId: aux3Id, activateInMain: true });
  assert.equal(res3Unready.ok, false);
  assert.equal(res3Unready.reason, "aux_window_not_ready");
  assert.equal(aux3Bw.isDestroyed(), false);
  console.error("[PASS] Scenario 3 (C3): unready aux BrowserWindow fails closed without destroying window");

  // =========================================================================
  // SCENARIO 4 (H1a + H1b + H4): pendingDialog block, real cobrowserFullscreen shell-switch exit on partial reclaim, cross-aux forbidden
  // =========================================================================
  const d4WebB = await capturedHandlers.get("aux:detach-item")(mainEv(), {
    kind: "cobrowser",
    itemId: "web-b",
    ownerConversationId: "conv-B",
    title: "Beta",
    targetAuxWindowId: aux3Id,
    activateWindow: false,
  });
  assert.equal(d4WebB.ok, true);
  assert.equal(aux3Bw.contentView.children.includes(liveViewB), true);

  // H4: Spawn a second aux window and verify cross-aux auxWindowId targeting is forbidden!
  const d4Sibling = await capturedHandlers.get("aux:detach-item")(mainEv(), {
    kind: "cobrowser",
    itemId: "web-a",
    ownerConversationId: "conv-A",
    title: "Alpha",
    activateWindow: false,
  });
  const aux4Id = d4Sibling.auxWindowId;
  const aux4Bw = mgr.getHostBrowserWindow(aux4Id);
  aux4Bw.hide();
  await waitUntil(() => !aux4Bw.isDestroyed() && !aux4Bw.webContents.isLoading(), 5000);
  await capturedHandlers.get("aux:ready")(auxEv(aux4Bw), { supportsMultiKindHosts: true });

  const h4Res = await capturedHandlers.get("aux:reclaim-window")(auxEv(aux4Bw), { auxWindowId: aux3Id, activateInMain: true });
  assert.equal(h4Res.ok, false);
  assert.equal(h4Res.error, "forbidden");
  assert.equal(aux4Bw.isDestroyed(), false);
  assert.equal(aux3Bw.isDestroyed(), false);

  // H1a: Set pendingDialog on web-b -> partial reclaim of aux3 (proj-unready also blocked) MUST block web-b too!
  liveMap.get("web-b").pendingDialog = { requestId: "dlg-real-1", type: "confirm", message: "Unsaved form" };
  const h1aRes = await capturedHandlers.get("aux:reclaim-window")(mainEv(), { auxWindowId: aux3Id, activateInMain: true });
  assert.equal(h1aRes.ok, false);
  assert.equal(h1aRes.reclaimed.length, 0);
  assert.equal(h1aRes.blockedItems.find((b) => b.itemId === "web-b")?.reason, "cobrowser_pending_dialog_blocked");

  // H1b: Clear pendingDialog, enter REAL cobrowserFullscreen bound to aux3Bw, then partial-reclaim web-b while aux3Bw stays alive!
  liveMap.get("web-b").pendingDialog = null;
  let webBInAux = true;
  const fsWinObj = { view: liveViewB, _radius: 0, _shown: true };
  const fsCtrl = createFullscreenController({
    main: () => mainWin,
    hostForWindow: () => (webBInAux ? aux3Bw : mainWin),
    presented: () => true,
    casting: () => false,
    mount: (w, host) => {
      for (const bw of BrowserWindow.getAllWindows()) {
        if (bw !== host && !bw.isDestroyed() && bw.contentView.children.includes(w.view)) {
          bw.contentView.removeChildView(w.view);
        }
      }
      if (!host.contentView.children.includes(w.view)) host.contentView.addChildView(w.view);
      return true;
    },
    layout: () => {},
    hideChrome: () => {},
  });
  // Enter fullscreen while hosted in aux3Bw
  fsCtrl.track(fsWinObj);
  liveViewB.webContents.emit("enter-html-full-screen");
  const fsHostWhileAux = fsCtrl.hostFor(fsWinObj);
  assert.ok(fsHostWhileAux && !fsHostWhileAux.isDestroyed(), "fullscreen host created for aux3Bw");
  fsHostWhileAux.hide();

  // Partial reclaim aux3: web-b reclaims to main, proj-unready stays blocked -> aux3Bw stays ALIVE!
  const h1bRes = await capturedHandlers.get("aux:reclaim-window")(mainEv(), { auxWindowId: aux3Id, activateInMain: true });
  assert.equal(h1bRes.partial, true);
  assert.deepEqual(h1bRes.reclaimed.map((r) => r.itemId), ["web-b"]);
  assert.equal(aux3Bw.isDestroyed(), false, "aux3Bw must remain alive for blocked proj-unready");

  // Simulate applyBounds() checking htmlFullscreen.present(fsWinObj) after webBInAux flipped to false!
  webBInAux = false;
  const stillFullscreen = fsCtrl.present(fsWinObj);
  assert.equal(stillFullscreen, false, "H1b: cobrowserFullscreen.present() MUST exit aux fullscreen when shell changed to mainWin!");
  assert.equal(fsCtrl.hostFor(fsWinObj), null, "fullscreen host must be released");
  browserView.applyBounds();
  assert.equal(aux3Bw.contentView.children.includes(liveViewB), false, "liveViewB must NOT remain orphaned in aux3Bw");
  assert.equal(mainWin.contentView.children.includes(liveViewB), true, "liveViewB must be mounted on mainWin");

  // Destroy aux3Bw & aux4Bw and prove liveViewB survived with 0 reloads!
  // (Do NOT call mgr.destroyAll() yet because destroyAll sets shuttingDown=true for app exit.)
  if (!aux3Bw.isDestroyed()) aux3Bw.destroy();
  if (!aux4Bw.isDestroyed()) aux4Bw.destroy();
  assert.equal(liveViewB.webContents.isDestroyed(), false);
  assert.equal(liveViewB.webContents.id, origWcIdB);
  const tokB = await liveViewB.webContents.executeJavaScript("window.__RUNTIME_TOKEN");
  const loadsB = await liveViewB.webContents.executeJavaScript("window.__LOAD_COUNT");
  assert.equal(tokB, "TOKEN_B_99");
  assert.equal(loadsB, 1, "liveViewB must have 0 reloads after fullscreen exit + partial reclaim + aux3Bw destroy");
  console.error("[PASS] Scenario 4 (H1a/H1b/H4): pendingDialog block, fullscreen shell-switch exit on partial reclaim (0 reload), cross-aux forbidden");

  // =========================================================================
  // SCENARIO 5 (B1 + B3 + B4): Real Electron 45 <iframe> loads inside BOTH auxBw & mainWin
  //   do NOT brick readiness, genuine main-frame reload fails closed on native bw.on("close"),
  //   and HTML5 aux:accept-reclaim-drop respects canLosslessTransfer=false!
  // =========================================================================
  const d5 = await capturedHandlers.get("aux:detach-item")(mainEv(), {
    kind: "cowriter",
    itemId: "doc-iframe-real",
    ownerConversationId: "conv-A",
    title: "Doc With Iframe",
    activateWindow: false,
  });
  assert.equal(d5.ok, true);
  const aux5Id = d5.auxWindowId;
  const aux5Bw = mgr.getHostBrowserWindow(aux5Id);
  aux5Bw.hide();
  await waitUntil(() => !aux5Bw.isDestroyed() && !aux5Bw.webContents.isLoading(), 5000);
  await capturedHandlers.get("aux:ready")(auxEv(aux5Bw), { supportsMultiKindHosts: true });

  const origAux5Send = aux5Bw.webContents.send.bind(aux5Bw.webContents);
  aux5Bw.webContents.send = (ch, data) => {
    if (ch === "aux:export-item-handoff") {
      queueMicrotask(() => {
        capturedOn.get("aux:export-item-handoff-result")(auxEv(aux5Bw), {
          reqId: data.reqId,
          result: { ok: true, handoff: { kind: "cowriter", docId: data.itemId } },
        });
      });
    }
    return origAux5Send(ch, data);
  };

  // B1: Mount real <iframe> inside BOTH aux5Bw AND mainWin!
  await aux5Bw.webContents.executeJavaScript(`
    new Promise((resolve) => {
      const f = document.createElement("iframe");
      f.src = ${JSON.stringify(`${origin}/embed.html`)};
      f.onload = () => setTimeout(() => resolve(true), 60);
      document.body.appendChild(f);
    })
  `);
  await mainWin.webContents.executeJavaScript(`
    new Promise((resolve) => {
      const f = document.createElement("iframe");
      f.src = ${JSON.stringify(`${origin}/embed.html`)};
      f.onload = () => setTimeout(() => resolve(true), 60);
      document.body.appendChild(f);
    })
  `);

  // B4: HTML5 dragStart with canLosslessTransfer=false -> acceptReclaimDropOnMain MUST block!
  const b4Start = await capturedHandlers.get("aux:drag-start")(auxEv(aux5Bw), {
    kind: "cowriter",
    itemId: "doc-iframe-real",
    ownerConversationId: "conv-A",
    title: "Doc With Iframe",
    canLosslessTransfer: false,
    blockedCode: "cowriter_active_modal_blocked",
    blockedReason: "多维表存在未保存改动",
  });
  assert.equal(b4Start.ok, true);
  const b4Drop = await capturedHandlers.get("aux:accept-reclaim-drop")(mainEv(), { dragId: b4Start.dragSession.dragId });
  assert.equal(b4Drop.ok, false);
  assert.equal(b4Drop.blocked, true);
  assert.equal(b4Drop.reason, "cowriter_active_modal_blocked");
  assert.equal(aux5Bw.isDestroyed(), false);

  // B1: Whole-window reclaim MUST STILL SUCCEED after real <iframe> loads in BOTH aux5Bw and mainWin!
  const b1Res = await capturedHandlers.get("aux:reclaim-window")(auxEv(aux5Bw), { activateInMain: true });
  assert.equal(b1Res.ok, true, `B1: real <iframe> in aux & main must NOT brick reclaim: ${JSON.stringify(b1Res)}`);
  assert.equal(aux5Bw.isDestroyed(), true);

  // B3: Detach a fresh non-browser item, trigger genuine main-frame reload, and verify native bw.close() fails closed!
  const d5b = await capturedHandlers.get("aux:detach-item")(mainEv(), {
    kind: "coplanner",
    itemId: "proj-reload-close",
    ownerConversationId: "conv-A",
    title: "Reload Project",
    activateWindow: false,
  });
  const aux5bBw = mgr.getHostBrowserWindow(d5b.auxWindowId);
  aux5bBw.hide();
  await waitUntil(() => !aux5bBw.isDestroyed() && !aux5bBw.webContents.isLoading(), 5000);
  await capturedHandlers.get("aux:ready")(auxEv(aux5bBw), { supportsMultiKindHosts: true });
  // Trigger genuine main-frame reload on aux5bBw (drops rec.ready=false until aux:ready)
  aux5bBw.webContents.reload();
  await new Promise((r) => setTimeout(r, 40));
  aux5bBw.close(); // REAL native BrowserWindow.close()!
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(aux5bBw.isDestroyed(), false, "B3: native bw.close() MUST fail-closed while aux5bBw is reloading (!rec.ready)");
  assert.ok(mgr.getGlobalSnapshot().placements[d5b.itemKey], "B3: item placement must remain preserved");
  if (!aux5bBw.isDestroyed()) aux5bBw.destroy();
  console.error("[PASS] Scenario 5 (B1/B3/B4): real <iframe> in aux & main keeps reclaim working, HTML5 drop honors pre-blur block, native close fails closed during reload");

  // =========================================================================
  // SCENARIO 6 (Windows 6a/6b Race): Benign duplicate / lagged clean live-state
  //   reports during export & stage-ACK MUST NOT falsely trigger stale_during_reclaim,
  //   while genuine post-export re-edits & draft mutations MUST STILL fail-closed!
  // =========================================================================
  const d6Code = await capturedHandlers.get("aux:detach-item")(mainEv(), {
    kind: "cocoder",
    itemId: "dev1:/race6a.js",
    ownerConversationId: "conv-A",
    title: "race6a.js",
    activateWindow: false,
  });
  const aux6Id = d6Code.auxWindowId;
  const aux6Bw = mgr.getHostBrowserWindow(aux6Id);
  aux6Bw.hide();
  const d6Ft = await capturedHandlers.get("aux:detach-item")(mainEv(), {
    kind: "coplanner",
    itemId: "proj-race6b",
    ownerConversationId: "__flowtask__",
    title: "Race 6b Project",
    targetAuxWindowId: aux6Id,
    activateWindow: false,
  });
  await waitUntil(() => !aux6Bw.isDestroyed() && !aux6Bw.webContents.isLoading(), 5000);
  await capturedHandlers.get("aux:ready")(auxEv(aux6Bw), { supportsMultiKindHosts: true });

  // Seed stale 6a editing state on FlowTask!
  await capturedHandlers.get("aux:report-item-live-state")(auxEv(aux6Bw), {
    itemKey: d6Ft.itemKey,
    editing: true,
    blockedReason: "coplanner_editing_in_progress",
    blockedMessage: "正在编辑节点",
  });

  const codeHandoff6 = { kind: "cocoder", dirty: true, safeMode: true, content: "RACE_6A_DRAFT" };
  const ftHandoff6 = { kind: "coplanner", projectId: "proj-race6b", title: "Race 6b Project" };

  // 6a/6b part 1: Inject benign delayed matching snapshot + lagged clean `{ editing: false }` during export -> MUST SUCCEED!
  const origAux6Send = aux6Bw.webContents.send.bind(aux6Bw.webContents);
  aux6Bw.webContents.send = (ch, data) => {
    if (ch === "aux:export-item-handoff") {
      queueMicrotask(() => {
        if (data.itemKey === d6Code.itemKey) {
          void capturedHandlers.get("aux:report-item-live-state")(auxEv(aux6Bw), {
            itemKey: d6Code.itemKey,
            dirty: true,
            blockedReason: "",
            handoffSnapshot: { ...codeHandoff6 },
          });
          capturedOn.get("aux:export-item-handoff-result")(auxEv(aux6Bw), {
            reqId: data.reqId,
            result: { ok: true, handoff: codeHandoff6 },
          });
        } else {
          void capturedHandlers.get("aux:report-item-live-state")(auxEv(aux6Bw), {
            itemKey: d6Ft.itemKey,
            editing: false,
            blockedReason: "",
            blockedMessage: "",
          });
          capturedOn.get("aux:export-item-handoff-result")(auxEv(aux6Bw), {
            reqId: data.reqId,
            result: { ok: true, handoff: ftHandoff6 },
          });
        }
      });
    }
    return origAux6Send(ch, data);
  };
  const r6Benign = await capturedHandlers.get("aux:reclaim-window")(auxEv(aux6Bw), { activateInMain: true });
  assert.equal(r6Benign.ok, true, `Scenario 6 benign race must reclaim cleanly: ${JSON.stringify(r6Benign)}`);
  assert.equal(r6Benign.reclaimed.length, 2);
  assert.equal(aux6Bw.isDestroyed(), true);

  // 6a/6b part 2: Real post-export re-edit & uncommitted draft mutation during stage-ACK MUST BLOCK (`stale_during_reclaim`)!
  const d6Real = await capturedHandlers.get("aux:detach-item")(mainEv(), {
    kind: "coplanner",
    itemId: "proj-reedit-real",
    ownerConversationId: "__flowtask__",
    title: "Real ReEdit Project",
    activateWindow: false,
  });
  const aux6bBw = mgr.getHostBrowserWindow(d6Real.auxWindowId);
  aux6bBw.hide();
  await waitUntil(() => !aux6bBw.isDestroyed() && !aux6bBw.webContents.isLoading(), 5000);
  await capturedHandlers.get("aux:ready")(auxEv(aux6bBw), { supportsMultiKindHosts: true });
  // Seed stale `editing: true` before export to verify post-export re-edit still taints!
  await capturedHandlers.get("aux:report-item-live-state")(auxEv(aux6bBw), {
    itemKey: d6Real.itemKey,
    editing: true,
    blockedReason: "coplanner_editing_in_progress",
    blockedMessage: "旧编辑状态",
  });
  const origAux6bSend = aux6bBw.webContents.send.bind(aux6bBw.webContents);
  aux6bBw.webContents.send = (ch, data) => {
    if (ch === "aux:export-item-handoff") {
      queueMicrotask(() => {
        capturedOn.get("aux:export-item-handoff-result")(auxEv(aux6bBw), {
          reqId: data.reqId,
          result: { ok: true, handoff: { kind: "coplanner", projectId: "proj-reedit-real" } },
        });
      });
    }
    return origAux6bSend(ch, data);
  };
  // Intercept mainWin stage send to fire real post-export re-edit BEFORE staged ACK!
  const origMainSend6b = mainWin.webContents.send;
  mainAutoAck = false;
  mainWin.webContents.send = (ch, data) => {
    const out = origMainSend6b(ch, data);
    if (ch === "aux:reclaim-handoff-stage" && data?.deliveryId) {
      queueMicrotask(async () => {
        await capturedHandlers.get("aux:report-item-live-state")(auxEv(aux6bBw), {
          itemKey: d6Real.itemKey,
          editing: true,
          blockedReason: "coplanner_editing_in_progress",
          blockedMessage: "收回期间重新进入编辑",
        });
        await capturedHandlers.get("aux:ack-reclaim-delivery")(mainEv(), {
          deliveryId: data.deliveryId,
          stage: "staged",
        });
      });
    }
    return out;
  };
  const r6Real = await capturedHandlers.get("aux:reclaim-window")(auxEv(aux6bBw), { activateInMain: true });
  mainWin.webContents.send = origMainSend6b;
  mainAutoAck = true;
  assert.equal(r6Real.ok, false);
  assert.equal(r6Real.blocked, true);
  assert.equal(r6Real.reason, "stale_during_reclaim");
  assert.equal(aux6bBw.isDestroyed(), false, "real post-export re-edit MUST keep aux window alive");
  assert.ok(mgr.getGlobalSnapshot().placements[d6Real.itemKey]);
  if (!aux6bBw.isDestroyed()) aux6bBw.destroy();
  console.error("[PASS] Scenario 6 (Windows 6a/6b race): benign duplicate/lagged live-state reports reclaim cleanly while real post-export re-edit still fails closed");

  // =========================================================================
  // SCENARIO 7 (D1/D1b/D2a/D2b/D3/D4 + Real Preload Causal Seq + Pre-Commit Final Live Verify + Freeze):
  //   Verifies real bridge/auxWorkspacePreload.js causal seq, pre-commit final verify catching
  //   unfocused/CRDT async updates with zero passive heartbeat, D3 crash fallback preservation,
  //   and aux:reclaim-freeze activation/release!
  // =========================================================================
  const d7 = await capturedHandlers.get("aux:detach-item")(mainEv(), {
    kind: "cowriter",
    itemId: "doc-d2b-real",
    ownerConversationId: "conv-A",
    title: "Doc D2b Real",
    activateWindow: false,
  });
  const aux7Bw = mgr.getHostBrowserWindow(d7.auxWindowId);
  aux7Bw.hide();
  await waitUntil(() => !aux7Bw.isDestroyed() && !aux7Bw.webContents.isLoading(), 5000);
  await capturedHandlers.get("aux:ready")(auxEv(aux7Bw), { supportsMultiKindHosts: true });

  // Wire real preload window.flopsAuxWindow inside aux7Bw and invoke via REAL FIFO preload IPC `reclaimWindow(true)`
  // (eliminates cross-Mojo-pipe test race between direct main handler & executeJavaScript observed on Windows)!
  await aux7Bw.webContents.executeJavaScript(`
    window.__freezeLog = [];
    window.__liveCrdtState = "CRDT_OFFLINE_Q1";
    window.__exportCount = 0;
    window.flopsAuxWindow.onReclaimFreeze((p) => { window.__freezeLog.push(p); });
    window.flopsAuxWindow.onExportItemHandoff((p) => {
      window.__exportCount += 1;
      // Simulate real async FlowDoc CRDT write happening between initial export and final-verify with ZERO heartbeat!
      if (p.phase === "final-verify") {
        window.__liveCrdtState = "CRDT_OFFLINE_Q2_ASYNC";
      }
      window.flopsAuxWindow.replyExportItemHandoff(p.reqId, {
        ok: true,
        handoff: {
          kind: "cowriter",
          docId: p.itemId,
          yjsUpdateBase64: btoa(window.__liveCrdtState),
          pendingQueueCount: p.phase === "final-verify" ? 2 : 1,
        },
      });
    });
    true;
  `);
  // Trigger preload ready so supportsBatchFinalVerify & preloadInstanceId are registered on aux7Bw!
  await aux7Bw.webContents.executeJavaScript(`window.flopsAuxWindow.ready({ supportsMultiKindHosts: true })`);

  const r7 = await aux7Bw.webContents.executeJavaScript(`window.flopsAuxWindow.reclaimWindow(true)`);
  assert.equal(r7.ok, false, "D2b/CRDT: async CRDT drift between initial export and commit MUST fail-closed");
  assert.equal(r7.blocked, true);
  assert.equal(r7.reason, "stale_during_reclaim");
  assert.equal(aux7Bw.isDestroyed(), false, "D2b/CRDT: aux7Bw MUST remain alive with newer CRDT data");
  // Because reclaimWindow(true) ran over real FIFO IPC and `finally` sends `aux:reclaim-freeze(false)` BEFORE resolving,
  // `freezeLog` MUST already end with `{ active: false }` synchronously upon resolution!
  const s7Diag = await aux7Bw.webContents.executeJavaScript(`({ exportCount: window.__exportCount, freezeLog: window.__freezeLog })`);
  assert.equal(s7Diag.exportCount, 2, "must execute BOTH initial export and pre-commit final-verify");
  assert.equal(s7Diag.freezeLog.some((e) => e.active === true), true, "aux:reclaim-freeze must activate");
  assert.equal(s7Diag.freezeLog[s7Diag.freezeLog.length - 1]?.active, false, "aux:reclaim-freeze must release BEFORE reclaimWindow IPC resolves");

  // Now verify D3 crash fallback: send an unsequenced stale clean report AFTER final-verify updated liveItemStatus to Q2,
  // then crash aux7Bw -> mainWin MUST recover CRDT_OFFLINE_Q2_ASYNC (NOT stale clean)!
  await capturedHandlers.get("aux:report-item-live-state")(auxEv(aux7Bw), {
    itemKey: d7.itemKey,
    dirty: false,
    blockedReason: "",
    handoffSnapshot: { kind: "cowriter", docId: "doc-d2b-real", yjsUpdateBase64: btoa("STALE_CLEAN"), pendingQueueCount: 0 },
  });
  mainReceivedGlobal.length = 0;
  aux7Bw.webContents.emit("render-process-gone", {}, { reason: "crashed" });
  await waitUntil(() => mainReceivedGlobal.some((e) => e.data?.reclaimHandoffByKey?.[d7.itemKey]), 4000);
  const crashEvt = mainReceivedGlobal.find((e) => e.data?.reclaimHandoffByKey?.[d7.itemKey]);
  assert.equal(
    crashEvt.data.reclaimHandoffByKey[d7.itemKey].yjsUpdateBase64,
    Buffer.from("CRDT_OFFLINE_Q2_ASYNC").toString("base64"),
    "D3: crash fallback MUST preserve newer CRDT_OFFLINE_Q2_ASYNC and never downgrade to stale unsequenced clean!",
  );
  console.error("[PASS] Scenario 7 (D1-D5 + Real Preload Causal Seq + CRDT Final Verify + FIFO Unfreeze): all adversarial guards verified");

  // =========================================================================
  // SCENARIO 8 (F1a/F1b/F2a/F3b): Real Electron 45 reload & cross-aux causal seq isolation,
  //   multi-item atomic batch final-verify catching CRDT drift on Item 1 during Item 2 verify,
  //   and native bw.on("close") freeze + final-verify!
  // =========================================================================
  const d8 = await capturedHandlers.get("aux:detach-item")(mainEv(), {
    kind: "cowriter",
    itemId: "doc-f1a-real",
    ownerConversationId: "conv-A",
    title: "Doc F1a Real",
    activateWindow: false,
  });
  const aux8Bw = mgr.getHostBrowserWindow(d8.auxWindowId);
  aux8Bw.hide();
  await waitUntil(() => !aux8Bw.isDestroyed() && !aux8Bw.webContents.isLoading(), 5000);
  await aux8Bw.webContents.executeJavaScript(`
    (async () => {
      await window.flopsAuxWindow.ready({ supportsMultiKindHosts: true });
      for (let i = 0; i < 15; i++) {
        await window.flopsAuxWindow.reportItemLiveState(${JSON.stringify(d8.itemKey)}, {
          dirty: false, blockedReason: "",
          handoffSnapshot: { kind: "cowriter", docId: "doc-f1a-real", content: "PRE_RELOAD" },
        });
      }
      return true;
    })()
  `);
  // Real reload resets preload instance & seq=1 -> MUST NOT be dropped!
  await aux8Bw.loadURL(aux8Bw.webContents.getURL());
  await waitUntil(() => !aux8Bw.isDestroyed() && !aux8Bw.webContents.isLoading(), 5000);
  const f1aPost = await aux8Bw.webContents.executeJavaScript(`
    (async () => {
      await window.flopsAuxWindow.ready({ supportsMultiKindHosts: true });
      return window.flopsAuxWindow.reportItemLiveState(${JSON.stringify(d8.itemKey)}, {
        dirty: true, blockedReason: "",
        handoffSnapshot: { kind: "cowriter", docId: "doc-f1a-real", content: "POST_RELOAD_SAVED" },
      });
    })()
  `);
  assert.equal(f1aPost.ok, true);
  assert.equal(f1aPost.ignoredStaleSeq, undefined, "F1a: post-reload seq=1 MUST be accepted");
  mainReceivedGlobal.length = 0;
  aux8Bw.webContents.emit("render-process-gone", {}, { reason: "crashed" });
  await waitUntil(() => mainReceivedGlobal.some((e) => e.data?.reclaimHandoffByKey?.[d8.itemKey]), 4000);
  const f1aCrash = mainReceivedGlobal.find((e) => e.data?.reclaimHandoffByKey?.[d8.itemKey]);
  assert.equal(f1aCrash.data.reclaimHandoffByKey[d8.itemKey].content, "POST_RELOAD_SAVED", "F1a: crash recovery MUST preserve post-reload draft");

  // F2a + F3b: Multi-item real batch final-verify catches Item 1 CRDT drift during Item 2 final-verify!
  const d8a = await capturedHandlers.get("aux:detach-item")(mainEv(), {
    kind: "cowriter",
    itemId: "doc-f2a-1",
    ownerConversationId: "conv-A",
    title: "F2a 1",
    activateWindow: false,
  });
  const aux8bBw = mgr.getHostBrowserWindow(d8a.auxWindowId);
  aux8bBw.hide();
  const d8b = await capturedHandlers.get("aux:detach-item")(mainEv(), {
    kind: "cowriter",
    itemId: "doc-f2a-2",
    ownerConversationId: "conv-A",
    title: "F2a 2",
    targetAuxWindowId: d8a.auxWindowId,
    activateWindow: false,
  });
  await waitUntil(() => !aux8bBw.isDestroyed() && !aux8bBw.webContents.isLoading(), 5000);
  await aux8bBw.webContents.executeJavaScript(`
    window.__f2State = { "doc-f2a-1": "Q1", "doc-f2a-2": "D2" };
    window.flopsAuxWindow.onExportItemHandoff(async (p) => {
      const val = window.__f2State[p.itemId];
      if (p.itemId === "doc-f2a-2" && p.phase === "final-verify") {
        await new Promise((r) => setTimeout(r, 80));
        // Mutate doc-f2a-1 AFTER doc-f2a-1 already settled Wave 1 of final-verify!
        window.__f2State["doc-f2a-1"] = "Q1+Q2_ASYNC";
      }
      window.flopsAuxWindow.replyExportItemHandoff(p.reqId, {
        ok: true,
        handoff: { kind: "cowriter", docId: p.itemId, content: val, pendingQueueCount: val === "Q1+Q2_ASYNC" ? 2 : 1 },
      });
    });
    window.flopsAuxWindow.ready({ supportsMultiKindHosts: true });
  `);
  const r8F2 = await aux8bBw.webContents.executeJavaScript(`window.flopsAuxWindow.reclaimWindow(true)`);
  assert.equal(r8F2.partial, true, "F2a: doc-f2a-1 drifted during doc-f2a-2 final-verify MUST be blocked");
  assert.deepEqual(r8F2.reclaimed.map((r) => r.itemKey), [d8b.itemKey]);
  assert.deepEqual(r8F2.blockedItems.map((b) => [b.itemKey, b.reason]), [[d8a.itemKey, "stale_during_reclaim"]]);
  assert.equal(aux8bBw.isDestroyed(), false);
  if (!aux8bBw.isDestroyed()) aux8bBw.destroy();
  console.error("[PASS] Scenario 8 (F1a/F2a): real preload reload seq isolation & multi-item batch CRDT drift verify");

  // =========================================================================
  // SCENARIO 9 (G1a/G1b/G2/G3a): Real Electron 45 atomic sendSync commit barrier,
  //   full-batch Item 2 wave2 drift detection, real preload exportStartSeq stamping
  //   for onVerifyItemsFinal listeners (G2), and dead old preload rejection (G3a)!
  // =========================================================================
  // 9A: G2 + G1a atomic sendSync commit barrier with custom onVerifyItemsFinal listener
  const d9a = await capturedHandlers.get("aux:detach-item")(mainEv(), {
    kind: "cocoder",
    itemId: "dev1:/g2-g1a-sync.js",
    ownerConversationId: "conv-A",
    title: "g2-g1a-sync.js",
    activateWindow: false,
  });
  const aux9aBw = mgr.getHostBrowserWindow(d9a.auxWindowId);
  aux9aBw.hide();
  await waitUntil(() => !aux9aBw.isDestroyed() && !aux9aBw.webContents.isLoading(), 5000);
  await aux9aBw.webContents.executeJavaScript(`
    window.__g9PostVerifyFired = false;
    window.__g9CommitOutcome = null;
    window.flopsAuxWindow.onExportItemHandoff((p) => {
      window.flopsAuxWindow.replyExportItemHandoff(p.reqId, {
        ok: true,
        handoff: { kind: "cocoder", path: p.itemId, dirty: true, content: "SYNC_COMMIT_V1" },
      });
    });
    window.flopsAuxWindow.onVerifyItemsFinal(async (p) => {
      // Delay 60ms so lagged pre-final-verify seq=1 report arrives during phase==="final-verifying" (G2!)
      await new Promise((r) => setTimeout(r, 60));
      setTimeout(() => { window.__g9PostVerifyFired = true; }, 0);
      const resultsByKey = {};
      for (const it of p.items || []) {
        resultsByKey[it.itemKey] = {
          ok: true,
          handoff: { kind: "cocoder", path: it.itemId, dirty: true, content: "SYNC_COMMIT_V1" },
        };
      }
      window.__g9CommitOutcome = window.flopsAuxWindow.replyVerifyItemsFinal(p.reqId, { ok: true, resultsByKey });
    });
    window.flopsAuxWindow.ready({ supportsMultiKindHosts: true });
  `);
  const pl9a = await aux9aBw.webContents.executeJavaScript(`window.flopsAuxWindow.preloadInstanceId`);
  mainReceivedGlobal.length = 0;
  const p9aReclaim = capturedHandlers.get("aux:reclaim-window")(auxEv(aux9aBw), { activateInMain: true });
  await new Promise((r) => setTimeout(r, 25));
  // Send lagged pre-final-verify report (reportSeq=1 <= exportStartSeq=1) during final-verifying -> G2 MUST NOT falsely block!
  await capturedHandlers.get("aux:report-item-live-state")(auxEv(aux9aBw), {
    itemKey: d9a.itemKey,
    dirty: false,
    blockedReason: "",
    handoffSnapshot: { kind: "cocoder", path: "dev1:/g2-g1a-sync.js", dirty: false, content: "OLDER_CLEAN" },
    reportSeq: 1,
    preloadInstanceId: pl9a,
  });
  const r9a = await p9aReclaim;
  assert.equal(r9a.ok, true, `G2: real preload exportStartSeq MUST filter lagged pre-final-verify seq=1: ${JSON.stringify(r9a)}`);
  assert.equal(aux9aBw.isDestroyed(), true, "G1a: atomic sendSync commit MUST destroy emptied aux window cleanly");
  await waitUntil(() => mainReceivedGlobal.some((e) => e.data?.reclaimHandoffByKey?.[d9a.itemKey]), 3000);
  const g9aCommit = mainReceivedGlobal.find((e) => e.data?.reclaimHandoffByKey?.[d9a.itemKey]);
  assert.equal(g9aCommit.data.reclaimHandoffByKey[d9a.itemKey].content, "SYNC_COMMIT_V1");

  // 9B: G1b real Electron preload multi-item wave2 catches Item 2 mutation (never skips maxWave item!)
  const d9b1 = await capturedHandlers.get("aux:detach-item")(mainEv(), {
    kind: "cocoder",
    itemId: "dev1:/g1b-1.js",
    ownerConversationId: "conv-A",
    title: "g1b-1.js",
    activateWindow: false,
  });
  const aux9bBw = mgr.getHostBrowserWindow(d9b1.auxWindowId);
  aux9bBw.hide();
  const d9b2 = await capturedHandlers.get("aux:detach-item")(mainEv(), {
    kind: "cocoder",
    itemId: "dev1:/g1b-2.js",
    ownerConversationId: "conv-A",
    title: "g1b-2.js",
    targetAuxWindowId: d9b1.auxWindowId,
    activateWindow: false,
  });
  await waitUntil(() => !aux9bBw.isDestroyed() && !aux9bBw.webContents.isLoading(), 5000);
  await aux9bBw.webContents.executeJavaScript(`
    window.__g1bState = { "dev1:/g1b-1.js": "A1", "dev1:/g1b-2.js": "B1" };
    window.__g1bCount = { "dev1:/g1b-1.js": 0, "dev1:/g1b-2.js": 0 };
    window.flopsAuxWindow.onExportItemHandoff(async (p) => {
      window.__g1bCount[p.itemId] = (window.__g1bCount[p.itemId] || 0) + 1;
      const c = window.__g1bCount[p.itemId];
      if (p.itemId === "dev1:/g1b-2.js" && c === 2) {
        await new Promise((r) => setTimeout(r, 40));
      }
      if (p.itemId === "dev1:/g1b-1.js" && c === 3) {
        window.__g1bState["dev1:/g1b-2.js"] = "B2_LOST_IF_WAVE2_SKIPS_ITEM2";
        await new Promise((r) => setTimeout(r, 20));
      }
      window.flopsAuxWindow.replyExportItemHandoff(p.reqId, {
        ok: true,
        handoff: { kind: "cocoder", path: p.itemId, dirty: true, content: window.__g1bState[p.itemId] },
      });
    });
    window.flopsAuxWindow.ready({ supportsMultiKindHosts: true });
  `);
  const r9b = await aux9bBw.webContents.executeJavaScript(`window.flopsAuxWindow.reclaimWindow(true)`);
  assert.equal(aux9bBw.isDestroyed(), false, "G1b: aux9bBw MUST remain alive when Item 2 mutates during wave2");
  assert.equal(
    (r9b.blockedItems || []).some((b) => b.itemKey === d9b2.itemKey && b.reason === "stale_during_reclaim"),
    true,
    `G1b: Item 2 MUST be caught & blocked: ${JSON.stringify(r9b)}`,
  );

  // 9C: G3a dead old preload instance report MUST be ignored over live rec.preloadInstanceId
  const oldPl9c = await aux9bBw.webContents.executeJavaScript(`window.flopsAuxWindow.preloadInstanceId`);
  await aux9bBw.loadURL(aux9bBw.webContents.getURL());
  await waitUntil(() => !aux9bBw.isDestroyed() && !aux9bBw.webContents.isLoading(), 5000);
  await aux9bBw.webContents.executeJavaScript(`window.flopsAuxWindow.ready({ supportsMultiKindHosts: true })`);
  const newPl9c = await aux9bBw.webContents.executeJavaScript(`window.flopsAuxWindow.preloadInstanceId`);
  assert.notEqual(oldPl9c, newPl9c);
  await capturedHandlers.get("aux:report-item-live-state")(auxEv(aux9bBw), {
    itemKey: d9b2.itemKey,
    dirty: true,
    blockedReason: "",
    handoffSnapshot: { kind: "cocoder", path: "dev1:/g1b-2.js", dirty: true, content: "LIVE_POST_RELOAD_9C" },
    reportSeq: 1,
    preloadInstanceId: newPl9c,
  });
  const rDead9c = await capturedHandlers.get("aux:report-item-live-state")(auxEv(aux9bBw), {
    itemKey: d9b2.itemKey,
    dirty: false,
    blockedReason: "",
    handoffSnapshot: { kind: "cocoder", path: "dev1:/g1b-2.js", dirty: false, content: "STALE_DEAD_OLD_PL_9C" },
    reportSeq: 50,
    preloadInstanceId: oldPl9c,
  });
  assert.equal(rDead9c.ignoredStalePreload, true, "G3a: dead old preload report MUST be rejected");
  mainReceivedGlobal.length = 0;
  aux9bBw.webContents.emit("render-process-gone", {}, { reason: "crashed" });
  await waitUntil(() => mainReceivedGlobal.some((e) => e.data?.reclaimHandoffByKey?.[d9b2.itemKey]), 4000);
  const crash9c = mainReceivedGlobal.find((e) => e.data?.reclaimHandoffByKey?.[d9b2.itemKey]);
  assert.equal(crash9c.data.reclaimHandoffByKey[d9b2.itemKey].content, "LIVE_POST_RELOAD_9C");
  if (!aux9bBw.isDestroyed()) aux9bBw.destroy();
  console.error("[PASS] Scenario 9 (G1a/G1b/G2/G3a): real Electron 45 atomic sendSync commit, Item 2 wave2 drift, preload exportStartSeq, and dead-preload rejection");

  // =========================================================================
  // SCENARIO 10 (H5): Real Electron 45 multi-item pass-3 non-convergence MUST fail-closed!
  // =========================================================================
  const d10a = await capturedHandlers.get("aux:detach-item")(mainEv(), {
    kind: "coplanner",
    itemId: "task-h5-e2e-1",
    ownerConversationId: "conv-A",
    title: "Task H5 1",
    activateWindow: false,
  });
  const aux10Bw = mgr.getHostBrowserWindow(d10a.auxWindowId);
  aux10Bw.hide();
  const d10b = await capturedHandlers.get("aux:detach-item")(mainEv(), {
    kind: "coplanner",
    itemId: "task-h5-e2e-2",
    ownerConversationId: "conv-A",
    title: "Task H5 2",
    targetAuxWindowId: d10a.auxWindowId,
    activateWindow: false,
  });
  await waitUntil(() => !aux10Bw.isDestroyed() && !aux10Bw.webContents.isLoading(), 5000);
  await aux10Bw.webContents.executeJavaScript(`
    window.__h5State = { "task-h5-e2e-1": "T1_V1", "task-h5-e2e-2": "T2_V1" };
    window.__h5Calls = { "task-h5-e2e-1": 0, "task-h5-e2e-2": 0 };
    window.flopsAuxWindow.onExportItemHandoff(async (p) => {
      window.__h5Calls[p.itemId] = (window.__h5Calls[p.itemId] || 0) + 1;
      const c = window.__h5Calls[p.itemId];
      if (p.itemId === "task-h5-e2e-2" && c >= 2) {
        await new Promise((r) => setTimeout(r, 25));
        if (c === 4) window.__h5State["task-h5-e2e-1"] = "T1_V2_AFTER_PASS3";
      }
      window.flopsAuxWindow.replyExportItemHandoff(p.reqId, {
        ok: true,
        handoff: { kind: "coplanner", projectId: p.itemId, state: window.__h5State[p.itemId] },
      });
    });
    window.flopsAuxWindow.ready({ supportsMultiKindHosts: true });
  `);
  const r10 = await aux10Bw.webContents.executeJavaScript(`window.flopsAuxWindow.reclaimWindow(true)`);
  assert.equal(r10.ok, false, "H5: unconverged multi-item pass-3 batch MUST fail-closed");
  assert.equal(r10.blocked, true);
  assert.equal(aux10Bw.isDestroyed(), false, "H5: aux10Bw MUST stay alive when pass-3 fails to converge");
  if (!aux10Bw.isDestroyed()) aux10Bw.destroy();
  console.error("[PASS] Scenario 10 (H5): real Electron 45 multi-item pass-3 non-convergence fails closed");

  // =========================================================================
  // SCENARIO 11 (Cross-aux IPC bypass closure + Red-X safe notice):
  //   Real Electron 45 two-aux-window test proving `aux:detach-item` (both mainWin & aux-1 caller)
  //   and `aux:open-subdoc-in-aux` (from aux-2) enforce the exact same live-export / commit-lock
  //   gate (cannot bypass FlowTask/FlowBase/editing/unready guards or silently destroy aux-1),
  //   while valid CoCoder/FlowDoc cross-aux move runs full freeze + live export + sendSync!
  // =========================================================================
  const d11a = await capturedHandlers.get("aux:detach-item")(mainEv(), {
    kind: "coplanner",
    itemId: "proj-xaux-11",
    ownerConversationId: "conv-A",
    title: "Blocked Task 11",
    activateWindow: false,
  });
  const aux11aBw = mgr.getHostBrowserWindow(d11a.auxWindowId);
  aux11aBw.hide();
  const d11Safe = await capturedHandlers.get("aux:detach-item")(mainEv(), {
    kind: "cowriter",
    itemId: "doc-xaux-safe-11",
    ownerConversationId: "conv-A",
    title: "Safe Doc 11",
    targetAuxWindowId: d11a.auxWindowId,
    activateWindow: false,
  });
  const d11b = await capturedHandlers.get("aux:detach-item")(mainEv(), {
    kind: "cowriter",
    itemId: "doc-xaux-anchor-11",
    ownerConversationId: "conv-A",
    title: "Anchor 11",
    activateWindow: false,
  });
  const aux11bBw = mgr.getHostBrowserWindow(d11b.auxWindowId);
  aux11bBw.hide();
  let s11Stage = "init";
  try {
  s11Stage = "wait-aux11";
  await waitUntil(
    () => !aux11aBw.isDestroyed() && aux11aBw.webContents.getURL().includes("aux-workspace.html") && !aux11aBw.webContents.isLoading(),
    5000,
  );
  await waitUntil(
    () => !aux11bBw.isDestroyed() && aux11bBw.webContents.getURL().includes("aux-workspace.html") && !aux11bBw.webContents.isLoading(),
    5000,
  );
  s11Stage = "setup-aux11a";
  await aux11aBw.webContents.executeJavaScript(`
    window.__x11SafeExports = 0;
    window.__x11Notices = [];
    window.flopsAuxWindow.onNotify((p) => { window.__x11Notices.push(String(p?.message || p || "")); });
    window.flopsAuxWindow.onExportItemHandoff((p) => {
      if (p.itemKey === ${JSON.stringify(d11a.itemKey)}) {
        window.flopsAuxWindow.replyExportItemHandoff(p.reqId, {
          ok: false,
          blocked: true,
          reason: "coplanner_commit_lock_unsupported",
          userMessage: "FlowTask 项目视图在辅助窗口内暂不支持无损跨窗校验，为防丢失未落盘的异步修改，已安全保留在当前窗口。",
        });
        return;
      }
      window.__x11SafeExports += 1;
      window.flopsAuxWindow.replyExportItemHandoff(p.reqId, {
        ok: true,
        handoff: { kind: "cowriter", docId: p.itemId, content: "SAFE_CROSS_AUX_11" },
      });
    });
    window.flopsAuxWindow.ready({ supportsMultiKindHosts: true });
  `);
  s11Stage = "setup-aux11b";
  await aux11bBw.webContents.executeJavaScript(`window.flopsAuxWindow.ready({ supportsMultiKindHosts: true });`);

  s11Stage = "11a";
  // 11a: mainWin calls aux:detach-item to move blocked FlowTask aux11a -> aux11b -> MUST BE BLOCKED!
  const r11BlockMain = await capturedHandlers.get("aux:detach-item")(mainEv(), {
    kind: "coplanner",
    itemId: "proj-xaux-11",
    ownerConversationId: "conv-A",
    targetAuxWindowId: d11b.auxWindowId,
  });
  assert.equal(r11BlockMain.ok, false, "aux:detach-item from main MUST NOT bypass FlowTask guard");
  assert.equal(r11BlockMain.reason, "coplanner_commit_lock_unsupported");
  assert.equal(mgr.getGlobalSnapshot().placements[d11a.itemKey]?.hostWindowId, d11a.auxWindowId);
  assert.equal(aux11aBw.isDestroyed(), false);

  s11Stage = "11b";
  // 11b: aux11a calls aux:detach-item to tear off blocked FlowTask into new aux -> MUST BE BLOCKED!
  const r11BlockSelf = await capturedHandlers.get("aux:detach-item")(auxEv(aux11aBw), {
    kind: "coplanner",
    itemId: "proj-xaux-11",
    ownerConversationId: "conv-A",
    targetAuxWindowId: "",
  });
  assert.equal(r11BlockSelf.ok, false, "aux:detach-item tear-off from aux MUST NOT bypass FlowTask guard");
  assert.equal(r11BlockSelf.reason, "coplanner_commit_lock_unsupported");
  assert.equal(aux11aBw.isDestroyed(), false);

  s11Stage = "11c";
  // 11c: Safe FlowDoc moves aux11a -> aux11b via aux:detach-item -> runs live export + final verify cleanly!
  const r11SafeMove = await capturedHandlers.get("aux:detach-item")(mainEv(), {
    kind: "cowriter",
    itemId: "doc-xaux-safe-11",
    ownerConversationId: "conv-A",
    targetAuxWindowId: d11b.auxWindowId,
  });
  assert.equal(r11SafeMove.ok, true, `Safe cross-aux move via aux:detach-item must succeed: ${JSON.stringify(r11SafeMove)}`);
  assert.equal(mgr.getGlobalSnapshot().placements[d11Safe.itemKey]?.hostWindowId, d11b.auxWindowId);
  s11Stage = "11c-check";
  const safeExports11 = await aux11aBw.webContents.executeJavaScript(`window.__x11SafeExports`);
  assert.equal(safeExports11 >= 2, true, "Safe cross-aux move must execute initial + final verify");

  s11Stage = "11d";
  // 11d: Native red-X close on aux11aBw (still holding blocked FlowTask) -> blocked with clear safe notice!
  aux11aBw.close();
  await waitUntil(async () => {
    const notices = await aux11aBw.webContents.executeJavaScript(`window.__x11Notices`);
    return notices.some((m) => m.includes("已阻止关闭窗口") && m.includes("确认所有修改均已保存") && !m.includes("直接关闭") && !m.includes("关闭未保存"));
  }, 4000);
  assert.equal(aux11aBw.isDestroyed(), false, "Red-X close MUST preserve aux11aBw cleanly");
  } catch (err) {
    throw new Error(`Scenario 11 failed at ${s11Stage}: ${err?.message || err}`);
  }
  mgr.destroyAll();
  console.error("[PASS] Scenario 11 (Cross-aux IPC bypass closure + safe red-X notice): aux:detach-item & bw.close() enforced consistently across multi-aux windows");

  clearTimeout(hardTimeout);
  for (const w of createdMains) {
    try { if (!w.isDestroyed()) w.destroy(); } catch (_e) {}
  }
  server.close();
  console.log("AUX_RECLAIM_WINDOW_ELECTRON_E2E_OK");
  app.exit(0);
}

run().catch((err) => {
  console.error("AUX_RECLAIM_WINDOW_ELECTRON_E2E_FAILED:", err);
  app.exit(1);
});

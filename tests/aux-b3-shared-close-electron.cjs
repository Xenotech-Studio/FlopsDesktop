/**
 * Isolated real Electron 45 E2E test for B3 (shared_tabs_v2 aux close protocol,
 * multi-device isolation, beforeunload protection, server failure rollback,
 * Layer-1 vs Layer-2 close vs reclaim distinction) AND B2 main-process ACK chain.
 *
 * Run via:
 *   FLOPS_USER_DATA_DIR=/tmp/flops-probe-b3-... npx electron tests/aux-b3-shared-close-electron.cjs
 *
 * NEVER touches user profile, NEVER deletes temp profile dirs.
 */
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { app, BrowserWindow, ipcMain } = require("electron");

const ROOT = path.resolve(__dirname, "..");

const userDataDir =
  process.env.FLOPS_USER_DATA_DIR ||
  `/tmp/flops-probe-b3-shared-close-${Date.now()}-${process.pid}`;
fs.mkdirSync(userDataDir, { recursive: true });
app.setPath("userData", userDataDir);

function startMockServer() {
  const sharedTabs = new Map(); // shared_tab_id -> row
  const apiCalls = [];
  let failDeleteForIds = new Set();
  let failInstancesCloseForIds = new Set();

  const server = http.createServer((req, res) => {
    const parsed = new URL(req.url, "http://127.0.0.1");
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      let body = null;
      try { body = rawBody ? JSON.parse(rawBody) : null; } catch (_e) {}

      if (parsed.pathname === "/page/clean") {
        const label = parsed.searchParams.get("label") || "clean";
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><head><title>${label}</title></head><body><h1>${label}</h1></body></html>`);
        return;
      }
      if (parsed.pathname === "/page/dirty") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><head><title>Dirty Editor</title></head><body>
          <textarea id="ed">unsaved</textarea>
          <script>
            window.addEventListener("beforeunload", function (e) {
              e.preventDefault();
              e.returnValue = "";
            });
          </script>
        </body></html>`);
        return;
      }

      if (parsed.pathname === "/api/cobrowser/shared_tabs" && req.method === "GET") {
        const convId = parsed.searchParams.get("conversation_id") || "";
        apiCalls.push({ method: "GET", path: parsed.pathname, convId });
        const rows = [...sharedTabs.values()].filter((r) => r.conversation_id === convId);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ shared_tabs: rows, shared_selection: rows[0] ? { shared_tab_id: rows[0].shared_tab_id, revision: 1 } : null }));
        return;
      }

      if (parsed.pathname === "/api/cobrowser/shared_tabs/delete_batch" && req.method === "POST") {
        apiCalls.push({ method: "POST", path: parsed.pathname, body });
        const targets = Array.isArray(body?.targets) ? body.targets : [];
        if (targets.some((t) => failDeleteForIds.has(String(t?.shared_tab_id || "")))) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, detail: "simulated_delete_500" }));
          return;
        }
        for (const t of targets) {
          sharedTabs.delete(String(t?.shared_tab_id || ""));
        }
        const remaining = [...sharedTabs.values()].filter((r) => r.conversation_id === body?.conversation_id);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          ok: true,
          shared_selection: remaining[0] ? { shared_tab_id: remaining[0].shared_tab_id, revision: 2 } : { shared_tab_id: "", revision: 2 },
        }));
        return;
      }

      if (parsed.pathname === "/api/cobrowser/shared_tabs/instances/close" && req.method === "POST") {
        apiCalls.push({ method: "POST", path: parsed.pathname, body });
        const sid = String(body?.shared_tab_id || "");
        const devId = String(body?.device_id || "");
        if (failInstancesCloseForIds.has(sid)) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, detail: "simulated_instance_close_500" }));
          return;
        }
        const row = sharedTabs.get(sid);
        if (row) {
          row.instances = (row.instances || []).filter((inst) => String(inst.device_id) !== devId);
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, shared_tab: row || null }));
        return;
      }

      if (parsed.pathname === "/api/cobrowser/windows/sync" && req.method === "POST") {
        apiCalls.push({ method: "POST", path: parsed.pathname, body });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        sharedTabs,
        apiCalls,
        failDeleteForIds,
        failInstancesCloseForIds,
        close: () =>
          new Promise((done) => {
            server.closeAllConnections?.();
            server.close(() => done());
          }),
      });
    });
  });
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, timeoutMs = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = await fn();
    if (val) return val;
    await wait(40);
  }
  throw new Error("waitFor timeout");
}

app.whenReady().then(async () => {
  const srv = await startMockServer();
  // In isolated Electron tests without python_core runtime, bind businessNetwork.businessFetch
  // strictly to loopback fetch so main/browserView.js performs real HTTP requests to our mock server.
  const bnPath = require.resolve(path.join(ROOT, "main", "businessNetwork.js"));
  require.cache[bnPath] = {
    id: bnPath,
    filename: bnPath,
    loaded: true,
    exports: {
      businessFetch: (url, init) => {
        const parsed = new URL(String(url));
        if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") {
          return Promise.reject(new Error(`isolated test blocked non-loopback fetch: ${url}`));
        }
        return fetch(url, init);
      },
      requestOptions: () => ({}),
      status: () => ({ gui_effective: "direct" }),
      requireReady: () => {},
    },
  };
  const browserView = require(path.join(ROOT, "main", "browserView.js"));
  const { createAuxWorkspaceManager } = require(path.join(ROOT, "main", "auxWorkspaceManager.js"));

  class SilentAuxWindow extends BrowserWindow {
    constructor(opts = {}) {
      super({ ...opts, show: false, focusable: false, skipTaskbar: true });
    }
    show() {
      try { super.showInactive(); } catch (_e) {}
    }
    focus() {}
  }

  let mainWin = null;
  let auxManager = null;
  const results = [];

  try {
    mainWin = new SilentAuxWindow({
      width: 900,
      height: 680,
      show: false,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    await mainWin.loadURL("data:text/html,<html><body>Main Harness</body></html>");

    // Spy on mainWin.webContents.send to capture browser:state & cobrowserManagement:open
    const sentToMain = [];
    const origSend = mainWin.webContents.send.bind(mainWin.webContents);
    mainWin.webContents.send = (channel, ...args) => {
      sentToMain.push({ channel, payload: args[0] });
      return origSend(channel, ...args);
    };

    browserView.configure({
      getMainWindow: () => mainWin,
      app,
      appRoot: ROOT,
    });
    browserView.registerIpcHandlers(ipcMain);

    auxManager = createAuxWorkspaceManager();
    auxManager.configure({
      BrowserWindow: SilentAuxWindow,
      app,
      appRoot: ROOT,
      getMainWindow: () => mainWin,
      browserView,
      getAuxWindowUrl: () => "data:text/html,<html><body>Aux Shell</body></html>",
    });
    auxManager.registerIpcHandlers(ipcMain);

    await browserView.execCommand(
      "env.identify",
      {
        executorId: "dev-local",
        serverBaseUrl: srv.baseUrl,
        accessToken: "tok-b3",
        userId: "user-b3",
      },
      { origin: "user", conversationId: "conv-a" },
    );

    async function createSharedTabInAux({ convId, sharedTabId, generation, url, devices, targetAuxId = null }) {
      srv.sharedTabs.set(sharedTabId, {
        shared_tab_id: sharedTabId,
        conversation_id: convId,
        generation,
        canonical_url: url,
        title: sharedTabId,
        instances: devices.map((d, i) => ({ device_id: d, instance_id: `inst-${sharedTabId}-${i}` })),
      });
      const openRes = await browserView.execCommand(
        "sharedtab.open",
        {
          sharedTabId,
          generation,
          instanceId: `inst-${sharedTabId}-0`,
          url,
          canonicalUrl: url,
          canonicalRevision: 1,
          foreground: true,
        },
        { origin: "user", conversationId: convId },
      );
      assert.equal(openRes.ok, true, `sharedtab.open failed for ${sharedTabId}: ${JSON.stringify(openRes)}`);
      const wid = openRes.id;
      await wait(350); // allow page load + debugger attach

      const moved = auxManager.detachOrMoveItem({
        kind: "cobrowser",
        itemId: wid,
        ownerConversationId: convId,
        targetAuxWindowId: targetAuxId || undefined,
        title: sharedTabId,
        url,
        activateWindow: false,
      });
      assert.equal(moved.ok, true, `detachOrMoveItem failed for ${sharedTabId}: ${JSON.stringify(moved)}`);
      return { wid, itemKey: moved.itemKey, auxWindowId: moved.auxWindowId };
    }

    // ── Test 1: Single-device shared_tabs_v2 Layer-2 close calls delete_batch & never resurrects ──
    {
      srv.apiCalls.length = 0;
      sentToMain.length = 0;
      const t1 = await createSharedTabInAux({
        convId: "conv-a",
        sharedTabId: "st-single",
        generation: 1,
        url: `${srv.baseUrl}/page/clean?label=single`,
        devices: ["dev-local"],
      });

      const res = await auxManager.closeItemInAux({ auxWindowId: t1.auxWindowId, itemKey: t1.itemKey });
      assert.equal(res.ok, true, `single-device close should succeed: ${JSON.stringify(res)}`);

      const delCall = srv.apiCalls.find((c) => c.path === "/api/cobrowser/shared_tabs/delete_batch");
      assert.ok(delCall, "single-device shared_tabs_v2 close MUST call POST /api/cobrowser/shared_tabs/delete_batch");
      assert.equal(delCall.body.conversation_id, "conv-a");
      assert.deepEqual(delCall.body.targets, [{ shared_tab_id: "st-single", generation: 1 }]);
      assert.equal(srv.sharedTabs.has("st-single"), false, "st-single MUST be deleted from server so it can NEVER resurrect");
      assert.equal(browserView.getAuxWindowSummary(t1.wid), null, "local WebContentsView MUST be destroyed");

      const stateBroadcast = sentToMain.find(
        (m) => m.channel === "browser:state" && m.payload?.closedSharedTab?.sharedTabId === "st-single",
      );
      assert.ok(stateBroadcast, "main window MUST receive closedSharedTab deletion notice");
      assert.equal(stateBroadcast.payload.closedSharedTab.mode, "deleted");
      results.push("1. single-device shared_tabs_v2 delete_batch + zero resurrection: PASS");
    }

    // ── Test 2: Multi-device shared_tabs_v2 Layer-2 close calls instances/close (preserves remote device!) ──
    {
      srv.apiCalls.length = 0;
      sentToMain.length = 0;
      const t2 = await createSharedTabInAux({
        convId: "conv-a",
        sharedTabId: "st-multi",
        generation: 2,
        url: `${srv.baseUrl}/page/clean?label=multi`,
        devices: ["dev-local", "dev-remote"],
      });

      const res = await auxManager.closeItemInAux({ auxWindowId: t2.auxWindowId, itemKey: t2.itemKey });
      assert.equal(res.ok, true, `multi-device close should succeed: ${JSON.stringify(res)}`);

      assert.equal(
        srv.apiCalls.some((c) => c.path === "/api/cobrowser/shared_tabs/delete_batch"),
        false,
        "multi-device shared_tabs_v2 close MUST NOT call delete_batch (would kill other device!)",
      );
      const instCloseCall = srv.apiCalls.find((c) => c.path === "/api/cobrowser/shared_tabs/instances/close");
      assert.ok(instCloseCall, "multi-device close MUST call POST /api/cobrowser/shared_tabs/instances/close");
      assert.deepEqual(instCloseCall.body, {
        shared_tab_id: "st-multi",
        generation: 2,
        device_id: "dev-local",
      });
      const remainingRow = srv.sharedTabs.get("st-multi");
      assert.ok(remainingRow, "shared tab must remain on server for dev-remote");
      assert.deepEqual(
        remainingRow.instances.map((i) => i.device_id),
        ["dev-remote"],
        "dev-remote instance MUST be 100% untouched",
      );
      assert.equal(browserView.getAuxWindowSummary(t2.wid), null, "dev-local WebContentsView MUST be closed");

      const stateBroadcast = sentToMain.find(
        (m) => m.channel === "browser:state" && m.payload?.closedSharedTab?.sharedTabId === "st-multi",
      );
      assert.ok(stateBroadcast && stateBroadcast.payload.closedSharedTab.mode === "local_closed");
      results.push("2. multi-device shared_tabs_v2 instances/close + cross-device isolation: PASS");
    }

    // ── Test 3: Server 500 failure rolls back losslessly (live WebContentsView & placement preserved!) ──
    {
      srv.apiCalls.length = 0;
      const t3 = await createSharedTabInAux({
        convId: "conv-a",
        sharedTabId: "st-fail",
        generation: 1,
        url: `${srv.baseUrl}/page/clean?label=fail-rollback`,
        devices: ["dev-local"],
      });
      const beforeSummary = browserView.getAuxWindowSummary(t3.wid);
      assert.ok(beforeSummary, "window alive before close attempt");

      srv.failDeleteForIds.add("st-fail");
      const res = await auxManager.closeItemInAux({ auxWindowId: t3.auxWindowId, itemKey: t3.itemKey });
      srv.failDeleteForIds.delete("st-fail");

      assert.equal(res.ok, false, "server 500 MUST fail close");
      assert.equal(res.blocked, true);
      assert.equal(res.reason, "server_close_failed");
      assert.ok(browserView.getAuxWindowSummary(t3.wid), "live WebContentsView MUST stay alive on server close failure");
      const snapAfter = auxManager.getGlobalSnapshot();
      assert.ok(snapAfter.placements[t3.itemKey], "aux placement MUST remain intact on server failure");

      // Clean up after verifying rollback
      const retry = await auxManager.closeItemInAux({ auxWindowId: t3.auxWindowId, itemKey: t3.itemKey });
      assert.equal(retry.ok, true);
      results.push("3. server failure atomic rollback preserving live WebContentsView: PASS");
    }

    // ── Test 4: beforeunload blocks close BEFORE mutating server ──
    {
      srv.apiCalls.length = 0;
      const tDirty = await createSharedTabInAux({
        convId: "conv-a",
        sharedTabId: "st-dirty",
        generation: 1,
        url: `${srv.baseUrl}/page/dirty`,
        devices: ["dev-local"],
      });
      await wait(450);

      const res = await auxManager.closeItemInAux({ auxWindowId: tDirty.auxWindowId, itemKey: tDirty.itemKey });
      assert.equal(res.ok, false);
      assert.equal(res.blocked, true);
      assert.equal(res.reason, "beforeunload_prevented");
      assert.equal(
        srv.apiCalls.some((c) => c.path.includes("delete_batch") || c.path.includes("instances/close")),
        false,
        "beforeunload block MUST happen BEFORE any server delete/close mutation",
      );
      assert.ok(browserView.getAuxWindowSummary(tDirty.wid), "dirty page MUST remain alive");
      assert.equal(srv.sharedTabs.has("st-dirty"), true, "server record MUST remain intact");

      // ── Test 5: Layer-1 conversation close + cross-conversation isolation + reclaim distinction ──
      // Dock a clean Conv A tab AND a Conv B tab into the SAME aux window!
      const tCleanA = await createSharedTabInAux({
        convId: "conv-a",
        sharedTabId: "st-clean-a",
        generation: 1,
        url: `${srv.baseUrl}/page/clean?label=clean-a`,
        devices: ["dev-local"],
        targetAuxId: tDirty.auxWindowId,
      });
      const tConvB = await createSharedTabInAux({
        convId: "conv-b",
        sharedTabId: "st-conv-b",
        generation: 1,
        url: `${srv.baseUrl}/page/clean?label=conv-b`,
        devices: ["dev-local"],
        targetAuxId: tDirty.auxWindowId,
      });

      srv.apiCalls.length = 0;
      const convCloseRes = await auxManager.closeConversationInAux({
        auxWindowId: tDirty.auxWindowId,
        conversationId: "conv-a",
      });
      assert.equal(convCloseRes.blocked, true, "dirty tab in Conv A should block partial conv close");
      assert.equal(convCloseRes.closedItems.length, 1, "clean tab in Conv A should be closed");
      assert.equal(convCloseRes.closedItems[0].itemId, tCleanA.wid);
      assert.equal(convCloseRes.blockedItems.length, 1, "dirty tab in Conv A preserved");
      assert.equal(convCloseRes.blockedItems[0].itemId, tDirty.wid);
      assert.equal(srv.sharedTabs.has("st-clean-a"), false, "clean Conv A shared tab deleted on server");
      assert.equal(srv.sharedTabs.has("st-dirty"), true, "dirty Conv A shared tab still on server");
      assert.equal(srv.sharedTabs.has("st-conv-b"), true, "Conv B shared tab 100% untouched");
      assert.ok(browserView.getAuxWindowSummary(tConvB.wid), "Conv B live page 100% untouched");

      // Now RECLAIM Conv B's tab (lossless transfer, NOT close!) -> ZERO server delete/close calls!
      srv.apiCalls.length = 0;
      const reclaimRes = auxManager.reclaimItemToMain({ itemKey: tConvB.itemKey, activateInMain: true });
      assert.equal(reclaimRes.ok, true);
      assert.equal(
        srv.apiCalls.some((c) => c.path.includes("delete_batch") || c.path.includes("instances/close")),
        false,
        "reclaim MUST NEVER call shared_tabs delete/close APIs",
      );
      assert.equal(srv.sharedTabs.has("st-conv-b"), true, "reclaimed Conv B tab remains intact on server");
      assert.ok(browserView.getAuxWindowSummary(tConvB.wid), "reclaimed Conv B live WebContents stays alive");

      results.push("4. beforeunload pre-check blocks before server mutation: PASS");
      results.push("5. Layer-1 conv close + cross-conv isolation + reclaim vs close distinction: PASS");
    }

    // ── Test 6: B2 main-process ACK chain (openManagementTabFromAux waits for real ACK & handles rejection) ──
    {
      sentToMain.length = 0;
      const okPromise = browserView.openManagementTabFromAux({
        conversationId: "conv-a",
        kind: "passwords",
      });
      const openEvt = await waitFor(() =>
        sentToMain.find((m) => m.channel === "cobrowserManagement:open" && m.payload?.requestId),
      );
      assert.equal(openEvt.payload.conversationId, "conv-a");
      assert.equal(openEvt.payload.kind, "passwords");
      await browserView.execCommand(
        "management.openAck",
        { requestId: openEvt.payload.requestId, ok: true },
        { origin: "user", conversationId: "conv-a" },
      );
      const okRes = await okPromise;
      assert.equal(okRes.ok, true, "openManagementTabFromAux must resolve ok:true on positive ACK");

      // Rejected ACK (e.g. main window blocked by overlay) -> explicit error & userMessage!
      sentToMain.length = 0;
      const failPromise = browserView.openManagementTabFromAux({
        conversationId: "conv-a",
        kind: "settings",
        subpage: "history",
      });
      const failEvt = await waitFor(() =>
        sentToMain.find((m) => m.channel === "cobrowserManagement:open" && m.payload?.requestId),
      );
      await browserView.execCommand(
        "management.openAck",
        {
          requestId: failEvt.payload.requestId,
          ok: false,
          reason: "main_blocked",
          userMessage: "主窗口当前有未完成的操作，无法安全切换打开管理页。",
        },
        { origin: "user", conversationId: "conv-a" },
      );
      const failRes = await failPromise;
      assert.equal(failRes.ok, false);
      assert.equal(failRes.error, "main_blocked");
      assert.equal(failRes.userMessage, "主窗口当前有未完成的操作，无法安全切换打开管理页。");
      results.push("6. B2 main-process management.openAck success & blocked rejection: PASS");
    }

    console.log("ALL B3 + B2-IPC E2E CHECKS PASSED:");
    for (const r of results) console.log("  -", r);
    console.log("Preserved isolated profile:", userDataDir);
  } finally {
    try { auxManager?.destroyAll?.(); } catch (_e) {}
    try { browserView.destroyAll?.(); } catch (_e) {}
    try { if (mainWin && !mainWin.isDestroyed()) mainWin.destroy(); } catch (_e) {}
    await srv.close();
    app.exit(0);
  }
}).catch((err) => {
  console.error("FATAL:", err);
  app.exit(1);
});

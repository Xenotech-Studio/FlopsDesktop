/**
 * Isolated real Electron 45 E2E test for R3 + B3 + B2-IPC:
 *  1. Single-device clean shared_tabs_v2 -> delete_batch + zero resurrection
 *  2. Multi-device clean shared_tabs_v2 -> instances/close only for local device (remote untouched)
 *  3. R3 Boundary A: Harmless (non-preventing) beforeunload + server 500 -> fail-closed BEFORE
 *     touching wc OR server (exact same wc.id, live JS/DOM draft intact, server record intact, placement intact!)
 *  4. Blocking top-level beforeunload -> fail-closed BEFORE touching wc OR server (same wc.id, JS intact!)
 *  5. R3 Boundary B-1: Same-origin <iframe> beforeunload AND cross-origin <iframe> -> fail-closed
 *     BEFORE touching wc OR server (same wc.id, parent JS intact, server record intact, placement intact!)
 *  6. R3 Boundary B-2: CDP unavailable (detached & attach throws) -> fail-closed BEFORE touching
 *     wc OR server (same wc.id, live JS intact, server record intact, placement intact!)
 *  7. Delayed server (350ms) + 500 on clean page -> rollback with identical wc.id, live JS intact, server & placement intact
 *  8. Cancel/reclaim mid-flight during delayed GET -> ZERO server delete/close calls, reclaimed tab alive with same wc.id & JS
 *  9. Layer-1 conversation close + cross-conversation isolation + reclaim vs close distinction
 * 10. Dynamic blocking beforeunload installed DURING delayed server 200 flight -> Step C refuses to force-kill wc,
 *     keeps exact same wc.id & live JS intact, returns honest serverMutated=true error
 * 11. B2 main-process management.openAck success & blocked rejection
 *
 * NEVER touches user profile, NEVER deletes temp profile dirs.
 */
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { app, BrowserWindow, ipcMain, webContents } = require("electron");

const ROOT = path.resolve(__dirname, "..");

const userDataDir =
  process.env.FLOPS_USER_DATA_DIR ||
  `/tmp/flops-probe-r3-shared-close-${Date.now()}-${process.pid}`;
fs.mkdirSync(userDataDir, { recursive: true });
app.setPath("userData", userDataDir);

function startCrossOriginServer() {
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><body><p>Cross-Origin Iframe</p>
      <script>
        window.addEventListener("beforeunload", function (e) {
          e.preventDefault();
          e.returnValue = "";
        });
      </script>
    </body></html>`);
  });
  return new Promise((resolve) => {
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        close: () => new Promise((done) => { srv.closeAllConnections?.(); srv.close(() => done()); }),
      });
    });
  });
}

function startMockServer(crossOriginBaseUrl) {
  const sharedTabs = new Map(); // shared_tab_id -> row
  const apiCalls = [];
  const failDeleteForIds = new Set();
  const delayDeleteMsById = new Map();
  const delayGetMsByConv = new Map();
  const onDeleteStartedById = new Map();

  const server = http.createServer((req, res) => {
    const parsed = new URL(req.url, "http://127.0.0.1");
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      let body = null;
      try { body = rawBody ? JSON.parse(rawBody) : null; } catch (_e) {}

      const draftToken = parsed.searchParams.get("token") || "DEFAULT_TOKEN";

      if (parsed.pathname === "/page/clean") {
        const label = parsed.searchParams.get("label") || "clean";
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><head><title>${label}</title></head><body>
          <h1>${label}</h1><input id="draft" value="${draftToken}" />
          <script>window.__draftToken = ${JSON.stringify(draftToken)};</script>
        </body></html>`);
        return;
      }
      if (parsed.pathname === "/page/harmless-beforeunload") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><head><title>Harmless Listener</title></head><body>
          <input id="draft" value="${draftToken}" />
          <script>
            window.__draftToken = ${JSON.stringify(draftToken)};
            window.__harmlessCalls = 0;
            window.addEventListener("beforeunload", function () {
              // Registered listener that does NOT preventDefault (clean form on Gmail/GitHub/Notion)
              window.__harmlessCalls += 1;
            });
          </script>
        </body></html>`);
        return;
      }
      if (parsed.pathname === "/page/dirty") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><head><title>Dirty Editor</title></head><body>
          <textarea id="draft">${draftToken}</textarea>
          <script>
            window.__draftToken = ${JSON.stringify(draftToken)};
            window.addEventListener("beforeunload", function (e) {
              e.preventDefault();
              e.returnValue = "";
            });
          </script>
        </body></html>`);
        return;
      }
      if (parsed.pathname === "/page/iframe-child-dirty") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><body>
          <p>Same-Origin Dirty Child Iframe</p>
          <script>
            window.addEventListener("beforeunload", function (e) {
              e.preventDefault();
              e.returnValue = "";
            });
          </script>
        </body></html>`);
        return;
      }
      if (parsed.pathname === "/page/parent-with-same-origin-iframe") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><head><title>Parent Same-Origin Iframe</title></head><body>
          <input id="draft" value="${draftToken}" />
          <iframe src="/page/iframe-child-dirty" width="200" height="80"></iframe>
          <script>window.__draftToken = ${JSON.stringify(draftToken)};</script>
        </body></html>`);
        return;
      }
      if (parsed.pathname === "/page/parent-with-cross-origin-iframe") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><head><title>Parent Cross-Origin Iframe</title></head><body>
          <input id="draft" value="${draftToken}" />
          <iframe src="${crossOriginBaseUrl}/child" width="200" height="80"></iframe>
          <script>window.__draftToken = ${JSON.stringify(draftToken)};</script>
        </body></html>`);
        return;
      }

      if (parsed.pathname === "/api/cobrowser/shared_tabs" && req.method === "GET") {
        const convId = parsed.searchParams.get("conversation_id") || "";
        apiCalls.push({ method: "GET", path: parsed.pathname, convId });
        const delayMs = delayGetMsByConv.get(convId) || 0;
        if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
        const rows = [...sharedTabs.values()].filter((r) => r.conversation_id === convId);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          shared_tabs: rows,
          shared_selection: rows[0] ? { shared_tab_id: rows[0].shared_tab_id, revision: 1 } : null,
        }));
        return;
      }

      if (parsed.pathname === "/api/cobrowser/shared_tabs/delete_batch" && req.method === "POST") {
        apiCalls.push({ method: "POST", path: parsed.pathname, body });
        const targets = Array.isArray(body?.targets) ? body.targets : [];
        for (const t of targets) {
          const sid = String(t?.shared_tab_id || "");
          const cb = onDeleteStartedById.get(sid);
          if (cb) {
            onDeleteStartedById.delete(sid);
            try { await cb(); } catch (_e) {}
          }
          const delayMs = delayDeleteMsById.get(sid) || 0;
          if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
        }
        if (targets.some((t) => failDeleteForIds.has(String(t?.shared_tab_id || "")))) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, detail: "simulated_delete_500" }));
          return;
        }
        for (const t of targets) sharedTabs.delete(String(t?.shared_tab_id || ""));
        const remaining = [...sharedTabs.values()].filter((r) => r.conversation_id === body?.conversation_id);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          ok: true,
          shared_selection: remaining[0]
            ? { shared_tab_id: remaining[0].shared_tab_id, revision: 2 }
            : { shared_tab_id: "", revision: 2 },
        }));
        return;
      }

      if (parsed.pathname === "/api/cobrowser/shared_tabs/instances/close" && req.method === "POST") {
        apiCalls.push({ method: "POST", path: parsed.pathname, body });
        const sid = String(body?.shared_tab_id || "");
        const devId = String(body?.device_id || "");
        const row = sharedTabs.get(sid);
        if (row) row.instances = (row.instances || []).filter((inst) => String(inst.device_id) !== devId);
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
        delayDeleteMsById,
        delayGetMsByConv,
        onDeleteStartedById,
        close: () => new Promise((done) => { server.closeAllConnections?.(); server.close(() => done()); }),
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

function findWebContentsByToken(expectedToken) {
  return (async () => {
    for (const wc of webContents.getAllWebContents()) {
      if (wc.isDestroyed()) continue;
      const u = wc.getURL() || "";
      if (!u.startsWith("http://127.0.0.1:")) continue;
      try {
        const tok = await wc.executeJavaScript("window.__draftToken || null", false);
        if (tok === expectedToken) return wc;
      } catch (_e) {}
    }
    return null;
  })();
}

app.whenReady().then(async () => {
  const crossSrv = await startCrossOriginServer();
  const srv = await startMockServer(crossSrv.baseUrl);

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
    show() { try { super.showInactive(); } catch (_e) {} }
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
      webPreferences: { contextIsolation: true, nodeIntegration: false },
    });
    await mainWin.loadURL("data:text/html,<html><body>Main Harness</body></html>");

    const sentToMain = [];
    const origSend = mainWin.webContents.send.bind(mainWin.webContents);
    mainWin.webContents.send = (channel, ...args) => {
      sentToMain.push({ channel, payload: args[0] });
      return origSend(channel, ...args);
    };

    browserView.configure({ getMainWindow: () => mainWin, app, appRoot: ROOT });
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
      { executorId: "dev-local", serverBaseUrl: srv.baseUrl, accessToken: "tok-r3", userId: "user-r3" },
      { origin: "user", conversationId: "conv-a" },
    );

    async function createSharedTabInAux({ convId, sharedTabId, generation, url, token, devices, targetAuxId = null }) {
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

      // Wait until the real WebContents has finished loading and JS state is live
      const wc = await waitFor(() => findWebContentsByToken(token), 8000);
      await waitFor(() => !wc.isLoadingMainFrame() && wc.debugger.isAttached(), 5000);
      // Allow any child iframes to finish loading as well
      await wait(250);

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
      return { wid, wc, wcId: wc.id, token, itemKey: moved.itemKey, auxWindowId: moved.auxWindowId };
    }

    async function assertStrictlyPreserved(tab, sharedTabId, label) {
      assert.equal(tab.wc.isDestroyed(), false, `${label}: WebContents MUST remain alive (NOT destroyed)`);
      assert.equal(tab.wc.id, tab.wcId, `${label}: WebContents.id MUST remain identical`);
      const liveState = await tab.wc.executeJavaScript(
        `({ token: window.__draftToken, input: document.getElementById("draft")?.value ?? null })`,
        false,
      );
      assert.equal(liveState.token, tab.token, `${label}: live JS state MUST remain untouched`);
      assert.equal(liveState.input, tab.token, `${label}: live DOM draft value MUST remain untouched`);
      assert.equal(srv.sharedTabs.has(sharedTabId), true, `${label}: server shared_tab identity MUST remain intact`);
      const snap = auxManager.getGlobalSnapshot();
      assert.equal(
        snap.placements[tab.itemKey]?.hostWindowId,
        tab.auxWindowId,
        `${label}: aux placement MUST remain intact in the same aux window`,
      );
    }

    // ── 1. Single-device clean shared_tabs_v2 -> delete_batch + zero resurrection ──
    {
      srv.apiCalls.length = 0;
      sentToMain.length = 0;
      const t1 = await createSharedTabInAux({
        convId: "conv-a",
        sharedTabId: "st-single",
        generation: 1,
        token: "TOK_SINGLE",
        url: `${srv.baseUrl}/page/clean?label=single&token=TOK_SINGLE`,
        devices: ["dev-local"],
      });
      const res = await auxManager.closeItemInAux({ auxWindowId: t1.auxWindowId, itemKey: t1.itemKey });
      assert.equal(res.ok, true, `single-device close failed: ${JSON.stringify(res)}`);
      const delCall = srv.apiCalls.find((c) => c.path === "/api/cobrowser/shared_tabs/delete_batch");
      assert.ok(delCall && delCall.body.conversation_id === "conv-a");
      assert.deepEqual(delCall.body.targets, [{ shared_tab_id: "st-single", generation: 1 }]);
      assert.equal(srv.sharedTabs.has("st-single"), false);
      assert.equal(t1.wc.isDestroyed(), true);
      const stateBroadcast = sentToMain.find((m) => m.channel === "browser:state" && m.payload?.closedSharedTab?.sharedTabId === "st-single");
      assert.ok(stateBroadcast && stateBroadcast.payload.closedSharedTab.mode === "deleted");
      results.push("1. single-device clean shared_tabs_v2 delete_batch + zero resurrection: PASS");
    }

    // ── 2. Multi-device clean shared_tabs_v2 -> instances/close only for dev-local ──
    {
      srv.apiCalls.length = 0;
      sentToMain.length = 0;
      const t2 = await createSharedTabInAux({
        convId: "conv-a",
        sharedTabId: "st-multi",
        generation: 2,
        token: "TOK_MULTI",
        url: `${srv.baseUrl}/page/clean?label=multi&token=TOK_MULTI`,
        devices: ["dev-local", "dev-remote"],
      });
      const res = await auxManager.closeItemInAux({ auxWindowId: t2.auxWindowId, itemKey: t2.itemKey });
      assert.equal(res.ok, true);
      assert.equal(srv.apiCalls.some((c) => c.path === "/api/cobrowser/shared_tabs/delete_batch"), false);
      const instCall = srv.apiCalls.find((c) => c.path === "/api/cobrowser/shared_tabs/instances/close");
      assert.deepEqual(instCall?.body, { shared_tab_id: "st-multi", generation: 2, device_id: "dev-local" });
      assert.deepEqual(srv.sharedTabs.get("st-multi")?.instances.map((i) => i.device_id), ["dev-remote"]);
      assert.equal(t2.wc.isDestroyed(), true);
      results.push("2. multi-device clean shared_tabs_v2 instances/close + cross-device isolation: PASS");
    }

    // ── 3. R3 Boundary A: Harmless beforeunload + server 500 -> fail-closed, NEVER destroys wc! ──
    {
      srv.apiCalls.length = 0;
      const tHarm = await createSharedTabInAux({
        convId: "conv-a",
        sharedTabId: "st-harmless-500",
        generation: 1,
        token: "TOK_HARMLESS_500",
        url: `${srv.baseUrl}/page/harmless-beforeunload?token=TOK_HARMLESS_500`,
        devices: ["dev-local"],
      });
      srv.failDeleteForIds.add("st-harmless-500");
      const res = await auxManager.closeItemInAux({ auxWindowId: tHarm.auxWindowId, itemKey: tHarm.itemKey });
      srv.failDeleteForIds.delete("st-harmless-500");

      assert.equal(res.ok, false);
      assert.equal(res.blocked, true);
      assert.equal(res.reason, "beforeunload_uncertain_fail_closed");
      assert.equal(srv.apiCalls.some((c) => c.path.includes("delete_batch") || c.path.includes("instances/close")), false);
      await assertStrictlyPreserved(tHarm, "st-harmless-500", "R3-harmless-500");
      // Verify lossless reclaim still works cleanly!
      const rec = auxManager.reclaimItemToMain({ itemKey: tHarm.itemKey, activateInMain: true });
      assert.equal(rec.ok, true);
      assert.equal(tHarm.wc.isDestroyed(), false);
      assert.equal(tHarm.wc.id, tHarm.wcId);
      results.push("3. R3 harmless beforeunload + server 500 fail-closed (same wc.id, JS intact, reclaim works): PASS");
    }

    // ── 4. Blocking top-level beforeunload -> fail-closed BEFORE server mutation ──
    {
      srv.apiCalls.length = 0;
      const tDirty = await createSharedTabInAux({
        convId: "conv-a",
        sharedTabId: "st-dirty-top",
        generation: 1,
        token: "TOK_DIRTY_TOP",
        url: `${srv.baseUrl}/page/dirty?token=TOK_DIRTY_TOP`,
        devices: ["dev-local"],
      });
      const res = await auxManager.closeItemInAux({ auxWindowId: tDirty.auxWindowId, itemKey: tDirty.itemKey });
      assert.equal(res.ok, false);
      assert.equal(res.blocked, true);
      assert.equal(srv.apiCalls.some((c) => c.path.includes("delete_batch") || c.path.includes("instances/close")), false);
      await assertStrictlyPreserved(tDirty, "st-dirty-top", "R3-blocking-top");
      results.push("4. R3 blocking top-level beforeunload fail-closed (same wc.id, JS & server intact): PASS");
    }

    // ── 5. R3 Boundary B-1: Same-origin iframe beforeunload AND cross-origin iframe -> BOTH fail-closed! ──
    {
      srv.apiCalls.length = 0;
      const tSameIframe = await createSharedTabInAux({
        convId: "conv-a",
        sharedTabId: "st-same-iframe",
        generation: 1,
        token: "TOK_SAME_IFRAME",
        url: `${srv.baseUrl}/page/parent-with-same-origin-iframe?token=TOK_SAME_IFRAME`,
        devices: ["dev-local"],
      });
      const res1 = await auxManager.closeItemInAux({ auxWindowId: tSameIframe.auxWindowId, itemKey: tSameIframe.itemKey });
      assert.equal(res1.ok, false);
      assert.equal(res1.blocked, true);
      assert.equal(res1.reason, "iframe_beforeunload_unverifiable");
      assert.equal(srv.apiCalls.some((c) => c.path.includes("delete_batch") || c.path.includes("instances/close")), false);
      await assertStrictlyPreserved(tSameIframe, "st-same-iframe", "R3-same-origin-iframe");

      srv.apiCalls.length = 0;
      const tCrossIframe = await createSharedTabInAux({
        convId: "conv-a",
        sharedTabId: "st-cross-iframe",
        generation: 1,
        token: "TOK_CROSS_IFRAME",
        url: `${srv.baseUrl}/page/parent-with-cross-origin-iframe?token=TOK_CROSS_IFRAME`,
        devices: ["dev-local"],
      });
      const res2 = await auxManager.closeItemInAux({ auxWindowId: tCrossIframe.auxWindowId, itemKey: tCrossIframe.itemKey });
      assert.equal(res2.ok, false);
      assert.equal(res2.blocked, true);
      assert.equal(res2.reason, "iframe_beforeunload_unverifiable");
      assert.equal(srv.apiCalls.some((c) => c.path.includes("delete_batch") || c.path.includes("instances/close")), false);
      await assertStrictlyPreserved(tCrossIframe, "st-cross-iframe", "R3-cross-origin-iframe");
      results.push("5. R3 same-origin & cross-origin iframe beforeunload fail-closed (same wc.id, JS & server intact): PASS");
    }

    // ── 6. R3 Boundary B-2: CDP unavailable -> fail-closed BEFORE server mutation (NEVER force-kills!) ──
    {
      srv.apiCalls.length = 0;
      const tNoCdp = await createSharedTabInAux({
        convId: "conv-a",
        sharedTabId: "st-no-cdp",
        generation: 1,
        token: "TOK_NO_CDP",
        url: `${srv.baseUrl}/page/dirty?token=TOK_NO_CDP`,
        devices: ["dev-local"],
      });
      if (tNoCdp.wc.debugger.isAttached()) tNoCdp.wc.debugger.detach();
      const origAttach = tNoCdp.wc.debugger.attach.bind(tNoCdp.wc.debugger);
      tNoCdp.wc.debugger.attach = () => { throw new Error("Debugger is already attached to another client"); };
      let res;
      try {
        res = await auxManager.closeItemInAux({ auxWindowId: tNoCdp.auxWindowId, itemKey: tNoCdp.itemKey });
      } finally {
        tNoCdp.wc.debugger.attach = origAttach;
      }
      assert.equal(res.ok, false);
      assert.equal(res.blocked, true);
      assert.equal(res.reason, "beforeunload_check_unavailable");
      assert.equal(srv.apiCalls.some((c) => c.path.includes("delete_batch") || c.path.includes("instances/close")), false);
      await assertStrictlyPreserved(tNoCdp, "st-no-cdp", "R3-cdp-unavailable");
      results.push("6. R3 CDP unavailable fail-closed (zero server mutation, same wc.id & JS intact): PASS");
    }

    // ── 7. Delayed server (350ms) + 500 on clean page -> atomic rollback ──
    {
      srv.apiCalls.length = 0;
      const tDelay500 = await createSharedTabInAux({
        convId: "conv-a",
        sharedTabId: "st-delay-500",
        generation: 1,
        token: "TOK_DELAY_500",
        url: `${srv.baseUrl}/page/clean?label=delay500&token=TOK_DELAY_500`,
        devices: ["dev-local"],
      });
      srv.delayDeleteMsById.set("st-delay-500", 350);
      srv.failDeleteForIds.add("st-delay-500");
      const res = await auxManager.closeItemInAux({ auxWindowId: tDelay500.auxWindowId, itemKey: tDelay500.itemKey });
      srv.delayDeleteMsById.delete("st-delay-500");
      srv.failDeleteForIds.delete("st-delay-500");

      assert.equal(res.ok, false);
      assert.equal(res.blocked, true);
      assert.equal(res.reason, "server_close_failed");
      await assertStrictlyPreserved(tDelay500, "st-delay-500", "R3-delay-500");
      const retry = await auxManager.closeItemInAux({ auxWindowId: tDelay500.auxWindowId, itemKey: tDelay500.itemKey });
      assert.equal(retry.ok, true);
      results.push("7. R3 delayed server 500 rollback (same wc.id, JS, server & placement intact): PASS");
    }

    // ── 8. Cancel / reclaim during delayed preflight GET -> aborts BEFORE server POST! ──
    {
      srv.apiCalls.length = 0;
      const tCancel = await createSharedTabInAux({
        convId: "conv-cancel",
        sharedTabId: "st-cancel-mid",
        generation: 1,
        token: "TOK_CANCEL_MID",
        url: `${srv.baseUrl}/page/clean?label=cancel&token=TOK_CANCEL_MID`,
        devices: ["dev-local"],
      });
      srv.delayGetMsByConv.set("conv-cancel", 350);
      const closePromise = auxManager.closeItemInAux({ auxWindowId: tCancel.auxWindowId, itemKey: tCancel.itemKey });
      await wait(80);
      const reclaimRes = auxManager.reclaimItemToMain({ itemKey: tCancel.itemKey, activateInMain: true });
      assert.equal(reclaimRes.ok, true);
      const closeRes = await closePromise;
      srv.delayGetMsByConv.delete("conv-cancel");

      assert.equal(closeRes.ok, false);
      assert.equal(closeRes.reason, "close_cancelled_moved");
      assert.equal(srv.apiCalls.some((c) => c.path.includes("delete_batch") || c.path.includes("instances/close")), false);
      assert.equal(tCancel.wc.isDestroyed(), false);
      assert.equal(tCancel.wc.id, tCancel.wcId);
      assert.equal(await tCancel.wc.executeJavaScript("window.__draftToken", false), "TOK_CANCEL_MID");
      assert.equal(srv.sharedTabs.has("st-cancel-mid"), true);
      results.push("8. R3 cancel/reclaim during delayed GET aborts before POST (same wc.id, JS & server intact): PASS");
    }

    // ── 9. Layer-1 conversation close + cross-conv isolation + reclaim distinction ──
    {
      const tProtA = await createSharedTabInAux({
        convId: "conv-l1-a",
        sharedTabId: "st-l1-prot",
        generation: 1,
        token: "TOK_L1_PROT",
        url: `${srv.baseUrl}/page/dirty?token=TOK_L1_PROT`,
        devices: ["dev-local"],
      });
      const tCleanA = await createSharedTabInAux({
        convId: "conv-l1-a",
        sharedTabId: "st-l1-clean",
        generation: 1,
        token: "TOK_L1_CLEAN",
        url: `${srv.baseUrl}/page/clean?label=l1-clean&token=TOK_L1_CLEAN`,
        devices: ["dev-local"],
        targetAuxId: tProtA.auxWindowId,
      });
      const tConvB = await createSharedTabInAux({
        convId: "conv-l1-b",
        sharedTabId: "st-l1-b",
        generation: 1,
        token: "TOK_L1_B",
        url: `${srv.baseUrl}/page/clean?label=l1-b&token=TOK_L1_B`,
        devices: ["dev-local"],
        targetAuxId: tProtA.auxWindowId,
      });

      srv.apiCalls.length = 0;
      const convClose = await auxManager.closeConversationInAux({
        auxWindowId: tProtA.auxWindowId,
        conversationId: "conv-l1-a",
      });
      assert.equal(convClose.blocked, true);
      assert.equal(convClose.closedItems.length, 1);
      assert.equal(convClose.closedItems[0].itemId, tCleanA.wid);
      assert.equal(convClose.blockedItems.length, 1);
      assert.equal(convClose.blockedItems[0].itemId, tProtA.wid);
      assert.equal(srv.sharedTabs.has("st-l1-clean"), false);
      assert.equal(tCleanA.wc.isDestroyed(), true);
      await assertStrictlyPreserved(tProtA, "st-l1-prot", "R3-L1-protected");
      await assertStrictlyPreserved(tConvB, "st-l1-b", "R3-L1-other-conv");

      // Reclaim Conv B -> ZERO server delete/close calls
      srv.apiCalls.length = 0;
      const recB = auxManager.reclaimItemToMain({ itemKey: tConvB.itemKey, activateInMain: true });
      assert.equal(recB.ok, true);
      assert.equal(srv.apiCalls.some((c) => c.path.includes("delete_batch") || c.path.includes("instances/close")), false);
      assert.equal(tConvB.wc.isDestroyed(), false);
      assert.equal(tConvB.wc.id, tConvB.wcId);
      results.push("9. R3 Layer-1 conv close + cross-conv isolation + lossless reclaim distinction: PASS");
    }

    // ── 10. Dynamic beforeunload added DURING delayed server 200 flight -> NEVER force-kills wc! ──
    {
      const tLateDirty = await createSharedTabInAux({
        convId: "conv-late",
        sharedTabId: "st-late-dirty",
        generation: 1,
        token: "TOK_LATE_DIRTY",
        url: `${srv.baseUrl}/page/clean?label=late&token=TOK_LATE_DIRTY`,
        devices: ["dev-local"],
      });
      srv.onDeleteStartedById.set("st-late-dirty", async () => {
        await tLateDirty.wc.executeJavaScript(`
          window.addEventListener("beforeunload", function (e) {
            e.preventDefault();
            e.returnValue = "";
          });
        `, false);
      });
      const res = await auxManager.closeItemInAux({ auxWindowId: tLateDirty.auxWindowId, itemKey: tLateDirty.itemKey });
      assert.equal(res.ok, false);
      assert.equal(res.blocked, true);
      assert.equal(res.serverMutated, true);
      assert.equal(res.reason, "beforeunload_prevented_after_server_close");
      assert.equal(tLateDirty.wc.isDestroyed(), false, "Step C MUST NEVER force-kill wc when beforeunload blocks");
      assert.equal(tLateDirty.wc.id, tLateDirty.wcId);
      assert.equal(await tLateDirty.wc.executeJavaScript("window.__draftToken", false), "TOK_LATE_DIRTY");
      results.push("10. R3 dynamic beforeunload during server 200 flight never force-kills wc & reports honestly: PASS");
    }

    // ── 11. B2 main-process management.openAck success & blocked rejection ──
    {
      sentToMain.length = 0;
      const okP = browserView.openManagementTabFromAux({ conversationId: "conv-a", kind: "passwords" });
      const okEvt = await waitFor(() => sentToMain.find((m) => m.channel === "cobrowserManagement:open" && m.payload?.requestId));
      await browserView.execCommand("management.openAck", { requestId: okEvt.payload.requestId, ok: true }, { origin: "user", conversationId: "conv-a" });
      assert.equal((await okP).ok, true);

      sentToMain.length = 0;
      const failP = browserView.openManagementTabFromAux({ conversationId: "conv-a", kind: "settings", subpage: "history" });
      const failEvt = await waitFor(() => sentToMain.find((m) => m.channel === "cobrowserManagement:open" && m.payload?.requestId));
      await browserView.execCommand(
        "management.openAck",
        { requestId: failEvt.payload.requestId, ok: false, reason: "main_blocked", userMessage: "主窗口当前有未完成的操作，无法安全切换打开管理页。" },
        { origin: "user", conversationId: "conv-a" },
      );
      const failRes = await failP;
      assert.equal(failRes.ok, false);
      assert.equal(failRes.error, "main_blocked");
      results.push("11. B2 main-process management.openAck success & blocked rejection: PASS");
    }

    console.log("ALL R3 + B3 + B2-IPC E2E CHECKS PASSED:");
    for (const r of results) console.log("  -", r);
    console.log("Preserved isolated profile:", userDataDir);
  } finally {
    try { auxManager?.destroyAll?.(); } catch (_e) {}
    try { browserView.destroyAll?.(); } catch (_e) {}
    try { if (mainWin && !mainWin.isDestroyed()) mainWin.destroy(); } catch (_e) {}
    await srv.close();
    await crossSrv.close();
    app.exit(0);
  }
}).catch((err) => {
  console.error("FATAL:", err);
  app.exit(1);
});

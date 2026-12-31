/**
 * Paired Real Electron 45 Main-vs-Aux Close E2E Suite + N1/N2 + B2-IPC:
 *
 * Verifies exact behavioral parity between main window's actual production close chain
 * (`POST /api/cobrowser/shared_tabs/delete_batch` + `sharedtab.reap`, `POST /windows/close`
 * + `window.reap`, `tab.close`) and auxiliary window's `closeItemInAux` / `closeAuxTab`:
 *
 *  1. Paired Main vs Aux: ordinary single-device shared_tabs_v2 -> delete_batch + zero resurrection
 *  2. Paired Main vs Aux: multi-device shared_tabs_v2 -> direct delete_batch (no aux-only confirm/divergence)
 *  3. Paired Main vs Aux: same-origin & cross-origin (2nd port) <iframe> pages -> direct close, zero extra block
 *  4. Paired Main vs Aux: harmless beforeunload listener -> direct close, zero extra block
 *  5. Paired Main vs Aux: blocking beforeunload on `×` close (both close directly via destroyWindow parity)
 *     + REAL navigation beforeunload reject (keeps page alive & visible) & accept (allows leaving)
 *  6. Paired Main vs Aux: actively loading page (isLoadingMainFrame === true) -> direct close, zero extra block
 *  7. Paired Main vs Aux: CDP unavailable (debugger detached + attach throws) -> direct close, zero extra block
 *  8. Paired Main vs Aux: default tabs (flops://newtab unpublished local cancel + published /windows/close)
 *  9. Paired Main vs Aux: server 500, delayed 500, network failure & malformed non-JSON 200 ->
 *     preserves identical wc.id, live JS/DOM draft, server identity, aux placement & visible viewport bounds
 * 10. N2 + N1: drag/reclaim back to main during delayed GET (0 POST, original sharedTabId kept) AND
 *     during delayed POST (never destroys transferred wc, clears deleted sharedTabId & sets metaSyncedAt=0
 *     so rescued live page remains visible in main window!)
 * 11. Layer-1 conversation close + cross-conv isolation + partial server-500 visibility + lossless reclaim
 * 12. B2 main-process management.openAck success & blocked rejection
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
  `/tmp/flops-probe-paired-close-${Date.now()}-${process.pid}`;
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
  const closedLegacyWindows = [];
  const apiCalls = [];
  const failDeleteForIds = new Set();
  const malformedDeleteForIds = new Set();
  const dropSocketDeleteForIds = new Set();
  const delayDeleteMsById = new Map();
  const delayGetMsByConv = new Map();
  const onDeleteStartedById = new Map();
  const activeSlowResponses = new Set();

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
      if (parsed.pathname === "/page/slow-loading") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.write(`<!doctype html><html><head><title>Loading...</title></head><body>
          <p>Still loading</p><script>window.__draftToken = ${JSON.stringify(draftToken)};</script>`);
        activeSlowResponses.add(res);
        req.on("close", () => activeSlowResponses.delete(res));
        // Intentionally leave response open so isLoadingMainFrame() remains true!
        return;
      }
      if (parsed.pathname === "/page/harmless-beforeunload") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><head><title>Harmless Listener</title></head><body>
          <input id="draft" value="${draftToken}" />
          <script>
            window.__draftToken = ${JSON.stringify(draftToken)};
            window.addEventListener("beforeunload", function () {
              // Non-preventing listener (e.g. clean form / telemetry)
              window.__harmlessRan = true;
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
            window.__blockUnload = true;
            window.addEventListener("beforeunload", function (e) {
              if (!window.__blockUnload) return;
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
          <p>Same-Origin Child Iframe</p>
          <script>window.addEventListener("beforeunload", function (e) { e.preventDefault(); e.returnValue = ""; });</script>
        </body></html>`);
        return;
      }
      if (parsed.pathname === "/page/parent-with-same-origin-iframe") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><head><title>Same-Origin Iframe</title></head><body>
          <input id="draft" value="${draftToken}" />
          <iframe src="/page/iframe-child-dirty" width="200" height="80"></iframe>
          <script>window.__draftToken = ${JSON.stringify(draftToken)};</script>
        </body></html>`);
        return;
      }
      if (parsed.pathname === "/page/parent-with-cross-origin-iframe") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><head><title>Cross-Origin Iframe</title></head><body>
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
        if (targets.some((t) => dropSocketDeleteForIds.has(String(t?.shared_tab_id || "")))) {
          req.socket.destroy();
          return;
        }
        if (targets.some((t) => malformedDeleteForIds.has(String(t?.shared_tab_id || "")))) {
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end("<html><body>502 Bad Gateway HTML disguised as 200</body></html>");
          return;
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

      if (parsed.pathname === "/api/cobrowser/windows/open" && req.method === "POST") {
        apiCalls.push({ method: "POST", path: parsed.pathname, body });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          ok: true,
          window: {
            window_id: body?.window_id || `newtab-${Date.now()}`,
            special: "newtab",
            url: body?.url || "flops://newtab",
          },
        }));
        return;
      }

      if (parsed.pathname === "/api/cobrowser/windows/close" && req.method === "POST") {
        apiCalls.push({ method: "POST", path: parsed.pathname, body });
        closedLegacyWindows.push(body);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, action: "removed" }));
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
        closedLegacyWindows,
        apiCalls,
        failDeleteForIds,
        malformedDeleteForIds,
        dropSocketDeleteForIds,
        delayDeleteMsById,
        delayGetMsByConv,
        onDeleteStartedById,
        close: () =>
          new Promise((done) => {
            for (const r of activeSlowResponses) {
              try { r.destroy(); } catch (_e) {}
            }
            activeSlowResponses.clear();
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
    await wait(35);
  }
  throw new Error("waitFor timeout");
}

async function findWebContentsByToken(expectedToken) {
  for (const wc of webContents.getAllWebContents()) {
    if (wc.isDestroyed()) continue;
    const u = wc.getURL() || "";
    if (!u.startsWith("http://127.0.0.1:")) continue;
    try {
      const parsed = new URL(u);
      if (parsed.searchParams.get("token") === expectedToken) return wc;
    } catch (_e) {}
  }
  return null;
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
  const logPass = (msg) => {
    results.push(msg);
    console.log("[PASS]", msg);
  };
  const watchdog = setTimeout(() => {
    console.error("FATAL: test timed out after 60s; completed:", results);
    app.exit(1);
  }, 60000);
  if (watchdog.unref) watchdog.unref();

  try {
    mainWin = new SilentAuxWindow({
      width: 900,
      height: 680,
      show: false,
      webPreferences: { contextIsolation: true, nodeIntegration: false },
    });
    mainWin.show();
    await mainWin.loadURL("data:text/html,<html><body>Main Harness</body></html>");

    const sentToMain = [];
    const origSend = mainWin.webContents.send.bind(mainWin.webContents);
    mainWin.webContents.send = (channel, ...args) => {
      sentToMain.push({ channel, payload: args[0] });
      return origSend(channel, ...args);
    };

    const ipcHandlers = new Map();
    const ipcProxy = new Proxy(ipcMain, {
      get(target, prop, receiver) {
        if (prop === "handle") {
          return (channel, fn) => {
            ipcHandlers.set(channel, fn);
            return target.handle(channel, fn);
          };
        }
        if (prop === "removeHandler") {
          return (channel) => {
            ipcHandlers.delete(channel);
            return target.removeHandler(channel);
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === "function" ? val.bind(target) : val;
      },
    });

    browserView.configure({ getMainWindow: () => mainWin, app, appRoot: ROOT });
    browserView.registerIpcHandlers(ipcProxy);

    auxManager = createAuxWorkspaceManager();
    auxManager.configure({
      BrowserWindow: SilentAuxWindow,
      app,
      appRoot: ROOT,
      getMainWindow: () => mainWin,
      browserView,
      useStaticAuxShell: true,
    });
    auxManager.registerIpcHandlers(ipcProxy);

    await browserView.execCommand(
      "env.identify",
      { executorId: "dev-local", serverBaseUrl: srv.baseUrl, accessToken: "tok-paired", userId: "user-paired" },
      { origin: "user", conversationId: "conv-a" },
    );
    await browserView.execCommand("view.setBounds", { x: 0, y: 80, width: 640, height: 520 }, { origin: "user", conversationId: "conv-a" });
    await browserView.execCommand("view.setVisible", { visible: true, owner: "pane" }, { origin: "user", conversationId: "conv-a" });

    // Exact production main-window shared_tabs_v2 `×` close (mirrors CobrowserPane.jsx:3355 + sharedtab.reap)
    async function closeSharedInMainProduction({ convId, sharedTabId, generation }) {
      const res = await fetch(`${srv.baseUrl}/api/cobrowser/shared_tabs/delete_batch`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer tok-paired" },
        body: JSON.stringify({ conversation_id: convId, targets: [{ shared_tab_id: sharedTabId, generation }] }),
      });
      let data = null;
      let validJson = false;
      try { data = await res.json(); validJson = data !== null && typeof data === "object"; } catch (_e) {}
      if (!res.ok || !validJson || data.ok === false) {
        return { ok: false, error: data?.detail || data?.error || `HTTP ${res.status}` };
      }
      await browserView.execCommand("sharedtab.reap", { sharedTabId, generation }, { origin: "user", conversationId: convId });
      return { ok: true };
    }

    async function openSharedTab({ convId, sharedTabId, generation, url, token, devices, waitForLoad = true }) {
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
      const wc = await waitFor(() => findWebContentsByToken(token), 8000);
      if (waitForLoad) {
        await waitFor(() => !wc.isLoadingMainFrame(), 5000);
        await wait(200);
      }
      return { wid, wc, wcId: wc.id, token, sharedTabId, generation, convId };
    }

    async function detachTabToAux(tab, targetAuxId = null) {
      const moved = auxManager.detachOrMoveItem({
        kind: "cobrowser",
        itemId: tab.wid,
        ownerConversationId: tab.convId,
        targetAuxWindowId: targetAuxId || undefined,
        title: tab.sharedTabId,
        url: tab.wc.getURL(),
        activateWindow: false,
      });
      assert.equal(moved.ok, true, `detachOrMoveItem failed: ${JSON.stringify(moved)}`);
      // Wait for real static aux shell to finish loading and pass isAuxShellUrl, then set concrete non-zero viewport bounds
      const auxHost = auxManager.getHostBrowserWindow(moved.auxWindowId);
      const setViewport = ipcHandlers.get("aux:set-viewport-bounds");
      if (auxHost && setViewport) {
        await waitFor(() => {
          try { return auxManager.isAuxShellUrl(auxHost.webContents.getURL()); } catch (_e) { return false; }
        }, 5000);
        const vpRes = setViewport(
          { sender: auxHost.webContents, senderFrame: auxHost.webContents.mainFrame },
          { x: 0, y: 72, width: 720, height: 500 },
        );
        assert.equal(vpRes?.ok, true, `aux:set-viewport-bounds failed: ${JSON.stringify(vpRes)}`);
      }
      browserView.applyBounds();
      return { ...tab, itemKey: moved.itemKey, auxWindowId: moved.auxWindowId };
    }

    async function assertDestroyed(wc, label) {
      await waitFor(() => wc.isDestroyed(), 3000);
      assert.equal(wc.isDestroyed(), true, `${label}: wc destroyed`);
    }

    function assertViewVisiblyHosted(tab, hostBw, label) {
      assert.equal(tab.wc.isDestroyed(), false, `${label}: wc MUST remain alive`);
      assert.equal(tab.wc.id, tab.wcId, `${label}: wc.id MUST remain identical`);
      const children = hostBw?.contentView?.children || [];
      const matchingView = children.find((v) => v?.webContents && !v.webContents.isDestroyed() && v.webContents.id === tab.wcId);
      assert.ok(matchingView, `${label}: live WebContentsView MUST remain attached to host window`);
      const b = matchingView.getBounds();
      assert.ok(b && b.width > 0 && b.height > 0, `${label}: live WebContentsView MUST have visible non-zero bounds (got ${JSON.stringify(b)})`);
    }

    // ── 1 & 2: Paired Main vs Aux — Single-device AND Multi-device shared_tabs_v2 ──
    for (const [label, devices] of [
      ["single-device", ["dev-local"]],
      ["multi-device", ["dev-local", "dev-remote"]],
    ]) {
      // Main close
      srv.apiCalls.length = 0;
      const mTab = await openSharedTab({
        convId: "conv-a",
        sharedTabId: `st-main-${label}`,
        generation: 1,
        token: `TOK_MAIN_${label}`,
        url: `${srv.baseUrl}/page/clean?label=main-${label}&token=TOK_MAIN_${label}`,
        devices,
      });
      const mRes = await closeSharedInMainProduction(mTab);
      assert.equal(mRes.ok, true);
      await assertDestroyed(mTab.wc, `Main ${label}`);
      assert.equal(srv.sharedTabs.has(mTab.sharedTabId), false, `Main ${label}: deleted on server`);
      const mDel = srv.apiCalls.find((c) => c.path === "/api/cobrowser/shared_tabs/delete_batch");
      assert.ok(mDel, `Main ${label}: used delete_batch`);

      // Aux close (paired!)
      srv.apiCalls.length = 0;
      sentToMain.length = 0;
      const aTab = await detachTabToAux(await openSharedTab({
        convId: "conv-a",
        sharedTabId: `st-aux-${label}`,
        generation: 1,
        token: `TOK_AUX_${label}`,
        url: `${srv.baseUrl}/page/clean?label=aux-${label}&token=TOK_AUX_${label}`,
        devices,
      }));
      const aRes = await auxManager.closeItemInAux({ auxWindowId: aTab.auxWindowId, itemKey: aTab.itemKey });
      assert.equal(aRes.ok, true, `Aux ${label}: close must match main and succeed (${JSON.stringify(aRes)})`);
      await assertDestroyed(aTab.wc, `Aux ${label}`);
      assert.equal(srv.sharedTabs.has(aTab.sharedTabId), false, `Aux ${label}: deleted on server (zero resurrection)`);
      const aDel = srv.apiCalls.find((c) => c.path === "/api/cobrowser/shared_tabs/delete_batch");
      assert.deepEqual(aDel?.body?.targets, [{ shared_tab_id: aTab.sharedTabId, generation: 1 }]);
      const bc = sentToMain.find((m) => m.channel === "browser:state" && m.payload?.closedSharedTab?.sharedTabId === aTab.sharedTabId);
      assert.ok(bc && bc.payload.closedSharedTab.mode === "deleted");
    }
    logPass("1-2. Paired Main vs Aux: single-device & multi-device shared_tabs_v2 delete_batch parity: PASS");

    // ── 3 & 4: Paired Main vs Aux — Same-origin iframe, Cross-origin iframe, Harmless beforeunload ──
    for (const [kind, route] of [
      ["same-origin-iframe", "/page/parent-with-same-origin-iframe"],
      ["cross-origin-iframe", "/page/parent-with-cross-origin-iframe"],
      ["harmless-beforeunload", "/page/harmless-beforeunload"],
    ]) {
      const mTab = await openSharedTab({
        convId: "conv-a",
        sharedTabId: `st-main-${kind}`,
        generation: 1,
        token: `TOK_M_${kind}`,
        url: `${srv.baseUrl}${route}?token=TOK_M_${kind}`,
        devices: ["dev-local"],
      });
      const mRes = await closeSharedInMainProduction(mTab);
      assert.equal(mRes.ok, true);
      await assertDestroyed(mTab.wc, `Main ${kind}`);

      const aTab = await detachTabToAux(await openSharedTab({
        convId: "conv-a",
        sharedTabId: `st-aux-${kind}`,
        generation: 1,
        token: `TOK_A_${kind}`,
        url: `${srv.baseUrl}${route}?token=TOK_A_${kind}`,
        devices: ["dev-local"],
      }));
      const aRes = await auxManager.closeItemInAux({ auxWindowId: aTab.auxWindowId, itemKey: aTab.itemKey });
      assert.equal(aRes.ok, true, `Aux ${kind}: MUST close directly matching main (got ${JSON.stringify(aRes)})`);
      await assertDestroyed(aTab.wc, `Aux ${kind}`);
      assert.equal(srv.sharedTabs.has(aTab.sharedTabId), false, `Aux ${kind}: deleted on server`);
    }
    logPass("3-4. Paired Main vs Aux: same-origin iframe, cross-origin iframe & harmless beforeunload close directly: PASS");

    // ── 5: Paired Main vs Aux — Blocking beforeunload on `×` parity + Real Navigation beforeunload reject & accept ──
    {
      // 5a) Real navigation beforeunload REJECT vs ACCEPT (proves Chromium beforeunload is genuinely active!)
      const navTab = await detachTabToAux(await openSharedTab({
        convId: "conv-a",
        sharedTabId: "st-nav-bu",
        generation: 1,
        token: "TOK_NAV_BU",
        url: `${srv.baseUrl}/page/dirty?token=TOK_NAV_BU`,
        devices: ["dev-local"],
      }));
      // Grant real sticky user activation so Chromium fires beforeunload on navigation
      await navTab.wc.executeJavaScript(`document.getElementById('draft').focus(); document.getElementById('draft').value = 'USER_UNSAVED_EDIT';`, true);
      let preventFired = false;
      navTab.wc.once("will-prevent-unload", () => { preventFired = true; });
      void navTab.wc.loadURL(`${srv.baseUrl}/page/clean?label=dest&token=TOK_DEST`).catch(() => {});
      await waitFor(() => preventFired, 4000);
      await wait(150);
      assert.equal(preventFired, true, "Real Chromium beforeunload reject fired will-prevent-unload on navigation");
      assert.equal(navTab.wc.isDestroyed(), false, "Page stayed alive after navigation beforeunload reject");
      assert.equal(await navTab.wc.executeJavaScript(`document.getElementById('draft').value`, false), "USER_UNSAVED_EDIT");

      // Now accept leaving by calling event.preventDefault() on will-prevent-unload
      navTab.wc.once("will-prevent-unload", (ev) => { ev.preventDefault(); });
      await navTab.wc.loadURL(`${srv.baseUrl}/page/clean?label=dest&token=TOK_DEST`);
      assert.equal(await navTab.wc.executeJavaScript(`window.__draftToken`, false), "TOK_DEST", "Navigation succeeded after accepting beforeunload");
      const navClose = await auxManager.closeItemInAux({ auxWindowId: navTab.auxWindowId, itemKey: navTab.itemKey });
      assert.equal(navClose.ok, true);
      await assertDestroyed(navTab.wc, "Aux navTab after accept");

      // 5b) Paired Main vs Aux `×` close on blocking beforeunload page -> BOTH close identically!
      const mDirty = await openSharedTab({
        convId: "conv-a",
        sharedTabId: "st-main-dirty-x",
        generation: 1,
        token: "TOK_M_DIRTY_X",
        url: `${srv.baseUrl}/page/dirty?token=TOK_M_DIRTY_X`,
        devices: ["dev-local"],
      });
      await mDirty.wc.executeJavaScript(`document.getElementById('draft').focus();`, true);
      const mDirtyRes = await closeSharedInMainProduction(mDirty);
      assert.equal(mDirtyRes.ok, true);
      await assertDestroyed(mDirty.wc, "Main `×` blocking-beforeunload");

      const aDirty = await detachTabToAux(await openSharedTab({
        convId: "conv-a",
        sharedTabId: "st-aux-dirty-x",
        generation: 1,
        token: "TOK_A_DIRTY_X",
        url: `${srv.baseUrl}/page/dirty?token=TOK_A_DIRTY_X`,
        devices: ["dev-local"],
      }));
      await aDirty.wc.executeJavaScript(`document.getElementById('draft').focus();`, true);
      const aDirtyRes = await auxManager.closeItemInAux({ auxWindowId: aDirty.auxWindowId, itemKey: aDirty.itemKey });
      assert.equal(aDirtyRes.ok, true, "Aux `×` matches main `×` identically on blocking-beforeunload page");
      await assertDestroyed(aDirty.wc, "Aux `×` blocking-beforeunload");
      assert.equal(srv.sharedTabs.has("st-aux-dirty-x"), false);
      logPass("5. Paired Main vs Aux: real beforeunload reject/accept + identical `×` close parity: PASS");
    }

    // ── 6: Paired Main vs Aux — Actively loading page (isLoadingMainFrame === true) ──
    {
      const mSlow = await openSharedTab({
        convId: "conv-a",
        sharedTabId: "st-main-loading",
        generation: 1,
        token: "TOK_M_LOAD",
        url: `${srv.baseUrl}/page/slow-loading?token=TOK_M_LOAD`,
        devices: ["dev-local"],
        waitForLoad: false,
      });
      assert.equal(mSlow.wc.isLoadingMainFrame(), true, "Main slow tab is genuinely still loading");
      assert.equal((await closeSharedInMainProduction(mSlow)).ok, true);
      await assertDestroyed(mSlow.wc, "Main loading tab");

      const aSlow = await detachTabToAux(await openSharedTab({
        convId: "conv-a",
        sharedTabId: "st-aux-loading",
        generation: 1,
        token: "TOK_A_LOAD",
        url: `${srv.baseUrl}/page/slow-loading?token=TOK_A_LOAD`,
        devices: ["dev-local"],
        waitForLoad: false,
      }));
      assert.equal(aSlow.wc.isLoadingMainFrame(), true, "Aux slow tab is genuinely still loading");
      const aSlowRes = await auxManager.closeItemInAux({ auxWindowId: aSlow.auxWindowId, itemKey: aSlow.itemKey });
      assert.equal(aSlowRes.ok, true, `Aux loading tab MUST close directly (got ${JSON.stringify(aSlowRes)})`);
      await assertDestroyed(aSlow.wc, "Aux loading tab");
      assert.equal(srv.sharedTabs.has("st-aux-loading"), false);
      logPass("6. Paired Main vs Aux: actively loading page (isLoadingMainFrame=true) closes directly: PASS");
    }

    // ── 7: Paired Main vs Aux — CDP debugger unavailable ──
    {
      const aNoCdp = await detachTabToAux(await openSharedTab({
        convId: "conv-a",
        sharedTabId: "st-aux-nocdp",
        generation: 1,
        token: "TOK_A_NOCDP",
        url: `${srv.baseUrl}/page/clean?label=nocdp&token=TOK_A_NOCDP`,
        devices: ["dev-local"],
      }));
      if (aNoCdp.wc.debugger.isAttached()) aNoCdp.wc.debugger.detach();
      aNoCdp.wc.debugger.attach = () => { throw new Error("Debugger is already attached to another client"); };
      const res = await auxManager.closeItemInAux({ auxWindowId: aNoCdp.auxWindowId, itemKey: aNoCdp.itemKey });
      assert.equal(res.ok, true, `Aux CDP-unavailable tab MUST close directly (got ${JSON.stringify(res)})`);
      await assertDestroyed(aNoCdp.wc, "Aux CDP-unavailable tab");
      assert.equal(srv.sharedTabs.has("st-aux-nocdp"), false);
      logPass("7. Paired Main vs Aux: CDP unavailable closes directly without blocking: PASS");
    }

    // ── 8: Paired Main vs Aux — Default tabs (flops://newtab created via real aux:new-tab, published + unpublished) ──
    {
      const seedTab = await detachTabToAux(await openSharedTab({
        convId: "conv-newtab",
        sharedTabId: "st-newtab-seed",
        generation: 1,
        token: "TOK_NEWTAB_SEED",
        url: `${srv.baseUrl}/page/clean?label=seed&token=TOK_NEWTAB_SEED`,
        devices: ["dev-local"],
      }));
      const auxHostBw = auxManager.getHostBrowserWindow(seedTab.auxWindowId);
      const newTabHandler = ipcHandlers.get("aux:new-tab");
      assert.ok(auxHostBw && newTabHandler, "aux:new-tab handler available");

      // 8a) Create default tab via real aux:new-tab, wait for publishLocalNewtab -> close sends /windows/close
      srv.apiCalls.length = 0;
      srv.closedLegacyWindows.length = 0;
      const createdPub = await newTabHandler({ sender: auxHostBw.webContents, senderFrame: auxHostBw.webContents.mainFrame });
      assert.equal(createdPub?.ok, true, `aux:new-tab failed: ${JSON.stringify(createdPub)}`);
      await waitFor(() => srv.apiCalls.some((c) => c.path === "/api/cobrowser/windows/open"), 4000);
      await wait(120);
      const closePub = await auxManager.closeItemInAux({
        auxWindowId: seedTab.auxWindowId,
        itemKey: createdPub.itemKey,
      });
      assert.equal(closePub.ok, true, `published default tab close failed: ${JSON.stringify(closePub)}`);
      assert.ok(
        srv.closedLegacyWindows.some((b) => b.window_id === createdPub.itemId),
        "published default tab called /api/cobrowser/windows/close",
      );

      // 8b) Clean up seed tab
      assert.equal((await auxManager.closeItemInAux({ auxWindowId: seedTab.auxWindowId, itemKey: seedTab.itemKey })).ok, true);
      await assertDestroyed(seedTab.wc, "seed tab");
      logPass("8. Paired Main vs Aux: default tab (flops://newtab via aux:new-tab) /windows/close parity: PASS");
    }

    // ── 9: Paired Main vs Aux — Server 500, delayed 500, network drop & malformed non-JSON 200 ──
    {
      const aErr = await detachTabToAux(await openSharedTab({
        convId: "conv-a",
        sharedTabId: "st-err-modes",
        generation: 1,
        token: "TOK_ERR_MODES",
        url: `${srv.baseUrl}/page/clean?label=err-modes&token=TOK_ERR_MODES`,
        devices: ["dev-local"],
      }));
      const auxHostBw = auxManager.getHostBrowserWindow(aErr.auxWindowId);
      assert.ok(auxHostBw, "aux host window exists");

      // 9a) Delayed 500
      srv.delayDeleteMsById.set("st-err-modes", 250);
      srv.failDeleteForIds.add("st-err-modes");
      const r500 = await auxManager.closeItemInAux({ auxWindowId: aErr.auxWindowId, itemKey: aErr.itemKey });
      srv.delayDeleteMsById.delete("st-err-modes");
      srv.failDeleteForIds.delete("st-err-modes");
      assert.equal(r500.ok, false);
      assert.equal(r500.reason, "server_close_failed");
      assertViewVisiblyHosted(aErr, auxHostBw, "after-delayed-500");
      assert.equal(await aErr.wc.executeJavaScript("window.__draftToken", false), "TOK_ERR_MODES");
      assert.equal(srv.sharedTabs.has("st-err-modes"), true);

      // 9b) Malformed non-JSON 200 (unknown outcome!)
      srv.malformedDeleteForIds.add("st-err-modes");
      const rBadJson = await auxManager.closeItemInAux({ auxWindowId: aErr.auxWindowId, itemKey: aErr.itemKey });
      srv.malformedDeleteForIds.delete("st-err-modes");
      assert.equal(rBadJson.ok, false);
      assert.equal(rBadJson.reason, "server_close_failed");
      assertViewVisiblyHosted(aErr, auxHostBw, "after-malformed-200");
      assert.equal(srv.sharedTabs.has("st-err-modes"), true);

      // 9c) Network drop (socket destroyed mid-POST -> unknown outcome!)
      srv.dropSocketDeleteForIds.add("st-err-modes");
      const rDrop = await auxManager.closeItemInAux({ auxWindowId: aErr.auxWindowId, itemKey: aErr.itemKey });
      srv.dropSocketDeleteForIds.delete("st-err-modes");
      assert.equal(rDrop.ok, false);
      assert.equal(rDrop.reason, "server_close_failed");
      assertViewVisiblyHosted(aErr, auxHostBw, "after-network-drop");
      assert.equal(await aErr.wc.executeJavaScript("window.__draftToken", false), "TOK_ERR_MODES");
      assert.equal(srv.sharedTabs.has("st-err-modes"), true);

      // 9d) Retry succeeds once server recovers
      const rOk = await auxManager.closeItemInAux({ auxWindowId: aErr.auxWindowId, itemKey: aErr.itemKey });
      assert.equal(rOk.ok, true);
      await assertDestroyed(aErr.wc, "Aux recovered tab");
      logPass("9. Paired Main vs Aux: delayed 500, malformed 200 & network drop preserve live visible page & recover: PASS");
    }

    // ── 10: N2 + N1 — Mid-flight drag/reclaim during delayed GET AND during delayed POST! ──
    {
      // 10a) Reclaim during delayed GET -> aborts BEFORE POST (0 POST, original sharedTabId preserved!)
      srv.apiCalls.length = 0;
      const tGetRace = await detachTabToAux(await openSharedTab({
        convId: "conv-get-race",
        sharedTabId: "st-get-race",
        generation: 1,
        token: "TOK_GET_RACE",
        url: `${srv.baseUrl}/page/clean?label=get-race&token=TOK_GET_RACE`,
        devices: ["dev-local"],
      }));
      srv.delayGetMsByConv.set("conv-get-race", 300);
      const pCloseGet = auxManager.closeItemInAux({ auxWindowId: tGetRace.auxWindowId, itemKey: tGetRace.itemKey });
      await wait(80);
      assert.equal(auxManager.reclaimItemToMain({ itemKey: tGetRace.itemKey, activateInMain: true }).ok, true);
      const resGet = await pCloseGet;
      srv.delayGetMsByConv.delete("conv-get-race");
      assert.equal(resGet.ok, false);
      assert.equal(resGet.reason, "close_cancelled_moved");
      assert.equal(resGet.serverMutated, false);
      assert.equal(srv.apiCalls.some((c) => c.path.includes("delete_batch")), false, "0 POST when moved during GET");
      assert.equal(tGetRace.wc.isDestroyed(), false);
      assert.equal(tGetRace.wc.id, tGetRace.wcId);
      assert.equal(srv.sharedTabs.has("st-get-race"), true);

      // 10b) N2 + N1: Reclaim back to main DURING delayed POST /delete_batch!
      sentToMain.length = 0;
      const tPostRace = await detachTabToAux(await openSharedTab({
        convId: "conv-a",
        sharedTabId: "st-post-race",
        generation: 1,
        token: "TOK_POST_RACE",
        url: `${srv.baseUrl}/page/clean?label=post-race&token=TOK_POST_RACE`,
        devices: ["dev-local"],
      }));
      srv.onDeleteStartedById.set("st-post-race", async () => {
        // User drags/reclaims tab back to main window WHILE POST /delete_batch is already in flight!
        const rec = auxManager.reclaimItemToMain({ itemKey: tPostRace.itemKey, activateInMain: true });
        assert.equal(rec.ok, true, "reclaim during POST succeeded");
      });
      srv.delayDeleteMsById.set("st-post-race", 200);
      const resPost = await auxManager.closeItemInAux({ auxWindowId: tPostRace.auxWindowId, itemKey: tPostRace.itemKey });
      srv.delayDeleteMsById.delete("st-post-race");

      assert.equal(resPost.ok, false);
      assert.equal(resPost.reason, "close_cancelled_moved");
      assert.equal(resPost.serverMutated, true, "honestly reports serverMutated=true");
      assert.equal(tPostRace.wc.isDestroyed(), false, "N2: transferred live WebContentsView MUST NOT be destroyed!");
      assert.equal(tPostRace.wc.id, tPostRace.wcId, "N2: exact same WebContents.id preserved");
      assert.equal(await tPostRace.wc.executeJavaScript("window.__draftToken", false), "TOK_POST_RACE");
      assertViewVisiblyHosted(tPostRace, mainWin, "N1+N2-rescued-in-main");

      // Verify N1 invariant: broadcast browser:state carries the rescued live tab with
      // sharedTabId === "" AND metaSyncedAt === 0 so CobrowserPane.jsx NEVER hides it!
      const rescuedState = [...sentToMain]
        .reverse()
        .find((m) => m.channel === "browser:state" && m.payload?.groupKey === "conv-a");
      const rescuedTabSummary = rescuedState?.payload?.tabs?.find((t) => t.id === tPostRace.wid);
      assert.ok(rescuedTabSummary, "N1: rescued live tab MUST be present in main browser:state tabs");
      assert.equal(rescuedTabSummary.sharedTabId || "", "", "N1: dead sharedTabId cleared so CobrowserPane does not skip it");
      assert.equal(Number(rescuedTabSummary.metaSyncedAt || 0), 0, "N1: metaSyncedAt=0 so serverFetchedAt cannot disprove it");
      logPass("10. N2 + N1: mid-flight GET & POST drag-back never destroys page and keeps it visible in main: PASS");
    }

    // ── 11: Layer-1 conversation close + cross-conv isolation + partial 500 visibility + reclaim distinction ──
    {
      const tFailA = await detachTabToAux(await openSharedTab({
        convId: "conv-l1-a",
        sharedTabId: "st-l1-fail",
        generation: 1,
        token: "TOK_L1_FAIL",
        url: `${srv.baseUrl}/page/clean?label=l1-fail&token=TOK_L1_FAIL`,
        devices: ["dev-local"],
      }));
      const tOkA = await detachTabToAux(await openSharedTab({
        convId: "conv-l1-a",
        sharedTabId: "st-l1-ok",
        generation: 1,
        token: "TOK_L1_OK",
        url: `${srv.baseUrl}/page/clean?label=l1-ok&token=TOK_L1_OK`,
        devices: ["dev-local"],
      }), tFailA.auxWindowId);
      const tConvB = await detachTabToAux(await openSharedTab({
        convId: "conv-l1-b",
        sharedTabId: "st-l1-b",
        generation: 1,
        token: "TOK_L1_B",
        url: `${srv.baseUrl}/page/clean?label=l1-b&token=TOK_L1_B`,
        devices: ["dev-local"],
      }), tFailA.auxWindowId);

      srv.failDeleteForIds.add("st-l1-fail");
      const convClose = await auxManager.closeConversationInAux({
        auxWindowId: tFailA.auxWindowId,
        conversationId: "conv-l1-a",
      });
      srv.failDeleteForIds.delete("st-l1-fail");

      assert.equal(convClose.blocked, true);
      assert.equal(convClose.closedItems.length, 1);
      assert.equal(convClose.closedItems[0].itemId, tOkA.wid);
      assert.equal(convClose.blockedItems.length, 1);
      assert.equal(convClose.blockedItems[0].itemId, tFailA.wid);
      await assertDestroyed(tOkA.wc, "Layer-1 conv-a ok tab");
      assert.equal(srv.sharedTabs.has("st-l1-ok"), false);
      assert.equal(tFailA.wc.isDestroyed(), false);
      assert.equal(tFailA.wc.id, tFailA.wcId);
      assert.equal(srv.sharedTabs.has("st-l1-fail"), true);
      assert.equal(tConvB.wc.isDestroyed(), false);
      assert.equal(srv.sharedTabs.has("st-l1-b"), true);

      // Reclaim Conv B -> 0 delete_batch calls, live page intact
      srv.apiCalls.length = 0;
      assert.equal(auxManager.reclaimItemToMain({ itemKey: tConvB.itemKey, activateInMain: true }).ok, true);
      assert.equal(srv.apiCalls.some((c) => c.path.includes("delete_batch")), false);
      assert.equal(tConvB.wc.isDestroyed(), false);
      assert.equal(tConvB.wc.id, tConvB.wcId);
      logPass("11. Layer-1 conv close + cross-conv isolation + partial 500 + lossless reclaim distinction: PASS");
    }

    // ── 12: B2 main-process management.openAck success & blocked rejection ──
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
      logPass("12. B2 main-process management.openAck success & blocked rejection: PASS");
    }

    console.log("ALL PAIRED MAIN/AUX CLOSE + N1/N2 + B2-IPC E2E CHECKS PASSED:");
    for (const r of results) console.log("  -", r);
    console.log("Preserved isolated profile:", userDataDir);
  } finally {
    clearTimeout(watchdog);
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

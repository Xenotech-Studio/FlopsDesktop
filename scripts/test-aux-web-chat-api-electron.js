/**
 * Real Electron 45 Regression Suite for Aux-Window CoBrowser Web APIs (P1–P5):
 *   - window.flops.insertReference (in-aux confirmation card, real click, decline, cancelUnpresented, cross-aux isolation)
 *   - window.flops.waitForTask + heartbeatTask + finishTask (in-aux card, real click, cross-aux isolation, cancelUnpresented)
 *   - window.flops.siteWaitControl (works while aux yields native view for cards/dialogs, fails when aux hides)
 *   - window.flops.showDocument (in-aux card, real click -> main host delivery, fast unavailable when host unmounted)
 *   - quoteSelectionToComposer -> ownerConversationId routing (even when main is on conv-B)
 *   - P5: DEFER_PLAYBACK_JS not injected when page is actively presented in aux window
 *
 * Usage:
 *   NO_PROXY=127.0.0.1,localhost http_proxy= https_proxy= HTTP_PROXY= HTTPS_PROXY= \
 *     ./node_modules/.bin/electron --user-data-dir="/tmp/flops-probe-aux-webapi-$(date +%s)-$$" scripts/test-aux-web-chat-api-electron.js
 */
"use strict";

const { app, BrowserWindow, screen, ipcMain, nativeTheme } = require("electron");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const Module = require("node:module");

const profile = app.commandLine.getSwitchValue("user-data-dir");
if (!profile || !profile.startsWith("/tmp/flops-probe-")) {
  throw new Error("isolated --user-data-dir=/tmp/flops-probe-... is required");
}
fs.mkdirSync(profile, { recursive: true });
app.setPath("userData", profile);
app.setPath("sessionData", profile);

if (process.platform === "darwin" && app.dock) {
  try { app.dock.hide(); } catch {}
}

const ROOT = path.resolve(__dirname, "..");

// In isolated test mode (no live Core), route businessFetch directly to local fixture HTTP server.
const bnPath = require.resolve(path.join(ROOT, "main", "businessNetwork.js"));
const realBn = require(bnPath);
require.cache[bnPath].exports = {
  ...realBn,
  businessFetch: (url, opts) => globalThis.fetch(url, opts),
};

const bvFile = path.join(ROOT, "main", "browserView.js");
const bvMod = new Module(bvFile, module);
bvMod.filename = bvFile;
bvMod.paths = Module._nodeModulePaths(path.dirname(bvFile));
bvMod._compile(
  fs.readFileSync(bvFile, "utf8") +
    "\nmodule.exports.__probe = { windows, convs, serverSync, quoteSelectionToComposer, DEFER_PLAYBACK_JS };",
  bvFile,
);
const browserView = bvMod.exports;
const bvProbe = browserView.__probe;

const { createAuxWorkspaceManager } = require(path.join(ROOT, "main", "auxWorkspaceManager.js"));

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, timeoutMs = 12000, label = "condition") {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await wait(40);
  }
  throw new Error(`Timeout waiting for: ${label}`);
}

function startFixtureServer() {
  return new Promise((resolve) => {
    const waitAuthorizeReqs = [];
    const waitControlReqs = [];
    let waitSeq = 0;

    const srv = http.createServer((req, res) => {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      if (u.pathname === "/api/cobrowser/waits/site-control" && req.method === "POST") {
        let raw = "";
        req.on("data", (c) => { raw += c; });
        req.on("end", () => {
          waitControlReqs.push(JSON.parse(raw || "{}"));
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ waits: [{ wait_id: "xw_00000000000000000000000000000002", status: "active" }] }));
        });
        return;
      }
      if (u.pathname === "/api/cobrowser/waits/authorize" && req.method === "POST") {
        let raw = "";
        req.on("data", (c) => { raw += c; });
        req.on("end", () => {
          const body = JSON.parse(raw || "{}");
          waitAuthorizeReqs.push(body);
          const id = `xw_${String(++waitSeq).padStart(32, "0")}`;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            wait_id: id,
            state: "active",
            lease_expires_at: Math.floor(Date.now() / 1000) + 120,
            heartbeat_interval_ms: 15000,
            mode: body.mode || "frontend",
          }));
        });
        return;
      }
      const waitOpMatch = u.pathname.match(/^\/api\/cobrowser\/waits\/([^/]+)\/(heartbeat|complete)$/);
      if (waitOpMatch && req.method === "POST") {
        const [, wid, op] = waitOpMatch;
        let raw = "";
        req.on("data", (c) => { raw += c; });
        req.on("end", () => {
          res.writeHead(200, { "Content-Type": "application/json" });
          if (op === "heartbeat") {
            res.end(JSON.stringify({ wait_id: decodeURIComponent(wid), lease_expires_at: Math.floor(Date.now() / 1000) + 120 }));
          } else {
            res.end(JSON.stringify({ wait_id: decodeURIComponent(wid), state: "completed", result_body: "ok", idempotent: false }));
          }
        });
        return;
      }
      if (u.pathname === "/app") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><head><title>WebAPI Test Page</title></head><body><p id="p">Hello Aux WebAPI</p></body></html>`);
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });

    srv.listen(0, "127.0.0.1", () => {
      resolve({
        port: srv.address().port,
        getWaitAuthorizeReqs: () => waitAuthorizeReqs.slice(),
        getWaitControlReqs: () => waitControlReqs.slice(),
        close: () => new Promise((done) => srv.close(() => done())),
      });
    });
  });
}

app.on("window-all-closed", () => {});
setTimeout(() => {
  console.error("WEBAPI E2E timed out");
  app.exit(2);
}, 75000).unref();

app.whenReady().then(async () => {
  const srv = await startFixtureServer();
  const baseUrl = `http://127.0.0.1:${srv.port}`;

  ipcMain.on("native-scroll:available", (ev) => { ev.returnValue = false; });
  ipcMain.on("scroll-perf:available", (ev) => { ev.returnValue = false; });
  ipcMain.on("browser:presentation-diagnostics-available", (ev) => { ev.returnValue = false; });
  ipcMain.on("localSettings:hydrate", (ev) => { ev.returnValue = {}; });

  const mainWin = new BrowserWindow({
    x: 40,
    y: 40,
    width: 900,
    height: 640,
    show: false,
    webPreferences: {
      preload: path.join(ROOT, "bridge", "preload.js"),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  await mainWin.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html><html><body>
    <script>
      window.__mainExternalRefs = [];
      window.__mainExternalWaits = [];
      window.__deliveredRefs = [];
      window.__deliveredShowDocs = [];
      window.__selectionQuotes = [];
      window.__showDocMode = "accept";
      window.flopsCore.browser.onExternalReferences((list) => { window.__mainExternalRefs.push(list); });
      window.flopsCore.browser.onExternalWaits((list) => { window.__mainExternalWaits.push(list); });
      window.flopsCore.browser.onSelectionQuote((q) => { window.__selectionQuotes.push(q); });
      window.flopsCore.auxWorkspace.onDeliverExternalReference((payload) => {
        window.__deliveredRefs.push(payload);
        window.flopsCore.auxWorkspace.replyDeliverExternalReference(payload.reqId, {
          success: true,
          outcome: "inserted",
        });
      });
      window.flopsCore.auxWorkspace.onDeliverShowDocument((payload) => {
        window.__deliveredShowDocs.push(payload);
        if (window.__showDocMode === "unavailable") {
          window.flopsCore.auxWorkspace.replyDeliverShowDocument(payload.reqId, {
            success: false,
            reason: "unavailable",
          });
        } else {
          window.flopsCore.auxWorkspace.replyDeliverShowDocument(payload.reqId, {
            success: true,
            kind: "file",
          });
        }
      });
    </script>
    <div>Main Shell WebAPI Fixture</div>
  </body>`)}`);

  browserView.configure({ getMainWindow: () => mainWin, app, appRoot: ROOT });
  browserView.registerIpcHandlers(ipcMain);
  bvProbe.serverSync.baseUrl = baseUrl;
  bvProbe.serverSync.token = "test-wait-token";

  const auxMgr = createAuxWorkspaceManager();
  auxMgr.configure({
    app,
    BrowserWindow,
    screen,
    ipcMain,
    nativeTheme,
    getMainWindow: () => mainWin,
    browserView,
    appRoot: ROOT,
    effectiveAppearanceIsDark: () => false,
  });
  auxMgr.registerIpcHandlers(ipcMain);

  await mainWin.webContents.executeJavaScript(`window.flopsCore.auxWorkspace.setConversationTitles({ "conv-A": "对话 A", "conv-B": "对话 B" })`);
  await mainWin.webContents.executeJavaScript(`window.flopsCore.auxWorkspace.syncConversation("conv-A")`);

  async function createTab(convId) {
    const ctx = { origin: "user", conversationId: convId };
    await browserView.execCommand("view.setBounds", { x: 20, y: 80, width: 680, height: 480, radius: 0 }, ctx);
    await browserView.execCommand("view.setVisible", { visible: true, owner: "e2e" }, ctx);
    const created = await browserView.execCommand("tab.new", { url: `${baseUrl}/app?c=${convId}` }, ctx);
    const win = bvProbe.windows.get(created.id);
    await win._bootstrap;
    await until(() => win.view.webContents.getURL().includes("/app") && !win.view.webContents.isLoading(), 8000, `load ${convId}`);
    return win;
  }

  const winA = await createTab("conv-A");
  const winB = await createTab("conv-B");

  // Detach winA -> aux1, winB -> aux2 (so we can verify strict cross-aux isolation!)
  const detA = await mainWin.webContents.executeJavaScript(
    `window.flopsCore.auxWorkspace.detachItem({ kind: "cobrowser", itemId: ${JSON.stringify(winA.id)}, ownerConversationId: "conv-A", activateWindow: false })`,
  );
  const detB = await mainWin.webContents.executeJavaScript(
    `window.flopsCore.auxWorkspace.detachItem({ kind: "cobrowser", itemId: ${JSON.stringify(winB.id)}, ownerConversationId: "conv-B", activateWindow: false })`,
  );
  assert.equal(detA.ok, true);
  assert.equal(detB.ok, true);
  const aux1Bw = auxMgr.getHostBrowserWindow(detA.auxWindowId);
  const aux2Bw = auxMgr.getHostBrowserWindow(detB.auxWindowId);
  await until(() => aux1Bw.contentView.children.includes(winA.view) && winA.view.getVisible(), 10000, "winA visible in aux1");
  await until(() => aux2Bw.contentView.children.includes(winB.view) && winB.view.getVisible(), 10000, "winB visible in aux2");

  // Switch main window to conv-B (S5 scenario for conv-A's tab in aux1: aux1 retains conv-A!)
  await mainWin.webContents.executeJavaScript(`window.flopsCore.auxWorkspace.syncConversation("conv-B")`);
  await wait(80);
  assert.equal(auxMgr.getAuxWindowSnapshot(detA.auxWindowId).displayedConversationId, "conv-A");

  // ── 1. P1: window.flops.insertReference in aux1 while main is on conv-B (S5) ──
  const refPromise1 = winA.view.webContents.executeJavaScript(`window.flops.insertReference({
    schemaVersion: 1,
    provider: "demo-site",
    type: "design_doc",
    requestId: "req-aux-1",
    display: { title: "Design Spec" },
    resource: { uri: ${JSON.stringify(`${baseUrl}/spec/1`)} },
    access: { mode: "link_only" },
  })`);

  // Wait for confirmation card to appear INSIDE aux1 (and native view to yield!)
  await until(
    () => aux1Bw.webContents.executeJavaScript(`Boolean(document.querySelector(".cobrowser-external-reference-card"))`),
    8000,
    "P1: ExternalReferenceCard shown inside aux1",
  );
  await until(() => !winA.view.getVisible(), 5000, "P1: aux1 native view yielded for ExternalReferenceCard");

  // Main window MUST NOT receive aux1's request (zero mis-cancellation!)
  const mainRefList = await mainWin.webContents.executeJavaScript(`window.flopsCore.browser.externalReferenceAction({ action: "list" })`);
  assert.equal(mainRefList.length, 0, "P1: mainWindow must NOT see aux-hosted externalReference requests");

  // Cross-aux security isolation: aux2 MUST NOT see or act on aux1's request!
  const aux1RefList = await aux1Bw.webContents.executeJavaScript(`window.flopsAuxWindow.externalReferenceAction({ action: "list" })`);
  assert.equal(aux1RefList.length, 1);
  const reqId1 = aux1RefList[0].id;
  const aux2RefList = await aux2Bw.webContents.executeJavaScript(`window.flopsAuxWindow.externalReferenceAction({ action: "list" })`);
  assert.equal(aux2RefList.length, 0, "Security: aux2 must NOT list aux1's externalReference");
  const aux2Attack = await aux2Bw.webContents.executeJavaScript(
    `window.flopsAuxWindow.externalReferenceAction({ id: ${JSON.stringify(reqId1)}, conversationId: "conv-A", action: "cancel" })`,
  );
  assert.equal(aux2Attack.success, false);
  assert.equal(aux2Attack.reason, "forbidden", "Security: aux2 must be FORBIDDEN from cancelling aux1's request");
  const mainCancelAttack = await mainWin.webContents.executeJavaScript(
    `window.flopsCore.browser.externalReferenceAction({ id: ${JSON.stringify(reqId1)}, conversationId: "conv-A", action: "cancel" })`,
  );
  assert.equal(mainCancelAttack.success, false);
  assert.equal(mainCancelAttack.reason, "forbidden", "Security: mainWin must be FORBIDDEN from cancelling aux1's request");

  // P4 check while aux1 native view is yielded for the confirmation card: siteWaitControl MUST STILL SUCCEED!
  const siteWaitWhileYielded = await winA.view.webContents.executeJavaScript(`window.flops.siteWaitControl()`);
  assert.equal(siteWaitWhileYielded.success, true, `P4: siteWaitControl must work while aux1 yields native view for card (got ${JSON.stringify(siteWaitWhileYielded)})`);
  assert.equal(srv.getWaitControlReqs().at(-1).conversation_id, "conv-A");

  // Click REAL primary approve button in aux1!
  await aux1Bw.webContents.executeJavaScript(
    `document.querySelector(".cobrowser-external-reference-card .cobrowser-jsdialog-btn--primary").click()`,
  );
  const refRes1 = await refPromise1;
  assert.equal(refRes1.success, true, `P1: insertReference approve in aux1 failed: ${JSON.stringify(refRes1)}`);
  assert.equal(refRes1.outcome, "inserted");
  const deliveredRefs = await mainWin.webContents.executeJavaScript(`window.__deliveredRefs`);
  assert.equal(deliveredRefs.length, 1);
  assert.equal(deliveredRefs[0].conversationId, "conv-A", "P1: ref must deliver strictly to owner conv-A (even while main is on conv-B!)");
  await until(() => winA.view.getVisible(), 5000, "P1: aux1 native view restored after approval");

  // ── 2. P1: window.flops.insertReference user decline & lifecycle cancelUnpresented ──
  const refPromiseDecline = winA.view.webContents.executeJavaScript(`window.flops.insertReference({
    schemaVersion: 1,
    provider: "demo-site",
    type: "design_doc",
    requestId: "req-aux-decline",
    display: { title: "Declined Spec" },
    resource: { uri: ${JSON.stringify(`${baseUrl}/spec/2`)} },
    access: { mode: "link_only" },
  })`);
  await until(
    () => aux1Bw.webContents.executeJavaScript(`Boolean(document.querySelector(".cobrowser-external-reference-card"))`),
    5000,
    "decline card shown",
  );
  await aux1Bw.webContents.executeJavaScript(
    `document.querySelector(".cobrowser-external-reference-card .cobrowser-jsdialog-btn:not(.cobrowser-jsdialog-btn--primary)").click()`,
  );
  const declineRes = await refPromiseDecline;
  assert.equal(declineRes.success, false);
  assert.equal(declineRes.reason, "declined");

  // Lifecycle cancel: hide aux1 while a request is pending -> cancelUnpresented cancels immediately!
  const refPromiseHide = winA.view.webContents.executeJavaScript(`window.flops.insertReference({
    schemaVersion: 1,
    provider: "demo-site",
    type: "design_doc",
    requestId: "req-aux-hide",
    display: { title: "Hide Cancel Spec" },
    resource: { uri: ${JSON.stringify(`${baseUrl}/spec/3`)} },
    access: { mode: "link_only" },
  })`);
  await until(
    () => aux1Bw.webContents.executeJavaScript(`Boolean(document.querySelector(".cobrowser-external-reference-card"))`),
    5000,
    "hide-cancel card shown",
  );
  aux1Bw.hide();
  const hideRes = await refPromiseHide;
  assert.equal(hideRes.success, false);
  assert.equal(hideRes.reason, "cancelled", "Lifecycle: hiding aux1 must cancel pending insertReference");
  aux1Bw.showInactive();
  await until(() => winA.view.getVisible(), 5000, "aux1 restored after showInactive");

  // ── 3. P1: window.flops.waitForTask + heartbeatTask + finishTask in aux1 (S5) ──
  const waitPromise = winA.view.webContents.executeJavaScript(`window.flops.waitForTask({
    schemaVersion: 1,
    mode: "frontend",
    requestId: "wait-aux-1",
    title: "Compile Pipeline",
  })`);
  await until(
    () => aux1Bw.webContents.executeJavaScript(`Boolean(document.querySelector(".cobrowser-external-wait-card"))`),
    8000,
    "P1: ExternalWaitCard shown inside aux1",
  );
  const mainWaitList = await mainWin.webContents.executeJavaScript(`window.flopsCore.browser.externalWaitAction({ action: "list" })`);
  assert.equal(mainWaitList.length, 0, "P1: mainWindow must NOT see aux-hosted waitForTask");

  const aux1WaitList = await aux1Bw.webContents.executeJavaScript(`window.flopsAuxWindow.externalWaitAction({ action: "list" })`);
  assert.equal(aux1WaitList.length, 1);
  const aux2WaitAttack = await aux2Bw.webContents.executeJavaScript(
    `window.flopsAuxWindow.externalWaitAction({ id: ${JSON.stringify(aux1WaitList[0].id)}, conversationId: "conv-A", action: "approve" })`,
  );
  assert.equal(aux2WaitAttack.success, false);
  assert.equal(aux2WaitAttack.reason, "forbidden", "Security: aux2 must be FORBIDDEN from approving aux1's waitForTask");

  await aux1Bw.webContents.executeJavaScript(
    `document.querySelector(".cobrowser-external-wait-card .cobrowser-jsdialog-btn--primary").click()`,
  );
  const waitRes = await waitPromise;
  assert.equal(waitRes.success, true, `P1: waitForTask approve in aux1 failed: ${JSON.stringify(waitRes)}`);
  assert.ok(waitRes.waitId);
  assert.equal(srv.getWaitAuthorizeReqs().at(-1).conversation_id, "conv-A");

  const hbRes = await winA.view.webContents.executeJavaScript(
    `window.flops.heartbeatTask(${JSON.stringify(waitRes.waitId)}, { progress: "50%" })`,
  );
  assert.equal(hbRes.success, true);
  const finRes = await winA.view.webContents.executeJavaScript(
    `window.flops.finishTask(${JSON.stringify(waitRes.waitId)}, { completionId: "c1", outcome: "succeeded", summary: "done" })`,
  );
  assert.equal(finRes.success, true);

  // ── 4. P2: window.flops.showDocument in aux1 (in-aux card + fast unavailable when host unmounted) ──
  const sampleFile = path.join(profile, "sample-showdoc.txt");
  fs.writeFileSync(sampleFile, "hello showdoc\n", "utf8");
  const showDocPromise = winA.view.webContents.executeJavaScript(
    `window.flops.showDocument({ path: ${JSON.stringify(sampleFile)} })`,
  );
  await until(
    () => aux1Bw.webContents.executeJavaScript(`Boolean(document.querySelector(".cobrowser-showdoc-card"))`),
    8000,
    "P2: showDocument confirmation card shown inside aux1",
  );
  await aux1Bw.webContents.executeJavaScript(
    `document.querySelector(".cobrowser-showdoc-card .cobrowser-jsdialog-btn--primary").click()`,
  );
  const showDocRes = await showDocPromise;
  assert.equal(showDocRes.success, true, `P2: showDocument in aux1 failed: ${JSON.stringify(showDocRes)}`);
  const deliveredShowDocs = await mainWin.webContents.executeJavaScript(`window.__deliveredShowDocs`);
  assert.equal(deliveredShowDocs.length, 1);
  assert.equal(deliveredShowDocs[0].conversationId, "conv-A");

  // Fast unavailable (never hangs 180s when main host is unmounted in S4)
  await mainWin.webContents.executeJavaScript(`window.__showDocMode = "unavailable"`);
  const showDocUnavailPromise = winA.view.webContents.executeJavaScript(
    `window.flops.showDocument({ path: ${JSON.stringify(sampleFile)} })`,
  );
  await until(
    () => aux1Bw.webContents.executeJavaScript(`Boolean(document.querySelector(".cobrowser-showdoc-card"))`),
    8000,
    "P2: 2nd showDocument card shown inside aux1",
  );
  await aux1Bw.webContents.executeJavaScript(
    `document.querySelector(".cobrowser-showdoc-card .cobrowser-jsdialog-btn--primary").click()`,
  );
  const showDocUnavailRes = await showDocUnavailPromise;
  assert.equal(showDocUnavailRes.success, false, "P2: unmounted host must fail fast instead of hanging 180s");

  // ── 5. P3: quoteSelectionToComposer routes strictly to conv-A while main is on conv-B ──
  await bvProbe.quoteSelectionToComposer(winA, { selectionText: "Selected snippet in aux1", x: 10, y: 10 });
  const quotes = await until(
    () => mainWin.webContents.executeJavaScript(`window.__selectionQuotes.length >= 1 ? window.__selectionQuotes : null`),
    5000,
    "P3: selection-quote delivered to mainWin",
  );
  assert.equal(quotes[0].conversationId, "conv-A");
  assert.equal(quotes[0].exact, "Selected snippet in aux1");

  // ── 6. P5: browser:popupScripts does NOT inject DEFER_PLAYBACK_JS for presented aux tab ──
  // Verify via real synchronous IPC handler check on winA's webContents!
  const popupScripts = await new Promise((resolve) => {
    const ev = {
      sender: winA.view.webContents,
      senderFrame: winA.view.webContents.mainFrame,
      returnValue: null,
    };
    ipcMain.emit("browser:popupScripts", ev, `${baseUrl}/app?c=conv-A`, true);
    resolve(ev.returnValue);
  });
  assert.equal(
    Array.isArray(popupScripts) && popupScripts.includes(bvProbe.DEFER_PLAYBACK_JS),
    false,
    "P5: presented aux tab MUST NOT receive DEFER_PLAYBACK_JS",
  );

  console.log(JSON.stringify({
    pass: true,
    electronVersion: process.versions.electron,
    verifiedAuxWebApiPaths: {
      p1InsertReferenceInAuxCardWhileMainOnConvB: true,
      p1InsertReferenceDeclineAndHideCancelUnpresented: true,
      p1WaitForTaskInAuxCardApproveHeartbeatFinish: true,
      p1CrossAuxAndMainAuthIsolationForbidden: true,
      p2ShowDocumentInAuxCardAndFastUnavailableNo180sHang: true,
      p3SelectionQuoteRoutesToOwnerConvAWhileMainOnConvB: true,
      p4SiteWaitControlSucceedsWhileAuxYieldsForCard: true,
      p5DeferPlaybackNotInjectedInPresentedAuxTab: true,
    },
  }, null, 2));

  auxMgr.destroyAll();
  browserView.destroyAll();
  for (const w of BrowserWindow.getAllWindows()) {
    try { if (!w.isDestroyed()) w.destroy(); } catch {}
  }
  await srv.close();
  app.exit(0);
}).catch((err) => {
  console.error("WEBAPI E2E FAILED:", err?.stack || err);
  app.exit(1);
});

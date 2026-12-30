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
      window.__cancelledShowDocs = [];
      window.__showDocMode = "accept";
      window.flopsCore.browser.onExternalReferences((list) => { window.__mainExternalRefs.push(list); });
      window.flopsCore.browser.onExternalWaits((list) => { window.__mainExternalWaits.push(list); });
      window.flopsCore.browser.onSelectionQuote((q) => { window.__selectionQuotes.push(q); });
      window.flopsCore.auxWorkspace.onCancelShowDocument((c) => { window.__cancelledShowDocs.push(c); });
      window.flopsCore.auxWorkspace.onDeliverExternalReference((payload) => {
        window.__deliveredRefs.push(payload);
        window.flopsCore.auxWorkspace.replyDeliverExternalReference(payload.reqId, {
          success: true,
          outcome: "inserted",
        });
      });
      window.flopsCore.auxWorkspace.onPrepareShowDocument((payload) => {
        window.flopsCore.auxWorkspace.replyPrepareShowDocument(payload.reqId, {
          ok: true,
          hostAvailable: window.__showDocMode !== "unavailable",
          hostActive: true,
          deviceId: payload?.req?.deviceId || "dev-local",
          resolved: { ok: true, exists: true, kind: "file", realPath: payload?.req?.path || "", matchedRoot: { path: "/tmp" }, openPath: payload?.req?.path || "" },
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

  // ── 0. B1: Real JS alert / confirm / prompt inside aux1 via real <CobrowserDialog> ──
  const alertPromise = winA.view.webContents.executeJavaScript(`(window.alert("Aux Alert B1"), "alert-done")`);
  await until(
    () => aux1Bw.webContents.executeJavaScript(`Boolean(document.querySelector(".cobrowser-jsdialog-card"))`),
    8000,
    "B1: alert CobrowserDialog shown inside aux1",
  );
  await until(() => !winA.view.getVisible(), 5000, "B1: native view yielded for alert");
  await aux1Bw.webContents.executeJavaScript(
    `document.querySelector(".cobrowser-jsdialog-card .cobrowser-jsdialog-btn--primary").click()`,
  );
  assert.equal(await alertPromise, "alert-done", "B1: window.alert must resolve via dialog.answer");
  await until(() => winA.view.getVisible(), 5000, "B1: native view restored immediately after alert");

  const confirmOkPromise = winA.view.webContents.executeJavaScript(`window.confirm("Aux Confirm OK?")`);
  await until(
    () => aux1Bw.webContents.executeJavaScript(`Boolean(document.querySelector(".cobrowser-jsdialog-card"))`),
    5000,
    "B1: confirm dialog shown",
  );
  await aux1Bw.webContents.executeJavaScript(
    `document.querySelector(".cobrowser-jsdialog-card .cobrowser-jsdialog-btn--primary").click()`,
  );
  assert.equal(await confirmOkPromise, true, "B1: window.confirm OK must return true");
  await until(() => winA.view.getVisible(), 5000, "B1: native view restored after confirm OK");

  const promptPromise = winA.view.webContents.executeJavaScript(`window.prompt("Aux Prompt?", "init")`);
  await until(
    () => aux1Bw.webContents.executeJavaScript(`Boolean(document.querySelector(".cobrowser-jsdialog-input"))`),
    5000,
    "B1: prompt input shown",
  );
  await aux1Bw.webContents.executeJavaScript(`(() => {
    const inp = document.querySelector(".cobrowser-jsdialog-input");
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    setter.call(inp, "typed-in-aux");
    inp.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await wait(40);
  await aux1Bw.webContents.executeJavaScript(
    `document.querySelector(".cobrowser-jsdialog-card .cobrowser-jsdialog-btn--primary").click()`,
  );
  assert.equal(await promptPromise, "typed-in-aux", "B1: window.prompt must return edited text");
  await until(() => winA.view.getVisible(), 5000, "B1: native view restored after prompt");

  const confirmEscPromise = winA.view.webContents.executeJavaScript(`window.confirm("Aux Confirm Esc?")`);
  await until(
    () => aux1Bw.webContents.executeJavaScript(`Boolean(document.querySelector(".cobrowser-jsdialog-card"))`),
    5000,
    "B1: confirm Esc dialog shown",
  );
  await aux1Bw.webContents.executeJavaScript(
    `document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))`,
  );
  assert.equal(await confirmEscPromise, false, "B1: Escape on confirm must resolve false");
  await until(() => winA.view.getVisible(), 5000, "B1: native view restored after Esc");

  // ── 1. P1 + B4 + B5: window.flops.insertReference in aux1 while main is on conv-B (S5) ──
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

  // B5: Confirmation card must explicitly show target conversation title ("对话 A") & divergence cue!
  const refCardMeta = await aux1Bw.webContents.executeJavaScript(`({
    title: document.querySelector(".cobrowser-external-reference-card .cobrowser-jsdialog-title")?.textContent || "",
    diverged: Boolean(document.querySelector('.cobrowser-external-reference-card [data-aux-target-diverged="true"]')),
    badgeDiverged: document.querySelector("#single-conv-badge")?.getAttribute("data-matches-main"),
  })`);
  assert.ok(refCardMeta.title.includes("对话 A"), `B5: insertReference card must name target conversation (got ${JSON.stringify(refCardMeta)})`);
  assert.equal(refCardMeta.diverged, true, "B5: insertReference card must warn when main & aux conversations diverge");
  assert.equal(refCardMeta.badgeDiverged, "false", "B5: single-conv-badge must indicate diverged state");

  // B4: Dragging ANY tab in main window MUST NOT cancel pending ExternalReferenceCard in aux1!
  const dragStartB4 = await mainWin.webContents.executeJavaScript(
    `window.flopsCore.auxWorkspace.dragStart({ kind: "cobrowser", itemId: ${JSON.stringify(winB.id)}, ownerConversationId: "conv-B", title: "Other Main Tab", url: "${baseUrl}/other" })`,
  );
  assert.equal(dragStartB4.ok, true);
  await wait(120);
  const aux1RefListDuringDrag = await aux1Bw.webContents.executeJavaScript(`window.flopsAuxWindow.externalReferenceAction({ action: "list" })`);
  assert.equal(aux1RefListDuringDrag.length, 1, "B4: main-window drag MUST NOT cancel pending aux ExternalReferenceCard");
  await mainWin.webContents.executeJavaScript(
    `window.flopsCore.auxWorkspace.dragCancel(${JSON.stringify(dragStartB4.dragSession.dragId)}, { reason: "immediate" })`,
  );
  await until(
    () => aux1Bw.webContents.executeJavaScript(`Boolean(document.querySelector(".cobrowser-external-reference-card"))`),
    5000,
    "B4: ExternalReferenceCard visible again immediately after main drag ends",
  );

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
  // B5: ExternalWaitCard must show target conversation title ("对话 A") & divergence notice!
  const waitCardMeta = await aux1Bw.webContents.executeJavaScript(`({
    text: document.querySelector(".cobrowser-external-wait-card")?.textContent || "",
    diverged: Boolean(document.querySelector('.cobrowser-external-wait-card [data-aux-target-diverged="true"]')),
  })`);
  assert.ok(waitCardMeta.text.includes("对话 A"), `B5: ExternalWaitCard must name target conversation`);
  assert.equal(waitCardMeta.diverged, true, "B5: ExternalWaitCard must indicate main/aux conversation divergence");

  // B4: Main-window drag MUST NOT cancel pending ExternalWaitCard!
  const dragStartWaitB4 = await mainWin.webContents.executeJavaScript(
    `window.flopsCore.auxWorkspace.dragStart({ kind: "cobrowser", itemId: ${JSON.stringify(winB.id)}, ownerConversationId: "conv-B", title: "Drag During Wait", url: "${baseUrl}/other2" })`,
  );
  await wait(120);
  const aux1WaitDuringDrag = await aux1Bw.webContents.executeJavaScript(`window.flopsAuxWindow.externalWaitAction({ action: "list" })`);
  assert.equal(aux1WaitDuringDrag.length, 1, "B4: main-window drag MUST NOT cancel pending aux ExternalWaitCard");
  await mainWin.webContents.executeJavaScript(
    `window.flopsCore.auxWorkspace.dragCancel(${JSON.stringify(dragStartWaitB4.dragSession.dragId)}, { reason: "immediate" })`,
  );
  await until(
    () => aux1Bw.webContents.executeJavaScript(`Boolean(document.querySelector(".cobrowser-external-wait-card"))`),
    5000,
    "B4: ExternalWaitCard visible again after main drag ends",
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
  // B5: showDocCard displays target conversation title & divergence notice
  const showDocCardMeta = await aux1Bw.webContents.executeJavaScript(`({
    text: document.querySelector(".cobrowser-showdoc-card")?.textContent || "",
    diverged: Boolean(document.querySelector('.cobrowser-showdoc-card [data-aux-target-diverged="true"]')),
  })`);
  assert.ok(showDocCardMeta.text.includes("对话 A"), "B5: showDocCard must display target conversation title");
  assert.equal(showDocCardMeta.diverged, true, "B5: showDocCard must show divergence notice");
  await aux1Bw.webContents.executeJavaScript(
    `document.querySelector(".cobrowser-showdoc-card .cobrowser-jsdialog-btn--primary").click()`,
  );
  const showDocRes = await showDocPromise;
  assert.equal(showDocRes.success, true, `P2: showDocument in aux1 failed: ${JSON.stringify(showDocRes)}`);
  const deliveredShowDocs = await mainWin.webContents.executeJavaScript(`window.__deliveredShowDocs`);
  assert.equal(deliveredShowDocs.length, 1);
  assert.equal(deliveredShowDocs[0].conversationId, "conv-A");

  // B2-c (1): Escape dismisses showDocCard immediately (no 180s hang, next call not busy!)
  const showDocEscPromise = winA.view.webContents.executeJavaScript(
    `window.flops.showDocument({ path: ${JSON.stringify(sampleFile)} })`,
  );
  await until(
    () => aux1Bw.webContents.executeJavaScript(`Boolean(document.querySelector(".cobrowser-showdoc-card"))`),
    8000,
    "B2-c: showDocCard shown before Escape",
  );
  await aux1Bw.webContents.executeJavaScript(
    `document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))`,
  );
  const showDocEscRes = await showDocEscPromise;
  assert.equal(showDocEscRes.success, false, "B2-c: Escape must decline showDocument immediately");
  assert.equal(winA.pendingShowDocument, null, "B2-c: pendingShowDocument must clear after Escape");
  await until(
    () => aux1Bw.webContents.executeJavaScript(`!document.querySelector(".cobrowser-showdoc-card")`),
    5000,
    "B2-c: showDocCard unmounted after Escape",
  );

  // B2-c (2): Minimizing aux1 while showDocCard is pending immediately cancels via applyBounds -> cancelUnpresentedShowDocuments!
  const showDocHidePromise = winA.view.webContents.executeJavaScript(
    `window.flops.showDocument({ path: ${JSON.stringify(sampleFile)} })`,
  );
  await until(
    () => Boolean(winA.pendingShowDocument) && aux1Bw.webContents.executeJavaScript(`Boolean(document.querySelector(".cobrowser-showdoc-card"))`),
    8000,
    "B2-c: showDocCard shown before minimize",
  );
  aux1Bw.minimize();
  const showDocHideRes = await showDocHidePromise;
  assert.equal(showDocHideRes.success, false, "B2-c: minimizing aux1 must cancel pending showDocument immediately (no 180s hang)");
  assert.equal(winA.pendingShowDocument, null);
  const cancelledShowDocs = await until(
    () => mainWin.webContents.executeJavaScript(`window.__cancelledShowDocs.length >= 1 ? window.__cancelledShowDocs : null`),
    5000,
    "R4-minor: aux:cancel-showdoc sent to mainWin on minimize",
  );
  assert.equal(cancelledShowDocs.at(-1).conversationId, "conv-A", "R4-minor: cancel-showdoc must target conv-A");
  aux1Bw.restore();
  await until(() => winA.view.getVisible(), 5000, "B2-c: aux1 restored after showDocument minimize-cancel");

  // R2: Add a 2nd tab (winA2) into aux1 so winA is inactive inside aux1 -> aux1 MUST STILL be authorized
  // to query browser:iconAsset for its own inactive tab (returns non-null), while aux2 MUST get null!
  const winA2 = await createTab("conv-A");
  const detA2 = await mainWin.webContents.executeJavaScript(
    `window.flopsCore.auxWorkspace.detachItem({ kind: "cobrowser", itemId: ${JSON.stringify(winA2.id)}, ownerConversationId: "conv-A", targetAuxWindowId: ${JSON.stringify(detA.auxWindowId)}, activateWindow: false, activateInAux: true })`,
  );
  assert.equal(detA2.ok, true);
  await until(
    () => auxMgr.getAuxWindowSnapshot(detA.auxWindowId)?.activeItemKey === `cobrowser:${winA2.id}`,
    5000,
    "R2: winA2 became active tab in aux1 (making winA inactive)",
  );
  const aux1InactiveIcon = await aux1Bw.webContents.executeJavaScript(
    `window.flopsAuxWindow.iconAsset({ windowId: ${JSON.stringify(winA.id)}, pageUrl: "${baseUrl}/app?c=conv-A", cacheOnly: true })`,
  );
  assert.notEqual(aux1InactiveIcon, null, "R2: aux1 MUST be allowed to fetch iconAsset for its own inactive tab");
  const crossAuxInactiveIcon = await aux2Bw.webContents.executeJavaScript(
    `window.flopsAuxWindow.iconAsset({ windowId: ${JSON.stringify(winA.id)}, pageUrl: "${baseUrl}/app?c=conv-A", cacheOnly: true })`,
  );
  assert.equal(crossAuxInactiveIcon, null, "R2/Low-6: aux2 MUST STILL be blocked from querying aux1's inactive tab iconAsset");
  // Switch aux1 back to winA for the remaining checks
  await aux1Bw.webContents.executeJavaScript(
    `window.flopsAuxWindow.selectInnerTab(${JSON.stringify(`cobrowser:${winA.id}`)})`,
  );
  await until(
    () => auxMgr.getAuxWindowSnapshot(detA.auxWindowId)?.activeItemKey === `cobrowser:${winA.id}`,
    5000,
    "R2: switched aux1 back to winA",
  );

  // Fast unavailable (never hangs 180s when main host is unmounted in S4)
  await mainWin.webContents.executeJavaScript(`window.__showDocMode = "unavailable"`);
  const showDocUnavailPromise = winA.view.webContents.executeJavaScript(
    `window.flops.showDocument({ path: ${JSON.stringify(sampleFile)} })`,
  );
  await until(
    () => aux1Bw.webContents.executeJavaScript(`Boolean(document.querySelector(".cobrowser-showdoc-card"))`),
    8000,
    "P2: showDocument card shown for unavailable test",
  );
  await aux1Bw.webContents.executeJavaScript(
    `document.querySelector(".cobrowser-showdoc-card .cobrowser-jsdialog-btn--primary").click()`,
  );
  const showDocUnavailRes = await showDocUnavailPromise;
  assert.equal(showDocUnavailRes.success, false, "P2: unmounted host must fail fast instead of hanging 180s");

  // Low-6: aux2 MUST NOT fetch browser:iconAsset for aux1's windowId
  const crossAuxIcon = await aux2Bw.webContents.executeJavaScript(
    `window.flopsAuxWindow.iconAsset({ windowId: ${JSON.stringify(winA.id)}, pageUrl: "${baseUrl}/app?c=conv-A", cacheOnly: true })`,
  );
  assert.equal(crossAuxIcon, null, "Low-6: aux2 must be blocked from querying iconAsset for aux1's windowId");

  // B5: Clicking #single-conv-badge in aux1 syncs main window back to conv-A!
  await aux1Bw.webContents.executeJavaScript(`document.querySelector("#single-conv-badge").click()`);
  await until(
    () => auxMgr.getAuxWindowSnapshot(detA.auxWindowId).matchesMainConversation === true,
    5000,
    "B5: clicking single-conv-badge syncs main back to conv-A",
  );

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
      b1AuxJsAlertConfirmPromptAndEscRestoresNativeView: true,
      b2cShowDocEscAndHideCancelNo180sHang: true,
      b4MainDragDoesNotCancelAuxConfirmationCards: true,
      b5ConfirmationCardsNameTargetConvAndSingleBadgeResyncs: true,
      r2AuxInactiveTabFaviconAllowedAndCrossAuxBlocked: true,
      r4MinorCancelShowDocRelayedToMainOnMinimize: true,
      low6CrossAuxIconAssetBlocked: true,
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

// Isolated headless Electron verification for CoBrowser main-window reload / hot-reload /
// renderer-crash lifecycle, stale IPC rejection, conversation switching, readiness restore,
// webpage/cookie/audio/agent preservation, and private embedded browser surface hiding.
const assert = require("node:assert/strict");
const http = require("node:http");
const os = require("node:os");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const root = path.resolve(__dirname, "..");

if (!process.versions.electron) {
  const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), "flops-cobrowser-reload-lifecycle-"));
  const result = spawnSync(
    path.join(root, "node_modules/.bin/electron"),
    [__filename, `--user-data-dir=${tmpProfile}`],
    { stdio: "inherit" },
  );
  fs.rmSync(tmpProfile, { recursive: true, force: true });
  process.exit(result.status ?? 1);
}

const { app, BrowserWindow, ipcMain } = require("electron");
const browserView = require(path.join(root, "main/browserView.js"));

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const loaded = (win) => new Promise((resolve) => win.webContents.once("did-finish-load", resolve));

async function until(fn, label, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await wait(25);
  }
  throw new Error(`timeout waiting for: ${label}`);
}

app.whenReady().then(async () => {
  let shellReqCount = 0;
  let holdShellResponse = false;
  let releaseHeldShell = null;
  let pageReqCount = 0;

  const shellServer = http.createServer((_req, res) => {
    shellReqCount += 1;
    const send = () => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><body><div id="shell">shell-${shellReqCount}</div></body></html>`);
    };
    if (holdShellResponse) {
      releaseHeldShell = send;
    } else {
      send();
    }
  });

  let convAPageLoads = 0;
  const pageServer = http.createServer((req, res) => {
    if (req.url === "/conv-a") convAPageLoads += 1;
    pageReqCount += 1;
    const token = `tok-${pageReqCount}-${Math.random().toString(36).slice(2, 8)}`;
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><body>
      <h1 id="page">Live Page ${req.url}</h1>
      <script>
        window.__loadToken = ${JSON.stringify(token)};
        document.cookie = "flops_test_login=kept; path=/";
      </script>
    </body></html>`);
  });

  await new Promise((r) => shellServer.listen(0, "127.0.0.1", r));
  await new Promise((r) => pageServer.listen(0, "127.0.0.1", r));
  const shellPort = shellServer.address().port;
  const pagePort = pageServer.address().port;
  const shellUrl = `http://127.0.0.1:${shellPort}/`;
  const pageUrlA = `http://127.0.0.1:${pagePort}/conv-a`;
  const pageUrlB = `http://127.0.0.1:${pagePort}/conv-b`;

  let mainWin = new BrowserWindow({
    width: 1280,
    height: 840,
    show: false,
    webPreferences: {
      preload: path.join(root, "bridge/preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  const guard = setTimeout(() => {
    console.error("TIMEOUT: cobrowser-reload-lifecycle test exceeded 25s");
    app.exit(1);
  }, 25000);

  browserView.configure({ getMainWindow: () => mainWin, app, appRoot: root });
  browserView.registerIpcHandlers(ipcMain);
  ipcMain.on("native-scroll:available", (e) => { e.returnValue = false; });
  ipcMain.on("scroll-perf:available", (e) => { e.returnValue = false; });
  ipcMain.on("localSettings:hydrate", (e) => { e.returnValue = {}; });
  ipcMain.on("localSettings:set", () => {});

  const visibleChildViews = () =>
    mainWin && !mainWin.isDestroyed()
      ? mainWin.contentView.children
          .filter((v) => typeof v.getVisible === "function" && v.getVisible())
          .map((v) => ({ bounds: v.getBounds(), url: v.webContents?.getURL?.() || "", wc: v.webContents }))
      : [];

  await Promise.all([loaded(mainWin), mainWin.loadURL(shellUrl)]);

  // ── 1. Present live webpage in conv-a via real renderer preload IPC ──
  const openRes = await mainWin.webContents.executeJavaScript(`(async () => {
    await window.flopsCore.browser.attachUI("conv-a");
    const tab = await window.flopsCore.browser.command("tab.new", { url: ${JSON.stringify(pageUrlA)}, localOnly: true }, "conv-a");
    await window.flopsCore.browser.setBounds({ x: 24, y: 64, width: 620, height: 620 }, "conv-a");
    await window.flopsCore.browser.setVisible(true, "conv-a", "pane", "presence");
    return tab;
  })()`);
  assert.equal(openRes.ok, true);

  await until(
    async () => visibleChildViews().some((v) => v.url === pageUrlA),
    "conv-a live page WebContentsView visible",
  );
  const viewA = visibleChildViews().find((v) => v.url === pageUrlA);
  assert.ok(viewA && viewA.wc);
  await until(
    async () => Boolean(await viewA.wc.executeJavaScript("window.__loadToken")),
    "conv-a page script initialized",
  );
  const initialTokenA = await viewA.wc.executeJavaScript("window.__loadToken");
  const initialCookieA = await viewA.wc.executeJavaScript("document.cookie");
  assert.match(initialCookieA, /flops_test_login=kept/);
  assert.equal(viewA.wc.isAudioMuted(), false);
  const convALoadsBeforeReload = convAPageLoads;

  // ── 2. Same-document hash change must NOT hide CoBrowser ──
  await mainWin.webContents.executeJavaScript(`window.location.hash = "#same-doc-check"`);
  await wait(80);
  assert.ok(
    visibleChildViews().some((v) => v.wc === viewA.wc),
    "same-document hash navigation must NOT hide live CoBrowser view",
  );

  // ── 3. Simulated JS hot-update full reload (window.location.reload()) + stale IPC race ──
  holdShellResponse = true;
  const navStarted = new Promise((resolve) =>
    mainWin.webContents.once("did-start-navigation", (_e) => resolve()),
  );
  const reloadFinished = loaded(mainWin);
  // Schedule a real renderer IPC from the departing document 30ms after reload starts (while HTTP response is held).
  await mainWin.webContents.executeJavaScript(`(() => {
    window.__staleIpcResult = null;
    setTimeout(() => {
      window.flopsCore.browser.setVisible(true, "conv-a", "pane", "stale-before-commit").then((r) => {
        window.__staleIpcResult = r;
      });
    }, 30);
    setTimeout(() => window.location.reload(), 0);
  })()`);
  await navStarted;
  await wait(80);

  // Immediately hidden on did-start-navigation before new shell even responds,
  // and even after the departing document's 30ms stale setVisible(true) IPC arrived!
  assert.equal(
    visibleChildViews().length,
    0,
    "native CoBrowser WebContentsView must hide immediately on did-start-navigation and stay hidden after stale IPC",
  );

  // While shell is reloading/hidden, agent read, remote frame stream (castHost), webpage state & audio stay intact!
  const agentRead = await browserView.execCommand("read", {}, { origin: "agent", conversationId: "conv-a" });
  assert.ok(agentRead && !agentRead.error, "agent read must continue working while main window reloads");
  await browserView.execCommand("frame.start", { viewer_id: "remote-viewer-1", codec: "jpeg" }, { origin: "user", conversationId: "conv-a" });
  const remoteFrame = await browserView.execCommand("frame.next", { viewer_id: "remote-viewer-1", timeout_ms: 2000 }, { origin: "user", conversationId: "conv-a" });
  assert.ok(remoteFrame && remoteFrame.base64 && remoteFrame.base64.length > 50, "remote frame stream must keep delivering frames while main window reloads");
  await browserView.execCommand("frame.stop", { viewer_id: "remote-viewer-1" }, { origin: "user", conversationId: "conv-a" });
  assert.equal(viewA.wc.isDestroyed(), false, "reload must never destroy webpage WebContents");
  assert.equal(await viewA.wc.executeJavaScript("window.__loadToken"), initialTokenA, "reload must never reload webpage");
  assert.equal(viewA.wc.isAudioMuted(), false, "reload must never mute webpage audio");

  // Release the held HTTP response so the new shell commits & enters boot/skeleton phase
  holdShellResponse = false;
  releaseHeldShell?.();
  releaseHeldShell = null;
  await reloadFinished;
  await wait(80);

  // Shell reloaded -> in bootRestoring/bootLoading skeleton phase (CobrowserPane NOT mounted yet)
  assert.equal(visibleChildViews().length, 0, "CoBrowser must remain hidden during post-reload skeleton phase");

  // ── 4. Switch to conv-b before conv-a finishes loading -> conv-a must NOT linger! ──
  await mainWin.webContents.executeJavaScript(`(async () => {
    await window.flopsCore.browser.attachUI("conv-b");
    await window.flopsCore.browser.command("tab.new", { url: ${JSON.stringify(pageUrlB)}, localOnly: true }, "conv-b");
    await window.flopsCore.browser.setBounds({ x: 24, y: 64, width: 620, height: 620 }, "conv-b");
    await window.flopsCore.browser.setVisible(true, "conv-b", "pane", "presence");
  })()`);
  await until(
    async () => visibleChildViews().some((v) => v.url === pageUrlB),
    "conv-b live page visible after switch",
  );
  assert.equal(
    visibleChildViews().some((v) => v.wc === viewA.wc),
    false,
    "conv-a must NOT linger over conv-b after reload + switch",
  );

  // ── 5. Switch back to conv-a when ready -> exact original webpage restores, uiRefs clean ──
  const reattach = await mainWin.webContents.executeJavaScript(`(async () => {
    await window.flopsCore.browser.setVisible(false, "conv-b", "pane", "presence");
    const att = await window.flopsCore.browser.attachUI("conv-a");
    await window.flopsCore.browser.setBounds({ x: 24, y: 64, width: 620, height: 620 }, "conv-a");
    await window.flopsCore.browser.setVisible(true, "conv-a", "pane", "presence");
    return att;
  })()`);
  assert.equal(reattach?.result?.uiRefs, 1, "conv.uiRefs must reset on reload (no +1 leak)");
  await until(
    async () => visibleChildViews().some((v) => v.wc === viewA.wc),
    "conv-a original live WebContentsView restored when ready",
  );
  assert.equal(await viewA.wc.executeJavaScript("window.__loadToken"), initialTokenA, "restored webpage must be exact same instance");
  assert.match(await viewA.wc.executeJavaScript("document.cookie"), /flops_test_login=kept/, "login cookie must be preserved");
  assert.equal(convAPageLoads, convALoadsBeforeReload, "conv-a page must never be reloaded across shell reload/switch");

  // ── 6. Private embedded browser hides on reload, rejects stale old owner, preserves private tabs ──
  const privBefore = await mainWin.webContents.executeJavaScript(`(async () => {
    const owner = "priv-owner-1";
    await window.cobrowserPrivate.command({ conversationId: "conv-a", owner, action: "bind" });
    await window.cobrowserPrivate.command({ conversationId: "conv-a", owner, action: "new" });
    await window.cobrowserPrivate.command({ conversationId: "conv-a", owner, action: "select", selected: true });
    await window.cobrowserPrivate.command({ conversationId: "conv-a", owner, action: "navigate", url: ${JSON.stringify(pageUrlA)} });
    await window.cobrowserPrivate.command({ conversationId: "conv-a", owner, action: "layout", sequence: 1, visible: true, pageVisible: true, bounds: { x: 24, y: 64, width: 620, height: 620 } });
    return true;
  })()`);
  assert.equal(privBefore, true);
  await until(async () => visibleChildViews().length >= 1, "private tab visible before reload");

  const reloadPriv = loaded(mainWin);
  void mainWin.webContents.executeJavaScript(`window.location.reload()`).catch(() => {});
  await reloadPriv;
  await wait(80);
  assert.equal(visibleChildViews().length, 0, "private embedded view must hide on main-window reload");

  // Retired old owner cannot resurrect private view; new owner re-binds and still has the private tab!
  const privAfter = await mainWin.webContents.executeJavaScript(`(async () => {
    const stale = await window.cobrowserPrivate.command({
      conversationId: "conv-a", owner: "priv-owner-1", action: "layout",
      sequence: 2, visible: true, pageVisible: true, bounds: { x: 24, y: 64, width: 620, height: 620 },
    });
    const rebound = await window.cobrowserPrivate.command({ conversationId: "conv-a", owner: "priv-owner-2", action: "bind" });
    await window.cobrowserPrivate.command({ conversationId: "conv-a", owner: "priv-owner-2", action: "select", selected: false });
    return { staleOk: stale?.ok, tabCount: rebound?.state?.tabs?.length || 0 };
  })()`);
  assert.equal(privAfter.staleOk, false, "retired private owner must be rejected after reload");
  assert.equal(privAfter.tabCount, 1, "private tabs must survive main-window reload intact");

  // ── 7. Main renderer crash (render-process-gone) hides CoBrowser without destroying webpage ──
  await mainWin.webContents.executeJavaScript(`(async () => {
    await window.flopsCore.browser.attachUI("conv-a");
    await window.flopsCore.browser.setBounds({ x: 24, y: 64, width: 620, height: 620 }, "conv-a");
    await window.flopsCore.browser.setVisible(true, "conv-a", "pane", "presence");
  })()`);
  await until(async () => visibleChildViews().some((v) => v.wc === viewA.wc), "conv-a visible before crash");

  const crashed = new Promise((resolve) => mainWin.webContents.once("render-process-gone", resolve));
  mainWin.webContents.forcefullyCrashRenderer();
  await crashed;
  await wait(60);

  assert.equal(visibleChildViews().length, 0, "CoBrowser must hide immediately on render-process-gone");
  assert.equal(viewA.wc.isDestroyed(), false, "renderer crash must NOT destroy webpage WebContents");
  assert.equal(await viewA.wc.executeJavaScript("window.__loadToken"), initialTokenA, "webpage survives renderer crash");

  // Recover shell after crash -> re-present conv-a cleanly
  await Promise.all([loaded(mainWin), mainWin.loadURL(shellUrl)]);
  await mainWin.webContents.executeJavaScript(`(async () => {
    await window.flopsCore.browser.attachUI("conv-a");
    await window.flopsCore.browser.setBounds({ x: 24, y: 64, width: 620, height: 620 }, "conv-a");
    await window.flopsCore.browser.setVisible(true, "conv-a", "pane", "presence");
  })()`);
  await until(async () => visibleChildViews().some((v) => v.wc === viewA.wc), "conv-a restores cleanly after crash recovery");

  clearTimeout(guard);
  browserView.destroyAll();
  mainWin.destroy();
  shellServer.close();
  pageServer.close();
  console.log("PASS: CoBrowser reload, stale IPC, switch, crash, audio/cookie/agent preservation, and private surface lifecycle verified");
  app.quit();
}).catch((err) => {
  console.error(err);
  app.exit(1);
});

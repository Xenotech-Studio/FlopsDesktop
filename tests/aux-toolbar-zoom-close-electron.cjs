/**
 * Isolated Real Electron End-to-End Verification for Aux Window:
 *  1. Address bar right-side parity + single-source CobrowserChromeRoot (⋮ menu, bookmarks, permissions)
 *  2. Tab bar '+' New Tab button (multi-conv & diverged conversation ownership, zero reload of existing tabs)
 *  3. Per-host independent CoBrowser webpage display zoom (`显示比例`):
 *     - Inherits source window zoom (main -> aux1, aux1 -> aux2)
 *     - Independent per-window adjustment (same-origin Chromium isolation!)
 *     - Ephemeral (not persisted to disk, discarded on close)
 *     - Live migration adopts destination host zoom with SAME WebContents id & ZERO new navigations
 *     - Keyboard shortcuts & ⋮ menu zoom controls stay synchronized
 *  4. Two-layer tab close (`×`) vs right-click reclaim:
 *     - Real close destroys webpage; beforeunload prevents close & preserves live page
 *     - Layer-1 conv close only closes that conv's tabs in THIS aux window
 *     - Right-click reclaim migrates live WebContentsView back to main with SAME WebContents id & 0 reloads
 *
 * Isolation guarantees:
 *  - Requires --user-data-dir=/tmp/flops-probe-...
 *  - app.dock.hide() on macOS, focusable: false, opacity: 0, ignoreMouseEvents: true
 *  - Local 127.0.0.1 synthetic HTML + synthetic bookmark HTTP server ONLY
 */
"use strict";

const { app, BrowserWindow, screen, ipcMain, nativeTheme } = require("electron");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const Module = require("node:module");
const webpack = require("webpack");

const profile = app.commandLine.getSwitchValue("user-data-dir");
if (!profile || !profile.startsWith("/tmp/flops-probe-")) {
  throw new Error("isolated --user-data-dir=/tmp/flops-probe-... is required");
}
app.setPath("userData", profile);
app.setPath("sessionData", profile);
app.commandLine.appendSwitch("no-proxy-server");
if (process.platform === "darwin" && app.dock) {
  try { app.dock.hide(); } catch {}
}
app.on("window-all-closed", (e) => e.preventDefault());

const ROOT = path.resolve(__dirname, "..");

class SilentAuxWindow extends BrowserWindow {
  constructor(opts = {}) {
    super({
      ...opts,
      focusable: false,
      skipTaskbar: true,
      opacity: 0,
    });
    try { this.setIgnoreMouseEvents(true); } catch {}
  }
  setOpacity() {
    try { return super.setOpacity(0); } catch {}
  }
  show() {
    try { super.showInactive(); } catch {}
  }
  focus() {}
}

const bvFile = path.join(ROOT, "main", "browserView.js");
const bvMod = new Module(bvFile, module);
bvMod.filename = bvFile;
bvMod.paths = Module._nodeModulePaths(path.dirname(bvFile));
bvMod._compile(
  fs.readFileSync(bvFile, "utf8") + "\nmodule.exports.__probe = { windows, convs, chromeView, getMainZoom: () => cobrowserZoom };",
  bvFile,
);
const browserView = bvMod.exports;
const bvProbe = browserView.__probe;

const settings = require(path.join(ROOT, "main", "settings.js"));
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

function buildBundles(tmpDir) {
  const outDir = path.join(tmpDir, "dist-e2e");
  fs.mkdirSync(outDir, { recursive: true });

  const auxEntry = path.join(tmpDir, "aux-entry.jsx");
  fs.writeFileSync(
    auxEntry,
    [
      `import React from "react";`,
      `import { createRoot } from "react-dom/client";`,
      `import ${JSON.stringify(path.join(ROOT, "src", "app.css"))};`,
      `import ${JSON.stringify(path.join(ROOT, "src", "cowriter-desktop.css"))};`,
      `import ${JSON.stringify(path.join(ROOT, "src", "theme-desktop.css"))};`,
      `import AuxWorkspaceWindowRoot from ${JSON.stringify(path.join(ROOT, "src", "components", "AuxWorkspaceWindowRoot.jsx"))};`,
      `createRoot(document.getElementById("root")).render(<AuxWorkspaceWindowRoot />);`,
    ].join("\n"),
    "utf8",
  );

  const chromeEntry = path.join(tmpDir, "chrome-entry.jsx");
  fs.writeFileSync(
    chromeEntry,
    [
      `import React from "react";`,
      `import { createRoot } from "react-dom/client";`,
      `import CobrowserChromeRoot from ${JSON.stringify(path.join(ROOT, "src", "components", "CobrowserChromeRoot.jsx"))};`,
      `createRoot(document.getElementById("root")).render(<CobrowserChromeRoot />);`,
    ].join("\n"),
    "utf8",
  );

  return new Promise((resolve, reject) => {
    webpack(
      {
        mode: "development",
        context: ROOT,
        devtool: false,
        entry: { aux: auxEntry, chrome: chromeEntry },
        output: { path: outDir, filename: "[name].bundle.js" },
        resolve: {
          extensions: [".js", ".jsx", ".mjs", ".json"],
          modules: [path.join(ROOT, "node_modules"), "node_modules"],
        },
        resolveLoader: {
          modules: [path.join(ROOT, "node_modules"), "node_modules"],
        },
        module: {
          rules: [
            {
              test: /\.(js|jsx|mjs)$/,
              exclude: /node_modules/,
              use: {
                loader: "babel-loader",
                options: {
                  configFile: false,
                  babelrc: false,
                  presets: [
                    ["@babel/preset-env", { targets: { electron: "45" } }],
                    ["@babel/preset-react", { runtime: "automatic" }],
                  ],
                },
              },
            },
            { test: /\.css$/, use: ["style-loader", "css-loader"] },
            { test: /\.(png|jpe?g|gif|svg|woff2?|ttf|eot)$/i, type: "asset/inline" },
          ],
        },
      },
      (err, stats) => {
        if (err) return reject(err);
        if (stats.hasErrors()) return reject(new Error(stats.compilation.errors.map((e) => e.message).join("\n")));
        resolve(outDir);
      },
    );
  });
}

function startServer(outDir) {
  let bookmarks = [];
  let bookmarkIdSeq = 0;
  let rejectNextBookmarkAuth = false;

  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    if (u.pathname === "/aux.bundle.js" || u.pathname === "/chrome.bundle.js") {
      res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
      res.end(fs.readFileSync(path.join(outDir, u.pathname.slice(1))));
      return;
    }
    if (u.pathname === "/cobrowser-chrome.html") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><meta charset="utf-8"></head><body><div id="root"></div><script src="/chrome.bundle.js"></script></body></html>`);
      return;
    }
    if (u.pathname === "/api/cobrowser/bookmarks") {
      if (rejectNextBookmarkAuth && req.method === "POST") {
        rejectNextBookmarkAuth = false;
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "unauthorized" }));
        return;
      }
      if (req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, bookmarks }));
        return;
      }
      if (req.method === "POST") {
        let body = "";
        req.on("data", (c) => { body += c; });
        req.on("end", () => {
          const input = JSON.parse(body || "{}");
          const bm = {
            id: input.id || `bm-${++bookmarkIdSeq}`,
            type: input.type === "folder" ? "folder" : "bookmark",
            name: input.name || "",
            url: input.url || "",
            title: input.title || input.url || "",
            parentFolderId: input.parentFolderId || null,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          };
          bookmarks = [bm, ...bookmarks.filter((x) => x.id !== bm.id && (!bm.url || x.url !== bm.url))];
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, bookmark: bm, bookmarks }));
        });
        return;
      }
    }
    if (u.pathname.startsWith("/api/cobrowser/bookmarks/") && req.method === "DELETE") {
      const id = decodeURIComponent(u.pathname.split("/").pop());
      bookmarks = bookmarks.filter((x) => x.id !== id);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, deleted: true, bookmarks }));
      return;
    }
    if (u.pathname === "/page") {
      const tag = u.searchParams.get("tag") || "default";
      const dirty = u.searchParams.get("dirty") === "1";
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><meta charset="utf-8"><title>Page ${tag}</title></head><body>
        <h1 id="tag">${tag}</h1>
        <input id="draft" value="" />
        <script>
          window.__pageToken = ${JSON.stringify("TOKEN_" + tag)};
          ${dirty ? `window.addEventListener("beforeunload", (e) => { e.preventDefault(); e.returnValue = "unsaved"; });` : ""}
        </script>
      </body></html>`);
      return;
    }
    // Aux React shell entry
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><head><meta charset="utf-8"></head><body><div id="root"></div><script src="/aux.bundle.js"></script></body></html>`);
  });

  return new Promise((resolve) => {
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        setRejectNextBookmarkAuth: (v) => { rejectNextBookmarkAuth = Boolean(v); },
        getBookmarks: () => bookmarks,
        close: () => new Promise((r) => srv.close(r)),
      });
    });
  });
}

app.whenReady().then(async () => {
  const hardTimeout = setTimeout(() => {
    console.error("FAIL: hard timeout exceeded (90s)");
    app.exit(1);
  }, 90000);

  let srv = null;
  let mainWin = null;
  const auxWorkspace = createAuxWorkspaceManager();

  try {
    ipcMain.on("native-scroll:available", (e) => { e.returnValue = false; });
    ipcMain.on("scroll-perf:available", (e) => { e.returnValue = false; });
    ipcMain.on("browser:presentation-diagnostics-available", (e) => { e.returnValue = false; });
    ipcMain.on("localSettings:hydrate", (e) => { e.returnValue = {}; });
    const outDir = await buildBundles(profile);
    srv = await startServer(outDir);

    mainWin = new SilentAuxWindow({
      x: 40,
      y: 60,
      width: 960,
      height: 700,
      show: false,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    mainWin.show();
    await mainWin.loadURL(`${srv.baseUrl}/page?tag=main-shell`);

    const mainZoomEvents = [];
    const mainPortOpenEvents = [];
    const origSend = mainWin.webContents.send.bind(mainWin.webContents);
    mainWin.webContents.send = (ch, payload) => {
      if (ch === "browser:zoom") mainZoomEvents.push(payload);
      if (ch === "core:ports:open") mainPortOpenEvents.push(payload);
      return origSend(ch, payload);
    };

    browserView.configure({
      getMainWindow: () => mainWin,
      app,
      appRoot: ROOT,
      chromeViewUrl: `${srv.baseUrl}/cobrowser-chrome.html`,
    });
    browserView.registerIpcHandlers(ipcMain);

    // Point isolated bookmark server sync to our local synthetic 127.0.0.1 server
    await browserView.execCommand("env.identify", {
      serverBaseUrl: srv.baseUrl,
      accessToken: "synthetic-test-token",
      executorId: "test-device",
      userId: "test-user",
    }, { origin: "user", conversationId: "conv-A" });

    let syntheticPortStatus = { ok: true, result: { exports: [], imports: [] } };
    auxWorkspace.configure({
      app,
      BrowserWindow: SilentAuxWindow,
      screen,
      nativeTheme,
      appRoot: ROOT,
      devServerOrigin: srv.baseUrl,
      getMainWindow: () => mainWin,
      browserView,
      getPortForwardStatus: async () => syntheticPortStatus,
      effectiveAppearanceIsDark: () => false,
    });
    auxWorkspace.registerIpcHandlers(ipcMain);

    // Set up main window conversations & initial main zoom = 1.25 (125%)
    for (const cid of ["conv-A", "conv-B", "conv-C"]) {
      await browserView.execCommand("conversation.attachUI", {}, { origin: "user", conversationId: cid });
      await browserView.execCommand("view.setBounds", { x: 10, y: 80, width: 600, height: 500 }, { origin: "user", conversationId: cid });
    }
    await browserView.execCommand("view.setVisible", { visible: true, owner: "pane" }, { origin: "user", conversationId: "conv-A" });

    // Create 4 SAME-ORIGIN live pages on 127.0.0.1
    const tMainSame = await browserView.execCommand("tab.new", { url: `${srv.baseUrl}/page?tag=main-same` }, { origin: "user", conversationId: "conv-A" });
    const tAuxA1 = await browserView.execCommand("tab.new", { url: `${srv.baseUrl}/page?tag=aux-a1` }, { origin: "user", conversationId: "conv-A" });
    const tAuxA2 = await browserView.execCommand("tab.new", { url: `${srv.baseUrl}/page?tag=aux-a2` }, { origin: "user", conversationId: "conv-A" });
    const tAuxADirty = await browserView.execCommand("tab.new", { url: `${srv.baseUrl}/page?tag=aux-dirty&dirty=1` }, { origin: "user", conversationId: "conv-A" });
    const tAuxB1 = await browserView.execCommand("tab.new", { url: `${srv.baseUrl}/page?tag=aux-b1` }, { origin: "user", conversationId: "conv-B" });
    const tAuxC1 = await browserView.execCommand("tab.new", { url: `${srv.baseUrl}/page?tag=aux-c1` }, { origin: "user", conversationId: "conv-C" });

    for (const id of [tMainSame.id, tAuxA1.id, tAuxA2.id, tAuxADirty.id, tAuxB1.id, tAuxC1.id]) {
      const w = bvProbe.windows.get(id);
      await until(() => !w.view.webContents.isLoading() && w.view.webContents.getURL().includes("/page?tag="), 8000, `tab ${id} loaded`);
    }

    // Set Main Window zoom = 1.25 (125%)
    await browserView.execCommand("view.setZoom", { zoom: 1.25 }, { origin: "user", conversationId: "conv-A" });
    const wMainSame = bvProbe.windows.get(tMainSame.id);
    const wAuxA1 = bvProbe.windows.get(tAuxA1.id);
    const wAuxA2 = bvProbe.windows.get(tAuxA2.id);
    const wAuxADirty = bvProbe.windows.get(tAuxADirty.id);
    const wAuxB1 = bvProbe.windows.get(tAuxB1.id);
    const wAuxC1 = bvProbe.windows.get(tAuxC1.id);
    assert.ok(Math.abs(wMainSame.view.webContents.getZoomFactor() - 1.25) < 0.02, "main page zoomed to 1.25");

    // -------------------------------------------------------------------------
    // TEST 1: Aux-1 inherits Main's 1.25 zoom; real ⋮ menu & shortcuts scale Aux-1
    //         independently WITHOUT affecting same-origin Main page or disk settings!
    // -------------------------------------------------------------------------
    const det1 = auxWorkspace.detachOrMoveItem({ kind: "cobrowser", itemId: tAuxA1.id, ownerConversationId: "conv-A" });
    assert.equal(det1.ok, true);
    const aux1Id = det1.auxWindowId;
    auxWorkspace.detachOrMoveItem({ kind: "cobrowser", itemId: tAuxA2.id, ownerConversationId: "conv-A", targetAuxWindowId: aux1Id });
    auxWorkspace.detachOrMoveItem({ kind: "cobrowser", itemId: tAuxADirty.id, ownerConversationId: "conv-A", targetAuxWindowId: aux1Id });
    auxWorkspace.detachOrMoveItem({ kind: "cobrowser", itemId: tAuxB1.id, ownerConversationId: "conv-B", targetAuxWindowId: aux1Id });
    auxWorkspace.detachOrMoveItem({ kind: "cobrowser", itemId: tAuxC1.id, ownerConversationId: "conv-C", targetAuxWindowId: aux1Id });

    const aux1Bw = auxWorkspace.getHostBrowserWindow(aux1Id);
    await until(
      () => aux1Bw.webContents.executeJavaScript(`Boolean(document.querySelector('button.cobrowser-more-btn') && document.querySelector('button.browser-tab-new'))`).catch(() => false),
      8000,
      "Aux-1 rendered full parity toolbar + new tab button",
    );

    assert.equal(auxWorkspace.getHostZoom(aux1Id), 1.25, "Aux-1 inherited Main zoom 1.25");
    assert.ok(Math.abs(wAuxA1.view.webContents.getZoomFactor() - 1.25) < 0.02);

    // Switch Aux-1 to conv-A, select tAuxA1
    await aux1Bw.webContents.executeJavaScript(`
      window.flopsAuxWindow.syncConversation("conv-A").then(() => window.flopsAuxWindow.selectInnerTab(${JSON.stringify("cobrowser:" + tAuxA1.id)}));
    `);
    await until(() => auxWorkspace.getAuxWindowSnapshot(aux1Id)?.activeItemKey === `cobrowser:${tAuxA1.id}`, 4000, "tAuxA1 active in Aux-1");

    // Open REAL single-source ⋮ menu (`CobrowserChromeRoot`) inside Aux-1!
    const mainZoomEventsBefore = mainZoomEvents.length;
    await aux1Bw.webContents.executeJavaScript(`document.querySelector('button.cobrowser-more-btn').click();`);
    await until(
      () =>
        bvProbe.chromeView.visible &&
        bvProbe.chromeView.hostAuxId === aux1Id &&
        bvProbe.chromeView.ready &&
        aux1Bw.contentView.children.includes(bvProbe.chromeView.view),
      8000,
      "real CobrowserChromeRoot ⋮ menu attached to Aux-1",
    );
    const chromeWc = bvProbe.chromeView.view.webContents;
    const menuSnapshot = await until(
      () =>
        chromeWc.executeJavaScript(`
          (() => {
            const val = document.querySelector('.cbchrome-val');
            const items = Array.from(document.querySelectorAll('.cbchrome-item')).map(b => b.textContent.trim());
            return val ? { zoomText: val.textContent.trim(), items } : null;
          })()
        `).catch(() => null),
      6000,
      "⋮ menu rendered real zoom & items",
    );
    assert.equal(menuSnapshot.zoomText, "125%", "⋮ menu displays inherited 125% zoom");
    assert.ok(menuSnapshot.items.some((t) => t.includes("收藏夹")), "⋮ menu includes 收藏夹");
    assert.ok(menuSnapshot.items.some((t) => t.includes("设置")), "⋮ menu includes 设置");
    assert.ok(menuSnapshot.items.some((t) => t.includes("浏览历史")), "⋮ menu includes 浏览历史");
    assert.ok(menuSnapshot.items.some((t) => t.includes("网站权限")), "⋮ menu includes 网站权限");

    // Click '−' three times in real ⋮ menu (125% -> 110% -> 100% -> 90%), then keyboard shortcut Cmd+- (90% -> 80%)
    for (let i = 0; i < 3; i += 1) {
      await chromeWc.executeJavaScript(`document.querySelector('.cbchrome-btn[title="缩小"]').click();`);
      await wait(60);
    }
    await until(() => auxWorkspace.getHostZoom(aux1Id) === 0.9, 4000, "Aux-1 zoom stepped down to 90% via ⋮ menu");
    await aux1Bw.webContents.executeJavaScript(`
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "-", metaKey: true, bubbles: true, cancelable: true }));
    `);
    await until(() => auxWorkspace.getHostZoom(aux1Id) === 0.8, 4000, "Aux-1 zoom stepped down to 80% via shortcut");

    // Verify SAME-ORIGIN isolation, zero persistence, zero main broadcast!
    assert.ok(Math.abs(wAuxA1.view.webContents.getZoomFactor() - 0.8) < 0.02, "Aux-1 active page is 0.8");
    assert.ok(Math.abs(wAuxB1.view.webContents.getZoomFactor() - 0.8) < 0.02, "Aux-1 other-conv tab also uses Aux-1 0.8 zoom");
    assert.ok(Math.abs(wMainSame.view.webContents.getZoomFactor() - 1.25) < 0.02, "SAME-ORIGIN Main page STILL 1.25!");
    assert.equal(bvProbe.getMainZoom(), 1.25, "main cobrowserZoom unchanged");
    assert.equal(settings.readWindowCloseSetting().cobrowserZoom, 1.25, "disk settings unchanged (aux zoom NOT persisted)");
    assert.equal(mainZoomEvents.length, mainZoomEventsBefore, "aux zoom NEVER broadcast browser:zoom to mainWindow");

    // Dismiss ⋮ menu
    await chromeWc.executeJavaScript(`window.cobrowserChrome.dismiss();`);
    await until(() => !bvProbe.chromeView.visible, 4000, "⋮ menu dismissed");

    // -------------------------------------------------------------------------
    // TEST 2: Real Bookmarks (⭐ save + 401 permission error + 📚 open in THIS Aux window!)
    // -------------------------------------------------------------------------
    await aux1Bw.webContents.executeJavaScript(`document.querySelector('button.browser-address-star').click();`);
    await until(() => bvProbe.chromeView.visible && bvProbe.chromeView.mode === "bookmark", 5000, "bookmark popover opened in Aux-1");

    // First verify 401 auth failure surfaces real permission error without saving!
    await until(
      () =>
        chromeWc
          .executeJavaScript(`(() => { const b = document.querySelector('.cbchrome-action.primary'); return Boolean(b && !b.disabled); })()`)
          .catch(() => false),
      5000,
      "bookmark popover save button enabled",
    );
    srv.setRejectNextBookmarkAuth(true);
    await chromeWc.executeJavaScript(`document.querySelector('.cbchrome-action.primary').click();`);
    const errText = await until(
      () => chromeWc.executeJavaScript(`document.querySelector('.cbchrome-bookmark-status')?.textContent || ''`).catch(() => ""),
      4000,
      "401 bookmark auth error displayed",
    );
    assert.ok(errText.includes("权限") || errText.includes("登录"), `expected auth error, got: ${errText}`);
    assert.equal(srv.getBookmarks().length, 0, "401 rejected bookmark not saved");

    // Now save bookmark cleanly -> persists on synthetic server & star highlights!
    await chromeWc.executeJavaScript(`document.querySelector('.cbchrome-action.primary').click();`);
    await until(() => !bvProbe.chromeView.visible && srv.getBookmarks().length === 1, 5000, "bookmark saved cleanly");
    await until(
      () => aux1Bw.webContents.executeJavaScript(`Boolean(document.querySelector('button.browser-address-star.is-bookmarked'))`).catch(() => false),
      4000,
      "Aux-1 star button reflects bookmarked state",
    );

    // Open Bookmarks list (📚) and click saved bookmark -> opens INSIDE Aux-1 owned by conv-A (at Aux-1 0.8 zoom)!
    const countBeforeBmOpen = auxWorkspace.getAuxWindowSnapshot(aux1Id).items.length;
    await aux1Bw.webContents.executeJavaScript(`document.querySelector('button[aria-label="收藏夹"]').click();`);
    await until(() => bvProbe.chromeView.visible && bvProbe.chromeView.mode === "bookmarks", 5000, "bookmarks list opened in Aux-1");
    await until(
      () => chromeWc.executeJavaScript(`Boolean(document.querySelector('.cbchrome-bookmark-open'))`).catch(() => false),
      4000,
      "bookmark row rendered in list",
    );
    await chromeWc.executeJavaScript(`document.querySelector('.cbchrome-bookmark-open').click();`);
    await until(
      () => auxWorkspace.getAuxWindowSnapshot(aux1Id).items.length === countBeforeBmOpen + 1,
      6000,
      "clicking bookmark opened new tab directly inside Aux-1",
    );
    const bmTabKey = auxWorkspace.getAuxWindowSnapshot(aux1Id).activeItemKey;
    const bmTabId = bmTabKey.replace(/^cobrowser:/, "");
    assert.equal(auxWorkspace.getGlobalSnapshot().placements[bmTabKey].ownerConversationId, "conv-A");
    assert.ok(Math.abs(bvProbe.windows.get(bmTabId).view.webContents.getZoomFactor() - 0.8) < 0.02, "bookmark tab opened in Aux-1 adopts Aux-1 zoom 0.8");

    // -------------------------------------------------------------------------
    // TEST 3: Tab Row '+' New Tab in Diverged & Multi-Conv Aux Window (0 reload of existing tabs!)
    // -------------------------------------------------------------------------
    // Set main window active conversation to conv-B while Aux-1 displays conv-A!
    auxWorkspace.syncActiveConversation({ conversationId: "conv-B", sourceWindowId: "main", userInitiated: true });
    await aux1Bw.webContents.executeJavaScript(`window.flopsAuxWindow.syncConversation("conv-A");`);
    await until(() => auxWorkspace.getAuxWindowSnapshot(aux1Id).displayedConversationId === "conv-A", 4000, "Aux-1 displaying conv-A");

    let existingNavs = 0;
    wAuxA1.view.webContents.on("did-start-navigation", () => { existingNavs += 1; });
    const wcIdA1Before = wAuxA1.view.webContents.id;
    const itemsBeforePlus = auxWorkspace.getAuxWindowSnapshot(aux1Id).items.length;

    await aux1Bw.webContents.executeJavaScript(`document.querySelector('button.browser-tab-new').click();`);
    await until(
      () => auxWorkspace.getAuxWindowSnapshot(aux1Id).items.length === itemsBeforePlus + 1,
      6000,
      "+ button created new tab in Aux-1",
    );
    const newTabKeyA = auxWorkspace.getAuxWindowSnapshot(aux1Id).activeItemKey;
    assert.equal(auxWorkspace.getGlobalSnapshot().placements[newTabKeyA].ownerConversationId, "conv-A", "+ tab belongs to Aux-1 displayed conv-A, NOT main conv-B");
    assert.equal(existingNavs, 0, "existing live tab NOT reloaded when clicking +");
    assert.equal(wAuxA1.view.webContents.id, wcIdA1Before);

    // Switch Aux-1 to conv-C and press Cmd+T -> new tab belongs to conv-C!
    await aux1Bw.webContents.executeJavaScript(`window.flopsAuxWindow.syncConversation("conv-C");`);
    await until(() => auxWorkspace.getAuxWindowSnapshot(aux1Id).displayedConversationId === "conv-C", 4000, "Aux-1 switched to conv-C");
    const itemsCBefore = auxWorkspace.getAuxWindowSnapshot(aux1Id).items.length;
    await aux1Bw.webContents.executeJavaScript(`
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "t", metaKey: true, bubbles: true, cancelable: true }));
    `);
    await until(() => auxWorkspace.getAuxWindowSnapshot(aux1Id).items.length === itemsCBefore + 1, 6000, "Cmd+T created new tab in conv-C");
    const newTabKeyC = auxWorkspace.getAuxWindowSnapshot(aux1Id).activeItemKey;
    assert.equal(auxWorkspace.getGlobalSnapshot().placements[newTabKeyC].ownerConversationId, "conv-C", "Cmd+T tab belongs to conv-C");

    // -------------------------------------------------------------------------
    // TEST 4: Aux-2 inherits Aux-1's 0.8 zoom, adjusts to 1.1 independently,
    //         live migration to Main adopts 1.25 with SAME WebContents id & 0 reloads,
    //         and closing Aux-2 discards its 1.1 zoom!
    // -------------------------------------------------------------------------
    const wcIdA2Before = wAuxA2.view.webContents.id;
    let navsA2 = 0;
    wAuxA2.view.webContents.on("did-start-navigation", () => { navsA2 += 1; });

    const det2 = auxWorkspace.detachOrMoveItem({ kind: "cobrowser", itemId: tAuxA2.id, ownerConversationId: "conv-A" });
    assert.equal(det2.ok, true);
    const aux2Id = det2.auxWindowId;
    assert.notEqual(aux2Id, aux1Id);
    assert.equal(auxWorkspace.getHostZoom(aux2Id), 0.8, "Aux-2 created from Aux-1 inherited 0.8 zoom!");
    assert.ok(Math.abs(wAuxA2.view.webContents.getZoomFactor() - 0.8) < 0.02);

    browserView.setAuxHostZoom(aux2Id, 1.1);
    assert.equal(auxWorkspace.getHostZoom(aux2Id), 1.1);
    assert.ok(Math.abs(wAuxA2.view.webContents.getZoomFactor() - 1.1) < 0.02);
    assert.equal(auxWorkspace.getHostZoom(aux1Id), 0.8, "Aux-1 unaffected by Aux-2 zoom");
    assert.ok(Math.abs(wMainSame.view.webContents.getZoomFactor() - 1.25) < 0.02, "Main unaffected by Aux-2 zoom");

    // Live-reclaim wAuxA2 from Aux-2 (1.1) -> Main (1.25) via right-click context menu!
    const aux2Bw = auxWorkspace.getHostBrowserWindow(aux2Id);
    await until(
      () => aux2Bw.webContents.executeJavaScript(`Boolean(document.querySelector('[data-item-key=${JSON.stringify("cobrowser:" + tAuxA2.id)}]'))`).catch(() => false),
      6000,
      "Aux-2 rendered wAuxA2 tab",
    );
    await aux2Bw.webContents.executeJavaScript(`
      document.querySelector('[data-item-key=${JSON.stringify("cobrowser:" + tAuxA2.id)}]').dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    `);
    await until(
      () => aux2Bw.webContents.executeJavaScript(`Boolean(document.querySelector('[data-action="reclaim-item"]'))`).catch(() => false),
      4000,
      "Aux-2 right-click context menu opened",
    );
    await aux2Bw.webContents.executeJavaScript(`setTimeout(() => document.querySelector('[data-action="reclaim-item"]')?.click(), 0);`).catch(() => {});
    await until(() => !auxWorkspace.getGlobalSnapshot().placements[`cobrowser:${tAuxA2.id}`], 5000, "wAuxA2 reclaimed to main");

    assert.equal(wAuxA2.view.webContents.id, wcIdA2Before, "EXACT same WebContents id after reclaim");
    assert.equal(navsA2, 0, "ZERO new navigations on host zoom migration");
    assert.ok(Math.abs(wAuxA2.view.webContents.getZoomFactor() - 1.25) < 0.02, "reclaimed live tab immediately adopted Main's 1.25 zoom!");
    assert.equal(auxWorkspace.getHostZoom(aux2Id), null, "closed Aux-2 zoom discarded");

    // Fresh Aux-3 created from Main inherits Main's 1.25 (NOT discarded 1.1 or Aux-1's 0.8!)
    const det3 = auxWorkspace.detachOrMoveItem({ kind: "cobrowser", itemId: tAuxA2.id, ownerConversationId: "conv-A" });
    assert.equal(auxWorkspace.getHostZoom(det3.auxWindowId), 1.25, "fresh Aux-3 inherits Main 1.25");
    auxWorkspace.reclaimItemToMain({ kind: "cobrowser", itemId: tAuxA2.id });

    // -------------------------------------------------------------------------
    // TEST 5: Two-Layer Tab Close (`×`), beforeunload protection, and Layer-1 right-click reclaim
    // -------------------------------------------------------------------------
    // Switch Aux-1 back to conv-A
    await aux1Bw.webContents.executeJavaScript(`window.flopsAuxWindow.syncConversation("conv-A");`);
    await until(() => auxWorkspace.getAuxWindowSnapshot(aux1Id).displayedConversationId === "conv-A", 4000, "Aux-1 on conv-A");

    // Give tAuxADirty real sticky user activation so Chromium fires beforeunload on close!
    await aux1Bw.webContents.executeJavaScript(`window.flopsAuxWindow.selectInnerTab(${JSON.stringify("cobrowser:" + tAuxADirty.id)});`);
    await until(() => auxWorkspace.getAuxWindowSnapshot(aux1Id).activeItemKey === `cobrowser:${tAuxADirty.id}`, 4000, "dirty tab active");
    await wAuxADirty.view.webContents.executeJavaScript(`document.getElementById('draft').focus(); document.getElementById('draft').value = 'unsaved-text';`, true);

    // Click Layer-2 × close button on dirty tab -> MUST be blocked by beforeunload, page stays LIVE!
    await aux1Bw.webContents.executeJavaScript(`
      document.querySelector('[data-item-key=${JSON.stringify("cobrowser:" + tAuxADirty.id)}] .browser-tab-close').click();
    `);
    const noticeText = await until(
      () => aux1Bw.webContents.executeJavaScript(`document.getElementById('nav-notice')?.textContent || ''`).catch(() => ""),
      5000,
      "beforeunload block notice displayed",
    );
    assert.ok(noticeText.includes("阻止") || noticeText.includes("保留"), `expected beforeunload notice, got: ${noticeText}`);
    assert.equal(wAuxADirty.view.webContents.isDestroyed(), false, "beforeunload protected page stayed alive");
    assert.equal(await wAuxADirty.view.webContents.executeJavaScript(`document.getElementById('draft').value`), "unsaved-text", "unsaved draft intact");

    // Click Layer-1 × close button on conv-B tab -> genuinely closes conv-B tab in Aux-1 ONLY!
    assert.equal(wAuxB1.view.webContents.isDestroyed(), false);
    const wcB1 = wAuxB1.view.webContents;
    await aux1Bw.webContents.executeJavaScript(`document.querySelector('[data-close-conversation-id="conv-B"]').click();`);
    await until(() => !bvProbe.windows.has(tAuxB1.id) && wcB1.isDestroyed(), 5000, "conv-B page in Aux-1 genuinely closed");
    assert.equal(auxWorkspace.getGlobalSnapshot().placements[`cobrowser:${tAuxB1.id}`], undefined);
    // Main's conv-A page & Aux-1's conv-A/conv-C pages remain untouched!
    assert.equal(wMainSame.view.webContents.isDestroyed(), false, "main window page untouched");
    assert.equal(wAuxA1.view.webContents.isDestroyed(), false, "conv-A page in Aux-1 untouched");
    assert.equal(wAuxC1.view.webContents.isDestroyed(), false, "conv-C page in Aux-1 untouched");

    // Right-click Layer-1 conv-C tab -> click '收回该对话页面到主窗口' -> live reclaim!
    const wcIdC1Before = wAuxC1.view.webContents.id;
    await aux1Bw.webContents.executeJavaScript(`
      document.querySelector('[data-conversation-id="conv-C"]').dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    `);
    await until(
      () => aux1Bw.webContents.executeJavaScript(`Boolean(document.querySelector('[data-action="reclaim-conversation"]'))`).catch(() => false),
      4000,
      "Layer-1 conv-C context menu opened",
    );
    await aux1Bw.webContents.executeJavaScript(`document.querySelector('[data-action="reclaim-conversation"]').click();`);
    await until(() => !auxWorkspace.getGlobalSnapshot().placements[`cobrowser:${tAuxC1.id}`], 5000, "conv-C reclaimed to main");
    assert.equal(wAuxC1.view.webContents.isDestroyed(), false, "reclaimed conv-C page stayed alive");
    assert.equal(wAuxC1.view.webContents.id, wcIdC1Before, "EXACT same WebContents id after Layer-1 conv reclaim");

    // -------------------------------------------------------------------------
    // TEST 6: Shared CobrowserAddressBarControls + conditional CocoderPortIndicator
    //         (hidden at 0, appears with badge on active forwards, multi-window,
    //          click opens real main-window port-forward dialog via core:ports:open)
    // -------------------------------------------------------------------------
    assert.equal(
      await aux1Bw.webContents.executeJavaScript(`document.querySelector('.port-forward-indicator') === null`),
      true,
      "port-forward indicator hidden when 0 forwards",
    );
    syntheticPortStatus = {
      ok: true,
      result: {
        exports: [{ export: "exp-1", port: 5173 }],
        imports: [{ import: "imp-1", local_port: 15173 }],
      },
    };
    await aux1Bw.webContents.executeJavaScript(`window.dispatchEvent(new Event("focus"));`);
    await until(
      () => aux1Bw.webContents.executeJavaScript(`document.querySelector('.port-forward-indicator__badge')?.textContent === "2"`).catch(() => false),
      5000,
      "Aux-1 port-forward indicator appeared with badge 2",
    );
    // Verify exact order matches main window (port-forward before passwords, bookmarks, more)
    const pfOrder = await aux1Bw.webContents.executeJavaScript(`
      Array.from(document.querySelectorAll('#browser-toolbar > button.port-forward-indicator, #browser-toolbar > button[aria-label="密码与通行密钥管理"], #browser-toolbar > button[aria-label="收藏夹"], #browser-toolbar > button.cobrowser-more-btn'))
        .map((b) => b.getAttribute("aria-label"))
    `);
    assert.deepEqual(pfOrder, ["端口转发，2 项", "密码与通行密钥管理", "收藏夹", "更多"]);

    // Click indicator in Aux-1 -> dispatches core:ports:open to mainWindow!
    const portOpensBefore = mainPortOpenEvents.length;
    await aux1Bw.webContents.executeJavaScript(`document.querySelector('.port-forward-indicator').click();`);
    await until(() => mainPortOpenEvents.length === portOpensBefore + 1, 4000, "Aux-1 port-forward click opened real main-window dialog");

    // Multi-window parity: create fresh Aux-P2 and confirm it also shows badge 2, then hides when forwards drop to 0
    const detP2 = auxWorkspace.detachOrMoveItem({ kind: "cobrowser", itemId: tAuxA2.id, ownerConversationId: "conv-A" });
    const auxP2Bw = auxWorkspace.getHostBrowserWindow(detP2.auxWindowId);
    await until(
      () => auxP2Bw.webContents.executeJavaScript(`document.querySelector('.port-forward-indicator__badge')?.textContent === "2"`).catch(() => false),
      8000,
      "fresh Aux-P2 also displays port-forward indicator with badge 2",
    );
    syntheticPortStatus = { ok: true, result: { exports: [], imports: [] } };
    await aux1Bw.webContents.executeJavaScript(`window.dispatchEvent(new Event("focus"));`);
    await auxP2Bw.webContents.executeJavaScript(`window.dispatchEvent(new Event("focus"));`);
    await until(
      () => aux1Bw.webContents.executeJavaScript(`document.querySelector('.port-forward-indicator') === null`).catch(() => false),
      5000,
      "Aux-1 indicator hides again when forwards drop to 0",
    );
    await until(
      () => auxP2Bw.webContents.executeJavaScript(`document.querySelector('.port-forward-indicator') === null`).catch(() => false),
      5000,
      "Aux-P2 indicator hides again when forwards drop to 0",
    );

    console.log("PASS: aux-toolbar-zoom-close isolated real Electron E2E (6/6 full parity, port-forward indicator, zoom, new-tab, bookmarks & two-layer close/reclaim suites)");
    clearTimeout(hardTimeout);
    auxWorkspace.destroyAll();
    browserView.destroyAll();
    if (mainWin && !mainWin.isDestroyed()) mainWin.destroy();
    await srv?.close?.();
    app.exit(0);
  } catch (err) {
    console.error("FAIL:", err);
    clearTimeout(hardTimeout);
    try { auxWorkspace.destroyAll(); } catch {}
    try { browserView.destroyAll(); } catch {}
    try { if (mainWin && !mainWin.isDestroyed()) mainWin.destroy(); } catch {}
    try { await srv?.close?.(); } catch {}
    app.exit(1);
  }
});

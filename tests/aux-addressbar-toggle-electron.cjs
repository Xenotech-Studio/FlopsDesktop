/**
 * Independent Real Electron Regression Test:
 * Auxiliary Workspace Window active-tab address-bar toggle + native WebContentsView bounds sync.
 *
 * Non-intrusive guarantees:
 * - Isolated `--user-data-dir=/tmp/flops-probe-...` (never touches user profile or running app).
 * - `app.dock.hide()` on macOS + non-focusable, 0-opacity, mouse-passthrough aux windows
 *   (never steals focus, never grabs mouse, never flashes over user's screen).
 * - Bundles LIVE `AuxWorkspaceWindowRoot.jsx` + `CobrowserChromeShared.jsx` + real app CSS into
 *   the isolated temp profile dir and serves it on an ephemeral 127.0.0.1 port (never touches
 *   `dist/` or restarts any dev server).
 *
 * Usage:
 *   ./node_modules/.bin/electron --user-data-dir="/tmp/flops-probe-aux-addr-$(date +%s)-$$" tests/aux-addressbar-toggle-electron.cjs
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

if (process.platform === "darwin" && app.dock) {
  try {
    app.dock.hide();
  } catch {}
}

const ROOT = path.resolve(__dirname, "..");

// Non-intrusive BrowserWindow subclass for aux windows:
// keeps `isVisible() === true` so real WebContentsView mounts and lays out with real bounds,
// while staying invisible (`opacity: 0`), unfocusable, and mouse-transparent so it never steals
// focus or interferes with the user's desktop.
class NonIntrusiveAuxWindow extends BrowserWindow {
  constructor(opts = {}) {
    super({
      ...opts,
      focusable: false,
      skipTaskbar: true,
      opacity: 0,
    });
    try {
      this.setIgnoreMouseEvents(true);
    } catch {}
  }
  show() {
    try {
      super.showInactive();
    } catch {}
  }
  focus() {
    // intentionally no-op to never steal user focus
  }
}

const bvFile = path.join(ROOT, "main", "browserView.js");
const bvMod = new Module(bvFile, module);
bvMod.filename = bvFile;
bvMod.paths = Module._nodeModulePaths(path.dirname(bvFile));
bvMod._compile(
  fs.readFileSync(bvFile, "utf8") + "\nmodule.exports.__probe = { windows, convs };",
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

function buildLiveAuxShellBundle(tmpDir) {
  const entryPath = path.join(tmpDir, "aux-entry.jsx");
  const outDir = path.join(tmpDir, "aux-dist");
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(
    entryPath,
    [
      `import React from "react";`,
      `import { createRoot } from "react-dom/client";`,
      `import ${JSON.stringify(path.join(ROOT, "src", "app.css"))};`,
      `import ${JSON.stringify(path.join(ROOT, "src", "cowriter-desktop.css"))};`,
      `import ${JSON.stringify(path.join(ROOT, "src", "theme-desktop.css"))};`,
      `import AuxWorkspaceWindowRoot from ${JSON.stringify(path.join(ROOT, "src", "components", "AuxWorkspaceWindowRoot.jsx"))};`,
      `const rootEl = document.getElementById("root");`,
      `createRoot(rootEl).render(<AuxWorkspaceWindowRoot />);`,
    ].join("\n"),
    "utf8",
  );

  return new Promise((resolve, reject) => {
    const compiler = webpack({
      mode: "development",
      devtool: false,
      context: ROOT,
      entry: entryPath,
      output: {
        path: outDir,
        filename: "aux-bundle.js",
      },
      resolve: {
        extensions: [".js", ".jsx", ".mjs", ".json"],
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
                  ["@babel/preset-react", { runtime: "classic" }],
                ],
              },
            },
          },
          {
            test: /\.css$/,
            use: ["style-loader", "css-loader"],
          },
          {
            test: /\.(png|jpe?g|gif|svg|woff2?|ttf|eot)$/i,
            type: "asset/inline",
          },
        ],
      },
    });
    compiler.run((err, stats) => {
      compiler.close(() => {});
      if (err) return reject(err);
      if (stats.hasErrors()) {
        return reject(new Error(stats.toString({ colors: false, errors: true })));
      }
      resolve(path.join(outDir, "aux-bundle.js"));
    });
  });
}

function startAuxShellServer(bundlePath) {
  const bundleJs = fs.readFileSync(bundlePath, "utf8");
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8" /></head><body><div id="root"></div><script src="/aux-bundle.js"></script></body></html>`;
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      if (u.pathname === "/aux-bundle.js") {
        res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
        res.end(bundleJs);
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
    });
    srv.listen(0, "127.0.0.1", () => {
      resolve({
        origin: `http://127.0.0.1:${srv.address().port}`,
        close: () => new Promise((r) => srv.close(r)),
      });
    });
  });
}

function startFixtureServer() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      const tag = u.searchParams.get("tag") || "default";
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
<html>
<head><title>Page-${tag}</title></head>
<body>
  <input id="inp" value="" />
  <script>
    window.__tag = ${JSON.stringify(tag)};
    window.__heap = { id: "heap-" + window.__tag + "-" + Math.random().toString(36).slice(2) };
  </script>
</body>
</html>`);
    });
    srv.listen(0, "127.0.0.1", () => {
      resolve({
        baseUrl: `http://127.0.0.1:${srv.address().port}`,
        close: () => new Promise((r) => srv.close(r)),
      });
    });
  });
}

const hardTimeout = setTimeout(() => {
  console.error("aux-addressbar-toggle Electron regression timed out");
  app.exit(2);
}, 75000);
hardTimeout.unref();

app.whenReady().then(async () => {
  let shellSrv = null;
  let fixtureSrv = null;
  let mainWin = null;
  try {
    const [bundlePath, fixture] = await Promise.all([
      buildLiveAuxShellBundle(profile),
      startFixtureServer(),
    ]);
    fixtureSrv = fixture;
    shellSrv = await startAuxShellServer(bundlePath);

    ipcMain.handle("app:getVersion", () => app.getVersion());
    ipcMain.on("localSettings:hydrate", (e) => {
      e.returnValue = {};
    });
    ipcMain.on("native-scroll:available", (e) => {
      e.returnValue = false;
    });
    ipcMain.on("scroll-perf:available", (e) => {
      e.returnValue = false;
    });
    ipcMain.on("browser:presentation-diagnostics-available", (e) => {
      e.returnValue = false;
    });

    mainWin = new BrowserWindow({
      x: 40,
      y: 40,
      width: 920,
      height: 640,
      show: false,
      focusable: false,
      webPreferences: {
        preload: path.join(ROOT, "bridge", "preload.js"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    await mainWin.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent("<!doctype html><html><body>Main Fixture</body></html>")}`);

    browserView.configure({ getMainWindow: () => mainWin, app, appRoot: ROOT });
    browserView.registerIpcHandlers(ipcMain);

    const auxMgr = createAuxWorkspaceManager();
    auxMgr.configure({
      app,
      BrowserWindow: NonIntrusiveAuxWindow,
      screen,
      ipcMain,
      nativeTheme,
      getMainWindow: () => mainWin,
      ensureMainWindow: () => mainWin,
      browserView,
      appRoot: ROOT,
      devServerOrigin: shellSrv.origin,
      effectiveAppearanceIsDark: () => false,
    });
    auxMgr.registerIpcHandlers(ipcMain);

    await mainWin.webContents.executeJavaScript(
      `window.flopsCore.auxWorkspace.setConversationTitles({ "conv-A": "对话 A", "conv-B": "对话 B" })`,
    );
    await mainWin.webContents.executeJavaScript(
      `window.flopsCore.auxWorkspace.syncConversation("conv-A")`,
    );

    async function createLiveTab(convId, tag) {
      const ctx = { origin: "user", conversationId: convId };
      await browserView.execCommand("view.setBounds", { x: 20, y: 80, width: 680, height: 480, radius: 0 }, ctx);
      await browserView.execCommand("view.setVisible", { visible: convId === "conv-A", owner: "e2e" }, ctx);
      const created = await browserView.execCommand("tab.new", { url: `${fixtureSrv.baseUrl}/page?tag=${tag}` }, ctx);
      const win = bvProbe.windows.get(created.id);
      await win._bootstrap;
      await until(
        () => win.view.webContents.getURL().includes(`tag=${tag}`) && !win.view.webContents.isLoading(),
        10000,
        `load ${tag}`,
      );
      const heap = await win.view.webContents.executeJavaScript(`(() => {
        document.getElementById("inp").value = "draft-" + window.__tag;
        return window.__heap;
      })()`);
      let navCount = 0;
      const bump = () => {
        navCount += 1;
      };
      win.view.webContents.on("did-start-navigation", bump);
      win.view.webContents.on("did-navigate", bump);
      return {
        win,
        wcId: win.view.webContents.id,
        heap,
        tag,
        convId,
        getNavCount: () => navCount,
      };
    }

    const tabA1 = await createLiveTab("conv-A", "a1");
    const tabA2 = await createLiveTab("conv-A", "a2");
    const tabB1 = await createLiveTab("conv-B", "b1");

    // 1. Detach tabA1 into new aux window, then dock tabA2 and tabB1 into the same aux window
    const detA1 = await mainWin.webContents.executeJavaScript(
      `window.flopsCore.auxWorkspace.detachItem({ kind: "cobrowser", itemId: ${JSON.stringify(tabA1.win.id)}, ownerConversationId: "conv-A", activateWindow: false })`,
    );
    assert.equal(detA1.ok, true);
    const auxId = detA1.auxWindowId;
    const auxBw = auxMgr.getHostBrowserWindow(auxId);

    const detA2 = await mainWin.webContents.executeJavaScript(
      `window.flopsCore.auxWorkspace.detachItem({ kind: "cobrowser", itemId: ${JSON.stringify(tabA2.win.id)}, ownerConversationId: "conv-A", targetAuxWindowId: ${JSON.stringify(auxId)}, activateWindow: false })`,
    );
    assert.equal(detA2.ok, true);

    const detB1 = await mainWin.webContents.executeJavaScript(
      `window.flopsCore.auxWorkspace.detachItem({ kind: "cobrowser", itemId: ${JSON.stringify(tabB1.win.id)}, ownerConversationId: "conv-B", targetAuxWindowId: ${JSON.stringify(auxId)}, activateWindow: false })`,
    );
    assert.equal(detB1.ok, true);

    // Ensure conv-A / tabA1 is active in aux
    await auxBw.webContents.executeJavaScript(`window.flopsAuxWindow.syncConversation("conv-A")`).catch(() => {});
    await until(
      () =>
        auxBw.webContents.executeJavaScript(`(() => {
          const toolbar = document.getElementById("browser-toolbar");
          const tab = document.querySelector('[data-item-key="cobrowser:${tabA1.win.id}"]');
          const vp = document.getElementById("viewport");
          if (!toolbar || !tab || !vp) return false;
          return vp.getBoundingClientRect().height > 100;
        })()`),
      12000,
      "live AuxWorkspaceWindowRoot mounted with toolbar & viewport",
    );

    // Ensure tabA1 is the active tab
    const initActive = await auxBw.webContents.executeJavaScript(
      `document.querySelector(".cobrowser-bar .browser-tab.is-active")?.getAttribute("data-item-key") || ""`,
    );
    if (initActive !== `cobrowser:${tabA1.win.id}`) {
      await auxBw.webContents.executeJavaScript(
        `document.querySelector('[data-item-key="cobrowser:${tabA1.win.id}"]').click()`,
      );
      await until(
        () =>
          auxBw.webContents.executeJavaScript(
            `document.querySelector('[data-item-key="cobrowser:${tabA1.win.id}"]')?.classList.contains("is-active")`,
          ),
        5000,
        "tabA1 active",
      );
    }

    const readGeometry = async (tab) => {
      const domGeo = await auxBw.webContents.executeJavaScript(`(() => {
        const toolbar = document.getElementById("browser-toolbar");
        const vp = document.getElementById("viewport").getBoundingClientRect();
        return {
          hasToolbar: Boolean(toolbar),
          toolbarHeight: toolbar ? Math.round(toolbar.getBoundingClientRect().height) : 0,
          vp: { x: Math.round(vp.left), y: Math.round(vp.top), width: Math.round(vp.width), height: Math.round(vp.height) },
        };
      })()`);
      const viewBounds = tab.win.view.getBounds();
      return { ...domGeo, viewBounds };
    };

    const geoShown = await until(async () => {
      const g = await readGeometry(tabA1);
      if (g.hasToolbar && Math.abs(g.viewBounds.y - g.vp.y) <= 2 && Math.abs(g.viewBounds.height - g.vp.height) <= 2) {
        return g;
      }
      return null;
    }, 8000, "initial native view bounds synced with visible toolbar");

    assert.ok(geoShown.toolbarHeight >= 36, `expected real toolbar height >= 36px, got ${geoShown.toolbarHeight}`);

    // 2. Left-click active tab A1 -> hides address bar AND expands native WebContentsView upward!
    await auxBw.webContents.executeJavaScript(
      `document.querySelector('[data-item-key="cobrowser:${tabA1.win.id}"] .browser-tab-label').dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0 }))`,
    );

    const geoHidden = await until(async () => {
      const g = await readGeometry(tabA1);
      if (!g.hasToolbar && Math.abs(g.viewBounds.y - g.vp.y) <= 2 && Math.abs(g.viewBounds.height - g.vp.height) <= 2) {
        return g;
      }
      return null;
    }, 8000, "native view bounds expanded after hiding address bar");

    assert.ok(
      geoHidden.viewBounds.y < geoShown.viewBounds.y - 30,
      `native view y must move up when address bar hides: before=${geoShown.viewBounds.y}, after=${geoHidden.viewBounds.y}`,
    );
    assert.ok(
      geoHidden.viewBounds.height > geoShown.viewBounds.height + 30,
      `native view height must grow when address bar hides: before=${geoShown.viewBounds.height}, after=${geoHidden.viewBounds.height}`,
    );
    assert.equal(tabA1.getNavCount(), 0, "tabA1 must NOT reload when address bar toggles");
    assert.equal(tabA1.win.view.webContents.id, tabA1.wcId, "tabA1 WebContents identity preserved");
    const a1LiveState = await tabA1.win.view.webContents.executeJavaScript(
      `({ draft: document.getElementById("inp").value, heapId: window.__heap.id })`,
    );
    assert.equal(a1LiveState.draft, "draft-a1");
    assert.equal(a1LiveState.heapId, tabA1.heap.id);

    // 3. Click inactive tab A2 -> switches tab ONLY, address bar stays hidden, native view bounds stay expanded!
    await auxBw.webContents.executeJavaScript(
      `document.querySelector('[data-item-key="cobrowser:${tabA2.win.id}"]').dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0 }))`,
    );
    const geoA2Hidden = await until(async () => {
      const activeKey = await auxBw.webContents.executeJavaScript(
        `document.querySelector(".cobrowser-bar .browser-tab.is-active")?.getAttribute("data-item-key")`,
      );
      if (activeKey !== `cobrowser:${tabA2.win.id}`) return null;
      const g = await readGeometry(tabA2);
      if (!g.hasToolbar && Math.abs(g.viewBounds.y - g.vp.y) <= 2 && Math.abs(g.viewBounds.height - g.vp.height) <= 2) {
        return g;
      }
      return null;
    }, 8000, "switching to inactive tabA2 keeps address bar hidden & syncs tabA2 bounds");
    assert.equal(geoA2Hidden.hasToolbar, false);
    assert.equal(tabA2.getNavCount(), 0);

    // 4. Anti-misclick checks on active tab A2 while hidden: middle-click, right-click, modifier-click, drag reorder + trailing click
    await auxBw.webContents.executeJavaScript(`(() => {
      const tabA2 = document.querySelector('[data-item-key="cobrowser:${tabA2.win.id}"]');
      const tabA1 = document.querySelector('[data-item-key="cobrowser:${tabA1.win.id}"]');
      tabA2.dispatchEvent(new MouseEvent("auxclick", { bubbles: true, button: 1 }));
      tabA2.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 1 }));
      tabA2.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 2 }));
      tabA2.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, button: 2 }));
      tabA2.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0, metaKey: true }));

      const ds = new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer: new DataTransfer() });
      tabA2.dispatchEvent(ds);
      const drop = new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: new DataTransfer() });
      tabA1.dispatchEvent(drop);
      const de = new DragEvent("dragend", { bubbles: true, cancelable: true, dataTransfer: new DataTransfer() });
      tabA2.dispatchEvent(de);
      // Spurious trailing click right after dragend must be suppressed
      tabA2.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0 }));
    })()`);
    await wait(120);
    const stillHiddenAfterMisclicks = await auxBw.webContents.executeJavaScript(
      `document.getElementById("browser-toolbar") === null`,
    );
    assert.equal(stillHiddenAfterMisclicks, true, "middle/right/modifier/drag must NOT toggle address bar");

    // 5. Multi-conversation switch (#conv-tabs): switch to conv-B while hidden -> toolbar stays hidden, tabB1 bounds expanded, ownership intact
    await auxBw.webContents.executeJavaScript(
      `document.querySelector('[data-conversation-id="conv-B"]').dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0 }))`,
    );
    const geoB1Hidden = await until(async () => {
      const hasB1 = await auxBw.webContents.executeJavaScript(
        `Boolean(document.querySelector('[data-item-key="cobrowser:${tabB1.win.id}"].is-active'))`,
      );
      if (!hasB1) return null;
      const g = await readGeometry(tabB1);
      if (!g.hasToolbar && Math.abs(g.viewBounds.y - g.vp.y) <= 2 && Math.abs(g.viewBounds.height - g.vp.height) <= 2) {
        return g;
      }
      return null;
    }, 8000, "conv-B active with hidden address bar & synced tabB1 bounds");
    assert.equal(geoB1Hidden.hasToolbar, false);
    assert.equal(tabB1.getNavCount(), 0);
    const b1State = await tabB1.win.view.webContents.executeJavaScript(
      `({ draft: document.getElementById("inp").value, heapId: window.__heap.id })`,
    );
    assert.equal(b1State.draft, "draft-b1");
    assert.equal(b1State.heapId, tabB1.heap.id);

    // 6. Wait past drag cooldown, left-click active tabB1 -> restores address bar & shrinks native view bounds back
    await wait(260);
    await auxBw.webContents.executeJavaScript(
      `document.querySelector('[data-item-key="cobrowser:${tabB1.win.id}"]').dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0 }))`,
    );
    const geoB1Shown = await until(async () => {
      const g = await readGeometry(tabB1);
      if (g.hasToolbar && Math.abs(g.viewBounds.y - g.vp.y) <= 2 && Math.abs(g.viewBounds.height - g.vp.height) <= 2) {
        return g;
      }
      return null;
    }, 8000, "active tabB1 click restored toolbar & shrunk native bounds");
    assert.ok(
      geoB1Shown.viewBounds.y > geoB1Hidden.viewBounds.y + 30,
      `native view y must move down when address bar reappears: hidden=${geoB1Hidden.viewBounds.y}, shown=${geoB1Shown.viewBounds.y}`,
    );
    assert.equal(tabB1.getNavCount(), 0);

    // 7. Right-click reclaim inside active tabB1 -> reclaims tabB1 to main without toggling address bar or reloading
    await auxBw.webContents.executeJavaScript(
      `document.querySelector('[data-item-key="cobrowser:${tabB1.win.id}"]').dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }))`,
    );
    await until(
      () => auxBw.webContents.executeJavaScript(`Boolean(document.querySelector('[data-action="reclaim-item"]'))`).catch(() => false),
      4000,
      "tabB1 context menu opened",
    );
    await auxBw.webContents.executeJavaScript(
      `document.querySelector('[data-action="reclaim-item"]').click()`,
    );
    await until(
      async () => {
        const gState = await mainWin.webContents.executeJavaScript(`window.flopsCore.auxWorkspace.getState()`);
        return gState?.ok && !gState.state.placements[`cobrowser:${tabB1.win.id}`];
      },
      8000,
      "tabB1 reclaimed to main window",
    );
    const toolbarStillVisibleAfterReclaim = await auxBw.webContents.executeJavaScript(
      `Boolean(document.getElementById("browser-toolbar"))`,
    );
    assert.equal(toolbarStillVisibleAfterReclaim, true, "reclaim action must NOT toggle address bar");
    assert.equal(tabB1.getNavCount(), 0, "tabB1 must NOT reload on reclaim");
    assert.equal(tabB1.win.view.webContents.id, tabB1.wcId);

    // Verify ownership unchanged for all tabs
    const finalGlobal = await mainWin.webContents.executeJavaScript(`window.flopsCore.auxWorkspace.getState()`);
    assert.equal(finalGlobal.state.placements[`cobrowser:${tabA1.win.id}`]?.ownerConversationId, "conv-A");
    assert.equal(finalGlobal.state.placements[`cobrowser:${tabA2.win.id}`]?.ownerConversationId, "conv-A");

    console.log("PASS: aux-addressbar-toggle-electron (all assertions passed)");
    try {
      auxBw.destroy();
    } catch {}
    try {
      mainWin.destroy();
    } catch {}
    await shellSrv.close();
    await fixtureSrv.close();
    app.exit(0);
  } catch (err) {
    console.error("FAIL: aux-addressbar-toggle-electron:", err);
    try {
      if (mainWin && !mainWin.isDestroyed()) mainWin.destroy();
    } catch {}
    try {
      if (shellSrv) await shellSrv.close();
    } catch {}
    try {
      if (fixtureSrv) await fixtureSrv.close();
    } catch {}
    app.exit(1);
  }
});

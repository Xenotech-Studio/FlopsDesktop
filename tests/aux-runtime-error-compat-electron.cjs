/**
 * Isolated Real Electron Regression Test for Mixed-Version (Old Main + New Preload + New Renderer)
 * and Full-Version Aux Window Runtime Stability.
 *
 * Specifically catches:
 *  - `unhandledrejection`
 *  - `uncaught` window `error` events
 *  - `console.error`
 *  - webpack-dev-server error overlay (`#webpack-dev-server-client-overlay`)
 *
 * Scenarios:
 *  1. Old main process (NO `aux:get-ports-status` / `aux:open-port-forward` / `aux:dismiss-chrome` /
 *     `aux:open-management-tab` / `aux:close-item` / `aux:close-conversation` handlers)
 *     + NEW `bridge/auxWorkspacePreload.js` + NEW `AuxWorkspaceWindowRoot.jsx`
 *     (reproduces hot-reloading renderer + new aux window preload inside an older running `yarn dev`!)
 *  2. Old main process + minimal old preload + NEW `AuxWorkspaceWindowRoot.jsx`
 *  3. Full new main + new preload + new renderer (verifies conditional port-forward indicator still works!)
 *
 * Isolation guarantees:
 *  - Requires --user-data-dir=/tmp/flops-probe-... (never deleted)
 *  - app.dock.hide(), focusable: false, opacity: 0, ignoreMouseEvents: true
 *  - Local 127.0.0.1 synthetic server only; never touches user's running dev app or webpages
 */
"use strict";

const { app, BrowserWindow, screen, ipcMain, nativeTheme } = require("electron");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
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
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function buildAuxBundle(tmpDir) {
  const outDir = path.join(tmpDir, "dist-compat");
  fs.mkdirSync(outDir, { recursive: true });
  const entry = path.join(tmpDir, "aux-compat-entry.jsx");
  fs.writeFileSync(
    entry,
    [
      `import React from "react";`,
      `import { createRoot } from "react-dom/client";`,
      `import ${JSON.stringify(path.join(ROOT, "src", "app.css"))};`,
      `import ${JSON.stringify(path.join(ROOT, "src", "cowriter-desktop.css"))};`,
      `import ${JSON.stringify(path.join(ROOT, "src", "theme-desktop.css"))};`,
      `import AuxWorkspaceWindowRoot from ${JSON.stringify(path.join(ROOT, "src", "components", "AuxWorkspaceWindowRoot.jsx"))};`,
      `window.__runtimeErrors = [];`,
      `window.addEventListener("error", (ev) => { window.__runtimeErrors.push({ type: "error", message: String(ev.error?.stack || ev.message || ev) }); });`,
      `window.addEventListener("unhandledrejection", (ev) => { window.__runtimeErrors.push({ type: "unhandledrejection", message: String(ev.reason?.stack || ev.reason || ev) }); });`,
      `createRoot(document.getElementById("root")).render(<AuxWorkspaceWindowRoot />);`,
    ].join("\n"),
    "utf8",
  );
  return new Promise((resolve, reject) => {
    webpack(
      {
        mode: "development",
        context: ROOT,
        devtool: false,
        entry: { aux: entry },
        output: { path: outDir, filename: "[name].bundle.js" },
        resolve: {
          extensions: [".js", ".jsx", ".mjs", ".json"],
          modules: [path.join(ROOT, "node_modules"), "node_modules"],
          alias: {
            "@flops/overlay-events": path.join(ROOT, "src", "flowtask-core", "ui", "overlay", "overlayEvents.js"),
            "@": path.join(ROOT, "src"),
          },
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
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    if (u.pathname === "/aux.bundle.js") {
      res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
      res.end(fs.readFileSync(path.join(outDir, "aux.bundle.js")));
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><head><meta charset="utf-8"></head><body><div id="root"></div><script src="/aux.bundle.js"></script></body></html>`);
  });
  return new Promise((resolve) => {
    srv.listen(0, "127.0.0.1", () => {
      resolve({
        baseUrl: `http://127.0.0.1:${srv.address().port}`,
        close: () => new Promise((r) => {
          try { srv.closeAllConnections?.(); } catch {}
          srv.close(() => r());
          setTimeout(r, 200).unref?.();
        }),
      });
    });
  });
}

const SAMPLE_AUX_STATE = {
  auxWindowId: "aux-compat-1",
  displayMode: "active",
  showConversationBar: true,
  matchesMainConversation: true,
  displayedConversationId: "conv-A",
  displayedConversationTitle: "对话 A",
  activeConversationId: "conv-A",
  activeItemKey: "cobrowser:w1",
  zoom: 1,
  proxyState: { mode: "direct", buttonEnabled: true },
  conversations: [
    { conversationId: "conv-A", title: "对话 A", itemCount: 1, active: true },
    { conversationId: "conv-B", title: "对话 B", itemCount: 1, active: false },
  ],
  items: [
    {
      itemKey: "cobrowser:w1",
      itemId: "w1",
      kind: "cobrowser",
      ownerConversationId: "conv-A",
      title: "Synthetic Page",
      url: "http://127.0.0.1:9/page",
      meta: { canGoBack: false, canGoForward: false, loading: false },
    },
  ],
};

async function runScenario({ label, baseUrl, preloadPath, expectPortBadge }) {
  const consoleErrors = [];
  const win = new BrowserWindow({
    x: 40,
    y: 40,
    width: 900,
    height: 640,
    show: false,
    focusable: false,
    skipTaskbar: true,
    opacity: 0,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  try { win.setIgnoreMouseEvents(true); } catch {}
  win.webContents.on("console-message", (_ev, level, message) => {
    if (level >= 3) consoleErrors.push(String(message));
  });

  await win.loadURL(`${baseUrl}/?auxId=aux-compat-1&platform=darwin&theme=light#/aux-workspace`);
  await wait(400);

  // Exercise actions that fail on an older main process (missing IPC handlers)
  await win.webContents.executeJavaScript(`(() => {
    const more = document.querySelector("button.cobrowser-more-btn");
    const pwd = document.querySelector('button[aria-label="密码与通行密钥管理"]');
    const closeBtn = document.querySelector('#inner-tabs .browser-tab-close');
    const convCloseBtn = document.querySelector('[data-close-conversation-id="conv-A"]');
    const pf = document.querySelector('.port-forward-indicator');
    window.__pfFound = Boolean(pf);
    window.__pfBadge = pf?.querySelector('.port-forward-indicator__badge')?.textContent || null;
    if (pf) pf.click();
    if (pwd) pwd.click();
    if (closeBtn) closeBtn.click();
    if (convCloseBtn) convCloseBtn.click();
    if (more) more.click();
    window.dispatchEvent(new Event("focus"));
  })()`);
  await wait(400);

  const diag = await win.webContents.executeJavaScript(`({
    runtimeErrors: window.__runtimeErrors || [],
    hasToolbar: Boolean(document.getElementById("browser-toolbar")),
    notice: document.getElementById("nav-notice")?.textContent || "",
    hasOverlay: Boolean(document.getElementById("webpack-dev-server-client-overlay")),
    pfFound: window.__pfFound,
    pfBadge: window.__pfBadge,
  })`);
  win.destroy();

  assert.deepEqual(diag.runtimeErrors, [], `${label}: unexpected runtime errors: ${JSON.stringify(diag.runtimeErrors)}`);
  assert.deepEqual(consoleErrors, [], `${label}: unexpected console.error: ${JSON.stringify(consoleErrors)}`);
  assert.equal(diag.hasOverlay, false, `${label}: webpack error overlay must NOT appear`);
  assert.equal(diag.hasToolbar, true, `${label}: toolbar must render cleanly (notice=${diag.notice})`);
  if (expectPortBadge) {
    assert.equal(diag.pfFound, true, `${label}: expected port-forward indicator visible`);
    assert.equal(diag.pfBadge, expectPortBadge, `${label}: expected badge=${expectPortBadge}`);
  }
  console.log(`PASS scenario: ${label}`);
}

app.whenReady().then(async () => {
  const hardTimeout = setTimeout(() => {
    console.error("FAIL: hard timeout exceeded (90s)");
    app.exit(1);
  }, 90000);
  let srv = null;
  try {
    const outDir = await buildAuxBundle(profile);
    srv = await startServer(outDir);

    // Scenario 1: OLD main (NO aux:get-ports-status, NO aux:open-port-forward, NO aux:open-management-tab,
    // NO aux:close-item, NO aux:close-conversation, NO aux:dismiss-chrome, NO aux:toggle-chrome)
    // + NEW bridge/auxWorkspacePreload.js + NEW AuxWorkspaceWindowRoot.jsx!
    ipcMain.handle("aux:ready", () => ({ ok: true, state: SAMPLE_AUX_STATE }));
    ipcMain.handle("aux:get-state", () => ({ ok: true, state: SAMPLE_AUX_STATE }));
    ipcMain.handle("aux:set-viewport-bounds", () => ({ ok: true }));
    ipcMain.handle("aux:update-drop-surfaces", () => ({ ok: true }));
    ipcMain.handle("browser:externalReferenceAction", () => ({ items: [] }));
    ipcMain.handle("browser:externalWaitAction", () => ({ items: [] }));
    ipcMain.handle("browser:iconAsset", () => null);
    ipcMain.handle("aux:list-bookmarks", () => ({ ok: true, bookmarks: [] }));
    ipcMain.handle("aux:get-proxy-state", () => ({ ok: true, state: { mode: "direct", buttonEnabled: true } }));
    ipcMain.handle("aux:get-zoom", () => ({ ok: true, zoom: 1 }));
    ipcMain.handle("aux:new-tab", () => ({ ok: true }));

    await runScenario({
      label: "old-main + new-preload + new-renderer",
      baseUrl: srv.baseUrl,
      preloadPath: path.join(ROOT, "bridge", "auxWorkspacePreload.js"),
      expectPortBadge: null,
    });

    // Scenario 2: OLD main + minimal OLD preload (no getPortsStatus/openPortForward/etc.)
    const oldPreloadPath = path.join(profile, "old-aux-preload.js");
    fs.writeFileSync(
      oldPreloadPath,
      `"use strict";
const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("flopsAuxWindow", {
  platform: process.platform,
  ready: () => ipcRenderer.invoke("aux:ready"),
  getState: () => ipcRenderer.invoke("aux:get-state"),
  setViewportBounds: (b) => ipcRenderer.invoke("aux:set-viewport-bounds", b),
  onState: () => () => {},
  onDragState: () => () => {},
  onThemeChanged: () => () => {},
  onMaximizedState: () => () => {},
  onExternalReferences: () => () => {},
  onExternalWaits: () => () => {},
});`,
      "utf8",
    );
    await runScenario({
      label: "old-main + old-preload + new-renderer",
      baseUrl: srv.baseUrl,
      preloadPath: oldPreloadPath,
      expectPortBadge: null,
    });

    // Scenario 3: FULL new main (including aux:get-ports-status + aux:open-port-forward) + new preload + new renderer
    ipcMain.handle("aux:get-ports-status", () => ({
      ok: true,
      result: { exports: [{ export: "ex-1", port: 5173 }], imports: [{ import: "im-1", local_port: 15173 }] },
    }));
    ipcMain.handle("aux:open-port-forward", () => ({ ok: true }));
    ipcMain.handle("aux:open-management-tab", () => ({ ok: true }));
    ipcMain.handle("aux:close-item", () => ({ ok: true, closed: true }));
    ipcMain.handle("aux:close-conversation", () => ({ ok: true }));
    ipcMain.handle("aux:toggle-chrome", () => ({ ok: true, visible: true }));
    ipcMain.handle("aux:dismiss-chrome", () => ({ ok: true }));

    await runScenario({
      label: "new-main + new-preload + new-renderer (port-forward badge=2)",
      baseUrl: srv.baseUrl,
      preloadPath: path.join(ROOT, "bridge", "auxWorkspacePreload.js"),
      expectPortBadge: "2",
    });

    console.log("PASS: aux-runtime-error-compat isolated real Electron E2E (3/3 scenarios, 0 uncaught/unhandledrejection/console.error)");
    clearTimeout(hardTimeout);
    await srv.close();
    app.exit(0);
  } catch (err) {
    console.error("FAIL:", err);
    clearTimeout(hardTimeout);
    try { await srv?.close?.(); } catch {}
    app.exit(1);
  }
});

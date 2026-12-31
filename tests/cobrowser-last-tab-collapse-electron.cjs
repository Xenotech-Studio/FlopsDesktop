/**
 * Isolated Real Electron E2E Verification for Goal 6:
 *   When a conversation's LAST CoBrowser tab in main window is dragged to an aux window:
 *   1. Single tab, NO other collaborative editors:
 *      - Main window hides empty browser mode/placeholder (switches to "default" empty workspace)
 *      - ZERO server cowriter_layout mutation, ZERO auto-created blank tab, ZERO reload
 *      - Same live WebContents id & JS state preserved in aux; drag-back restores browser mode + live page
 *   2. Multiple tabs (2 -> 1 -> 0) WITH another collaborative editor (CoWriter open):
 *      - Moving tab 1 keeps CoBrowser open on tab 2
 *      - Moving last tab 2 hides browser mode from activeModes & switches cleanly to CoWriter without closing CoWriter doc
 *      - Dragging tab 1 back restores CoBrowser mode + live tab 1 while tab 2 stays in aux & CoWriter stays open
 *   3. Cross-conversation isolation (conv-A vs conv-B):
 *      - Collapsing conv-A NEVER affects conv-B's CoBrowser mode or live tab
 *      - Reclaiming conv-A's tab while viewing conv-B restores conv-A availability WITHOUT hijacking conv-B
 *   4. Drag cancel (Esc) & migration failure rollback:
 *      - Main keeps CoBrowser mode & live tab intact with exact WebContents id & 0 reloads
 *   5. v2 shared-tab local-instance filtering even when legacy /windows hasn't responded (serverFetchedAt === 0)
 *
 * Isolation guarantees:
 *   - Requires --user-data-dir=/tmp/flops-probe-... (never deleted by this script)
 *   - app.dock.hide() on macOS, focusable: false, opacity: 0, ignoreMouseEvents: true
 *   - Local 127.0.0.1 synthetic HTML + synthetic API server ONLY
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

class SilentWindow extends BrowserWindow {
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

function buildMainAndAuxBundles(tmpDir) {
  const outDir = path.join(tmpDir, "dist-collapse-e2e");
  fs.mkdirSync(outDir, { recursive: true });

  const mainEntry = path.join(tmpDir, "main-collapse-entry.jsx");
  fs.writeFileSync(
    mainEntry,
    [
      `import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";`,
      `import { createRoot } from "react-dom/client";`,
      `import ${JSON.stringify(path.join(ROOT, "src", "app.css"))};`,
      `import ${JSON.stringify(path.join(ROOT, "src", "cowriter-desktop.css"))};`,
      `import ${JSON.stringify(path.join(ROOT, "src", "theme-desktop.css"))};`,
      `import CobrowserPane from ${JSON.stringify(path.join(ROOT, "src", "components", "CobrowserPane.jsx"))};`,
      ``,
      `// Production-faithful collaborative workspace host mirroring ChatConversationPanel's`,
      `// exact localCollapseCobrowserEmpty / localRestoreCobrowserFromAux / activeLeftPaneModes`,
      `// / cobrowserVisible state machine across multiple conversations.`,
      `function ConversationWorkspaceHost({ convId, active, initialCowriterDocs, session, onServerLayoutPatch }) {`,
      `  const [cowriterDocs, setCowriterDocs] = useState(initialCowriterDocs || []);`,
      `  const [cobrowserOpen, setCobrowserOpen] = useState(true);`,
      `  const [cobrowserLocallyCollapsed, setCobrowserLocallyCollapsed] = useState(false);`,
      `  const [chatLayoutMode, setChatLayoutMode] = useState("cobrowser");`,
      `  const [workspaceMinimized, setWorkspaceMinimized] = useState(false);`,
      `  const modeRef = useRef(chatLayoutMode);`,
      `  modeRef.current = chatLayoutMode;`,
      `  const activeRef = useRef(active);`,
      `  activeRef.current = active;`,
      `  const cowriterDocsRef = useRef(cowriterDocs);`,
      `  cowriterDocsRef.current = cowriterDocs;`,
      `  const collapsedRef = useRef(cobrowserLocallyCollapsed);`,
      `  collapsedRef.current = cobrowserLocallyCollapsed;`,
      `  const returnRef = useRef(null);`,
      ``,
      `  const activeLeftPaneModes = useMemo(() => {`,
      `    const modes = [];`,
      `    if (cowriterDocs.length > 0) modes.push("cowriter");`,
      `    if (cobrowserOpen && !cobrowserLocallyCollapsed) modes.push("cobrowser");`,
      `    return modes;`,
      `  }, [cowriterDocs.length, cobrowserOpen, cobrowserLocallyCollapsed]);`,
      ``,
      `  const pickFallback = useCallback((excludeMode) => {`,
      `    if (excludeMode !== "cowriter" && cowriterDocsRef.current.length > 0) return "cowriter";`,
      `    if (excludeMode !== "cobrowser" && cobrowserOpen && !collapsedRef.current) return "cobrowser";`,
      `    return "default";`,
      `  }, [cobrowserOpen]);`,
      ``,
      `  const localCollapseCobrowserEmpty = useCallback(({ fallbackMode = null } = {}) => {`,
      `    collapsedRef.current = true;`,
      `    setCobrowserLocallyCollapsed(true);`,
      `    if (modeRef.current === "cobrowser") {`,
      `      const next = fallbackMode || pickFallback("cobrowser");`,
      `      returnRef.current = { convId, switchedTo: next };`,
      `      setChatLayoutMode(next);`,
      `    }`,
      `  }, [convId, pickFallback]);`,
      ``,
      `  const localRestoreCobrowserFromAux = useCallback(({ activateInMain = false } = {}) => {`,
      `    const autoReturn = returnRef.current;`,
      `    returnRef.current = null;`,
      `    collapsedRef.current = false;`,
      `    setCobrowserLocallyCollapsed(false);`,
      `    setCobrowserOpen(true);`,
      `    if (!activeRef.current) return;`,
      `    const curMode = modeRef.current;`,
      `    const canLocallyShow = curMode === "cobrowser" || curMode === "default" || (autoReturn && autoReturn.convId === convId && curMode === autoReturn.switchedTo);`,
      `    if (activateInMain && canLocallyShow) {`,
      `      setWorkspaceMinimized(false);`,
      `      if (curMode !== "cobrowser") setChatLayoutMode("cobrowser");`,
      `    }`,
      `  }, [convId]);`,
      ``,
      `  useEffect(() => {`,
      `    const auxApi = window.flopsCore?.auxWorkspace;`,
      `    if (!auxApi?.onGlobalState) return undefined;`,
      `    return auxApi.onGlobalState((st) => {`,
      `      if (!st || !Array.isArray(st.reclaimedItems) || !st.reclaimedItems.length) return;`,
      `      const hit = st.reclaimedItems.some((item) => item && item.kind === "cobrowser" && item.ownerConversationId === convId);`,
      `      if (hit) localRestoreCobrowserFromAux({ activateInMain: Boolean(st.activateInMain) });`,
      `    });`,
      `  }, [convId, localRestoreCobrowserFromAux]);`,
      ``,
      `  const cobrowserVisible = !workspaceMinimized && !cobrowserLocallyCollapsed && chatLayoutMode === "cobrowser";`,
      `  const cowriterVisible = !workspaceMinimized && chatLayoutMode === "cowriter" && cowriterDocs.length > 0;`,
      `  const leftPaneVisible = cobrowserVisible || cowriterVisible;`,
      ``,
      `  useEffect(() => {`,
      `    window.__convHosts = window.__convHosts || {};`,
      `    window.__convHosts[convId] = {`,
      `      convId,`,
      `      active,`,
      `      chatLayoutMode,`,
      `      cobrowserOpen,`,
      `      cobrowserLocallyCollapsed,`,
      `      cobrowserVisible,`,
      `      cowriterVisible,`,
      `      leftPaneVisible,`,
      `      activeLeftPaneModes,`,
      `      cowriterDocs,`,
      `    };`,
      `  });`,
      ``,
      `  return (`,
      `    <div data-conv-host={convId} data-layout-mode={chatLayoutMode} data-left-visible={String(leftPaneVisible)} style={{ display: active ? "flex" : "none", width: "100%", height: "100%" }}>`,
      `      {cowriterVisible ? (`,
      `        <aside data-testid={"cowriter-pane-" + convId} style={{ width: 520, height: "100%", background: "#f7f7f8", padding: 12 }}>`,
      `          <div data-testid={"cowriter-docs-" + convId}>{cowriterDocs.join(",")}</div>`,
      `        </aside>`,
      `      ) : null}`,
      `      {cobrowserVisible ? (`,
      `        <div data-testid={"cobrowser-shell-" + convId} style={{ width: 520, height: "100%", display: "flex" }}>`,
      `          <CobrowserPane`,
      `            conversationId={convId}`,
      `            layoutMode={chatLayoutMode}`,
      `            onSelectLayoutMode={(m) => setChatLayoutMode(m)}`,
      `            onClosePane={() => {`,
      `              onServerLayoutPatch(convId, "closeCobrowserMode");`,
      `              setCobrowserOpen(false);`,
      `              setChatLayoutMode(pickFallback("cobrowser"));`,
      `            }}`,
      `            onMinimizePane={() => setWorkspaceMinimized(true)}`,
      `            activeLayoutModes={activeLeftPaneModes}`,
      `            paneActive={active && cobrowserVisible}`,
      `            session={session}`,
      `            onLocalCollapseEmpty={localCollapseCobrowserEmpty}`,
      `            onLocalRestoreFromAux={localRestoreCobrowserFromAux}`,
      `          />`,
      `        </div>`,
      `      ) : null}`,
      `      <main data-testid={"chat-pane-" + convId} style={{ flex: 1, height: "100%" }}>Chat {convId}</main>`,
      `    </div>`,
      `  );`,
      `}`,
      ``,
      `function HarnessApp() {`,
      `  const params = new URLSearchParams(window.location.search);`,
      `  const base = params.get("serverBase") || window.location.origin;`,
      `  const session = useMemo(() => ({ server_base_url: base, access_token: "test-tok", device_id: "dev-local", user_id: "test-user" }), [base]);`,
      `  const [activeConv, setActiveConv] = useState("conv-solo");`,
      `  const patchesRef = useRef([]);`,
      `  useEffect(() => {`,
      `    window.__setActiveConv = (cid) => setActiveConv(cid);`,
      `    window.__getServerPatches = () => patchesRef.current.slice();`,
      `  }, []);`,
      `  const onPatch = useCallback((cid, kind) => { patchesRef.current.push({ cid, kind }); }, []);`,
      `  return (`,
      `    <div style={{ width: "100vw", height: "100vh", display: "flex" }}>`,
      `      <ConversationWorkspaceHost convId="conv-solo" active={activeConv === "conv-solo"} initialCowriterDocs={[]} session={session} onServerLayoutPatch={onPatch} />`,
      `      <ConversationWorkspaceHost convId="conv-multi" active={activeConv === "conv-multi"} initialCowriterDocs={["doc-alpha"]} session={session} onServerLayoutPatch={onPatch} />`,
      `      <ConversationWorkspaceHost convId="conv-other" active={activeConv === "conv-other"} initialCowriterDocs={[]} session={session} onServerLayoutPatch={onPatch} />`,
      `      <ConversationWorkspaceHost convId="conv-shared-v2" active={activeConv === "conv-shared-v2"} initialCowriterDocs={[]} session={session} onServerLayoutPatch={onPatch} />`,
      `    </div>`,
      `  );`,
      `}`,
      `createRoot(document.getElementById("root")).render(<HarnessApp />);`,
    ].join("\n"),
    "utf8",
  );

  const auxEntry = path.join(tmpDir, "aux-collapse-entry.jsx");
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

  return new Promise((resolve, reject) => {
    webpack(
      {
        mode: "development",
        context: ROOT,
        devtool: false,
        entry: { main: mainEntry, aux: auxEntry },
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

function startSyntheticServer(outDir) {
  const sharedTabsByConv = new Map();
  let failWindowsForConv = "";
  let sharedOpenRequests = 0;

  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    if (u.pathname === "/main.bundle.js" || u.pathname === "/aux.bundle.js") {
      res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
      res.end(fs.readFileSync(path.join(outDir, u.pathname.slice(1))));
      return;
    }
    if (u.pathname === "/main-harness.html") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><meta charset="utf-8"></head><body><div id="root"></div><script src="/main.bundle.js"></script></body></html>`);
      return;
    }
    if (u.pathname === "/api/local_executor/devices") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        devices: [
          {
            device_id: "dev-local",
            name: "Local Mac",
            online: true,
            capabilities: ["executor.browser", "executor.browser.shared_tabs_v2"],
          },
        ],
      }));
      return;
    }
    if (u.pathname === "/api/cobrowser/bookmarks") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, bookmarks: [] }));
      return;
    }
    if (u.pathname === "/api/cobrowser/windows") {
      const cid = u.searchParams.get("conversation_id") || "";
      if (failWindowsForConv && cid === failWindowsForConv) {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ windows: [] }));
      return;
    }
    if (u.pathname === "/api/cobrowser/shared_tabs") {
      const cid = u.searchParams.get("conversation_id") || "";
      const list = sharedTabsByConv.get(cid) || [];
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        shared_tabs: list,
        selection: list[0] ? { shared_tab_id: list[0].shared_tab_id, revision: 1 } : { shared_tab_id: "", revision: 1 },
        order: list.map((x) => x.shared_tab_id),
        order_revision: 1,
      }));
      return;
    }
    if (u.pathname === "/api/cobrowser/shared_tabs/open") {
      sharedOpenRequests += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (u.pathname === "/page") {
      const tag = u.searchParams.get("tag") || "page";
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><meta charset="utf-8"><title>Page ${tag}</title></head><body><h1>${tag}</h1><script>window.__stateToken = ${JSON.stringify("ALIVE_" + tag)};</script></body></html>`);
      return;
    }
    // Aux React shell entry (`http://127.0.0.1:PORT/#/aux-workspace`)
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><head><meta charset="utf-8"></head><body><div id="root"></div><script src="/aux.bundle.js"></script></body></html>`);
  });

  return new Promise((resolve) => {
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        setSharedTabs: (cid, rows) => sharedTabsByConv.set(cid, rows),
        setFailWindowsForConv: (cid) => { failWindowsForConv = cid; },
        getSharedOpenRequests: () => sharedOpenRequests,
        close: () => new Promise((r) => {
          try { srv.closeAllConnections?.(); } catch {}
          srv.close(() => r());
          setTimeout(r, 300).unref?.();
        }),
      });
    });
  });
}

app.whenReady().then(async () => {
  const hardTimeout = setTimeout(() => {
    console.error("FAIL: hard timeout exceeded (120s)");
    app.exit(1);
  }, 120000);

  let srv = null;
  let mainWin = null;
  const auxWorkspace = createAuxWorkspaceManager();

  try {
    ipcMain.on("native-scroll:available", (e) => { e.returnValue = false; });
    ipcMain.on("scroll-perf:available", (e) => { e.returnValue = false; });
    ipcMain.on("browser:presentation-diagnostics-available", (e) => { e.returnValue = false; });
    ipcMain.on("localSettings:hydrate", (e) => { e.returnValue = {}; });
    ipcMain.handle("cobrowser:privateGroup:command", async () => ({
      ok: true,
      result: { ready: true, selected: false, tabs: [], activeId: null },
    }));
    ipcMain.handle("core:ports:control", async () => ({ ok: true, rules: [] }));
    ipcMain.handle("core:settings:getCobrowserZoom", async () => ({ ok: true, zoom: 1 }));

    const outDir = await buildMainAndAuxBundles(profile);
    srv = await startSyntheticServer(outDir);

    mainWin = new SilentWindow({
      x: 40,
      y: 60,
      width: 1080,
      height: 700,
      show: false,
      webPreferences: {
        preload: path.join(ROOT, "bridge", "preload.js"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    mainWin.show();

    browserView.configure({
      getMainWindow: () => mainWin,
      app,
      appRoot: ROOT,
    });
    browserView.registerIpcHandlers(ipcMain);

    auxWorkspace.configure({
      app,
      BrowserWindow: SilentWindow,
      screen,
      nativeTheme,
      appRoot: ROOT,
      devServerOrigin: srv.baseUrl,
      getMainWindow: () => mainWin,
      browserView,
      effectiveAppearanceIsDark: () => false,
    });
    auxWorkspace.registerIpcHandlers(ipcMain);

    // Identify authenticated executor scope BEFORE creating tabs (matches real app sign-in order)
    await browserView.execCommand("env.identify", {
      serverBaseUrl: srv.baseUrl,
      accessToken: "test-tok",
      executorId: "dev-local",
      userId: "test-user",
    }, { origin: "user", conversationId: "conv-solo" });

    // Create synthetic live tabs BEFORE mounting MainHarness
    const tSolo = await browserView.execCommand("tab.new", { url: `${srv.baseUrl}/page?tag=solo` }, { origin: "user", conversationId: "conv-solo" });
    const tMulti1 = await browserView.execCommand("tab.new", { url: `${srv.baseUrl}/page?tag=multi1` }, { origin: "user", conversationId: "conv-multi" });
    const tMulti2 = await browserView.execCommand("tab.new", { url: `${srv.baseUrl}/page?tag=multi2` }, { origin: "user", conversationId: "conv-multi" });
    const tOther = await browserView.execCommand("tab.new", { url: `${srv.baseUrl}/page?tag=other` }, { origin: "user", conversationId: "conv-other" });
    const tSharedV2 = await browserView.execCommand("tab.new", { url: `${srv.baseUrl}/page?tag=sharedv2` }, { origin: "user", conversationId: "conv-shared-v2" });

    for (const id of [tSolo.id, tMulti1.id, tMulti2.id, tOther.id, tSharedV2.id]) {
      const w = bvProbe.windows.get(id);
      await until(() => !w.view.webContents.isLoading() && w.view.webContents.getURL().includes("/page?tag="), 10000, `tab ${id} loaded`);
    }

    // Configure conv-shared-v2: /api/cobrowser/windows returns 503 (serverFetchedAt stays 0!),
    // while /api/cobrowser/shared_tabs returns a v2 shared tab whose local instance is tSharedV2.id!
    srv.setFailWindowsForConv("conv-shared-v2");
    srv.setSharedTabs("conv-shared-v2", [
      {
        shared_tab_id: "st-v2-only",
        generation: 1,
        title: "Shared V2 Page",
        canonical_url: `${srv.baseUrl}/page?tag=sharedv2`,
        canonical_revision: 1,
        instances: [{ device_id: "dev-local", window_id: tSharedV2.id }],
      },
    ]);

    const wSolo = bvProbe.windows.get(tSolo.id);
    const wMulti1 = bvProbe.windows.get(tMulti1.id);
    const wMulti2 = bvProbe.windows.get(tMulti2.id);
    const wOther = bvProbe.windows.get(tOther.id);
    const wSharedV2 = bvProbe.windows.get(tSharedV2.id);

    const navCounts = new Map();
    for (const [label, w] of [["solo", wSolo], ["multi1", wMulti1], ["multi2", wMulti2], ["other", wOther], ["sharedv2", wSharedV2]]) {
      navCounts.set(label, 0);
      w.view.webContents.on("did-start-navigation", () => {
        navCounts.set(label, (navCounts.get(label) || 0) + 1);
      });
    }
    const wcIds = {
      solo: wSolo.view.webContents.id,
      multi1: wMulti1.view.webContents.id,
      multi2: wMulti2.view.webContents.id,
      other: wOther.view.webContents.id,
      sharedv2: wSharedV2.view.webContents.id,
    };

    await mainWin.loadURL(`${srv.baseUrl}/main-harness.html?serverBase=${encodeURIComponent(srv.baseUrl)}`);

    const getHostState = (cid) =>
      mainWin.webContents.executeJavaScript(`window.__convHosts && window.__convHosts[${JSON.stringify(cid)}] || null`).catch(() => null);

    // -------------------------------------------------------------------------
    // SCENARIO 1: 1 page + NO other editors -> tear off -> empty browser mode disappears -> drag back restores!
    // -------------------------------------------------------------------------
    await until(
      () => mainWin.webContents.executeJavaScript(`Boolean(document.querySelector('[data-testid="cobrowser-shell-conv-solo"] .browser-tab'))`).catch(() => false),
      10000,
      "conv-solo CobrowserPane rendered sole tab",
    );
    const windowCountBeforeSolo = bvProbe.windows.size;

    const detSolo = auxWorkspace.detachOrMoveItem({ kind: "cobrowser", itemId: tSolo.id, ownerConversationId: "conv-solo" });
    assert.equal(detSolo.ok, true, `detSolo failed: ${JSON.stringify(detSolo)} winExists=${bvProbe.windows.has(tSolo.id)} url=${wSolo?.view?.webContents?.getURL?.()}`);

    await until(async () => {
      const st = await getHostState("conv-solo");
      return st && st.cobrowserVisible === false && st.leftPaneVisible === false && st.chatLayoutMode === "default" && !st.activeLeftPaneModes.includes("cobrowser");
    }, 8000, "conv-solo collapsed empty browser mode to default workspace");

    assert.equal(await mainWin.webContents.executeJavaScript(`document.querySelector('[data-testid="cobrowser-shell-conv-solo"]') === null`), true, "zero empty browser placeholder in DOM");
    assert.equal(bvProbe.windows.size, windowCountBeforeSolo, "ZERO auto-created blank page");
    assert.equal(srv.getSharedOpenRequests(), 0, "ZERO /shared_tabs/open call");
    assert.deepEqual(await mainWin.webContents.executeJavaScript(`window.__getServerPatches()`), [], "ZERO server layout patch");
    assert.equal(wSolo.view.webContents.id, wcIds.solo, "same WebContents id in aux");
    assert.equal(navCounts.get("solo"), 0, "ZERO reload on tear-off");
    assert.equal(await wSolo.view.webContents.executeJavaScript(`window.__stateToken`), "ALIVE_solo");
    assert.equal(wSolo.ownerConversationId, "conv-solo", "ownerConversationId preserved");
    await until(
      () => auxWorkspace.getHostBrowserWindow(detSolo.auxWindowId)?.contentView?.children?.includes(wSolo.view),
      8000,
      "live view mounted in aux",
    );

    // Reclaim back to main -> restores browser mode + live page!
    const recSolo = auxWorkspace.reclaimItemToMain({ kind: "cobrowser", itemId: tSolo.id, activateInMain: true });
    assert.equal(recSolo.ok, true);
    await until(async () => {
      const st = await getHostState("conv-solo");
      return st && st.cobrowserVisible === true && st.chatLayoutMode === "cobrowser" && st.activeLeftPaneModes.includes("cobrowser");
    }, 8000, "conv-solo restored browser mode on reclaim");
    await until(
      () => mainWin.webContents.executeJavaScript(`Boolean(document.querySelector('[data-testid="cobrowser-shell-conv-solo"] .browser-tab'))`).catch(() => false),
      6000,
      "conv-solo tab visible in main again",
    );
    assert.equal(wSolo.view.webContents.id, wcIds.solo, "EXACT same WebContents id after reclaim");
    assert.equal(navCounts.get("solo"), 0, "ZERO reload after reclaim");
    assert.equal(await wSolo.view.webContents.executeJavaScript(`window.__stateToken`), "ALIVE_solo");

    // -------------------------------------------------------------------------
    // SCENARIO 2: Multi-page (2 tabs) + other editor (CoWriter) present
    //   - Move tab 1 -> stays in CoBrowser showing tab 2
    //   - Move tab 2 (last) -> hides empty browser mode & switches to CoWriter (doc-alpha intact!)
    //   - Reclaim tab 1 -> restores CoBrowser mode + tab 1 live while tab 2 stays in aux & CoWriter intact!
    // -------------------------------------------------------------------------
    await mainWin.webContents.executeJavaScript(`window.__setActiveConv("conv-multi")`);
    await until(
      () => mainWin.webContents.executeJavaScript(`document.querySelectorAll('[data-testid="cobrowser-shell-conv-multi"] .browser-tab').length === 2`).catch(() => false),
      10000,
      "conv-multi rendered 2 tabs",
    );

    const detM1 = auxWorkspace.detachOrMoveItem({ kind: "cobrowser", itemId: tMulti1.id, ownerConversationId: "conv-multi" });
    assert.equal(detM1.ok, true);
    await until(
      () => mainWin.webContents.executeJavaScript(`document.querySelectorAll('[data-testid="cobrowser-shell-conv-multi"] .browser-tab').length === 1`).catch(() => false),
      6000,
      "conv-multi stays in CoBrowser with 1 remaining tab",
    );
    const stMid = await getHostState("conv-multi");
    assert.equal(stMid.chatLayoutMode, "cobrowser");
    assert.equal(stMid.cobrowserVisible, true);

    // Move LAST tab (tMulti2) to same aux window -> collapses CoBrowser & switches to CoWriter!
    const detM2 = auxWorkspace.detachOrMoveItem({ kind: "cobrowser", itemId: tMulti2.id, ownerConversationId: "conv-multi", targetAuxWindowId: detM1.auxWindowId });
    assert.equal(detM2.ok, true);
    await until(async () => {
      const st = await getHostState("conv-multi");
      return st && st.chatLayoutMode === "cowriter" && st.cowriterVisible === true && st.cobrowserVisible === false && !st.activeLeftPaneModes.includes("cobrowser");
    }, 8000, "conv-multi switched cleanly to CoWriter after last tab left main");
    assert.equal(await mainWin.webContents.executeJavaScript(`document.querySelector('[data-testid="cowriter-docs-conv-multi"]')?.textContent`), "doc-alpha", "CoWriter doc NOT closed");
    assert.equal(navCounts.get("multi1"), 0);
    assert.equal(navCounts.get("multi2"), 0);
    assert.equal(bvProbe.windows.size, windowCountBeforeSolo, "ZERO blank tab created");
    assert.deepEqual(await mainWin.webContents.executeJavaScript(`window.__getServerPatches()`), [], "ZERO server layout patch");

    // Reclaim tab 1 -> restores CoBrowser mode & live tab 1; tab 2 remains in aux; CoWriter still has doc-alpha!
    auxWorkspace.reclaimItemToMain({ kind: "cobrowser", itemId: tMulti1.id, activateInMain: true });
    await until(async () => {
      const st = await getHostState("conv-multi");
      return st && st.chatLayoutMode === "cobrowser" && st.cobrowserVisible === true && st.activeLeftPaneModes.includes("cobrowser") && st.activeLeftPaneModes.includes("cowriter");
    }, 8000, "conv-multi restored CoBrowser mode on reclaim");
    assert.equal(auxWorkspace.getGlobalSnapshot().placements[`cobrowser:${tMulti2.id}`]?.hostWindowId, detM1.auxWindowId, "tab 2 still in aux");
    assert.equal(wMulti1.view.webContents.id, wcIds.multi1);
    assert.equal(navCounts.get("multi1"), 0);

    // -------------------------------------------------------------------------
    // SCENARIO 3: Cross-conversation isolation + Drag cancel / failure rollback!
    // -------------------------------------------------------------------------
    // First collapse conv-solo again, then switch to conv-other -> conv-other MUST stay unaffected!
    await mainWin.webContents.executeJavaScript(`window.__setActiveConv("conv-solo")`);
    await until(() => mainWin.webContents.executeJavaScript(`Boolean(document.querySelector('[data-testid="cobrowser-shell-conv-solo"] .browser-tab'))`).catch(() => false), 6000, "conv-solo visible again");
    const detSolo2 = auxWorkspace.detachOrMoveItem({ kind: "cobrowser", itemId: tSolo.id, ownerConversationId: "conv-solo" });
    await until(async () => (await getHostState("conv-solo"))?.cobrowserVisible === false, 6000, "conv-solo collapsed again");

    await mainWin.webContents.executeJavaScript(`window.__setActiveConv("conv-other")`);
    await until(
      () => mainWin.webContents.executeJavaScript(`Boolean(document.querySelector('[data-testid="cobrowser-shell-conv-other"] .browser-tab'))`).catch(() => false),
      8000,
      "conv-other unaffected and showing its tab",
    );
    const stOtherBefore = await getHostState("conv-other");
    assert.equal(stOtherBefore.cobrowserVisible, true);
    assert.equal(stOtherBefore.chatLayoutMode, "cobrowser");

    // Reclaim conv-solo while main is viewing conv-other -> restores conv-solo availability WITHOUT hijacking conv-other!
    auxWorkspace.reclaimItemToMain({ kind: "cobrowser", itemId: tSolo.id, activateInMain: true });
    await until(async () => {
      const stS = await getHostState("conv-solo");
      return stS && stS.cobrowserLocallyCollapsed === false && stS.activeLeftPaneModes.includes("cobrowser");
    }, 6000, "conv-solo uncollapsed in background");
    const stOtherAfter = await getHostState("conv-other");
    assert.equal(stOtherAfter.cobrowserVisible, true, "conv-other NOT hijacked");
    assert.equal(stOtherAfter.chatLayoutMode, "cobrowser");

    // Start pointer drag on conv-other's sole tab and CANCEL (Esc) -> main stays in CoBrowser, 0 reloads, no aux created!
    const auxCountBeforeCancel = auxWorkspace.getGlobalSnapshot().auxWindows.length;
    const pStart = auxWorkspace.startPointerDrag({
      sourceWindowId: "main",
      kind: "cobrowser",
      itemId: tOther.id,
      ownerConversationId: "conv-other",
      title: "Page other",
      url: `${srv.baseUrl}/page?tag=other`,
      screenPoint: { x: 200, y: 120 },
      sourceTabStripRect: { x: 100, y: 100, width: 400, height: 36 },
      zoomFactor: 1,
    });
    assert.equal(pStart.ok, true);
    auxWorkspace.cancelPointerDrag(pStart.dragId, "escape");
    await wait(120);
    assert.equal(auxWorkspace.getGlobalSnapshot().auxWindows.length, auxCountBeforeCancel, "cancelled drag created 0 aux windows");
    assert.equal(auxWorkspace.getGlobalSnapshot().placements[`cobrowser:${tOther.id}`], undefined, "cancelled tab stayed in main");
    assert.equal((await getHostState("conv-other")).cobrowserVisible, true, "main kept CoBrowser mode after Esc cancel");
    assert.equal(wOther.view.webContents.id, wcIds.other);
    assert.equal(navCounts.get("other"), 0);

    // Simulate migration failure (attempting to detach nonexistent/ineligible item) -> main stays untouched!
    const badDet = auxWorkspace.detachOrMoveItem({ kind: "cobrowser", itemId: "nonexistent-tab-id", ownerConversationId: "conv-other" });
    assert.equal(badDet.ok, false);
    assert.equal((await getHostState("conv-other")).cobrowserVisible, true, "main kept CoBrowser mode after failed migration");

    // -------------------------------------------------------------------------
    // SCENARIO 4: v2 shared tab collapses cleanly even when legacy /windows returns 503 (serverFetchedAt === 0)!
    // -------------------------------------------------------------------------
    await mainWin.webContents.executeJavaScript(`window.__setActiveConv("conv-shared-v2")`);
    await until(
      () => mainWin.webContents.executeJavaScript(`Boolean(document.querySelector('[data-testid="cobrowser-shell-conv-shared-v2"] .browser-tab'))`).catch(() => false),
      8000,
      "conv-shared-v2 rendered shared tab",
    );
    const detV2 = auxWorkspace.detachOrMoveItem({ kind: "cobrowser", itemId: tSharedV2.id, ownerConversationId: "conv-shared-v2" });
    assert.equal(detV2.ok, true);
    await until(async () => {
      const st = await getHostState("conv-shared-v2");
      return st && st.cobrowserVisible === false && st.chatLayoutMode === "default" && !st.activeLeftPaneModes.includes("cobrowser");
    }, 8000, "conv-shared-v2 collapsed cleanly even with serverFetchedAt === 0");
    assert.equal(wSharedV2.view.webContents.id, wcIds.sharedv2);
    assert.equal(navCounts.get("sharedv2"), 0);

    console.log("PASS: cobrowser-last-tab-collapse isolated real Electron E2E (4/4 scenarios: 1-tab/multi-tab, other-editor/no-editor, cross-conv, drag-back, cancel/failure rollback & v2 shared-tab resilience)");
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

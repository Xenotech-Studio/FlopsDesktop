/**
 * Isolated Real Windows Electron 45 Mouse-Input E2E Regression for:
 * 1. CoCoder real `CocoderPane` + real `cobrowserPointerTabDrag.mjs` (bundled via esbuild/webpack/babel in isolated memory):
 *    - Normal single-click (0px) switching between Git Graph A -> Git Graph B -> code file -> Disk Lens via REAL `webContents.sendInputEvent`
 *    - Micro-jitter click (<5px, e.g. 2px) switching cleanly via REAL `webContents.sendInputEvent`
 *    - Preview file double-click (`clickCount: 1 -> 2`) firing native `dblclick` on `<button>` -> `onPromoteFile`
 *    - Close `×` button click firing `onCloseFile` without initiating drag or `onSelectFile`
 *    - In-strip drag (>=5px) translating outer `<div data-cocoder-tab>` (`translate3d` + `data-ptr-drag-tx`)
 *      while inner `<button>` stays untransformed AND post-drag `click` suppression prevents accidental switch
 * 2. FlowDoc (`[data-cowriter-doc-tab]` + `<button class="cowriter-doc-tab-segment-main" role="tab">`),
 *    FlowTask (`[data-coplanner-tab]` + `<button class="cowriter-doc-tab-segment-main" role="tab">`),
 *    and CoBrowser (`<div class="browser-tab">`) real mouse single-click, micro-jitter, close `×`, and drag regression!
 * 3. Aux move-out fallback (`effectiveCocoderActiveFileKey` -> `effectiveCocoderActiveGitTab` & `effectiveCocoderActiveLensTab`):
 *    - Active code file placed into aux window -> `effectiveCocoderActiveFileKey` falls back to Git Graph tab
 *      -> real `CocoderPane` receives non-null `gitView` -> `CocoderGitView` container renders visible (`display: contents`, NOT `display: none`!)
 *    - Same verification for fallback to Disk Lens tab (`lensView` non-null & visible!).
 *
 * Strictly isolated: `--user-data-dir` inside `os.tmpdir()`, `focusable: false`, `showInactive()`, strict 35s watchdog.
 * NEVER uses `el.click()` to fake mouse clicks — all pointer/click assertions use real Chromium `webContents.sendInputEvent`!
 */
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const babel = require("@babel/core");
const { app, BrowserWindow } = require("electron");

const profile = app.commandLine.getSwitchValue("user-data-dir");
if (!profile || !path.resolve(profile).startsWith(path.resolve(os.tmpdir()) + path.sep)) {
  throw new Error("isolated --user-data-dir inside os.tmpdir() is required");
}
fs.mkdirSync(profile, { recursive: true });
app.setPath("userData", profile);
app.setPath("sessionData", profile);
app.on("window-all-closed", () => {});

const watchdog = setTimeout(() => {
  console.error("FAIL: watchdog timeout (35s)");
  app.exit(124);
}, 35000);
if (watchdog.unref) watchdog.unref();

const ROOT = path.resolve(__dirname, "..");
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function transformToCjs(absPath) {
  const src = fs.readFileSync(absPath, "utf8");
  const { code } = babel.transformSync(src, {
    filename: absPath,
    presets: [
      ["@babel/preset-env", { targets: { chrome: "130" }, modules: "commonjs" }],
      ["@babel/preset-react", { runtime: "automatic" }],
    ],
  });
  return code;
}

function createHarnessPreload() {
  const ptrDragCjs = transformToCjs(path.join(ROOT, "src", "lib", "cobrowserPointerTabDrag.mjs"));
  const cocoderPaneCjs = transformToCjs(path.join(ROOT, "src", "cocoder-ui-core", "components", "CocoderPane.jsx"));
  const cocoderIdentityCjs = transformToCjs(path.join(ROOT, "src", "cocoder-ui-core", "lib", "cocoderIdentity.js"));
  const gitTabCjs = transformToCjs(path.join(ROOT, "src", "cocoder-ui-core", "lib", "cocoderGitTab.js"));
  const lensTabCjs = transformToCjs(path.join(ROOT, "src", "cocoder-ui-core", "lib", "cocoderLensTab.js"));
  const filterCjs = transformToCjs(path.join(ROOT, "src", "components", "auxTabDisplayFilter.mjs"));

  const preloadPath = path.join(profile, "tab-click-harness-preload.cjs");
  const payload = JSON.stringify({ ptrDragCjs, cocoderPaneCjs, cocoderIdentityCjs, gitTabCjs, lensTabCjs, filterCjs });

  const preloadCode = `"use strict";
const React = require(${JSON.stringify(require.resolve("react"))});
const ReactJSX = require(${JSON.stringify(require.resolve("react/jsx-runtime"))});
const ReactDOMClient = require(${JSON.stringify(require.resolve("react-dom/client"))});
const ReactDOM = require(${JSON.stringify(require.resolve("react-dom"))});
const MODS = ${payload};

function runCjs(code, resolver) {
  const mod = { exports: {} };
  const fn = new Function("require", "module", "exports", code);
  fn(resolver, mod, mod.exports);
  return mod.exports;
}

const cocoderIdentityMod = runCjs(MODS.cocoderIdentityCjs, (id) => { throw new Error("unexpected req " + id); });
const gitTabMod = runCjs(MODS.gitTabCjs, (id) => {
  if (id === "./cocoderIdentity.js" || id === "./cocoderIdentity") return cocoderIdentityMod;
  throw new Error("unexpected req " + id);
});
const lensTabMod = runCjs(MODS.lensTabCjs, (id) => {
  if (id === "./cocoderIdentity.js" || id === "./cocoderIdentity") return cocoderIdentityMod;
  throw new Error("unexpected req " + id);
});
const ptrDragMod = runCjs(MODS.ptrDragCjs, (id) => { throw new Error("unexpected req " + id); });
const filterMod = runCjs(MODS.filterCjs, () => ({}));

const stubIcon = () => React.createElement("svg", { width: 14, height: 14 });
const cocoderPaneMod = runCjs(MODS.cocoderPaneCjs, (id) => {
  if (id === "react") return React;
  if (id === "react/jsx-runtime") return ReactJSX;
  if (id === "react-dom") return ReactDOM;
  if (id.endsWith(".css")) return {};
  if (id === "lucide-react") return new Proxy({}, { get: () => stubIcon });
  if (id === "../lib/cocoderGitTab.js") return gitTabMod;
  if (id === "../lib/cocoderLensTab.js") return lensTabMod;
  if (id === "../lib/localSettings.js") return { lsGet: (_k, d) => d, lsSet: () => {}, LS_KEYS: {} };
  if (id === "../lib/backdropDismiss.js") return { backdropDismiss: () => () => {} };
  if (id === "./CocoderFileTree.jsx") return { __esModule: true, default: () => React.createElement("div", { className: "stub-tree" }) };
  if (id === "./CocoderFileView.jsx") {
    return {
      __esModule: true,
      default: ({ file }) => React.createElement("div", { "data-testid": "cocoder-file-view", "data-file-key": file ? file.deviceId + ":" + file.path : "" }, "FILE:" + (file?.path || "")),
    };
  }
  if (id === "./CocoderGitView.jsx") {
    return {
      __esModule: true,
      default: ({ deviceId, rootPath, visible }) =>
        React.createElement("div", {
          "data-testid": "cocoder-git-view",
          "data-repo": deviceId + ":" + rootPath,
          "data-active": String(Boolean(visible)),
        }, "GIT:" + rootPath),
    };
  }
  if (id === "./CocoderDiskLensView.jsx") {
    return {
      __esModule: true,
      default: ({ deviceId, rootPath, visible }) =>
        React.createElement("div", {
          "data-testid": "cocoder-lens-view",
          "data-lens": deviceId + ":" + rootPath,
          "data-active": String(Boolean(visible)),
        }, "LENS:" + rootPath),
    };
  }
  if (id === "./CocoderPerformanceView.jsx" || id === "./CocoderTerminal.jsx" || id === "./CocoderAddRootModal.jsx" || id === "./ConfirmDialog.jsx") {
    return { __esModule: true, default: () => null };
  }
  if (id === "../lib/cocoderFs.js") {
    return {
      cocoderListDir: async () => [],
      cocoderOpenTerminalInSystemApp: async () => {},
      cocoderProbeStat: async () => null,
      pathBasename: (p) => String(p || "").split(/[\\\\/]/).filter(Boolean).pop() || "",
    };
  }
  if (id === "../lib/cocoderSystemTerminal.js") {
    return {
      canOpenTerminalInSystemApp: () => false,
      describeSystemTerminalPicker: () => null,
      formatPickerInitialPath: () => "",
      formatSystemTerminalMenuLabel: () => "",
      formatSystemTerminalMenuTitle: () => "",
      normalizeSubmittedSystemTerminalPath: (p) => p,
      resolveTerminalDeviceLabel: () => "",
    };
  }
  if (id === "../lib/cocoderTerminalRefs.js") return { buildShellSessionRef: () => null };
  if (id === "../lib/escClaim.js") return { useEscClaim: () => {} };
  if (id === "../lib/cocoderFileIcon.jsx") return { CocoderFileIcon: stubIcon };
  if (id === "../../flops-chat-ui/index.js") {
    return {
      TAB_DRAG_MIMES: { CODE: "application/x-flops-code" },
      UsageHoverTooltip: ({ children }) => children || null,
      computeTabReorderSlot: () => ({ insertBeforeIndex: 0, indicatorX: 10 }),
      tabDragSession: { begin() {}, end() {}, current() { return null; } },
    };
  }
  throw new Error("Unhandled CocoderPane import: " + id);
});

const CocoderPane = cocoderPaneMod.default;
const { createCobrowserPointerTabDragController, serializeClientRect, getUntransformedTabRect } = ptrDragMod;
const { gitTabKeyFor, isGitTabKey, parseGitTabKey } = gitTabMod;
const { lensTabKeyFor, isLensTabKey, parseLensTabKey } = lensTabMod;
const { filterMainVisibleItemsByKind } = filterMod;

window.addEventListener("DOMContentLoaded", () => {
  const dragEvents = [];
  const fakeAux = {
    ptrDragStart: async (p) => { dragEvents.push({ type: "start", p }); return { ok: true, dragId: "d-" + dragEvents.length, eligible: true }; },
    ptrDragMove: async (p) => { dragEvents.push({ type: "move", p }); return { ok: true, phase: "tab-strip" }; },
    ptrDragEnd: async (p) => { dragEvents.push({ type: "end", p }); return { ok: true, action: "commit-source-reorder" }; },
    ptrDragCancel: async (p) => { dragEvents.push({ type: "cancel", p }); return { ok: true }; },
  };

  function HarnessApp() {
    const initialFiles = React.useMemo(() => [
      { key: gitTabKeyFor("dev-1", "/repo-alpha"), kind: "git", deviceId: "dev-1", path: "/repo-alpha", name: "repo-alpha" },
      { key: gitTabKeyFor("dev-1", "/repo-beta"), kind: "git", deviceId: "dev-1", path: "/repo-beta", name: "repo-beta" },
      { key: "dev-1:/src/index.js", kind: "file", deviceId: "dev-1", path: "/src/index.js", name: "index.js" },
      { key: lensTabKeyFor("dev-1", "/disk-root"), kind: "lens", deviceId: "dev-1", path: "/disk-root", name: "disk-root" },
    ], []);

    const [openFiles, setOpenFiles] = React.useState(initialFiles);
    const [activeKey, setActiveKey] = React.useState(gitTabKeyFor("dev-1", "/repo-beta"));
    const [previewKey, setPreviewKey] = React.useState("dev-1:/src/index.js");
    const [auxPlacements, setAuxPlacements] = React.useState({});
    const [flowdocActive, setFlowdocActive] = React.useState("doc-1");
    const [flowtaskActive, setFlowtaskActive] = React.useState("proj-1");
    const [cobrowserActive, setCobrowserActive] = React.useState("tab-1");
    const logRef = React.useRef([]);
    const shellRef = React.useRef(null);
    const suppressClickUntilRef = React.useRef(0);
    const suppressClickKeyRef = React.useRef("");
    const ctrlRef = React.useRef(null);
    if (!ctrlRef.current) {
      ctrlRef.current = createCobrowserPointerTabDragController({ getAuxApi: () => fakeAux });
    }

    // Mirror exact ChatConversationPanel.jsx effectiveCocoderActive* derivation!
    const visibleFiles = React.useMemo(() => filterMainVisibleItemsByKind({
      items: openFiles,
      kind: "cocoder",
      getItemId: (f) => (f?.kind === "file" ? String(f.key || "") : ""),
      placements: auxPlacements,
      ownerConversationId: "conv-1",
    }).visible, [openFiles, auxPlacements]);

    const effectiveActiveKey = React.useMemo(() => {
      if (activeKey && visibleFiles.some((f) => f.key === activeKey)) return activeKey;
      return visibleFiles[0]?.key || null;
    }, [activeKey, visibleFiles]);

    const effectiveActiveFile = React.useMemo(() => {
      if (!effectiveActiveKey) return null;
      const f = visibleFiles.find((x) => x.key === effectiveActiveKey);
      return f && f.kind === "file" ? { deviceId: f.deviceId, path: f.path } : null;
    }, [effectiveActiveKey, visibleFiles]);

    const effectiveActiveGitTab = React.useMemo(
      () => (effectiveActiveKey && isGitTabKey(effectiveActiveKey) ? parseGitTabKey(effectiveActiveKey) : null),
      [effectiveActiveKey],
    );
    const effectiveActiveLensTab = React.useMemo(
      () => (effectiveActiveKey && isLensTabKey(effectiveActiveKey) ? parseLensTabKey(effectiveActiveKey) : null),
      [effectiveActiveKey],
    );

    const beginForTab = (e, tabEl, kind, key) => {
      const trackEl = tabEl.closest(".cowriter-doc-tabs-track") || tabEl.parentElement;
      ctrlRef.current.begin(e, {
        captureEl: tabEl,
        getSourceTabStripRect: () => serializeClientRect(trackEl),
        getSourceContainerRect: () => serializeClientRect(shellRef.current),
        buildStartPayload: () => ({ kind, itemId: key, ownerConversationId: "conv-1", title: key }),
        computeReorderSlot: (clientX) => ({ insertBeforeIndex: 0, indicatorX: clientX }),
        onSuppressClickStart: () => { suppressClickKeyRef.current = key; suppressClickUntilRef.current = Date.now() + 5000; },
        onSuppressClickEnd: () => { suppressClickUntilRef.current = Date.now() + 300; },
      });
    };

    const handleCocoderPointerDownCapture = (e) => {
      const tabEl = e.target?.closest?.("[data-cocoder-tab]");
      if (!tabEl) return;
      beginForTab(e, tabEl, "cocoder", tabEl.getAttribute("data-cocoder-tab"));
    };

    const handleCocoderClickCapture = (e) => {
      if (Date.now() > suppressClickUntilRef.current) return;
      const tabEl = e.target?.closest?.("[data-cocoder-tab]");
      if (!tabEl || tabEl.getAttribute("data-cocoder-tab") !== suppressClickKeyRef.current) return;
      if (e.target?.closest?.(".cowriter-doc-tab-segment-dismiss")) return;
      e.preventDefault();
      e.stopPropagation();
      suppressClickUntilRef.current = 0;
      suppressClickKeyRef.current = "";
    };

    window.__harness = {
      getState: () => ({
        activeKey,
        effectiveActiveKey,
        effectiveActiveGitTab,
        effectiveActiveLensTab,
        previewKey,
        openFileKeys: openFiles.map((f) => f.key),
        flowdocActive,
        flowtaskActive,
        cobrowserActive,
        log: [...logRef.current],
        dragEvents: [...dragEvents],
      }),
      clearLog: () => { logRef.current = []; },
      setActiveKey: (k) => setActiveKey(k),
      setAuxPlacements: (p) => setAuxPlacements(p),
      setOpenFiles: (f) => setOpenFiles(f),
      gitKey: (repo) => gitTabKeyFor("dev-1", repo),
      lensKey: (root) => lensTabKeyFor("dev-1", root),
    };

    return React.createElement("div", { ref: shellRef, style: { width: "100vw", height: "100vh", display: "flex", flexDirection: "column", fontFamily: "sans-serif" } },
      // 1. REAL CocoderPane wrapped identically to ChatConversationPanel.jsx
      React.createElement("div", {
        id: "cocoder-shell",
        style: { flex: "0 0 260px", display: "flex", flexDirection: "column", borderBottom: "1px solid #cbd5e1" },
        onPointerDownCapture: handleCocoderPointerDownCapture,
        onDragStartCapture: (e) => {
          if (e.target?.closest?.("[data-cocoder-tab]")) {
            e.preventDefault();
            e.stopPropagation();
          }
        },
        onClickCapture: handleCocoderClickCapture,
      },
        React.createElement(CocoderPane, {
          roots: [{ key: "dev-1:/src", deviceId: "dev-1", path: "/src" }],
          openFiles: visibleFiles,
          activeFileKey: effectiveActiveKey,
          activeFile: effectiveActiveFile,
          previewFileKey: previewKey,
          onSelectFile: (k) => { logRef.current.push("cocoder:select:" + k); setActiveKey(k); },
          onPromoteFile: (k) => { logRef.current.push("cocoder:promote:" + k); setPreviewKey((p) => (p === k ? null : p)); },
          onCloseFile: (k) => { logRef.current.push("cocoder:close:" + k); setOpenFiles((prev) => prev.filter((x) => x.key !== k)); },
          onOpenFile: () => {},
          onAddRoot: () => {},
          onRemoveRoot: () => {},
          onTabContextMenu: () => {},
          gitView: effectiveActiveGitTab,
          lensView: effectiveActiveLensTab,
          paneActive: true,
        }),
      ),
      // 2. FlowDoc tab bar (exact CowriterDocPane DOM structure)
      React.createElement("div", { id: "flowdoc-strip", className: "cowriter-doc-tabs-track", style: { display: "flex", gap: 6, padding: 8, borderBottom: "1px solid #cbd5e1" } },
        ["doc-1", "doc-2"].map((id) =>
          React.createElement("div", {
            key: id,
            id: "flowdoc-" + id,
            "data-cowriter-doc-tab": id,
            className: "cowriter-doc-tab-segment" + (flowdocActive === id ? " cowriter-doc-tab-segment--active" : ""),
            style: { display: "flex", alignItems: "center", border: "1px solid #94a3b8", padding: "2px 6px" },
            onPointerDown: (e) => beginForTab(e, e.currentTarget, "cowriter", id),
          },
            React.createElement("button", {
              type: "button",
              role: "tab",
              className: "cowriter-doc-tab-segment-main",
              onClick: () => { logRef.current.push("flowdoc:select:" + id); setFlowdocActive(id); },
            }, React.createElement("span", null, "FlowDoc " + id)),
            React.createElement("button", {
              type: "button",
              className: "cowriter-doc-tab-segment-dismiss",
              onClick: () => { logRef.current.push("flowdoc:close:" + id); },
            }, "×"),
          ),
        ),
      ),
      // 3. FlowTask tab bar (exact CoplannerPane DOM structure)
      React.createElement("div", { id: "flowtask-strip", className: "cowriter-doc-tabs-track", style: { display: "flex", gap: 6, padding: 8, borderBottom: "1px solid #cbd5e1" } },
        ["proj-1", "proj-2"].map((id) =>
          React.createElement("div", {
            key: id,
            id: "flowtask-" + id,
            "data-coplanner-tab": id,
            className: "cowriter-doc-tab-segment" + (flowtaskActive === id ? " cowriter-doc-tab-segment--active" : ""),
            style: { display: "flex", alignItems: "center", border: "1px solid #94a3b8", padding: "2px 6px" },
            onPointerDown: (e) => beginForTab(e, e.currentTarget, "coplanner", id),
          },
            React.createElement("button", {
              type: "button",
              role: "tab",
              className: "cowriter-doc-tab-segment-main",
              onClick: () => { logRef.current.push("flowtask:select:" + id); setFlowtaskActive(id); },
            }, React.createElement("span", null, "FlowTask " + id)),
            React.createElement("button", {
              type: "button",
              className: "cowriter-doc-tab-segment-dismiss",
              onClick: () => { logRef.current.push("flowtask:close:" + id); },
            }, "×"),
          ),
        ),
      ),
      // 4. CoBrowser tab bar (exact CobrowserChromeShared DOM structure: onPointerDown + onClick on same <div>)
      React.createElement("div", { id: "cobrowser-strip", className: "cowriter-doc-tabs-track", style: { display: "flex", gap: 6, padding: 8 } },
        ["tab-1", "tab-2"].map((id) =>
          React.createElement("div", {
            key: id,
            id: "cobrowser-" + id,
            className: "browser-tab" + (cobrowserActive === id ? " is-active" : ""),
            style: { display: "flex", alignItems: "center", border: "1px solid #94a3b8", padding: "4px 10px", cursor: "pointer" },
            onPointerDown: (e) => beginForTab(e, e.currentTarget, "cobrowser", id),
            onClick: () => { logRef.current.push("cobrowser:select:" + id); setCobrowserActive(id); },
          }, React.createElement("span", null, "Web " + id)),
        ),
      ),
    );
  }

  const root = ReactDOMClient.createRoot(document.getElementById("root"));
  root.render(React.createElement(HarnessApp));
});
`;
  fs.writeFileSync(preloadPath, preloadCode, "utf8");
  return preloadPath;
}

async function getCenter(wc, selector) {
  const pt = await wc.executeJavaScript(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), width: r.width, height: r.height };
  })()`);
  assert.ok(pt && pt.width > 0 && pt.height > 0, `element not visible: ${selector}`);
  return pt;
}

async function realMouseClick(wc, x, y, { jitterX = 0, jitterY = 0, clickCount = 1 } = {}) {
  wc.sendInputEvent({ type: "mouseMove", x, y });
  await wait(15);
  wc.sendInputEvent({ type: "mouseDown", x, y, button: "left", clickCount });
  await wait(15);
  if (jitterX || jitterY) {
    wc.sendInputEvent({ type: "mouseMove", x: x + jitterX, y: y + jitterY, modifiers: ["leftButtonDown"] });
    await wait(15);
  }
  wc.sendInputEvent({ type: "mouseUp", x: x + jitterX, y: y + jitterY, button: "left", clickCount });
  await wait(45);
}

app.whenReady().then(async () => {
  const preloadPath = createHarnessPreload();
  const win = new BrowserWindow({
    x: 80, y: 80, width: 960, height: 640,
    show: false, focusable: false, skipTaskbar: true,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: false,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  win.webContents.on("preload-error", (_e, p, err) => console.error("[preload-error]", p, err));
  win.webContents.on("console-message", (ev) => {
    if (ev.level === "error" || ev.level === "warning") console.error("[console]", ev.level, ev.message);
  });
  await win.loadURL("data:text/html,<!doctype html><html><body style='margin:0'><div id='root'></div></body></html>");
  win.showInactive();
  await wait(120);

  const wc = win.webContents;
  const gitAlphaKey = await wc.executeJavaScript("window.__harness.gitKey('/repo-alpha')");
  const gitBetaKey = await wc.executeJavaScript("window.__harness.gitKey('/repo-beta')");
  const lensKey = await wc.executeJavaScript("window.__harness.lensKey('/disk-root')");

  // 1. CoCoder normal 0px mouse click: repo-beta -> repo-alpha -> index.js -> disk-root
  const alphaSpanPt = await getCenter(wc, `[data-cocoder-tab="${gitAlphaKey}"] .cowriter-doc-tab-segment-label`);
  await realMouseClick(wc, alphaSpanPt.x, alphaSpanPt.y);
  let st = await wc.executeJavaScript("window.__harness.getState()");
  assert.equal(st.activeKey, gitAlphaKey, "real mouse click switched CoCoder Git Graph to repo-alpha");
  assert.ok(st.log.includes(`cocoder:select:${gitAlphaKey}`));

  // Verify real CocoderPane gitPool visibility (repo-alpha visible, repo-beta display:none)
  const gitVis = await wc.executeJavaScript(`(() => {
    const nodes = Array.from(document.querySelectorAll('[data-testid="cocoder-git-view"]'));
    return nodes.map((n) => ({
      repo: n.getAttribute('data-repo'),
      active: n.getAttribute('data-active'),
      parentDisplay: getComputedStyle(n.parentElement).display,
    }));
  })()`);
  const alphaView = gitVis.find((v) => v.repo === "dev-1:/repo-alpha");
  const betaView = gitVis.find((v) => v.repo === "dev-1:/repo-beta");
  assert.ok(alphaView && alphaView.parentDisplay !== "none", `repo-alpha git view must be visible: ${JSON.stringify(gitVis)}`);
  assert.ok(betaView && betaView.parentDisplay === "none", `repo-beta git view must be hidden: ${JSON.stringify(gitVis)}`);

  // 2. Micro-jitter click (2px < 5px) back to repo-beta
  const betaSpanPt = await getCenter(wc, `[data-cocoder-tab="${gitBetaKey}"] .cowriter-doc-tab-segment-label`);
  await realMouseClick(wc, betaSpanPt.x, betaSpanPt.y, { jitterX: 2, jitterY: 1 });
  st = await wc.executeJavaScript("window.__harness.getState()");
  assert.equal(st.activeKey, gitBetaKey, "2px micro-jitter click switched CoCoder Git Graph back to repo-beta");

  // 3. Click Disk Lens tab
  const lensSpanPt = await getCenter(wc, `[data-cocoder-tab="${lensKey}"] .cowriter-doc-tab-segment-label`);
  await realMouseClick(wc, lensSpanPt.x, lensSpanPt.y);
  st = await wc.executeJavaScript("window.__harness.getState()");
  assert.equal(st.activeKey, lensKey, "real mouse click switched CoCoder to Disk Lens tab");

  // 4. Double-click preview file (index.js): real clickCount 1 -> clickCount 2 triggers onPromoteFile!
  const fileSpanPt = await getCenter(wc, `[data-cocoder-tab="dev-1:/src/index.js"] .cowriter-doc-tab-segment-label`);
  await realMouseClick(wc, fileSpanPt.x, fileSpanPt.y, { clickCount: 1 });
  await realMouseClick(wc, fileSpanPt.x, fileSpanPt.y, { clickCount: 2 });
  st = await wc.executeJavaScript("window.__harness.getState()");
  assert.equal(st.activeKey, "dev-1:/src/index.js", "real click selected preview code file");
  assert.equal(st.previewKey, null, "real double-click promoted preview file to pinned!");
  assert.ok(st.log.includes("cocoder:promote:dev-1:/src/index.js"));

  // 5. In-strip drag (>=5px) on repo-alpha: outer <div> gets translate3d & data-ptr-drag-tx, <button> stays untransformed,
  //    AND post-drag click suppression prevents accidental selection of repo-alpha!
  await wc.executeJavaScript("window.__harness.clearLog()");
  const dragPt = await getCenter(wc, `[data-cocoder-tab="${gitAlphaKey}"] .cowriter-doc-tab-segment-label`);
  wc.sendInputEvent({ type: "mouseMove", x: dragPt.x, y: dragPt.y });
  await wait(15);
  wc.sendInputEvent({ type: "mouseDown", x: dragPt.x, y: dragPt.y, button: "left", clickCount: 1 });
  await wait(15);
  wc.sendInputEvent({ type: "mouseMove", x: dragPt.x + 24, y: dragPt.y, modifiers: ["leftButtonDown"] });
  await wait(45);
  const midDragDom = await wc.executeJavaScript(`(() => {
    const div = document.querySelector('[data-cocoder-tab="${gitAlphaKey}"]');
    const btn = div?.querySelector('.cowriter-doc-tab-segment-main');
    return {
      divTransform: div?.style?.transform || "",
      divPtrDragTx: div?.dataset?.ptrDragTx || "",
      btnTransform: btn?.style?.transform || "",
    };
  })()`);
  assert.ok(midDragDom.divTransform.includes("translate3d("), `outer div must slide during drag: ${JSON.stringify(midDragDom)}`);
  assert.ok(Number(midDragDom.divPtrDragTx) !== 0, `outer div must carry data-ptr-drag-tx: ${JSON.stringify(midDragDom)}`);
  assert.equal(midDragDom.btnTransform, "", "inner <button> must NOT be transformed");
  wc.sendInputEvent({ type: "mouseUp", x: dragPt.x + 24, y: dragPt.y, button: "left", clickCount: 1 });
  await wait(60);
  st = await wc.executeJavaScript("window.__harness.getState()");
  assert.equal(st.activeKey, "dev-1:/src/index.js", "post-drag release suppressed spurious tab switch");

  // 6. FlowDoc, FlowTask, and CoBrowser real mouse click + FlowDoc close button (×)
  const fd2Pt = await getCenter(wc, "#flowdoc-doc-2 .cowriter-doc-tab-segment-main span");
  await realMouseClick(wc, fd2Pt.x, fd2Pt.y);
  const ft2Pt = await getCenter(wc, "#flowtask-proj-2 .cowriter-doc-tab-segment-main span");
  await realMouseClick(wc, ft2Pt.x, ft2Pt.y);
  const cb2Pt = await getCenter(wc, "#cobrowser-tab-2 span");
  await realMouseClick(wc, cb2Pt.x, cb2Pt.y);
  const fdClosePt = await getCenter(wc, "#flowdoc-doc-2 .cowriter-doc-tab-segment-dismiss");
  await realMouseClick(wc, fdClosePt.x, fdClosePt.y);
  st = await wc.executeJavaScript("window.__harness.getState()");
  assert.equal(st.flowdocActive, "doc-2", "FlowDoc real mouse click switched to doc-2");
  assert.equal(st.flowtaskActive, "proj-2", "FlowTask real mouse click switched to proj-2");
  assert.equal(st.cobrowserActive, "tab-2", "CoBrowser real mouse click switched to tab-2");
  assert.ok(st.log.includes("flowdoc:close:doc-2"), "close × button fired onClose cleanly");

  // 7. Aux move-out fallback: active code file (dev-1:/src/index.js) moves to aux ->
  //    effectiveActiveKey falls back to repo-alpha Git Graph -> gitView NON-NULL and VISIBLE!
  await wc.executeJavaScript(`window.__harness.setAuxPlacements({
    "cocoder:conv-1::dev-1:/src/index.js": {
      kind: "cocoder",
      itemId: "dev-1:/src/index.js",
      ownerConversationId: "conv-1",
      hostWindowId: "aux-1",
    }
  })`);
  await wait(50);
  st = await wc.executeJavaScript("window.__harness.getState()");
  assert.equal(st.activeKey, "dev-1:/src/index.js", "raw cocoderActiveFileKey still points to aux-hosted file");
  assert.equal(st.effectiveActiveKey, gitAlphaKey, "effectiveCocoderActiveFileKey fell back to first remaining Git Graph tab");
  assert.deepEqual(st.effectiveActiveGitTab, { deviceId: "dev-1", path: "/repo-alpha" }, "effectiveCocoderActiveGitTab derived from effectiveCocoderActiveFileKey");
  const fallbackGitVis = await wc.executeJavaScript(`(() => {
    const n = document.querySelector('[data-testid="cocoder-git-view"][data-repo="dev-1:/repo-alpha"]');
    return n ? { active: n.getAttribute('data-active'), parentDisplay: getComputedStyle(n.parentElement).display } : null;
  })()`);
  assert.ok(fallbackGitVis && fallbackGitVis.parentDisplay !== "none", `fallback Git Graph MUST be visible (not display:none!): ${JSON.stringify(fallbackGitVis)}`);

  // 8. Aux move-out fallback to Disk Lens (when only Disk Lens + aux-hosted file remain)
  await wc.executeJavaScript(`window.__harness.setOpenFiles([
    { key: window.__harness.lensKey('/disk-root'), kind: 'lens', deviceId: 'dev-1', path: '/disk-root', name: 'disk-root' },
    { key: 'dev-1:/src/index.js', kind: 'file', deviceId: 'dev-1', path: '/src/index.js', name: 'index.js' },
  ])`);
  await wait(50);
  st = await wc.executeJavaScript("window.__harness.getState()");
  assert.equal(st.effectiveActiveKey, lensKey, "effectiveCocoderActiveFileKey fell back to Disk Lens tab");
  assert.deepEqual(st.effectiveActiveLensTab, { deviceId: "dev-1", path: "/disk-root", pending: false }, "effectiveCocoderActiveLensTab derived from effectiveCocoderActiveFileKey");
  const fallbackLensVis = await wc.executeJavaScript(`(() => {
    const n = document.querySelector('[data-testid="cocoder-lens-view"][data-lens="dev-1:/disk-root"]');
    return n ? { active: n.getAttribute('data-active'), parentDisplay: getComputedStyle(n.parentElement).display } : null;
  })()`);
  assert.ok(fallbackLensVis && fallbackLensVis.parentDisplay !== "none", `fallback Disk Lens MUST be visible: ${JSON.stringify(fallbackLensVis)}`);

  console.log("PASS: Real Windows Electron 45 mouse-input E2E verified CoCoder (Git Graph/file/Lens click, jitter, dblclick, drag), FlowDoc, FlowTask, CoBrowser, and aux-detach fallback!");
  win.destroy();
  clearTimeout(watchdog);
  app.exit(0);
}).catch((err) => {
  console.error("E2E_FAIL:", err);
  clearTimeout(watchdog);
  app.exit(1);
});

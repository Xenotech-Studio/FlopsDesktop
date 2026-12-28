// Real Electron DOM & Visual Verification for FlopsDesktop viewport centering:
// - Top capsule (.tabs) outer box horizontal centering in Settings & Chat modes
// - Settings constrained content (.settings-main-inner) horizontal centering
// - Full-width settings sections (agents, devices) unchanged right-pane fill
// - Scrollbar present vs absent, custom sidebar widths, 0/1/2/3 usage rings + update ring
// - Top-right widgets (empty / narrow / wide)
// - Windows 3 caption buttons hit-testing via document.elementFromPoint
// - macOS traffic light avoidance & real webFrame zoomFactor testing
// - Narrow window graceful fallback without clipping or overlap
//
// Runs directly under Electron (macOS OR Windows native repo):
//   ./node_modules/.bin/electron scripts/test-desktop-centering-electron.cjs --user-data-dir=/tmp/flops-probe-<uuid>
// Optional:
//   --screenshot-dir=/path/to/save/pngs

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { app, BrowserWindow } = require("electron");
const webpack = require("webpack");

const desktopRoot = path.resolve(__dirname, "..");

function parseArg(prefix) {
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : "";
}

const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), "flops-centering-probe-"));
const screenshotDir = parseArg("--screenshot-dir=") || path.join(probeDir, "screenshots");
fs.mkdirSync(screenshotDir, { recursive: true });

if (!process.argv.some((a) => a.startsWith("--user-data-dir="))) {
  app.setPath("userData", path.join(probeDir, "userData"));
}
app.setPath("cache", path.join(probeDir, "cache"));

function buildProbeBundle(outDir) {
  const entry = path.join(outDir, "entry.jsx");
  const html = path.join(outDir, "index.html");

  fs.writeFileSync(
    entry,
    `
import React, { useLayoutEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import ${JSON.stringify(path.join(desktopRoot, "src/app.css"))};
import ${JSON.stringify(path.join(desktopRoot, "src/theme-desktop.css"))};
import ${JSON.stringify(path.join(desktopRoot, "src/components/unified-nav-focus.css"))};
import SettingsTab from ${JSON.stringify(path.join(desktopRoot, "src/components/SettingsTab.jsx"))};
import DesktopUpdateCapsuleIndicator from ${JSON.stringify(path.join(desktopRoot, "src/components/DesktopUpdateCapsuleIndicator.jsx"))};
import {
  applyTopBarLayoutToElement,
  computeTopBarLayout,
  estimateMacTrafficLightSafeLeft,
  measureTopBarEndContentWidth,
  measureTopBarNaturalCapsuleWidth,
} from ${JSON.stringify(path.join(desktopRoot, "src/utils/desktopViewportCenterLayout.mjs"))};

const runtimeInfoSnapshot = {
  device_id: "dev_probe_centering",
  device_name: "Windows-XENO-PC",
  version: "0.2.69",
  capabilities: [
    "executor.command.exec",
    "executor.files.read",
    "executor.files.write",
    "executor.files.search",
    "executor.terminal",
    "executor.browser.console.v2",
    "executor.computer_use",
    "executor.subagent.models.v1",
    "executor.git.query.v1",
    "executor.skills.install",
  ],
  cursor_agent_available: true,
  coding_agents: {
    codex: { installed: true, proxy: "本机配置" },
    claude: { installed: true, proxy: "本机配置" },
    cursor: { installed: true, proxy: "会员桥接" },
    agy: { installed: true, proxy: "本机配置" },
  },
};
const runtimeInfoStore = {
  subscribe: () => () => {},
  getSnapshot: () => runtimeInfoSnapshot,
};

function MockUsageRing({ index }) {
  const r = 14;
  const c = 2 * Math.PI * r;
  return (
    <span className="subscription-usage-ring" role="img" aria-label={"Usage " + index} tabIndex={0}>
      <svg viewBox="0 0 32 32" width="32" height="32" aria-hidden="true">
        <circle className="subscription-usage-track" cx="16" cy="16" r={r} fill="none" strokeWidth="2" />
        <circle className="subscription-usage-remaining" cx="16" cy="16" r={r} fill="none" strokeWidth="2" strokeDasharray={(0.75 * c) + " " + c} transform="rotate(-90 16 16)" />
      </svg>
    </span>
  );
}

function ProbeHarness() {
  const [platform, setPlatform] = useState("win32");
  const [theme, setTheme] = useState("dark");
  const [activeTab, setActiveTab] = useState("settings");
  const [activeSection, setActiveSection] = useState("executor");
  const [usageRingCount, setUsageRingCount] = useState(1);
  const [updateMode, setUpdateMode] = useState("none"); // none | downloading | ready
  const [topRightWidgetWidth, setTopRightWidgetWidth] = useState(0);
  const [projectMode, setProjectMode] = useState(false);
  const [sidebarWidthOverride, setSidebarWidthOverride] = useState("");
  const [extraScrollSpacer, setExtraScrollSpacer] = useState(true);
  const [chatSidebarOpen, setChatSidebarOpen] = useState(true);

  const appTopBarRef = useRef(null);
  const appTopBarCenterRef = useRef(null);
  const appTopBarEndRef = useRef(null);

  useLayoutEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = theme;
    root.classList.toggle("electron-frameless-win", platform === "win32");
    root.classList.toggle("electron-macos-inset-titlebar", platform === "darwin");
  }, [platform, theme]);

  useLayoutEffect(() => {
    const topBarEl = appTopBarRef.current;
    const centerEl = appTopBarCenterRef.current;
    const endEl = appTopBarEndRef.current;
    if (!topBarEl || !centerEl) return undefined;

    const syncTopBarLayout = () => {
      const viewportWidth = document.documentElement.clientWidth || topBarEl.getBoundingClientRect().width || 0;
      if (viewportWidth <= 0) return;
      const capsuleNaturalWidth = measureTopBarNaturalCapsuleWidth(centerEl);
      const endContentWidth = measureTopBarEndContentWidth(endEl);
      const captionControlsEl = platform === "win32" ? document.querySelector(".window-caption-controls") : null;
      const captionControlsWidth = captionControlsEl ? captionControlsEl.getBoundingClientRect().width : 0;
      const macSafeLeft =
        platform === "darwin"
          ? estimateMacTrafficLightSafeLeft({
              outerWidth: window.outerWidth,
              innerWidth: window.innerWidth,
              outerHeight: window.outerHeight,
              innerHeight: window.innerHeight,
            })
          : 0;
      const layout = computeTopBarLayout({
        viewportWidth,
        capsuleNaturalWidth,
        endContentWidth,
        platform,
        captionControlsWidth,
        macSafeLeft,
      });
      applyTopBarLayoutToElement(topBarEl, layout);
    };

    syncTopBarLayout();
    const ro = new ResizeObserver(syncTopBarLayout);
    ro.observe(topBarEl);
    ro.observe(centerEl);
    if (centerEl.firstElementChild) ro.observe(centerEl.firstElementChild);
    if (endEl) {
      ro.observe(endEl);
      if (endEl.firstElementChild) ro.observe(endEl.firstElementChild);
    }
    const captionControlsEl = document.querySelector(".window-caption-controls");
    if (captionControlsEl) ro.observe(captionControlsEl);

    const mo = new MutationObserver(() => {
      if (centerEl.firstElementChild) ro.observe(centerEl.firstElementChild);
      if (endEl?.firstElementChild) ro.observe(endEl.firstElementChild);
      syncTopBarLayout();
    });
    mo.observe(centerEl, { childList: true, subtree: true, attributes: true });
    if (endEl) mo.observe(endEl, { childList: true, subtree: true, attributes: true });
    window.addEventListener("resize", syncTopBarLayout);
    return () => {
      ro.disconnect();
      mo.disconnect();
      window.removeEventListener("resize", syncTopBarLayout);
    };
  }, [platform, activeTab, usageRingCount, updateMode, topRightWidgetWidth, projectMode]);

  useLayoutEffect(() => {
    const sidebar = document.querySelector(".settings-sidebar");
    if (sidebar) {
      sidebar.style.width = sidebarWidthOverride || "";
    }
  }, [sidebarWidthOverride, activeTab, activeSection]);

  useLayoutEffect(() => {
    window.__probeSetState = (patch) => {
      if ("platform" in patch) setPlatform(patch.platform);
      if ("theme" in patch) setTheme(patch.theme);
      if ("activeTab" in patch) setActiveTab(patch.activeTab);
      if ("activeSection" in patch) setActiveSection(patch.activeSection);
      if ("usageRingCount" in patch) setUsageRingCount(patch.usageRingCount);
      if ("updateMode" in patch) setUpdateMode(patch.updateMode);
      if ("topRightWidgetWidth" in patch) setTopRightWidgetWidth(patch.topRightWidgetWidth);
      if ("projectMode" in patch) setProjectMode(patch.projectMode);
      if ("sidebarWidthOverride" in patch) setSidebarWidthOverride(patch.sidebarWidthOverride);
      if ("extraScrollSpacer" in patch) setExtraScrollSpacer(patch.extraScrollSpacer);
      if ("chatSidebarOpen" in patch) setChatSidebarOpen(patch.chatSidebarOpen);
    };
  }, []);

  const updateState =
    updateMode === "downloading"
      ? { status: "downloading", availableVersion: "0.3.1", progress: { percent: 45, transferred: 4500000, total: 10000000 } }
      : updateMode === "ready"
        ? { status: "downloaded", downloadedVersion: "0.3.1", installing: false }
        : { status: "idle" };

  return (
    <div className="app-page">
      <div className="app-shell">
        {platform === "win32" ? (
          <div className="window-caption-row">
            <div className="window-drag-strip" />
            <div className="window-caption-controls" role="toolbar" aria-label="窗口">
              <button type="button" className="window-caption-btn" data-cap="min" aria-label="最小化">
                <span className="window-caption-glyph">−</span>
              </button>
              <button type="button" className="window-caption-btn" data-cap="max" aria-label="最大化">
                <span className="window-caption-glyph">□</span>
              </button>
              <button type="button" className="window-caption-btn window-caption-btn-close" data-cap="close" aria-label="关闭">
                <span className="window-caption-glyph">×</span>
              </button>
            </div>
          </div>
        ) : null}
        {platform === "darwin" ? <div className="window-macos-drag-strip" aria-hidden="true" /> : null}
        <div className="app-content">
          <div className="app-top-bar" ref={appTopBarRef}>
            <div className="app-top-bar__start" aria-hidden="true" />
            <div className="app-top-bar__center" ref={appTopBarCenterRef}>
              {projectMode && activeTab === "chat" ? (
                <div className="tabs tabs--project">
                  <div className="project-nav-chip">
                    <span className="project-nav-chip-label">Flops Workspace</span>
                  </div>
                  <span className="project-nav-divider" aria-hidden="true" />
                  <div className="project-nav-tabs" role="tablist">
                    <button type="button" className="tab-button is-active">Chats</button>
                    <button type="button" className="tab-button">Tasks</button>
                    <button type="button" className="tab-button">Info</button>
                  </div>
                </div>
              ) : (
                <div className="main-mode-bar">
                  <div className="tabs">
                    <button type="button" onClick={() => setActiveTab("chat")} className={"tab-button" + (activeTab === "chat" ? " is-active" : "")}>Chat</button>
                    <button type="button" onClick={() => setActiveTab("browser")} className={"tab-button" + (activeTab === "browser" ? " is-active" : "")}>浏览器</button>
                    <button type="button" onClick={() => setActiveTab("settings")} className={"tab-button" + (activeTab === "settings" ? " is-active" : "")}>设置</button>
                    {Array.from({ length: usageRingCount }).map((_, idx) => (
                      <MockUsageRing key={idx} index={idx} />
                    ))}
                    <DesktopUpdateCapsuleIndicator updateState={updateState} onInstallUpdate={() => {}} onRetryUpdate={() => {}} />
                  </div>
                </div>
              )}
            </div>
            <div className="app-top-bar__end" ref={appTopBarEndRef}>
              {topRightWidgetWidth > 0 ? (
                <div className="topbar-widgets topbar-widgets--top-right">
                  <div
                    className="topbar-widget-item"
                    style={{
                      width: topRightWidgetWidth + "px",
                      height: "32px",
                      borderRadius: "999px",
                      border: "1px solid var(--color-border)",
                      padding: "0 10px",
                      fontSize: "12px",
                      whiteSpace: "nowrap",
                    }}
                  >
                    CPU 24% · MEM 61%
                  </div>
                </div>
              ) : null}
            </div>
          </div>

          {activeTab === "chat" ? (
            <div className="chat-tab-layout" data-probe-chat="true">
              <div className="chat-tab-body">
                {chatSidebarOpen ? (
                  <aside style={{ width: "260px", flexShrink: 0, borderRight: "1px solid var(--color-border)", padding: "12px" }}>
                    <div style={{ fontSize: "13px", opacity: 0.7 }}>全部对话</div>
                  </aside>
                ) : null}
                <div className="chat-tab-main">
                  <div className="chat-area" style={{ flex: 1, display: "flex", justifyContent: "center", alignItems: "center" }}>
                    <div data-probe-chat-body="true" style={{ width: "min(640px, 100%)", padding: "24px", border: "1px solid var(--color-border)", borderRadius: "12px" }}>
                      Chat Body Unchanged
                    </div>
                  </div>
                </div>
              </div>
            </div>
          ) : null}

          {activeTab === "settings" ? (
            <SettingsTab
              coreApi={{ platform }}
              activeSection={activeSection}
              onSectionChange={setActiveSection}
              onExitSettings={() => setActiveTab("chat")}
              modelConfigForSettings={{ allowlist_provider_catalog: [], model_capabilities: {}, model_thinking_strengths: {} }}
              defaultModel="gpt-5"
              defaultModelOptions={[{ value: "gpt-5", label: "GPT-5" }]}
              allowlistSelectedIds={[]}
              allowlistProviderKeys={[]}
              allowlistProvidersExpanded={{}}
              startupSetting={{ enabled: false, supported: true }}
              windowCloseBehavior={{ minimizeToTray: true, supported: true }}
              appIcon={{ current: "default", supported: true }}
              appIconOptions={[{ id: "default", label: "默认" }]}
              appearanceMode="dark"
              appVersion="0.2.69"
              updateStatus="idle"
              versionHistory={[]}
              changelogByVersion={{}}
              runtimeInfoStore={runtimeInfoStore}
              runtimeUp={true}
              executorWorkspaceRoot="D:\\\\Projects"
              executorAllowOutside={true}
              session={{ user_id: "probe-user", server_base_url: "http://127.0.0.1:1" }}
              onLogout={() => {}}
            />
          ) : null}

          {activeTab === "settings" && extraScrollSpacer ? (
            <style>{".settings-main:not(.settings-main--agents) .settings-sections::after { content: ''; display: block; height: 1400px; flex-shrink: 0; }"}</style>
          ) : null}
        </div>
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")).render(<ProbeHarness />);
`,
    "utf8",
  );

  fs.writeFileSync(
    html,
    `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>FlopsDesktop Centering Probe</title>
</head>
<body>
  <div id="root"></div>
  <script src="./bundle.js"></script>
</body>
</html>`,
    "utf8",
  );

  return new Promise((resolve, reject) => {
    const compiler = webpack({
      mode: "development",
      devtool: false,
      context: desktopRoot,
      entry,
      output: {
        path: outDir,
        filename: "bundle.js",
      },
      resolve: {
        extensions: [".js", ".jsx", ".mjs", ".json"],
        alias: {
          "@": path.join(desktopRoot, "src"),
          "@flops/overlay-events": path.join(desktopRoot, "src/flowtask-core/ui/overlay/overlayEvents.js"),
        },
        modules: [path.join(desktopRoot, "node_modules"), "node_modules"],
      },
      resolveLoader: {
        modules: [path.join(desktopRoot, "node_modules"), "node_modules"],
      },
      module: {
        rules: [
          {
            test: /\.(js|jsx|mjs)$/,
            exclude: /node_modules/,
            use: {
              loader: "babel-loader",
              options: {
                presets: [
                  "@babel/preset-env",
                  ["@babel/preset-react", { runtime: "automatic" }],
                ],
              },
            },
          },
          {
            test: /\.css$/,
            use: ["style-loader", "css-loader"],
          },
          {
            test: /\.(png|jpe?g|gif|svg|woff2?|ttf|eot|ico)$/i,
            type: "asset/inline",
          },
        ],
      },
    });
    compiler.run((err, stats) => {
      compiler.close(() => {});
      if (err) return reject(err);
      if (stats.hasErrors()) {
        return reject(new Error(stats.toString({ errors: true, chunks: false })));
      }
      resolve(html);
    });
  });
}

async function waitFrames(win, count = 4) {
  await win.webContents.executeJavaScript(`
    new Promise((resolve) => {
      let n = ${count};
      const step = () => (--n <= 0 ? resolve() : requestAnimationFrame(step));
      requestAnimationFrame(step);
    })
  `);
}

async function setState(win, patch) {
  await win.webContents.executeJavaScript(`window.__probeSetState(${JSON.stringify(patch)})`);
  await waitFrames(win, 5);
}

async function resizeContent(win, width, height) {
  win.setContentSize(width, height);
  await new Promise((r) => setTimeout(r, 80));
  await waitFrames(win, 5);
}

async function measure(win) {
  return win.webContents.executeJavaScript(`(() => {
    const vw = document.documentElement.clientWidth;
    const vh = document.documentElement.clientHeight;
    const vpCenter = vw / 2;
    const topBar = document.querySelector(".app-top-bar");
    const tabs = document.querySelector(".app-top-bar__center .tabs");
    const endWidgets = document.querySelector(".app-top-bar__end .topbar-widgets");
    const capControls = document.querySelector(".window-caption-controls");
    const sidebar = document.querySelector(".settings-sidebar");
    const settingsMain = document.querySelector(".settings-main");
    const settingsInner = document.querySelector(".settings-main-inner");

    const rectOf = (el) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return {
        left: r.left,
        right: r.right,
        top: r.top,
        bottom: r.bottom,
        width: r.width,
        height: r.height,
        mid: (r.left + r.right) / 2,
      };
    };

    const captionHits = [];
    if (capControls) {
      for (const btn of capControls.querySelectorAll(".window-caption-btn")) {
        const r = btn.getBoundingClientRect();
        const cap = btn.getAttribute("data-cap");
        for (const [label, fy] of [["top", 0.2], ["mid", 0.5], ["bot", 0.85]]) {
          const x = r.left + r.width / 2;
          const y = r.top + r.height * fy;
          const hit = document.elementFromPoint(x, y);
          const ok = Boolean(hit && (hit === btn || btn.contains(hit)));
          captionHits.push({ cap, label, x, y, ok, hitClass: hit?.className || hit?.tagName || "null" });
        }
      }
    }

    return {
      vw,
      vh,
      vpCenter,
      docOverflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      topBarDataset: topBar ? { ...topBar.dataset } : null,
      tabs: rectOf(tabs),
      tabsDelta: tabs ? ((tabs.getBoundingClientRect().left + tabs.getBoundingClientRect().right) / 2 - vpCenter) : null,
      endWidgets: rectOf(endWidgets),
      endWidgetsOverflowX: endWidgets ? endWidgets.scrollWidth - endWidgets.clientWidth : 0,
      capControls: rectOf(capControls),
      captionHits,
      sidebar: rectOf(sidebar),
      settingsMain: settingsMain ? {
        ...rectOf(settingsMain),
        clientWidth: settingsMain.clientWidth,
        offsetWidth: settingsMain.offsetWidth,
        scrollbarWidth: settingsMain.offsetWidth - settingsMain.clientWidth,
        scrollHeight: settingsMain.scrollHeight,
        clientHeight: settingsMain.clientHeight,
        overflowX: settingsMain.scrollWidth - settingsMain.clientWidth,
        dataset: { ...settingsMain.dataset },
      } : null,
      settingsInner: rectOf(settingsInner),
      settingsInnerDelta: settingsInner ? ((settingsInner.getBoundingClientRect().left + settingsInner.getBoundingClientRect().right) / 2 - vpCenter) : null,
    };
  })()`);
}

async function capture(win, filename) {
  const img = await win.webContents.capturePage();
  const out = path.join(screenshotDir, filename);
  fs.writeFileSync(out, img.toPNG());
  return out;
}

function rectsOverlap(a, b, tol = 0.5) {
  if (!a || !b) return false;
  return a.left < b.right - tol && a.right > b.left + tol && a.top < b.bottom - tol && a.bottom > b.top + tol;
}

app.whenReady().then(async () => {
  let win;
  const failures = [];
  const check = (cond, msg) => {
    if (!cond) {
      failures.push(msg);
      console.error("FAIL:", msg);
    } else {
      console.log("PASS:", msg);
    }
  };

  try {
    const htmlPath = await buildProbeBundle(probeDir);
    win = new BrowserWindow({
      width: 1920,
      height: 1032,
      useContentSize: true,
      show: false,
      frame: false,
      enableLargerThanScreen: true,
      webPreferences: {
        contextIsolation: false,
        nodeIntegration: false,
      },
    });

    win.webContents.on("console-message", (_e, level, message, line, sourceId) => {
      if (level >= 2) console.error(`[renderer:${level}] ${message} (${sourceId}:${line})`);
    });
    await win.loadFile(htmlPath);
    await waitFrames(win, 6);

    // 1. Windows 1920x1032 (matching Windows screenshot widescreen!) — Executor with scrollbar + 1 usage ring
    await setState(win, {
      platform: "win32",
      theme: "dark",
      activeTab: "settings",
      activeSection: "executor",
      usageRingCount: 1,
      updateMode: "none",
      topRightWidgetWidth: 0,
      extraScrollSpacer: true,
    });
    await resizeContent(win, 1920, 1032);
    let m = await measure(win);
    check(Math.abs(m.tabsDelta) <= 1, `Win 1920 Executor: |tabsDelta| <= 1 (got ${m.tabsDelta.toFixed(2)}px, vw=${m.vw})`);
    check(Math.abs(m.settingsInnerDelta) <= 1, `Win 1920 Executor: |innerDelta| <= 1 (got ${m.settingsInnerDelta.toFixed(2)}px, sb=${m.settingsMain.scrollbarWidth}px)`);
    check(Math.abs(m.settingsMain.right - m.vw) <= 1, `Win 1920 Executor: scrollbar stays at right edge of settings-main (${m.settingsMain.right} vs ${m.vw})`);
    check(m.captionHits.every((h) => h.ok), `Win 1920 Executor: all 3 caption buttons hit-test cleanly (${JSON.stringify(m.captionHits.filter((h) => !h.ok))})`);
    check(m.settingsInner.left >= m.sidebar.right + 27, `Win 1920 Executor: body clear of sidebar`);
    await capture(win, "win-1920-settings-executor.png");

    // 2. Windows 1920 without scrollbar (short content) — still <= 1px
    await setState(win, { extraScrollSpacer: false, activeSection: "account" });
    m = await measure(win);
    check(Math.abs(m.settingsInnerDelta) <= 1, `Win 1920 Account (no scrollbar): |innerDelta| <= 1 (got ${m.settingsInnerDelta.toFixed(2)}px, sb=${m.settingsMain.scrollbarWidth}px)`);

    // 3. Windows 1920 multiple settings pages: general (680), models (720), skills (640), desktop (680), agents (full), devices (full)
    await setState(win, { extraScrollSpacer: true });
    for (const sec of ["general", "models", "skills", "desktop", "updates"]) {
      await setState(win, { activeSection: sec });
      m = await measure(win);
      check(Math.abs(m.settingsInnerDelta) <= 1, `Win 1920 section=${sec}: |innerDelta| <= 1 (got ${m.settingsInnerDelta.toFixed(2)}px, w=${m.settingsInner.width.toFixed(1)}px)`);
      check(Math.abs(m.tabsDelta) <= 1, `Win 1920 section=${sec}: |tabsDelta| <= 1 (got ${m.tabsDelta.toFixed(2)}px)`);
    }
    for (const fullSec of ["agents", "devices"]) {
      await setState(win, { activeSection: fullSec });
      m = await measure(win);
      check(m.settingsMain.dataset.settingsViewportCenter === "full", `Win 1920 section=${fullSec}: stays full-width mode`);
      check(m.settingsInner.width > 1400, `Win 1920 section=${fullSec}: fills right pane (${m.settingsInner.width.toFixed(1)}px)`);
    }

    // 4. Custom wider sidebar (320px) — proves design uses real container size, not hardcoded calc(60px+10%)
    await setState(win, { activeSection: "executor", sidebarWidthOverride: "320px" });
    m = await measure(win);
    check(Math.abs(m.sidebar.width - 320) <= 1, `Win 1920 custom 320px sidebar applied (${m.sidebar.width.toFixed(1)}px)`);
    check(Math.abs(m.settingsInnerDelta) <= 1, `Win 1920 custom 320px sidebar: |innerDelta| <= 1 (got ${m.settingsInnerDelta.toFixed(2)}px)`);
    await setState(win, { sidebarWidthOverride: "" });

    // 5. Windows 0 / 1 / 2 / 3 usage rings + downloading/ready update ring + top-right widgets at 1440
    await resizeContent(win, 1440, 900);
    for (const cfg of [
      { usageRingCount: 0, updateMode: "none", topRightWidgetWidth: 0 },
      { usageRingCount: 1, updateMode: "downloading", topRightWidgetWidth: 0 },
      { usageRingCount: 2, updateMode: "ready", topRightWidgetWidth: 160 },
      { usageRingCount: 3, updateMode: "ready", topRightWidgetWidth: 160 },
    ]) {
      await setState(win, { activeSection: "general", ...cfg });
      m = await measure(win);
      check(Math.abs(m.tabsDelta) <= 1, `Win 1440 rings=${cfg.usageRingCount} upd=${cfg.updateMode} wid=${cfg.topRightWidgetWidth}: |tabsDelta| <= 1 (got ${m.tabsDelta.toFixed(2)}px)`);
      check(Math.abs(m.settingsInnerDelta) <= 1, `Win 1440 rings=${cfg.usageRingCount}: |innerDelta| <= 1 (got ${m.settingsInnerDelta.toFixed(2)}px)`);
      check(!rectsOverlap(m.tabs, m.capControls), `Win 1440 rings=${cfg.usageRingCount}: tabs clear of caption controls`);
      if (m.endWidgets) {
        check(!rectsOverlap(m.endWidgets, m.capControls), `Win 1440 wid=${cfg.topRightWidgetWidth}: widgets clear of caption controls`);
        check(!rectsOverlap(m.tabs, m.endWidgets), `Win 1440 wid=${cfg.topRightWidgetWidth}: tabs clear of widgets`);
      }
    }
    await capture(win, "win-1440-settings-multi-rings-widgets.png");

    // 6. Chat mode (both sidebar open and closed) + Project mode on Windows 1440
    await setState(win, { activeTab: "chat", usageRingCount: 2, updateMode: "ready", topRightWidgetWidth: 140, projectMode: false, chatSidebarOpen: true });
    m = await measure(win);
    check(Math.abs(m.tabsDelta) <= 1, `Win 1440 Chat mode (sidebar open): |tabsDelta| <= 1 (got ${m.tabsDelta.toFixed(2)}px)`);
    await capture(win, "win-1440-chat.png");

    await setState(win, { chatSidebarOpen: false });
    m = await measure(win);
    check(Math.abs(m.tabsDelta) <= 1, `Win 1440 Chat mode (sidebar closed): |tabsDelta| <= 1 (got ${m.tabsDelta.toFixed(2)}px)`);

    await setState(win, { projectMode: true });
    m = await measure(win);
    check(Math.abs(m.tabsDelta) <= 1, `Win 1440 Project mode: |tabsDelta| <= 1 (got ${m.tabsDelta.toFixed(2)}px)`);

    // 7. Windows 1024, 768, 600, 480, 380 — progressive relaxation & zero overlap / zero clipping
    await setState(win, { activeTab: "settings", activeSection: "executor", projectMode: false, usageRingCount: 2, updateMode: "ready", topRightWidgetWidth: 0 });
    await resizeContent(win, 1024, 768);
    m = await measure(win);
    check(Math.abs(m.tabsDelta) <= 1, `Win 1024 Executor: |tabsDelta| <= 1 (got ${m.tabsDelta.toFixed(2)}px)`);
    check(Math.abs(m.settingsInnerDelta) <= 1, `Win 1024 Executor (640px): |innerDelta| <= 1 (got ${m.settingsInnerDelta.toFixed(2)}px)`);
    await capture(win, "win-1024-settings-executor.png");

    // Win 1024 Models (720px) — idealLeft=152 < sidebar+pad (~190) -> clamps cleanly without overlapping sidebar
    await setState(win, { activeSection: "models" });
    m = await measure(win);
    check(m.settingsInner.left >= m.sidebar.right + 27, `Win 1024 Models (720px): relaxes cleanly clear of sidebar (left=${m.settingsInner.left.toFixed(1)}, sidebarRight=${m.sidebar.right.toFixed(1)})`);
    check(m.settingsMain.overflowX <= 1, `Win 1024 Models: no horizontal overflow (${m.settingsMain.overflowX})`);

    await setState(win, { activeSection: "executor" });
    for (const [w, h, shot] of [
      [768, 720, "win-768-settings.png"],
      [600, 720, "win-600-settings-narrow.png"],
      [480, 720, "win-480-settings-narrow.png"],
      [380, 720, "win-380-settings-ultra-narrow.png"],
    ]) {
      await resizeContent(win, w, h);
      m = await measure(win);
      check(!rectsOverlap(m.tabs, m.capControls), `Win ${w}: tabs do not overlap Windows caption controls`);
      check(m.tabs.left >= 0 && m.tabs.right <= m.vw + 0.5, `Win ${w}: tabs within viewport [${m.tabs.left.toFixed(1)}, ${m.tabs.right.toFixed(1)}] / ${m.vw}`);
      check(m.settingsInner.left >= m.sidebar.right - 0.5, `Win ${w}: body does not overlap sidebar`);
      check(m.settingsInner.right <= m.vw + 0.5, `Win ${w}: body does not overflow viewport right`);
      check(m.captionHits.every((h) => h.ok), `Win ${w}: caption buttons remain clickable`);
      check(m.docOverflowX <= 1, `Win ${w}: no document horizontal overflow (${m.docOverflowX})`);
      if (shot) await capture(win, shot);
    }

    // 8. macOS mode: 1440, 1024, 768, 540, 420 + real webFrame zoom (0.8, 1.0, 1.25)
    await setState(win, { platform: "darwin", theme: "dark", activeTab: "settings", activeSection: "executor", usageRingCount: 2, updateMode: "ready", topRightWidgetWidth: 140 });
    await resizeContent(win, 1440, 900);
    m = await measure(win);
    check(Math.abs(m.tabsDelta) <= 1, `macOS 1440 Settings: |tabsDelta| <= 1 (got ${m.tabsDelta.toFixed(2)}px)`);
    check(Math.abs(m.settingsInnerDelta) <= 1, `macOS 1440 Settings: |innerDelta| <= 1 (got ${m.settingsInnerDelta.toFixed(2)}px)`);
    check(m.tabs.left >= 76, `macOS 1440 Settings: tabs clear of traffic lights (left=${m.tabs.left.toFixed(1)})`);
    await capture(win, "mac-1440-settings.png");

    // macOS real zoom tests (0.8x and 1.25x on 1440x900)
    for (const zf of [0.8, 1.25, 1.0]) {
      win.webContents.setZoomFactor(zf);
      await new Promise((r) => setTimeout(r, 100));
      await waitFrames(win, 5);
      m = await measure(win);
      check(Math.abs(m.tabsDelta) <= 1, `macOS 1440 zoom=${zf}: |tabsDelta| <= 1 (got ${m.tabsDelta.toFixed(2)}px, vw=${m.vw})`);
      check(Math.abs(m.settingsInnerDelta) <= 1, `macOS 1440 zoom=${zf}: |innerDelta| <= 1 (got ${m.settingsInnerDelta.toFixed(2)}px, vw=${m.vw})`);
    }

    // macOS narrow widths (traffic lights avoidance)
    await setState(win, { topRightWidgetWidth: 0 });
    for (const [w, h, shot] of [
      [768, 720, "mac-768-settings.png"],
      [540, 720, "mac-540-settings-narrow.png"],
      [420, 720, null],
    ]) {
      await resizeContent(win, w, h);
      m = await measure(win);
      const below = m.topBarDataset.topBarBelowControls === "true";
      if (!below) {
        check(m.tabs.left >= 75.5, `macOS ${w} overlaid: tabs clear of traffic lights (left=${m.tabs.left.toFixed(1)})`);
      } else {
        check(m.tabs.top >= 28, `macOS ${w} below controls: tabs sit below macOS drag strip (top=${m.tabs.top.toFixed(1)})`);
      }
      check(m.tabs.left >= 0 && m.tabs.right <= m.vw + 0.5, `macOS ${w}: tabs within viewport`);
      check(m.settingsInner.left >= m.sidebar.right - 0.5, `macOS ${w}: body clear of sidebar`);
      check(m.docOverflowX <= 1, `macOS ${w}: no document horizontal overflow`);
      if (shot) await capture(win, shot);
    }

    console.log("SCREENSHOT_DIR:", screenshotDir);
    if (failures.length > 0) {
      console.error(`TOTAL FAILURES: ${failures.length}`);
      process.exitCode = 1;
    } else {
      console.log("ALL ELECTRON CENTERING CHECKS PASSED!");
    }
  } catch (err) {
    console.error(err);
    process.exitCode = 1;
  } finally {
    if (win && !win.isDestroyed()) win.destroy();
    app.exit(process.exitCode || 0);
  }
});

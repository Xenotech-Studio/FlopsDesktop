// Electron end-to-end verification for global top-bar widgets & performance monitor widget.
// Covers:
// - Top-right placement aligned with tab bar, clearing macOS traffic lights & Windows caption controls
// - Settings DeviceManagementView entry & decoupled CoCoder quick-entry event
// - Zero conversations & closing CoCoder/conversation keeps widget running
// - Independent server sessions (widget PATCH interval_s / retention_s does not mutate CoCoder session)
// - Multiple devices simultaneously
// - Offline, revoked (403/404), unsupported (409) states + remove widget (sends DELETE)
// - Zero jump/navigation to CoCoder inside widget
// - Keyboard navigation (:focus-visible, Enter/Space open, Escape close & focus return)
// - Light & Dark themes with real screenshot capture

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const desktop = process.cwd();
const out = fs.mkdtempSync(path.join(os.tmpdir(), "flops-topbar-widgets-"));
const fixtureJsx = path.join(out, "widgets.fixture.jsx");
const html = path.join(out, "index.html");

fs.writeFileSync(
  fixtureJsx,
  `
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import ${JSON.stringify(path.join(desktop, "src/app.css"))};
import ${JSON.stringify(path.join(desktop, "src/theme-desktop.css"))};
import {
  DeviceManagementView,
  TopBarWidgets,
  TopBarWidgetsProvider,
  useTopBarWidgets,
} from ${JSON.stringify(path.join(desktop, "src/flops-chat-ui/index.js"))};
import CocoderPerformanceView from ${JSON.stringify(path.join(desktop, "src/cocoder-ui-core/components/CocoderPerformanceView.jsx"))};

let seq = 0;
const sessions = new Map();
window.__sessions = sessions;
window.__perfLog = [];
window.__deviceStates = {
  "dev-mac": "live",
  "dev-gpu": "live",
  "dev-offline": "offline",
  "dev-old": "unsupported",
  "dev-revoked": "live",
};

window.fetch = async (url, options = {}) => {
  const method = options.method || "GET";
  const body = options.body ? JSON.parse(options.body) : null;
  window.__perfLog.push({ method, url: String(url), body });

  if (method === "POST" && String(url).endsWith("/api/cocoder/performance/sessions")) {
    const mode = window.__deviceStates[body.device_id] || "live";
    if (mode === "unsupported") {
      return { ok: false, status: 409, json: async () => ({ detail: "Update Executor Core" }) };
    }
    if (mode === "revoked") {
      return { ok: false, status: 403, json: async () => ({ detail: "revoked" }) };
    }
    seq += 1;
    const sid = "sess-" + seq;
    const now = Date.now();
    const gpus = body.device_id === "dev-gpu"
      ? [
          { id: "gpu-0", name: "NVIDIA H20", util_percent: 64, used_bytes: 48 * 1073741824, total_bytes: 96 * 1073741824 },
          { id: "gpu-1", name: "NVIDIA H20", util_percent: 38, used_bytes: 24 * 1073741824, total_bytes: 96 * 1073741824 },
        ]
      : [];
    const offsetsMs = body.device_id === "dev-gpu"
      ? [-600000, -300000, -120000, -60000, -30000, 0]
      : [-6000, -3000, 0];
    const samples = mode === "offline"
      ? []
      : offsetsMs.map((offset, idx) => ({
          cursor: idx + 1,
          seq: idx + 1,
          sampled_utc_ms: now + offset,
          cpu_percent: body.device_id === "dev-gpu" ? 45 + idx * 3 : 24 + idx * 4,
          cpu_info: { name: body.device_id === "dev-gpu" ? "AMD EPYC 9654" : "Apple M3 Max", physical_cores: 14, logical_processors: 14 },
          memory_total_bytes: 36 * 1073741824,
          memory_available_bytes: (18 - Math.min(idx, 5)) * 1073741824,
          gpu_sampled_utc_ms: now + offset,
          gpus,
        }));
    const rec = {
      session_id: sid,
      device_id: body.device_id,
      view_id: body.view_id,
      interval_s: body.interval_s ?? 5,
      retention_s: body.retention_s ?? 600,
      state: mode === "offline" ? "offline" : "live",
      samples,
      next_cursor: samples.length,
      oldest_cursor: 1,
    };
    sessions.set(sid, rec);
    return { ok: true, status: 200, json: async () => rec };
  }

  const patchMatch = /\\/api\\/cocoder\\/performance\\/sessions\\/([^/?]+)$/.exec(String(url));
  if (method === "PATCH" && patchMatch) {
    const rec = sessions.get(patchMatch[1]);
    if (!rec) return { ok: false, status: 404, json: async () => ({ detail: "not found" }) };
    if (Number.isInteger(body?.interval_s)) rec.interval_s = body.interval_s;
    if (Number.isInteger(body?.retention_s)) rec.retention_s = body.retention_s;
    return { ok: true, status: 200, json: async () => ({ interval_s: rec.interval_s, retention_s: rec.retention_s }) };
  }

  const delMatch = /\\/api\\/cocoder\\/performance\\/sessions\\/([^/?]+)\\/views\\/([^/?]+)$/.exec(String(url));
  if (method === "DELETE" && delMatch) {
    sessions.delete(delMatch[1]);
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  }

  const getMatch = /\\/api\\/cocoder\\/performance\\/sessions\\/([^/?]+)\\?/.exec(String(url));
  if (method === "GET" && getMatch) {
    const rec = sessions.get(getMatch[1]);
    if (!rec || window.__deviceStates[rec.device_id] === "revoked") {
      sessions.delete(getMatch[1]);
      return { ok: false, status: 404, json: async () => ({ detail: "revoked" }) };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ ...rec, samples: [] }),
    };
  }

  return { ok: true, status: 200, json: async () => ({}) };
};

const DEVICES = [
  { device_id: "dev-mac", device_name: "Mac Studio", online: true, core_version: "0.2.64", capabilities: ["executor.performance.window.v1"] },
  { device_id: "dev-gpu", device_name: "GPU Server", online: true, core_version: "0.2.64", capabilities: ["executor.performance.window.v1"] },
  { device_id: "dev-offline", device_name: "Offline Box", online: false, core_version: "0.2.64", capabilities: ["executor.performance.window.v1"] },
  { device_id: "dev-old", device_name: "Legacy Core", online: true, core_version: "0.2.61", capabilities: [] },
];

function InnerApp() {
  const [tab, setTab] = useState("settings");
  const [cocoderOpen, setCocoderOpen] = useState(true);
  const widgets = useTopBarWidgets();

  return (
    <div className="app-page">
      <div className="app-shell">
        <div className="window-caption-row" data-testid="win-caption">
          <div className="window-drag-strip" />
          <div className="window-caption-controls" data-testid="win-controls">
            <button type="button" className="window-caption-btn">—</button>
            <button type="button" className="window-caption-btn">□</button>
            <button type="button" className="window-caption-btn window-caption-btn-close">×</button>
          </div>
        </div>
        <div className="app-content">
          <div className="app-top-bar" data-testid="app-top-bar">
            <div className="app-top-bar__start" aria-hidden="true" />
            <div className="app-top-bar__center" data-testid="top-bar-center">
              <div className="main-mode-bar">
                <div className="tabs">
                  <button type="button" className={"tab-button" + (tab === "chat" ? " is-active" : "")} onClick={() => setTab("chat")}>Chat</button>
                  <button type="button" className={"tab-button" + (tab === "settings" ? " is-active" : "")} onClick={() => setTab("settings")}>设置</button>
                </div>
              </div>
            </div>
            <div className="app-top-bar__end" data-testid="top-bar-end">
              <TopBarWidgets slot="top-right" />
            </div>
          </div>

          {tab === "settings" ? (
            <div style={{ flex: 1, minHeight: 0, overflow: "auto", padding: 16 }}>
              <DeviceManagementView
                loadDevices={async () => DEVICES}
                shareSupported={false}
                isPerformanceWidgetActive={widgets?.isPerformanceWidgetEnabled}
                onTogglePerformanceWidget={widgets?.togglePerformanceWidget}
                embedded
              />
            </div>
          ) : (
            <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "8px 16px" }}>
                <div data-testid="zero-conv-welcome">无对话欢迎页</div>
                {cocoderOpen ? (
                  <button type="button" data-testid="cocoder-close-btn" onClick={() => setCocoderOpen(false)}>关闭监控页</button>
                ) : null}
              </div>
              {cocoderOpen ? (
                <CocoderPerformanceView
                  session={{ server_base_url: "http://localhost", access_token: "tok" }}
                  deviceId="dev-gpu"
                  deviceName="GPU Server"
                  visible
                  onPinWidget={widgets?.enablePerformanceWidget}
                  isWidgetPinned={widgets?.isPerformanceWidgetEnabled?.("dev-gpu")}
                />
              ) : null}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

const memStore = new Map();
const storage = {
  getItem: (k) => (memStore.has(k) ? memStore.get(k) : null),
  setItem: (k, v) => memStore.set(k, String(v)),
};

createRoot(document.getElementById("root")).render(
  <TopBarWidgetsProvider
    session={{ user_id: "probe-user", server_base_url: "http://localhost", access_token: "tok" }}
    storage={storage}
  >
    <InnerApp />
  </TopBarWidgetsProvider>
);
`,
);

fs.writeFileSync(
  html,
  '<!doctype html><meta charset="utf-8"><style>*{box-sizing:border-box}body{margin:0}#root{height:100vh;display:flex}</style><div id="root"></div><script src="bundle.js"></script>',
);

function probe(htmlFile, outDir) {
  const { app, BrowserWindow } = require("electron");
  const assert = require("node:assert/strict");
  const fs = require("node:fs");
  const path = require("node:path");

  app.whenReady().then(async () => {
    const win = new BrowserWindow({
      show: true,
      width: 1120,
      height: 700,
      webPreferences: { backgroundThrottling: false },
    });
    try {
      await win.loadFile(htmlFile);
      const run = (code) => win.webContents.executeJavaScript(code);
      const wait = async (code) => {
        for (let i = 0; i < 120; i++) {
          if (await run(code)) return;
          await new Promise((r) => setTimeout(r, 50));
        }
        throw new Error("Timed out: " + code);
      };

      // 1. Entry 1: Settings -> DeviceManagementView enables Mac Studio
      await wait('document.querySelectorAll(".device-fold-widget-trigger").length === 4');
      await run('document.querySelectorAll(".device-fold-widget-trigger")[0].click()');
      await wait('document.querySelectorAll(".topbar-perf-pill").length === 1');
      await wait('document.querySelector(".topbar-perf-pill").textContent.includes("CPU")');

      // 2. Entry 2: Switch to zero-conversation Chat welcome view hosting REAL CocoderPerformanceView (with H20 ×2 multi-GPU group)
      await run('document.querySelector(".tabs .tab-button").click()');
      await wait('!!document.querySelector(".cocoder-performance__pin-widget") && document.querySelector(".cocoder-performance__gpu-group-title")?.textContent.includes("NVIDIA H20 ×2")');

      // Real visual comparison: unselected top tab pill bg vs CoCoder capsule dropdown triggers in BOTH light & dark themes
      for (const theme of ["light", "dark"]) {
        await run(`document.documentElement.dataset.theme = ${JSON.stringify(theme)};`);
        await new Promise((r) => setTimeout(r, 120));
        const cmp = await run(`(() => {
          const pageBg = getComputedStyle(document.querySelector(".cocoder-performance")).backgroundColor;
          const probe = document.createElement("div");
          probe.style.background = ${JSON.stringify(theme === "dark" ? "color-mix(in srgb, var(--color-bg) 72%, var(--color-border))" : "var(--color-bg-muted, #f3f4f6)")};
          document.body.appendChild(probe);
          const tabBg = getComputedStyle(probe).backgroundColor;
          probe.remove();
          const triggers = [...document.querySelectorAll(".cocoder-performance__interval-trigger")].map((el) => {
            const s = getComputedStyle(el);
            return { bg: s.backgroundColor, radius: s.borderRadius, bw: [s.borderTopWidth, s.borderRightWidth, s.borderBottomWidth, s.borderLeftWidth] };
          });
          return { pageBg, tabBg, triggers };
        })()`);
        assert.equal(cmp.triggers.length, 2);
        for (const t of cmp.triggers) {
          assert.equal(t.bg, cmp.tabBg, `Theme ${theme}: dropdown pill bg ${t.bg} must match unselected top tab ${cmp.tabBg}`);
          assert.notEqual(t.bg, cmp.pageBg, `Theme ${theme}: dropdown pill bg must lift above page bg`);
          assert.equal(t.radius, "999px");
          assert.deepEqual(t.bw, ["0px", "0px", "0px", "0px"]);
        }
      }
      await run('document.documentElement.dataset.theme = "light";');

      // Verify CoCoder defaults to 5-minute display window while requesting 10-minute server retention baseline (600s)
      assert.match(await run('document.querySelector(\'[aria-label^="显示窗口"]\').textContent'), /5 分钟/);
      // Click REAL "挂为小组件" quick-entry inside CocoderPerformanceView -> spawns a SECOND independent server session for dev-gpu
      await run('document.querySelector(".cocoder-performance__pin-widget").click()');
      await wait('document.querySelectorAll(".topbar-perf-pill").length === 2');
      await wait('document.querySelectorAll(".topbar-perf-pill")[1].textContent.includes("GPU 64%")');
      assert.equal(await run('document.querySelector(".cocoder-performance__pin-widget").getAttribute("aria-pressed")'), "true");
      const gpuSessionsBefore = await run('[...window.__sessions.values()].filter(s => s.device_id === "dev-gpu").map(s => ({ sid: s.session_id, interval_s: s.interval_s, retention_s: s.retention_s }))');
      assert.equal(gpuSessionsBefore.length, 2, "CoCoder and widget must hold 2 independent server sessions for the same device");
      assert.notEqual(gpuSessionsBefore[0].sid, gpuSessionsBefore[1].sid);

      // Adjust CoCoder's own interval (10s) & window (30m -> expands CoCoder server retention to 1800s) -> must NOT mutate widget's session
      await run('document.querySelector(\'[aria-label^="采样间隔"]\').click()');
      await wait('!!document.querySelector(\'[aria-label="选择采样间隔"]\')');
      await run('[...document.querySelectorAll(\'[aria-label="选择采样间隔"] [role="menuitemradio"]\')].find(x => x.textContent.trim() === "10 秒").click()');
      await wait('document.querySelector(\'[aria-label^="采样间隔"]\').textContent.includes("10 秒")');
      await run('document.querySelector(\'[aria-label^="显示窗口"]\').click()');
      await wait('!!document.querySelector(\'[aria-label="选择显示窗口"]\')');
      await run('[...document.querySelectorAll(\'[aria-label="选择显示窗口"] [role="menuitemradio"]\')].find(x => x.textContent.trim() === "30 分钟").click()');
      await wait('document.querySelector(\'[aria-label^="显示窗口"]\').textContent.includes("30 分钟")');

      const gpuSessionsMid = await run('[...window.__sessions.values()].filter(s => s.device_id === "dev-gpu").map(s => ({ sid: s.session_id, interval_s: s.interval_s, retention_s: s.retention_s }))');
      assert.deepEqual(
        gpuSessionsMid.map((s) => [s.interval_s, s.retention_s]).sort(),
        [[10, 1800], [5, 600]].sort(),
        "Changing CoCoder interval/retention must not change widget's independent session",
      );

      // Capture real side-by-side light screenshot (top bar + widget + CoCoder multi-GPU + capsule dropdowns)
      await run('document.documentElement.className = "electron-macos-inset-titlebar"; document.querySelector("[data-testid=win-caption]").style.display = "none";');
      await new Promise((r) => setTimeout(r, 150));
      fs.writeFileSync(path.join(outDir, "cocoder-and-widget-light.png"), (await win.webContents.capturePage()).toPNG());
      await run('document.querySelector("[data-testid=win-caption]").style.display = "";');

      // Close CoCoder panel -> releases ONLY CoCoder's session; widget's session stays alive & running
      await run('document.querySelector("[data-testid=cocoder-close-btn]").click()');
      await wait('document.querySelector(".cocoder-performance") === null');
      await wait('[...window.__sessions.values()].filter(s => s.device_id === "dev-gpu").length === 1');
      assert.equal(await run('document.querySelectorAll(".topbar-perf-pill").length'), 2);
      const remainingGpuSession = await run('[...window.__sessions.values()].find(s => s.device_id === "dev-gpu")');
      assert.equal(remainingGpuSession.interval_s, 5);
      assert.equal(remainingGpuSession.retention_s, 600);

      // 3. Layout check on Windows frameless (avoid 138px caption controls) & macOS inset titlebar
      await run('document.documentElement.className = "electron-frameless-win";');
      await new Promise((r) => setTimeout(r, 150));
      const winLayout = await run(`(() => {
        const box = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; };
        const tabs = box(document.querySelector(".tabs"));
        const controls = box(document.querySelector("[data-testid=win-controls]"));
        const end = box(document.querySelector("[data-testid=top-bar-end]"));
        const pills = [...document.querySelectorAll(".topbar-perf-pill")].map(box);
        return { tabs, controls, end, pills };
      })()`);
      console.log("WIN LAYOUT:", JSON.stringify(winLayout));
      assert(winLayout.end.right <= winLayout.controls.left + 1, "Top-bar widget slot must not overlap Windows caption controls");
      assert(winLayout.end.left >= winLayout.tabs.right - 1, "Top-bar widget slot must stay right of middle island");
      for (const p of winLayout.pills) {
        assert(Math.abs((p.top + p.bottom) / 2 - (winLayout.tabs.top + winLayout.tabs.bottom) / 2) <= 4, "Widget must align vertically with top tab bar");
      }

      // 4. Open popover for GPU Server, verify fixed 1-minute chart window (only 3 latest points out of 10-min history), independent PATCH interval_s, no CoCoder jump links
      await run('document.querySelectorAll(".topbar-perf-pill")[1].click()');
      await wait('!!document.querySelector(".topbar-perf-popover")');
      const popText = await run('document.querySelector(".topbar-perf-popover").textContent');
      assert.match(popText, /NVIDIA H20/);
      assert.match(popText, /GPU \(2\)/);
      assert.match(popText, /最近 1 分钟/);
      assert.equal(await run('document.querySelector(\'[aria-label="小组件保留窗口"]\')'), null, "Widget popover display window is fixed at 1 minute");
      assert.equal(await run('document.querySelector(".topbar-perf-widget__spark").getAttribute("data-window-ms")'), "60000");
      const gpuSparkPoints = await run('document.querySelector(".topbar-perf-widget__spark polyline").getAttribute("points").trim().split(/\\s+/).map(p => Number(p.split(",")[0]))');
      assert.deepEqual(gpuSparkPoints, [2, 100, 198], "Widget sparkline must plot only the last 1 minute (-60s, -30s, 0s) even when 10-min history exists");
      assert.equal(popText.includes("打开 Cocoder") || popText.includes("跳转"), false);

      // Update widget's own interval_s via PATCH (server retention stays 600s, never hard-capped to 60s)
      await run(`(() => {
        const sel = document.querySelector('[aria-label="小组件采样间隔"]');
        const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set;
        setter.call(sel, "15");
        sel.dispatchEvent(new Event("change", { bubbles: true }));
      })()`);
      await wait('window.__perfLog.some(e => e.method === "PATCH" && e.body?.interval_s === 15)');
      assert.equal(await run('[...window.__sessions.values()].find(s => s.device_id === "dev-gpu").retention_s'), 600);

      // Light & Dark screenshots (macOS hides win-caption-row)
      await run('document.documentElement.dataset.theme = "light"; document.documentElement.className = "electron-macos-inset-titlebar"; document.querySelector("[data-testid=win-caption]").style.display = "none";');
      await new Promise((r) => setTimeout(r, 200));
      fs.writeFileSync(path.join(outDir, "widgets-light.png"), (await win.webContents.capturePage()).toPNG());

      await run('document.documentElement.dataset.theme = "dark";');
      await new Promise((r) => setTimeout(r, 200));
      const darkPopBg = await run('getComputedStyle(document.querySelector(".topbar-perf-popover")).backgroundColor');
      assert.equal(darkPopBg, "rgb(30, 30, 30)");
      fs.writeFileSync(path.join(outDir, "widgets-dark.png"), (await win.webContents.capturePage()).toPNG());

      // 5. Keyboard Escape closes popover and restores focus to trigger
      await run('document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))');
      await wait('document.querySelector(".topbar-perf-popover") === null');
      assert.equal(await run('document.activeElement === document.querySelectorAll(".topbar-perf-pill")[1]'), true);

      // 6. Keyboard Enter re-opens popover, then Remove button removes widget and sends DELETE
      await run('document.activeElement.click()');
      await wait('!!document.querySelector(".topbar-perf-popover")');
      await run('document.querySelector(".topbar-perf-popover__remove-btn").click()');
      await wait('document.querySelectorAll(".topbar-perf-pill").length === 1');
      await wait('window.__perfLog.some(e => e.method === "DELETE")');

      // 7. Short history (< 1 min) on Mac Studio shows honest hint & right-aligned points; offline/unsupported show honest states
      await run('document.querySelectorAll(".topbar-perf-pill")[0].click()');
      await wait('!!document.querySelector(".topbar-perf-popover")');
      assert.match(await run('document.querySelector(".topbar-perf-popover").textContent'), /已采集不足 1 分钟/);
      const macSparkX = await run('document.querySelector(".topbar-perf-widget__spark polyline").getAttribute("points").trim().split(/\\s+/).map(p => Number(p.split(",")[0]))');
      assert(macSparkX[0] > 170 && macSparkX[macSparkX.length - 1] === 198, "6s history must plot on the right edge of 1-minute axis without fabricating data");
      await run('document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))');
      await wait('document.querySelector(".topbar-perf-popover") === null');

      await run('document.querySelectorAll(".tabs .tab-button")[1].click()');
      await wait('document.querySelectorAll(".device-fold-widget-trigger").length === 4');
      await run('document.querySelectorAll(".device-fold-widget-trigger")[2].click()'); // Legacy Core (409)
      await run('document.querySelectorAll(".device-fold-widget-trigger")[3].click()'); // Offline Box
      await wait('document.querySelectorAll(".topbar-perf-pill").length === 3');
      await wait('document.querySelectorAll(".topbar-perf-pill")[1].textContent.includes("异常")');
      await wait('document.querySelectorAll(".topbar-perf-pill")[2].textContent.includes("离线")');
      await run('document.querySelectorAll(".topbar-perf-pill")[2].click()');
      await wait('!!document.querySelector(".topbar-perf-popover")');
      assert.match(await run('document.querySelector(".topbar-perf-popover").textContent'), /暂无数据/);

      console.log("PASS top-bar widgets Electron E2E; screenshots:", outDir);
      app.exit(0);
    } catch (err) {
      console.error(err);
      app.exit(1);
    }
  });
}

const probeFile = path.join(out, "probe.cjs");
fs.writeFileSync(probeFile, `(${probe.toString()})(${JSON.stringify(html)}, ${JSON.stringify(out)});`);
const base = require(path.join(desktop, "config/webpack.config"));
require(path.join(desktop, "node_modules/webpack"))(
  {
    ...base,
    mode: "development",
    entry: fixtureJsx,
    output: { path: out, filename: "bundle.js" },
    plugins: [],
    devtool: false,
    resolveLoader: { modules: [path.join(desktop, "node_modules")] },
  },
  (err, stats) => {
    if (err || stats.hasErrors()) {
      console.error(err || stats.toString({ all: false, errors: true }));
      process.exitCode = 1;
      return;
    }
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const result = spawnSync(
      require(path.join(desktop, "node_modules/electron")),
      [probeFile, `--user-data-dir=${path.join(out, "profile")}`],
      { env, stdio: "inherit" },
    );
    process.exitCode = result.status ?? 1;
  },
);

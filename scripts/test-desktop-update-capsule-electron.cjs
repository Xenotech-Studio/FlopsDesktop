// Isolated real Electron + real electron-updater + real React capsule end-to-end verification.
// Runs directly under `./node_modules/.bin/electron scripts/test-desktop-update-capsule-electron.cjs`
// with its own temporary `--user-data-dir` and ephemeral localhost HTTP feed server.
// NEVER modifies, downloads into, restarts, or closes any running desktop app instance.

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const { app, BrowserWindow, ipcMain } = require("electron");
const webpack = require("webpack");
const { MacUpdater } = require("electron-updater");
const { ElectronHttpExecutor } = require("electron-updater/out/electronHttpExecutor");

const { registerIpcHandlers } = require("../main/ipcHandlers");
const {
  createDesktopUpdaterController,
  resolveDesktopReleasePlatform,
} = require("../main/desktopUpdater");

const desktopRoot = path.resolve(__dirname, "..");
const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), "flops-update-probe-"));
app.setPath("userData", path.join(probeDir, "userData"));
app.setPath("cache", path.join(probeDir, "cache"));

function createDummyZipBuffer(version) {
  // Valid minimal ZIP-header payload (~240 KB) so streaming emits multiple real progress chunks.
  const header = Buffer.from([0x50, 0x4b, 0x05, 0x06, ...new Array(18).fill(0)]);
  const body = crypto.randomBytes(240 * 1024);
  const tag = Buffer.from(`FLOPS-TEST-${version}`, "utf8");
  return Buffer.concat([header, tag, body]);
}

function sha512Base64(buf) {
  return crypto.createHash("sha512").update(buf).digest("base64");
}

function buildRendererBundle(outDir) {
  const entry = path.join(outDir, "probe-entry.jsx");
  const html = path.join(outDir, "index.html");

  fs.writeFileSync(
    entry,
    `
import React, { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import ${JSON.stringify(path.join(desktopRoot, "src/app.css"))};
import ${JSON.stringify(path.join(desktopRoot, "src/theme-desktop.css"))};
import ${JSON.stringify(path.join(desktopRoot, "src/components/unified-nav-focus.css"))};
import DesktopUpdateCapsuleIndicator from ${JSON.stringify(path.join(desktopRoot, "src/components/DesktopUpdateCapsuleIndicator.jsx"))};
import { createDesktopUpdateRealtimeBridge } from ${JSON.stringify(path.join(desktopRoot, "src/lib/desktopReleaseRealtimeAdapter.mjs"))};
import { collectGlobalTabStops } from ${JSON.stringify(path.join(desktopRoot, "src/lib/globalTabFocusNav.mjs"))};

function MockUsageRing({ label, percent }) {
  const r = 14;
  const c = 2 * Math.PI * r;
  return (
    <span className="subscription-usage-ring" role="img" aria-label={label + " " + percent + "%"} tabIndex={0}>
      <svg viewBox="0 0 32 32" width="32" height="32" aria-hidden="true">
        <circle className="subscription-usage-track" cx="16" cy="16" r={r} fill="none" strokeWidth="2" />
        <circle className="subscription-usage-remaining" cx="16" cy="16" r={r} fill="none" strokeWidth="2" strokeDasharray={(percent / 100 * c) + " " + c} transform="rotate(-90 16 16)" />
      </svg>
    </span>
  );
}

function ProbeApp() {
  const [usageCount, setUsageCount] = useState(1);
  const [updateState, setUpdateState] = useState({ status: "idle", progress: { percent: 0 } });
  const installLockRef = useRef(false);
  const bridgeRef = useRef(null);

  useEffect(() => {
    bridgeRef.current = createDesktopUpdateRealtimeBridge({ coreApi: window.flopsCore });
    const apply = (snap) => {
      if (!snap || typeof snap !== "object") return;
      installLockRef.current = snap.installing === true;
      setUpdateState(snap);
    };
    const unsub = window.flopsCore.onUpdateState(apply);
    window.flopsCore.getUpdateState().then(apply).catch(() => {});
    window.__probe = {
      setUsageCount,
      setTheme: (theme) => {
        document.documentElement.setAttribute("data-theme", theme);
      },
      sendInboxEvent: (ev, meta) => bridgeRef.current.handleInboxEvent(ev, meta),
      getUpdateState: () => updateState,
      getTopPillStops: () => {
        const stops = collectGlobalTabStops(document);
        const top = stops.find((s) => s.id === "top-pill");
        return top ? top.items.map((el) => el.className + ":" + (el.textContent || "").trim()) : [];
      },
    };
    return () => { if (typeof unsub === "function") unsub(); };
  }, []);

  const handleInstall = () => {
    if (installLockRef.current) return;
    installLockRef.current = true;
    Promise.resolve(window.flopsCore.quitAndInstall())
      .then((res) => { if (res && res.ok === false) installLockRef.current = false; })
      .catch(() => { installLockRef.current = false; });
  };

  const handleRetry = () => {
    Promise.resolve(window.flopsCore.checkForUpdates()).catch(() => {});
  };

  const usageItems = [];
  for (let i = 0; i < usageCount; i += 1) {
    usageItems.push(<MockUsageRing key={i} label={"Usage-" + (i + 1)} percent={90 - i * 20} />);
  }

  return (
    <div className="app-content" style={{ padding: 12 }}>
      <div className="app-top-bar">
        <div className="app-top-bar__start" />
        <div className="app-top-bar__center">
          <div className="main-mode-bar">
            <div className="tabs">
              <button type="button" className="tab-button is-active">Chat</button>
              <button type="button" className="tab-button">设置</button>
              {usageItems}
              <DesktopUpdateCapsuleIndicator
                updateState={updateState}
                onInstallUpdate={handleInstall}
                onRetryUpdate={handleRetry}
              />
            </div>
          </div>
        </div>
        <div className="app-top-bar__end" />
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")).render(<ProbeApp />);
`,
    "utf8",
  );

  fs.writeFileSync(
    html,
    '<!doctype html><html data-theme="light"><head><meta charset="utf-8"><title>Desktop Update Capsule Probe</title></head><body><div id="root"></div><script src="./bundle.js"></script></body></html>',
    "utf8",
  );

  return new Promise((resolve, reject) => {
    const compiler = webpack({
      mode: "development",
      devtool: false,
      context: desktopRoot,
      entry,
      output: { path: outDir, filename: "bundle.js" },
      resolve: {
        extensions: [".js", ".jsx", ".mjs"],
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
                babelrc: false,
                configFile: false,
                presets: [
                  ["@babel/preset-env", { targets: { chrome: "128" } }],
                  ["@babel/preset-react", { runtime: "automatic" }],
                ],
              },
            },
          },
          { test: /\.css$/, use: ["style-loader", "css-loader"] },
          { test: /\.(png|svg|jpg|gif)$/, type: "asset/inline" },
        ],
      },
    });
    compiler.run((err, stats) => {
      compiler.close(() => {});
      if (err) return reject(err);
      if (stats.hasErrors()) {
        return reject(new Error(stats.toJson().errors.map((e) => e.message).join("\n")));
      }
      resolve(html);
    });
  });
}

async function waitFor(fn, { timeoutMs = 15000, intervalMs = 50, label = "condition" } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function main() {
  const htmlPath = await buildRendererBundle(probeDir);
  await app.whenReady();
  ipcMain.on("native-scroll:available", (e) => { e.returnValue = false; });
  ipcMain.on("scroll-perf:available", (e) => { e.returnValue = false; });
  ipcMain.on("browser:presentation-diagnostics-available", (e) => { e.returnValue = false; });

  // Ephemeral local HTTP server acting as a real electron-updater generic feed.
  const zip062 = createDummyZipBuffer("0.6.2");
  const zip062Sha = sha512Base64(zip062);
  const zip063 = createDummyZipBuffer("0.6.3");
  const zip063Sha = sha512Base64(zip063);

  let feedVersion = "0.6.2";
  let feedMode = "paused-mid-download"; // paused-mid-download | fast | fail-500
  let releaseSecondHalf = null;
  let midChunkSentResolve = null;
  const midChunkSent = new Promise((r) => {
    midChunkSentResolve = r;
  });
  const feedRequests = [];
  const zipRequests = [];

  const server = http.createServer((req, res) => {
    feedRequests.push(req.url);
    if (feedMode === "fail-500") {
      res.writeHead(500, { "Content-Type": "text/plain" });
      res.end("simulated feed failure");
      return;
    }
    const is063 = feedVersion === "0.6.3";
    const filename = is063
      ? "FlopsDesktop-0.6.3-arm64-mac.zip"
      : "FlopsDesktop-0.6.2-arm64-mac.zip";
    const buf = is063 ? zip063 : zip062;
    const sha = is063 ? zip063Sha : zip062Sha;

    if (req.url.startsWith("/latest-mac.yml")) {
      const yml = [
        `version: ${feedVersion}`,
        "files:",
        `  - url: ${filename}`,
        `    sha512: ${sha}`,
        `    size: ${buf.length}`,
        `path: ${filename}`,
        `sha512: ${sha}`,
        `releaseDate: '2026-12-28T02:00:00.000Z'`,
        "",
      ].join("\n");
      res.writeHead(200, { "Content-Type": "text/yaml; charset=utf-8" });
      res.end(yml);
      return;
    }

    if (req.url.includes(filename)) {
      zipRequests.push(req.url);
      res.writeHead(200, {
        "Content-Type": "application/zip",
        "Content-Length": buf.length,
      });
      if (feedMode === "paused-mid-download") {
        const split1 = Math.floor(buf.length * 0.25);
        const split2 = Math.floor(buf.length * 0.45);
        res.write(buf.subarray(0, split1));
        // builder-util-runtime's ProgressCallbackTransform emits on the first chunk >= 1000ms after start.
        setTimeout(() => {
          res.write(buf.subarray(split1, split2));
          setTimeout(() => {
            midChunkSentResolve();
          }, 80);
        }, 1150);
        releaseSecondHalf = () => {
          res.end(buf.subarray(split2));
        };
        return;
      }
      res.end(buf);
      return;
    }

    res.writeHead(404);
    res.end("not found");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const feedUrl = `http://127.0.0.1:${port}`;

  // Instantiate a REAL electron-updater MacUpdater isolated to our temp cache & mock app version.
  const fakeAdapter = {
    version: "0.6.1",
    name: "FlopsDesktopProbe",
    isPackaged: false,
    appUpdateConfigPath: path.join(probeDir, "app-update.yml"),
    userDataPath: path.join(probeDir, "userData"),
    baseCachePath: path.join(probeDir, "updater-cache"),
    whenReady: () => Promise.resolve(),
    onQuit: () => {},
    quit: () => {},
  };
  fs.writeFileSync(
    fakeAdapter.appUpdateConfigPath,
    `provider: generic\nurl: ${feedUrl}\nupdaterCacheDirName: flops-probe-updater\n`,
    "utf8",
  );

  const realUpdater = new MacUpdater(null, fakeAdapter);
  realUpdater.httpExecutor = new ElectronHttpExecutor((authInfo, cb) =>
    realUpdater.emit("login", authInfo, cb),
  );
  realUpdater.setFeedURL({ provider: "generic", url: feedUrl });
  // Intercept Squirrel nativeUpdater so Electron NEVER tries to replace/quit the host binary.
  let nativeCheckCalls = 0;
  let nativeQuitCalls = 0;
  realUpdater.nativeUpdater = Object.assign(new (require("node:events"))(), {
    setFeedURL() {},
    checkForUpdates() {
      nativeCheckCalls += 1;
    },
    quitAndInstall() {
      nativeQuitCalls += 1;
    },
  });
  realUpdater.forceDevUpdateConfig = true;
  realUpdater.disableDifferentialDownload = true;

  let win = null;
  let runQuitAndInstallCalls = 0;

  const desktopUpdater = createDesktopUpdaterController({
    app: { getVersion: () => "0.6.1" },
    autoUpdater: realUpdater,
    getMainWindow: () => win,
    runQuitAndInstallUpdate: async () => {
      runQuitAndInstallCalls += 1;
      // Do NOT actually quit or restart the Electron probe process!
      return { ok: true, simulatedInstall: true };
    },
    businessNetwork: { requireReady: () => {} },
    emitLegacyEvents: true,
    configureAutoUpdater: true,
  });
  desktopUpdater.attach();

  assert.equal(realUpdater.autoDownload, true, "autoDownload must be enabled");
  assert.equal(realUpdater.autoInstallOnAppQuit, false, "autoInstallOnAppQuit must be disabled (no silent install)");

  // Register real ipcHandlers with our controller
  const runtimeStub = {
    requestRuntimeWithAutoStart: async () => ({ ok: true }),
    requestRuntimeStatusOnly: async () => ({ ok: true }),
    startCoreServiceFromUi: async () => ({ ok: true }),
    restartCoreServiceFromUi: async () => ({ ok: true }),
    stopCoreServiceFromUi: async () => ({ ok: true }),
    getRuntimeLaunchTarget: () => ({}),
    getRuntimeLogPath: () => "",
    getRuntimeInfo: async () => ({ ok: true }),
  };
  const settingsStub = {
    readWindowCloseSetting: () => ({}),
    writeWindowCloseSetting: () => {},
    readViewportState: () => null,
    writeViewportState: () => true,
    readLocalSettings: () => ({}),
    writeLocalSettings: () => {},
    clearLocalSettingsNamespaces: () => ({}),
    clearViewportStates: () => {},
    normalizeAppearanceMode: (v) => v || "system",
  };
  registerIpcHandlers({
    ipcMain,
    app,
    getMainWindow: () => win,
    runtime: runtimeStub,
    settings: settingsStub,
    launchAgent: {
      getCoreServiceStartupStatus: async () => ({ supported: false, enabled: false }),
      setCoreServiceStartupEnabled: async () => ({ supported: false, enabled: false }),
    },
    getAppIconOptions: () => [],
    applyAppIconToWindowAndTray: async () => {},
    setLastOpenConversations: () => {},
    getDestroyWindowOnClose: () => true,
    setDestroyWindowOnClose: () => {},
    autoUpdater: realUpdater,
    desktopUpdater,
    runQuitAndInstallUpdate: async () => {
      runQuitAndInstallCalls += 1;
    },
    relaunchApp: async () => {},
    restartForNetwork: async () => ({ ok: true }),
    updateBaseUrl: feedUrl,
    shell: { openExternal: async () => {}, openPath: async () => "" },
    reregisterGlobalQuickOpenShortcut: () => {},
  });

  win = new BrowserWindow({
    width: 1100,
    height: 400,
    show: false,
    webPreferences: {
      preload: path.join(desktopRoot, "bridge", "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });

  await win.loadFile(htmlPath);
  const exec = (js) => win.webContents.executeJavaScript(js, true);
  await waitFor(() => exec("Boolean(window.__probe)"), { label: "probe ready" });

  const currentPlatformKey = resolveDesktopReleasePlatform(process.platform, process.arch);
  assert.equal(currentPlatformKey, "darwin-arm64", "expected Apple Silicon macOS test host");

  // 1. Same version / older version / wrong platform / non-stable channel -> zero updater requests, indicator hidden
  await exec(`(async () => {
    await window.__probe.sendInboxEvent({ type: "desktop_release_latest", platform: "${currentPlatformKey}", version: "0.6.1", channel: "stable", release_date: "2026-12-28T02:00:00Z", reason: "connect_snapshot" }, { connectionId: 1 });
    await window.__probe.sendInboxEvent({ type: "desktop_release_latest", platform: "${currentPlatformKey}", version: "0.6.0", channel: "stable", release_date: "2026-12-27T02:00:00Z", reason: "release_published" }, { connectionId: 1 });
    await window.__probe.sendInboxEvent({ type: "desktop_release_latest", platform: "${currentPlatformKey}", version: "0.9.0", channel: "beta", release_date: "2026-12-28T02:00:00Z", reason: "release_published" }, { connectionId: 1 });
    await window.__probe.sendInboxEvent({ type: "desktop_release_latest", platform: "win32", version: "0.9.0", channel: "stable", release_date: "2026-12-28T02:00:00Z", reason: "release_published" }, { connectionId: 1 });
    await window.__probe.sendInboxEvent({ type: "desktop_release_latest", platform: "darwin-x64", version: "0.9.0", channel: "stable", release_date: "2026-12-28T02:00:00Z", reason: "release_published" }, { connectionId: 1 });
    await window.__probe.sendInboxEvent({ type: "desktop_release_latest", platform: "darwin", version: "0.9.0", channel: "stable", release_date: "2026-12-28T02:00:00Z", reason: "release_published" }, { connectionId: 1 });
  })()`);
  assert.equal(feedRequests.length, 0, "same/older/non-stable/other-platform messages must not trigger feed fetch");
  assert.equal(await exec("document.querySelector('.desktop-update-ring')"), null);

  // 2. Live release push (with hostile URL that must be ignored) -> triggers real electron-updater download from trusted feed!
  await exec(`window.__probe.sendInboxEvent({ type: "desktop_release_latest", platform: "${currentPlatformKey}", version: "0.6.2", channel: "stable", release_date: "2026-12-28T02:00:00Z", reason: "release_published", url: "https://untrusted.invalid/evil.zip", download_url: "https://untrusted.invalid/evil.zip" }, { connectionId: 2 })`);
  await Promise.race([
    midChunkSent,
    new Promise((_, rej) => setTimeout(() => rej(new Error(`midChunkSent timeout; feedRequests=${JSON.stringify(feedRequests)} zipRequests=${JSON.stringify(zipRequests)} state=${JSON.stringify(desktopUpdater.getState())}`)), 10000)),
  ]);

  await waitFor(
    () => exec(`(() => {
      const el = document.querySelector('.desktop-update-ring.is-downloading');
      if (!el) return false;
      const now = Number(el.getAttribute('aria-valuenow'));
      return now > 0 && now < 100 ? now : false;
    })()`),
    { label: "real downloading progress in capsule" },
  );

  // Duplicate reconnect snapshot while downloading must NOT start a second zip download
  await exec(`window.__probe.sendInboxEvent({ type: "desktop_release_latest", platform: "${currentPlatformKey}", version: "0.6.2", channel: "stable", release_date: "2026-12-28T02:00:00Z", reason: "connect_snapshot" }, { connectionId: 3 })`);
  assert.equal(zipRequests.length, 1, "must not start duplicate parallel zip downloads");

  // Verify DOM placement (right of usage ring), animation, tooltip (hover + keyboard focus + Escape), reduced motion, and non-clickable install
  const downloadingCheck = await exec(`(async () => {
    const tabs = document.querySelector('.main-mode-bar > .tabs');
    const usage = tabs.querySelector('.subscription-usage-ring');
    const ring = tabs.querySelector('.desktop-update-ring.is-downloading');
    const arrow = ring.querySelector('.desktop-update-ring__arrow--down');
    const arc = ring.querySelector('.desktop-update-ring__arc');
    const usageRect = usage.getBoundingClientRect();
    const ringRect = ring.getBoundingClientRect();
    ring.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const hoverTipText = document.querySelector('[role="tooltip"]')?.textContent || '';
    ring.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }));
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    ring.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const focusTipText = document.querySelector('[role="tooltip"]')?.textContent || '';
    ring.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const tipAfterEsc = document.querySelector('[role="tooltip"]');
    ring.click();
    return {
      isLastChild: tabs.lastElementChild === ring,
      rightOfUsage: ringRect.left >= usageRect.right - 1,
      role: ring.getAttribute('role'),
      valuenow: Number(ring.getAttribute('aria-valuenow')),
      animationName: getComputedStyle(arrow).animationName,
      dashArray: arc.getAttribute('stroke-dasharray'),
      hoverTipText,
      focusTipText,
      tipDismissedByEsc: tipAfterEsc === null,
      stops: window.__probe.getTopPillStops(),
    };
  })()`);
  assert.equal(downloadingCheck.isLastChild, true);
  assert.equal(downloadingCheck.rightOfUsage, true);
  assert.equal(downloadingCheck.role, "progressbar");
  assert.ok(downloadingCheck.valuenow > 0 && downloadingCheck.valuenow < 100);
  assert.equal(downloadingCheck.animationName, "desktopUpdateArrowDown");
  assert.match(downloadingCheck.hoverTipText, /正在下载更新 v0\.6\.2/);
  assert.match(downloadingCheck.focusTipText, /正在下载更新 v0\.6\.2/);
  assert.equal(downloadingCheck.tipDismissedByEsc, true);
  assert.equal(runQuitAndInstallCalls, 0, "clicking while downloading must never trigger install");
  assert.equal(downloadingCheck.stops.length, 4, "top pill tab stops should include Chat, Settings, Usage, Update");

  const screenshotDir = process.env.PROBE_SCREENSHOT_DIR || "";
  const maybeCapture = async (name) => {
    if (!screenshotDir) return;
    fs.mkdirSync(screenshotDir, { recursive: true });
    const img = await win.webContents.capturePage();
    fs.writeFileSync(path.join(screenshotDir, `${name}.png`), img.toPNG());
  };

  // Verify prefers-reduced-motion disables arrow animation via CDP Emulation
  await maybeCapture("downloading-light-wide");
  win.webContents.debugger.attach("1.3");
  await win.webContents.debugger.sendCommand("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-reduced-motion", value: "reduce" }],
  });
  const reducedAnim = await exec(`getComputedStyle(document.querySelector('.desktop-update-ring__arrow--down')).animationName`);
  assert.equal(reducedAnim, "none", "prefers-reduced-motion: reduce must disable arrow animation");
  await win.webContents.debugger.sendCommand("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-reduced-motion", value: "no-preference" }],
  });
  win.webContents.debugger.detach();

  // 3. Finish real zip download -> real SHA-512 verification -> real update-downloaded!
  releaseSecondHalf();
  await waitFor(
    () => exec(`Boolean(document.querySelector('.desktop-update-ring.is-ready'))`),
    { label: "ready full ring + upward arrow" },
  );

  // Confirm NO automatic restart or silent install happened!
  assert.equal(runQuitAndInstallCalls, 0, "download completion must NOT auto-restart");
  assert.equal(nativeCheckCalls, 0, "autoInstallOnAppQuit=false must NOT auto-stage Squirrel install on download");
  assert.equal(nativeQuitCalls, 0);

  // Reconnect snapshot after download completes must NOT re-download
  await exec(`window.__probe.sendInboxEvent({ type: "desktop_release_latest", platform: "${currentPlatformKey}", version: "0.6.2", channel: "stable", release_date: "2026-12-28T02:00:00Z", reason: "connect_snapshot" }, { connectionId: 4 })`);
  assert.equal(zipRequests.length, 1, "already-downloaded version must not re-download on reconnect");

  // Reload renderer window -> verify state hydrates directly into ready state!
  await win.webContents.reload();
  await waitFor(() => exec("Boolean(window.__probe && document.querySelector('.desktop-update-ring.is-ready'))"), {
    label: "hydrated ready state after window reload",
  });

  // 4. Verify UI layout matrix: 0 usage / 1 usage / 3 usages, narrow (400px) & wide (1100px), light & dark!
  const matrixResults = [];
  for (const theme of ["light", "dark"]) {
    for (const width of [400, 1100]) {
      win.setContentSize(width, 320);
      await new Promise((r) => setTimeout(r, 80));
      for (const usageCount of [0, 1, 3]) {
        const res = await exec(`(async () => {
          window.__probe.setTheme(${JSON.stringify(theme)});
          window.__probe.setUsageCount(${usageCount});
          await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
          const tabs = document.querySelector('.main-mode-bar > .tabs');
          const usages = [...tabs.querySelectorAll('.subscription-usage-ring')];
          const ring = tabs.querySelector('.desktop-update-ring.is-ready');
          const upArrow = ring.querySelector('.desktop-update-ring__arrow--up');
          const fullArc = ring.querySelector('.desktop-update-ring__arc--full');
          const tabsRect = tabs.getBoundingClientRect();
          const ringRect = ring.getBoundingClientRect();
          const lastUsageRect = usages.length ? usages[usages.length - 1].getBoundingClientRect() : null;
          return {
            theme: ${JSON.stringify(theme)},
            width: ${width},
            usageCount: ${usageCount},
            hasUpArrow: Boolean(upArrow),
            hasFullArc: Boolean(fullArc),
            isLastChild: tabs.lastElementChild === ring,
            rightOfAllUsage: lastUsageRect ? ringRect.left >= lastUsageRect.right - 1 : true,
            fitsViewport: tabsRect.left >= 0 && tabsRect.right <= window.innerWidth + 1,
            singleRow: Math.abs(ringRect.top - tabsRect.top) < 12,
            color: getComputedStyle(ring).color,
          };
        })()`);
        assert.equal(res.hasUpArrow, true);
        assert.equal(res.hasFullArc, true);
        assert.equal(res.isLastChild, true);
        assert.equal(res.rightOfAllUsage, true, `ring must be right of all usage rings (${JSON.stringify(res)})`);
        assert.equal(res.fitsViewport, true, `capsule must fit viewport without overflow (${JSON.stringify(res)})`);
        assert.equal(res.singleRow, true, `capsule items must stay on one row (${JSON.stringify(res)})`);
        if (theme === "light" && width === 1100 && usageCount === 1) {
          await maybeCapture("ready-light-wide-1usage");
        }
        if (theme === "dark" && width === 400 && usageCount === 3) {
          await maybeCapture("ready-dark-narrow-3usage");
        }
        matrixResults.push(res);
      }
    }
  }

  // 5. Click ready button 3 times rapidly -> triggers runQuitAndInstallUpdate ONLY ONCE!
  const clickInfo = await exec(`(async () => {
    const btn = document.querySelector('.desktop-update-ring.is-ready');
    btn.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const tipText = document.querySelector('[role="tooltip"]')?.textContent || '';
    btn.click();
    btn.click();
    btn.click();
    return { tipText };
  })()`);
  assert.match(clickInfo.tipText, /新版本 v0\.6\.2 已下载完成/);
  assert.match(clickInfo.tipText, /点击重启并升级/);
  await waitFor(() => runQuitAndInstallCalls === 1, { label: "install triggered once" });
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(runQuitAndInstallCalls, 1, "repeated clicks must invoke safe install interface ONLY ONCE");

  // 6. Verify failure + retry flow on a separate fresh updater controller with real HTTP 500 -> recovery
  const retryUpdater = new MacUpdater(null, fakeAdapter);
  retryUpdater.httpExecutor = new ElectronHttpExecutor((authInfo, cb) =>
    retryUpdater.emit("login", authInfo, cb),
  );
  retryUpdater.setFeedURL({ provider: "generic", url: feedUrl });
  retryUpdater.nativeUpdater = Object.assign(new (require("node:events"))(), {
    setFeedURL() {},
    checkForUpdates() {},
    quitAndInstall() {},
  });
  retryUpdater.forceDevUpdateConfig = true;
  retryUpdater.disableDifferentialDownload = true;

  const retryController = createDesktopUpdaterController({
    app: { getVersion: () => "0.6.1" },
    autoUpdater: retryUpdater,
    getMainWindow: () => win,
    runQuitAndInstallUpdate: async () => {},
    businessNetwork: { requireReady: () => {} },
    configureAutoUpdater: true,
  });
  retryController.attach();

  feedVersion = "0.6.3";
  feedMode = "fail-500";
  await retryController.handleServerRelease({
    type: "desktop_release_latest",
    channel: "stable",
    reason: "release_published",
    platform: currentPlatformKey,
    version: "0.6.3",
  });
  await waitFor(() => retryController.getState().status === "error", { label: "real HTTP 500 error state" });
  assert.equal(retryController.getState().canRetry, true);

  // Verify error state renders retry button in UI when broadcast
  await waitFor(
    () => exec(`Boolean(document.querySelector('.desktop-update-ring.is-error'))`),
    { label: "error retry button rendered in capsule" },
  );

  // Recover feed and manually retry -> downloads 0.6.3 cleanly
  feedMode = "fast";
  await retryController.checkForUpdates({ source: "manual" });
  await waitFor(() => retryController.getState().status === "downloaded", {
    label: "recovered retry download of 0.6.3",
  });
  assert.equal(retryController.getState().downloadedVersion, "0.6.3");

  retryController.detach();
  desktopUpdater.detach();
  realUpdater.closeServerIfExists();
  retryUpdater.closeServerIfExists();
  win.destroy();
  server.close();
  fs.rmSync(probeDir, { recursive: true, force: true });

  console.log(
    JSON.stringify(
      {
        ok: true,
        verified: {
          platform: currentPlatformKey,
          realElectronUpdaterZipDownloads: zipRequests.length,
          midDownloadPercentObserved: downloadingCheck.valuenow,
          reducedMotionDisabledAnimation: true,
          installCallsAfterTripleClick: runQuitAndInstallCalls,
          autoInstallOnAppQuit: realUpdater.autoInstallOnAppQuit,
          layoutMatrixCases: matrixResults.length,
          failureAndRetryRecoveredVersion: "0.6.3",
        },
      },
      null,
      2,
    ),
  );
  app.exit(0);
}

main().catch((err) => {
  console.error(err);
  try {
    fs.rmSync(probeDir, { recursive: true, force: true });
  } catch (_e) {}
  app.exit(1);
});

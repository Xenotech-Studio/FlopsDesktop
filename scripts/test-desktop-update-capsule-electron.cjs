// Isolated real Core + real SSE (streamInbox.js) + real Electron + real electron-updater
// end-to-end verification.
//
// Runs directly under:
//   ./node_modules/.bin/electron scripts/test-desktop-update-capsule-electron.cjs --user-data-dir=/tmp/flops-probe-<uuid>
//
// Uses ephemeral localhost ports, temporary userData/cache, a single spawned Python Core
// child process (running real RuntimeService.prepare_inbox_stream + server.py + ClientRemote),
// and intercepts Squirrel nativeUpdater so it NEVER touches, downloads into, restarts, or
// closes any running desktop instance or real user data.

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const { app, BrowserWindow, ipcMain, session } = require("electron");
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
  const header = Buffer.from([0x50, 0x4b, 0x05, 0x06, ...new Array(18).fill(0)]);
  const body = crypto.randomBytes(240 * 1024);
  const tag = Buffer.from(`FLOPS-TEST-${version}`, "utf8");
  return Buffer.concat([header, tag, body]);
}

function sha512Base64(buf) {
  return crypto.createHash("sha512").update(buf).digest("base64");
}

function startPythonCoreProcess(upstreamBaseUrl, accessToken = "probe-token") {
  const pyCode = `
import json, sys, urllib.request
from http.server import ThreadingHTTPServer
from types import SimpleNamespace
from python_core.client import remote as remote_mod
from python_core.client.remote import ClientRemote
from python_core.shared.service.runtime_service import RuntimeService
from python_core.shared.service.server import build_handler

direct_opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
remote_mod.open_business = lambda req, timeout=120: direct_opener.open(req, timeout=timeout)

svc = RuntimeService.__new__(RuntimeService)
session_obj = SimpleNamespace(
    user_id="probe-user",
    server_base_url=sys.argv[1],
    access_token=sys.argv[2],
    device_id="probe-device",
)
svc._load_session_or_raise = lambda: session_obj
svc.client_remote = ClientRemote()

srv = ThreadingHTTPServer(("127.0.0.1", 0), build_handler(svc))
host, port = srv.server_address
print(f"CORE_READY http://{host}:{port}", flush=True)
try:
    srv.serve_forever()
except KeyboardInterrupt:
    pass
finally:
    srv.server_close()
`;
  const proc = spawn("python3", ["-u", "-c", pyCode, upstreamBaseUrl, accessToken], {
    cwd: desktopRoot,
    env: { ...process.env, PYTHONPATH: desktopRoot },
    stdio: ["ignore", "pipe", "pipe"],
  });

  const ready = new Promise((resolve, reject) => {
    let stdoutBuf = "";
    let stderrBuf = "";
    const timer = setTimeout(() => {
      reject(new Error(`Python Core startup timeout. stderr=${stderrBuf}`));
    }, 10000);

    proc.stdout.on("data", (chunk) => {
      stdoutBuf += chunk.toString("utf8");
      const m = /CORE_READY (http:\/\/[^\s]+)/.exec(stdoutBuf);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    });
    proc.stderr.on("data", (chunk) => {
      stderrBuf += chunk.toString("utf8");
    });
    proc.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Python Core exited early (${code}). stderr=${stderrBuf}`));
    });
  });

  return { proc, ready };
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
import { runInboxStreamLoop } from ${JSON.stringify(path.join(desktopRoot, "src/lib/streamInbox.js"))};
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
  const seenEventsRef = useRef([]);

  useEffect(() => {
    const coreUrl = new URLSearchParams(window.location.search).get("coreUrl") || "";
    const bridge = createDesktopUpdateRealtimeBridge({ coreApi: window.flopsCore });

    const apply = (snap) => {
      if (!snap || typeof snap !== "object") return;
      installLockRef.current = snap.installing === true;
      setUpdateState(snap);
    };
    const unsubState = window.flopsCore.onUpdateState(apply);
    window.flopsCore.getUpdateState().then(apply).catch(() => {});

    const stopInbox = coreUrl
      ? runInboxStreamLoop(
          coreUrl,
          (ev, meta) => {
            seenEventsRef.current.push({ ev, meta });
            bridge.handleInboxEvent(ev, meta);
          },
          { desktopPlatform: bridge.platformKey },
        )
      : () => {};

    window.__probe = {
      setUsageCount,
      setTheme: (theme) => {
        document.documentElement.setAttribute("data-theme", theme);
      },
      getSeenEvents: () => seenEventsRef.current,
      getPlatformKey: () => bridge.platformKey,
      getTopPillStops: () => {
        const stops = collectGlobalTabStops(document);
        const top = stops.find((s) => s.id === "top-pill");
        return top ? top.items.map((el) => el.className + ":" + (el.textContent || "").trim()) : [];
      },
    };
    return () => {
      if (typeof unsubState === "function") unsubState();
      if (typeof stopInbox === "function") stopInbox();
    };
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
  await session.defaultSession.setProxy({ mode: "direct" });
  await session.fromPartition("electron-updater", { cache: false }).setProxy({ mode: "direct" });

  ipcMain.on("native-scroll:available", (e) => { e.returnValue = false; });
  ipcMain.on("scroll-perf:available", (e) => { e.returnValue = false; });
  ipcMain.on("browser:presentation-diagnostics-available", (e) => { e.returnValue = false; });

  const currentPlatformKey = resolveDesktopReleasePlatform(process.platform, process.arch);
  assert.equal(currentPlatformKey, "darwin-arm64", "expected Apple Silicon macOS test host");

  const realServerUrl = (process.env.FLOPS_E2E_REAL_SERVER_URL || "").trim().replace(/\/$/, "");
  const realUserToken = (process.env.FLOPS_E2E_USER_TOKEN || "").trim();
  const controlUrl = (process.env.FLOPS_E2E_CONTROL_URL || "").trim().replace(/\/$/, "");
  const isRealServerMode = Boolean(realServerUrl && realUserToken && controlUrl);

  function callControl(endpoint) {
    return new Promise((resolve, reject) => {
      const target = new URL(`${controlUrl}${endpoint}`);
      const req = http.request(
        { hostname: target.hostname, port: target.port, path: target.pathname, method: "POST" },
        (res) => {
          let body = "";
          res.on("data", (c) => { body += c.toString("utf8"); });
          res.on("end", () => {
            if (res.statusCode < 200 || res.statusCode >= 300) {
              reject(new Error(`Control ${endpoint} failed: ${res.statusCode} ${body}`));
              return;
            }
            try { resolve(JSON.parse(body)); } catch (e) { reject(e); }
          });
        },
      );
      req.on("error", reject);
      req.end();
    });
  }

  // 1. In standalone mode, start in-process mock FlopsServer SSE endpoint.
  //    In real-server mode, Python Core connects directly to the real isolated FlopsServer via SSH tunnel.
  const sseConnections = new Set();
  const sseRequestLog = [];
  let snapshotVersion = "0.6.1";
  let sseServer = null;
  let sseUrl = realServerUrl;

  const sendSseFrame = (res, eventObj) => {
    try {
      res.write(`data: ${JSON.stringify(eventObj)}\n\n`);
    } catch (_e) {}
  };
  const broadcastSse = (eventObj) => {
    for (const res of sseConnections) sendSseFrame(res, eventObj);
  };
  const dropAllSse = () => {
    for (const res of [...sseConnections]) {
      try { res.end(); } catch (_e) {}
      sseConnections.delete(res);
    }
  };

  if (!isRealServerMode) {
    sseServer = http.createServer((req, res) => {
      const parsed = new URL(req.url, "http://127.0.0.1");
      if (parsed.pathname !== "/api/conversations/inbox/stream") {
        res.writeHead(404);
        res.end("not found");
        return;
      }
      sseRequestLog.push({
        path: parsed.pathname,
        queryPlatform: parsed.searchParams.get("desktop_platform"),
        headerPlatform: req.headers["x-flops-desktop-platform"] || null,
      });
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      sseConnections.add(res);
      req.on("close", () => sseConnections.delete(res));

      sendSseFrame(res, { type: "inbox_snapshot", running: {}, unread: {} });
      sendSseFrame(res, {
        type: "desktop_release_latest",
        platform: currentPlatformKey,
        version: snapshotVersion,
        channel: "stable",
        release_date: "2026-12-28T02:00:00Z",
        reason: "connect_snapshot",
      });
      if (sseRequestLog.length === 1) {
        sendSseFrame(res, {
          type: "desktop_release_latest",
          platform: currentPlatformKey,
          version: "0.06.2",
          channel: "stable",
          release_date: "2026-12-28T02:00:00Z",
          reason: "release_published",
        });
        sendSseFrame(res, {
          type: "desktop_release_latest",
          platform: currentPlatformKey,
          version: "0.9.0",
          channel: "beta",
          release_date: "2026-12-28T02:00:00Z",
          reason: "release_published",
        });
        sendSseFrame(res, {
          type: "desktop_release_latest",
          platform: "win32",
          version: "0.9.0",
          channel: "stable",
          release_date: "2026-12-28T02:00:00Z",
          reason: "release_published",
        });
        sendSseFrame(res, {
          type: "desktop_release_latest",
          platform: "darwin",
          version: "0.9.0",
          channel: "stable",
          release_date: "2026-12-28T02:00:00Z",
          reason: "release_published",
        });
      }
    });

    await new Promise((resolve) => sseServer.listen(0, "127.0.0.1", resolve));
    sseUrl = `http://127.0.0.1:${sseServer.address().port}`;
  }

  // 2. Spawn REAL Python Core HTTP server (server.py + RuntimeService + ClientRemote)
  const core = startPythonCoreProcess(sseUrl, isRealServerMode ? realUserToken : "probe-token");
  const coreUrl = await core.ready;

  // 3. Generic feed: in real-server mode, point directly to REAL FlopsServer's /api/desktop-update!
  const zip062 = createDummyZipBuffer("0.6.2");
  const zip062Sha = sha512Base64(zip062);
  const zip063 = createDummyZipBuffer("0.6.3");
  const zip063Sha = sha512Base64(zip063);

  let feedVersion = "0.6.2";
  let feedMode = "paused-mid-download";
  let releaseSecondHalf = null;
  let midChunkSentResolve = null;
  const midChunkSent = new Promise((r) => {
    midChunkSentResolve = r;
  });
  const feedRequests = [];
  const zipRequests = [];
  let feedServer = null;
  let feedUrl = isRealServerMode ? `${realServerUrl}/api/desktop-update` : "";

  if (!isRealServerMode) {
    feedServer = http.createServer((req, res) => {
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

    await new Promise((resolve) => feedServer.listen(0, "127.0.0.1", resolve));
    feedUrl = `http://127.0.0.1:${feedServer.address().port}`;
  }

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
      return { ok: true, simulatedInstall: true };
    },
    businessNetwork: { requireReady: () => {} },
    emitLegacyEvents: true,
    configureAutoUpdater: true,
  });
  desktopUpdater.attach();

  assert.equal(realUpdater.autoDownload, true);
  assert.equal(realUpdater.autoInstallOnAppQuit, false);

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

  try {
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

    await win.loadFile(htmlPath, { query: { coreUrl } });
    const exec = (js) => win.webContents.executeJavaScript(js, true);
    await waitFor(() => exec("Boolean(window.__probe)"), { label: "probe ready" });

    // A. Verify initial connect_snapshot arrived through REAL Core SSE
    let realConnectSnapshotEvent = null;
    let realPublishEvent = null;
    let realReconnectSnapshotEvent = null;

    if (isRealServerMode) {
      realConnectSnapshotEvent = await waitFor(
        () =>
          exec(`(() => {
            const match = window.__probe.getSeenEvents().find(
              (x) => x.ev && x.ev.type === "desktop_release_latest" && x.ev.reason === "connect_snapshot"
            );
            return match ? match.ev : null;
          })()`),
        { timeoutMs: 15000, label: "real FlopsServer connect_snapshot via Core SSE" },
      );
      assert.equal(realConnectSnapshotEvent.platform, currentPlatformKey);
      assert.equal(realConnectSnapshotEvent.version, "0.6.1");
      assert.equal(realConnectSnapshotEvent.channel, "stable");
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(await exec("document.querySelector('.desktop-update-ring')"), null);

      // B. Trigger REAL cross-process official publish on remote FlopsServer sandbox (Redis Pub/Sub -> SSE -> Core -> Electron)!
      await callControl("/publish-0.6.2");

      realPublishEvent = await waitFor(
        () =>
          exec(`(() => {
            const match = window.__probe.getSeenEvents().find(
              (x) => x.ev && x.ev.type === "desktop_release_latest" && x.ev.reason === "release_published" && x.ev.version === "0.6.2"
            );
            return match ? match.ev : null;
          })()`),
        { timeoutMs: 15000, label: "real FlopsServer cross-process release_published via Core SSE" },
      );
      assert.equal(realPublishEvent.platform, currentPlatformKey);
      assert.equal(realPublishEvent.channel, "stable");

      await waitFor(
        () =>
          exec(`(() => {
            const el = document.querySelector('.desktop-update-ring.is-downloading');
            if (!el) return false;
            const now = Number(el.getAttribute('aria-valuenow'));
            return now > 0 && now < 100 ? now : false;
          })()`),
        { timeoutMs: 15000, label: "real downloading progress in capsule from real server feed" },
      );
    } else {
      await waitFor(() => sseRequestLog.length >= 1, { label: "real Core SSE connection" });
      assert.equal(sseRequestLog[0].queryPlatform, currentPlatformKey);
      assert.equal(sseRequestLog[0].headerPlatform, currentPlatformKey);

      await waitFor(
        () => exec("window.__probe.getSeenEvents().length >= 6"),
        { label: "initial connect_snapshot and filtered noise events received through real Core" },
      );
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(feedRequests.length, 0, "same-version / leading-zero / beta / wrong-platform must not fetch feed");
      assert.equal(await exec("document.querySelector('.desktop-update-ring')"), null);

      // B. Push live release_published (0.6.2 + hostile URL) through REAL SSE -> REAL Core -> streamInbox.js -> Electron updater!
      snapshotVersion = "0.6.2";
      broadcastSse({
        type: "desktop_release_latest",
        platform: currentPlatformKey,
        version: "0.6.2",
        channel: "stable",
        release_date: "2026-12-28T02:00:00Z",
        reason: "release_published",
        url: "https://untrusted.invalid/hijack.zip",
        download_url: "https://untrusted.invalid/hijack.zip",
      });

      await Promise.race([
        midChunkSent,
        new Promise((_, rej) =>
          setTimeout(() => rej(new Error(`midChunkSent timeout; feedRequests=${JSON.stringify(feedRequests)}`)), 10000),
        ),
      ]);

      await waitFor(
        () =>
          exec(`(() => {
            const el = document.querySelector('.desktop-update-ring.is-downloading');
            if (!el) return false;
            const now = Number(el.getAttribute('aria-valuenow'));
            return now > 0 && now < 100 ? now : false;
          })()`),
        { label: "real downloading progress in capsule" },
      );

      // C. Drop SSE mid-download -> REAL streamInbox.js auto-reconnects (~2s) -> fresh connect_snapshot (0.6.2) -> ZERO duplicate zip download!
      dropAllSse();
      await waitFor(() => sseRequestLog.length >= 2, {
        timeoutMs: 8000,
        label: "real streamInbox.js reconnect through Core",
      });
      assert.equal(sseRequestLog[1].queryPlatform, currentPlatformKey);
      assert.equal(sseRequestLog[1].headerPlatform, currentPlatformKey);
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(zipRequests.length, 1, "reconnect connect_snapshot mid-download must not start duplicate zip download");
    }

    // Verify placement, animation, hover+focus tooltip, Escape dismiss, reduced motion, no install on click while downloading
    const downloadingCheck = await exec(`(async () => {
      const tabs = document.querySelector('.main-mode-bar > .tabs');
      const usage = tabs.querySelector('.subscription-usage-ring');
      const ring = tabs.querySelector('.desktop-update-ring.is-downloading');
      const svg = ring.querySelector('.desktop-update-ring__svg');
      const arrow = ring.querySelector('.desktop-update-ring__arrow--down');
      const usageRect = usage.getBoundingClientRect();
      const ringRect = ring.getBoundingClientRect();
      const svgRect = svg.getBoundingClientRect();
      const arrowRect = arrow.getBoundingClientRect();
      const usageColor = getComputedStyle(usage).color;
      const ringColor = getComputedStyle(ring).color;
      const arcStroke = getComputedStyle(ring.querySelector('.desktop-update-ring__arc')).stroke;
      const arrowStroke = getComputedStyle(arrow).stroke;
      const ringCenterX = svgRect.left + svgRect.width / 2;
      const ringCenterY = svgRect.top + svgRect.height / 2;
      const iconCenterX = arrowRect.left + arrowRect.width / 2;
      const iconCenterY = arrowRect.top + arrowRect.height / 2;
      const usageCenterY = usageRect.top + usageRect.height / 2;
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
        isLucideDownload: arrow.classList.contains('lucide-download'),
        colorMatchesUsage: ringColor === usageColor && arcStroke === usageColor && arrowStroke === usageColor,
        iconDeltaX: Math.abs(iconCenterX - ringCenterX),
        iconDeltaY: Math.abs(iconCenterY - ringCenterY),
        ringUsageDeltaY: Math.abs(ringCenterY - usageCenterY),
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
    assert.equal(downloadingCheck.isLucideDownload, true, "downloading icon must use lucide Download");
    assert.equal(downloadingCheck.colorMatchesUsage, true, "downloading ring and icon must match usage ring color");
    assert.ok(downloadingCheck.iconDeltaX <= 0.6, `iconDeltaX=${downloadingCheck.iconDeltaX}`);
    assert.ok(downloadingCheck.iconDeltaY <= 1.5, `iconDeltaY=${downloadingCheck.iconDeltaY}`);
    assert.ok(downloadingCheck.ringUsageDeltaY <= 0.6, `ringUsageDeltaY=${downloadingCheck.ringUsageDeltaY}`);
    assert.match(downloadingCheck.hoverTipText, /正在下载更新 v0\.6\.2/);
    assert.match(downloadingCheck.focusTipText, /正在下载更新 v0\.6\.2/);
    assert.equal(downloadingCheck.tipDismissedByEsc, true);
    assert.equal(runQuitAndInstallCalls, 0);
    assert.equal(downloadingCheck.stops.length, 4);

    win.webContents.debugger.attach("1.3");
    await win.webContents.debugger.sendCommand("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "reduce" }],
    });
    const reducedAnim = await exec(
      "getComputedStyle(document.querySelector('.desktop-update-ring__arrow--down')).animationName",
    );
    assert.equal(reducedAnim, "none");
    await win.webContents.debugger.sendCommand("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "no-preference" }],
    });
    win.webContents.debugger.detach();

    // D. Finish real zip download -> real SHA-512 verification -> ready state (NO auto-restart / NO silent install)
    if (isRealServerMode) {
      await callControl("/release-zip");
    } else {
      releaseSecondHalf();
    }
    await waitFor(
      () => exec("Boolean(document.querySelector('.desktop-update-ring.is-ready'))"),
      { label: "ready full ring + upward arrow" },
    );
    assert.equal(runQuitAndInstallCalls, 0);
    assert.equal(nativeCheckCalls, 0);
    assert.equal(nativeQuitCalls, 0);

    // Reload renderer -> real window reload hydrates downloaded state & reconnects Core SSE without re-downloading
    await win.webContents.reload();
    await waitFor(
      () => exec("Boolean(window.__probe && document.querySelector('.desktop-update-ring.is-ready'))"),
      { label: "hydrated ready state after window reload" },
    );
    if (isRealServerMode) {
      realReconnectSnapshotEvent = await waitFor(
        () =>
          exec(`(() => {
            const match = window.__probe.getSeenEvents().find(
              (x) => x.ev && x.ev.type === "desktop_release_latest" && x.ev.reason === "connect_snapshot" && x.ev.version === "0.6.2"
            );
            return match ? match.ev : null;
          })()`),
        { timeoutMs: 10000, label: "real FlopsServer post-publish connect_snapshot (0.6.2) on reload" },
      );
      const stats = await callControl("/stats");
      assert.equal(stats.zipRequests, 1, "already-downloaded version must not re-download on real server reconnect");
    } else {
      assert.equal(zipRequests.length, 1);
    }

    // E. UI layout matrix: light/dark × 400px/1100px × 0/1/3 usage rings
    let layoutCases = 0;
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
            const svg = ring.querySelector('.desktop-update-ring__svg');
            const upArrow = ring.querySelector('.desktop-update-ring__arrow--up');
            const tabsRect = tabs.getBoundingClientRect();
            const ringRect = ring.getBoundingClientRect();
            const svgRect = svg.getBoundingClientRect();
            const arrowRect = upArrow.getBoundingClientRect();
            const lastUsage = usages.length ? usages[usages.length - 1] : null;
            const lastUsageRect = lastUsage ? lastUsage.getBoundingClientRect() : null;
            const usageColor = lastUsage ? getComputedStyle(lastUsage).color : null;
            const ringColor = getComputedStyle(ring).color;
            const arcStroke = getComputedStyle(ring.querySelector('.desktop-update-ring__arc--full')).stroke;
            const arrowStroke = getComputedStyle(upArrow).stroke;
            const arrowAnim = getComputedStyle(upArrow).animationName;
            const arrowIter = getComputedStyle(upArrow).animationIterationCount;
            const svgAnim = getComputedStyle(svg).animationName;
            return {
              hasUpArrow: Boolean(upArrow),
              isLucideArrowUp: upArrow.classList.contains('lucide-arrow-up'),
              hasFullArc: Boolean(ring.querySelector('.desktop-update-ring__arc--full')),
              isLastChild: tabs.lastElementChild === ring,
              rightOfAllUsage: lastUsageRect ? ringRect.left >= lastUsageRect.right - 1 : true,
              fitsViewport: tabsRect.left >= 0 && tabsRect.right <= window.innerWidth + 1,
              singleRow: Math.abs(ringRect.top - tabsRect.top) < 12,
              colorMatchesUsage: usageColor ? (ringColor === usageColor && arcStroke === usageColor && arrowStroke === usageColor) : true,
              arrowAnim,
              arrowIter,
              svgAnim,
              iconDeltaX: Math.abs((arrowRect.left + arrowRect.width / 2) - (svgRect.left + svgRect.width / 2)),
              iconDeltaY: Math.abs((arrowRect.top + arrowRect.height / 2) - (svgRect.top + svgRect.height / 2)),
              ringUsageDeltaY: lastUsageRect ? Math.abs((svgRect.top + svgRect.height / 2) - (lastUsageRect.top + lastUsageRect.height / 2)) : 0,
            };
          })()`);
          assert.equal(res.hasUpArrow, true);
          assert.equal(res.isLucideArrowUp, true);
          assert.equal(res.hasFullArc, true);
          assert.equal(res.isLastChild, true);
          assert.equal(res.rightOfAllUsage, true);
          assert.equal(res.fitsViewport, true);
          assert.equal(res.singleRow, true);
          assert.equal(res.colorMatchesUsage, true, "ready ring and icon must match usage ring color in light and dark");
          assert.equal(res.arrowAnim, "desktopUpdateArrowUpFloat", "ready upward arrow must float vertically");
          assert.equal(res.arrowIter, "infinite");
          assert.equal(res.svgAnim, "none", "progress ring itself must stay stationary");
          assert.ok(res.iconDeltaX <= 0.6, `ready iconDeltaX=${res.iconDeltaX}`);
          assert.ok(res.iconDeltaY <= 1.6, `ready iconDeltaY=${res.iconDeltaY}`);
          assert.ok(res.ringUsageDeltaY <= 0.6, `ready ringUsageDeltaY=${res.ringUsageDeltaY}`);
          layoutCases += 1;
        }
      }
    }

    // E2. Sample ready upward-arrow vertical float over time + ring immobility + reduced-motion stop
    const readyMotion = await exec(`(async () => {
      const ring = document.querySelector('.desktop-update-ring.is-ready');
      const svg = ring.querySelector('.desktop-update-ring__svg');
      const upArrow = ring.querySelector('.desktop-update-ring__arrow--up');
      const svgTops = [];
      const svgLefts = [];
      const arrowCenterXs = [];
      const arrowCenterYs = [];
      const ringCenterXs = [];
      const ringCenterYs = [];
      for (let i = 0; i < 16; i += 1) {
        const s = svg.getBoundingClientRect();
        const a = upArrow.getBoundingClientRect();
        svgTops.push(s.top);
        svgLefts.push(s.left);
        ringCenterXs.push(s.left + s.width / 2);
        ringCenterYs.push(s.top + s.height / 2);
        arrowCenterXs.push(a.left + a.width / 2);
        arrowCenterYs.push(a.top + a.height / 2);
        await new Promise((r) => setTimeout(r, 60));
      }
      const span = (arr) => Math.max(...arr) - Math.min(...arr);
      const avgY = arrowCenterYs.reduce((acc, v) => acc + v, 0) / arrowCenterYs.length;
      return {
        svgDriftX: span(svgLefts),
        svgDriftY: span(svgTops),
        arrowDriftX: span(arrowCenterXs),
        arrowFloatSpanY: span(arrowCenterYs),
        maxDeltaX: Math.max(...arrowCenterXs.map((x, i) => Math.abs(x - ringCenterXs[i]))),
        avgCenterDeltaY: Math.abs(avgY - ringCenterYs[0]),
        maxExcursionY: Math.max(...arrowCenterYs.map((y, i) => Math.abs(y - ringCenterYs[i]))),
      };
    })()`);
    assert.equal(readyMotion.svgDriftX, 0, "progress ring must not drift horizontally");
    assert.equal(readyMotion.svgDriftY, 0, "progress ring must not move vertically");
    assert.ok(readyMotion.arrowDriftX <= 0.1, `upward arrow must not drift horizontally: ${readyMotion.arrowDriftX}`);
    assert.ok(readyMotion.maxDeltaX <= 0.6, `upward arrow horizontal center offset: ${readyMotion.maxDeltaX}`);
    assert.ok(readyMotion.arrowFloatSpanY >= 0.8, `ready upward arrow must visibly float over time: span=${readyMotion.arrowFloatSpanY}`);
    assert.ok(readyMotion.maxExcursionY <= 1.8, `ready upward arrow excursion stayed subtle: ${readyMotion.maxExcursionY}`);

    win.webContents.debugger.attach("1.3");
    await win.webContents.debugger.sendCommand("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "reduce" }],
    });
    const readyReduced = await exec(`(async () => {
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const ring = document.querySelector('.desktop-update-ring.is-ready');
      const svg = ring.querySelector('.desktop-update-ring__svg');
      const upArrow = ring.querySelector('.desktop-update-ring__arrow--up');
      const y1 = upArrow.getBoundingClientRect().top;
      await new Promise((r) => setTimeout(r, 200));
      const y2 = upArrow.getBoundingClientRect().top;
      const s = svg.getBoundingClientRect();
      const a = upArrow.getBoundingClientRect();
      return {
        anim: getComputedStyle(upArrow).animationName,
        driftY: Math.abs(y2 - y1),
        centerDeltaX: Math.abs((a.left + a.width / 2) - (s.left + s.width / 2)),
        centerDeltaY: Math.abs((a.top + a.height / 2) - (s.top + s.height / 2)),
      };
    })()`);
    assert.equal(readyReduced.anim, "none", "prefers-reduced-motion must disable ready upward-arrow float");
    assert.equal(readyReduced.driftY, 0, "reduced-motion upward arrow must stay completely static");
    assert.ok(readyReduced.centerDeltaX <= 0.6);
    assert.ok(readyReduced.centerDeltaY <= 0.6);
    await win.webContents.debugger.sendCommand("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "no-preference" }],
    });
    win.webContents.debugger.detach();

    // F. Triple-click ready button -> invokes safe install interface ONLY ONCE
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
    assert.equal(runQuitAndInstallCalls, 1);

    // G. Failure + manual retry flow (standalone mode with local fail-500 mock feed)
    if (!isRealServerMode) {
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
      await waitFor(() => retryController.getState().status === "error", { label: "HTTP 500 error state" });
      await waitFor(() => exec("Boolean(document.querySelector('.desktop-update-ring.is-error'))"), {
        label: "error retry button rendered",
      });

      feedMode = "fast";
      await retryController.checkForUpdates({ source: "manual" });
      await waitFor(() => retryController.getState().status === "downloaded", {
        label: "recovered retry download of 0.6.3",
      });
      assert.equal(retryController.getState().downloadedVersion, "0.6.3");

      retryController.detach();
      retryUpdater.closeServerIfExists();
    }

    const finalStats = isRealServerMode ? await callControl("/stats") : null;
    console.log(
      JSON.stringify(
        {
          ok: true,
          mode: isRealServerMode ? "real-flops-server-e2e" : "standalone-local-core",
          verified: {
            platform: currentPlatformKey,
            ...(isRealServerMode
              ? {
                  realConnectSnapshotEvent,
                  realPublishEvent,
                  realReconnectSnapshotEvent,
                  realZipDownloads: finalStats.zipRequests,
                }
              : {
                  realCoreSseConnections: sseRequestLog.length,
                  allCoreConnectionsCarriedStrictPlatform: sseRequestLog.every(
                    (r) => r.queryPlatform === currentPlatformKey && r.headerPlatform === currentPlatformKey,
                  ),
                  realElectronUpdaterZipDownloads: zipRequests.length,
                  failureAndRetryRecoveredVersion: "0.6.3",
                }),
            midDownloadPercentObserved: downloadingCheck.valuenow,
            readyArrowFloatSpanPx: Number(readyMotion.arrowFloatSpanY.toFixed(2)),
            readyRingDriftPx: readyMotion.svgDriftX + readyMotion.svgDriftY,
            reducedMotionDisabledAnimation: true,
            installCallsAfterTripleClick: runQuitAndInstallCalls,
            autoInstallOnAppQuit: realUpdater.autoInstallOnAppQuit,
            layoutMatrixCases: layoutCases,
          },
        },
        null,
        2,
      ),
    );
  } finally {
    desktopUpdater.detach();
    realUpdater.closeServerIfExists();
    if (win && !win.isDestroyed()) win.destroy();
    dropAllSse();
    if (sseServer) sseServer.close();
    if (feedServer) feedServer.close();
    try {
      core.proc.kill("SIGTERM");
    } catch (_e) {}
    fs.rmSync(probeDir, { recursive: true, force: true });
  }
  app.exit(0);
}

main().catch((err) => {
  console.error(err);
  try {
    fs.rmSync(probeDir, { recursive: true, force: true });
  } catch (_e) {}
  app.exit(1);
});

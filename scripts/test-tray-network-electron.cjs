"use strict";

// Run directly with:
//   ./node_modules/.bin/electron scripts/test-tray-network-electron.cjs --user-data-dir=/tmp/flops-probe-<id>
// Isolated mock Core on random loopback port; never touches real user Core or processes.
const { app, Menu, Tray, nativeImage, session } = require("electron");
const assert = require("node:assert/strict");
const http = require("node:http");
const https = require("node:https");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const profile = app.commandLine.getSwitchValue("user-data-dir");
if (!profile || !(path.resolve(profile).startsWith(path.resolve(os.tmpdir()) + path.sep) || profile.startsWith("/tmp/flops-probe-"))) {
  console.error("isolated temp profile required");
  app.exit(2);
}
fs.mkdirSync(profile, { recursive: true });
app.setPath("userData", profile);
app.setPath("sessionData", profile);
app.commandLine.appendSwitch("host-resolver-rules", "MAP invalid.tray-probe.test 127.0.0.1");
app.on("window-all-closed", () => {});

const servers = [];
let tray = null;
const report = { platform: process.platform, checks: [] };

const listen = async (server) => {
  servers.push(server);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server.address().port;
};

let finish;
const deadline = setTimeout(() => finish?.(new Error("tray network probe timed out")), 30000);
finish = (error) => {
  clearTimeout(deadline);
  if (error) report.error = error.stack || String(error);
  try {
    if (tray) {
      tray.destroy();
      tray = null;
    }
  } catch (_e) {}
  for (const server of servers) {
    try {
      server.close();
    } catch (_e) {}
  }
  fs.writeFileSync(path.join(profile, "report.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
  app.exit(error ? 1 : 0);
};

app.whenReady().then(async () => {
  const shutdownToken = "tray-probe-shutdown-token";
  let saved = false;
  const coreEffective = false;
  let failSave = false;
  let coreStopped = false;
  const requests = [];

  const mockCore = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      requests.push({ method: req.method, url: req.url, origin: req.headers.origin || null, body });
      if (coreStopped) {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "stopped" }));
        return;
      }
      if (req.url === "/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, pid: 424242, shutdown_token: shutdownToken }));
        return;
      }
      if (req.url === "/core/network/preferences") {
        if (req.method === "POST") {
          if (req.headers.origin) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Origin header forbidden" }));
            return;
          }
          if (failSave) {
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "simulated disk write failure" }));
            return;
          }
          saved = Boolean(JSON.parse(body).force_direct);
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            version: 1,
            saved,
            core_effective: coreEffective,
            restart_required: saved !== coreEffective,
            error: null,
          }),
        );
        return;
      }
      if (req.url === "/core/runtime/shutdown-verified" && req.method === "POST") {
        const parsed = JSON.parse(body);
        if (parsed.pid !== 424242 || parsed.shutdown_token !== shutdownToken) {
          res.writeHead(409, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "identity mismatch" }));
          return;
        }
        coreStopped = true;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404);
      res.end("{}");
    });
  });

  const corePort = await listen(mockCore);
  process.env.FLOPS_RUNTIME_URL = `http://127.0.0.1:${corePort}`;

  const businessNetwork = require("../main/businessNetwork");
  const { stopVerifiedCore, createNetworkRestart } = require("../main/networkRestart");
  const { requestRuntime } = require("../bridge/runtimeClient");
  const trayMenuHelper = require("../main/trayMenu");

  businessNetwork.installStartupGate();
  const initialState = await businessNetwork.initialize();
  assert.equal(initialState.saved, false);
  assert.equal(initialState.gui_effective, false);
  assert.equal(initialState.core_effective, false);
  report.checks.push("pre-login businessNetwork initializes without credentials");

  let relaunched = false;
  const restartForNetwork = createNetworkRestart({
    stopCore: () =>
      stopVerifiedCore({
        blockAutoStart: () => {},
        getIdentity: async () => (coreStopped ? null : requestRuntime("/health", { timeoutMs: 2000 })),
        listeners: () => (coreStopped ? [] : [424242]),
        waitForPidExit: async () => coreStopped,
        requestShutdown: (identity) =>
          requestRuntime("/core/runtime/shutdown-verified", {
            method: "POST",
            timeoutMs: 2000,
            body: JSON.stringify({ pid: identity.pid, shutdown_token: identity.shutdown_token }),
          }),
      }),
    relaunch: async () => {
      relaunched = true;
    },
  });

  const dialogs = [];
  let dialogReply = 1; // 稍后
  let builtMenu = null;
  let rebuildCount = 0;

  const iconPath = path.resolve(__dirname, "../assets/tray-icon.png");
  const trayImage = fs.existsSync(iconPath) ? nativeImage.createFromPath(iconPath) : nativeImage.createEmpty();
  tray = new Tray(trayImage);

  let controller;
  function rebuild() {
    rebuildCount += 1;
    builtMenu = Menu.buildFromTemplate(
      trayMenuHelper.buildTrayMenuTemplate({
        isRuntimeRunning: !coreStopped,
        floatBallOn: false,
        networkState: businessNetwork.status(),
        busy: controller.getBusy(),
        actions: {
          toggleNetworkEnhancement: (v) => controller.toggleNetworkEnhancement(v),
          confirmAndRestartNetworkEnhancement: () => controller.confirmAndRestartNetworkEnhancement(),
          inspectNetworkUnavailable: () => controller.inspectNetworkUnavailable(),
        },
      }),
    );
    trayMenuHelper.applyTrayMenuForPlatform({ tray, menu: builtMenu });
  }

  controller = trayMenuHelper.createTrayNetworkController({
    getStatus: () => businessNetwork.status(),
    initialize: () => businessNetwork.initialize(),
    save: (value) => businessNetwork.save(value),
    restartForNetwork,
    isRuntimeRunning: () => !coreStopped,
    showMessageBox: async (opts) => {
      dialogs.push(opts);
      return { response: dialogReply };
    },
    onStateChange: () => rebuild(),
  });

  rebuild();
  const initialToggle = builtMenu.getMenuItemById("network-enhancement-toggle");
  assert.ok(initialToggle);
  assert.equal(initialToggle.checked, false);
  assert.equal(builtMenu.getMenuItemById("network-enhancement-restart"), null);
  report.checks.push("native Electron tray Menu renders pre-login network enhancement checkbox");

  // Failed save snaps checkbox back cleanly and shows error dialog
  failSave = true;
  const failResult = await controller.toggleNetworkEnhancement(true);
  assert.equal(failResult.ok, false);
  assert.equal(builtMenu.getMenuItemById("network-enhancement-toggle").checked, false);
  assert.equal(dialogs.at(-1).type, "error");
  failSave = false;
  report.checks.push("save failure snaps native menu checkbox back and reports error");

  // Successful save -> 稍后 -> menu exposes pending restart item
  dialogReply = 1;
  const saveResult = await controller.toggleNetworkEnhancement(true);
  assert.equal(saveResult.ok, true);
  assert.equal(saveResult.pendingRestart, true);
  assert.equal(saved, true);
  assert.equal(relaunched, false);
  assert.equal(builtMenu.getMenuItemById("network-enhancement-toggle").checked, true);
  assert.match(builtMenu.getMenuItemById("network-enhancement-toggle").label, /待重启生效/);
  assert.ok(builtMenu.getMenuItemById("network-enhancement-restart")?.enabled);
  const postReq = requests.find((r) => r.method === "POST" && r.url === "/core/network/preferences" && r.body.includes("true"));
  assert.ok(postReq);
  assert.equal(postReq.origin, null);
  report.checks.push("pre-login toggle persists force_direct=true to Core without Origin or login");

  // Confirm restart from tray menu -> verified Core shutdown + relaunch
  dialogReply = 0;
  const restartResult = await controller.confirmAndRestartNetworkEnhancement();
  assert.equal(restartResult.ok, true);
  assert.equal(restartResult.restarted, true);
  assert.equal(coreStopped, true);
  assert.equal(relaunched, true);
  assert.ok(rebuildCount >= 4);
  report.checks.push("tray restart executes verified Core shutdown and relaunch");

  // Verify real TLS certificate validation remains strictly enforced
  const key = path.join(profile, "key.pem");
  const cert = path.join(profile, "cert.pem");
  execFileSync(
    "openssl",
    ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "1", "-subj", "/CN=invalid.tray-probe.test"],
    { stdio: "ignore" },
  );
  const tlsServer = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (_req, res) => {
    res.end("must reject");
  });
  const tlsPort = await listen(tlsServer);
  await assert.rejects(() => session.defaultSession.fetch(`https://invalid.tray-probe.test:${tlsPort}/tls-check`));
  report.checks.push("invalid TLS certificate remains rejected");

  finish();
}).catch(finish);

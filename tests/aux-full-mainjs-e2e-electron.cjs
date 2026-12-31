/**
 * FULL REAL `main.js` TWO-PROCESS COLD-RESTART E2E TEST.
 *
 * Boots the ACTUAL production `main.js` entry point across two cold Electron 45
 * processes against:
 *   - REAL `bridge/preload.js` inside `mainWindow`
 *   - REAL renderer identity chain: `window.cobrowserProxy.setAuth(...)` ->
 *     `cobrowserProxy:setAuth` IPC -> `onRendererAuth` -> `browserView` `env.identify`
 *     -> `auxWorkspace.onIdentityReady`
 *   - REAL renderer conversation order chain: `window.flopsCore.auxWorkspace.setConversationTitles({ __mainConvOrder__ })`
 *   - REAL dual gateway: `main/businessNetwork.js` -> REAL Python `DesktopGateway`
 *     (`python_core/shared/service/desktop_gateway.py`) -> REAL loopback TLS upstream server
 *   - REAL `main.js` quit lifecycle (`--flops-dev-supervised` + closing `stdin` triggers
 *     `main.js`'s real `beginAppQuit("supervised-dev-exit")` + `app.quit()`, NOT a custom harness!)
 *
 * Run with:
 *   node tests/aux-full-mainjs-e2e-electron.cjs
 *
 * Guarantees:
 * - Isolated `--user-data-dir=/tmp/flops-probe-mainjs-...` (never collides with running FlopsDesktop).
 * - Isolated `FLOPS_RUNTIME_URL` fake Core server (never touches production Core).
 * - `--host-resolver-rules=MAP flops.xenotech.studio 127.0.0.1` (zero real internet traffic).
 * - Keeps all test BrowserWindows hidden (`show: false`) so user desktop is undisturbed.
 * - Zero file/directory deletions; preserves isolated artifacts.
 */
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

const REPO_ROOT = path.resolve(__dirname, "..");
const ELECTRON_BIN = path.join(REPO_ROOT, "node_modules", ".bin", "electron");

// ============================================================================
// CHILD MODE: Runs INSIDE Electron and boots the ACTUAL production `main.js`!
// ============================================================================
if (process.env.FLOPS_MAINJS_E2E_CHILD === "1") {
  const { app, BrowserWindow } = require("electron");
  const profile = process.env.FLOPS_MAINJS_E2E_PROFILE;
  const rendererUrl = process.env.FLOPS_MAINJS_E2E_RENDERER_URL;
  const resultFile = process.env.FLOPS_MAINJS_E2E_RESULT_FILE;
  const phase = process.env.FLOPS_MAINJS_E2E_PHASE;
  const controlSockPath = process.env.FLOPS_MAINJS_E2E_CONTROL_SOCK;

  app.setPath("userData", profile);
  app.setPath("sessionData", profile);
  app.commandLine.appendSwitch("host-resolver-rules", "MAP flops.xenotech.studio 127.0.0.1");

  // Route ONLY the isolated test process's desktop_network.gateway lookup to our isolated
  // 0o600 UNIX socket so real HOME/Keychain works while NEVER touching the user's real Core socket!
  const pfc = require("../main/portForwardControl");
  pfc.requestCodingAgent = (raw, timeoutMs = 5000) => {
    if (raw?.op !== "desktop_network.gateway") {
      return Promise.resolve({ ok: false, error: "isolated_test_blocked" });
    }
    return new Promise((resolve) => {
      const body = Buffer.from(JSON.stringify({ op: "desktop_network.gateway" }), "utf8");
      const frame = Buffer.allocUnsafe(4 + body.length);
      frame.writeUInt32BE(body.length, 0);
      body.copy(frame, 4);
      const sock = net.createConnection(controlSockPath);
      let settled = false;
      let buf = Buffer.alloc(0);
      let expected = null;
      const done = (v) => { if (settled) return; settled = true; sock.destroy(); resolve(v); };
      sock.setTimeout(timeoutMs);
      sock.on("connect", () => sock.write(frame));
      sock.on("data", (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        if (expected === null && buf.length >= 4) { expected = buf.readUInt32BE(0); buf = buf.subarray(4); }
        if (expected !== null && buf.length >= expected) {
          try { done(JSON.parse(buf.subarray(0, expected).toString("utf8"))); }
          catch { done({ ok: false, error: "bad_response" }); }
        }
      });
      sock.on("error", () => done({ ok: false, error: "control_unavailable" }));
      sock.on("timeout", () => done({ ok: false, error: "control_timeout" }));
      sock.on("close", () => done({ ok: false, error: "control_closed" }));
    });
  };

  // Keep test windows hidden on user's desktop and redirect ONLY the dev localhost:4000 URL
  // to our local isolated renderer page (which still uses REAL `bridge/preload.js`!).
  const origLoadURL = BrowserWindow.prototype.loadURL;
  BrowserWindow.prototype.loadURL = function patchedLoadURL(url, opts) {
    if (String(url) === "http://localhost:4000") {
      return origLoadURL.call(this, rendererUrl, opts);
    }
    return origLoadURL.call(this, url, opts);
  };
  const origShow = BrowserWindow.prototype.show;
  BrowserWindow.prototype.show = function suppressedShow() {
    // Keep isolated test windows off-screen/hidden so user's desktop is undisturbed.
    return undefined;
  };
  BrowserWindow.prototype.showInactive = function suppressedShowInactive() {
    return undefined;
  };

  // Boot the ACTUAL production `main.js`!
  require("../main.js");

  // Observe aux windows created by real `main.js` and write phase result when ready.
  const poll = setInterval(async () => {
    try {
      const wins = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed());
      const mainW = wins.find((w) => {
        try { return w.webContents.getURL().startsWith(rendererUrl); } catch { return false; }
      });
      if (!mainW) return;
      const done = await mainW.webContents.executeJavaScript("Boolean(window.__MAINJS_E2E_DONE__)").catch(() => false);
      if (!done) return;
      clearInterval(poll);
      const report = await mainW.webContents.executeJavaScript("window.__MAINJS_E2E_REPORT__").catch(() => null);
      fs.writeFileSync(resultFile, JSON.stringify({ phase, report }, null, 2), "utf8");
      console.log(`MAINJS_CHILD_PHASE_DONE:${phase}`);
    } catch (_e) {}
  }, 150);
  if (poll.unref) poll.unref();
  return;
}

// ============================================================================
// PARENT ORCHESTRATOR MODE (plain Node)
// ============================================================================

const PYTHON_GATEWAY_HARNESS = `
import json, os, socket, ssl, subprocess, sys, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from python_core.shared import network_policy as policy
from python_core.shared.service.desktop_gateway import DesktopGateway

probe_dir = Path(sys.argv[1])
key = probe_dir / "upstream.key"
cert = probe_dir / "upstream.crt"
subprocess.run([
    "openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
    "-keyout", str(key), "-out", str(cert), "-days", "1",
    "-subj", "/CN=" + policy._PRIMARY,
    "-addext", f"subjectAltName=DNS:{policy._PRIMARY},DNS:{policy._RELAY}",
], check=True, capture_output=True)
os.environ["SSL_CERT_FILE"] = str(cert)
policy._effective = True
policy._error = None

state = {"hits": [], "closed_tabs": set(), "tabs_by_conv": {}}

class Upstream(BaseHTTPRequestHandler):
    def _handle(self):
        length = int(self.headers.get("Content-Length", "0"))
        body = self.rfile.read(length) if length else b""
        auth = self.headers.get("Authorization", "")
        state["hits"].append({"method": self.command, "path": self.path, "auth": auth})

        if self.path.startswith("/api/conversations/") and self.path.endswith("/meta"):
            if auth != "Bearer mainjs-e2e-token":
                self.send_response(401)
                self.end_headers()
                return
            cid = self.path.split("/")[3]
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps({"id": cid, "title": cid}).encode())
            return

        if self.path.startswith("/api/cobrowser/restore-authority"):
            if auth != "Bearer mainjs-e2e-token":
                self.send_response(401)
                self.end_headers()
                return
            from urllib.parse import urlsplit, parse_qs
            cid = parse_qs(urlsplit(self.path).query).get("conversation_id", [""])[0]
            rows = [r for r in state["tabs_by_conv"].get(cid, []) if r["shared_tab_id"] not in state["closed_tabs"]]
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps({
                "ok": True,
                "storage_verified": True,
                "shared_tabs": rows,
                "windows": [],
            }).encode())
            return

        # Minimal stubs for background browserView sync/bookmarks during real main.js run
        if self.path.startswith("/api/cobrowser/bookmarks"):
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps({"bookmarks": []}).encode())
            return

        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps({"ok": True}).encode())

    do_GET = do_HEAD = do_POST = do_PUT = do_PATCH = do_DELETE = _handle
    def log_message(self, *_args):
        pass

upstream = ThreadingHTTPServer(("127.0.0.1", 0), Upstream)
ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
ctx.load_cert_chain(str(cert), str(key))
upstream.socket = ctx.wrap_socket(upstream.socket, server_side=True)
threading.Thread(target=upstream.serve_forever, daemon=True).start()

orig_getaddrinfo = socket.getaddrinfo
def resolve_local(host, port, *args, **kwargs):
    if host in (policy._PRIMARY, policy._RELAY):
        return orig_getaddrinfo("127.0.0.1", upstream.server_port, *args, **kwargs)
    return orig_getaddrinfo(host, port, *args, **kwargs)
socket.getaddrinfo = resolve_local

gateway = DesktopGateway()

class Control(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/hits":
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps({"hits": state["hits"]}).encode())
            return
        self.send_response(404)
        self.end_headers()
    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        body = json.loads(self.rfile.read(length) or b"{}")
        if self.path == "/seed":
            state["tabs_by_conv"] = body.get("tabs_by_conv", {})
            state["closed_tabs"] = set(body.get("closed_tabs", []))
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b'{"ok":true}')
            return
        if self.path == "/clear_hits":
            state["hits"].clear()
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b'{"ok":true}')
            return
        self.send_response(404)
        self.end_headers()
    def log_message(self, *_args):
        pass

control = ThreadingHTTPServer(("127.0.0.1", 0), Control)
threading.Thread(target=control.serve_forever, daemon=True).start()

print(json.dumps({"gateway": gateway.descriptor(), "controlPort": control.server_port}), flush=True)
try:
    for line in sys.stdin:
        if line.strip() == "QUIT":
            break
finally:
    gateway.stop()
    upstream.shutdown()
    upstream.server_close()
    control.shutdown()
    control.server_close()
`;

function startPythonGateway(probeDir) {
  return new Promise((resolve, reject) => {
    const proc = spawn("python3", ["-B", "-c", PYTHON_GATEWAY_HARNESS, probeDir], {
      cwd: REPO_ROOT,
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    let done = false;
    proc.stdout.on("data", (d) => {
      out += d.toString("utf8");
      for (const line of out.split("\n")) {
        const t = line.trim();
        if (t.startsWith("{") && t.endsWith("}")) {
          try {
            const p = JSON.parse(t);
            if (p.gateway && p.controlPort && !done) {
              done = true;
              resolve({ proc, ...p });
            }
          } catch (_e) {}
        }
      }
    });
    proc.stderr.on("data", (d) => { err += d.toString("utf8"); });
    proc.on("exit", (code) => {
      if (!done) {
        done = true;
        reject(new Error(`Python gateway exited (${code}): ${err || out}`));
      }
    });
  });
}

function httpJson(port, method, route, payload) {
  return new Promise((resolve, reject) => {
    const body = payload ? Buffer.from(JSON.stringify(payload), "utf8") : null;
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: route,
        method,
        headers: body ? { "Content-Type": "application/json", "Content-Length": body.length } : {},
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null });
        });
      },
    );
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

function buildRendererHtml(phase) {
  const script = phase === "1"
    ? `
      // Phase 1: REAL preload identity chain (window.cobrowserProxy.setAuth -> env.identify -> auxWorkspace.onIdentityReady)
      await window.cobrowserProxy.setAuth({
        serverBaseUrl: "https://flops.xenotech.studio",
        accessToken: "mainjs-e2e-token",
        userId: "user-mainjs-1",
        deviceId: "dev-mainjs-1",
      });
      await new Promise(r => setTimeout(r, 200));
      // Set initial main-window conversation tab order [conv-C, conv-A, conv-B]
      await window.flopsCore.auxWorkspace.setConversationTitles({
        "conv-A": "对话 A",
        "conv-B": "对话 B",
        "conv-C": "对话 C",
        __mainConvOrder__: ["conv-C", "conv-A", "conv-B"],
      });
      // Open 3 synced shared tabs across conv-C and conv-B in reverse order (B then C) and detach into one aux window!
      const wBKeep = await window.flopsCore.browser.command("sharedtab.open", {
        sharedTabId: "stab-mainjs-b-keep",
        instanceId: "win-mainjs-b300",
        generation: 2,
        canonicalRevision: 1,
        url: "https://example.com/b-keep",
        ownerConversationId: "conv-B",
        activate: false,
      }, "conv-B");
      const wCKeep = await window.flopsCore.browser.command("sharedtab.open", {
        sharedTabId: "stab-mainjs-c-keep",
        instanceId: "win-mainjs-c100",
        generation: 2,
        canonicalRevision: 1,
        url: "https://example.com/c-keep",
        ownerConversationId: "conv-C",
        activate: false,
      }, "conv-C");
      const wCClosed = await window.flopsCore.browser.command("sharedtab.open", {
        sharedTabId: "stab-mainjs-c-closed",
        instanceId: "win-mainjs-c200",
        generation: 1,
        canonicalRevision: 1,
        url: "https://example.com/c-closed",
        ownerConversationId: "conv-C",
        activate: false,
      }, "conv-C");
      const idB = wBKeep?.result?.id || wBKeep?.id;
      const idCKeep = wCKeep?.result?.id || wCKeep?.id;
      const idCClosed = wCClosed?.result?.id || wCClosed?.id;
      const dB = await window.flopsCore.auxWorkspace.detachItem({
        kind: "cobrowser",
        itemId: idB,
        ownerConversationId: "conv-B",
      });
      const dCKeep = await window.flopsCore.auxWorkspace.detachItem({
        kind: "cobrowser",
        itemId: idCKeep,
        ownerConversationId: "conv-C",
        targetAuxWindowId: dB.auxWindowId,
      });
      const dCClosed = await window.flopsCore.auxWorkspace.detachItem({
        kind: "cobrowser",
        itemId: idCClosed,
        ownerConversationId: "conv-C",
        targetAuxWindowId: dB.auxWindowId,
      });
      await new Promise(r => setTimeout(r, 400));
      const snap = await window.flopsCore.auxWorkspace.getState();
      window.__MAINJS_E2E_REPORT__ = {
        idB,
        idCKeep,
        idCClosed,
        auxId: dB.auxWindowId,
        convOrderPhase1: snap?.state?.auxWindows?.[0]?.conversations?.map(c => c.conversationId) || [],
        placementCount: Object.keys(snap?.state?.placements || {}).length,
      };
      window.__MAINJS_E2E_DONE__ = true;
    `
    : `
      // Phase 2 (COLD RESTART of REAL main.js):
      // Trigger REAL renderer auth chain -> main.js businessNetwork -> Python DesktopGateway -> TLS upstream!
      await window.cobrowserProxy.setAuth({
        serverBaseUrl: "https://flops.xenotech.studio",
        accessToken: "mainjs-e2e-token",
        userId: "user-mainjs-1",
        deviceId: "dev-mainjs-1",
      });
      // Poll until restored aux window appears via real main.js + dual gateway
      let snap = null;
      for (let i = 0; i < 60; i++) {
        const res = await window.flopsCore.auxWorkspace.getState();
        if (res?.state?.auxWindows?.length > 0) {
          snap = res.state;
          break;
        }
        await new Promise(r => setTimeout(r, 100));
      }
      const beforeOrder = snap?.auxWindows?.[0]?.conversations?.map(c => c.conversationId) || [];
      // Now main window finishes loading a NEW conversation order [conv-B, conv-C] -> aux MUST re-align!
      await window.flopsCore.auxWorkspace.setConversationTitles({
        "conv-B": "对话 B",
        "conv-C": "对话 C",
        __mainConvOrder__: ["conv-B", "conv-C"],
      });
      await new Promise(r => setTimeout(r, 150));
      const afterSnap = (await window.flopsCore.auxWorkspace.getState())?.state || null;
      window.__MAINJS_E2E_REPORT__ = {
        restoredWindowCount: afterSnap?.auxWindows?.length || 0,
        restoredPlacementKeys: Object.keys(afterSnap?.placements || {}),
        beforeMainLoadOrder: beforeOrder,
        afterMainLoadOrder: afterSnap?.auxWindows?.[0]?.conversations?.map(c => c.conversationId) || [],
      };
      window.__MAINJS_E2E_DONE__ = true;
    `;
  return `<!doctype html><html><head><meta charset="utf-8"><title>MainJS E2E Phase ${phase}</title></head><body><script>
    (async () => {
      try {
        ${script}
      } catch (err) {
        window.__MAINJS_E2E_REPORT__ = { error: String(err && err.stack || err) };
        window.__MAINJS_E2E_DONE__ = true;
      }
    })();
  </script></body></html>`;
}

function runMainJsPhase({ phase, profile, runtimeUrl, rendererUrl, resultFile, controlSockPath }) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      ELECTRON_BIN,
      [__filename, "--flops-dev-supervised", `--user-data-dir=${profile}`],
      {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          FLOPS_MAINJS_E2E_CHILD: "1",
          FLOPS_MAINJS_E2E_PHASE: String(phase),
          FLOPS_MAINJS_E2E_PROFILE: profile,
          FLOPS_MAINJS_E2E_RENDERER_URL: rendererUrl,
          FLOPS_MAINJS_E2E_RESULT_FILE: resultFile,
          FLOPS_MAINJS_E2E_CONTROL_SOCK: controlSockPath,
          FLOPS_RUNTIME_URL: runtimeUrl,
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    let quitSent = false;
    const deadline = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch (_e) {}
      reject(new Error(`Phase ${phase} timed out. stdout=${stdout}\nstderr=${stderr}`));
    }, 30000);

    child.stdout.on("data", (d) => {
      const s = d.toString("utf8");
      stdout += s;
      if (!quitSent && stdout.includes(`MAINJS_CHILD_PHASE_DONE:${phase}`)) {
        quitSent = true;
        // Close stdin -> triggers REAL main.js `process.stdin.once("end", ...)` -> `beginAppQuit("supervised-dev-exit")` + `app.quit()`!
        setTimeout(() => {
          try { child.stdin.end(); } catch (_e) {}
        }, 150);
      }
    });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    child.on("exit", (code) => {
      clearTimeout(deadline);
      if (code !== 0) {
        reject(new Error(`Phase ${phase} exited with ${code}.\nstdout=${stdout}\nstderr=${stderr}`));
        return;
      }
      const parsed = JSON.parse(fs.readFileSync(resultFile, "utf8"));
      resolve(parsed);
    });
  });
}

function startControlSocketServer(homeDir, gatewayDescriptor) {
  const sockDir = path.join(homeDir, ".flops-desktop", "coding-agents");
  fs.mkdirSync(sockDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(sockDir, 0o700);
  const sockPath = path.join(sockDir, "control.sock");
  const server = net.createServer((conn) => {
    let buf = Buffer.alloc(0);
    conn.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (buf.length < 4) return;
      const len = buf.readUInt32BE(0);
      if (buf.length < 4 + len) return;
      let reqObj = {};
      try { reqObj = JSON.parse(buf.subarray(4, 4 + len).toString("utf8")); } catch (_e) {}
      const reply = reqObj.op === "desktop_network.gateway"
        ? { ok: true, result: gatewayDescriptor }
        : { ok: false, error: "unsupported_in_test" };
      const body = Buffer.from(JSON.stringify(reply), "utf8");
      const frame = Buffer.allocUnsafe(4 + body.length);
      frame.writeUInt32BE(body.length, 0);
      body.copy(frame, 4);
      conn.end(frame);
    });
    conn.on("error", () => {});
  });
  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(sockPath, () => {
      try { fs.chmodSync(sockPath, 0o600); } catch (_e) {}
      resolve({ server, sockPath });
    });
  });
}

(async () => {
  // Keep path short for macOS 104-byte UNIX socket path limit; preserve artifact (zero deletion).
  const probeDir = fs.mkdtempSync("/tmp/flops-probe-mj-");
  let pyGateway = null;
  let coreServer = null;
  let rendererServer = null;
  let controlSock = null;
  let currentPhase = "1";
  try {
    pyGateway = await startPythonGateway(probeDir);
    controlSock = await startControlSocketServer(probeDir, pyGateway.gateway);

    // Local isolated fake Core runtime serving health + network prefs + real Python DesktopGateway descriptor!
    coreServer = http.createServer((req, res) => {
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/health") {
        res.end(JSON.stringify({ ok: true, status: "running", pid: process.pid }));
        return;
      }
      if (req.url === "/core/network/preferences") {
        res.end(JSON.stringify({ version: 1, saved: true, core_effective: true, restart_required: false }));
        return;
      }
      if (req.url === "/core/network/desktop-gateway") {
        res.end(JSON.stringify(pyGateway.gateway));
        return;
      }
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise((r) => coreServer.listen(0, "127.0.0.1", r));
    const runtimeUrl = `http://127.0.0.1:${coreServer.address().port}`;

    // Local isolated renderer page served over loopback (runs with REAL bridge/preload.js!)
    rendererServer = http.createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(buildRendererHtml(currentPhase));
    });
    await new Promise((r) => rendererServer.listen(0, "127.0.0.1", r));
    const rendererUrl = `http://127.0.0.1:${rendererServer.address().port}/renderer`;

    // Pre-seed persisted state for Phase 1 or let Phase 1 save naturally!
    // Run Phase 1 (real main.js -> real preload -> real setAuth -> detach -> supervised-dev-exit quit!)
    currentPhase = "1";
    const p1Res = await runMainJsPhase({
      phase: "1",
      profile: probeDir,
      runtimeUrl,
      rendererUrl,
      resultFile: path.join(probeDir, "phase1-result.json"),
      controlSockPath: controlSock.sockPath,
    });
    assert.equal(p1Res.report?.error, undefined, `Phase 1 renderer error: ${p1Res.report?.error}`);
    assert.deepEqual(
      p1Res.report.convOrderPhase1,
      ["conv-C", "conv-B"],
      "Phase 1 real main.js: reverse drag-in (B then C) must render in main order [conv-C, conv-B]",
    );

    // Inspect the real persisted aux-workspace-state.json written by real main.js `beginAppQuit`!
    // CRITICAL: DO NOT manually overwrite `aux-workspace-state.json` between Phase 1 and Phase 2!
    const stateFile = path.join(probeDir, "aux-workspace-state.json");
    assert.ok(fs.existsSync(stateFile), "real main.js beginAppQuit must write aux-workspace-state.json");
    const {
      buildAuxScopeKey,
      readAuxScopeWindows,
      readAuxWorkspaceStore,
    } = require("../main/auxWorkspaceStateStore");
    const scopeKey = buildAuxScopeKey({
      serverBaseUrl: "https://flops.xenotech.studio",
      userId: "user-mainjs-1",
      deviceId: "dev-mainjs-1",
    });
    const diskStoreP1 = readAuxWorkspaceStore(stateFile);
    assert.equal(Boolean(diskStoreP1.corrupted), false);
    const savedPhase1Windows = readAuxScopeWindows(stateFile, scopeKey);
    assert.equal(savedPhase1Windows.length, 1, "Phase 1 real main.js must have persisted exactly 1 aux window");
    assert.deepEqual(savedPhase1Windows[0].convOrder, ["conv-C", "conv-B"]);
    const savedTabIds = [
      ...savedPhase1Windows[0].conversations["conv-C"].items.map((i) => i.sharedTabId),
      ...savedPhase1Windows[0].conversations["conv-B"].items.map((i) => i.sharedTabId),
    ].sort();
    assert.deepEqual(
      savedTabIds,
      ["stab-mainjs-b-keep", "stab-mainjs-c-closed", "stab-mainjs-c-keep"],
      "Phase 1 real main.js must genuinely persist all 3 synced tabs (no manual overwrite!)",
    );

    // Seed authoritative TLS server state reflecting remote close of `stab-mainjs-c-closed` during restart!
    await httpJson(pyGateway.controlPort, "POST", "/seed", {
      tabs_by_conv: {
        "conv-C": [
          {
            shared_tab_id: "stab-mainjs-c-keep",
            conversation_id: "conv-C",
            canonical_url: "https://example.com/c-keep",
            canonical_revision: 1,
            title: "C Keep",
            generation: 2,
            instances: [{ instance_id: "win-mainjs-c100", device_id: "dev-mainjs-1" }],
          },
          {
            shared_tab_id: "stab-mainjs-c-closed",
            conversation_id: "conv-C",
            canonical_url: "https://example.com/c-closed",
            canonical_revision: 1,
            title: "C Closed",
            generation: 1,
            instances: [{ instance_id: "win-mainjs-c200", device_id: "dev-mainjs-1" }],
          },
        ],
        "conv-B": [
          {
            shared_tab_id: "stab-mainjs-b-keep",
            conversation_id: "conv-B",
            canonical_url: "https://example.com/b-keep",
            canonical_revision: 1,
            title: "B Keep",
            generation: 2,
            instances: [{ instance_id: "win-mainjs-b300", device_id: "dev-mainjs-1" }],
          },
        ],
      },
      closed_tabs: ["stab-mainjs-c-closed"],
    });

    // Isolate Phase 2 hits cleanly from Phase 1 background sync traffic!
    await httpJson(pyGateway.controlPort, "POST", "/clear_hits", {});

    // Run Phase 2 (COLD RESTART of REAL main.js!)
    currentPhase = "2";
    const p2Res = await runMainJsPhase({
      phase: "2",
      profile: probeDir,
      runtimeUrl,
      rendererUrl,
      resultFile: path.join(probeDir, "phase2-result.json"),
      controlSockPath: controlSock.sockPath,
    });
    assert.equal(p2Res.report?.error, undefined, `Phase 2 renderer error: ${p2Res.report?.error}`);
    assert.equal(p2Res.report.restoredWindowCount, 1, "Phase 2 real main.js must restore the aux window");
    assert.deepEqual(
      p2Res.report.restoredPlacementKeys.sort(),
      ["cobrowser:win-mainjs-b300", "cobrowser:win-mainjs-c100"],
      "remote-closed stab-mainjs-c-closed pruned; live tabs restored",
    );
    assert.deepEqual(p2Res.report.beforeMainLoadOrder, ["conv-C", "conv-B"], "fallback order preserved before main loads");
    assert.deepEqual(p2Res.report.afterMainLoadOrder, ["conv-B", "conv-C"], "re-aligned to live main window order after main loads");

    // Verify REAL Python DesktopGateway forwarded GET /api/cobrowser/restore-authority?conversation_id=...
    const hits = (await httpJson(pyGateway.controlPort, "GET", "/hits")).body.hits;
    assert.ok(
      hits.some((h) => h.method === "GET" && h.path === "/api/cobrowser/restore-authority?conversation_id=conv-C"),
      "real main.js -> businessNetwork -> DesktopGateway must forward restore-authority for conv-C",
    );
    assert.ok(
      hits.some((h) => h.method === "GET" && h.path === "/api/cobrowser/restore-authority?conversation_id=conv-B"),
      "real main.js -> businessNetwork -> DesktopGateway must forward restore-authority for conv-B",
    );
    // Reject ONLY legacy list GET endpoints (/api/cobrowser/shared_tabs, /api/cobrowser/windows);
    // distinguish background POST /api/cobrowser/windows/sync so concurrent load never causes false positives
    // while genuine legacy list GET misuse is still strictly caught!
    const legacyListGetHits = hits.filter((h) => {
      if (h.method !== "GET") return false;
      const pathname = String(h.path || "").split("?")[0];
      return pathname === "/api/cobrowser/shared_tabs" || pathname === "/api/cobrowser/windows";
    });
    assert.deepEqual(
      legacyListGetHits,
      [],
      `real main.js restore must NEVER call legacy list GET endpoints (got ${JSON.stringify(legacyListGetHits)})`,
    );

    console.log("PASS: aux-full-mainjs-e2e-electron (REAL main.js + preload setAuth + dual gateway + cold restart + conv-order)");
    console.log("Preserved isolated profile:", probeDir);
  } finally {
    if (pyGateway?.proc) {
      try { pyGateway.proc.stdin.write("QUIT\n"); } catch (_e) {}
      try { pyGateway.proc.kill(); } catch (_e) {}
    }
    try { coreServer?.close?.(); } catch (_e) {}
    try { rendererServer?.close?.(); } catch (_e) {}
    try { controlSock?.server?.close?.(); } catch (_e) {}
  }
})().catch((err) => {
  console.error("FAIL:", err);
  process.exit(1);
});

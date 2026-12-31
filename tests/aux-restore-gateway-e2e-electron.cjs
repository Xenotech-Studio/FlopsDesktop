/**
 * Real Electron 45 + real main/businessNetwork.js + real python_core DesktopGateway
 * + real loopback TLS upstream E2E test for /api/cobrowser/restore-authority.
 *
 * Run with:
 *   ./node_modules/.bin/electron tests/aux-restore-gateway-e2e-electron.cjs \
 *     --user-data-dir=$(mktemp -d /tmp/flops-probe-gw-restore-XXXXXX)
 *
 * Guarantees:
 * - Zero mock-only assertions: Electron directSession.fetch talks over loopback TCP
 *   to a real Python DesktopGateway process, which talks over loopback TLS to a real
 *   upstream HTTPS server.
 * - Never touches user profile, production Core, or external network.
 * - Preserves all isolated artifacts (zero file/directory deletions).
 */
"use strict";

const { app } = require("electron");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

const profile = app.commandLine.getSwitchValue("user-data-dir");
if (
  !profile ||
  !(
    path.resolve(profile).startsWith(path.resolve(os.tmpdir()) + path.sep) ||
    profile.startsWith("/tmp/flops-probe-")
  )
) {
  console.error("isolated --user-data-dir in temp dir is required");
  app.exit(2);
}
fs.mkdirSync(profile, { recursive: true });
app.setPath("userData", profile);
app.setPath("sessionData", profile);
// Map flops.xenotech.studio to loopback so any request that bypasses DesktopGateway
// fails immediately on closed port 443 rather than touching the real internet.
app.commandLine.appendSwitch("host-resolver-rules", "MAP flops.xenotech.studio 127.0.0.1");
app.on("window-all-closed", () => {});

const REPO_ROOT = path.resolve(__dirname, "..");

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

state = {"mode": "old_404", "hits": []}

class Upstream(BaseHTTPRequestHandler):
    def _handle(self):
        length = int(self.headers.get("Content-Length", "0"))
        body = self.rfile.read(length) if length else b""
        auth = self.headers.get("Authorization", "")
        state["hits"].append({
            "method": self.command,
            "path": self.path,
            "auth": auth,
            "body": body.decode("utf-8", errors="replace"),
        })
        if self.path.startswith("/api/conversations/") and self.path.endswith("/meta"):
            if auth != "Bearer valid-tok":
                self.send_response(401)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps({"detail": "Unauthorized"}).encode())
                return
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps({"id": "conv-1", "title": "Conv 1"}).encode())
            return

        if self.path.startswith("/api/cobrowser/restore-authority"):
            if auth == "Bearer bad-tok":
                self.send_response(401)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps({"detail": "Invalid token"}).encode())
                return
            if auth == "Bearer forbidden-tok":
                self.send_response(403)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps({"detail": "Forbidden"}).encode())
                return
            if auth != "Bearer valid-tok":
                self.send_response(401)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps({"detail": "Unauthorized"}).encode())
                return
            if state["mode"] == "old_404":
                self.send_response(404)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps({"detail": "Not Found"}).encode())
                return
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps({
                "ok": True,
                "storage_verified": True,
                "shared_tabs": [
                    {
                        "shared_tab_id": "stab-keep-1",
                        "conversation_id": "conv-1",
                        "canonical_url": "https://example.com/keep",
                        "canonical_revision": 1,
                        "title": "Keep Page",
                        "generation": 3,
                        "instances": [
                            {
                                "instance_id": "inst-1",
                                "device_id": "dev-gw-1",
                                "window_id": "win-keep-a1b2",
                            }
                        ],
                    }
                ],
                "windows": [],
                "echo_path": self.path,
            }).encode())
            return

        self.send_response(404)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps({"detail": "Not Found"}).encode())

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
        if self.path == "/mode":
            state["mode"] = body.get("mode", "old_404")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps({"mode": state["mode"]}).encode())
            return
        if self.path == "/shutdown":
            self.send_response(200)
            self.end_headers()
            threading.Thread(target=self.server.shutdown, daemon=True).start()
            return
        self.send_response(404)
        self.end_headers()
    def log_message(self, *_args):
        pass

control = ThreadingHTTPServer(("127.0.0.1", 0), Control)
threading.Thread(target=control.serve_forever, daemon=True).start()

print(json.dumps({
    "gateway": gateway.descriptor(),
    "controlPort": control.server_port,
}), flush=True)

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

function startPythonGateway() {
  return new Promise((resolve, reject) => {
    const proc = spawn("python3", ["-B", "-c", PYTHON_GATEWAY_HARNESS, profile], {
      cwd: REPO_ROOT,
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdoutBuf = "";
    let stderrBuf = "";
    let settled = false;
    proc.stdout.on("data", (chunk) => {
      stdoutBuf += chunk.toString("utf8");
      const lines = stdoutBuf.split("\n");
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
          try {
            const parsed = JSON.parse(trimmed);
            if (parsed.gateway && parsed.controlPort && !settled) {
              settled = true;
              resolve({ proc, ...parsed });
            }
          } catch (_e) {}
        }
      }
    });
    proc.stderr.on("data", (chunk) => {
      stderrBuf += chunk.toString("utf8");
    });
    proc.on("exit", (code) => {
      if (!settled) {
        settled = true;
        reject(new Error(`Python DesktopGateway harness exited (${code}): ${stderrBuf || stdoutBuf}`));
      }
    });
  });
}

function controlRequest(port, method, route, payload) {
  return new Promise((resolve, reject) => {
    const data = payload ? Buffer.from(JSON.stringify(payload), "utf8") : null;
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: route,
        method,
        headers: data ? { "Content-Type": "application/json", "Content-Length": data.length } : {},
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
    if (data) req.write(data);
    req.end();
  });
}

app.whenReady().then(async () => {
  let pyHarness = null;
  let coreServer = null;
  try {
    // 1. Start local fake Core network preferences server (core_effective=true -> gateway mode)
    coreServer = http.createServer((req, res) => {
      if (req.url === "/core/network/preferences") {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ version: 1, saved: true, core_effective: true, restart_required: false }));
        return;
      }
      res.writeHead(404);
      res.end("{}");
    });
    await new Promise((r) => coreServer.listen(0, "127.0.0.1", r));
    process.env.FLOPS_RUNTIME_URL = `http://127.0.0.1:${coreServer.address().port}`;

    // 2. Start real Python DesktopGateway + real loopback TLS upstream
    pyHarness = await startPythonGateway();
    assert.equal(pyHarness.gateway.enabled, true);

    // 3. Initialize real main/businessNetwork.js in Electron main process
    const businessNetwork = require("../main/businessNetwork");
    businessNetwork.configureGateway(async () => pyHarness.gateway);
    const netState = await businessNetwork.initialize();
    assert.equal(netState.gui_effective, true, "businessNetwork must be in gateway-enabled direct mode");

    const {
      STORAGE_KINDS,
      buildAuxScopeKey,
      writeAuxScopeWindows,
      readAuxScopeWindows,
    } = require("../main/auxWorkspaceStateStore");
    const { createAuxWorkspaceSessionController } = require("../main/auxWorkspaceRestore");

    const SERVER_BASE = "https://flops.xenotech.studio";

    // --- CHECK 1: Old server 404 through REAL businessFetch + REAL DesktopGateway preserves persisted restore records ---
    const stateFile = path.join(profile, "aux-workspace-state.json");
    const scopeKey = buildAuxScopeKey({
      serverBaseUrl: SERVER_BASE,
      userId: "user-gw-1",
      deviceId: "dev-gw-1",
    });
    const persistedBefore = [
      {
        slotId: "slot-gw-1",
        zIndex: 0,
        bounds: { x: 120, y: 140, width: 960, height: 700 },
        normalBounds: { x: 120, y: 140, width: 960, height: 700 },
        isMaximized: false,
        zoomFactor: 1,
        convOrder: ["conv-1"],
        lastVisibleConvId: "conv-1",
        conversations: {
          "conv-1": {
            items: [
              {
                kind: "cobrowser",
                storageKind: STORAGE_KINDS.SHARED_V2,
                sharedTabId: "stab-keep-1",
                sharedGeneration: 3,
                instanceId: "inst-1",
                executorId: "dev-gw-1",
                itemId: "win-keep-a1b2",
              },
              {
                kind: "cobrowser",
                storageKind: STORAGE_KINDS.SHARED_V2,
                sharedTabId: "stab-closed-2",
                sharedGeneration: 1,
                instanceId: "inst-2",
                executorId: "dev-gw-1",
                itemId: "win-closed-c3d4",
              },
            ],
            activeItemRef: { storageKind: STORAGE_KINDS.SHARED_V2, sharedTabId: "stab-keep-1", itemId: "win-keep-a1b2" },
          },
        },
      },
    ];
    writeAuxScopeWindows(stateFile, scopeKey, persistedBefore);

    const docked = [];
    const controller = createAuxWorkspaceSessionController({
      getStateFilePath: () => stateFile,
      fetchFn: businessNetwork.businessFetch,
      materializeAndDockWindow: async (plan) => {
        docked.push(plan);
        return { ok: true, auxWindowId: `aux-${docked.length}` };
      },
    });

    await controller.onIdentityReady({
      serverBaseUrl: SERVER_BASE,
      userId: "user-gw-1",
      deviceId: "dev-gw-1",
      accessToken: "valid-tok",
    });

    const statusAfter404 = controller.getStatus();
    const hitsAfter404 = (await controlRequest(pyHarness.controlPort, "GET", "/hits")).body.hits;
    if (!statusAfter404.unsupportedAuthorityEndpoint) {
      console.error("DIAG statusAfter404:", JSON.stringify(statusAfter404), "hits:", JSON.stringify(hitsAfter404));
    }
    assert.equal(statusAfter404.unsupportedAuthorityEndpoint, true, "old server 404 must be detected");
    assert.equal(statusAfter404.pendingWindowCount, 1, "pending window must remain queued after old server 404");
    assert.equal(docked.length, 0, "must not materialize or prune on old server 404");

    const diskAfter404 = readAuxScopeWindows(stateFile, scopeKey);
    assert.equal(diskAfter404.length, 1, "disk record must be preserved intact after old server 404");
    assert.equal(diskAfter404[0].conversations["conv-1"].items.length, 2, "all persisted tabs must remain intact");

    assert.ok(
      hitsAfter404.some((h) => h.method === "GET" && h.path === "/api/cobrowser/restore-authority?conversation_id=conv-1"),
      "real DesktopGateway must forward GET /api/cobrowser/restore-authority?conversation_id=conv-1",
    );
    assert.equal(
      hitsAfter404.some((h) => h.path.startsWith("/api/cobrowser/shared_tabs") || h.path.startsWith("/api/cobrowser/windows")),
      false,
      "must never fall back to legacy list endpoints on 404",
    );

    // --- CHECK 2: businessFetch rejects wrong methods & unauthenticated requests (0 upstream hits) ---
    const hitsBeforeRejects = hitsAfter404.length;
    for (const badCall of [
      () => businessNetwork.businessFetch(`${SERVER_BASE}/api/cobrowser/restore-authority?conversation_id=conv-1`, {
        method: "POST",
        headers: { Authorization: "Bearer valid-tok" },
      }),
      () => businessNetwork.businessFetch(`${SERVER_BASE}/api/cobrowser/restore-authority?conversation_id=conv-1`, {
        method: "DELETE",
        headers: { Authorization: "Bearer valid-tok" },
      }),
      () => businessNetwork.businessFetch(`${SERVER_BASE}/api/cobrowser/restore-authority?conversation_id=conv-1`, {
        method: "PUT",
        headers: { Authorization: "Bearer valid-tok" },
      }),
      () => businessNetwork.businessFetch(`${SERVER_BASE}/api/cobrowser/restore-authority?conversation_id=conv-1`, {
        method: "HEAD",
        headers: { Authorization: "Bearer valid-tok" },
      }),
      () => businessNetwork.businessFetch(`${SERVER_BASE}/api/cobrowser/restore-authority?conversation_id=conv-1`, {
        method: "GET",
      }),
      () => businessNetwork.businessFetch(`${SERVER_BASE}/api/cobrowser/restore-authority?conversation_id=conv-1`, {
        method: "GET",
        headers: { Authorization: "Basic dXNlcjpwYXNz" },
      }),
    ]) {
      await assert.rejects(badCall, /authenticated GET/);
    }

    // --- CHECK 3: Near-match & extra CoBrowser paths are NOT routed through DesktopGateway (0 upstream hits) ---
    for (const nonGatewayPath of [
      "/api/cobrowser/restore-authority/",
      "/api/cobrowser/restore-authority/extra",
      "/api/cobrowser/restore-authority2",
      "/api/cobrowser/bookmarks",
    ]) {
      await assert.rejects(() =>
        businessNetwork.businessFetch(`${SERVER_BASE}${nonGatewayPath}?conversation_id=conv-1`, {
          method: "GET",
          headers: { Authorization: "Bearer valid-tok" },
        }),
      );
    }

    const hitsAfterRejects = (await controlRequest(pyHarness.controlPort, "GET", "/hits")).body.hits;
    assert.equal(hitsAfterRejects.length, hitsBeforeRejects, "rejected methods/auth/paths must produce zero gateway upstream hits");

    // --- CHECK 4: Upstream 401 & 403 propagate verbatim through real businessFetch + real DesktopGateway ---
    const res401 = await businessNetwork.businessFetch(
      `${SERVER_BASE}/api/cobrowser/restore-authority?conversation_id=conv-1`,
      { method: "GET", headers: { Authorization: "Bearer bad-tok" } },
    );
    assert.equal(res401.status, 401);

    const res403 = await businessNetwork.businessFetch(
      `${SERVER_BASE}/api/cobrowser/restore-authority?conversation_id=conv-1`,
      { method: "GET", headers: { Authorization: "Bearer forbidden-tok" } },
    );
    assert.equal(res403.status, 403);

    // --- CHECK 5: New server 200 (storage_verified=true) through real gateway restores valid tab & prunes confirmed-closed tab ---
    await controlRequest(pyHarness.controlPort, "POST", "/mode", { mode: "new_200" });
    await controller.retryPendingRestore("server-upgraded");

    assert.equal(docked.length, 1, "verified window must materialize after server supports restore-authority");
    const restoredItems = docked[0].winSpec.conversations["conv-1"].items;
    assert.equal(restoredItems.length, 1, "confirmed-closed tab must be pruned while live tab restores");
    assert.equal(restoredItems[0].sharedTabId, "stab-keep-1");
    assert.equal(controller.getStatus().pendingWindowCount, 0);

    console.log("PASS: aux-restore-gateway-e2e-electron (real businessNetwork + real DesktopGateway + real TLS upstream)");
    controller.beginAppQuit("test-done");
    app.exit(0);
  } catch (err) {
    console.error("FAIL:", err);
    app.exit(1);
  } finally {
    if (pyHarness?.proc) {
      try { pyHarness.proc.stdin.write("QUIT\n"); } catch (_e) {}
      try { pyHarness.proc.kill(); } catch (_e) {}
    }
    if (coreServer) {
      try { coreServer.close(); } catch (_e) {}
    }
  }
});

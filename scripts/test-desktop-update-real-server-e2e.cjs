// Real end-to-end integration driver:
//   Isolated FlopsServer (commit 110b21c5 on authorized SSH host inside TestSandbox,
//   127.0.0.1 only, disposable SQLite + ephemeral Redis Unix socket, synthetic tokens)
//     --[SSH local forward -L 127.0.0.1:...]-->
//   Real FlopsDesktop Python Core (server.py + RuntimeService + ClientRemote)
//     -->
//   Real Electron Renderer (streamInbox.js + desktopReleaseRealtimeAdapter + capsule UI)
//     -->
//   Real Electron Main (desktopUpdater + electron-updater MacUpdater -> real server /api/desktop-update/latest-mac.yml)
//
// Zero production DB/Redis/release/user access, zero public port exposure, zero touch on running desktop.
//
// Usage:
//   node scripts/test-desktop-update-real-server-e2e.cjs \
//     [--ssh-host=steven] \
//     [--server-dir=/home/ubuntu/flowseries/Flops-desktop-upgrade-20261227]

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const crypto = require("node:crypto");
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

const desktopRoot = path.resolve(__dirname, "..");

function parseArgs(argv) {
  const opts = {
    sshHost: process.env.FLOPS_E2E_SSH_HOST || "steven",
    serverDir:
      process.env.FLOPS_E2E_SERVER_DIR ||
      "/home/ubuntu/flowseries/Flops-desktop-upgrade-20261227",
  };
  for (const arg of argv) {
    if (arg.startsWith("--ssh-host=")) opts.sshHost = arg.slice("--ssh-host=".length);
    if (arg.startsWith("--server-dir=")) opts.serverDir = arg.slice("--server-dir=".length);
  }
  return opts;
}

function allocateFreeLocalPort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
    s.on("error", reject);
  });
}

function createDummyZipBuffer(version) {
  const header = Buffer.from([0x50, 0x4b, 0x05, 0x06, ...new Array(18).fill(0)]);
  const body = crypto.randomBytes(240 * 1024);
  const tag = Buffer.from(`FLOPS-REAL-E2E-${version}`, "utf8");
  return Buffer.concat([header, tag, body]);
}

function sha512Base64(buf) {
  return crypto.createHash("sha512").update(buf).digest("base64");
}

function waitForPortOpen(port, timeoutMs = 10000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const sock = net.connect(port, "127.0.0.1");
      sock.once("connect", () => {
        sock.destroy();
        resolve();
      });
      sock.once("error", () => {
        sock.destroy();
        if (Date.now() - start > timeoutMs) {
          reject(new Error(`Timed out waiting for SSH tunnel port 127.0.0.1:${port}`));
        } else {
          setTimeout(attempt, 120);
        }
      });
    };
    attempt();
  });
}

async function main() {
  const { sshHost, serverDir } = parseArgs(process.argv.slice(2));
  const zip062 = createDummyZipBuffer("0.6.2");
  const zip062Sha = sha512Base64(zip062);

  // 1. Local chunked .zip artifact server (bound strictly to 127.0.0.1; reached via real server's 302 redirect)
  let zipRequests = 0;
  let releaseZipTail = null;
  const zipServer = http.createServer((req, res) => {
    if (req.url && req.url.includes("FlopsDesktop-0.6.2-arm64.zip")) {
      zipRequests += 1;
      res.writeHead(200, {
        "Content-Type": "application/zip",
        "Content-Length": zip062.length,
      });
      const split1 = Math.floor(zip062.length * 0.25);
      const split2 = Math.floor(zip062.length * 0.45);
      res.write(zip062.subarray(0, split1));
      setTimeout(() => {
        res.write(zip062.subarray(split1, split2));
      }, 1150);
      releaseZipTail = () => {
        res.end(zip062.subarray(split2));
        releaseZipTail = null;
      };
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });
  await new Promise((resolve) => zipServer.listen(0, "127.0.0.1", resolve));
  const zipPort = zipServer.address().port;
  const zip062Url = `http://127.0.0.1:${zipPort}/FlopsDesktop-0.6.2-arm64.zip`;

  // 2. Start isolated FlopsServer inside TestSandbox on remote SSH host (127.0.0.1 only, zero prod access)
  const remotePythonScript = `
import json, os, socket, subprocess, sys, threading, time, types
from pathlib import Path
from uuid import uuid4

os.environ["LITELLM_LOCAL_MODEL_COST_MAP"] = "True"
os.chdir(sys.argv[2])
sys.path.insert(0, os.getcwd())
sys.path.insert(0, os.path.join(os.getcwd(), "backend"))

from scripts.test_sandbox import TestSandbox

CHILD_PUBLISH = r'''
import json, os, sys, types
from pathlib import Path
import redis

os.environ["LITELLM_LOCAL_MODEL_COST_MAP"] = "True"
sys.path.insert(0, os.getcwd())
sys.path.insert(0, os.path.join(os.getcwd(), "backend"))

config = types.ModuleType("config")
config.FLOPS_TRANSPORT_PRIVATE_KEY_PATH = str(Path(os.environ["FLOPS_TEST_ROOT"]) / "transport-private.pem")
config.ADMIN_USER_IDS = ("release_admin_e2e",)
sys.modules["config"] = config

import server
from fastapi.testclient import TestClient
from infra import redis_clients
from subsystems.releasing_system import desktop as desktop_mod

desktop_mod.ADMIN_USER_IDS = ("release_admin_e2e",)
with redis.Redis(unix_socket_path=os.environ["FLOPS_TEST_REDIS_SOCKET"], db=28) as backing:
    server.redis_client_user = redis_clients.redis_client_user = server.app.state.redis_user = backing
    resp = TestClient(server.app).patch(
        f"/api/admin/desktop-releases/{sys.argv[1]}",
        headers={"Authorization": f"Bearer {sys.argv[3]}"},
        json={"platform": sys.argv[2], "published": True},
    )
    assert resp.status_code == 200, (resp.status_code, resp.text)
'''

zip_url = sys.argv[3]
zip_sha = sys.argv[4]
zip_size = int(sys.argv[5])

with TestSandbox() as sb:
    import redis
    import uvicorn

    config = types.ModuleType("config")
    config.FLOPS_TRANSPORT_PRIVATE_KEY_PATH = str(Path(os.environ["FLOPS_TEST_ROOT"]) / "transport-private.pem")
    config.ADMIN_USER_IDS = ("release_admin_e2e",)
    sys.modules["config"] = config

    import server
    from infra import redis_clients
    from subsystems.releasing_system import desktop as desktop_mod

    desktop_mod.ADMIN_USER_IDS = ("release_admin_e2e",)
    backing = redis.Redis(unix_socket_path=sb.socket, db=28)
    server.redis_client_user = redis_clients.redis_client_user = server.app.state.redis_user = backing

    user_token = uuid4().hex
    admin_token = uuid4().hex
    backing.setex(f"access_token_lookup:{user_token}", 300, "e2e_desktop_user")
    backing.setex(f"access_token:e2e_desktop_user:{user_token}", 300, "synthetic")
    backing.setex(f"access_token_lookup:{admin_token}", 300, "release_admin_e2e")
    backing.setex(f"access_token:release_admin_e2e:{admin_token}", 300, "synthetic")
    backing.set("user:release_admin_e2e", json.dumps({"id": "release_admin_e2e", "username": "release_admin_e2e"}))

    def seed(ver, published, cos_url, sha, size):
        data = {
            "version": ver,
            "platform": "darwin-arm64",
            "filename": f"FlopsDesktop-{ver}-arm64.zip",
            "cos_url": cos_url,
            "filename_dmg": f"FlopsDesktop-{ver}-arm64.dmg",
            "cos_url_dmg": f"http://127.0.0.1:9/FlopsDesktop-{ver}-arm64.dmg",
            "sha512": sha,
            "size": size,
            "published": published,
            "closed": False,
            "release_date": "2026-12-28T02:00:00+00:00",
            "uploaded_at": "2026-12-28T02:00:00+00:00",
        }
        backing.set(f"desktop_release:{ver}:darwin-arm64", json.dumps(data))
        backing.sadd("desktop_releases", f"{ver}:darwin-arm64")

    seed("0.6.1", True, "http://127.0.0.1:9/FlopsDesktop-0.6.1-arm64.zip", "sha-061", 1024)
    seed("0.6.2", False, zip_url, zip_sha, zip_size)

    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.bind(("127.0.0.1", 0))
    sock.listen(128)
    port = sock.getsockname()[1]

    uv_config = uvicorn.Config(server.app, log_level="warning", lifespan="off")
    uv_server = uvicorn.Server(uv_config)
    uv_thread = threading.Thread(target=uv_server.run, kwargs={"sockets": [sock]}, daemon=True)
    uv_thread.start()
    while not uv_server.started:
        time.sleep(0.05)

    head_sha = subprocess.check_output(["git", "rev-parse", "--short", "HEAD"], text=True).strip()
    print("REMOTE_READY " + json.dumps({
        "port": port,
        "userToken": user_token,
        "adminToken": admin_token,
        "serverCommit": head_sha,
    }), flush=True)

    for raw_line in sys.stdin:
        cmd = raw_line.strip()
        if cmd == "PUBLISH_0_6_2":
            child = subprocess.run(
                [sys.executable, "-c", CHILD_PUBLISH, "0.6.2", "darwin-arm64", admin_token],
                env=os.environ.copy(),
                capture_output=True,
                text=True,
                timeout=30,
            )
            if child.returncode != 0:
                print("PUBLISH_ERROR " + json.dumps({"rc": child.returncode, "stderr": child.stderr[-500:]}), flush=True)
            else:
                print("PUBLISHED_OK 0.6.2", flush=True)
        elif cmd == "QUIT":
            break

    uv_server.should_exit = True
    uv_thread.join(timeout=5)
    backing.close()
`;

  const remoteB64 = Buffer.from(remotePythonScript, "utf8").toString("base64");
  const remoteProc = spawn(
    "ssh",
    [
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=10",
      sshHost,
      `python3 -u -c 'import base64,sys; exec(base64.b64decode(sys.argv[1]).decode())' ${remoteB64} ${JSON.stringify(serverDir)} ${JSON.stringify(zip062Url)} ${JSON.stringify(zip062Sha)} ${zip062.length}`,
    ],
    { stdio: ["pipe", "pipe", "pipe"] },
  );

  let tunnelProc = null;
  let electronProc = null;
  let controlServer = null;
  const userDataDir = path.join(os.tmpdir(), `flops-probe-real-e2e-${crypto.randomUUID()}`);

  try {
    const remoteMeta = await new Promise((resolve, reject) => {
      let stdoutBuf = "";
      let stderrBuf = "";
      const timer = setTimeout(() => {
        reject(new Error(`Timed out starting remote sandbox server. stderr=${stderrBuf}`));
      }, 30000);
      remoteProc.stdout.on("data", (chunk) => {
        stdoutBuf += chunk.toString("utf8");
        const m = /REMOTE_READY (\{[^\n]+\})/.exec(stdoutBuf);
        if (m) {
          clearTimeout(timer);
          resolve(JSON.parse(m[1]));
        }
      });
      remoteProc.stderr.on("data", (chunk) => {
        stderrBuf += chunk.toString("utf8");
      });
      remoteProc.on("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`Remote server exited early (${code}). stderr=${stderrBuf}`));
      });
    });

    const triggerCrossProcessPublish = () =>
      new Promise((resolve, reject) => {
        let buf = "";
        const timer = setTimeout(() => reject(new Error("Cross-process publish timed out")), 30000);
        const onData = (chunk) => {
          buf += chunk.toString("utf8");
          if (buf.includes("PUBLISHED_OK 0.6.2")) {
            clearTimeout(timer);
            remoteProc.stdout.off("data", onData);
            resolve({ ok: true, version: "0.6.2" });
          } else if (buf.includes("PUBLISH_ERROR")) {
            clearTimeout(timer);
            remoteProc.stdout.off("data", onData);
            reject(new Error(buf));
          }
        };
        remoteProc.stdout.on("data", onData);
        remoteProc.stdin.write("PUBLISH_0_6_2\n");
      });

    // 3. Open encrypted SSH local port forward strictly bound to 127.0.0.1
    const localTunnelPort = await allocateFreeLocalPort();
    tunnelProc = spawn(
      "ssh",
      [
        "-o",
        "BatchMode=yes",
        "-o",
        "ExitOnForwardFailure=yes",
        "-N",
        "-L",
        `127.0.0.1:${localTunnelPort}:127.0.0.1:${remoteMeta.port}`,
        sshHost,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    await waitForPortOpen(localTunnelPort, 10000);

    // 4. Local loopback control endpoint for Electron probe to trigger cross-process publish & zip release
    controlServer = http.createServer(async (req, res) => {
      try {
        if (req.method === "POST" && req.url === "/publish-0.6.2") {
          const result = await triggerCrossProcessPublish();
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        }
        if (req.method === "POST" && req.url === "/release-zip") {
          if (typeof releaseZipTail === "function") releaseZipTail();
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        if (req.method === "POST" && req.url === "/stats") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ zipRequests }));
          return;
        }
        res.writeHead(404);
        res.end("not found");
      } catch (err) {
        res.writeHead(500, { "Content-Type": "text/plain" });
        res.end(String(err.message || err));
      }
    });
    await new Promise((resolve) => controlServer.listen(0, "127.0.0.1", resolve));
    const controlUrl = `http://127.0.0.1:${controlServer.address().port}`;

    // 5. Launch our existing Electron + Core + electron-updater probe against the REAL remote FlopsServer!
    const electronBin = path.join(desktopRoot, "node_modules", ".bin", "electron");
    const probeScript = path.join(desktopRoot, "scripts", "test-desktop-update-capsule-electron.cjs");
    electronProc = spawn(
      electronBin,
      [probeScript, `--user-data-dir=${userDataDir}`],
      {
        cwd: desktopRoot,
        env: {
          ...process.env,
          FLOPS_E2E_REAL_SERVER_URL: `http://127.0.0.1:${localTunnelPort}`,
          FLOPS_E2E_USER_TOKEN: remoteMeta.userToken,
          FLOPS_E2E_CONTROL_URL: controlUrl,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    const probeResult = await new Promise((resolve, reject) => {
      let stdout = "";
      let stderr = "";
      electronProc.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
      electronProc.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
      electronProc.on("exit", (code) => {
        if (code !== 0) {
          reject(new Error(`Electron probe failed (exit ${code}).\nstdout:\n${stdout}\nstderr:\n${stderr}`));
          return;
        }
        const jsonStart = stdout.lastIndexOf('{\n  "ok": true');
        assert.ok(jsonStart >= 0, `Expected JSON summary in stdout:\n${stdout}`);
        const jsonEnd = stdout.indexOf("\n}\n", jsonStart);
        const rawJson = jsonEnd >= 0 ? stdout.slice(jsonStart, jsonEnd + 2) : stdout.slice(jsonStart);
        resolve(JSON.parse(rawJson));
      });
    });

    console.log(
      JSON.stringify(
        {
          ok: true,
          serverHost: sshHost,
          serverDir,
          serverCommit: remoteMeta.serverCommit,
          probeResult,
        },
        null,
        2,
      ),
    );
  } finally {
    if (controlServer) controlServer.close();
    zipServer.close();
    if (electronProc && !electronProc.killed) {
      try { electronProc.kill("SIGTERM"); } catch (_e) {}
    }
    if (tunnelProc && !tunnelProc.killed) {
      try { tunnelProc.kill("SIGTERM"); } catch (_e) {}
    }
    if (remoteProc && !remoteProc.killed) {
      try {
        remoteProc.stdin.write("QUIT\n");
        remoteProc.stdin.end();
      } catch (_e) {}
      setTimeout(() => {
        try { if (!remoteProc.killed) remoteProc.kill("SIGTERM"); } catch (_e) {}
      }, 2000).unref();
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

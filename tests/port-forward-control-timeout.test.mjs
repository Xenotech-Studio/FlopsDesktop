import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const Module = require("node:module");
const ipcHandlersPath = path.resolve(process.cwd(), "main/ipcHandlers.js");
const portForwardControlPath = path.resolve(process.cwd(), "main/portForwardControl.js");

function registerWithHarness({ stubPortForwardControl = null } = {}) {
  const registered = new Map();
  const runtimeCalls = [];
  const portRequestCalls = [];
  const codingAgentCalls = [];
  let gatewayLoader = null;
  const launchTarget = { command: "/usr/bin/python3", args: ["-m", "python_core.runtime"], cwd: process.cwd() };

  const mainFrame = { url: "http://localhost:4000/" };
  const otherFrame = { url: "http://localhost:4000/subframe" };
  const mainWebContents = { mainFrame };
  const mainWindow = { webContents: mainWebContents };

  const fakeIpcMain = {
    handle(channel, fn) {
      registered.set(channel, fn);
    },
    on() {},
  };

  const fakeRuntime = {
    async requestRuntimeWithAutoStart(reqPath, reqInit) {
      runtimeCalls.push({ reqPath, reqInit });
      return { ok: true };
    },
    async requestRuntimeStatusOnly() { return {}; },
    async startCoreServiceFromUi() { return {}; },
    async restartCoreServiceFromUi() { return {}; },
    async stopCoreServiceFromUi() { return {}; },
    getRuntimeLaunchTarget() { return launchTarget; },
  };

  const fakeBusinessNetwork = {
    configureGateway(loader) { gatewayLoader = loader; },
    initialize: async () => ({}),
    save: async () => ({}),
    status: () => ({}),
    desktopGateway: async () => ({}),
  };

  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === "electron") {
      return {
        ipcMain: fakeIpcMain,
        app: { getPath: () => os.tmpdir(), getVersion: () => "0.0.0-test", isPackaged: false, on() {} },
        BrowserWindow: { getAllWindows: () => [] },
        dialog: {},
        shell: {},
        clipboard: {},
        nativeTheme: { shouldUseDarkColors: false },
        screen: {},
        Menu: {},
        session: {},
      };
    }
    if (request === "./businessNetwork" && parent?.filename === ipcHandlersPath) {
      return fakeBusinessNetwork;
    }
    if (stubPortForwardControl && request === "./portForwardControl" && parent?.filename === ipcHandlersPath) {
      return {
        request(payload, timeoutMs, target) {
          portRequestCalls.push({ payload, timeoutMs, target });
          return Promise.resolve({ ok: true, result: { echoed: payload } });
        },
        requestCodingAgent(payload, timeoutMs, target) {
          codingAgentCalls.push({ payload, timeoutMs, target });
          return Promise.resolve({ ok: true, result: { echoed: payload } });
        },
      };
    }
    return origLoad.apply(this, arguments);
  };

  delete require.cache[ipcHandlersPath];
  if (!stubPortForwardControl) {
    delete require.cache[portForwardControlPath];
  }
  try {
    const { registerIpcHandlers } = require(ipcHandlersPath);
    registerIpcHandlers({
      ipcMain: fakeIpcMain,
      app: { getPath: () => os.tmpdir(), getVersion: () => "0.0.0-test", isPackaged: false, on() {} },
      getMainWindow: () => mainWindow,
      runtime: fakeRuntime,
      settings: {
        readWindowCloseSetting: () => ({}),
        writeWindowCloseSetting: () => {},
      },
      launchAgent: {},
      shell: {},
    });
  } finally {
    Module._load = origLoad;
  }

  return {
    registered,
    runtimeCalls,
    portRequestCalls,
    codingAgentCalls,
    launchTarget,
    trustedEvent: { sender: mainWebContents, senderFrame: mainFrame },
    untrustedFrameEvent: { sender: mainWebContents, senderFrame: otherFrame },
    untrustedSenderEvent: { sender: { mainFrame }, senderFrame: mainFrame },
    getGatewayLoader: () => gatewayLoader,
  };
}

test("core:ports:control passes 20000ms timeout for trusted requests and rejects untrusted frames", async () => {
  const harness = registerWithHarness({ stubPortForwardControl: true });
  const handler = harness.registered.get("core:ports:control");
  assert.equal(typeof handler, "function");

  const ops = [
    { op: "status" },
    { op: "remote_ls" },
    { op: "export", port: 5173, name: "web" },
    { op: "import", export: "ex_1", local_port: 15173 },
    { op: "suggest_local_port", source_port: 5173 },
    { op: "revoke", id: "ex_1" },
    { op: "device_status", device_id: "dev_remote" },
    { op: "device_export", device_id: "dev_remote", port: 5173, name: "" },
    { op: "device_revoke", device_id: "dev_remote", id: "ex_1" },
  ];

  for (const payload of ops) {
    const reply = await handler(harness.trustedEvent, payload);
    assert.equal(reply.ok, true);
  }

  assert.equal(harness.portRequestCalls.length, ops.length);
  for (let i = 0; i < ops.length; i += 1) {
    assert.deepEqual(harness.portRequestCalls[i].payload, ops[i]);
    assert.equal(harness.portRequestCalls[i].timeoutMs, 20000);
    assert.equal(harness.portRequestCalls[i].target, harness.launchTarget);
  }

  assert.deepEqual(
    await handler(harness.untrustedFrameEvent, { op: "status" }),
    { ok: false, error: "forbidden" },
  );
  assert.deepEqual(
    await handler(harness.untrustedSenderEvent, { op: "status" }),
    { ok: false, error: "forbidden" },
  );
  assert.equal(harness.portRequestCalls.length, ops.length);
});

test("non-port control operations keep their existing timeouts unchanged", async () => {
  const harness = registerWithHarness({ stubPortForwardControl: true });

  const gatewayLoader = harness.getGatewayLoader();
  assert.equal(typeof gatewayLoader, "function");
  await gatewayLoader();
  assert.equal(harness.codingAgentCalls.length, 1);
  assert.deepEqual(harness.codingAgentCalls[0].payload, { op: "desktop_network.gateway" });
  assert.equal(harness.codingAgentCalls[0].timeoutMs, 5000);
  assert.equal(harness.codingAgentCalls[0].target, harness.launchTarget);

  const codingHandler = harness.registered.get("core:coding-agents:control");
  assert.equal(typeof codingHandler, "function");
  await codingHandler(harness.trustedEvent, { op: "coding_agents.list" });
  assert.equal(harness.codingAgentCalls.length, 2);
  assert.deepEqual(harness.codingAgentCalls[1].payload, { op: "coding_agents.list" });
  assert.equal(harness.codingAgentCalls[1].timeoutMs, 26000);
  assert.equal(harness.codingAgentCalls[1].target, harness.launchTarget);

  const sessionHandler = harness.registered.get("core:auth:session");
  assert.equal(typeof sessionHandler, "function");
  await sessionHandler(harness.trustedEvent);
  assert.equal(harness.runtimeCalls.length, 1);
  assert.equal(harness.runtimeCalls[0].reqPath, "/core/auth/session");
  assert.equal(harness.runtimeCalls[0].reqInit, undefined);
});

test("core:ports:control waits past 5000ms on a real Unix control socket while socket timeouts still trigger", { skip: process.platform === "win32" }, async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "flops-pf-"));
  const sockDir = path.join(tmpHome, ".flops-desktop", "portfwd");
  const sockPath = path.join(sockDir, "control.sock");
  fs.mkdirSync(sockDir, { recursive: true, mode: 0o700 });

  let replyDelayMs = 0;
  const timers = new Set();
  const server = net.createServer((socket) => {
    let buf = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (buf.length < 4) return;
      const size = buf.readUInt32BE(0);
      if (buf.length < 4 + size) return;
      const req = JSON.parse(buf.subarray(4, 4 + size).toString("utf8"));
      const delay = replyDelayMs;
      const timer = setTimeout(() => {
        timers.delete(timer);
        if (socket.destroyed) return;
        const body = Buffer.from(JSON.stringify({
          ok: true,
          result: { op: req.op, device_id: req.device_id, exports: [], imports: [] },
        }), "utf8");
        const frame = Buffer.allocUnsafe(4 + body.length);
        frame.writeUInt32BE(body.length, 0);
        body.copy(frame, 4);
        socket.end(frame);
      }, delay);
      timers.add(timer);
    });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(sockPath, resolve);
  });

  const origHomedir = os.homedir;
  os.homedir = () => tmpHome;
  try {
    const portForwardControl = require(portForwardControlPath);

    // 1) Verify short explicit timeout still fails cleanly with control_timeout.
    replyDelayMs = 250;
    const timedOut = await portForwardControl.request({ op: "device_status", device_id: "dev_slow" }, 60);
    assert.deepEqual(timedOut, {
      ok: false,
      error: "control_timeout",
      message: "Core 控制通道超时",
    });

    // 2) Verify real core:ports:control IPC handler completes when Core responds after >5000ms
    //    (e.g., 5s primary connect fallback + relay/device round-trip).
    const harness = registerWithHarness({ stubPortForwardControl: false });
    const handler = harness.registered.get("core:ports:control");
    replyDelayMs = 5200;
    const startedAt = Date.now();
    const reply = await handler(harness.trustedEvent, { op: "device_status", device_id: "dev_remote" });
    const elapsedMs = Date.now() - startedAt;

    assert.equal(reply.ok, true);
    assert.deepEqual(reply.result, {
      op: "device_status",
      device_id: "dev_remote",
      exports: [],
      imports: [],
    });
    assert.ok(elapsedMs >= 5000, `expected reply after >5000ms fallback delay, got ${elapsedMs}ms`);
  } finally {
    os.homedir = origHomedir;
    for (const timer of timers) clearTimeout(timer);
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

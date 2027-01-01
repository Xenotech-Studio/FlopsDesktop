#!/usr/bin/env node
/**
 * `main/coreProcess.js` 与 `main/runtime.js` 停止链路的测试（无 jest：受控 require 沙箱）。
 *
 * 验的都是「多来源 Core 互相清得掉、清得干净」直接依赖的行为，且大多**只在跨进程时才
 * 成立**，所以起真的子进程来验，不 mock 内核：
 *
 * - 按端口定位：三种启动方式进程名不同（Python / flops-core / 二者皆可），只能按端口找。
 * - 进程组组长判定：只有组长才能 kill(-pid)。用户在终端里手起的 core 与那个 shell 同组，
 *   对它 kill(-pid) 会把用户整个终端会话带走 —— 这个判定错了是要出人命的。
 * - SIGTERM 优先于 SIGKILL：core 的后台任务与 PTY 都不在它进程组里，只有 core 自己
 *   收到 SIGTERM 后跑的清理能收走它们；直接 SIGKILL 留一地孤儿。
 * - 「用户已停止」闸门：停完不许被那几十处 requestRuntimeWithAutoStart 自动拉回。
 *
 * 跑法（FlopsDesktop 根目录）::
 *
 *     node scripts/test-core-process.js
 */

"use strict";

const assert = require("assert");
const { spawn, spawnSync } = require("child_process");
const fs = require("fs");
const http = require("http");
const Module = require("module");
const os = require("os");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");

let passed = 0;
const failures = [];
const pending = [];

function test(name, fn) {
  pending.push({ name, fn });
}

async function runAll() {
  for (const { name, fn } of pending) {
    try {
      await fn();
      passed += 1;
      console.log(`  ✓ ${name}`);
    } catch (error) {
      failures.push(`${name}\n    ${(error && error.stack) || error}`);
      console.error(`  ✗ ${name}`);
    }
  }
}

/**
 * 在受控沙箱里加载一个主进程模块，把 `electron` 换成桩。
 * main/runtime.js 顶层 require("electron")，测试环境里没有。
 */
function loadMainModule(relPath, electronStub, overrides = {}) {
  const abs = path.join(ROOT, relPath);
  const src = fs.readFileSync(abs, "utf8");
  const m = new Module(abs, null);
  m.filename = abs;
  m.paths = Module._nodeModulePaths(path.dirname(abs));
  const originalRequire = m.require.bind(m);
  m.require = (request) => {
    if (request === "electron") return electronStub;
    if (Object.hasOwn(overrides, request)) return overrides[request];
    return originalRequire(request);
  };
  m._compile(src, abs);
  return m.exports;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function pidAliveRaw(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return Boolean(error && error.code === "EPERM");
  }
}

/**
 * 等子进程真正退出。
 *
 * 断言"死了没"不能用 signal 0：这些假 core 是本测试进程的子进程，退出后到被
 * libuv 回收之间是僵尸，signal 0 照样成功。用 'exit' 事件才是独立可信的判据
 * （也避免拿被测代码自己的 pidAlive 去验它自己）。
 */
function waitForChildExit(child, timeoutMs = 8000) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

/**
 * 起一个占端口的假 core。
 *
 * 用假 core 而不是真 core，是为了能精确制造各种"不听话"的姿态（不理 SIGTERM、
 * 不理 shutdown 请求），这些正是三段式停止要兜住的情况；真 core 太听话，
 * 反而测不出强杀那一段。真 core 的生命周期由
 * python_core/tests/test_runtime_lifecycle.py 覆盖。
 */
function spawnFakeCore({ port, detached, gracefulMarkerPath, ignoreSigterm, exitOnShutdown }) {
  const script = `
    const http = require("http");
    const fs = require("fs");
    const server = http.createServer((req, res) => {
      if (${Boolean(exitOnShutdown)} && req.url === "/core/runtime/shutdown") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        setTimeout(() => { server.close(); process.exit(0); }, 50);
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, pid: process.pid, port: ${port}, launcher: "cli" }));
    });
    server.listen(${port}, "127.0.0.1", () => console.log("READY"));
    process.on("SIGTERM", () => {
      ${ignoreSigterm ? "" : `
      ${gracefulMarkerPath ? `fs.writeFileSync(${JSON.stringify(gracefulMarkerPath)}, "cleaned");` : ""}
      server.close();
      process.exit(0);
      `}
    });
  `;
  const child = spawn(process.execPath, ["-e", script], {
    stdio: ["ignore", "pipe", "pipe"],
    detached: Boolean(detached),
  });
  // 内核给出的死因，独立于被测代码自己的记账：signal="SIGKILL" 才算真的被强杀，
  // code=0 才算它自己优雅退的。只看 terminateCoreProcess 返回的 mode 是自证。
  child.exitInfo = new Promise((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  return new Promise((resolve, reject) => {
    let out = "";
    const timer = setTimeout(() => reject(new Error("fake core 启动超时")), 15000);
    child.stdout.on("data", (d) => {
      out += String(d);
      if (out.includes("READY")) {
        clearTimeout(timer);
        resolve(child);
      }
    });
    child.on("error", reject);
  });
}

function freePort() {
  const srv = http.createServer();
  return new Promise((resolve) => {
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

const fixtureHome = fs.mkdtempSync(path.join(os.tmpdir(), "flops-core-process-"));
process.on("exit", () => fs.rmSync(fixtureHome, { recursive: true, force: true }));
const coreProcess = loadMainModule("main/coreProcess.js", {}, {
  os: { ...os, homedir: () => fixtureHome },
});
const runtimeStubs = { "./coreProcess": coreProcess, "./browserView": { getBridgeInfo: () => null } };

// ── 定位 ──────────────────────────────────────────────────────────────────
test("findListenerPidsOnPort：能按端口找到监听进程（与进程名无关）", async () => {
  const port = await freePort();
  const child = await spawnFakeCore({ port });
  try {
    const pids = coreProcess.findListenerPidsOnPort(port);
    assert.ok(pids.includes(child.pid), `端口 ${port} 上应找到 pid ${child.pid}，实得 ${JSON.stringify(pids)}`);
  } finally {
    child.kill("SIGKILL");
  }
});

test("findListenerPidsOnPort：空端口返回空数组", async () => {
  const port = await freePort();
  assert.deepStrictEqual(coreProcess.findListenerPidsOnPort(port), []);
});

test("findListenerPidsOnPort：非法端口不炸", () => {
  assert.deepStrictEqual(coreProcess.findListenerPidsOnPort(0), []);
  assert.deepStrictEqual(coreProcess.findListenerPidsOnPort(-1), []);
  assert.deepStrictEqual(coreProcess.findListenerPidsOnPort(null), []);
});

test("readCoreLockFile：能读出 pid/launcher，损坏或缺失返回 null", () => {
  const lockPath = coreProcess.RUNTIME_LOCK_FILE;
  const backup = fs.existsSync(lockPath) ? fs.readFileSync(lockPath, "utf8") : null;
  try {
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: 4242, port: 18300, launcher: "cli", core_version: "9.9.9" }),
    );
    const info = coreProcess.readCoreLockFile();
    assert.strictEqual(info.pid, 4242);
    assert.strictEqual(info.launcher, "cli");
    assert.strictEqual(info.coreVersion, "9.9.9");

    fs.writeFileSync(lockPath, "{ not json");
    assert.strictEqual(coreProcess.readCoreLockFile(), null);

    fs.writeFileSync(lockPath, JSON.stringify({ port: 18300 }));
    assert.strictEqual(coreProcess.readCoreLockFile(), null, "没有 pid 的锁文件必须当无效");

    fs.unlinkSync(lockPath);
    assert.strictEqual(coreProcess.readCoreLockFile(), null);
  } finally {
    if (backup !== null) {
      fs.writeFileSync(lockPath, backup);
    } else if (fs.existsSync(lockPath)) {
      fs.unlinkSync(lockPath);
    }
  }
});

test("describeCoreTarget：把 launcher 翻成人话（UI 要靠它说清关掉的是谁）", () => {
  assert.match(
    coreProcess.describeCoreTarget({ pid: 7, launcher: "desktop-dev", coreVersion: "1.0" }),
    /pid=7.*开发模式/,
  );
  assert.match(
    coreProcess.describeCoreTarget({ pid: 8, launcher: "cli" }),
    /命令行/,
  );
  assert.strictEqual(coreProcess.describeCoreTarget(null), "未知实例");
});

// ── 进程组判定（误判会杀掉用户的终端会话）────────────────────────────────
test("isProcessGroupLeader：detached 起的是组长，普通子进程不是", async function () {
  if (process.platform === "win32") return;
  const port = await freePort();
  const detachedChild = await spawnFakeCore({ port, detached: true });
  const port2 = await freePort();
  const inheritedChild = await spawnFakeCore({ port: port2, detached: false });
  try {
    assert.strictEqual(
      coreProcess.isProcessGroupLeader(detachedChild.pid),
      true,
      "Electron/CLI 都用 detached 起 core，它必须被判为组长",
    );
    assert.strictEqual(
      coreProcess.isProcessGroupLeader(inheritedChild.pid),
      false,
      "与父进程同组的进程绝不能被判为组长——否则 kill(-pid) 会波及整个会话",
    );
  } finally {
    try { process.kill(-detachedChild.pid, "SIGKILL"); } catch (_e) { detachedChild.kill("SIGKILL"); }
    inheritedChild.kill("SIGKILL");
  }
});

test("isProcessGroupLeader：不存在的 pid 返回 false（不得误判成可杀组）", () => {
  if (process.platform === "win32") return;
  assert.strictEqual(coreProcess.isProcessGroupLeader(999999), false);
});

// ── 终结 ──────────────────────────────────────────────────────────────────
test("terminateCoreProcess：先 SIGTERM，让 core 有机会自己清理", async () => {
  if (process.platform === "win32") return;
  const port = await freePort();
  const marker = path.join(os.tmpdir(), `flops-core-test-${Date.now()}-${port}.marker`);
  const child = await spawnFakeCore({ port, detached: true, gracefulMarkerPath: marker });
  try {
    const result = await coreProcess.terminateCoreProcess(child.pid);
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.mode, "terminated", "能优雅退出的进程不该走到 SIGKILL");
    assert.ok(
      fs.existsSync(marker),
      "SIGTERM 必须先送达并让目标跑完清理——直接 SIGKILL 会把后台任务/PTY 留成孤儿",
    );
    const { code, signal } = await child.exitInfo;
    assert.strictEqual(signal, null, `不该是被信号打死的，实得 ${signal}`);
    assert.strictEqual(code, 0, "应当是目标自己 exit(0) 退出的");
  } finally {
    if (fs.existsSync(marker)) fs.unlinkSync(marker);
    if (pidAliveRaw(child.pid)) child.kill("SIGKILL");
  }
});

test("terminateCoreProcess：SIGTERM 无效时升级到 SIGKILL", async () => {
  if (process.platform === "win32") return;
  const port = await freePort();
  const child = await spawnFakeCore({ port, detached: true, ignoreSigterm: true });
  try {
    const result = await coreProcess.terminateCoreProcess(child.pid, { graceMs: 1200 });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.mode, "killed", "赖着不走的必须被强杀");
    assert.strictEqual(await waitForChildExit(child, 2000), true, "进程必须真的没了");
    const { signal } = await child.exitInfo;
    assert.strictEqual(signal, "SIGKILL", `必须是被 SIGKILL 打死的，实得 ${signal}`);
  } finally {
    if (pidAliveRaw(child.pid)) child.kill("SIGKILL");
  }
});

test("terminateCoreProcess：已经没了的 pid 返回 already_gone 而不是失败", async () => {
  const port = await freePort();
  const child = await spawnFakeCore({ port });
  child.kill("SIGKILL");
  await sleep(600);
  const result = await coreProcess.terminateCoreProcess(child.pid);
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.mode, "already_gone");
});

test("terminateCoreProcess：非法 pid 直接拒绝（别把 0 / 负数送进 kill）", async () => {
  for (const bad of [0, -1, null, undefined, NaN]) {
    const result = await coreProcess.terminateCoreProcess(bad);
    assert.strictEqual(result.ok, false, `pid=${bad} 应被拒绝`);
    assert.strictEqual(result.mode, "invalid_pid");
  }
});

// ── 三段式停止 + 「用户已停止」闸门 ──────────────────────────────────────
/**
 * 把 main/runtime.js 指向一个测试端口再加载。
 *
 * 必须指到假端口：默认 18300 上跑的是开发者本机真正的 core，直接加载会让测试
 * 顺手把它停掉。RUNTIME_BASE_URL 在 runtimeClient 模块加载时读一次 env，
 * 所以要先设 env 再清 require 缓存。
 */
function loadRuntimeOnPort(port, overrides = {}) {
  const prev = process.env.FLOPS_RUNTIME_URL;
  process.env.FLOPS_RUNTIME_URL = `http://127.0.0.1:${port}`;
  delete require.cache[require.resolve(path.join(ROOT, "bridge/runtimeClient.js"))];
  try {
    return loadMainModule("main/runtime.js", {
      app: { isPackaged: false, getPath: () => os.tmpdir() },
      BrowserWindow: { getAllWindows: () => [] },
    }, { ...runtimeStubs, ...overrides });
  } finally {
    if (prev === undefined) {
      delete process.env.FLOPS_RUNTIME_URL;
    } else {
      process.env.FLOPS_RUNTIME_URL = prev;
    }
    delete require.cache[require.resolve(path.join(ROOT, "bridge/runtimeClient.js"))];
  }
}

test("stopCoreServiceFromUi：core 配合时走协作式，不强杀", async () => {
  const port = await freePort();
  const child = await spawnFakeCore({ port, detached: true, exitOnShutdown: true });
  const runtime = loadRuntimeOnPort(port);
  try {
    const result = await runtime.stopCoreServiceFromUi();
    assert.strictEqual(result.ok, true, JSON.stringify(result));
    assert.strictEqual(result.stage, "cooperative", "能优雅关停就不该动刀");
    assert.deepStrictEqual(result.killed, []);
    // 定位必须发生在关停之前，否则事后无从知道关掉的是谁
    assert.ok(result.targets.length > 0, "必须报出关掉的是哪个实例");
    assert.match(result.targets[0], /命令行/, "应翻出 launcher（假 core 自报 cli）");
    assert.strictEqual(await waitForChildExit(child), true);
    assert.strictEqual((await runtime.requestRuntimeStatusOnly()).details_state, "offline");
  } finally {
    if (pidAliveRaw(child.pid)) child.kill("SIGKILL");
  }
});

test("stopCoreServiceFromUi：core 不配合时升级强杀（这是旧实现放弃的那一步）", async () => {
  const port = await freePort();
  const child = await spawnFakeCore({ port, detached: true, ignoreSigterm: true });
  const runtime = loadRuntimeOnPort(port);
  try {
    const result = await runtime.stopCoreServiceFromUi();
    assert.strictEqual(result.ok, true, JSON.stringify(result));
    assert.strictEqual(result.stage, "force");
    assert.strictEqual(result.mode, "force_killed");
    assert.ok(result.killed.length > 0, "应报出实际被强杀的目标");
    assert.strictEqual(await waitForChildExit(child, 2000), true, "进程必须真的没了");
    const { code, signal } = await child.exitInfo;
    if (process.platform === "win32") {
      // Windows 没有 POSIX 信号：taskkill /F 让进程带非零码退出、signal 恒为 null。
      // 死因判据退化为"不是它自己 exit(0) 优雅退的"——假 core 优雅退是 exit(0)。
      assert.notStrictEqual(code, 0, `强杀后不该是优雅退出（code=0），实得 code=${code} signal=${signal}`);
    } else {
      assert.strictEqual(signal, "SIGKILL", `必须是被 SIGKILL 打死的，实得 ${signal}`);
    }
  } finally {
    if (pidAliveRaw(child.pid)) child.kill("SIGKILL");
  }
});

test("stopCoreServiceFromUi：停止后自动重启被闸门挡住，显式启动才解除", async () => {
  const port = await freePort();
  const first = await spawnFakeCore({ port, detached: true, exitOnShutdown: true });
  const runtime = loadRuntimeOnPort(port);
  let second = null;
  try {
    assert.strictEqual(runtime.isCoreStoppedByUser(), false, "初始不该是「已停止」");
    const before = await runtime.ensureServiceProcess();
    assert.strictEqual(before.mode, "already_running");

    await runtime.stopCoreServiceFromUi();
    assert.strictEqual(
      runtime.isCoreStoppedByUser(),
      true,
      "停止后必须置闸门，否则那几十处 requestRuntimeWithAutoStart 会立刻把 core 拉回来",
    );

    // 闸门期间 ensureServiceProcess 是自动重启的唯一入口，必须被挡住
    const auto = await runtime.ensureServiceProcess();
    assert.strictEqual(auto.ok, false);
    assert.strictEqual(auto.mode, "stopped_by_user");

    // 显式启动解除闸门（端口上先放一个活的，免得真去 spawn python）
    second = await spawnFakeCore({ port, detached: true });
    const started = await runtime.startCoreServiceFromUi();
    assert.strictEqual(started.ok, true);
    assert.strictEqual(runtime.isCoreStoppedByUser(), false, "显式启动必须解除闸门");

    const after = await runtime.ensureServiceProcess();
    assert.strictEqual(after.ok, true, "解除后自动重启链路要恢复");
  } finally {
    if (pidAliveRaw(first.pid)) first.kill("SIGKILL");
    if (second && pidAliveRaw(second.pid)) second.kill("SIGKILL");
  }
});

test("并发后台任务查询与健康检查同时连接重置时，不重复启动 Core", async () => {
  let probes = 0;
  let launches = 0;
  const server = http.createServer((req, res) => {
    if (req.url === "/health") probes++;
    res.destroy();
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const runtime = loadRuntimeOnPort(server.address().port, {
      "./businessNetwork": { requireReady() {} },
      child_process: { spawn: () => { launches++; throw new Error("unexpected launch"); } },
    });
    const results = await Promise.allSettled(["a", "b"].map(device =>
      runtime.requestRuntimeWithAutoStart(`/core/local_executor/${device}/bg_tasks?running_only=true`)));
    assert.strictEqual(launches, 0);
    assert.strictEqual(probes, 2, "并发请求应共享同一次恢复检查");
    assert.ok(results.every(result => result.status === "rejected" && result.reason.code === "ECONNRESET"));
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test("requestRuntimeWithAutoStart：ETIMEDOUT 即使 /health 正常也绝不重放 GET(mark_read=true) 或 POST", async () => {
  let healthProbes = 0;
  let getHits = 0;
  let postHits = 0;
  let launches = 0;
  const openRes = [];
  const server = http.createServer((req, res) => {
    if (req.url === "/health") {
      healthProbes += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    openRes.push(res);
    if (req.method === "GET") getHits += 1;
    if (req.method === "POST") postHits += 1;
    // 故意挂起不回包，触发本地 ETIMEDOUT
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const runtime = loadRuntimeOnPort(server.address().port, {
      "./businessNetwork": { requireReady() {} },
      child_process: { spawn: () => { launches += 1; throw new Error("unexpected launch"); } },
    });
    const t0 = Date.now();
    await assert.rejects(
      () => runtime.requestRuntimeWithAutoStart("/core/chat/conversations/c1?messages_limit=60", { timeoutMs: 300 }),
      (err) => err && err.code === "ETIMEDOUT",
    );
    const getElapsed = Date.now() - t0;
    assert.strictEqual(getHits, 1, "ETIMEDOUT 绝不能重放带副作用的 mark_read=true GET");
    assert.ok(getElapsed < 550, `ETIMEDOUT 不得翻倍超时预算，实测 ${getElapsed}ms`);

    const t1 = Date.now();
    await assert.rejects(
      () =>
        runtime.requestRuntimeWithAutoStart("/core/chat/conversations/c1/title", {
          method: "POST",
          body: JSON.stringify({ title: "no-replay" }),
          timeoutMs: 300,
        }),
      (err) => err && err.code === "ETIMEDOUT",
    );
    const postElapsed = Date.now() - t1;
    assert.strictEqual(postHits, 1, "ETIMEDOUT 绝不能重放非幂等 POST");
    assert.ok(postElapsed < 550, `POST ETIMEDOUT 不得翻倍耗时，实测 ${postElapsed}ms`);
    assert.strictEqual(healthProbes, 0, "ETIMEDOUT 应直接透传，不得在健康 Core 上触发恢复重放");
    assert.strictEqual(launches, 0);
  } finally {
    for (const r of openRes) {
      try { r.destroy(); } catch (_e) {}
    }
    await new Promise(resolve => server.close(resolve));
  }
});

test("requestRuntimeWithAutoStart：ECONNRESET 即使 /health 正常也绝不重放 POST 或 GET(mark_read=true)，且不白等桥接推送或长轮询", async () => {
  let getHits = 0;
  let postHits = 0;
  let bridgeHits = 0;
  let healthHits = 0;
  let launches = 0;
  const openRes = [];
  const server = http.createServer((req, res) => {
    if (req.url === "/health") {
      healthHits += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url === "/core/browser-bridge/update" || req.url === "/core/computer-use-bridge/update") {
      bridgeHits += 1;
      openRes.push(res); // 若误触桥接推送会挂满 2500ms
      return;
    }
    if (req.method === "GET") getHits += 1;
    if (req.method === "POST") postHits += 1;
    res.destroy();
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const runtime = loadRuntimeOnPort(server.address().port, {
      "./businessNetwork": { requireReady() {} },
      "./browserView": { getBridgeInfo: () => ({ url: "http://127.0.0.1:9999", token: "tok" }) },
      child_process: { spawn: () => { launches += 1; throw new Error("unexpected launch"); } },
    });
    const t0 = Date.now();
    await assert.rejects(
      () => runtime.requestRuntimeWithAutoStart("/core/chat/conversations/c1?messages_limit=60"),
      (err) => err && err.code === "ECONNRESET",
    );
    await assert.rejects(
      () =>
        runtime.requestRuntimeWithAutoStart("/core/chat/conversations/c1/title", {
          method: "POST",
          body: JSON.stringify({ title: "no-replay" }),
        }),
      (err) => err && err.code === "ECONNRESET",
    );
    const elapsed = Date.now() - t0;
    assert.strictEqual(getHits, 1, "ECONNRESET 绝不能重放 mark_read=true GET");
    assert.strictEqual(postHits, 1, "ECONNRESET 绝不能重放非幂等 POST");
    assert.strictEqual(bridgeHits, 0, "ECONNRESET 不应阻塞触发冗余桥接推送");
    assert.strictEqual(healthHits, 2, "每次 ECONNRESET 至多做 1 次轻量 /health 确认（不再额外跑 waitForRuntimeReady）");
    assert.ok(elapsed < 500, `ECONNRESET 不应白等桥接或长轮询，实测 ${elapsed}ms`);
    assert.strictEqual(launches, 0);
  } finally {
    for (const r of openRes) {
      try { r.destroy(); } catch (_e) {}
    }
    await new Promise(resolve => server.close(resolve));
  }
});

test("runtime status distinguishes slow details, unresponsive health and a stopped listener", async () => {
  let details = "slow";
  let health = true;
  const server = http.createServer((req, res) => {
    if (req.url === "/health") {
      if (health) res.end(JSON.stringify({ ok: true }));
      return;
    }
    assert.strictEqual(req.url, "/core/runtime/info?capabilities=background");
    if (details === "slow") return;
    if (details === "failed") {
      res.writeHead(503);
      res.end("{}");
      return;
    }
    res.end(JSON.stringify({ ok: true, runtime_up: true, executor: { connection_state: details } }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const runtime = loadRuntimeOnPort(port);
  try {
    assert.deepStrictEqual(await runtime.requestRuntimeStatusOnly(),
      { ok: false, runtime_up: true, details_state: "retrying" });
    details = "connected";
    assert.strictEqual((await runtime.requestRuntimeStatusOnly()).details_state, "current");
    details = "reconnecting";
    const reconnecting = await runtime.requestRuntimeStatusOnly();
    assert.strictEqual(reconnecting.runtime_up, true);
    assert.strictEqual(reconnecting.executor.connection_state, "reconnecting");
    details = "failed";
    health = false;
    assert.deepStrictEqual(await runtime.requestRuntimeStatusOnly(),
      { ok: false, runtime_up: null, details_state: "unknown" });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  fs.mkdirSync(path.dirname(coreProcess.RUNTIME_LOCK_FILE), { recursive: true });
  fs.writeFileSync(coreProcess.RUNTIME_LOCK_FILE, JSON.stringify({ pid: process.pid, port }));
  try {
    assert.deepStrictEqual(await runtime.requestRuntimeStatusOnly(),
      { ok: false, runtime_up: null, details_state: "unknown" });
  } finally {
    fs.unlinkSync(coreProcess.RUNTIME_LOCK_FILE);
  }
  assert.deepStrictEqual(await runtime.requestRuntimeStatusOnly(),
    { ok: false, runtime_up: false, details_state: "offline" });
});

test("runtime.js：getRuntimePort 从 base url 解析端口", () => {
  const runtime = loadMainModule("main/runtime.js", {
    app: { isPackaged: false, getPath: () => os.tmpdir() },
    BrowserWindow: { getAllWindows: () => [] },
  }, runtimeStubs);
  assert.strictEqual(runtime.getRuntimePort(), 18300);
});

runAll().then(() => {
  if (failures.length) {
    console.error(`\n${failures.length} FAILED / ${passed + failures.length} total\n`);
    for (const f of failures) console.error(`  ✗ ${f}\n`);
    process.exit(1);
  }
  console.log(`\nOK — ${passed} tests passed`);
});

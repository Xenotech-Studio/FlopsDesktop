/**
 * 跨启动方式定位并终结 Core 进程。
 *
 * Core 可能来自 `yarn dev`（进程名 `Python`/`python3`，脚本名在 argv[1]）、发行版 /
 * 开机启动（`flops-core`）、或 CLI 拉起的 detached 子进程。按进程名找注定漏：
 * `pgrep -f flops-core` 抓不到 dev core，`pgrep -f runtime.py` 抓不到发行版 core。
 * 这里按可靠性从高到低取三条线索：
 *
 *   1. `/health` 自报的 pid（新版 core，跨平台零成本）—— 由调用方传进来
 *   2. 锁文件 ~/.flops-desktop/runtime.pid（core 卡到不应答 HTTP 时仍有 pid）
 *   3. 按端口扫监听者（旧版 core 两者都没有时的兜底；与 python_cli/flops_cli.py
 *      的 _get_listener_pids_on_port 保持同样的命令与降级顺序）
 *
 * 终结顺序恒为 SIGTERM → 等 → SIGKILL：Core 的后台任务（start_new_session=True）
 * 与 PTY（os.setsid()）都不在它的进程组里，杀进程组带不走，只有 Core 自己收到
 * SIGTERM 后跑的清理路径能收走它们。直接 SIGKILL 会留一地孤儿。
 */

const { spawnSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const RUNTIME_LOCK_FILE = path.join(os.homedir(), ".flops-desktop", "runtime.pid");

const LAUNCHER_LABELS = {
  "desktop-dev": "开发模式（yarn dev）",
  "desktop-packaged": "桌面端 / 开机启动",
  cli: "命令行（flops）",
  manual: "手动启动",
};

function launcherDisplayName(launcher) {
  const key = String(launcher || "").trim();
  return LAUNCHER_LABELS[key] || (key ? key : "未知来源");
}

function describeCoreTarget(target) {
  if (!target || !target.pid) {
    return "未知实例";
  }
  const version = target.coreVersion ? `core ${target.coreVersion}` : "core 版本未知";
  return `pid=${target.pid}（${launcherDisplayName(target.launcher)}，${version}）`;
}

function readCoreLockFile() {
  let raw = null;
  try {
    raw = fs.readFileSync(RUNTIME_LOCK_FILE, "utf8");
  } catch (_error) {
    return null;
  }
  let data = null;
  try {
    data = JSON.parse(raw || "{}");
  } catch (_error) {
    return null;
  }
  const pid = Number.parseInt(String(data && data.pid), 10);
  if (!Number.isInteger(pid) || pid <= 0) {
    return null;
  }
  return {
    pid,
    port: Number.parseInt(String(data.port), 10) || null,
    launcher: data.launcher || "",
    exe: data.exe || "",
    coreVersion: data.core_version || "",
    source: "lock_file",
  };
}

function pidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) {
    return false;
  }
  if (process.platform === "win32") {
    const result = spawnSync("tasklist", ["/FI", `PID eq ${n}`, "/NH", "/FO", "CSV"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 15000,
    });
    if (result.error || typeof result.stdout !== "string") {
      // 探不了就当活着：调用方随后会用端口是否空出来做最终判定
      return true;
    }
    return result.stdout.includes(`"${n}"`);
  }
  try {
    process.kill(n, 0);
  } catch (error) {
    // EPERM = 进程在但不属于我们；ESRCH = 真没了
    return Boolean(error && error.code === "EPERM");
  }
  // 僵尸（已退出、尚未被父进程回收）对 signal 0 依然应答。不识别的话，
  // "杀完确认"会把已死的 core 判成"仍未退出"，报一个假失败。
  const state = runCommand("ps", ["-o", "state=", "-p", String(n)], 8000);
  if (state === null) {
    // ps 跑不起来：无从判断，按"还在"处理，交给上层的端口探测兜底
    return true;
  }
  const trimmed = state.trim().toUpperCase();
  if (!trimmed) {
    // 进程表里已经没有它了（signal 0 与这次 ps 之间刚被回收）
    return false;
  }
  return !trimmed.startsWith("Z");
}

function runCommand(command, args, timeoutMs = 15000) {
  try {
    const result = spawnSync(command, args, {
      encoding: "utf8",
      timeout: timeoutMs,
      windowsHide: true,
    });
    if (result.error || typeof result.stdout !== "string") {
      return null;
    }
    return result.stdout;
  } catch (_error) {
    return null;
  }
}

function parseWindowsNetstat(output, port) {
  const pids = new Set();
  for (const line of String(output || "").split(/\r?\n/)) {
    if (!line.includes("LISTENING")) continue;
    const parts = line.trim().split(/\s+/);
    if (parts.length < 5) continue;
    const local = parts[1] || "";
    if (!(local.endsWith(`:${port}`) || local.endsWith(`]:${port}`))) continue;
    const pid = Number.parseInt(parts[parts.length - 1], 10);
    if (Number.isInteger(pid) && pid > 0) {
      pids.add(pid);
    }
  }
  return [...pids];
}

/**
 * 端口上所有 LISTEN 者的 pid。
 *
 * Windows 上会返回多个：SO_REUSEADDR 在该平台允许抢占已绑定端口，历史版本
 * core 能出现两个同时"监听" 18300 的实例，必须全杀。
 */
function findListenerPidsOnPort(port) {
  const p = Number(port);
  if (!Number.isInteger(p) || p <= 0) {
    return [];
  }

  if (process.platform === "win32") {
    return parseWindowsNetstat(runCommand("netstat", ["-ano"]), p);
  }

  const pids = new Set();
  for (const args of [
    ["-nP", "-i", `TCP:${p}`, "-sTCP:LISTEN", "-t"],
    ["-i", `TCP:${p}`, "-sTCP:LISTEN", "-t"],
  ]) {
    const out = runCommand("lsof", args);
    for (const line of String(out || "").trim().split(/\r?\n/)) {
      const pid = Number.parseInt(line.trim(), 10);
      if (Number.isInteger(pid) && pid > 0) {
        pids.add(pid);
      }
    }
    if (pids.size > 0) {
      return [...pids];
    }
  }

  // Linux 上 lsof 常常没装
  const ssOut = runCommand("ss", ["-lntp", `sport = :${p}`]);
  for (const match of String(ssOut || "").matchAll(/pid=(\d+)/g)) {
    const pid = Number.parseInt(match[1], 10);
    if (Number.isInteger(pid) && pid > 0) {
      pids.add(pid);
    }
  }
  if (pids.size > 0) {
    return [...pids];
  }

  const fuserOut = runCommand("fuser", [`${p}/tcp`]);
  // 形如 "18300/tcp:            1234  5678"，勿把行首端口当 PID
  const tail = String(fuserOut || "").match(/:\s*(.+)/);
  if (tail) {
    for (const token of tail[1].trim().split(/\s+/)) {
      const pid = Number.parseInt(token, 10);
      if (Number.isInteger(pid) && pid > 0) {
        pids.add(pid);
      }
    }
  }
  return [...pids];
}

/**
 * 目标是不是自己进程组的组长。
 *
 * 只有组长才可以 kill(-pid)：Electron / CLI 起的 core 都是 detached（自成
 * 进程组）故成立；但用户在终端里手敲 `python3 python_core/runtime.py` 起的 core
 * 与那个 shell 同组，对它 kill(-pid) 会把用户的整个终端会话一起带走。
 */
function isProcessGroupLeader(pid) {
  if (process.platform === "win32") {
    return false;
  }
  const out = runCommand("ps", ["-o", "pgid=", "-p", String(pid)], 8000);
  const pgid = Number.parseInt(String(out || "").trim(), 10);
  if (!Number.isInteger(pgid) || pgid <= 0) {
    return false;
  }
  return pgid === Number(pid);
}

function signalTarget(pid, signal, { includeGroup }) {
  let delivered = false;
  if (includeGroup && process.platform !== "win32") {
    try {
      process.kill(-Number(pid), signal);
      delivered = true;
    } catch (_error) {
      // 组没了或没权限，退回单进程
    }
  }
  try {
    process.kill(Number(pid), signal);
    delivered = true;
  } catch (_error) {
    // 已经退出
  }
  return delivered;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForPidExit(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!pidAlive(pid)) {
      return true;
    }
    await sleep(150);
  }
  return !pidAlive(pid);
}

/**
 * 终结一个 Core：SIGTERM（触发它自己清后台任务 / PTY）→ 等 → SIGKILL。
 *
 * @returns {Promise<{ok:boolean, pid:number, mode:string}>}
 *   mode: already_gone | terminated | killed | kill_failed
 */
async function terminateCoreProcess(pid, options = {}) {
  const { graceMs = 6000, hardWaitMs = 3000 } = options;
  const target = Number(pid);
  if (!Number.isInteger(target) || target <= 0) {
    return { ok: false, pid: target, mode: "invalid_pid" };
  }
  if (!pidAlive(target)) {
    return { ok: true, pid: target, mode: "already_gone" };
  }

  if (process.platform === "win32") {
    // /T 杀整棵树，/F 强制。Windows 没有 SIGTERM，core 侧靠 SIGBREAK 覆盖不到
    // taskkill /F，故这里只能接受"清理由 core 的 atexit 尽力而为"。
    spawnSync("taskkill", ["/PID", String(target), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
      timeout: 20000,
    });
    const gone = await waitForPidExit(target, hardWaitMs);
    return { ok: gone, pid: target, mode: gone ? "killed" : "kill_failed" };
  }

  const includeGroup = isProcessGroupLeader(target);
  signalTarget(target, "SIGTERM", { includeGroup });
  if (await waitForPidExit(target, graceMs)) {
    return { ok: true, pid: target, mode: "terminated" };
  }

  signalTarget(target, "SIGKILL", { includeGroup });
  const gone = await waitForPidExit(target, hardWaitMs);
  return { ok: gone, pid: target, mode: gone ? "killed" : "kill_failed" };
}

module.exports = {
  RUNTIME_LOCK_FILE,
  launcherDisplayName,
  describeCoreTarget,
  readCoreLockFile,
  pidAlive,
  findListenerPidsOnPort,
  isProcessGroupLeader,
  terminateCoreProcess,
  waitForPidExit,
};

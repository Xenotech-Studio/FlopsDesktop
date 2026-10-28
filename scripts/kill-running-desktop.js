/**
 * `yarn dev` 的 predev 清场脚本。
 * 默认只清理带 --flops-development-instance 标记的旧开发实例。任何未标记实例
 * 都视为用户实例并拒绝清场；只有人明确传 --force 才允许清理。
 */
const { execFileSync } = require("child_process");
const http = require("http");

const DEV_MARKER = "--flops-development-instance";
const FORCE = process.argv.slice(2).includes("--force");
const RUNTIME_PORT = Number(process.env.FLOPS_RUNTIME_PORT) || 18300;

// 独立 fullscreen 测试不启动 Desktop/core，不能阻塞开发启动，也不能被清场。
function isIsolatedFullscreenTest(command) {
  return /(?:^|\s)(?:\S*[\\/])?scripts[\\/]test-cobrowser-fullscreen\.js(?:\s|$)/.test(command) &&
    /(?:^|\s)--user-data-dir=\/tmp\/flops-probe-[^\s]+(?:\s|$)/.test(command);
}

function run(cmd, args) {
  try {
    return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch (_) {
    return "";
  }
}

function killPid(pid) {
  if (process.platform === "win32") {
    run("taskkill.exe", ["/PID", String(pid), "/T", "/F"]);
  } else {
    try { process.kill(pid, "SIGTERM"); } catch (_) {}
  }
}

function parseWindowsProcesses(raw) {
  try {
    const parsed = JSON.parse(raw || "[]");
    return (Array.isArray(parsed) ? parsed : [parsed]).map((entry) => ({
      pid: Number(entry.ProcessId),
      command: entry.CommandLine || "FlopsDesktop.exe",
    })).filter((entry) => !isIsolatedFullscreenTest(entry.command));
  } catch (_) {
    return [];
  }
}

function parseDarwinProcesses(raw) {
  return raw.split(/\r?\n/).flatMap((line) => {
    const match = line.match(/^\s*(\d+)\s+(.+)$/);
    if (!match) return [];
    const command = match[2];
    const isPackaged = command.includes("FlopsDesktop.app/Contents/MacOS/FlopsDesktop");
    const isRepositoryDev = command.includes("/FlopsDesktop/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
    const isDesktop = isPackaged || isRepositoryDev;
    if (!isDesktop || command.includes(" --type=") || isIsolatedFullscreenTest(command)) return [];
    return [{ pid: Number(match[1]), command }];
  });
}

function listDesktopProcesses() {
  if (process.platform === "win32") {
    const ps = `
$ErrorActionPreference = 'SilentlyContinue'
Get-CimInstance Win32_Process |
  Where-Object {
    $_.CommandLine -notmatch '--type=' -and
    ($_.Name -eq 'FlopsDesktop.exe' -or
     ($_.Name -eq 'electron.exe' -and $_.CommandLine -match '\\FlopsDesktop\\node_modules\\electron\\'))
  } |
  Select-Object ProcessId, CommandLine |
  ConvertTo-Json -Compress
`;
    return parseWindowsProcesses(run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps]));
  }
  if (process.platform === "darwin") {
    return parseDarwinProcesses(run("ps", ["-axo", "pid=,command="]));
  }
  return [];
}

/** http 模块不读 http_proxy，探本机 core 不会被代理带偏 */
function probeHealth() {
  return new Promise((resolve) => {
    const req = http.get({ host: "127.0.0.1", port: RUNTIME_PORT, path: "/health", timeout: 1500 }, (res) => {
      let body = "";
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => {
        try { resolve(res.statusCode === 200 ? JSON.parse(body) : null); }
        catch (_) { resolve(null); }
      });
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(null));
  });
}

function printProcess(prefix, processInfo) {
  console.error(`[predev] ${prefix} PID ${processInfo.pid}`);
  console.error(`[predev] command: ${processInfo.command}`);
}

async function main() {
  const processes = listDesktopProcesses();
  const protectedProcesses = processes.filter((entry) => !entry.command.includes(DEV_MARKER));
  const health = await probeHealth();
  const hasProtectedCore = health && health.pid && health.launcher === "desktop-packaged";
  if ((protectedProcesses.length || hasProtectedCore) && !FORCE) {
    for (const entry of protectedProcesses) printProcess("refusing to kill unmarked FlopsDesktop", entry);
    if (hasProtectedCore) console.error(`[predev] refusing to kill packaged core PID ${health.pid}.`);
    console.error("[predev] aborted without killing anything. Ask the user what to do, or run this script manually with --force.");
    process.exitCode = 2;
    return;
  }

  const targets = FORCE ? processes : processes.filter((entry) => entry.command.includes(DEV_MARKER));
  for (const entry of targets) {
    printProcess(FORCE ? "--force will kill" : "killing marked development instance", entry);
    killPid(entry.pid);
  }

  if (hasProtectedCore) {
    console.error(`[predev] --force will kill packaged core PID ${health.pid} (${health.core_version || "unknown version"})`);
    killPid(Number(health.pid));
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`[predev] failed: ${error.stack || error}`);
    process.exitCode = 1;
  });
}

module.exports = { DEV_MARKER, parseDarwinProcesses, parseWindowsProcesses };

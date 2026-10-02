/**
 * `yarn dev` 的 predev：启动前杀掉安装版 FlopsDesktop（Electron + 它拉起的 core）。
 *
 * Electron：安装版和 dev 版都 app.setName("FlopsDesktop")，共用同一个 userData
 * （%APPDATA%\FlopsDesktop），而 --tray-startup（开机自启的托盘模式）不拿单实例锁——
 * 两者会同时跑在一个 profile 上：Chromium 报 "Unable to move the cache: Access is denied" /
 * "Gpu Cache Creation failed"，settings / drafts 等落盘文件也会互相覆盖。
 *
 * core：Electron 探到 18300 上有健康的 core 就直接复用（connected_existing），不问是谁起的；
 * 留着安装版的 flops-core，dev 界面背后跑的就是安装版那份旧代码。只杀 /health 自报
 * launcher=desktop-packaged 的那个，dev / cli / 手动起的 core 不动。
 *
 * 找不到进程不算错，脚本永远 exit 0，不挡 dev 启动。
 */
const { execFileSync } = require("child_process");
const http = require("http");

const RUNTIME_PORT = Number(process.env.FLOPS_RUNTIME_PORT) || 18300;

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
    try {
      process.kill(pid, "SIGTERM");
    } catch (_) {}
  }
}

/** http 模块不读 http_proxy，探本机 core 不会被代理带偏 */
function probeHealth() {
  return new Promise((resolve) => {
    const req = http.get({ host: "127.0.0.1", port: RUNTIME_PORT, path: "/health", timeout: 1500 }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => {
        try {
          resolve(res.statusCode === 200 ? JSON.parse(body) : null);
        } catch (_) {
          resolve(null);
        }
      });
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(null));
  });
}

function killInstalledElectron() {
  if (process.platform === "win32") {
    // 只取主进程（不带 --type= 的那个），/T 连带杀掉 GPU / renderer 等子进程
    const ps = `
$ErrorActionPreference = 'SilentlyContinue'
Get-CimInstance Win32_Process -Filter "Name = 'FlopsDesktop.exe'" |
  Where-Object { $_.CommandLine -notmatch '--type=' } |
  ForEach-Object { $_.ProcessId }
`;
    const pids = run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps]).split(/\s+/).filter(Boolean);
    for (const pid of pids) {
      killPid(pid);
      console.log(`[predev] killed installed FlopsDesktop pid=${pid}`);
    }
  } else if (process.platform === "darwin") {
    const pids = run("pgrep", ["-x", "FlopsDesktop"]).split(/\s+/).filter(Boolean);
    for (const pid of pids) {
      killPid(Number(pid));
      console.log(`[predev] killed installed FlopsDesktop pid=${pid}`);
    }
  }
}

async function killInstalledCore() {
  const health = await probeHealth();
  if (!health || !health.pid || health.launcher !== "desktop-packaged") {
    return;
  }
  killPid(Number(health.pid));
  console.log(`[predev] killed installed core pid=${health.pid} (${health.core_version || "unknown version"})`);
}

(async () => {
  killInstalledElectron();
  await killInstalledCore();
})();

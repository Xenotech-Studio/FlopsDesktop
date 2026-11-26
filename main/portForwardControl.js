const net = require("net");
const os = require("os");
const path = require("path");
const { execFile } = require("child_process");

const MAX_MESSAGE = 64 * 1024;
const ALLOWED = new Set(["status", "remote_ls", "export", "import", "revoke",
  "device_status", "device_export", "device_revoke", "suggest_local_port"]);

function endpoint() {
  // Core and the CLI deliberately share this per-user data directory.  Windows
  // uses a SID-derived pipe name; until Core publishes that endpoint to the
  // trusted desktop process we fail closed instead of guessing or using HTTP.
  if (process.platform === "win32") return null;
  return path.join(os.homedir(), ".flops-desktop", "portfwd", "control.sock");
}

function cleanRequest(raw) {
  const op = String(raw?.op || "");
  if (!ALLOWED.has(op)) throw new Error("unsupported_operation");
  if (op === "export") return { op, port: raw.port, name: String(raw.name || "Desktop").slice(0, 64) };
  if (op === "import") return { op, export: String(raw.export || "").slice(0, 64), local_port: raw.local_port };
  if (op === "suggest_local_port") return { op, source_port: raw.source_port };
  if (op === "revoke") return { op, id: String(raw.id || "").slice(0, 128) };
  if (op === "device_status") return { op, device_id: String(raw.device_id || "").slice(0, 128) };
  if (op === "device_export") return { op, device_id: String(raw.device_id || "").slice(0, 128),
    port: raw.port, name: String(raw.name || "Desktop").slice(0, 64) };
  if (op === "device_revoke") return { op, device_id: String(raw.device_id || "").slice(0, 128),
    id: String(raw.id || "").slice(0, 128) };
  return { op };
}

function requestWindows(raw, launchTarget, timeoutMs) {
  if (!launchTarget?.command || !Array.isArray(launchTarget.args)) {
    return Promise.resolve({ ok: false, error: "control_unavailable", message: "Core 控制客户端不可用" });
  }
  let cleaned;
  try { cleaned = cleanRequest(raw); } catch (error) { return Promise.resolve({ ok: false, error: error.message }); }
  return new Promise(resolve => {
    execFile(launchTarget.command, [...launchTarget.args, "--port-control", JSON.stringify(cleaned)], {
      cwd: launchTarget.cwd, windowsHide: true, timeout: timeoutMs, maxBuffer: MAX_MESSAGE,
    }, (error, stdout) => {
      if (error && !stdout) return resolve({ ok: false, error: "control_unavailable", message: "Core 控制客户端不可用" });
      try { resolve(JSON.parse(String(stdout || "").trim())); }
      catch { resolve({ ok: false, error: "bad_response", message: "Core 控制客户端返回无效响应" }); }
    });
  });
}

function request(raw, timeoutMs = 5000, launchTarget = null) {
  if (process.platform === "win32") return requestWindows(raw, launchTarget, timeoutMs);
  const target = endpoint();
  let body;
  try { body = Buffer.from(JSON.stringify(cleanRequest(raw)), "utf8"); }
  catch (error) { return Promise.resolve({ ok: false, error: error.message }); }
  if (body.length > MAX_MESSAGE) return Promise.resolve({ ok: false, error: "bad_request" });
  const frame = Buffer.allocUnsafe(body.length + 4);
  frame.writeUInt32BE(body.length, 0); body.copy(frame, 4);
  return new Promise((resolve) => {
    const socket = net.createConnection(target);
    let settled = false; let buffer = Buffer.alloc(0); let expected = null;
    const finish = (value) => { if (settled) return; settled = true; socket.destroy(); resolve(value); };
    socket.setTimeout(timeoutMs);
    socket.on("connect", () => socket.write(frame));
    socket.on("data", chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      if (expected === null && buffer.length >= 4) { expected = buffer.readUInt32BE(0); buffer = buffer.subarray(4); }
      if (expected !== null && (expected > MAX_MESSAGE || buffer.length >= expected)) {
        if (expected > MAX_MESSAGE) return finish({ ok: false, error: "bad_response" });
        try { finish(JSON.parse(buffer.subarray(0, expected).toString("utf8"))); }
        catch { finish({ ok: false, error: "bad_response" }); }
      }
    });
    socket.on("timeout", () => finish({ ok: false, error: "control_timeout", message: "Core 控制通道超时" }));
    socket.on("error", () => finish({ ok: false, error: "control_unavailable", message: "当前 Core 不支持桌面端口控制，或 Core 未运行" }));
    socket.on("close", () => finish({ ok: false, error: "control_closed", message: "Core 控制通道已关闭" }));
  });
}

module.exports = { endpoint, cleanRequest, request, requestWindows };

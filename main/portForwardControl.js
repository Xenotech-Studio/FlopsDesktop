const net = require("net");
const fs = require("fs");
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

function requestWindows(raw, launchTarget, timeoutMs, codingAgent = false) {
  if (!launchTarget?.command || !Array.isArray(launchTarget.args)) {
    return Promise.resolve({ ok: false, error: "control_unavailable", message: "Core 控制客户端不可用" });
  }
  let cleaned;
  try { cleaned = codingAgent ? raw : cleanRequest(raw); } catch (error) { return Promise.resolve({ ok: false, error: error.message }); }
  return new Promise(resolve => {
    const privateInput = codingAgent && cleaned.op.startsWith("coding_agents.login_");
    const command = codingAgent ? "--coding-agent-control" : "--port-control";
    const body = JSON.stringify(cleaned);
    if (Buffer.byteLength(body, "utf8") > MAX_MESSAGE) return resolve({ ok: false, error: "bad_request" });
    const args = privateInput ? [`${command}-stdin`] : [command, body];
    const child = execFile(launchTarget.command, [...launchTarget.args, ...args], {
      cwd: launchTarget.cwd, windowsHide: true, timeout: timeoutMs, maxBuffer: MAX_MESSAGE,
    }, (error, stdout) => {
      if (error && !stdout) return resolve({ ok: false, error: "control_unavailable", message: "Core 控制客户端不可用" });
      try { resolve(JSON.parse(String(stdout || "").trim())); }
      catch { resolve({ ok: false, error: "bad_response", message: "Core 控制客户端返回无效响应" }); }
    });
    if (privateInput) {
      child.stdin.on("error", () => {});
      child.stdin.end(body, "utf8");
    }
  });
}

function request(raw, timeoutMs = 5000, launchTarget = null) {
  if (process.platform === "win32") return requestWindows(raw, launchTarget, timeoutMs);
  try { return unixRequest(endpoint(), cleanRequest(raw), timeoutMs); }
  catch (error) { return Promise.resolve({ ok: false, error: error.message }); }
}

function requestCodingAgent(raw, timeoutMs = 26000, launchTarget = null) {
  const allowed = {
    "desktop_network.gateway": [],
    "coding_agents.list": [],
    "coding_agents.interrupt": ["agent_id", "display_id"],
    "coding_agents.list_running": ["agent_id"],
    "coding_agents.get_config": ["agent_id"],
    "coding_agents.verify_egress": ["agent_id", "fresh"],
    "coding_agents.diagnostic_summary": [],
    "coding_agents.update_config": ["agent_id", "mode", "proxy_url", "expected_revision", "accept_replace_http_proxy_keys"],
    "coding_agents.start_install": ["agent_id", "force", "download_route", "download_proxy_url", "idempotency_key"],
    "coding_agents.install_status": ["job_id"],
    "coding_agents.login_start_native": ["login_id"],
    "coding_agents.login_start_agent": ["login_id", "agent_id"],
    "coding_agents.login_exchange": ["login_id", "text", "cols", "rows"],
    "coding_agents.login_close": ["login_id"],
  };
  if (!["darwin", "win32"].includes(process.platform) && raw?.op !== "desktop_network.gateway") return Promise.resolve({ ok: false, error: "unsupported_platform" });
  if (!Object.hasOwn(allowed, raw?.op)) return Promise.resolve({ ok: false, error: "unsupported_operation" });
  const payload = Object.fromEntries([["op", raw.op], ...allowed[raw.op].map(key => [key, raw[key]])]);
  if (process.platform === "win32") return requestWindows(payload, launchTarget, timeoutMs, true);
  const target = path.join(os.homedir(), ".flops-desktop", "coding-agents", "control.sock");
  try {
    const dir = fs.lstatSync(path.dirname(target));
    const socket = fs.lstatSync(target);
    if (!dir.isDirectory() || !socket.isSocket() || [dir, socket].some(info => info.uid !== process.getuid() || (info.mode & 0o077))) {
      return Promise.resolve({ ok: false, error: "control_untrusted" });
    }
  } catch {
    return Promise.resolve({ ok: false, error: "control_unavailable" });
  }
  return unixRequest(target, payload, timeoutMs);
}

function unixRequest(target, payload, timeoutMs) {
  let body;
  try { body = Buffer.from(JSON.stringify(payload), "utf8"); }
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
    socket.on("error", () => finish({ ok: false, error: "control_unavailable", message: "Core 控制通道不可用" }));
    socket.on("close", () => finish({ ok: false, error: "control_closed", message: "Core 控制通道已关闭" }));
  });
}

module.exports = { endpoint, cleanRequest, request, requestWindows, requestCodingAgent };

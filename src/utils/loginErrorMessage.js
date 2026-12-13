/**
 * 登录失败：统一为可读中文文案（Core 常为英文短语或简短 error 字段）。
 * @param {unknown} err
 * @returns {string}
 */
export default function loginErrorMessage(err) {
  const diag = err && typeof err === "object" && err.loginDiagnostic && typeof err.loginDiagnostic === "object"
    ? err.loginDiagnostic
    : null;
  if (diag?.error_category === "tls") {
    return "TLS 安全连接校验失败，无法连接到服务器。";
  }

  const raw = typeof err?.message === "string" ? err.message.trim() : String(err ?? "").trim();
  if (!raw) return "登录失败，请稍后重试。";

  const lowered = raw.toLowerCase();

  if (diag && (diag.error_category === "dns" || diag.error_category === "network") &&
      typeof diag.stage === "string" && diag.stage.startsWith("srp_")) {
    return "无法连接到 Flops 服务器，请检查网络或尝试托盘右键开启「网络增强」。";
  }

  if (diag?.error_category === "timeout" && typeof diag.stage === "string" && diag.stage.startsWith("srp_")) {
    return "连接 Flops 服务器超时，请检查网络后重试。";
  }

  /** 凭据错误（与无权限区分开） */
  if (
    lowered.includes("401") ||
    lowered.includes("invalid credential") ||
    lowered.includes("invalid_credentials") ||
    lowered.includes("authentication failed") ||
    lowered.includes("auth failed") ||
    lowered.includes("wrong password") ||
    lowered.includes("incorrect password") ||
    lowered.includes("bad password") ||
    lowered.includes("password mismatch") ||
    lowered.includes("unauthorized") ||
    /incorrect.*username|incorrect.*password|用户名或密码/.test(lowered)
  ) {
    return "用户 ID 或密码不正确。";
  }

  if (lowered.includes("403") || lowered.includes("forbidden")) {
    return "当前账号暂无登录权限。";
  }

  /** Core / 运行时不可达 */
  if (
    lowered.includes("econnrefused") ||
    lowered.includes("failed to fetch") ||
    lowered.includes("network") ||
    lowered.includes("socket hang up") ||
    lowered.includes("无法连接") ||
    lowered.includes("connection refused") ||
    /runtime request failed:\s*5\d\d/i.test(lowered)
  ) {
    return "无法连接本机 Flops Core，请先启动或稍后重试。";
  }

  if (lowered.includes("timeout")) {
    return "登录请求超时，请检查 Core 是否正常。";
  }

  if (/^runtime request failed:\s*404/i.test(lowered)) {
    return "登录接口不可用（服务版本或路由异常），请更新 Flops Desktop / Core。";
  }

  if (lowered.includes("429") || lowered.includes("too many")) {
    return "尝试次数过多，请稍后再试。";
  }

  if (lowered.includes("core bridge")) {
    return "无法连接到桌面宿主，请重启应用后再试。";
  }

  if (raw.length > 160 || lowered.includes("\n")) {
    return "登录失败，请稍后重试。";
  }

  return raw;
}

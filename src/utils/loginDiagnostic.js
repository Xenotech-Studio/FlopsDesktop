const SCHEMA_VERSION = "flops.login_diagnostic.v1";

const ALLOWED_STAGES = new Set([
  "renderer_bridge",
  "ipc_invoke",
  "network_policy_gate",
  "core_connect",
  "core_autostart",
  "core_http",
  "core_input_validation",
  "core_network_policy",
  "srp_challenge_request",
  "srp_challenge_validate",
  "srp_client_derive",
  "srp_proof_request",
  "srp_m2_verify",
  "core_session_validate",
  "core_session_save",
  "core_login_unknown",
  "unknown",
]);

const ALLOWED_CATEGORIES = new Set([
  "tls",
  "dns",
  "timeout",
  "network",
  "auth",
  "http",
  "protocol",
  "core_unavailable",
  "client",
  "internal",
  "unknown",
]);

const ALLOWED_ERROR_TYPES = new Set([
  "RuntimeErrorResponse",
  "URLError",
  "HTTPError",
  "SSLCertVerificationError",
  "SSLError",
  "SSLZeroReturnError",
  "SSLWantReadError",
  "SSLWantWriteError",
  "SSLSyscallError",
  "SSLEOFError",
  "PrimaryConnectError",
  "gaierror",
  "TimeoutError",
  "ConnectionRefusedError",
  "ConnectionResetError",
  "ConnectionAbortedError",
  "BrokenPipeError",
  "ConnectionError",
  "OSError",
  "IncompleteRead",
  "RemoteDisconnected",
  "BadStatusLine",
  "HTTPException",
  "JSONDecodeError",
  "UnicodeDecodeError",
  "PermissionError",
  "FileNotFoundError",
  "ValueError",
  "TypeError",
  "KeyError",
  "RuntimeError",
  "ImportError",
  "ModuleNotFoundError",
  "MemoryError",
  "Exception",
  "OtherException",
  "Error",
  "AbortError",
  "DOMException",
  "SyntaxError",
  "RangeError",
]);

const ALLOWED_ERRNO_NAMES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ECONNABORTED",
  "ETIMEDOUT",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EAI_NONAME",
  "EAI_FAIL",
  "EAI_NODATA",
  "EPIPE",
  "EACCES",
  "EPERM",
  "ENOENT",
  "ENOSPC",
  "EROFS",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
  "CERT_HAS_EXPIRED",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "WSAENETUNREACH",
  "WSAECONNABORTED",
  "WSAECONNRESET",
  "WSAETIMEDOUT",
  "WSAECONNREFUSED",
  "WSAEHOSTDOWN",
  "WSAEHOSTUNREACH",
  "WSAHOST_NOT_FOUND",
  "WSATRY_AGAIN",
  "WSANO_DATA",
]);

const ALLOWED_TLS_REASONS = new Set([
  "CERTIFICATE_VERIFY_FAILED",
  "WRONG_VERSION_NUMBER",
  "SSLV3_ALERT_HANDSHAKE_FAILURE",
  "TLSV1_ALERT_PROTOCOL_VERSION",
  "TLSV1_ALERT_INTERNAL_ERROR",
  "TLSV1_ALERT_UNRECOGNIZED_NAME",
  "TLSV1_ALERT_DECODE_ERROR",
  "UNEXPECTED_EOF_WHILE_READING",
  "UNKNOWN_PROTOCOL",
  "UNSUPPORTED_PROTOCOL",
  "NO_SHARED_CIPHER",
  "DECRYPTION_FAILED_OR_BAD_RECORD_MAC",
  "BAD_RECORD_MAC",
  "RECORD_LAYER_FAILURE",
  "SSL_HANDSHAKE_FAILURE",
  "HANDSHAKE_FAILURE",
  "PEM_LIB",
  "X509_LIB",
  "NO_CERTIFICATE_OR_CRL_FOUND",
  "EE_KEY_TOO_SMALL",
  "CA_KEY_TOO_SMALL",
  "CA_MD_TOO_WEAK",
  "INAPPROPRIATE_FALLBACK",
  "SSLV3_ALERT_CERTIFICATE_EXPIRED",
  "SSLV3_ALERT_CERTIFICATE_UNKNOWN",
  "SSLV3_ALERT_BAD_CERTIFICATE",
  "TLSV1_ALERT_UNKNOWN_CA",
  "ALERT_CERTIFICATE_EXPIRED",
  "ALERT_CERTIFICATE_UNKNOWN",
  "ALERT_BAD_CERTIFICATE",
  "ALERT_UNKNOWN_CA",
]);

const ALLOWED_TLS_LIBRARIES = new Set([
  "SSL",
  "X509",
  "PEM",
  "BIO",
  "ASN1",
  "RSA",
  "EC",
  "EVP",
  "CRYPTO",
  "SYSTEM",
  "TLS",
]);

const ALLOWED_PROTOCOL_CODES = new Set([
  "missing_credentials",
  "srp_challenge_missing_fields",
  "srp_challenge_validate",
  "srp_proof_missing_m2",
  "srp_m2_mismatch",
  "srp_m2_verify",
  "missing_access_token",
  "core_session_validate",
  "invalid_json",
  "incomplete_read",
  "network_policy_unready",
  "network_gate_not_ready",
  "core_bridge_unavailable",
  "core_autostart_failed",
  "core_route_not_found",
  "primary_connect_failed",
  "http_401",
  "http_403",
  "http_429",
  "http_4xx",
  "http_5xx",
  "empty_error",
]);

const ALLOWED_PLATFORMS = new Set(["win32", "darwin", "linux"]);
const ALLOWED_ARCHS = new Set(["x64", "arm64", "ia32", "x86_64", "AMD64", "aarch64", "i386", "i686"]);

const CATEGORY_ID_CODES = Object.freeze({
  tls: "TLS",
  dns: "DNS",
  timeout: "TIMEOUT",
  network: "NET",
  auth: "AUTH",
  http: "HTTP",
  protocol: "PROTO",
  core_unavailable: "CORE",
  client: "CLIENT",
  internal: "INT",
  unknown: "UNK",
});

const STAGE_ID_CODES = Object.freeze({
  renderer_bridge: "BRIDGE",
  ipc_invoke: "IPC",
  network_policy_gate: "NETGATE",
  core_connect: "CORE_CONN",
  core_autostart: "CORE_START",
  core_http: "CORE_HTTP",
  core_input_validation: "INPUT",
  core_network_policy: "CORE_NET",
  srp_challenge_request: "SRP_CHAL",
  srp_challenge_validate: "SRP_CHAL_VAL",
  srp_client_derive: "SRP_DERIVE",
  srp_proof_request: "SRP_PROOF",
  srp_m2_verify: "SRP_M2",
  core_session_validate: "SESS_VAL",
  core_session_save: "SESS_SAVE",
  core_login_unknown: "CORE_UNK",
  unknown: "UNK",
});

export const WINDOWS_TLS_CODE19_REMEDIATION_COMMAND =
  "$c = [Net.Sockets.TcpClient]::new('flops.xenotech.studio',443); $s = [Net.Security.SslStream]::new($c.GetStream(),$false,({param($a,$b,$chain,$errors) Write-Host \"Subject:\" $b.Subject; Write-Host \"Issuer:\" $b.Issuer; Write-Host \"Thumbprint:\" ([Security.Cryptography.X509Certificates.X509Certificate2]::new($b)).Thumbprint; Write-Host \"Errors:\" $errors; return $false})); try {$s.AuthenticateAsClient('flops.xenotech.studio')} catch {}; $s.Dispose(); $c.Dispose()";

const SAFE_VERSION_RE = /^[0-9A-Za-z._+-]{1,40}$/;
const SAFE_HOST_RE = /^[A-Za-z0-9.-]{1,253}$/;
const SAFE_ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;
const SAFE_OPENSSL_RE = /^(?:OpenSSL|LibreSSL|BoringSSL)\s+[0-9]+\.[0-9]+(?:\.[0-9]+[a-z0-9._-]*)?$/;
const SAFE_VERIFY_NAME_RE = /^X509_V_ERR_[A-Z0-9_]{1,64}$/;
const SAFE_CORE_FRAME_RE =
  /^(?:python_core\/[A-Za-z0-9_./-]{1,120}\.py|stdlib:[A-Za-z0-9_./-]{1,40}\.py):[A-Za-z_][A-Za-z0-9_<>]{0,63}:[1-9][0-9]{0,6}$/;
const SAFE_DESKTOP_FRAME_RE =
  /^(?:main\.js|(?:main|bridge)\/[A-Za-z0-9_.-]{1,64}\.js):[A-Za-z_$<][A-Za-z0-9_$.<>]{0,63}:[1-9][0-9]{0,6}$/;

function safeVersion(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return SAFE_VERSION_RE.test(trimmed) ? trimmed : null;
}

function safeBool(value) {
  return typeof value === "boolean" ? value : null;
}

function safeHttpStatus(value) {
  return Number.isInteger(value) && value >= 100 && value <= 599 ? value : null;
}

export function normalizeServiceOrigin(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return null;
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return null;
  }
  const protocol = parsed.protocol.toLowerCase();
  if (protocol !== "http:" && protocol !== "https:") return null;
  const host = parsed.hostname.toLowerCase();
  if (!host || !SAFE_HOST_RE.test(host)) return null;
  const defaultPort = protocol === "https:" ? "443" : "80";
  if (parsed.port) {
    const portNum = Number(parsed.port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return null;
    if (String(portNum) !== defaultPort) {
      return `${protocol}//${host}:${portNum}`;
    }
  }
  return `${protocol}//${host}`;
}

function sanitizeTls(raw) {
  if (!raw || typeof raw !== "object") return null;
  const verify_code =
    Number.isInteger(raw.verify_code) && raw.verify_code >= 0 && raw.verify_code <= 999
      ? raw.verify_code
      : null;
  const verify_code_name =
    typeof raw.verify_code_name === "string" && SAFE_VERIFY_NAME_RE.test(raw.verify_code_name)
      ? raw.verify_code_name
      : null;
  const reason =
    typeof raw.reason === "string" && ALLOWED_TLS_REASONS.has(raw.reason) ? raw.reason : null;
  const library =
    typeof raw.library === "string" && ALLOWED_TLS_LIBRARIES.has(raw.library) ? raw.library : null;
  if (verify_code === null && !verify_code_name && !reason && !library) return null;
  return { verify_code, verify_code_name, reason, library };
}

function sanitizeFrames(rawFrames, pattern, limit) {
  if (!Array.isArray(rawFrames)) return [];
  const out = [];
  for (const frame of rawFrames) {
    if (typeof frame === "string" && pattern.test(frame) && !frame.includes("..")) {
      if (!out.includes(frame)) out.push(frame);
      if (out.length >= limit) break;
    }
  }
  return out;
}

export function sanitizeLoginDiagnostic(raw, fallback = {}) {
  const src = raw && typeof raw === "object" ? raw : null;
  const timestamp =
    typeof src?.timestamp_utc === "string" && SAFE_ISO_UTC_RE.test(src.timestamp_utc)
      ? src.timestamp_utc
      : fallback.now instanceof Date && !Number.isNaN(fallback.now.getTime())
        ? fallback.now.toISOString()
        : null;

  const versionsSrc = src?.versions && typeof src.versions === "object" ? src.versions : {};
  const envSrc = src?.environment && typeof src.environment === "object" ? src.environment : {};
  const netSrc =
    src?.network_enhancement && typeof src.network_enhancement === "object"
      ? src.network_enhancement
      : {};

  const stage =
    typeof src?.stage === "string" && ALLOWED_STAGES.has(src.stage)
      ? src.stage
      : typeof fallback.stage === "string" && ALLOWED_STAGES.has(fallback.stage)
        ? fallback.stage
        : null;

  const error_category =
    typeof src?.error_category === "string" && ALLOWED_CATEGORIES.has(src.error_category)
      ? src.error_category
      : typeof fallback.error_category === "string" && ALLOWED_CATEGORIES.has(fallback.error_category)
        ? fallback.error_category
        : null;

  const error_type =
    typeof src?.error_type === "string" && ALLOWED_ERROR_TYPES.has(src.error_type)
      ? src.error_type
      : typeof fallback.error_type === "string" && ALLOWED_ERROR_TYPES.has(fallback.error_type)
        ? fallback.error_type
        : null;

  const cause_chain = Array.isArray(src?.cause_chain)
    ? src.cause_chain.filter((item) => typeof item === "string" && ALLOWED_ERROR_TYPES.has(item)).slice(0, 4)
    : error_type
      ? [error_type]
      : [];

  const errno_name =
    typeof src?.errno_name === "string" &&
    (ALLOWED_ERRNO_NAMES.has(src.errno_name) || /^EAI_-?\d{1,6}$/.test(src.errno_name))
      ? src.errno_name
      : null;

  const protocol_code =
    typeof src?.protocol_code === "string" && ALLOWED_PROTOCOL_CODES.has(src.protocol_code)
      ? src.protocol_code
      : typeof fallback.protocol_code === "string" && ALLOWED_PROTOCOL_CODES.has(fallback.protocol_code)
        ? fallback.protocol_code
        : null;

  const openssl =
    typeof versionsSrc.openssl === "string" && SAFE_OPENSSL_RE.test(versionsSrc.openssl.trim())
      ? versionsSrc.openssl.trim()
      : null;

  const platform =
    typeof envSrc.platform === "string" && ALLOWED_PLATFORMS.has(envSrc.platform)
      ? envSrc.platform
      : typeof fallback.platform === "string" && ALLOWED_PLATFORMS.has(fallback.platform)
        ? fallback.platform
        : null;

  return {
    schema: SCHEMA_VERSION,
    timestamp_utc: timestamp,
    service_origin: normalizeServiceOrigin(src?.service_origin) ?? normalizeServiceOrigin(fallback.serviceUrl),
    versions: {
      desktop: safeVersion(versionsSrc.desktop) ?? safeVersion(fallback.desktopVersion),
      electron: safeVersion(versionsSrc.electron),
      core: safeVersion(versionsSrc.core),
      python: safeVersion(versionsSrc.python),
      openssl,
    },
    environment: {
      platform,
      arch: typeof envSrc.arch === "string" && ALLOWED_ARCHS.has(envSrc.arch) ? envSrc.arch : null,
      os_release: safeVersion(envSrc.os_release),
    },
    network_enhancement: {
      saved: safeBool(netSrc.saved),
      gui_effective: safeBool(netSrc.gui_effective),
      core_effective: safeBool(netSrc.core_effective),
      relay_enabled: safeBool(netSrc.relay_enabled),
    },
    stage,
    error_category,
    error_type,
    cause_chain,
    http_status: safeHttpStatus(src?.http_status),
    errno: Number.isInteger(src?.errno) ? src.errno : null,
    errno_name,
    protocol_code,
    tls: sanitizeTls(src?.tls),
    core_stack_frames: sanitizeFrames(src?.core_stack_frames, SAFE_CORE_FRAME_RE, 8),
    desktop_stack_frames: sanitizeFrames(src?.desktop_stack_frames, SAFE_DESKTOP_FRAME_RE, 6),
  };
}

export function unwrapLoginResult(result) {
  if (result && typeof result === "object" && result.__flopsLoginError === true) {
    const err = new Error(typeof result.message === "string" ? result.message : "");
    err.loginDiagnostic =
      result.loginDiagnostic && typeof result.loginDiagnostic === "object"
        ? result.loginDiagnostic
        : null;
    throw err;
  }
  return result;
}

export function buildRendererLoginDiagnostic({
  error,
  serviceUrl = null,
  platform = null,
  desktopVersion = null,
  bridgeUnavailable = false,
  now = new Date(),
} = {}) {
  if (error && typeof error === "object" && error.loginDiagnostic) {
    return sanitizeLoginDiagnostic(error.loginDiagnostic, {
      serviceUrl,
      platform,
      desktopVersion,
      now,
    });
  }

  const isEmpty =
    error == null ||
    error === "" ||
    (typeof error === "object" && !error.message && !error.name && !error.code);
  const rawName = typeof error?.name === "string" ? error.name : "";
  const errorType = ALLOWED_ERROR_TYPES.has(rawName) ? rawName : error instanceof Error ? "Error" : null;

  let stage = "ipc_invoke";
  let category = "client";
  let protocolCode = null;
  if (bridgeUnavailable) {
    stage = "renderer_bridge";
    category = "core_unavailable";
    protocolCode = "core_bridge_unavailable";
  } else if (isEmpty) {
    stage = "unknown";
    category = "unknown";
    protocolCode = "empty_error";
  }

  return sanitizeLoginDiagnostic(null, {
    serviceUrl,
    platform,
    desktopVersion,
    stage,
    error_category: category,
    error_type: errorType,
    protocol_code: protocolCode,
    now,
  });
}

function fmtVal(value) {
  if (value === null || value === undefined || value === "") return "不可用";
  return String(value);
}

function fmtBool(value) {
  if (value === true) return "开启";
  if (value === false) return "关闭";
  return "不可用";
}

export function formatLoginDiagnosticId(rawDiagnostic) {
  if (!rawDiagnostic || typeof rawDiagnostic !== "object") return null;
  const d = sanitizeLoginDiagnostic(rawDiagnostic, { now: null });
  if (!d.error_category && !d.stage) return null;

  const catCode = (d.error_category && CATEGORY_ID_CODES[d.error_category]) || "UNK";
  const stageCode = (d.stage && STAGE_ID_CODES[d.stage]) || "UNK";

  let detailCode = null;
  if (d.error_category === "tls" && d.tls?.verify_code !== null && d.tls?.verify_code !== undefined) {
    detailCode = `V${d.tls.verify_code}`;
  } else if (d.error_category === "tls" && d.tls?.reason) {
    detailCode = d.tls.reason;
  } else if (d.protocol_code) {
    detailCode = d.protocol_code.toUpperCase();
  } else if (d.http_status !== null) {
    detailCode = `HTTP_${d.http_status}`;
  } else if (d.errno_name) {
    detailCode = d.errno_name;
  } else if (d.error_type) {
    detailCode = d.error_type.toUpperCase();
  }

  return detailCode
    ? `FLOPS-LOGIN-${catCode}-${stageCode}-${detailCode}`
    : `FLOPS-LOGIN-${catCode}-${stageCode}`;
}

export function isWindowsTlsSelfSignedInChainError(rawDiagnostic) {
  if (!rawDiagnostic || typeof rawDiagnostic !== "object") return false;
  const d = sanitizeLoginDiagnostic(rawDiagnostic, { now: null });
  if (d.environment.platform !== "win32") return false;
  if (d.error_category !== "tls") return false;
  if (!d.tls || d.tls.verify_code !== 19) return false;
  if (d.tls.verify_code_name !== "X509_V_ERR_SELF_SIGNED_CERT_IN_CHAIN") return false;
  if (d.tls.reason !== null && d.tls.reason !== "CERTIFICATE_VERIFY_FAILED") return false;
  return true;
}

export function formatLoginDiagnosticText(rawDiagnostic) {
  const d = sanitizeLoginDiagnostic(rawDiagnostic, { now: null });
  const diagId = formatLoginDiagnosticId(d);
  const envParts = [fmtVal(d.environment.platform), fmtVal(d.environment.arch)];
  const osPart = d.environment.os_release ? ` (OS ${d.environment.os_release})` : " (OS 不可用)";
  const tlsLine = d.tls
    ? [
        `verify_code=${d.tls.verify_code !== null ? d.tls.verify_code : "不可用"}${
          d.tls.verify_code_name ? ` (${d.tls.verify_code_name})` : ""
        }`,
        `reason=${fmtVal(d.tls.reason)}`,
        `library=${fmtVal(d.tls.library)}`,
      ].join(" | ")
    : "不可用";

  const errorTypeLine = d.cause_chain.length
    ? d.cause_chain.join(" -> ")
    : fmtVal(d.error_type);

  const errnoLine = d.errno_name
    ? d.errno !== null
      ? `${d.errno_name} (${d.errno})`
      : d.errno_name
    : d.errno !== null
      ? String(d.errno)
      : "不可用";

  const lines = [
    `Flops Desktop 登录诊断信息 (${d.schema})`,
    `诊断 ID: ${fmtVal(diagId)}`,
    `时间 (UTC): ${fmtVal(d.timestamp_utc)}`,
    `服务地址: ${fmtVal(d.service_origin)}`,
    `客户端版本: Desktop ${fmtVal(d.versions.desktop)} | Electron ${fmtVal(d.versions.electron)} | Core ${fmtVal(d.versions.core)} | Python ${fmtVal(d.versions.python)}`,
    `运行环境: ${envParts.join(" / ")}${osPart} | ${d.versions.openssl || "OpenSSL 不可用"}`,
    `网络增强: 已保存=${fmtBool(d.network_enhancement.saved)} | GUI生效=${fmtBool(d.network_enhancement.gui_effective)} | Core生效=${fmtBool(d.network_enhancement.core_effective)} | 中继启用=${fmtBool(d.network_enhancement.relay_enabled)}`,
    `失败阶段: ${fmtVal(d.stage)}`,
    `错误分类: ${fmtVal(d.error_category)}`,
    `错误类型: ${errorTypeLine}`,
    `HTTP 状态: ${fmtVal(d.http_status)}`,
    `系统错误码: ${errnoLine}`,
    `协议/原因码: ${fmtVal(d.protocol_code)}`,
    `TLS 诊断: ${tlsLine}`,
  ];

  if (d.core_stack_frames.length > 0) {
    lines.push("调用位置 (Core):");
    for (const frame of d.core_stack_frames) {
      lines.push(`  - ${frame}`);
    }
  } else {
    lines.push("调用位置 (Core): 不可用");
  }

  if (d.desktop_stack_frames.length > 0) {
    lines.push("调用位置 (Desktop):");
    for (const frame of d.desktop_stack_frames) {
      lines.push(`  - ${frame}`);
    }
  } else {
    lines.push("调用位置 (Desktop): 不可用");
  }

  return lines.join("\n");
}

export async function copyDiagnosticText(
  text,
  {
    navigatorObj = typeof navigator !== "undefined" ? navigator : null,
    documentObj = typeof document !== "undefined" ? document : null,
  } = {},
) {
  const value = typeof text === "string" ? text : "";
  if (!value) return { ok: false, method: "none" };

  if (navigatorObj?.clipboard && typeof navigatorObj.clipboard.writeText === "function") {
    try {
      await navigatorObj.clipboard.writeText(value);
      return { ok: true, method: "clipboard" };
    } catch {
      // Fall through to execCommand fallback.
    }
  }

  if (documentObj?.body && typeof documentObj.createElement === "function" && typeof documentObj.execCommand === "function") {
    const prevActive = documentObj.activeElement;
    const textarea = documentObj.createElement("textarea");
    textarea.value = value;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.top = "-9999px";
    textarea.style.left = "-9999px";
    textarea.style.opacity = "0";
    documentObj.body.appendChild(textarea);
    try {
      textarea.focus();
      textarea.select();
      if (typeof textarea.setSelectionRange === "function") {
        textarea.setSelectionRange(0, value.length);
      }
      const ok = Boolean(documentObj.execCommand("copy"));
      return ok ? { ok: true, method: "execCommand" } : { ok: false, method: "none" };
    } catch {
      return { ok: false, method: "none" };
    } finally {
      try {
        documentObj.body.removeChild(textarea);
      } catch {}
      try {
        if (prevActive && typeof prevActive.focus === "function") prevActive.focus();
      } catch {}
    }
  }

  return { ok: false, method: "none" };
}

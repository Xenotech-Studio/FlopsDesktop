"use strict";

const os = require("node:os");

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

const SAFE_VERSION_RE = /^[0-9A-Za-z._+-]{1,40}$/;
const SAFE_HOST_RE = /^[A-Za-z0-9.-]{1,253}$/;
const SAFE_OPENSSL_RE = /^(?:OpenSSL|LibreSSL|BoringSSL)\s+[0-9]+\.[0-9]+(?:\.[0-9]+[a-z0-9._-]*)?$/;
const SAFE_VERIFY_NAME_RE = /^X509_V_ERR_[A-Z0-9_]{1,64}$/;
const SAFE_CORE_FRAME_RE = /^(?:python_core\/[A-Za-z0-9_./-]{1,120}\.py|stdlib:[A-Za-z0-9_./-]{1,40}\.py):[A-Za-z_][A-Za-z0-9_<>]{0,63}:[1-9][0-9]{0,6}$/;
const ALLOWED_DESKTOP_FILES = new Set([
  "main.js",
  "main/ipcHandlers.js",
  "main/runtime.js",
  "main/businessNetwork.js",
  "main/loginDiagnostics.js",
  "bridge/runtimeClient.js",
  "bridge/localCoreFetch.js",
  "bridge/preload.js",
]);
const SAFE_FUNC_RE = /^[A-Za-z_$][A-Za-z0-9_$.<>]{0,63}$/;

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

function normalizeServiceOrigin(rawUrl) {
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

function sanitizeTlsInfo(raw) {
  if (!raw || typeof raw !== "object") return null;
  const verify_code = Number.isInteger(raw.verify_code) && raw.verify_code >= 0 && raw.verify_code <= 999
    ? raw.verify_code
    : null;
  const verify_code_name =
    typeof raw.verify_code_name === "string" && SAFE_VERIFY_NAME_RE.test(raw.verify_code_name)
      ? raw.verify_code_name
      : null;
  const reason =
    typeof raw.reason === "string" && ALLOWED_TLS_REASONS.has(raw.reason)
      ? raw.reason
      : null;
  const library =
    typeof raw.library === "string" && ALLOWED_TLS_LIBRARIES.has(raw.library)
      ? raw.library
      : null;
  if (verify_code === null && !verify_code_name && !reason && !library) return null;
  return { verify_code, verify_code_name, reason, library };
}

function sanitizeCoreFrames(rawFrames) {
  if (!Array.isArray(rawFrames)) return [];
  const out = [];
  for (const frame of rawFrames) {
    if (typeof frame === "string" && SAFE_CORE_FRAME_RE.test(frame) && !frame.includes("..")) {
      if (!out.includes(frame)) out.push(frame);
      if (out.length >= 8) break;
    }
  }
  return out;
}

function extractDesktopStackFrames(error, maxFrames = 6) {
  const rawStack = typeof error?.stack === "string" ? error.stack : "";
  if (!rawStack) return [];
  const out = [];
  const lines = rawStack.split(/\r?\n/).slice(1, 30);
  for (const line of lines) {
    const match = line.match(/^\s*at\s+(?:async\s+)?(?:([^\s(]+)\s+\()?([^()\r\n]+?):(\d+):\d+\)?\s*$/);
    if (!match) continue;
    const rawFunc = match[1] || "<anonymous>";
    const rawFile = match[2].replace(/\\/g, "/");
    let matchedRel = null;
    for (const rel of ALLOWED_DESKTOP_FILES) {
      if (rawFile === rel || rawFile.endsWith("/" + rel)) {
        matchedRel = rel;
        break;
      }
    }
    if (!matchedRel) continue;
    const func = SAFE_FUNC_RE.test(rawFunc) ? rawFunc : "<anonymous>";
    const lineno = Number.parseInt(match[3], 10);
    if (!Number.isInteger(lineno) || lineno <= 0) continue;
    const entry = `${matchedRel}:${func}:${lineno}`;
    if (!out.includes(entry)) out.push(entry);
    if (out.length >= maxFrames) break;
  }
  return out;
}

function extractAllowlistedErrnoName(error) {
  const candidates = [
    error?.code,
    error?.errno,
    error?.cause?.code,
    error?.cause?.errno,
  ];
  for (const item of candidates) {
    if (typeof item === "string" && ALLOWED_ERRNO_NAMES.has(item)) {
      return item;
    }
  }
  return null;
}

function sanitizeCoreDiagnostic(raw) {
  if (!raw || typeof raw !== "object") return null;
  const stage = typeof raw.stage === "string" && ALLOWED_STAGES.has(raw.stage) ? raw.stage : null;
  const error_category =
    typeof raw.error_category === "string" && ALLOWED_CATEGORIES.has(raw.error_category)
      ? raw.error_category
      : null;
  const error_type =
    typeof raw.error_type === "string" && ALLOWED_ERROR_TYPES.has(raw.error_type)
      ? raw.error_type
      : null;
  const cause_chain = Array.isArray(raw.cause_chain)
    ? raw.cause_chain.filter((item) => typeof item === "string" && ALLOWED_ERROR_TYPES.has(item)).slice(0, 4)
    : [];
  const errno_name =
    typeof raw.errno_name === "string" && (ALLOWED_ERRNO_NAMES.has(raw.errno_name) || /^EAI_-?\d{1,6}$/.test(raw.errno_name))
      ? raw.errno_name
      : null;
  const errno = Number.isInteger(raw.errno) ? raw.errno : null;
  const protocol_code =
    typeof raw.protocol_code === "string" && ALLOWED_PROTOCOL_CODES.has(raw.protocol_code)
      ? raw.protocol_code
      : null;
  const openssl_version =
    typeof raw.openssl_version === "string" && SAFE_OPENSSL_RE.test(raw.openssl_version.trim())
      ? raw.openssl_version.trim()
      : null;

  return {
    service_origin: normalizeServiceOrigin(raw.service_origin),
    core_version: safeVersion(raw.core_version),
    python_version: safeVersion(raw.python_version),
    openssl_version,
    network_enhancement: {
      saved: safeBool(raw.network_enhancement?.saved),
      core_effective: safeBool(raw.network_enhancement?.core_effective),
      relay_enabled: safeBool(raw.network_enhancement?.relay_enabled),
    },
    stage,
    error_category,
    error_type,
    cause_chain,
    http_status: safeHttpStatus(raw.http_status),
    errno,
    errno_name,
    protocol_code,
    tls: sanitizeTlsInfo(raw.tls),
    core_stack_frames: sanitizeCoreFrames(raw.core_stack_frames),
  };
}

function buildMainLoginDiagnostic({
  error,
  serviceUrl = null,
  networkStatus = null,
  appVersion = null,
  electronVersion = process.versions?.electron || null,
  platform = process.platform,
  arch = process.arch,
  osRelease = null,
  now = new Date(),
} = {}) {
  const coreDiag = sanitizeCoreDiagnostic(error?.loginDiagnostic);
  const httpStatus = coreDiag?.http_status ?? safeHttpStatus(error?.status);
  const desktopFrames = extractDesktopStackFrames(error);
  const jsErrnoName = extractAllowlistedErrnoName(error);
  const errnoName = coreDiag?.errno_name ?? jsErrnoName;
  const errno = coreDiag?.errno ?? null;

  const isEmptyError =
    error == null ||
    error === "" ||
    (typeof error === "object" && !error.message && !error.code && !error.status && !coreDiag);

  const rawName = typeof error?.name === "string" ? error.name : "";
  const jsErrorType = ALLOWED_ERROR_TYPES.has(rawName) ? rawName : (error instanceof Error ? "Error" : null);

  let stage = coreDiag?.stage || null;
  let category = coreDiag?.error_category || null;
  let protocolCode = coreDiag?.protocol_code || null;

  if (!stage) {
    if (networkStatus && networkStatus.gui_effective === null) {
      stage = "network_policy_gate";
      category = "core_unavailable";
      protocolCode = "network_gate_not_ready";
    } else if (httpStatus !== null) {
      stage = "core_http";
      if (httpStatus === 404 && !error?.coreError) {
        category = "http";
        protocolCode = "core_route_not_found";
      } else if (httpStatus === 401 || httpStatus === 403 || httpStatus === 429) {
        category = "auth";
        protocolCode = `http_${httpStatus}`;
      } else {
        category = "http";
        protocolCode = httpStatus >= 500 ? "http_5xx" : "http_4xx";
      }
    } else if (jsErrnoName === "ETIMEDOUT" || rawName === "AbortError" || jsErrnoName === "UND_ERR_CONNECT_TIMEOUT" || jsErrnoName === "UND_ERR_HEADERS_TIMEOUT") {
      stage = "core_connect";
      category = "timeout";
    } else if (jsErrnoName && (jsErrnoName.startsWith("CERT_") || jsErrnoName.startsWith("UNABLE_TO_") || jsErrnoName.includes("TLS") || jsErrnoName.includes("SELF_SIGNED"))) {
      stage = "core_connect";
      category = "tls";
    } else if (jsErrnoName === "ENOTFOUND" || jsErrnoName === "EAI_AGAIN") {
      stage = "core_connect";
      category = "dns";
    } else if (jsErrnoName) {
      stage = "core_connect";
      category = "core_unavailable";
    } else if (isEmptyError) {
      stage = "unknown";
      category = "unknown";
      protocolCode = "empty_error";
    } else {
      stage = "core_connect";
      category = "core_unavailable";
    }
  }

  const causeChain = coreDiag?.cause_chain?.length
    ? coreDiag.cause_chain
    : jsErrorType
      ? [jsErrorType]
      : [];

  const resolvedOsRelease = safeVersion(osRelease ?? (() => {
    try { return os.release(); } catch { return null; }
  })());

  return {
    schema: SCHEMA_VERSION,
    timestamp_utc: now instanceof Date && !Number.isNaN(now.getTime()) ? now.toISOString() : null,
    service_origin: coreDiag?.service_origin ?? normalizeServiceOrigin(serviceUrl),
    versions: {
      desktop: safeVersion(appVersion),
      electron: safeVersion(electronVersion),
      core: coreDiag?.core_version ?? null,
      python: coreDiag?.python_version ?? null,
      openssl: coreDiag?.openssl_version ?? null,
    },
    environment: {
      platform: ALLOWED_PLATFORMS.has(platform) ? platform : null,
      arch: ALLOWED_ARCHS.has(arch) ? arch : null,
      os_release: resolvedOsRelease,
    },
    network_enhancement: {
      saved: coreDiag?.network_enhancement?.saved ?? safeBool(networkStatus?.saved),
      gui_effective: safeBool(networkStatus?.gui_effective),
      core_effective: coreDiag?.network_enhancement?.core_effective ?? safeBool(networkStatus?.core_effective),
      relay_enabled: coreDiag?.network_enhancement?.relay_enabled ?? null,
    },
    stage,
    error_category: category || "unknown",
    error_type: coreDiag?.error_type || jsErrorType || null,
    cause_chain: causeChain,
    http_status: httpStatus,
    errno,
    errno_name: errnoName,
    protocol_code: protocolCode,
    tls: coreDiag?.tls ?? null,
    core_stack_frames: coreDiag?.core_stack_frames ?? [],
    desktop_stack_frames: desktopFrames,
  };
}

module.exports = {
  SCHEMA_VERSION,
  normalizeServiceOrigin,
  sanitizeCoreDiagnostic,
  extractDesktopStackFrames,
  buildMainLoginDiagnostic,
};

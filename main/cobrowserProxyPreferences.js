"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const { isIP } = require("node:net");
const path = require("node:path");

const ALLOWED_PROTOCOLS = new Set(["http", "socks5"]);
const RULE_TYPES = new Set(["host", "url", "regex", "hostRegex", "keyword"]);
const SOURCE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const HOSTNAME_LABEL_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;

// Fail-closed routing used when mode === "auto" or "proxy" has no authorized/approved online scheme.
// Never uses revoked/unapproved cache and never silently falls back to DIRECT.
const FAIL_CLOSED_AUTO_PAC = 'function FindProxyForURL(url, host) {\n  return "PROXY 127.0.0.1:1";\n}';
const FAIL_CLOSED_MANUAL_PROXY = { proxyRules: "http=127.0.0.1:1;https=127.0.0.1:1", proxyBypassRules: "" };
const LOOPBACK_PROXY_BYPASS = "localhost,127.0.0.1,[::1],<local>";

const jsStr = (s) => JSON.stringify(String(s));

function hasControlChars(s) {
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    if (c < 32 || c === 127) return true;
  }
  return false;
}

function validateSafeHost(rawHost) {
  const host = String(rawHost || "").trim();
  if (!host || host.length > 200 || hasControlChars(host)) return null;
  if (/[\s;,'\"\\/@?#*]/.test(host)) return null;
  const unbracketed = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  const ipVer = isIP(unbracketed);
  if (ipVer === 4) return { host: unbracketed, isIpv6: false };
  if (ipVer === 6) return { host: unbracketed, isIpv6: true };
  if (host.startsWith("[") || host.endsWith("]") || host.includes(":")) return null;
  const lowered = host.toLowerCase();
  if (lowered.startsWith(".") || lowered.endsWith(".") || lowered.includes("..")) return null;
  const labels = lowered.split(".");
  if (!labels.every((l) => HOSTNAME_LABEL_RE.test(l))) return null;
  return { host: lowered, isIpv6: false };
}

function parseSafeProxyAddress(rawAddress) {
  const addr = String(rawAddress || "").trim();
  if (!addr || addr.length > 256 || hasControlChars(addr) || /\s/.test(addr)) return null;
  let u;
  try {
    u = new URL(addr);
  } catch {
    return null;
  }
  const protocol = u.protocol.replace(/:$/, "").toLowerCase();
  if (!ALLOWED_PROTOCOLS.has(protocol)) return null;
  if (u.username || u.password || addr.includes("@")) return null;
  if ((u.pathname && u.pathname !== "/") || u.search || u.hash) return null;
  if (!u.port) return null;
  const port = Number(u.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  const hostInfo = validateSafeHost(u.hostname);
  if (!hostInfo) return null;
  const canonical = hostInfo.isIpv6
    ? `${protocol}://[${hostInfo.host}]:${port}`
    : `${protocol}://${hostInfo.host}:${port}`;
  return { protocol, host: hostInfo.host, port, address: canonical };
}

function normalizeOnlineSource(raw) {
  if (!raw || typeof raw !== "object") return null;
  const id = String(raw.id || "").trim();
  const name = String(raw.name || "").trim();
  if (!id || id.toLowerCase() === "direct" || !SOURCE_ID_RE.test(id)) return null;
  if (!name || name.length > 64 || hasControlChars(name)) return null;
  let parsed = null;
  if (raw.address) {
    parsed = parseSafeProxyAddress(raw.address);
  } else {
    const protocol = String(raw.protocol || "").trim().toLowerCase();
    const port = Number(raw.port);
    const hostInfo = validateSafeHost(raw.host);
    if (ALLOWED_PROTOCOLS.has(protocol) && hostInfo && Number.isInteger(port) && port >= 1 && port <= 65535) {
      const address = hostInfo.isIpv6
        ? `${protocol}://[${hostInfo.host}]:${port}`
        : `${protocol}://${hostInfo.host}:${port}`;
      parsed = { protocol, host: hostInfo.host, port, address };
    }
  }
  if (!parsed) return null;
  return { id, name, ...parsed };
}

function normalizeOnlinePreference(raw) {
  if (!raw || typeof raw !== "object") return null;
  const id = String(raw.id || "").trim();
  const name = String(raw.name || "").trim();
  if (!id || !name) return null;
  const sources = Array.isArray(raw.sources)
    ? raw.sources.map(normalizeOnlineSource).filter(Boolean)
    : [];
  const validIds = new Set(sources.map((s) => s.id));
  const defaultRoute = String(raw.default_route || "").trim();
  if (defaultRoute !== "direct" && !validIds.has(defaultRoute)) return null;
  const rules = [];
  if (Array.isArray(raw.rules)) {
    for (const r of raw.rules.slice(0, 500)) {
      if (!r || typeof r !== "object") continue;
      const pattern = String(r.pattern || "").trim();
      const type = String(r.type || "").trim();
      const target = String(r.target || "").trim();
      if (!pattern || !RULE_TYPES.has(type)) continue;
      if (target !== "direct" && !validIds.has(target)) continue;
      rules.push({ type, pattern, target });
    }
  }
  const out = {
    id,
    name,
    default_route: defaultRoute,
    sources,
    rules,
    revision: Number(raw.revision) || 1,
    is_owner: raw.is_owner === true,
    readonly: raw.readonly === true || raw.is_owner !== true,
    created_at: Number(raw.created_at) || 0,
    updated_at: Number(raw.updated_at) || 0,
    updated_by_device: String(raw.updated_by_device || ""),
  };
  if (raw.owner_user_id != null) out.owner_user_id = String(raw.owner_user_id);
  if (raw.active_token_count != null) out.active_token_count = Number(raw.active_token_count) || 0;
  return out;
}

function emptyActive() {
  return {
    status: "none",
    has_selection: false,
    preference_id: null,
    is_owner: false,
    readonly: false,
    share_token_id: null,
    approved_addresses: [],
    unapproved_addresses: [],
    reason: null,
    activated_at: null,
    updated_at: null,
    updated_by_device: "",
    preference: null,
  };
}

function normalizeActiveState(raw) {
  if (!raw || typeof raw !== "object") return emptyActive();
  let status = ["none", "active", "revoked", "deleted", "approval_required"].includes(String(raw.status))
    ? String(raw.status)
    : "none";
  if (status === "none") {
    return {
      ...emptyActive(),
      has_selection: raw.has_selection === true,
      updated_at: raw.updated_at != null ? Number(raw.updated_at) : null,
      updated_by_device: String(raw.updated_by_device || ""),
    };
  }
  const pref = ["active", "approval_required"].includes(status) ? normalizeOnlinePreference(raw.preference) : null;
  const approvedAddresses = Array.isArray(raw.approved_addresses) ? raw.approved_addresses.map(String) : [];
  let unapprovedAddresses = Array.isArray(raw.unapproved_addresses) ? raw.unapproved_addresses.map(String) : [];
  if (status === "active" && !pref) {
    return {
      status: "revoked",
      has_selection: true,
      preference_id: raw.preference_id ? String(raw.preference_id) : null,
      is_owner: false,
      readonly: true,
      share_token_id: raw.share_token_id ? String(raw.share_token_id) : null,
      approved_addresses: [],
      unapproved_addresses: [],
      reason: "invalid_preference",
      activated_at: raw.activated_at != null ? Number(raw.activated_at) : null,
      updated_at: raw.updated_at != null ? Number(raw.updated_at) : null,
      updated_by_device: String(raw.updated_by_device || ""),
      preference: null,
    };
  }
  // Client-side defense-in-depth: for readonly shared schemes, never allow unapproved proxy addresses to apply silently.
  if (status === "active" && pref && pref.readonly) {
    const approvedSet = new Set(approvedAddresses);
    const currentAddrs = pref.sources.map((s) => s.address);
    const missing = currentAddrs.filter((a) => !approvedSet.has(a));
    if (missing.length > 0) {
      status = "approval_required";
      unapprovedAddresses = [...new Set(missing)];
    }
  }
  return {
    status,
    has_selection: true,
    preference_id: raw.preference_id ? String(raw.preference_id) : pref ? pref.id : null,
    is_owner: pref ? !!pref.is_owner : raw.is_owner === true,
    readonly: pref ? !!pref.readonly : true,
    share_token_id: raw.share_token_id ? String(raw.share_token_id) : null,
    approved_addresses: approvedAddresses,
    unapproved_addresses: unapprovedAddresses,
    reason: raw.reason ? String(raw.reason) : status === "approval_required" ? "proxy_address_changed" : null,
    activated_at: raw.activated_at != null ? Number(raw.activated_at) : null,
    updated_at: raw.updated_at != null ? Number(raw.updated_at) : null,
    updated_by_device: String(raw.updated_by_device || ""),
    preference: pref,
  };
}

function pacTargetForSource(src) {
  const host = String(src.host || "");
  const formattedHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return `${src.protocol === "socks5" ? "SOCKS5" : "PROXY"} ${formattedHost}:${src.port}`;
}

function manualProxyRulesForSource(src) {
  const host = String(src.host || "");
  const formattedHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return src.protocol === "socks5"
    ? `socks5://${formattedHost}:${src.port}`
    : `http=${formattedHost}:${src.port};https=${formattedHost}:${src.port}`;
}

function resolveManualSource(preference, manualSourceId) {
  if (!preference || !Array.isArray(preference.sources) || preference.sources.length === 0) return null;
  const want = String(manualSourceId || "").trim();
  if (want) {
    const exact = preference.sources.find((s) => s.id === want);
    if (exact) return exact;
  }
  if (preference.default_route && preference.default_route !== "direct") {
    const def = preference.sources.find((s) => s.id === preference.default_route);
    if (def) return def;
  }
  return preference.sources[0];
}

function compileOnlinePreferencePac(preference, { ruleCondition, ruleIsValid }) {
  const pref = normalizeOnlinePreference(preference);
  if (!pref) return FAIL_CLOSED_AUTO_PAC;
  const sourceById = new Map(pref.sources.map((s) => [s.id, s]));
  const resolveTarget = (targetId) => {
    if (targetId === "direct") return "DIRECT";
    const src = sourceById.get(targetId);
    return src ? pacTargetForSource(src) : "PROXY 127.0.0.1:1";
  };
  const lines = [];
  for (const rule of pref.rules) {
    if (!ruleIsValid(rule)) continue;
    lines.push(`  if (${ruleCondition(rule)}) return ${jsStr(resolveTarget(rule.target))};`);
  }
  return [
    "function FindProxyForURL(url, host) {",
    '  if (host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]") return "DIRECT";',
    ...lines,
    `  return ${jsStr(resolveTarget(pref.default_route))};`,
    "}",
  ].join("\n");
}

function accountKeyFor(auth) {
  const base = String((auth && auth.serverBaseUrl) || "").trim().replace(/\/+$/, "");
  const token = String((auth && auth.accessToken) || "").trim();
  if (!base || !token) return "";
  let subject = String((auth && auth.userId) || "").trim();
  if (!subject) {
    try {
      const part = token.split(".")[1];
      if (part) {
        const payload = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
        if (payload && payload.sub) subject = String(payload.sub);
      }
    } catch {
      /* opaque token */
    }
  }
  return crypto
    .createHash("sha256")
    .update(`${base}\n${subject || token}`)
    .digest("hex")
    .slice(0, 24);
}

/**
 * Internal per-account cache for fast startup hydration.
 * Not user-facing: strictly isolated by accountKey, never stores raw tokens or credentials,
 * and immediately cleared/overwritten on revocation, deletion, address-change block, or auth failure.
 */
function createAccountCache({ getUserDataDir }) {
  function filePathFor(accountKey) {
    if (!accountKey || !/^[0-9a-f]{16,32}$/.test(accountKey)) return "";
    const dir = typeof getUserDataDir === "function" ? getUserDataDir() : "";
    if (!dir) return "";
    return path.join(dir, `cobrowser-proxy-cache-${accountKey}.json`);
  }

  function read(accountKey) {
    const file = filePathFor(accountKey);
    if (!file) return null;
    try {
      if (!fs.existsSync(file)) return null;
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      if (!parsed || parsed.version !== 1 || parsed.accountKey !== accountKey) return null;
      const owned = Array.isArray(parsed.owned) ? parsed.owned.map(normalizeOnlinePreference).filter(Boolean) : [];
      const active = normalizeActiveState(parsed.active);
      return {
        userId: String(parsed.userId || ""),
        owned,
        active,
      };
    } catch {
      return null;
    }
  }

  function write(accountKey, snapshot) {
    const file = filePathFor(accountKey);
    if (!file) return;
    try {
      const active = normalizeActiveState(snapshot.active);
      // Never persist revoked/deleted preference payloads in cache.
      const safeActive =
        active.status === "revoked" || active.status === "deleted"
          ? { ...active, preference: null }
          : active;
      const payload = {
        version: 1,
        accountKey,
        userId: String(snapshot.userId || ""),
        owned: Array.isArray(snapshot.owned) ? snapshot.owned.map(normalizeOnlinePreference).filter(Boolean) : [],
        active: safeActive,
        cachedAt: Date.now(),
      };
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(payload), { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch {
      /* cache write is best-effort */
    }
  }

  function clear(accountKey) {
    const file = filePathFor(accountKey);
    if (!file) return;
    try {
      if (fs.existsSync(file)) fs.unlinkSync(file);
    } catch {
      /* ignore */
    }
  }

  return { read, write, clear };
}

function createOnlineProxyClient({ getAuth, getFetch, timeoutMs = 10000 }) {
  async function request(pathname, options = {}) {
    const auth = getAuth();
    const base = String((auth && auth.serverBaseUrl) || "").trim().replace(/\/+$/, "");
    const token = String((auth && auth.accessToken) || "").trim();
    const deviceId = String((auth && auth.deviceId) || "").trim();
    if (!base || !token) {
      return { ok: false, code: "NOT_CONNECTED", status: 0, error: "未登录或未连接服务端" };
    }
    const headers = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      ...(deviceId ? { "X-Flops-Device-Id": deviceId } : {}),
      ...(options.headers || {}),
    };
    const fetchFn = getFetch();
    try {
      const res = await fetchFn(`${base}${pathname}`, {
        method: options.method || "GET",
        headers,
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
        signal: AbortSignal.timeout(timeoutMs),
      });
      let data = null;
      try {
        data = await res.json();
      } catch {
        data = null;
      }
      if (!res.ok) {
        const detail = (data && (data.detail || data.error)) || `HTTP ${res.status}`;
        return { ok: false, code: "HTTP_ERROR", status: res.status, error: String(detail) };
      }
      if (!data || data.ok === false) {
        return {
          ok: false,
          code: "INVALID_RESPONSE",
          status: res.status,
          error: String((data && (data.detail || data.error)) || "服务端返回格式异常"),
        };
      }
      return { ok: true, status: res.status, data };
    } catch (err) {
      const code = err && err.name === "TimeoutError" ? "TIMEOUT" : "NETWORK_ERROR";
      return { ok: false, code, status: 0, error: code === "TIMEOUT" ? "请求超时" : "网络请求失败" };
    }
  }

  return {
    fetchState: () => request("/api/cobrowser/proxy-preferences"),
    create: (payload) => request("/api/cobrowser/proxy-preferences", { method: "POST", body: payload }),
    update: (id, payload) =>
      request(`/api/cobrowser/proxy-preferences/${encodeURIComponent(String(id || ""))}`, {
        method: "PUT",
        body: payload,
      }),
    remove: (id) =>
      request(`/api/cobrowser/proxy-preferences/${encodeURIComponent(String(id || ""))}`, {
        method: "DELETE",
      }),
    listTokens: (id) =>
      request(`/api/cobrowser/proxy-preferences/${encodeURIComponent(String(id || ""))}/tokens`),
    createToken: (id, label) =>
      request(`/api/cobrowser/proxy-preferences/${encodeURIComponent(String(id || ""))}/tokens`, {
        method: "POST",
        body: { label: String(label || "") },
      }),
    revokeToken: (id, tokenId) =>
      request(
        `/api/cobrowser/proxy-preferences/${encodeURIComponent(String(id || ""))}/tokens/${encodeURIComponent(String(tokenId || ""))}/revoke`,
        { method: "POST" },
      ),
    previewShare: (preferenceId, shareToken) =>
      request("/api/cobrowser/proxy-preferences/share/preview", {
        method: "POST",
        body: { preference_id: String(preferenceId || ""), share_token: String(shareToken || "") },
      }),
    activate: (preferenceId, shareToken, approvedAddresses) =>
      request("/api/cobrowser/proxy-preferences/active", {
        method: "PUT",
        body: {
          preference_id: String(preferenceId || ""),
          ...(shareToken ? { share_token: String(shareToken) } : {}),
          ...(Array.isArray(approvedAddresses) ? { approved_addresses: approvedAddresses.map(String) } : {}),
        },
      }),
    approveActiveAddresses: (approvedAddresses) =>
      request("/api/cobrowser/proxy-preferences/active/approve", {
        method: "POST",
        body: { approved_addresses: Array.isArray(approvedAddresses) ? approvedAddresses.map(String) : [] },
      }),
    deactivate: () => request("/api/cobrowser/proxy-preferences/active", { method: "DELETE" }),
    autoInitialize: () => request("/api/cobrowser/proxy-preferences/auto-initialize", { method: "POST", body: {} }),
  };
}

module.exports = {
  FAIL_CLOSED_AUTO_PAC,
  FAIL_CLOSED_MANUAL_PROXY,
  LOOPBACK_PROXY_BYPASS,
  REVOKED_ACTIVE_PAC: FAIL_CLOSED_AUTO_PAC,
  parseSafeProxyAddress,
  validateSafeHost,
  normalizeOnlineSource,
  normalizeOnlinePreference,
  normalizeActiveState,
  emptyActive,
  pacTargetForSource,
  manualProxyRulesForSource,
  resolveManualSource,
  compileOnlinePreferencePac,
  accountKeyFor,
  createAccountCache,
  createOnlineProxyClient,
};

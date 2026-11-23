/**
 * 内建浏览器的代理切换（SwitchyOmega / ZeroOmega 的等价物，自研）。
 *
 * 模型：
 *   - 本地运行模式（绝不上传/不同步）：
 *       direct  直连 —— 完全无视代理配置
 *       proxy   手动代理 —— 全部请求走本机手动 server（保留既有行为，含本机可选认证）
 *       auto    自动切换 —— 优先使用当前账号在线激活的方案（多命名代理来源 + 稳定 ID 引用 + 域名策略 + 默认路由）；
 *               若已激活的共享方案被撤销/删除，则 fail-closed（不继续用已失权缓存、不静默切直连、代理菜单仍可打开恢复）；
 *               若未激活在线方案，则回退使用保留的本机旧规则与本机地址（不偷偷上传，提供显式导入）。
 *
 * 作用范围：整条 persist:flopsbrowser 分区 = 本机所有 cobrowser 页面。
 * 绝不触碰 defaultSession / flops-business-direct，因此坏代理或失权状态永远不会阻塞代理设置菜单与恢复请求。
 */

const { app, session } = require("electron");
const crypto = require("node:crypto");
const settings = require("./settings");
const businessNetwork = require("./businessNetwork");
const failures = require("./cobrowserProxyFailures").createFailureTracker(() => notify());
const {
  REVOKED_ACTIVE_PAC,
  parseSafeProxyAddress,
  normalizeOnlinePreference,
  normalizeActiveState,
  emptyActive,
  compileOnlinePreferencePac,
  accountKeyFor,
  createOnlineProxyClient,
} = require("./cobrowserProxyPreferences");

const MODES = new Set(["direct", "proxy", "auto"]);
const ACTIONS = new Set(["proxy", "direct"]);
const PROTOCOLS = new Set(["http", "socks5"]);
const RULE_TYPES = new Set(["host", "url", "regex", "hostRegex", "keyword"]);

const DEFAULT_SERVER = { host: "127.0.0.1", port: 7890, protocol: "http" };

let deps = { getPartition: () => "persist:flopsbrowser", onChange: () => {} };
let state = { server: { ...DEFAULT_SERVER }, mode: "direct", rules: [], fallback: "direct" };
/** 地址栏功能区那颗按钮显不显示。只管显示，不影响代理本身。 */
let buttonEnabled = false;
let applied = { key: "", pac: "" };
let desired = state;
let changeVersion = 0;
let applyQueue = Promise.resolve();

// ── 在线 Auto 方案状态（按账号严格隔离，不与运行模式耦合）───────────────────────
let authState = { userId: "", serverBaseUrl: "", accessToken: "", deviceId: "", accountKey: "" };
let authGeneration = 0;
let online = {
  connected: false,
  userId: "",
  loading: false,
  syncError: "",
  owned: [],
  active: emptyActive(),
};
let syncInflight = null;

function defaultFetchImpl() {
  try {
    if (businessNetwork.status().gui_effective !== null) return businessNetwork.businessFetch;
  } catch {
    /* isolated probe without Core */
  }
  return fetch;
}

const onlineClient = createOnlineProxyClient({
  getAuth: () => authState,
  getFetch: () => (typeof deps.fetchImpl === "function" ? deps.fetchImpl : defaultFetchImpl()),
});

// ── 规范化 ───────────────────────────────────────────────────────────────────

function guessRuleType(pattern) {
  const p = String(pattern || "").trim();
  if (p.length > 1 && p.startsWith("/") && p.endsWith("/")) return "regex";
  if (p.toLowerCase().startsWith("host:/") && p.endsWith("/")) return "hostRegex";
  if (p.toLowerCase().startsWith("kw:")) return "keyword";
  if (p.includes("://") || p.includes("/")) return "url";
  return "host";
}

function normalizeRule(raw) {
  if (!raw || typeof raw !== "object") return null;
  const pattern = String(raw.pattern == null ? "" : raw.pattern).trim();
  if (!pattern) return null;
  let type = String(raw.type || "").trim();
  if (!RULE_TYPES.has(type)) type = guessRuleType(pattern);
  const action = ACTIONS.has(String(raw.action)) ? String(raw.action) : "proxy";
  return { type, pattern, action };
}

function normalizeServer(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const out = {
    host: String(src.host || "").trim().slice(0, 200) || DEFAULT_SERVER.host,
    port: (() => {
      const n = Math.round(Number(src.port) || 0);
      return n > 0 ? Math.min(65535, n) : DEFAULT_SERVER.port;
    })(),
    protocol: PROTOCOLS.has(String(src.protocol)) ? String(src.protocol) : DEFAULT_SERVER.protocol,
  };
  const u = src.auth && String(src.auth.username || "");
  const p = src.auth && String(src.auth.password || "");
  if (u || p) out.auth = { username: u || "", password: p || "" };
  return out;
}

function normalizeConfig(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  return {
    server: normalizeServer(src.server),
    mode: MODES.has(String(src.mode)) ? String(src.mode) : "direct",
    rules: Array.isArray(src.rules) ? src.rules.map(normalizeRule).filter(Boolean).slice(0, 500) : [],
    fallback: ACTIONS.has(String(src.fallback)) ? String(src.fallback) : "direct",
  };
}

// ── 规则表 → PAC ─────────────────────────────────────────────────────────────

const jsStr = (s) => JSON.stringify(String(s));

function pacProxyTarget(server) {
  const s = server || state.server;
  const host = String(s.host || "");
  const formattedHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return `${s.protocol === "socks5" ? "SOCKS5" : "PROXY"} ${formattedHost}:${s.port}`;
}

function ruleCondition(rule) {
  const p = rule.pattern;
  switch (rule.type) {
    case "regex":
      return `(function(){ try { return new RegExp(${jsStr(p.slice(1, -1))}).test(url); } catch (e) { return false; } })()`;
    case "hostRegex":
      return `(function(){ try { return new RegExp(${jsStr(p.slice(6, -1))}).test(host); } catch (e) { return false; } })()`;
    case "keyword":
      return `(url.substr(0, 7) === "http://" && url.indexOf(${jsStr(p.slice(3))}) !== -1)`;
    case "url":
      return `shExpMatch(url, ${jsStr(p)})`;
    default: {
      if (p.startsWith("**.")) return `shExpMatch(host, ${jsStr("*" + p.slice(2))})`;
      if (p.startsWith("*.")) return `(shExpMatch(host, ${jsStr(p)}) || host === ${jsStr(p.slice(2))})`;
      if (p.startsWith(".")) return `(shExpMatch(host, ${jsStr("*" + p)}) || host === ${jsStr(p.slice(1))})`;
      if (!p.includes("*")) return `host === ${jsStr(p)}`;
      return `shExpMatch(host, ${jsStr(p)})`;
    }
  }
}

function ruleIsValid(rule) {
  if (rule.type === "regex" || rule.type === "hostRegex") {
    const body = rule.type === "regex" ? rule.pattern.slice(1, -1) : rule.pattern.slice(6, -1);
    try {
      new RegExp(body);
    } catch (_e) {
      return false;
    }
  }
  return true;
}

function compileAutoPac(cfg, onlineSnapshot = online) {
  const c = cfg || state;
  const active = onlineSnapshot && onlineSnapshot.active;
  if (active && active.status === "active" && active.preference) {
    return compileOnlinePreferencePac(active.preference, { ruleCondition, ruleIsValid });
  }
  if (active && ["revoked", "deleted", "approval_required"].includes(active.status)) {
    return REVOKED_ACTIVE_PAC;
  }
  const proxyStr = pacProxyTarget(c.server);
  const target = (action) => (action === "proxy" ? proxyStr : "DIRECT");
  const lines = [];
  for (const r of Array.isArray(c.rules) ? c.rules : []) {
    const rule = normalizeRule(r);
    if (!rule || !ruleIsValid(rule)) continue;
    lines.push(`  if (${ruleCondition(rule)}) return ${jsStr(target(rule.action))};`);
  }
  return ["function FindProxyForURL(url, host) {", ...lines, `  return ${jsStr(target(c.fallback))};`, "}"].join("\n");
}

function pacDataUrl(pac) {
  return `data:application/x-ns-proxy-autoconfig;base64,${Buffer.from(pac, "utf8").toString("base64")}`;
}

// ── 下发 ─────────────────────────────────────────────────────────────────────

function proxyConfigOf(cfg, onlineSnapshot = online) {
  const c = cfg || state;
  const s = c.server;
  if (c.mode === "proxy") {
    const host = String(s.host || "");
    const formattedHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
    const rules = s.protocol === "socks5" ? `socks5://${formattedHost}:${s.port}` : `http=${formattedHost}:${s.port};https=${formattedHost}:${s.port}`;
    return { config: { proxyRules: rules, proxyBypassRules: "<local>" }, pac: "" };
  }
  if (c.mode === "auto") {
    const pac = compileAutoPac(c, onlineSnapshot);
    return { config: { mode: "pac_script", pacScript: pacDataUrl(pac) }, pac };
  }
  return { config: { mode: "direct" }, pac: "" };
}

function browserSession() {
  try {
    return session.fromPartition(deps.getPartition());
  } catch (_e) {
    return null;
  }
}

async function applyCurrent({ force = false, cfg = state, onlineSnapshot = online } = {}) {
  const ses = browserSession();
  if (!ses) return false;
  const { config, pac } = proxyConfigOf(cfg, onlineSnapshot);
  const key = JSON.stringify(config);
  if (!force && applied.key === key) return true;
  try {
    await ses.setProxy(config);
    applied = { key, pac };
    return true;
  } catch (_e) {
    return false;
  }
}

// ── 代理认证（407）────────────────────────────────────────────────────────────
// 仅在真正走本机手动代理服务器（或未激活在线方案的本机 Auto）且 host/port 匹配时提供本机凭据。
// 绝不把本机代理凭据送给在线/共享方案的代理来源。
function wireAuth() {
  if (wireAuth.wired) return;
  wireAuth.wired = true;
  try {
    app.on("login", (event, _wc, _details, authInfo, callback) => {
      if (!authInfo || !authInfo.isProxy) return;
      const usingLocalServer =
        state.mode === "proxy" || (state.mode === "auto" && online.active.status === "none");
      if (!usingLocalServer) return;
      const s = state.server;
      const auth = s && s.auth;
      if (!auth || !auth.username) return;
      if (authInfo.host && String(authInfo.host).toLowerCase() !== String(s.host || "").toLowerCase()) return;
      if (authInfo.port && Number(authInfo.port) !== Number(s.port)) return;
      event.preventDefault();
      callback(auth.username, auth.password || "");
    });
  } catch (_e) {}
}

// ── 对外状态 ─────────────────────────────────────────────────────────────────

function loadFromSettings() {
  try {
    const st = settings.readWindowCloseSetting();
    state = normalizeConfig(st.cobrowserProxy);
    buttonEnabled = st.cobrowserProxyButton === true;
  } catch (_e) {
    state = normalizeConfig(null);
    buttonEnabled = false;
  }
}

function persist() {
  try {
    settings.writeWindowCloseSetting({ cobrowserProxy: state });
  } catch (_e) {}
}

function buildEffectiveAutoSummary() {
  const act = online.active;
  if (act.status === "active" && act.preference) {
    return {
      kind: "online_active",
      preferenceId: act.preference.id,
      name: act.preference.name,
      isOwner: !!act.is_owner,
      readonly: !!act.readonly,
      defaultRoute: act.preference.default_route,
      sources: act.preference.sources.map((s) => ({ ...s })),
      rules: act.preference.rules.map((r) => ({ ...r })),
    };
  }
  if (act.status === "revoked" || act.status === "deleted" || act.status === "approval_required") {
    return {
      kind: act.status === "approval_required" ? "online_approval_required" : "online_revoked",
      status: act.status,
      reason: act.reason,
      preferenceId: act.preference_id,
      name: act.preference ? act.preference.name : "",
      isOwner: false,
      readonly: true,
      approvedAddresses: act.approved_addresses || [],
      unapprovedAddresses: act.unapproved_addresses || [],
      defaultRoute: "",
      sources: [],
      rules: [],
    };
  }
  return {
    kind: "local",
    preferenceId: null,
    name: "",
    isOwner: true,
    readonly: false,
    defaultRoute: state.fallback,
    sources: [
      {
        id: "proxy",
        name: "proxy",
        protocol: state.server.protocol,
        host: state.server.host,
        port: state.server.port,
        address: `${state.server.protocol}://${state.server.host}:${state.server.port}`,
      },
    ],
    rules: state.rules.map((r) => ({ type: r.type, pattern: r.pattern, target: r.action })),
  };
}

function publicState(tabId = null) {
  const s = state.server;
  return {
    server: {
      host: s.host,
      port: s.port,
      protocol: s.protocol,
      auth: s.auth ? { username: s.auth.username, hasPassword: !!s.auth.password } : undefined,
    },
    mode: state.mode,
    rules: state.rules.map((r) => ({ ...r })),
    fallback: state.fallback,
    buttonEnabled,
    failureTabId: tabId,
    failures: failures.list(tabId),
    online: {
      connected: online.connected,
      userId: online.userId,
      loading: online.loading,
      syncError: online.syncError,
      owned: online.owned.map((p) => ({
        ...p,
        sources: p.sources.map((x) => ({ ...x })),
        rules: p.rules.map((x) => ({ ...x })),
      })),
      active: {
        ...online.active,
        preference: online.active.preference
          ? {
              ...online.active.preference,
              sources: online.active.preference.sources.map((x) => ({ ...x })),
              rules: online.active.preference.rules.map((x) => ({ ...x })),
            }
          : null,
      },
    },
    effectiveAuto: buildEffectiveAutoSummary(),
  };
}

function notify() {
  try {
    deps.onChange(publicState());
  } catch (_e) {}
}

function configure(options) {
  deps = { ...deps, ...(options || {}) };
  loadFromSettings();
  desired = state;
  wireAuth();
  failures.wire(browserSession());
  applyQueue = applyQueue.then(() => applyCurrent({ force: true }));
}

function changeConfig(next) {
  desired = next;
  const version = ++changeVersion;
  const context = deps.captureRefresh?.();
  const task = applyQueue.then(async () => {
    if (version !== changeVersion) return false;
    await new Promise((resolve) => setTimeout(resolve, 100));
    if (version !== changeVersion) return false;
    const ok = await applyCurrent({ force: true, cfg: next });
    if (version !== changeVersion) return false;
    if (ok) {
      state = next;
      persist();
      try {
        deps.onApplied?.(context);
      } catch {}
    } else {
      await applyCurrent({ force: true, cfg: state });
      if (version === changeVersion) desired = state;
    }
    if (version === changeVersion) deps.onSettled?.();
    notify();
    return ok;
  });
  applyQueue = task.catch(() => {});
  return task;
}

/** 仅当 Auto 模式下在线方案变化导致最终 PAC 变更时重下发（绝不改动 mode）。 */
function applyOnlineChange() {
  const version = ++changeVersion;
  const context = desired.mode === "auto" ? deps.captureRefresh?.() : null;
  const task = applyQueue.then(async () => {
    if (version !== changeVersion) return false;
    const prevKey = applied.key;
    const ok = await applyCurrent({ force: false, cfg: state, onlineSnapshot: online });
    if (version !== changeVersion) return false;
    if (ok && applied.key !== prevKey && state.mode === "auto") {
      try {
        deps.onApplied?.(context);
      } catch {}
    }
    if (version === changeVersion) deps.onSettled?.();
    notify();
    return ok;
  });
  applyQueue = task.catch(() => {});
  return task;
}

async function setMode(mode) {
  if (!MODES.has(String(mode))) return false;
  return changeConfig({ ...desired, mode: String(mode) });
}

async function saveConfig(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const next = normalizeConfig({ ...desired, ...src, server: { ...desired.server, ...(src.server || {}) } });
  const incomingAuth = src.server && src.server.auth;
  if (incomingAuth && typeof incomingAuth === "object") {
    const username = String(incomingAuth.username || "");
    let password = desired.server.auth ? desired.server.auth.password : "";
    if (incomingAuth.password === null) password = "";
    else if (typeof incomingAuth.password === "string" && incomingAuth.password) password = incomingAuth.password;
    next.server.auth = username || password ? { username, password } : undefined;
  } else if (src.server && "auth" in src.server && !incomingAuth) {
    next.server.auth = undefined;
  }
  return changeConfig(next);
}

function setButtonEnabled(v) {
  buttonEnabled = !!v;
  try {
    settings.writeWindowCloseSetting({ cobrowserProxyButton: buttonEnabled });
  } catch (_e) {}
  notify();
  return buttonEnabled;
}

// ── 在线同步与方案操作 ───────────────────────────────────────────────────────

function resetOnlineState(connected) {
  online = {
    connected: !!connected,
    userId: authState.userId || "",
    loading: false,
    syncError: "",
    owned: [],
    active: emptyActive(),
  };
}

async function setAuth(payload = {}) {
  const nextBase = String(payload.serverBaseUrl || "").trim().replace(/\/+$/, "");
  const nextToken = String(payload.accessToken || "").trim();
  const nextDevice = String(payload.deviceId || payload.executorId || "").trim() || (
    nextBase === authState.serverBaseUrl && nextToken === authState.accessToken ? authState.deviceId : ""
  );
  const suppliedUser = String(payload.userId || "").trim();
  const nextUser =
    suppliedUser ||
    (nextBase === authState.serverBaseUrl && nextToken === authState.accessToken ? authState.userId : "");
  const nextKey = accountKeyFor({ serverBaseUrl: nextBase, accessToken: nextToken, userId: nextUser });
  const accountChanged = nextKey !== authState.accountKey;
  const credsChanged =
    accountChanged ||
    nextBase !== authState.serverBaseUrl ||
    nextToken !== authState.accessToken ||
    nextDevice !== authState.deviceId;

  authState = {
    userId: nextUser,
    serverBaseUrl: nextBase,
    accessToken: nextToken,
    deviceId: nextDevice,
    accountKey: nextKey,
  };

  if (!nextKey) {
    authGeneration += 1;
    syncInflight = null;
    resetOnlineState(false);
    await applyOnlineChange();
    return { ok: true, connected: false, state: publicState() };
  }

  if (accountChanged) {
    // 切换账号时立即清空上一个账号的在线方案与激活缓存，绝不串账号。
    authGeneration += 1;
    syncInflight = null;
    resetOnlineState(true);
    await applyOnlineChange();
  } else if (!credsChanged && online.connected && !online.syncError) {
    return { ok: true, connected: true, state: publicState() };
  }

  return syncOnline({ reason: accountChanged ? "account_switch" : "auth_update" });
}

async function syncOnline() {
  if (!authState.accountKey) {
    resetOnlineState(false);
    await applyOnlineChange();
    return { ok: false, error: "未登录", state: publicState() };
  }
  const gen = authGeneration;
  const run = (async () => {
    online.connected = true;
    online.loading = true;
    notify();
    const res = await onlineClient.fetchState();
    if (gen !== authGeneration) return { ok: false, stale: true, state: publicState() };
    online.loading = false;
    if (!res.ok) {
      if (res.status === 401 || res.status === 403) {
        // 鉴权失效：绝不继续沿用旧账号或已失权缓存。
        online.owned = [];
        online.active = emptyActive();
      }
      online.syncError = res.error || "同步失败";
      await applyOnlineChange();
      return { ok: false, status: res.status, error: online.syncError, state: publicState() };
    }
    const data = res.data || {};
    online.userId = String(data.user_id || authState.userId || "");
    online.owned = Array.isArray(data.owned) ? data.owned.map(normalizeOnlinePreference).filter(Boolean) : [];
    online.active = normalizeActiveState(data.active);
    online.syncError = "";
    await applyOnlineChange();
    return { ok: true, state: publicState() };
  })();
  syncInflight = run;
  try {
    return await run;
  } finally {
    if (syncInflight === run) syncInflight = null;
  }
}

async function createPreference(payload = {}) {
  const gen = authGeneration;
  const body = { ...(payload || {}) };
  delete body.mode;
  const res = await onlineClient.create(body);
  if (gen !== authGeneration) return { ok: false, error: "账号已切换", state: publicState() };
  if (!res.ok) return { ok: false, status: res.status, error: res.error, state: publicState() };
  const pref = normalizeOnlinePreference(res.data.preference);
  await syncOnline();
  return { ok: true, preference: pref, state: publicState() };
}

async function updatePreference(id, payload = {}) {
  const gen = authGeneration;
  const body = { ...(payload || {}) };
  delete body.mode;
  const res = await onlineClient.update(id, body);
  if (gen !== authGeneration) return { ok: false, error: "账号已切换", state: publicState() };
  if (!res.ok) return { ok: false, status: res.status, error: res.error, state: publicState() };
  const pref = normalizeOnlinePreference(res.data.preference);
  await syncOnline();
  return { ok: true, preference: pref, state: publicState() };
}

async function deletePreference(id) {
  const gen = authGeneration;
  const res = await onlineClient.remove(id);
  if (gen !== authGeneration) return { ok: false, error: "账号已切换", state: publicState() };
  if (!res.ok) return { ok: false, status: res.status, error: res.error, state: publicState() };
  await syncOnline();
  return { ok: true, deleted: true, state: publicState() };
}

async function listTokens(id) {
  const gen = authGeneration;
  const res = await onlineClient.listTokens(id);
  if (gen !== authGeneration) return { ok: false, error: "账号已切换" };
  if (!res.ok) return { ok: false, status: res.status, error: res.error };
  return { ok: true, tokens: Array.isArray(res.data.tokens) ? res.data.tokens : [] };
}

async function createToken(id, label = "") {
  const gen = authGeneration;
  const res = await onlineClient.createToken(id, label);
  if (gen !== authGeneration) return { ok: false, error: "账号已切换" };
  if (!res.ok) return { ok: false, status: res.status, error: res.error };
  await syncOnline();
  return { ok: true, token: res.data.token, share_token: res.data.share_token, state: publicState() };
}

async function revokeToken(id, tokenId) {
  const gen = authGeneration;
  const res = await onlineClient.revokeToken(id, tokenId);
  if (gen !== authGeneration) return { ok: false, error: "账号已切换" };
  if (!res.ok) return { ok: false, status: res.status, error: res.error };
  await syncOnline();
  return { ok: true, token: res.data.token, state: publicState() };
}

async function previewShare({ preferenceId, shareToken } = {}) {
  const gen = authGeneration;
  const res = await onlineClient.previewShare(preferenceId, shareToken);
  if (gen !== authGeneration) return { ok: false, error: "账号已切换" };
  if (!res.ok) return { ok: false, status: res.status, error: res.error };
  return {
    ok: true,
    preference: normalizeOnlinePreference(res.data.preference),
    approved_addresses: Array.isArray(res.data.approved_addresses) ? res.data.approved_addresses.map(String) : [],
    notice: String(res.data.notice || ""),
  };
}

/** 激活在线方案（绝不偷偷切换当前本机运行模式 direct/proxy/auto）。 */
async function activatePreference({ preferenceId, shareToken, approvedAddresses } = {}) {
  const gen = authGeneration;
  const res = await onlineClient.activate(preferenceId, shareToken, approvedAddresses);
  if (gen !== authGeneration) return { ok: false, error: "账号已切换", state: publicState() };
  if (!res.ok) return { ok: false, status: res.status, error: res.error, state: publicState() };
  online.active = normalizeActiveState(res.data.active);
  online.syncError = "";
  await applyOnlineChange();
  return { ok: true, active: online.active, state: publicState() };
}

/** 接收者显式确认共享方案变更后的新代理地址（绝不改动本机运行模式）。 */
async function approveActiveAddresses({ approvedAddresses } = {}) {
  const gen = authGeneration;
  const res = await onlineClient.approveActiveAddresses(approvedAddresses);
  if (gen !== authGeneration) return { ok: false, error: "账号已切换", state: publicState() };
  if (!res.ok) return { ok: false, status: res.status, error: res.error, state: publicState() };
  online.active = normalizeActiveState(res.data.active);
  online.syncError = "";
  await applyOnlineChange();
  return { ok: true, active: online.active, state: publicState() };
}

async function deactivatePreference() {
  const gen = authGeneration;
  const res = await onlineClient.deactivate();
  if (gen !== authGeneration) return { ok: false, error: "账号已切换", state: publicState() };
  if (!res.ok) return { ok: false, status: res.status, error: res.error, state: publicState() };
  online.active = emptyActive();
  online.syncError = "";
  await applyOnlineChange();
  return { ok: true, active: online.active, state: publicState() };
}

/** 显式导入本机旧配置（仅地址/规则/fallback；绝不上传本机代理用户名/密码，绝不自动调用）。 */
async function importLocalToNewPreference({ name = "本机导入方案", activate = false } = {}) {
  const localSrv = state.server || DEFAULT_SERVER;
  const host = String(localSrv.host || DEFAULT_SERVER.host).trim();
  const formattedHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  const rawAddr = `${localSrv.protocol || "http"}://${formattedHost}:${localSrv.port || 7890}`;
  const parsed = parseSafeProxyAddress(rawAddr);
  if (!parsed) {
    return { ok: false, error: "本机代理地址不符合安全解析规范，请先检查主机与端口", state: publicState() };
  }
  const sourceId = `src_${crypto.randomBytes(6).toString("hex")}`;
  const sources = [{ id: sourceId, name: "proxy", address: parsed.address }];
  const rules = (state.rules || [])
    .map((r) => normalizeRule(r))
    .filter(Boolean)
    .map((r) => ({
      type: r.type,
      pattern: r.pattern,
      target: r.action === "direct" ? "direct" : sourceId,
    }));
  const defaultRoute = state.fallback === "proxy" ? sourceId : "direct";
  const created = await createPreference({
    name: String(name || "").trim() || "本机导入方案",
    sources,
    default_route: defaultRoute,
    rules,
  });
  if (!created.ok) return created;
  if (activate && created.preference && created.preference.id) {
    const act = await activatePreference({ preferenceId: created.preference.id });
    if (!act.ok) return { ...act, preference: created.preference };
  }
  return { ok: true, preference: created.preference, state: publicState() };
}

// ── IPC ──────────────────────────────────────────────────────────────────────

function registerIpcHandlers(ipcMain) {
  ipcMain.handle("cobrowserProxy:getState", () => publicState());
  ipcMain.handle("cobrowserProxy:setMode", async (_e, payload) => {
    const ok = await setMode(payload && payload.mode);
    return { ok, state: publicState() };
  });
  ipcMain.handle("cobrowserProxy:save", async (_e, payload) => {
    const ok = await saveConfig(payload || {});
    return { ok, state: publicState() };
  });
  ipcMain.handle("cobrowserProxy:setButtonEnabled", (_e, payload) => {
    setButtonEnabled(payload && payload.enabled);
    return { ok: true, state: publicState() };
  });
  ipcMain.handle("cobrowserProxy:resolve", async (_e, payload) => {
    const ses = browserSession();
    const url = String((payload && payload.url) || "").trim();
    if (!ses || !url) return { ok: false };
    try {
      return { ok: true, proxy: await ses.resolveProxy(url) };
    } catch (_err) {
      return { ok: false };
    }
  });
  ipcMain.handle("cobrowserProxy:currentPac", () => ({ pac: applied.pac || "" }));

  // 在线方案相关通道（主进程统一持有 token，不把账号 token 暴露给 chrome view / 网页）
  ipcMain.handle("cobrowserProxy:setAuth", (_e, payload) => setAuth(payload || {}));
  ipcMain.handle("cobrowserProxy:sync", (_e, payload) => syncOnline(payload || {}));
  ipcMain.handle("cobrowserProxy:createPreference", (_e, payload) => createPreference(payload || {}));
  ipcMain.handle("cobrowserProxy:updatePreference", (_e, payload) =>
    updatePreference(payload && payload.id, payload && payload.data ? payload.data : payload),
  );
  ipcMain.handle("cobrowserProxy:deletePreference", (_e, payload) => deletePreference(payload && payload.id));
  ipcMain.handle("cobrowserProxy:listTokens", (_e, payload) => listTokens(payload && payload.id));
  ipcMain.handle("cobrowserProxy:createToken", (_e, payload) =>
    createToken(payload && payload.id, payload && payload.label),
  );
  ipcMain.handle("cobrowserProxy:revokeToken", (_e, payload) =>
    revokeToken(payload && payload.id, payload && payload.tokenId),
  );
  ipcMain.handle("cobrowserProxy:previewShare", (_e, payload) => previewShare(payload || {}));
  ipcMain.handle("cobrowserProxy:activatePreference", (_e, payload) => activatePreference(payload || {}));
  ipcMain.handle("cobrowserProxy:approveActiveAddresses", (_e, payload) => approveActiveAddresses(payload || {}));
  ipcMain.handle("cobrowserProxy:deactivatePreference", () => deactivatePreference());
  ipcMain.handle("cobrowserProxy:importLocalToNewPreference", (_e, payload) =>
    importLocalToNewPreference(payload || {}),
  );
}

// ── 快捷加规则（当前域名 / 失败域名弹窗）──────────────────────────────────────

let additions = Promise.resolve();
function upsertDomainRules(rows, action, existingRules = desired.rules, field = "action") {
  const byPattern = new Map(rows.map((row) => [row.pattern, { type: "host", pattern: row.pattern, [field]: action }]));
  const handled = new Set();
  const next = [];
  for (const rule of existingRules) {
    if (rule.type !== "host" || !byPattern.has(rule.pattern)) {
      next.push(rule);
      continue;
    }
    if (!handled.has(rule.pattern)) next.push(byPattern.get(rule.pattern));
    handled.add(rule.pattern);
  }
  for (const row of rows) {
    if (!handled.has(row.pattern)) next.push(byPattern.get(row.pattern));
    handled.add(row.pattern);
  }
  return next;
}

/** Persist host choices without changing the current proxy mode. Existing host rules are updated in place. */
function addProxyConditions(payload = {}) {
  const task = additions.then(async () => {
    if (!Array.isArray(payload.domains)) return { ok: false };
    const selected = new Set(payload.domains.slice(0, 20).map(String));
    const pending = failures.list(payload.tabId);
    const rows =
      payload.source === "current"
        ? (Array.isArray(payload.rows) ? payload.rows : []).filter((row) => selected.has(row.domain))
        : pending.filter((row) => selected.has(row.domain));
    if (!rows.length) return { ok: false };

    const act = online.active;
    if (act.status === "revoked" || act.status === "deleted" || act.status === "approval_required") {
      return { ok: false, reason: act.status === "approval_required" ? "approval_required" : "revoked", state: publicState(payload.tabId) };
    }
    if (act.status === "active" && act.preference) {
      if (act.readonly || !act.is_owner) {
        return { ok: false, reason: "readonly", state: publicState(payload.tabId) };
      }
      const pref = act.preference;
      const validIds = new Set(pref.sources.map((s) => s.id));
      let target = String(payload.action || "").trim();
      if (target === "proxy" && !validIds.has("proxy") && pref.sources.length > 0) {
        const namedProxy = pref.sources.find((s) => s.name === "proxy") || pref.sources[0];
        target = namedProxy.id;
      }
      if (target !== "direct" && !validIds.has(target)) return { ok: false, state: publicState(payload.tabId) };
      const rules = upsertDomainRules(rows, target, pref.rules, "target");
      if (rules.length > 500) return { ok: false, reason: "limit", state: publicState(payload.tabId) };
      const res = await updatePreference(pref.id, {
        name: pref.name,
        default_route: pref.default_route,
        sources: pref.sources,
        rules,
      });
      if (res.ok && payload.source !== "current") failures.acknowledge(payload.tabId, rows);
      return { ok: !!res.ok, error: res.error, state: publicState(payload.tabId) };
    }

    if (!ACTIONS.has(payload.action)) return { ok: false };
    const rules = upsertDomainRules(rows, payload.action, desired.rules, "action");
    if (rules.length > 500) return { ok: false, reason: "limit" };
    const ok = await saveConfig({ rules });
    if (ok && payload.source !== "current") failures.acknowledge(payload.tabId, rows);
    return { ok, state: publicState(payload.tabId) };
  });
  additions = task.catch(() => {});
  return task;
}

module.exports = {
  applyToTemporarySession: (ses) => ses.setProxy(proxyConfigOf(state, online).config),
  configure,
  registerIpcHandlers,
  publicState,
  setMode,
  saveConfig,
  setButtonEnabled,
  setAuth,
  syncOnline,
  createPreference,
  updatePreference,
  deletePreference,
  listTokens,
  createToken,
  revokeToken,
  previewShare,
  activatePreference,
  approveActiveAddresses,
  deactivatePreference,
  importLocalToNewPreference,
  trackPage: (wc, tabId) => failures.track(wc, tabId),
  addProxyConditions,
  __test__: {
    compileAutoPac,
    normalizeConfig,
    normalizeRule,
    guessRuleType,
    proxyConfigOf,
    pacProxyTarget,
    upsertDomainRules,
    REVOKED_ACTIVE_PAC,
  },
};

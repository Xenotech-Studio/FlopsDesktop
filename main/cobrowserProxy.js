/**
 * 内建浏览器的代理控制（以账号在线方案为唯一配置来源，无面向用户的本地配置层）。
 *
 * 模型：
 *   - 运行选择（仅当前设备运行态，绝不写入方案、不同步到其他设备）：
 *       mode            direct | proxy | auto
 *       manualSourceId  手动代理（proxy 模式）从当前激活方案已有命名来源中选定的 source.id
 *   - 代理方案（唯一真源在服务端 cobrowser_proxy_preference，内部按账号隔离缓存）：
 *       auto   按激活方案的域名策略 + 默认路由编译 PAC 分流
 *       proxy  按激活方案中选定的命名代理来源转发全部请求
 *       direct 完全直连，不受方案状态影响
 *   - 边界保护：
 *       未激活、离线无有效缓存、失权（revoked/deleted）或共享地址变更待确认（approval_required）时，
 *       auto 与 proxy 模式均 fail-closed（绝不沿用失权缓存、绝不暗中直连、绝不自动创建/激活方案），
 *       同时永不触碰 defaultSession / flops-business-direct，保证右上角代理菜单与设置页始终可打开恢复。
 */

const { app, session } = require("electron");
const settings = require("./settings");
const businessNetwork = require("./businessNetwork");
const failures = require("./cobrowserProxyFailures").createFailureTracker(() => notify());
const {
  FAIL_CLOSED_AUTO_PAC,
  FAIL_CLOSED_MANUAL_PROXY,
  LOOPBACK_PROXY_BYPASS,
  normalizeOnlinePreference,
  normalizeActiveState,
  emptyActive,
  manualProxyRulesForSource,
  resolveManualSource,
  compileOnlinePreferencePac,
  accountKeyFor,
  createAccountCache,
  createOnlineProxyClient,
} = require("./cobrowserProxyPreferences");

const MODES = new Set(["direct", "proxy", "auto"]);

let deps = { getPartition: () => "persist:flopsbrowser", onChange: () => {} };
let state = { mode: "direct", manualSourceId: "" };
/** 地址栏功能区那颗按钮显不显示。只管显示，不影响代理本身。 */
let buttonEnabled = false;
let applied = { key: "", pac: "" };
let routingGeneration = 0;
let desired = state;
let changeVersion = 0;
let applyQueue = Promise.resolve();

// ── 账号在线方案状态（按账号严格隔离，内部缓存不可跨账号/不可越过失权或同意边界）──
let authState = { userId: "", serverBaseUrl: "", accessToken: "", deviceId: "", accountKey: "" };
let authGeneration = 0;
let online = {
  connected: false,
  synced: false,
  userId: "",
  loading: false,
  syncError: "",
  owned: [],
  active: emptyActive(),
};
let syncInflight = null;
let autoInitInflight = null;

const accountCache = createAccountCache({
  getUserDataDir: () => {
    try {
      return app.getPath("userData");
    } catch {
      return "";
    }
  },
});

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

function normalizeConfig(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  return {
    mode: MODES.has(String(src.mode)) ? String(src.mode) : "direct",
    manualSourceId: typeof src.manualSourceId === "string" ? src.manualSourceId.trim().slice(0, 64) : "",
  };
}

// ── 规则表 → PAC ─────────────────────────────────────────────────────────────

const jsStr = (s) => JSON.stringify(String(s));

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

function activeAuthorizedPreference(onlineSnapshot = online) {
  const act = onlineSnapshot && onlineSnapshot.active;
  if (!onlineSnapshot || !onlineSnapshot.connected) return null;
  if (!act || act.status !== "active" || !act.preference) return null;
  return act.preference;
}

function compileAutoPac(_cfg, onlineSnapshot = online) {
  const pref = activeAuthorizedPreference(onlineSnapshot);
  if (pref) {
    return compileOnlinePreferencePac(pref, { ruleCondition, ruleIsValid });
  }
  return FAIL_CLOSED_AUTO_PAC;
}

function pacDataUrl(pac) {
  return `data:application/x-ns-proxy-autoconfig;base64,${Buffer.from(pac, "utf8").toString("base64")}`;
}

// ── 下发 ─────────────────────────────────────────────────────────────────────

function proxyConfigOf(cfg, onlineSnapshot = online) {
  const c = cfg || state;
  if (c.mode === "direct") {
    return { config: { mode: "direct" }, pac: "" };
  }
  if (c.mode === "proxy") {
    const pref = activeAuthorizedPreference(onlineSnapshot);
    const chosen = resolveManualSource(pref, c.manualSourceId);
    if (!chosen) {
      return { config: { ...FAIL_CLOSED_MANUAL_PROXY }, pac: "" };
    }
    return {
      // Chromium's <local> token covers hostnames without dots, but not every
      // loopback IP/IPv6 WebSocket form. Imported development pages must keep
      // both HTTP and HMR WS on the trusted local listener instead of sending
      // either leg to a business proxy.
      config: { proxyRules: manualProxyRulesForSource(chosen), proxyBypassRules: LOOPBACK_PROXY_BYPASS },
      pac: "",
    };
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
    routingGeneration += 1;
    return true;
  } catch (_e) {
    return false;
  }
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
    settings.writeWindowCloseSetting({ cobrowserProxy: { mode: state.mode, manualSourceId: state.manualSourceId } });
  } catch (_e) {}
}

function buildEffectiveAutoSummary() {
  const act = online.active;
  if (!online.connected) {
    return {
      kind: "online_offline",
      status: "offline",
      reason: "not_connected",
      preferenceId: null,
      name: "",
      isOwner: false,
      readonly: true,
      defaultRoute: "",
      sources: [],
      rules: [],
    };
  }
  if (act.status === "active" && act.preference) {
    return {
      kind: "online_active",
      status: "active",
      reason: null,
      preferenceId: act.preference.id,
      name: act.preference.name,
      isOwner: !!act.is_owner,
      readonly: !!act.readonly,
      defaultRoute: act.preference.default_route,
      sources: act.preference.sources.map((s) => ({ ...s })),
      rules: act.preference.rules.map((r) => ({ ...r })),
    };
  }
  if (act.status === "approval_required") {
    return {
      kind: "online_approval_required",
      status: "approval_required",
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
  if (act.status === "revoked" || act.status === "deleted") {
    return {
      kind: "online_revoked",
      status: act.status,
      reason: act.reason,
      preferenceId: act.preference_id,
      name: "",
      isOwner: false,
      readonly: true,
      defaultRoute: "",
      sources: [],
      rules: [],
    };
  }
  if (online.syncError) {
    return {
      kind: "online_error",
      status: "error",
      reason: "sync_error",
      syncError: online.syncError,
      preferenceId: null,
      name: "",
      isOwner: false,
      readonly: true,
      defaultRoute: "",
      sources: [],
      rules: [],
    };
  }
  return {
    kind: "online_none",
    status: "none",
    reason: "no_active_preference",
    preferenceId: null,
    name: "",
    isOwner: false,
    readonly: false,
    defaultRoute: "",
    sources: [],
    rules: [],
  };
}

function publicState(tabId = null) {
  const pref = activeAuthorizedPreference(online);
  const chosenManual = resolveManualSource(pref, state.manualSourceId);
  return {
    mode: state.mode,
    manualSourceId: chosenManual ? chosenManual.id : state.manualSourceId,
    manualSource: chosenManual ? { ...chosenManual } : null,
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

/** 仅当方案变化导致当前有效代理配置变更时重下发（绝不改动 mode，且绝不取消进行中的用户 mode/source 切换）。 */
function applyOnlineChange() {
  const task = applyQueue.then(async () => {
    const context = state.mode !== "direct" ? deps.captureRefresh?.() : null;
    const prevKey = applied.key;
    const ok = await applyCurrent({ force: false, cfg: state, onlineSnapshot: online });
    if (ok && applied.key !== prevKey && state.mode !== "direct") {
      try {
        deps.onApplied?.(context);
      } catch {}
    }
    deps.onSettled?.();
    notify();
    return ok;
  });
  applyQueue = task.catch(() => {});
  return task;
}

async function setMode(mode) {
  if (!MODES.has(String(mode))) return false;
  const ok = await changeConfig({ ...desired, mode: String(mode) });
  if (ok && state.mode === "auto") {
    await maybeAutoInitializeForAuto();
  }
  return ok;
}

/** 选择手动代理模式（proxy）要走的命名来源 ID（仅本机运行选择，绝不修改在线方案）。 */
async function setManualSource(sourceId) {
  const id = String(sourceId || "").trim().slice(0, 64);
  const pref = activeAuthorizedPreference(online);
  if (!pref || !pref.sources.some((s) => s.id === id)) return false;
  return changeConfig({ ...desired, manualSourceId: id });
}

/** 仅保存本机运行选择（mode / manualSourceId）；不接受旧版 server/rules/fallback。 */
async function saveConfig(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const next = normalizeConfig({ ...desired, ...src });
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
    synced: false,
    userId: authState.userId || "",
    loading: false,
    syncError: "",
    owned: [],
    active: emptyActive(),
  };
}

/**
 * 账号级首次 Auto 自动初始化：
 *   - 仅在已成功同步服务端状态、当前处于 Auto 模式、且服务端表明账号从未做过方案选择
 *     （status === "none" && has_selection === false）时调用服务端原子幂等接口；
 *   - 绝不在加载中、断网、鉴权失败或仅命中本地缓存时写入；绝不用本机标记代替账号状态；
 *   - 既有激活、明确停用、撤销、删除或地址待确认（has_selection === true）一律不触发。
 */
async function maybeAutoInitializeForAuto() {
  const key = authState.accountKey;
  if (!key || !online.connected || !online.synced || online.syncError) return false;
  if (desired.mode !== "auto") return false;
  if (online.active.status !== "none" || online.active.has_selection !== false) return false;
  if (autoInitInflight) return autoInitInflight;

  const gen = authGeneration;
  const run = (async () => {
    const res = await onlineClient.autoInitialize();
    if (gen !== authGeneration) return false;
    if (!res.ok) {
      if (res.status === 401 || res.status === 403) {
        online.synced = false;
        online.owned = [];
        online.active = emptyActive();
        accountCache.clear(key);
        online.syncError = res.error || "鉴权失败";
        await applyOnlineChange();
      }
      return false;
    }
    const data = res.data || {};
    online.userId = String(data.user_id || authState.userId || "");
    online.owned = Array.isArray(data.owned) ? data.owned.map(normalizeOnlinePreference).filter(Boolean) : [];
    online.active = normalizeActiveState(data.active);
    online.synced = true;
    online.syncError = "";
    accountCache.write(key, online);
    await applyOnlineChange();
    return true;
  })();
  autoInitInflight = run;
  try {
    return await run;
  } finally {
    if (autoInitInflight === run) autoInitInflight = null;
  }
}

async function setAuth(payload = {}) {
  const prevAccountKey = authState.accountKey;
  const nextBase = String(payload.serverBaseUrl || "").trim().replace(/\/+$/, "");
  const nextToken = String(payload.accessToken || "").trim();
  const nextDevice =
    String(payload.deviceId || payload.executorId || "").trim() ||
    (nextBase === authState.serverBaseUrl && nextToken === authState.accessToken ? authState.deviceId : "");
  const suppliedUser = String(payload.userId || "").trim();
  const nextUser =
    suppliedUser ||
    (nextBase === authState.serverBaseUrl && nextToken === authState.accessToken ? authState.userId : "");
  const nextKey = accountKeyFor({ serverBaseUrl: nextBase, accessToken: nextToken, userId: nextUser });
  const accountChanged = nextKey !== prevAccountKey;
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
    autoInitInflight = null;
    if (prevAccountKey) accountCache.clear(prevAccountKey);
    resetOnlineState(false);
    await applyOnlineChange();
    return { ok: true, connected: false, state: publicState() };
  }

  if (accountChanged) {
    // 切换账号时立即清空上一个账号的内存态，并仅按新账号 key 读取该账号自身的内部缓存（绝不串账号）。
    authGeneration += 1;
    syncInflight = null;
    autoInitInflight = null;
    resetOnlineState(true);
    const cached = accountCache.read(nextKey);
    if (cached) {
      online.userId = cached.userId || nextUser;
      online.owned = cached.owned;
      online.active = cached.active;
    }
    await applyOnlineChange();
  } else if (!credsChanged && online.connected && online.synced && !online.syncError) {
    if (desired.mode === "auto") await maybeAutoInitializeForAuto();
    return { ok: true, connected: true, state: publicState() };
  }

  return syncOnline({ reason: accountChanged ? "account_switch" : "auth_update" });
}

async function syncOnline() {
  const key = authState.accountKey;
  if (!key) {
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
      online.synced = false;
      if (res.status === 401 || res.status === 403) {
        // 鉴权失效：立即清空内存与内部缓存，绝不沿用已失权缓存。
        online.owned = [];
        online.active = emptyActive();
        accountCache.clear(key);
      }
      online.syncError = res.error || "同步失败";
      await applyOnlineChange();
      return { ok: false, status: res.status, error: online.syncError, state: publicState() };
    }
    const data = res.data || {};
    online.userId = String(data.user_id || authState.userId || "");
    online.owned = Array.isArray(data.owned) ? data.owned.map(normalizeOnlinePreference).filter(Boolean) : [];
    online.active = normalizeActiveState(data.active);
    online.synced = true;
    online.syncError = "";
    accountCache.write(key, online);
    await applyOnlineChange();
    if (desired.mode === "auto" && online.active.status === "none" && online.active.has_selection === false) {
      await maybeAutoInitializeForAuto();
    }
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
  const key = authState.accountKey;
  const res = await onlineClient.activate(preferenceId, shareToken, approvedAddresses);
  if (gen !== authGeneration) return { ok: false, error: "账号已切换", state: publicState() };
  if (!res.ok) return { ok: false, status: res.status, error: res.error, state: publicState() };
  online.active = normalizeActiveState(res.data.active);
  online.syncError = "";
  if (key) accountCache.write(key, online);
  await applyOnlineChange();
  return { ok: true, active: online.active, state: publicState() };
}

/** 接收者显式确认共享方案变更后的新代理地址（绝不改动本机运行模式）。 */
async function approveActiveAddresses({ approvedAddresses } = {}) {
  const gen = authGeneration;
  const key = authState.accountKey;
  const res = await onlineClient.approveActiveAddresses(approvedAddresses);
  if (gen !== authGeneration) return { ok: false, error: "账号已切换", state: publicState() };
  if (!res.ok) return { ok: false, status: res.status, error: res.error, state: publicState() };
  online.active = normalizeActiveState(res.data.active);
  online.syncError = "";
  if (key) accountCache.write(key, online);
  await applyOnlineChange();
  return { ok: true, active: online.active, state: publicState() };
}

async function deactivatePreference() {
  const gen = authGeneration;
  const key = authState.accountKey;
  const res = await onlineClient.deactivate();
  if (gen !== authGeneration) return { ok: false, error: "账号已切换", state: publicState() };
  if (!res.ok) return { ok: false, status: res.status, error: res.error, state: publicState() };
  online.active = normalizeActiveState(res.data.active);
  online.syncError = "";
  if (key) accountCache.write(key, online);
  await applyOnlineChange();
  return { ok: true, active: online.active, state: publicState() };
}

// ── IPC ──────────────────────────────────────────────────────────────────────

function registerIpcHandlers(ipcMain) {
  ipcMain.handle("cobrowserProxy:getState", () => publicState());
  ipcMain.handle("cobrowserProxy:setMode", async (_e, payload) => {
    const ok = await setMode(payload && payload.mode);
    return { ok, state: publicState() };
  });
  ipcMain.handle("cobrowserProxy:setManualSource", async (_e, payload) => {
    const ok = await setManualSource(payload && payload.sourceId);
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
}

// ── 快捷加规则（当前域名 / 失败域名弹窗，仅作用于已激活的自有方案）────────────

let additions = Promise.resolve();
function upsertDomainRules(rows, target, existingRules) {
  const byPattern = new Map(rows.map((row) => [row.pattern, { type: "host", pattern: row.pattern, target }]));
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

/** Persist host choices to the active owned online scheme without changing runtime mode. */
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

    if (!online.connected) {
      return { ok: false, reason: "offline", state: publicState(payload.tabId) };
    }
    const act = online.active;
    if (act.status === "revoked" || act.status === "deleted") {
      return { ok: false, reason: "revoked", state: publicState(payload.tabId) };
    }
    if (act.status === "approval_required") {
      return { ok: false, reason: "approval_required", state: publicState(payload.tabId) };
    }
    if (act.status !== "active" || !act.preference) {
      return { ok: false, reason: "no_active_preference", state: publicState(payload.tabId) };
    }
    if (act.readonly || !act.is_owner) {
      return { ok: false, reason: "readonly", state: publicState(payload.tabId) };
    }

    const pref = act.preference;
    const validIds = new Set(pref.sources.map((s) => s.id));
    const target = String(payload.action || "").trim();
    if (target !== "direct" && !validIds.has(target)) {
      return { ok: false, state: publicState(payload.tabId) };
    }
    const rules = upsertDomainRules(rows, target, pref.rules);
    if (rules.length > 500) return { ok: false, reason: "limit", state: publicState(payload.tabId) };
    const res = await updatePreference(pref.id, {
      name: pref.name,
      default_route: pref.default_route,
      sources: pref.sources,
      rules,
    });
    if (res.ok && payload.source !== "current") failures.acknowledge(payload.tabId, rows);
    return { ok: !!res.ok, error: res.error, state: publicState(payload.tabId) };
  });
  additions = task.catch(() => {});
  return task;
}

function compileTemporarySessionPac(tempRules, cfg = state, onlineSnapshot = online) {
  const pref = activeAuthorizedPreference(onlineSnapshot);
  const sources = pref ? pref.sources : [];
  const sourceById = new Map(sources.map((s) => [s.id, s]));
  const pacTargetOf = (targetId) => {
    if (targetId === "direct") return "DIRECT";
    const src = sourceById.get(targetId);
    if (!src) return "PROXY 127.0.0.1:1";
    const host = String(src.host || "");
    const formattedHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
    return `${src.protocol === "socks5" ? "SOCKS5" : "PROXY"} ${formattedHost}:${src.port}`;
  };
  const lines = [
    "function FindProxyForURL(url, host) {",
    '  if (host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]") return "DIRECT";',
  ];
  for (const r of Array.isArray(tempRules) ? tempRules.slice(0, 100) : []) {
    if (!r || r.type !== "host" || !r.pattern) continue;
    const rule = { type: "host", pattern: String(r.pattern).trim(), target: String(r.target || "").trim() };
    if (!rule.pattern || !ruleIsValid(rule)) continue;
    lines.push(`  if (${ruleCondition(rule)}) return ${jsStr(pacTargetOf(rule.target))};`);
  }
  const c = cfg || state;
  if (c.mode === "direct") {
    lines.push('  return "DIRECT";');
  } else if (c.mode === "proxy") {
    const chosen = resolveManualSource(pref, c.manualSourceId);
    lines.push(`  return ${jsStr(chosen ? pacTargetOf(chosen.id) : "PROXY 127.0.0.1:1")};`);
  } else if (c.mode === "auto") {
    if (pref) {
      for (const rule of pref.rules) {
        if (!ruleIsValid(rule)) continue;
        lines.push(`  if (${ruleCondition(rule)}) return ${jsStr(pacTargetOf(rule.target))};`);
      }
      lines.push(`  return ${jsStr(pacTargetOf(pref.default_route))};`);
    } else {
      lines.push('  return "PROXY 127.0.0.1:1";');
    }
  } else {
    lines.push('  return "DIRECT";');
  }
  lines.push("}");
  return lines.join("\n");
}

function temporaryProxyConfigOf(tempRules = [], cfg = state, onlineSnapshot = online) {
  if (!Array.isArray(tempRules) || tempRules.length === 0) {
    return proxyConfigOf(cfg, onlineSnapshot).config;
  }
  const pac = compileTemporarySessionPac(tempRules, cfg, onlineSnapshot);
  return { mode: "pac_script", pacScript: pacDataUrl(pac) };
}

function temporaryProxyContext() {
  const pref = activeAuthorizedPreference(online);
  const sources = pref ? pref.sources.map((s) => ({ id: s.id, name: s.name })) : [];
  return {
    mode: state.mode,
    ephemeral: true,
    sources,
    effectiveAuto: {
      kind: "online_active",
      readonly: false,
      sources,
    },
  };
}

module.exports = {
  applyToTemporarySession: (ses, tempRules = []) => ses.setProxy(temporaryProxyConfigOf(tempRules, state, online)),
  temporaryProxyContext,
  markStop: (wc) => failures.markStop(wc),
  configure,
  registerIpcHandlers,
  publicState,
  setMode,
  setManualSource,
  saveConfig,
  setButtonEnabled,
  setAuth,
  syncOnline,
  routingGeneration: () => routingGeneration,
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
  trackPage: (wc, tabId) => failures.track(wc, tabId),
  addProxyConditions,
  __test__: {
    compileAutoPac,
    normalizeConfig,
    proxyConfigOf,
    upsertDomainRules,
    FAIL_CLOSED_AUTO_PAC,
    FAIL_CLOSED_MANUAL_PROXY,
  },
};

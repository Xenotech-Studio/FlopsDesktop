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

const { app, session, webContents } = require("electron");
const settings = require("./settings");
const businessNetwork = require("./businessNetwork");
const { installRequestGate } = require("./cobrowserWebRequest");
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

const DEFAULT_SET_PROXY_TIMEOUT_MS = 3000;
const DIRECT_CONFIG_KEY = JSON.stringify({ mode: "direct" });
let deps = { getPartition: () => "persist:flopsbrowser", onChange: () => {}, setProxyTimeoutMs: DEFAULT_SET_PROXY_TIMEOUT_MS };
let state = { mode: "direct", manualSourceId: "" };
/** 地址栏功能区那颗按钮显不显示。只管显示，不影响代理本身。 */
let buttonEnabled = false;
let applied = { key: "", pac: "" };
let routingGeneration = 0;
let desired = state;
let changeVersion = 0;
let applyQueue = Promise.resolve();
let syncSequence = 0;
let appliedSyncSequence = 0;
let lastAuthorizedSourcesKey = "";
const ordinaryHolder = {
  lastKey: "",
  blockedGate: null,
  preGates: new Set(),
  applyError: "",
  effectiveFailClosed: false,
  applyNonce: 0,
};
// Live ephemeral private sessions (strictly in-memory; never persisted or exposed in publicState).
// Map<Session, { rules: Array, onSync: Function|null, closed: boolean, lastKey: string, blockedGate: Function|null, preGates: Set<Function>, applyError: string, effectiveFailClosed: boolean, applyNonce: number }>
const temporarySessions = new Map();

function effectiveSetProxyTimeoutMs() {
  const n = Number(deps.setProxyTimeoutMs);
  return Number.isFinite(n) && n >= 50 ? n : DEFAULT_SET_PROXY_TIMEOUT_MS;
}

const sessionNativeStates = new WeakMap();

function getSessionNativeState(ses) {
  if (!ses || typeof ses !== "object") return null;
  let st = sessionNativeStates.get(ses);
  if (!st) {
    st = {
      timedOutInFlight: new Set(),
      retired: false,
      retireGate: null,
    };
    sessionNativeStates.set(ses, st);
  }
  return st;
}

function hasTimedOutInFlight(ses) {
  const st = sessionNativeStates.get(ses);
  return Boolean(st && st.timedOutInFlight.size > 0);
}

const APPLY_FAILED_SYNC_ERROR = "代理配置下发失败，已阻断未安全生效的请求";
const APPLY_PENDING_SYNC_ERROR = "代理配置下发超时，已阻断该会话未安全生效的请求";

function localApplySyncErrorFor(applyError) {
  return applyError === "proxy_apply_timeout_request_blocked"
    ? APPLY_PENDING_SYNC_ERROR
    : APPLY_FAILED_SYNC_ERROR;
}

function isLocalApplySyncError(msg) {
  return msg === APPLY_FAILED_SYNC_ERROR || msg === APPLY_PENDING_SYNC_ERROR;
}

function currentLocalApplySyncError() {
  let hasTimeout = false;
  let hasOtherError = false;
  const inspect = (ses, holder) => {
    if (hasTimedOutInFlight(ses) || holder.applyError === "proxy_apply_timeout_request_blocked") {
      hasTimeout = true;
    } else if (holder.applyError || holder.blockedGate) {
      hasOtherError = true;
    }
  };
  inspect(browserSession(), ordinaryHolder);
  for (const [ses, rec] of temporarySessions.entries()) {
    if (rec.closed) continue;
    inspect(ses, rec);
  }
  if (hasTimeout) return APPLY_PENDING_SYNC_ERROR;
  if (hasOtherError) return APPLY_FAILED_SYNC_ERROR;
  return "";
}

function allSessionsLocallyHealthy() {
  return currentLocalApplySyncError() === "";
}

function reconcileLocalApplySyncError() {
  if (!isLocalApplySyncError(online.syncError)) return false;
  const next = currentLocalApplySyncError();
  if (online.syncError === next) return false;
  online.syncError = next;
  return true;
}

function adoptRetireGate(st, nextGate) {
  if (!st) {
    if (typeof nextGate === "function") {
      try { nextGate(); } catch (_e) {}
    }
    return;
  }
  const prevGate = st.retireGate;
  st.retireGate = typeof nextGate === "function" ? nextGate : null;
  if (prevGate && prevGate !== st.retireGate) {
    try { prevGate(); } catch (_e) {}
  }
}

function scheduleLateSetProxyReconcile(ses) {
  if (!ses || typeof ses.setProxy !== "function") return;
  const st = getSessionNativeState(ses);
  if (!st || st.timedOutInFlight.size > 0) return;

  // Synchronously overlap a reconcile gate BEFORE queueing so ZERO requests can escape
  // while reconciling Chromium back to the latest authoritative config.
  const releaseReconcileGate = installRequestGate(ses, isWebRequestUrl);
  stopSessionWebContentsSafe(ses);

  // Invalidate cached key immediately so forced reconciliation always re-writes Chromium.
  if (ses === browserSession()) {
    ordinaryHolder.lastKey = "";
  } else {
    const rec = temporarySessions.get(ses);
    if (rec) rec.lastKey = "";
  }

  enqueueProxyTask(async () => {
    try {
      if (st.timedOutInFlight.size > 0) {
        return;
      }
      if (st.retired) {
        await closeSessionConnectionsSafe(ses);
        try {
          await setProxyWithTimeout(ses, { ...FAIL_CLOSED_MANUAL_PROXY });
          if (st.timedOutInFlight.size === 0) {
            adoptRetireGate(st, null);
          }
        } catch (_e) {
          if (!st.retireGate) {
            adoptRetireGate(st, installRequestGate(ses, isWebRequestUrl));
          }
        }
        return;
      }
      if (ses === browserSession()) {
        await applyOrdinarySession(state, online, {
          force: true,
          blockDuringTransition: true,
          closeConnections: true,
        });
        if (allSessionsLocallyHealthy()) {
          lastAuthorizedSourcesKey = authorizedSourcesKeyOf(online);
        }
        reconcileLocalApplySyncError();
        notify();
        notifyAllTemporarySessions();
        return;
      }
      const rec = temporarySessions.get(ses);
      if (rec && !rec.closed) {
        await applySingleTemporarySession(ses, rec, state, online, {
          force: true,
          blockDuringTransition: true,
          closeConnections: true,
        });
        if (allSessionsLocallyHealthy()) {
          lastAuthorizedSourcesKey = authorizedSourcesKeyOf(online);
        }
        const syncErrChanged = reconcileLocalApplySyncError();
        try { rec.onSync?.(); } catch (_e) {}
        if (syncErrChanged) notify();
      }
    } finally {
      try { releaseReconcileGate(); } catch (_e) {}
    }
  });
}

function setProxyWithTimeout(ses, config, timeoutMs = effectiveSetProxyTimeoutMs()) {
  if (!ses || typeof ses.setProxy !== "function") return Promise.resolve();
  const st = getSessionNativeState(ses);
  const entry = { timedOut: false, settled: false };
  let timer = null;

  const rawPromise = Promise.resolve().then(() => ses.setProxy(config));
  // Observe rawPromise settlement even after timeout so:
  // 1) late rejections never become unhandled rejections, and
  // 2) once ALL overdue native setProxy calls on this session have drained (size === 0),
  //    we reconcile Chromium once to the latest authoritative config while the session's
  //    persistent blockedGate/retireGate has stayed continuously armed the entire time.
  const onLateSettle = () => {
    entry.settled = true;
    if (entry.timedOut && st) {
      st.timedOutInFlight.delete(entry);
      if (st.timedOutInFlight.size === 0) {
        scheduleLateSetProxyReconcile(ses);
      }
    }
  };
  rawPromise.then(onLateSettle, onLateSettle);

  const timeoutPromise = new Promise((_resolve, reject) => {
    timer = setTimeout(() => {
      if (!entry.settled) {
        entry.timedOut = true;
        st?.timedOutInFlight.add(entry);
      }
      const err = new Error("set_proxy_timeout");
      err.code = "SET_PROXY_TIMEOUT";
      reject(err);
    }, timeoutMs);
    if (typeof timer.unref === "function") timer.unref();
  });
  return Promise.race([rawPromise, timeoutPromise]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function isWebRequestUrl(details) {
  return /^(?:https?|wss?):/i.test(String(details?.url || ""));
}

function authorizedSourcesMap(onlineSnapshot = online) {
  const pref = activeAuthorizedPreference(onlineSnapshot);
  const map = new Map();
  if (pref && Array.isArray(pref.sources)) {
    for (const s of pref.sources) map.set(s.id, s.address);
  }
  return map;
}

function authorizedSourcesKeyOf(onlineSnapshot = online) {
  const map = authorizedSourcesMap(onlineSnapshot);
  if (map.size === 0) return "";
  return JSON.stringify([...map.entries()].sort((a, b) => a[0].localeCompare(b[0])));
}

function hasAuthorizationTightening(prevKey, nextSnapshot) {
  const nextKey = authorizedSourcesKeyOf(nextSnapshot);
  if (!prevKey) return false;
  if (!nextKey) return true;
  if (prevKey === nextKey) return false;
  try {
    const prevEntries = JSON.parse(prevKey);
    const nextMap = new Map(JSON.parse(nextKey));
    for (const [id, addr] of prevEntries) {
      if (nextMap.get(id) !== addr) return true;
    }
  } catch {
    return true;
  }
  return false;
}

function isFailClosedConfig(config) {
  if (!config || typeof config !== "object") return false;
  if (config.proxyRules === FAIL_CLOSED_MANUAL_PROXY.proxyRules) return true;
  if (config.mode === "pac_script" && config.pacScript === pacDataUrl(FAIL_CLOSED_AUTO_PAC)) return true;
  return false;
}

function stopSessionWebContentsSafe(ses) {
  if (!ses) return;
  try {
    if (typeof webContents?.getAllWebContents === "function") {
      for (const wc of webContents.getAllWebContents()) {
        if (wc && !wc.isDestroyed() && wc.session === ses) {
          try { wc.stop(); } catch (_e) {}
        }
      }
    }
  } catch (_e) {}
}

async function closeSessionConnectionsSafe(ses) {
  if (!ses) return;
  stopSessionWebContentsSafe(ses);
  if (typeof ses?.closeAllConnections !== "function") return;
  try {
    await ses.closeAllConnections();
  } catch (_e) {}
}

function ordinarySessionUsesProxy(cfg = state, holder = ordinaryHolder) {
  if (cfg?.mode !== "direct" || desired?.mode !== "direct") return true;
  if (holder?.lastKey && holder.lastKey !== DIRECT_CONFIG_KEY) return true;
  if (holder?.blockedGate || hasTimedOutInFlight(browserSession())) return true;
  return false;
}

function temporarySessionAffectedByTightening(rec, prevKey, nextSnapshot, cfg = state) {
  if (!rec || rec.closed) return false;
  if (cfg?.mode !== "direct" || desired?.mode !== "direct") return true;
  if (rec.blockedGate) return true;
  const nextMap = authorizedSourcesMap(nextSnapshot);
  let prevMap = new Map();
  if (prevKey) {
    try {
      prevMap = new Map(JSON.parse(prevKey));
    } catch {
      return true;
    }
  }
  for (const r of Array.isArray(rec.rules) ? rec.rules : []) {
    if (!r || !r.target || r.target === "direct") continue;
    if (!nextMap.has(r.target) || (prevMap.has(r.target) && prevMap.get(r.target) !== nextMap.get(r.target))) {
      return true;
    }
  }
  return false;
}

/**
 * Synchronously arm independent per-session request gates BEFORE queuing onto applyQueue
 * whenever revocation / source tightening / unauthenticated state is accepted, ONLY on
 * sessions actually affected by the revoked/tightened proxy (never aborting unrelated
 * direct-only sessions or their in-flight direct forms).
 */
function createPreGateBatch(onlineSnapshot = online, cfg = state) {
  const entries = [];
  const tightening = hasAuthorizationTightening(lastAuthorizedSourcesKey, onlineSnapshot);
  const unauthorizedNeedBlock =
    (cfg?.mode !== "direct" || desired?.mode !== "direct") && !activeAuthorizedPreference(onlineSnapshot);
  if (!tightening && !unauthorizedNeedBlock) return entries;

  const armFor = (ses, holder) => {
    if (!ses || !holder) return;
    if (tightening) stopSessionWebContentsSafe(ses);
    const rawRelease = installRequestGate(ses, isWebRequestUrl);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      holder.preGates?.delete(release);
      try { rawRelease(); } catch (_e) {}
    };
    if (!holder.preGates) holder.preGates = new Set();
    holder.preGates.add(release);
    entries.push({ ses, holder, release });
  };

  const ordSes = browserSession();
  if (ordSes && ordinarySessionUsesProxy(cfg, ordinaryHolder)) {
    armFor(ordSes, ordinaryHolder);
  }
  for (const [ses, rec] of [...temporarySessions.entries()]) {
    if (rec.closed) continue;
    if (unauthorizedNeedBlock || temporarySessionAffectedByTightening(rec, lastAuthorizedSourcesKey, onlineSnapshot, cfg)) {
      armFor(ses, rec);
    }
  }
  return entries;
}

function releasePreGatesForHolder(entries, holder) {
  if (!Array.isArray(entries) || !entries.length) return;
  for (const entry of entries) {
    if (entry.holder === holder) entry.release();
  }
}

function releaseAllPreGates(entries) {
  if (!Array.isArray(entries) || !entries.length) return;
  for (const entry of entries) entry.release();
}

function drainHolderPreGates(holder) {
  if (!holder?.preGates) return;
  for (const release of [...holder.preGates]) {
    try { release(); } catch (_e) {}
  }
  holder.preGates.clear();
}

async function applyVerifiedProxyToSession(ses, config, holder, { blockDuringTransition = false, closeConnections = false, force = false } = {}) {
  if (!ses || typeof ses.setProxy !== "function") return { ok: true, error: "" };
  // Strict single-session invariant: while ANY earlier timed-out native setProxy on this
  // exact Session has not yet settled, NEVER release holder.blockedGate and NEVER stack
  // another setProxy call — keep this session safely blocked until drained, then reconcile once.
  if (hasTimedOutInFlight(ses)) {
    if (!holder.blockedGate) {
      holder.blockedGate = installRequestGate(ses, isWebRequestUrl);
    }
    if (closeConnections) {
      stopSessionWebContentsSafe(ses);
    }
    holder.lastKey = "";
    holder.applyError = "proxy_apply_timeout_request_blocked";
    holder.effectiveFailClosed = true;
    return { ok: false, failClosed: true, blockedByGate: true, pendingTimedOut: true, error: holder.applyError };
  }
  const key = JSON.stringify(config);
  if (!force && !closeConnections && !holder.blockedGate && !holder.applyError && holder.lastKey === key) {
    return { ok: true, error: "" };
  }
  const nonce = (holder.applyNonce = (holder.applyNonce || 0) + 1);
  const transitionGate = blockDuringTransition || closeConnections ? installRequestGate(ses, isWebRequestUrl) : null;
  try {
    if (closeConnections) {
      await closeSessionConnectionsSafe(ses);
    }
    await setProxyWithTimeout(ses, config);
    if (holder.applyNonce !== nonce) {
      if (transitionGate) { try { transitionGate(); } catch (_e) {} }
      return { ok: false, stale: true, error: "superseded_apply" };
    }
    // Defense-in-depth: never release blockedGate if an overdue native call exists on this session.
    if (hasTimedOutInFlight(ses)) {
      if (!holder.blockedGate) {
        holder.blockedGate = installRequestGate(ses, isWebRequestUrl);
      }
      if (transitionGate) { try { transitionGate(); } catch (_e) {} }
      holder.lastKey = "";
      holder.applyError = "proxy_apply_timeout_request_blocked";
      holder.effectiveFailClosed = true;
      return { ok: false, failClosed: true, blockedByGate: true, pendingTimedOut: true, error: holder.applyError };
    }
    holder.lastKey = key;
    holder.applyError = "";
    holder.effectiveFailClosed = false;
    if (holder.blockedGate) {
      try { holder.blockedGate(); } catch (_e) {}
      holder.blockedGate = null;
    }
    if (transitionGate) {
      try { transitionGate(); } catch (_e) {}
    }
    return { ok: true, error: "" };
  } catch (err) {
    const timedOut = err?.code === "SET_PROXY_TIMEOUT";
    // Arm persistent request gate BEFORE releasing transitionGate so ZERO requests can escape.
    if (!holder.blockedGate) {
      holder.blockedGate = installRequestGate(ses, isWebRequestUrl);
    }
    if (transitionGate) {
      try { transitionGate(); } catch (_e2) {}
    }
    if (closeConnections || !timedOut) {
      await closeSessionConnectionsSafe(ses);
    } else {
      stopSessionWebContentsSafe(ses);
    }
    if (timedOut || hasTimedOutInFlight(ses)) {
      // Native setProxy hung past bounded timeout (or another overdue call is still in-flight):
      // keep persistent blockedGate armed continuously until drained and unblock queue immediately.
      holder.lastKey = "";
      holder.applyError = "proxy_apply_timeout_request_blocked";
      holder.effectiveFailClosed = true;
      return { ok: false, failClosed: true, blockedByGate: true, timedOut: true, error: holder.applyError };
    }
    try {
      await setProxyWithTimeout(ses, { ...FAIL_CLOSED_MANUAL_PROXY }, Math.min(effectiveSetProxyTimeoutMs(), 1500));
      if (holder.applyNonce !== nonce) {
        return { ok: false, failClosed: true, blockedByGate: Boolean(holder.blockedGate), error: "proxy_apply_failed_fail_closed" };
      }
      if (hasTimedOutInFlight(ses)) {
        holder.lastKey = "";
        holder.applyError = "proxy_apply_timeout_request_blocked";
        holder.effectiveFailClosed = true;
        return { ok: false, failClosed: true, blockedByGate: true, pendingTimedOut: true, error: holder.applyError };
      }
      holder.lastKey = JSON.stringify(FAIL_CLOSED_MANUAL_PROXY);
      holder.applyError = "proxy_apply_failed_fail_closed";
      holder.effectiveFailClosed = true;
      if (holder.blockedGate) {
        try { holder.blockedGate(); } catch (_e3) {}
        holder.blockedGate = null;
      }
      return { ok: false, failClosed: true, blockedByGate: false, error: holder.applyError };
    } catch (_e4) {
      // Double setProxy failure (or fallback timeout): KEEP holder.blockedGate armed permanently until a verified apply succeeds.
      holder.lastKey = "";
      holder.applyError = _e4?.code === "SET_PROXY_TIMEOUT"
        ? "proxy_apply_timeout_request_blocked"
        : "proxy_apply_failed_request_blocked";
      holder.effectiveFailClosed = true;
      return { ok: false, failClosed: true, blockedByGate: true, error: holder.applyError };
    }
  }
}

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

async function applySingleTemporarySession(ses, rec, cfg, onlineSnapshot, { force = false, blockDuringTransition = false, closeConnections = false } = {}) {
  if (!ses || !rec || rec.closed || typeof ses.setProxy !== "function") return { ok: true, error: "" };
  const config = temporaryProxyConfigOf(rec.rules, cfg, onlineSnapshot);
  const res = await applyVerifiedProxyToSession(ses, config, rec, {
    force,
    blockDuringTransition: blockDuringTransition || isFailClosedConfig(config),
    closeConnections,
  });
  return res;
}

async function syncAllTemporarySessions(cfg, onlineSnapshot, { force = false, blockDuringTransition = false, closeConnections = false, notifySessions = true, preGates = null, tightening = false } = {}) {
  let allOk = true;
  let firstError = "";
  for (const [ses, rec] of [...temporarySessions.entries()]) {
    if (rec.closed) {
      temporarySessions.delete(ses);
      releasePreGatesForHolder(preGates, rec);
      continue;
    }
    const recAffected = tightening
      ? temporarySessionAffectedByTightening(rec, lastAuthorizedSourcesKey, onlineSnapshot, cfg)
      : false;
    const recClose = closeConnections || recAffected;
    const recBlock = blockDuringTransition || recAffected;
    let res;
    try {
      res = await applySingleTemporarySession(ses, rec, cfg, onlineSnapshot, {
        force: force || recAffected,
        blockDuringTransition: recBlock,
        closeConnections: recClose,
      });
    } finally {
      // Release this session's pre-gate ONLY AFTER verified setProxy or persistent blockedGate is active.
      releasePreGatesForHolder(preGates, rec);
    }
    if (!res.ok) {
      allOk = false;
      if (!firstError) firstError = res.error || "proxy_apply_failed";
    }
    if (notifySessions && !rec.closed) {
      try {
        rec.onSync?.();
      } catch (_e) {}
    }
  }
  return { ok: allOk, error: firstError };
}

function notifyAllTemporarySessions() {
  for (const [ses, rec] of [...temporarySessions.entries()]) {
    if (rec.closed) {
      temporarySessions.delete(ses);
      continue;
    }
    try {
      rec.onSync?.();
    } catch (_e) {}
  }
}

async function applyOrdinarySession(cfg, onlineSnapshot, { force = false, blockDuringTransition = false, closeConnections = false } = {}) {
  const ses = browserSession();
  if (!ses) return { ok: false, error: "session_unavailable" };
  const { config, pac } = proxyConfigOf(cfg, onlineSnapshot);
  const key = JSON.stringify(config);
  const prevKey = applied.key;
  const res = await applyVerifiedProxyToSession(ses, config, ordinaryHolder, {
    force: force || applied.key !== key,
    blockDuringTransition: blockDuringTransition || isFailClosedConfig(config),
    closeConnections,
  });
  if (res.ok) {
    applied = { key, pac };
    if (prevKey !== key || force) routingGeneration += 1;
  } else {
    applied = { key: ordinaryHolder.lastKey, pac: "" };
  }
  return res;
}

async function applyCurrent({ force = false, cfg = state, onlineSnapshot = online, syncTemporary = true, notifySessions = true, preGates = null } = {}) {
  const tightening = hasAuthorizationTightening(lastAuthorizedSourcesKey, onlineSnapshot);
  const ordinaryConfig = proxyConfigOf(cfg, onlineSnapshot).config;
  const ordinaryAffected = isFailClosedConfig(ordinaryConfig) || (tightening && ordinarySessionUsesProxy(cfg, ordinaryHolder));

  // Independently apply to ordinary AND all live temporary sessions so an ordinary
  // setProxy failure or delay can NEVER skip private revocation / fail-closed protection,
  // while leaving unrelated direct-only sessions and their in-flight forms untouched.
  let ordinaryRes;
  try {
    ordinaryRes = await applyOrdinarySession(cfg, onlineSnapshot, {
      force,
      blockDuringTransition: ordinaryAffected,
      closeConnections: ordinaryAffected,
    });
  } finally {
    releasePreGatesForHolder(preGates, ordinaryHolder);
  }
  let privateRes = { ok: true, error: "" };
  if (syncTemporary) {
    privateRes = await syncAllTemporarySessions(cfg, onlineSnapshot, {
      force,
      blockDuringTransition: isFailClosedConfig(ordinaryConfig),
      closeConnections: isFailClosedConfig(ordinaryConfig),
      notifySessions,
      preGates,
      tightening,
    });
  }
  if (ordinaryRes.ok && privateRes.ok) {
    lastAuthorizedSourcesKey = authorizedSourcesKeyOf(onlineSnapshot);
  }
  reconcileLocalApplySyncError();
  return {
    ok: ordinaryRes.ok && privateRes.ok,
    ordinaryOk: ordinaryRes.ok,
    privateOk: privateRes.ok,
    error: ordinaryRes.error || privateRes.error || "",
  };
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
    applyError: ordinaryHolder.applyError,
    blockedByRequestGate: Boolean(ordinaryHolder.blockedGate),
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
  const ses = browserSession();
  failures.wire(ses);
  // Synchronously gate cold startup when persisted mode is non-direct so zero requests
  // escape before the initial verified proxy/fail-closed config is applied.
  const startupGate = state.mode !== "direct" && ses ? installRequestGate(ses, isWebRequestUrl) : null;
  applyQueue = applyQueue.then(async () => {
    try {
      await applyCurrent({ force: true });
    } finally {
      try { startupGate?.(); } catch (_e) {}
    }
  });
}

function changeConfig(next) {
  desired = next;
  const version = ++changeVersion;
  const context = deps.captureRefresh?.();
  const task = applyQueue.then(async () => {
    if (version !== changeVersion) return false;
    await new Promise((resolve) => setTimeout(resolve, 100));
    if (version !== changeVersion) return false;
    const res = await applyCurrent({ force: true, cfg: next, syncTemporary: false });
    if (version !== changeVersion) return false;
    let finalOk = res.ordinaryOk;
    if (res.ordinaryOk) {
      // Commit state BEFORE syncing temporary sessions so temporaryProxyContext()
      // publishes the matching new mode (never stale pre-switch mode).
      state = next;
      persist();
      const privRes = await syncAllTemporarySessions(state, online, { force: true, notifySessions: true });
      finalOk = res.ordinaryOk && privRes.ok;
      try {
        deps.onApplied?.(context);
      } catch {}
    } else {
      if (res.error === "proxy_apply_timeout_request_blocked") {
        // Record user's latest desired choice so unaffected private sessions update immediately
        // and the blocked ordinary session converges to it once overdue native setProxy drains,
        // while honestly returning false because the ordinary session remains blocked.
        state = next;
        persist();
        await syncAllTemporarySessions(state, online, { force: true, notifySessions: true });
      } else {
        await applyCurrent({ force: true, cfg: state, syncTemporary: true, notifySessions: true });
        if (version === changeVersion) desired = state;
      }
    }
    if (version === changeVersion) deps.onSettled?.();
    notify();
    return finalOk;
  });
  applyQueue = task.catch(() => {});
  return task;
}

/** 仅当方案变化导致当前有效代理配置变更时重下发（绝不改动 mode，且绝不取消进行中的用户 mode/source 切换）。 */
function applyOnlineChange(expectedSeq = null, { preGates = null } = {}) {
  const task = applyQueue.then(async () => {
    try {
      if (expectedSeq != null && expectedSeq < appliedSyncSequence) {
        return { ok: false, stale: true, error: "stale_sync" };
      }
      const context = state.mode !== "direct" ? deps.captureRefresh?.() : null;
      const prevKey = applied.key;
      const res = await applyCurrent({
        force: false,
        cfg: state,
        onlineSnapshot: online,
        syncTemporary: true,
        notifySessions: true,
        preGates,
      });
      if (res.ordinaryOk && applied.key !== prevKey && state.mode !== "direct") {
        try {
          deps.onApplied?.(context);
        } catch {}
      }
      deps.onSettled?.();
      notify();
      return res;
    } finally {
      // Guarantee pre-gates are always released even on stale/early-exit or retired sessions.
      releaseAllPreGates(preGates);
    }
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

function isUnauthorizedStatus(status) {
  return status === 401 || status === 403;
}

/**
 * Resource/object-level 401 vs 403 handling:
 * - 401 is always account/session auth failure -> immediate authoritative revocation.
 * - 403 on resource/object endpoints (e.g. previewShare with wrong share token) may be
 *   object-level denial, NOT account revocation -> confirm via authoritative syncOnline()
 *   before ever revoking the user's currently active scheme.
 */
async function handleResourceAuthFailure({ gen, seq, key, status, error, includeState = true }) {
  if (status === 401) {
    return handleOnlineUnauthorized({ gen, seq, key, status: 401, error });
  }
  if (status === 403) {
    await syncOnline();
    return { ok: false, status: 403, error, ...(includeState ? { state: publicState() } : {}) };
  }
  return { ok: false, status, error, ...(includeState ? { state: publicState() } : {}) };
}

/** Shared authoritative 401/403 revocation handler for all online entrypoints. */
async function handleOnlineUnauthorized({ gen, seq, key, status, error }) {
  if (gen !== authGeneration || seq < appliedSyncSequence) {
    return { ok: false, stale: true, status, error, state: publicState() };
  }
  appliedSyncSequence = seq;
  online.loading = false;
  online.synced = false;
  online.owned = [];
  online.active = emptyActive();
  if (key) accountCache.clear(key);
  online.syncError = error || "鉴权失败";
  const preGates = createPreGateBatch(online, state);
  const applyRes = await applyOnlineChange(seq, { preGates });
  return {
    ok: false,
    status,
    error: online.syncError,
    ...(applyRes?.ok ? {} : { applyError: applyRes?.error || "proxy_apply_failed" }),
    state: publicState(),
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
  const seq = ++syncSequence;
  const run = (async () => {
    const res = await onlineClient.autoInitialize();
    if (gen !== authGeneration || seq < appliedSyncSequence) return false;
    if (!res.ok) {
      if (isUnauthorizedStatus(res.status)) {
        await handleOnlineUnauthorized({ gen, seq, key, status: res.status, error: res.error });
      }
      return false;
    }
    appliedSyncSequence = seq;
    const data = res.data || {};
    online.userId = String(data.user_id || authState.userId || "");
    online.owned = Array.isArray(data.owned) ? data.owned.map(normalizeOnlinePreference).filter(Boolean) : [];
    online.active = normalizeActiveState(data.active);
    online.synced = true;
    online.syncError = "";
    accountCache.write(key, online);
    const preGates = createPreGateBatch(online, state);
    const applyRes = await applyOnlineChange(seq, { preGates });
    if (!applyRes?.ok) {
      online.syncError = localApplySyncErrorFor(applyRes?.error);
      notify();
      notifyAllTemporarySessions();
      return false;
    }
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
    appliedSyncSequence = ++syncSequence;
    syncInflight = null;
    autoInitInflight = null;
    if (prevAccountKey) accountCache.clear(prevAccountKey);
    resetOnlineState(false);
    const preGates = createPreGateBatch(online, state);
    const applyRes = await applyOnlineChange(appliedSyncSequence, { preGates });
    if (!applyRes?.ok) {
      online.syncError = localApplySyncErrorFor(applyRes?.error);
      notify();
      notifyAllTemporarySessions();
      return { ok: false, connected: false, error: online.syncError, applyError: applyRes?.error || "proxy_apply_failed", state: publicState() };
    }
    return { ok: true, connected: false, state: publicState() };
  }

  if (accountChanged) {
    // 切换账号时立即清空上一个账号的内存态，并仅按新账号 key 读取该账号自身的内部缓存（绝不串账号）。
    authGeneration += 1;
    appliedSyncSequence = ++syncSequence;
    syncInflight = null;
    autoInitInflight = null;
    resetOnlineState(true);
    const cached = accountCache.read(nextKey);
    if (cached) {
      online.userId = cached.userId || nextUser;
      online.owned = cached.owned;
      online.active = cached.active;
    }
    const preGates = createPreGateBatch(online, state);
    await applyOnlineChange(appliedSyncSequence, { preGates });
  } else if (!credsChanged && online.connected && online.synced && !online.syncError) {
    if (desired.mode === "auto") await maybeAutoInitializeForAuto();
    return { ok: true, connected: true, state: publicState() };
  }

  return syncOnline({ reason: accountChanged ? "account_switch" : "auth_update" });
}

async function syncOnline() {
  const key = authState.accountKey;
  if (!key) {
    appliedSyncSequence = ++syncSequence;
    resetOnlineState(false);
    const preGates = createPreGateBatch(online, state);
    await applyOnlineChange(appliedSyncSequence, { preGates });
    return { ok: false, error: "未登录", state: publicState() };
  }
  const gen = authGeneration;
  const seq = ++syncSequence;
  const run = (async () => {
    online.connected = true;
    online.loading = true;
    notify();
    const res = await onlineClient.fetchState();
    // Reject stale out-of-order responses BEFORE mutating memory, cache, or PAC.
    if (gen !== authGeneration || seq < appliedSyncSequence) {
      return { ok: false, stale: true, state: publicState() };
    }
    if (!res.ok) {
      if (isUnauthorizedStatus(res.status)) {
        return handleOnlineUnauthorized({ gen, seq, key, status: res.status, error: res.error });
      }
      // General network/5xx error: record syncError without falsely treating as revocation.
      appliedSyncSequence = seq;
      online.loading = false;
      online.synced = false;
      online.syncError = res.error || "同步失败";
      const applyRes = await applyOnlineChange(seq);
      return {
        ok: false,
        status: res.status,
        error: online.syncError,
        ...(applyRes?.ok ? {} : { applyError: applyRes?.error || "proxy_apply_failed" }),
        state: publicState(),
      };
    }
    appliedSyncSequence = seq;
    online.loading = false;
    const data = res.data || {};
    online.userId = String(data.user_id || authState.userId || "");
    online.owned = Array.isArray(data.owned) ? data.owned.map(normalizeOnlinePreference).filter(Boolean) : [];
    online.active = normalizeActiveState(data.active);
    online.synced = true;
    online.syncError = "";
    accountCache.write(key, online);
    // Synchronously arm per-session request gates BEFORE queuing applyOnlineChange!
    const preGates = createPreGateBatch(online, state);
    const applyRes = await applyOnlineChange(seq, { preGates });
    if (!applyRes?.ok) {
      online.syncError = localApplySyncErrorFor(applyRes?.error);
      notify();
      notifyAllTemporarySessions();
      return { ok: false, error: online.syncError, applyError: applyRes?.error || "proxy_apply_failed", state: publicState() };
    }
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
  const seq = ++syncSequence;
  const key = authState.accountKey;
  const body = { ...(payload || {}) };
  delete body.mode;
  const res = await onlineClient.create(body);
  if (gen !== authGeneration) return { ok: false, error: "账号已切换", state: publicState() };
  if (!res.ok) {
    return handleResourceAuthFailure({ gen, seq, key, status: res.status, error: res.error, includeState: true });
  }
  const pref = normalizeOnlinePreference(res.data.preference);
  if (pref) {
    const commitSeq = ++syncSequence;
    appliedSyncSequence = commitSeq;
    online.owned = [pref, ...online.owned.filter((p) => p.id !== pref.id)];
    if (key) accountCache.write(key, online);
  }
  const syncRes = await syncOnline();
  if (!syncRes?.ok) {
    return {
      ok: false,
      preference: pref,
      serverUpdated: true,
      localSecured: true,
      synced: false,
      applied: !syncRes?.applyError,
      error: syncRes?.error || "同步失败",
      ...(syncRes?.applyError ? { applyError: syncRes.applyError } : {}),
      state: publicState(),
    };
  }
  return { ok: true, preference: pref, serverUpdated: true, localSecured: true, synced: true, applied: true, state: publicState() };
}

async function updatePreference(id, payload = {}) {
  const gen = authGeneration;
  const seq = ++syncSequence;
  const key = authState.accountKey;
  const body = { ...(payload || {}) };
  delete body.mode;
  const res = await onlineClient.update(id, body);
  if (gen !== authGeneration) return { ok: false, error: "账号已切换", state: publicState() };
  if (!res.ok) {
    return handleResourceAuthFailure({ gen, seq, key, status: res.status, error: res.error, includeState: true });
  }
  const pref = normalizeOnlinePreference(res.data.preference);
  let affectsActive = false;
  let immediateApply = null;
  if (pref) {
    // Server-confirmed mutation always establishes a newer commit sequence than pre-commit concurrent GETs.
    const commitSeq = ++syncSequence;
    appliedSyncSequence = commitSeq;
    online.owned = online.owned.some((p) => p.id === pref.id)
      ? online.owned.map((p) => (p.id === pref.id ? pref : p))
      : [pref, ...online.owned];
    affectsActive =
      online.active.status === "active" &&
      (online.active.preference_id === id || online.active.preference?.id === id);
    if (affectsActive) {
      online.active = { ...online.active, preference: pref };
    }
    if (key) accountCache.write(key, online);
    if (affectsActive) {
      const preGates = createPreGateBatch(online, state);
      immediateApply = await applyOnlineChange(commitSeq, { preGates });
    }
  }
  const syncRes = await syncOnline();
  const localSecured = affectsActive ? Boolean(immediateApply?.ok) : true;
  const appliedOk = Boolean(localSecured && !syncRes?.applyError);
  if (!localSecured || !syncRes?.ok) {
    const applyError = syncRes?.applyError || (!localSecured ? immediateApply?.error || "proxy_apply_failed" : "");
    return {
      ok: false,
      preference: pref,
      serverUpdated: true,
      localSecured,
      synced: Boolean(syncRes?.ok),
      applied: appliedOk,
      error: syncRes?.error || (!localSecured ? localApplySyncErrorFor(immediateApply?.error) : "同步失败"),
      ...(applyError ? { applyError } : {}),
      state: publicState(),
    };
  }
  return { ok: true, preference: pref, serverUpdated: true, localSecured: true, synced: true, applied: true, state: publicState() };
}

async function deletePreference(id) {
  const gen = authGeneration;
  const seq = ++syncSequence;
  const key = authState.accountKey;
  const res = await onlineClient.remove(id);
  if (gen !== authGeneration) return { ok: false, error: "账号已切换", state: publicState() };
  if (!res.ok) {
    return handleResourceAuthFailure({ gen, seq, key, status: res.status, error: res.error, includeState: true });
  }
  // Server-confirmed deletion is authoritative even if a concurrent GET started after
  // deletePreference began and observed pre-delete state before DELETE committed.
  const commitSeq = ++syncSequence;
  appliedSyncSequence = commitSeq;
  online.owned = online.owned.filter((p) => p.id !== id);
  const deletedActive = online.active.preference_id === id || online.active.preference?.id === id;
  let immediateApply = null;
  if (deletedActive) {
    online.active = {
      ...emptyActive(),
      status: "deleted",
      has_selection: true,
      preference_id: id,
      reason: "preference_deleted",
    };
  }
  if (key) accountCache.write(key, online);
  if (deletedActive) {
    const preGates = createPreGateBatch(online, state);
    immediateApply = await applyOnlineChange(commitSeq, { preGates });
  }
  const syncRes = await syncOnline();
  const localSecured = deletedActive ? Boolean(immediateApply?.ok) : true;
  const appliedOk = Boolean(localSecured && !syncRes?.applyError);
  if (!localSecured || !syncRes?.ok) {
    const applyError = syncRes?.applyError || (!localSecured ? immediateApply?.error || "proxy_apply_failed" : "");
    return {
      ok: false,
      deleted: true,
      serverUpdated: true,
      localSecured,
      synced: Boolean(syncRes?.ok),
      applied: appliedOk,
      error: syncRes?.error || (!localSecured ? localApplySyncErrorFor(immediateApply?.error) : "同步失败"),
      ...(applyError ? { applyError } : {}),
      state: publicState(),
    };
  }
  return { ok: true, deleted: true, serverUpdated: true, localSecured: true, synced: true, applied: true, state: publicState() };
}

async function listTokens(id) {
  const gen = authGeneration;
  const seq = ++syncSequence;
  const key = authState.accountKey;
  const res = await onlineClient.listTokens(id);
  if (gen !== authGeneration) return { ok: false, error: "账号已切换" };
  if (!res.ok) {
    return handleResourceAuthFailure({ gen, seq, key, status: res.status, error: res.error, includeState: false });
  }
  return { ok: true, tokens: Array.isArray(res.data.tokens) ? res.data.tokens : [] };
}

async function createToken(id, label = "") {
  const gen = authGeneration;
  const seq = ++syncSequence;
  const key = authState.accountKey;
  const res = await onlineClient.createToken(id, label);
  if (gen !== authGeneration) return { ok: false, error: "账号已切换" };
  if (!res.ok) {
    return handleResourceAuthFailure({ gen, seq, key, status: res.status, error: res.error, includeState: false });
  }
  const syncRes = await syncOnline();
  if (!syncRes?.ok) {
    return {
      ok: false,
      token: res.data.token,
      share_token: res.data.share_token,
      serverUpdated: true,
      synced: false,
      error: syncRes?.error || "同步失败",
      ...(syncRes?.applyError ? { applyError: syncRes.applyError } : {}),
      state: publicState(),
    };
  }
  return { ok: true, token: res.data.token, share_token: res.data.share_token, serverUpdated: true, synced: true, state: publicState() };
}

async function revokeToken(id, tokenId) {
  const gen = authGeneration;
  const seq = ++syncSequence;
  const key = authState.accountKey;
  const res = await onlineClient.revokeToken(id, tokenId);
  if (gen !== authGeneration) return { ok: false, error: "账号已切换" };
  if (!res.ok) {
    return handleResourceAuthFailure({ gen, seq, key, status: res.status, error: res.error, includeState: false });
  }
  const syncRes = await syncOnline();
  if (!syncRes?.ok) {
    return {
      ok: false,
      token: res.data.token,
      serverUpdated: true,
      synced: false,
      error: syncRes?.error || "同步失败",
      ...(syncRes?.applyError ? { applyError: syncRes.applyError } : {}),
      state: publicState(),
    };
  }
  return { ok: true, token: res.data.token, serverUpdated: true, synced: true, state: publicState() };
}

async function previewShare({ preferenceId, shareToken } = {}) {
  const gen = authGeneration;
  const seq = ++syncSequence;
  const key = authState.accountKey;
  const res = await onlineClient.previewShare(preferenceId, shareToken);
  if (gen !== authGeneration) return { ok: false, error: "账号已切换" };
  if (!res.ok) {
    return handleResourceAuthFailure({ gen, seq, key, status: res.status, error: res.error, includeState: false });
  }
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
  const seq = ++syncSequence;
  const key = authState.accountKey;
  const res = await onlineClient.activate(preferenceId, shareToken, approvedAddresses);
  if (gen !== authGeneration) return { ok: false, error: "账号已切换", state: publicState() };
  if (!res.ok) {
    return handleResourceAuthFailure({ gen, seq, key, status: res.status, error: res.error, includeState: true });
  }
  if (seq < appliedSyncSequence) return { ok: false, stale: true, state: publicState() };
  appliedSyncSequence = seq;
  online.active = normalizeActiveState(res.data.active);
  online.syncError = "";
  if (key) accountCache.write(key, online);
  const preGates = createPreGateBatch(online, state);
  const applyRes = await applyOnlineChange(seq, { preGates });
  if (!applyRes?.ok) {
    online.syncError = localApplySyncErrorFor(applyRes?.error);
    notify();
    notifyAllTemporarySessions();
    return { ok: false, serverUpdated: true, localSecured: false, synced: true, applied: false, error: online.syncError, applyError: applyRes?.error || "proxy_apply_failed", active: online.active, state: publicState() };
  }
  return { ok: true, serverUpdated: true, localSecured: true, synced: true, applied: true, active: online.active, state: publicState() };
}

/** 接收者显式确认共享方案变更后的新代理地址（绝不改动本机运行模式）。 */
async function approveActiveAddresses({ approvedAddresses } = {}) {
  const gen = authGeneration;
  const seq = ++syncSequence;
  const key = authState.accountKey;
  const res = await onlineClient.approveActiveAddresses(approvedAddresses);
  if (gen !== authGeneration) return { ok: false, error: "账号已切换", state: publicState() };
  if (!res.ok) {
    return handleResourceAuthFailure({ gen, seq, key, status: res.status, error: res.error, includeState: true });
  }
  if (seq < appliedSyncSequence) return { ok: false, stale: true, state: publicState() };
  appliedSyncSequence = seq;
  online.active = normalizeActiveState(res.data.active);
  online.syncError = "";
  if (key) accountCache.write(key, online);
  const preGates = createPreGateBatch(online, state);
  const applyRes = await applyOnlineChange(seq, { preGates });
  if (!applyRes?.ok) {
    online.syncError = localApplySyncErrorFor(applyRes?.error);
    notify();
    notifyAllTemporarySessions();
    return { ok: false, serverUpdated: true, localSecured: false, synced: true, applied: false, error: online.syncError, applyError: applyRes?.error || "proxy_apply_failed", active: online.active, state: publicState() };
  }
  return { ok: true, serverUpdated: true, localSecured: true, synced: true, applied: true, active: online.active, state: publicState() };
}

async function deactivatePreference() {
  const gen = authGeneration;
  const seq = ++syncSequence;
  const key = authState.accountKey;
  const res = await onlineClient.deactivate();
  if (gen !== authGeneration) return { ok: false, error: "账号已切换", state: publicState() };
  if (!res.ok) {
    return handleResourceAuthFailure({ gen, seq, key, status: res.status, error: res.error, includeState: true });
  }
  if (seq < appliedSyncSequence) return { ok: false, stale: true, state: publicState() };
  appliedSyncSequence = seq;
  online.active = normalizeActiveState(res.data.active);
  online.syncError = "";
  if (key) accountCache.write(key, online);
  const preGates = createPreGateBatch(online, state);
  const applyRes = await applyOnlineChange(seq, { preGates });
  if (!applyRes?.ok) {
    online.syncError = localApplySyncErrorFor(applyRes?.error);
    notify();
    notifyAllTemporarySessions();
    return { ok: false, serverUpdated: true, localSecured: false, synced: true, applied: false, error: online.syncError, applyError: applyRes?.error || "proxy_apply_failed", active: online.active, state: publicState() };
  }
  return { ok: true, serverUpdated: true, localSecured: true, synced: true, applied: true, active: online.active, state: publicState() };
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

  ipcMain.handle("cobrowserProxy:setAuth", (_e, payload) => {
    const p = payload || {};
    const res = setAuth(p);
    if (typeof deps.onRendererAuth === "function") {
      try {
        deps.onRendererAuth(p);
      } catch (_err) {}
    }
    return res;
  });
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
    return {
      ok: !!res.ok,
      ...(res.applyError ? { reason: res.applyError } : {}),
      error: res.error,
      state: publicState(payload.tabId),
    };
  });
  additions = task.catch(() => {});
  return task;
}

function compileTemporarySessionPac(tempRules, cfg = state, onlineSnapshot = online) {
  const c = cfg || state;
  const pref = activeAuthorizedPreference(onlineSnapshot);
  // Fail-closed parity with ordinary auto/proxy modes when no authorized scheme is active.
  if (c.mode !== "direct" && !pref) {
    return FAIL_CLOSED_AUTO_PAC;
  }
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
  const c = cfg || state;
  const pref = activeAuthorizedPreference(onlineSnapshot);
  if (c.mode !== "direct" && !pref) {
    return c.mode === "proxy"
      ? { ...FAIL_CLOSED_MANUAL_PROXY }
      : { mode: "pac_script", pacScript: pacDataUrl(FAIL_CLOSED_AUTO_PAC) };
  }
  if (!Array.isArray(tempRules) || tempRules.length === 0) {
    return proxyConfigOf(c, onlineSnapshot).config;
  }
  const pac = compileTemporarySessionPac(tempRules, c, onlineSnapshot);
  return { mode: "pac_script", pacScript: pacDataUrl(pac) };
}

function temporaryProxyContext(ses = null) {
  const pref = activeAuthorizedPreference(online);
  const effectiveAuto = buildEffectiveAutoSummary();
  const sources = pref ? pref.sources.map((s) => ({ id: s.id, name: s.name })) : [];
  const rec = ses ? temporarySessions.get(ses) : null;
  const policyFailClosed = state.mode !== "direct" && !pref;
  const applyError = rec?.applyError || "";
  const failClosed = Boolean(policyFailClosed || rec?.effectiveFailClosed || rec?.blockedGate);
  return {
    mode: state.mode,
    ephemeral: true,
    failClosed,
    applyError,
    blockedByRequestGate: Boolean(rec?.blockedGate),
    sources,
    effectiveAuto: {
      kind: policyFailClosed ? effectiveAuto.kind : "online_active",
      readonly: false,
      sources,
    },
  };
}

function enqueueProxyTask(fn) {
  const task = applyQueue.then(fn);
  applyQueue = task.catch(() => {});
  return task;
}

function registerTemporarySession(ses, { onSync = null, validate = null } = {}) {
  const rec = {
    rules: [],
    onSync: typeof onSync === "function" ? onSync : null,
    closed: false,
    lastKey: "",
    blockedGate: null,
    preGates: new Set(),
    applyError: "",
    effectiveFailClosed: false,
    applyNonce: 0,
  };
  // Arm request gate immediately before initial proxy setup completes so zero traffic can escape unconfigured.
  const initGate = installRequestGate(ses, isWebRequestUrl);
  temporarySessions.set(ses, rec);
  return enqueueProxyTask(async () => {
    const releaseInit = () => { try { initGate(); } catch (_e) {} };
    if (rec.closed || (typeof validate === "function" && !validate())) {
      rec.closed = true;
      temporarySessions.delete(ses);
      const st = getSessionNativeState(ses);
      if (st) st.retired = true;
      if (typeof ses?.setProxy === "function") {
        if (hasTimedOutInFlight(ses)) {
          adoptRetireGate(st, releaseInit);
          drainHolderPreGates(rec);
        } else {
          try {
            await setProxyWithTimeout(ses, { ...FAIL_CLOSED_MANUAL_PROXY });
            drainHolderPreGates(rec);
            if (!st || st.timedOutInFlight.size === 0) {
              releaseInit();
            } else {
              adoptRetireGate(st, releaseInit);
            }
          } catch (_e) {
            // Keep initGate armed on failed retirement of aborted session.
            adoptRetireGate(st, releaseInit);
            drainHolderPreGates(rec);
          }
        }
      } else {
        drainHolderPreGates(rec);
        releaseInit();
      }
      return { ok: false, stale: true };
    }
    if (typeof ses?.setProxy !== "function") {
      // Release ONLY initGate; never drain concurrent revocation batch preGates.
      releaseInit();
      return { ok: true };
    }
    // Loop until installed config matches the latest state/online snapshot so a concurrent
    // revocation accepted during initial setProxy can NEVER leave an old authorized PAC active.
    let res = { ok: true, error: "" };
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const config = temporaryProxyConfigOf(rec.rules, state, online);
      const expectedKey = JSON.stringify(config);
      res = await applyVerifiedProxyToSession(ses, config, rec, {
        force: true,
        blockDuringTransition: true,
        closeConnections: attempt > 0,
      });
      if (!res.ok) break;
      if (rec.closed || (typeof validate === "function" && !validate())) break;
      const latestKey = JSON.stringify(temporaryProxyConfigOf(rec.rules, state, online));
      if (latestKey === expectedKey) break;
    }
    if (!res.ok) {
      rec.closed = true;
      temporarySessions.delete(ses);
      const st = getSessionNativeState(ses);
      if (st) st.retired = true;
      if (!rec.blockedGate && (res.blockedByGate || hasTimedOutInFlight(ses))) {
        rec.blockedGate = installRequestGate(ses, isWebRequestUrl);
      }
      if (st && rec.blockedGate) {
        adoptRetireGate(st, rec.blockedGate);
        rec.blockedGate = null;
      }
      drainHolderPreGates(rec);
      releaseInit();
      return { ok: false, error: res.error };
    }
    if (rec.closed || (typeof validate === "function" && !validate())) {
      rec.closed = true;
      temporarySessions.delete(ses);
      const st = getSessionNativeState(ses);
      if (st) st.retired = true;
      if (hasTimedOutInFlight(ses)) {
        adoptRetireGate(st, releaseInit);
        drainHolderPreGates(rec);
      } else {
        try {
          await setProxyWithTimeout(ses, { ...FAIL_CLOSED_MANUAL_PROXY });
          drainHolderPreGates(rec);
          if (!st || st.timedOutInFlight.size === 0) {
            releaseInit();
          } else {
            adoptRetireGate(st, releaseInit);
          }
        } catch (_e) {
          // Keep initGate armed permanently if fail-closed setProxy rejects/times out.
          adoptRetireGate(st, releaseInit);
          drainHolderPreGates(rec);
        }
      }
      return { ok: false, stale: true };
    }
    // CRITICAL: Release ONLY initGate. Never drain rec.preGates belonging to an in-flight
    // revocation/tightening batch queued behind this registration!
    releaseInit();
    return { ok: true };
  });
}

function updateTemporarySessionRules(ses, nextRules, { validate = null, target = "" } = {}) {
  const normalized = Array.isArray(nextRules)
    ? nextRules.slice(0, 100).map((r) => ({ type: "host", pattern: String(r.pattern || "").trim(), target: String(r.target || "").trim() }))
    : [];
  return enqueueProxyTask(async () => {
    const rec = temporarySessions.get(ses);
    if (!rec || rec.closed || (typeof validate === "function" && !validate())) {
      return { ok: false, stale: true };
    }
    const pref = activeAuthorizedPreference(online);
    if (state.mode !== "direct" && !pref) {
      return { ok: false, reason: online.active?.status || "no_active_preference" };
    }
    if (target && target !== "direct") {
      if (!pref || !pref.sources.some((s) => s.id === target)) {
        return { ok: false, reason: "invalid_source" };
      }
    }
    const prevRules = rec.rules;
    const nextConfig = temporaryProxyConfigOf(normalized, state, online);
    if (typeof ses?.setProxy === "function") {
      // Strict single-session invariant: never release blockedGate or stack new setProxy calls
      // while an earlier timed-out native setProxy on this exact session is still pending.
      if (hasTimedOutInFlight(ses)) {
        if (!rec.blockedGate) rec.blockedGate = installRequestGate(ses, isWebRequestUrl);
        rec.lastKey = "";
        rec.applyError = "proxy_apply_timeout_request_blocked";
        rec.effectiveFailClosed = true;
        stopSessionWebContentsSafe(ses);
        try { rec.onSync?.(); } catch (_e) {}
        return {
          ok: false,
          timedOut: true,
          reason: "proxy_apply_timeout_request_blocked",
          error: "proxy_apply_timeout_request_blocked",
        };
      }
      // Transactional request gate: NO request may escape through an uncommitted PAC
      // between setProxy(nextConfig) and post-await lease validation / rollback.
      const releaseTxGate = installRequestGate(ses, isWebRequestUrl);
      let applyErr = null;
      try {
        await setProxyWithTimeout(ses, nextConfig);
      } catch (err) {
        applyErr = err;
      }
      if (rec.closed) {
        // retireTemporarySession already armed its own gate synchronously before marking closed.
        try { releaseTxGate(); } catch (_e) {}
        return { ok: false, stale: true };
      }
      const leaseValid = typeof validate !== "function" || validate();
      const postPref = activeAuthorizedPreference(online);
      const authStillValid =
        (state.mode === "direct" || Boolean(postPref)) &&
        (!target || target === "direct" || Boolean(postPref && postPref.sources.some((s) => s.id === target)));
      if (applyErr || !leaseValid || !authStillValid || hasTimedOutInFlight(ses)) {
        if (applyErr?.code === "SET_PROXY_TIMEOUT" || hasTimedOutInFlight(ses)) {
          // Hung native setProxy: arm persistent blockedGate before releasing txGate and unblock queue immediately.
          if (!rec.blockedGate) rec.blockedGate = installRequestGate(ses, isWebRequestUrl);
          rec.lastKey = "";
          rec.applyError = "proxy_apply_timeout_request_blocked";
          rec.effectiveFailClosed = true;
          stopSessionWebContentsSafe(ses);
          try { releaseTxGate(); } catch (_e) {}
          try { rec.onSync?.(); } catch (_e) {}
          return {
            ok: false,
            stale: !leaseValid,
            timedOut: true,
            reason: "proxy_apply_timeout_request_blocked",
            error: "proxy_apply_timeout_request_blocked",
          };
        }
        // Roll back while releaseTxGate remains armed; close connections if needed.
        const rollbackConfig = temporaryProxyConfigOf(prevRules, state, online);
        const rollbackRes = await applyVerifiedProxyToSession(ses, rollbackConfig, rec, {
          force: true,
          blockDuringTransition: true,
          closeConnections: true,
        });
        try { releaseTxGate(); } catch (_e) {}
        try { rec.onSync?.(); } catch (_e) {}
        const reason = !rollbackRes.ok
          ? (rollbackRes.error || "proxy_apply_failed_request_blocked")
          : !authStillValid
            ? (state.mode !== "direct" && !postPref ? (online.active?.status || "revoked") : "invalid_source")
            : !leaseValid
              ? "lease_expired"
              : "proxy_apply_failed_rolled_back";
        return {
          ok: false,
          stale: !leaseValid,
          reason,
          error: reason,
        };
      }
      rec.rules = normalized;
      rec.lastKey = JSON.stringify(nextConfig);
      rec.applyError = "";
      rec.effectiveFailClosed = false;
      if (rec.blockedGate) {
        try { rec.blockedGate(); } catch (_e) {}
        rec.blockedGate = null;
      }
      if (reconcileLocalApplySyncError()) notify();
      try { releaseTxGate(); } catch (_e) {}
      return { ok: true };
    }
    rec.rules = normalized;
    rec.lastKey = JSON.stringify(nextConfig);
    return { ok: true };
  });
}

function retireTemporarySession(ses) {
  const rec = temporarySessions.get(ses);
  const st = getSessionNativeState(ses);
  if (st) st.retired = true;
  let existingBlockedGate = null;
  if (rec) {
    rec.closed = true;
    rec.rules = [];
    rec.onSync = null;
    existingBlockedGate = rec.blockedGate;
    rec.blockedGate = null;
    temporarySessions.delete(ses);
  }
  // Synchronously arm retirement gate BEFORE releasing existingBlockedGate / draining preGates
  // so ZERO requests can escape during close race OR permanently if setProxy(FAIL_CLOSED) fails.
  const releaseRetireGate = installRequestGate(ses, isWebRequestUrl);
  adoptRetireGate(st, releaseRetireGate);
  try { existingBlockedGate?.(); } catch (_e) {}
  if (rec) drainHolderPreGates(rec);
  if (reconcileLocalApplySyncError()) notify();
  return enqueueProxyTask(async () => {
    await closeSessionConnectionsSafe(ses);
    if (typeof ses?.setProxy !== "function") {
      if (st && st.retireGate === releaseRetireGate) adoptRetireGate(st, null);
      else { try { releaseRetireGate(); } catch (_e) {} }
      return { ok: true, blockedByGate: false };
    }
    // If an earlier timed-out setProxy is still in-flight on this session, keep retireGate
    // continuously armed without stacking another setProxy; late reconcile will install
    // FAIL_CLOSED_MANUAL_PROXY and release retireGate once drained.
    if (hasTimedOutInFlight(ses)) {
      return { ok: true, blockedByGate: true, pendingTimedOut: true };
    }
    try {
      await setProxyWithTimeout(ses, { ...FAIL_CLOSED_MANUAL_PROXY });
      // Only release retireGate when NO earlier timed-out setProxy is still in-flight!
      if (!st || st.timedOutInFlight.size === 0) {
        if (st && st.retireGate === releaseRetireGate) adoptRetireGate(st, null);
        else { try { releaseRetireGate(); } catch (_e) {} }
        return { ok: true, blockedByGate: false };
      }
      return { ok: true, blockedByGate: true };
    } catch (_e) {
      // setProxy failed or timed out on retirement: KEEP releaseRetireGate permanently armed so ZERO traffic escapes.
      return { ok: false, blockedByGate: true, error: "retire_set_proxy_failed_request_blocked" };
    }
  });
}

module.exports = {
  applyToTemporarySession: (ses, tempRules = []) =>
    enqueueProxyTask(() => {
      if (typeof ses?.setProxy !== "function") return false;
      return ses.setProxy(temporaryProxyConfigOf(tempRules, state, online));
    }),
  registerTemporarySession,
  updateTemporarySessionRules,
  retireTemporarySession,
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
    setProxyTimeoutMs: (ms) => { deps.setProxyTimeoutMs = ms; },
    FAIL_CLOSED_AUTO_PAC,
    FAIL_CLOSED_MANUAL_PROXY,
  },
};

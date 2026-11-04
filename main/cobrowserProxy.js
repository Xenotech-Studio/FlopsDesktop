/**
 * 内建浏览器的代理切换（SwitchyOmega / ZeroOmega 的等价物，自研）。
 *
 * 为什么不是装扩展：实测 ZeroOmega 3.5.1（MV3）在我们这版 Electron（40.10.6 / Chromium 144）上
 * **开机自检就失败** —— 装载时报 `Permission 'proxy' is unknown.`，它的 service worker 起来后
 * 立刻抛 `Your browser does not support proxy settings!` 然后停摆（Electron 不提供 chrome.proxy，
 * 那是它整个功能的地基）。而 Electron 自带 `session.setProxy` 是一级 API，实测全通，于是自己做。
 *
 * 模型（照 ZeroOmega 的产品形态来，**只有一台代理服务器 + 三种模式**）：
 *   server   全局唯一的那台代理：host / port（默认 127.0.0.1:7890，Clash/V2Ray 的惯例口）、
 *            protocol（http | socks5）、可选用户名密码。
 *   mode     direct  直连 —— 完全无视这套东西
 *            proxy   全部请求走 server
 *            auto    按规则表：命中的规则说走代理就走代理、说直连就直连；一条都不命中走 fallback
 *   rules    auto 模式的规则表，语法与 SwitchyOmega 同（见 RULE_TYPES）
 *   fallback auto 模式下规则都不命中时走哪边（direct | proxy）
 *
 * 早先一版做成了「一堆情景模式各配各的代理」，被用户指出过度设计 —— SwitchyOmega 的真实用法里
 * 代理服务器就一台，用户切的只是"走不走 / 按规则走"。这版按那个形态重做，不留旧结构的迁移
 * （上线一天、没有存量数据；老键值直接按默认值处理）。
 *
 * auto 的实现：把规则表**编译成一段 PAC** 交给 Chromium（compileAutoPac），用
 * `data:application/x-ns-proxy-autoconfig;base64,…` 下发 —— 实测既真的分流，resolveProxy 也如实
 * 报得出结果，不必起本地 HTTP 托管。
 *
 * 作用范围：整条 persist:flopsbrowser 分区 = 本机所有 cobrowser 页面。代理是 session 级的，
 * "每个标签各用各的"得拆分区、会把登录态拆散，所以不做。
 */

const { app, session } = require("electron");
const settings = require("./settings");
const failures = require('./cobrowserProxyFailures').createFailureTracker(() => notify());

const MODES = new Set(["direct", "proxy", "auto"]);
const ACTIONS = new Set(["proxy", "direct"]);
const PROTOCOLS = new Set(["http", "socks5"]);

/** 规则条件的种类，语义逐条对齐 SwitchyOmega 的 wiki：
 *    host       Host wildcard（默认）。`*.example.com` / `.example.com` 匹配所有子域**和主域本身**；
 *               `**.example.com` 只匹配子域、不含主域；没有通配符就是精确匹配主机名。
 *    url        URL wildcard。对整个 URL 做 shell 通配，`*` 能跨过 `/`；**协议要写对**
 *               （`http://x/*` 不匹配 https）。写了 `://` 或 `/` 的匹配式自动判成这种。
 *    regex      URL regex。`/…/` 包起来，对整个 URL 做正则。
 *    hostRegex  Host regex。`host:/…/`，对主机名做正则。
 *    keyword    Keyword。`kw:xxx`，等价于 URL wildcard `http://*xxx*` —— **只匹配 http，不匹配 https**
 *               （SwitchyOmega 就是这么定义的：这条条件是给"含敏感关键词的明文请求走代理"用的）。 */
const RULE_TYPES = new Set(["host", "url", "regex", "hostRegex", "keyword"]);

const DEFAULT_SERVER = { host: "127.0.0.1", port: 7890, protocol: "http" };

let deps = { getPartition: () => "persist:flopsbrowser", onChange: () => {} };
let state = { server: { ...DEFAULT_SERVER }, mode: "direct", rules: [], fallback: "direct" };
/** 地址栏功能区那颗按钮显不显示。只管显示，不影响代理本身。 */
let buttonEnabled = false;
let applied = { key: "", pac: "" };
let desired = state, changeVersion = 0, applyQueue = Promise.resolve();

// ── 规范化 ───────────────────────────────────────────────────────────────────

/** 没显式给种类时按写法猜，规则写起来才顺手（"*.google.com" 直接就是主机通配）。 */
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
    // 没填端口时才落到默认 7890；填了就夹到 1..65535（先判"填没填"，别让 max(1,0) 把默认值吃掉）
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

/** PAC 里"走代理"那句怎么写。 */
function pacProxyTarget(server) {
  const s = server || state.server;
  return `${s.protocol === "socks5" ? "SOCKS5" : "PROXY"} ${s.host}:${s.port}`;
}

/** 单条规则 → PAC 里的条件表达式（url / host 两个自由变量就是 FindProxyForURL 的入参）。 */
function ruleCondition(rule) {
  const p = rule.pattern;
  switch (rule.type) {
    case "regex":
      return `(function(){ try { return new RegExp(${jsStr(p.slice(1, -1))}).test(url); } catch (e) { return false; } })()`;
    case "hostRegex":
      return `(function(){ try { return new RegExp(${jsStr(p.slice(6, -1))}).test(host); } catch (e) { return false; } })()`;
    case "keyword":
      // SwitchyOmega 定义：等价于 URL wildcard "http://*kw*" —— 明文 http 才算，https 不算
      return `(url.substr(0, 7) === "http://" && url.indexOf(${jsStr(p.slice(3))}) !== -1)`;
    case "url":
      return `shExpMatch(url, ${jsStr(p)})`;
    default: {
      // host wildcard 的三种前缀语义（见 RULE_TYPES 注释）
      if (p.startsWith("**.")) return `shExpMatch(host, ${jsStr("*" + p.slice(2))})`; // 只要子域
      if (p.startsWith("*.")) return `(shExpMatch(host, ${jsStr(p)}) || host === ${jsStr(p.slice(2))})`;
      if (p.startsWith(".")) return `(shExpMatch(host, ${jsStr("*" + p)}) || host === ${jsStr(p.slice(1))})`;
      if (!p.includes("*")) return `host === ${jsStr(p)}`; // 没通配符 = 精确主机名
      return `shExpMatch(host, ${jsStr(p)})`;
    }
  }
}

/** 规则里的正则写坏了就跳过那一条，别让整张表哑掉。 */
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

/** 把 auto 模式编译成 PAC。纯函数（输入齐全时不读模块状态），好测。 */
function compileAutoPac(cfg) {
  const c = cfg || state;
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

/** 当前配置 → session.setProxy 的参数。 */
function proxyConfigOf(cfg) {
  const c = cfg || state;
  const s = c.server;
  if (c.mode === "proxy") {
    // socks5:// 走**本地 DNS**（Chromium 的 proxyRules 不认 socks5h）；要远端解析用 auto 模式即可 ——
    // PAC 返回的 SOCKS5 由 Chromium 走远端解析。
    const rules = s.protocol === "socks5" ? `socks5://${s.host}:${s.port}` : `http=${s.host}:${s.port};https=${s.host}:${s.port}`;
    return { config: { proxyRules: rules, proxyBypassRules: "<local>" }, pac: "" };
  }
  if (c.mode === "auto") {
    const pac = compileAutoPac(c);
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

/** 把当前配置应用到内建浏览器那条 session 上。算出来与上次一样就不重下。 */
async function applyCurrent({ force = false, cfg = state } = {}) {
  const ses = browserSession();
  if (!ses) return false;
  const { config, pac } = proxyConfigOf(cfg);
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
// Chromium 遇到要认证的代理会走 app 的 'login' 事件（authInfo.isProxy）。凭据从 server.auth 取；
// 没配就放手 —— 弹不出输入框也总比无限重试强。
function wireAuth() {
  if (wireAuth.wired) return;
  wireAuth.wired = true;
  try {
    app.on("login", (event, _wc, _details, authInfo, callback) => {
      if (!authInfo || !authInfo.isProxy) return;
      const auth = state.server && state.server.auth;
      if (!auth || !auth.username) return;
      event.preventDefault();
      callback(auth.username, auth.password || "");
    });
  } catch (_e) {}
}

// ── 对外 ─────────────────────────────────────────────────────────────────────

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

function publicState(tabId = null) {
  const s = state.server;
  return {
    server: {
      host: s.host,
      port: s.port,
      protocol: s.protocol,
      // 密码不出主进程：UI 只需要知道"配没配"
      auth: s.auth ? { username: s.auth.username, hasPassword: !!s.auth.password } : undefined,
    },
    mode: state.mode,
    rules: state.rules.map((r) => ({ ...r })),
    fallback: state.fallback,
    buttonEnabled,
    failureTabId: tabId,
    failures: failures.list(tabId),
  };
}

function notify() {
  try {
    deps.onChange(publicState());
  } catch (_e) {}
}

/** 启动时调一次：读盘 → 挂认证钩子 → 把上次的模式应用回去（重启保持）。 */
function configure(options) {
  deps = { ...deps, ...(options || {}) };
  loadFromSettings();
  desired = state;
  wireAuth();
  failures.wire(browserSession());
  applyQueue = applyQueue.then(() => applyCurrent({ force: true }));
}

// One ordered session mutation stream. Capture the page now, not after the
// async proxy application (when the user may have selected/closed another tab).
function changeConfig(next) {
  desired = next;
  const version = ++changeVersion;
  const context = deps.captureRefresh?.();
  const task = applyQueue.then(async () => {
    if (version !== changeVersion) return false;
    // A short quiet window coalesces actual rapid UI clicks, even when the
    // native setProxy call itself resolves faster than the interval between clicks.
    await new Promise(resolve => setTimeout(resolve, 100));
    if (version !== changeVersion) return false;
    const ok = await applyCurrent({ force: true, cfg: next });
    if (version !== changeVersion) return false;
    if (ok) {
      state = next; persist();
      try { deps.onApplied?.(context); } catch {} // Never turn a reload failure into proxy failure.
    } else {
      // Restore the last committed mode if an earlier superseded request applied.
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

/** 切模式（⋮ 下拉 / 设置页都走这条）。 */
async function setMode(mode) {
  if (!MODES.has(String(mode))) return false;
  return changeConfig({ ...desired, mode: String(mode) });
}

/** 设置页整份保存（server / rules / fallback / mode）。
 *  密码字段：UI 传空串表示"不改"，传 null 表示"清掉" —— 密码本身不会回传给 UI，得这么约定。 */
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

/** 功能区那颗按钮的显隐。落盘 + 广播。 */
function setButtonEnabled(v) {
  buttonEnabled = !!v;
  try {
    settings.writeWindowCloseSetting({ cobrowserProxyButton: buttonEnabled });
  } catch (_e) {}
  notify();
  return buttonEnabled;
}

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
  /** 这条 URL 现在会走哪儿（auto 模式下用来验规则）。 */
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
  /** 当前生效的 PAC（auto 模式下给设置页预览编译结果）。 */
  ipcMain.handle("cobrowserProxy:currentPac", () => ({ pac: applied.pac || "" }));
}

let additions = Promise.resolve();
function upsertDomainRules(rows, action) {
  const byPattern = new Map(rows.map(row => [row.pattern, { type: "host", pattern: row.pattern, action }]));
  const handled = new Set();
  const next = [];
  for (const rule of desired.rules) {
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
    if (!ACTIONS.has(payload.action) || !Array.isArray(payload.domains)) return { ok: false };
    const selected = new Set(payload.domains.slice(0, 20).map(String));
    const pending = failures.list(payload.tabId);
    const rows = payload.source === "current"
      ? (Array.isArray(payload.rows) ? payload.rows : []).filter(row => selected.has(row.domain))
      : pending.filter(row => selected.has(row.domain));
    if (!rows.length) return { ok: false };
    const rules = upsertDomainRules(rows, payload.action);
    if (rules.length > 500) return { ok: false, reason: "limit" };
    const ok = await saveConfig({ rules });
    if (ok && payload.source !== "current") failures.acknowledge(payload.tabId, rows);
    return { ok, state: publicState(payload.tabId) };
  });
  additions = task.catch(() => {});
  return task;
}

module.exports = {
  // Copy only proxy routing, never cookies, failure tracking or page metadata.
  // A private session uses the current configuration at creation time.
  applyToTemporarySession: ses => ses.setProxy(proxyConfigOf(state).config),
  configure,
  registerIpcHandlers,
  publicState,
  setMode,
  saveConfig,
  setButtonEnabled,
  trackPage: (wc, tabId) => failures.track(wc, tabId),
  addProxyConditions,
  // 纯函数，给单测用
  __test__: { compileAutoPac, normalizeConfig, normalizeRule, guessRuleType, proxyConfigOf, pacProxyTarget, upsertDomainRules },
};

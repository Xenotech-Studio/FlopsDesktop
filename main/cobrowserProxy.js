/**
 * 内建浏览器的代理切换（SwitchyOmega 的等价物，自研）。
 *
 * 为什么不是装扩展：实测 ZeroOmega 3.5.1（MV3）在我们这版 Electron（40.10.6 / Chromium 144）上
 * **开机自检就失败** —— 装载时报 `Permission 'proxy' is unknown.`，它的 service worker 起来后
 * 立刻抛 `Your browser does not support proxy settings!` 然后停摆（Electron 不提供 chrome.proxy，
 * 那是它整个功能的地基）。而 Electron 自带 `session.setProxy` 是一级 API，实测四种形态全通，
 * 于是这套东西自己做，反而更稳。
 *
 * 模型（与 SwitchyOmega 同构，术语沿用「情景模式」）：
 *   · direct            直连
 *   · http / socks5     固定代理服务器（可带用户名密码）
 *   · pac               外部 PAC 脚本（给 URL）
 *   · auto              **自动切换**：一张规则表，命中哪条就走那条指向的情景，都不命中走默认
 *
 * auto 的实现是把规则表**编译成一段 PAC 脚本**再交给 Chromium（compileAutoPac）。PAC 用
 * `data:application/x-ns-proxy-autoconfig;base64,…` 下发 —— 实测这条路既能真的分流
 * （请求确实走到了对应代理），resolveProxy 也能如实报出结果，不必再起本地 HTTP 托管。
 *
 * 作用范围：整条 persist:flopsbrowser 分区 = 本机所有 cobrowser 页面。**代理是 session 级的**，
 * 想做「每个标签各用各的代理」就得给每个标签开独立分区，那会把登录态拆散（我们整套设计正是靠
 * 共享分区保活登录），所以这里只做全局 + 规则分流 —— 这也覆盖了 SwitchyOmega 的绝大多数真实用法。
 */

const { app, session } = require("electron");
const settings = require("./settings");

const PROFILE_TYPES = new Set(["direct", "http", "socks5", "pac", "auto"]);
/** 规则条件的种类，语法向 SwitchyOmega 靠：
 *    host      主机通配（默认）：example.com / *.example.com / *.foo.*
 *    url       整个 URL 通配（写了 :// 或 / 时自动判成这个）
 *    regex     /…/ 包起来 = 对整个 URL 做正则
 *    keyword   kw:xxx = URL 里含这个子串 */
const RULE_KINDS = new Set(["host", "url", "regex", "keyword"]);

const DIRECT_PROFILE = { id: "direct", name: "直连", type: "direct" };

let deps = { getPartition: () => "persist:flopsbrowser", onChange: () => {} };
let state = { profiles: [], currentProfileId: "direct" };
/** 地址栏功能区那颗按钮显不显示。只管显示，不影响代理本身（设置页永远可编辑）。 */
let buttonEnabled = false;
let applied = { key: "", pac: "" };

// ── 规范化 ───────────────────────────────────────────────────────────────────

function normalizeRule(raw) {
  if (!raw || typeof raw !== "object") return null;
  const pattern = String(raw.pattern == null ? "" : raw.pattern).trim();
  if (!pattern) return null;
  let kind = String(raw.kind || "").trim();
  if (!RULE_KINDS.has(kind)) kind = guessRuleKind(pattern);
  return { pattern, kind, profileId: String(raw.profileId || "direct") };
}

/** 没显式给种类时按写法猜，规则表写起来才顺手（"*.google.com" 直接就是主机通配）。 */
function guessRuleKind(pattern) {
  const p = String(pattern || "").trim();
  if (p.length > 1 && p.startsWith("/") && p.endsWith("/")) return "regex";
  if (p.toLowerCase().startsWith("kw:")) return "keyword";
  if (p.includes("://") || p.includes("/")) return "url";
  return "host";
}

function normalizeProfile(raw) {
  if (!raw || typeof raw !== "object") return null;
  const id = String(raw.id || "").trim();
  if (!id || id === "direct") return null; // direct 是内置的，不允许被覆盖
  const type = PROFILE_TYPES.has(String(raw.type)) ? String(raw.type) : "http";
  const out = { id, name: String(raw.name || id).slice(0, 60), type };
  if (raw.color) out.color = String(raw.color).slice(0, 24);
  if (type === "http" || type === "socks5") {
    out.host = String(raw.host || "").trim().slice(0, 200);
    out.port = Math.max(1, Math.min(65535, Math.round(Number(raw.port) || 0))) || 0;
    const u = raw.auth && String(raw.auth.username || "");
    const p = raw.auth && String(raw.auth.password || "");
    if (u || p) out.auth = { username: u || "", password: p || "" };
  } else if (type === "pac") {
    out.pacUrl = String(raw.pacUrl || "").trim().slice(0, 2000);
  } else if (type === "auto") {
    out.rules = Array.isArray(raw.rules) ? raw.rules.map(normalizeRule).filter(Boolean).slice(0, 500) : [];
    out.defaultProfileId = String(raw.defaultProfileId || "direct");
  }
  return out;
}

function normalizeConfig(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const profiles = Array.isArray(src.profiles) ? src.profiles.map(normalizeProfile).filter(Boolean).slice(0, 60) : [];
  const ids = new Set(profiles.map((p) => p.id));
  const current = String(src.currentProfileId || "direct");
  return { profiles, currentProfileId: ids.has(current) ? current : "direct" };
}

function allProfiles() {
  return [DIRECT_PROFILE, ...state.profiles];
}
function findProfile(id) {
  return allProfiles().find((p) => p.id === String(id || "")) || DIRECT_PROFILE;
}

// ── 规则表 → PAC ─────────────────────────────────────────────────────────────

/** 一个情景在 PAC 里怎么写。只有终端情景（direct/http/socks5）能直接落成一句 PAC 返回值；
 *  规则指向 auto/pac 时递归取它的默认值（带环路保护），不做嵌套展开 —— 那样规则语义会变得难猜。 */
function pacTargetOf(profileId, seen = new Set()) {
  const id = String(profileId || "direct");
  if (seen.has(id)) return "DIRECT"; // 环：直接兜底，别递归到栈溢出
  seen.add(id);
  const p = findProfile(id);
  if (p.type === "http") return p.host && p.port ? `PROXY ${p.host}:${p.port}` : "DIRECT";
  if (p.type === "socks5") return p.host && p.port ? `SOCKS5 ${p.host}:${p.port}` : "DIRECT";
  if (p.type === "auto") return pacTargetOf(p.defaultProfileId, seen);
  if (p.type === "pac") return "DIRECT"; // 外部 PAC 没法在这里内联，只能当直连
  return "DIRECT";
}

const jsStr = (s) => JSON.stringify(String(s));

/** 单条规则 → 一句 PAC 里的条件表达式。 */
function ruleCondition(rule) {
  const p = rule.pattern;
  if (rule.kind === "regex") {
    const body = p.slice(1, -1);
    // 正则原样嵌进去（PAC 引擎就是 JS）；写坏了只影响这一条，compile 时会先试着 new RegExp 验一下
    return `(function(){ try { return new RegExp(${jsStr(body)}).test(url); } catch (e) { return false; } })()`;
  }
  if (rule.kind === "keyword") {
    const kw = p.slice(3);
    return `url.indexOf(${jsStr(kw)}) !== -1`;
  }
  if (rule.kind === "url") return `shExpMatch(url, ${jsStr(p)})`;
  // host 通配：*.example.com 按 SwitchyOmega 的习惯**也匹配 example.com 本身**
  const bare = p.startsWith("*.") ? p.slice(2) : "";
  return bare ? `(shExpMatch(host, ${jsStr(p)}) || host === ${jsStr(bare)})` : `shExpMatch(host, ${jsStr(p)})`;
}

/** 把一个 auto 情景编译成 PAC 脚本。纯函数，好测（见 __test__）。 */
function compileAutoPac(profile) {
  const rules = Array.isArray(profile && profile.rules) ? profile.rules : [];
  const lines = [];
  for (const r of rules) {
    const rule = normalizeRule(r);
    if (!rule) continue;
    if (rule.kind === "regex") {
      try {
        new RegExp(rule.pattern.slice(1, -1));
      } catch (_e) {
        continue; // 正则写坏了就跳过这条，别让整张表哑掉
      }
    }
    lines.push(`  if (${ruleCondition(rule)}) return ${jsStr(pacTargetOf(rule.profileId))};`);
  }
  const fallback = pacTargetOf(profile && profile.defaultProfileId);
  return ["function FindProxyForURL(url, host) {", ...lines, `  return ${jsStr(fallback)};`, "}"].join("\n");
}

function pacDataUrl(pac) {
  return `data:application/x-ns-proxy-autoconfig;base64,${Buffer.from(pac, "utf8").toString("base64")}`;
}

// ── 下发 ─────────────────────────────────────────────────────────────────────

/** 情景 → setProxy 的参数。 */
function proxyConfigOf(profile) {
  const p = profile || DIRECT_PROFILE;
  if (p.type === "http" && p.host && p.port)
    return { config: { proxyRules: `http=${p.host}:${p.port};https=${p.host}:${p.port}`, proxyBypassRules: "<local>" }, pac: "" };
  if (p.type === "socks5" && p.host && p.port)
    // socks5:// 走的是**本地 DNS**（域名在本机解析后再连代理）。要远端解析得用 socks5h，
    // Chromium 的 proxyRules 不认那个写法 —— 需要远端 DNS 的场景请改用 auto/pac 里的 SOCKS5 返回值。
    return { config: { proxyRules: `socks5://${p.host}:${p.port}`, proxyBypassRules: "<local>" }, pac: "" };
  if (p.type === "pac" && p.pacUrl) return { config: { mode: "pac_script", pacScript: p.pacUrl }, pac: "" };
  if (p.type === "auto") {
    const pac = compileAutoPac(p);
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

/** 把当前情景应用到内建浏览器那条 session 上。算出来与上次一样就不重下。 */
async function applyCurrent({ force = false } = {}) {
  const ses = browserSession();
  if (!ses) return false;
  const profile = findProfile(state.currentProfileId);
  const { config, pac } = proxyConfigOf(profile);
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
// Chromium 遇到需要认证的代理会走 app 的 'login' 事件，authInfo.isProxy 为 true。
// 凭据从当前情景里取；没配就放手（弹不出输入框也总比无限重试强）。
function wireAuth() {
  if (wireAuth.wired) return;
  wireAuth.wired = true;
  try {
    app.on("login", (event, _wc, _details, authInfo, callback) => {
      if (!authInfo || !authInfo.isProxy) return;
      const p = findProfile(state.currentProfileId);
      const auth = p && p.auth;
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
    state = { profiles: [], currentProfileId: "direct" };
    buttonEnabled = false;
  }
}

function persist() {
  try {
    settings.writeWindowCloseSetting({ cobrowserProxy: state });
  } catch (_e) {}
}

function publicState() {
  return {
    profiles: allProfiles().map((p) => ({
      ...p,
      // 密码不出主进程：UI 只需要知道"配没配"
      auth: p.auth ? { username: p.auth.username, hasPassword: !!p.auth.password } : undefined,
      builtin: p.id === "direct",
    })),
    currentProfileId: state.currentProfileId,
    buttonEnabled,
  };
}

/** 功能区那颗按钮的显隐。落盘 + 广播（地址栏那一行要跟着出现/消失）。 */
function setButtonEnabled(v) {
  buttonEnabled = !!v;
  try {
    settings.writeWindowCloseSetting({ cobrowserProxyButton: buttonEnabled });
  } catch (_e) {}
  try {
    deps.onChange(publicState());
  } catch (_e) {}
  return buttonEnabled;
}

/** 启动时调一次：读盘 → 挂认证钩子 → 把上次那个情景应用回去（重启保持）。 */
function configure(options) {
  deps = { ...deps, ...(options || {}) };
  loadFromSettings();
  wireAuth();
  void applyCurrent({ force: true });
}

async function setCurrentProfile(id) {
  const next = findProfile(id).id;
  if (next !== state.currentProfileId) {
    state.currentProfileId = next;
    persist();
  }
  const ok = await applyCurrent({ force: true });
  try {
    deps.onChange(publicState());
  } catch (_e) {}
  return ok;
}

/** 设置页整表保存。保存后立刻重下当前情景（改的可能正是它）。 */
async function saveProfiles(rawProfiles, rawCurrent) {
  state = normalizeConfig({
    profiles: rawProfiles,
    currentProfileId: rawCurrent == null ? state.currentProfileId : rawCurrent,
  });
  persist();
  const ok = await applyCurrent({ force: true });
  try {
    deps.onChange(publicState());
  } catch (_e) {}
  return ok;
}

function registerIpcHandlers(ipcMain) {
  ipcMain.handle("cobrowserProxy:getState", () => publicState());
  ipcMain.handle("cobrowserProxy:setButtonEnabled", (_e, payload) => {
    setButtonEnabled(payload && payload.enabled);
    return { ok: true, state: publicState() };
  });
  ipcMain.handle("cobrowserProxy:setCurrent", async (_e, payload) => {
    const ok = await setCurrentProfile(payload && payload.profileId);
    return { ok, state: publicState() };
  });
  ipcMain.handle("cobrowserProxy:saveProfiles", async (_e, payload) => {
    const ok = await saveProfiles(payload && payload.profiles, payload && payload.currentProfileId);
    return { ok, state: publicState() };
  });
  /** 调试/展示用：这条 URL 现在会走哪儿（PAC 场景下尤其有用）。 */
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
  /** 当前生效的 PAC（auto 情景时给设置页做"预览编译结果"用）。 */
  ipcMain.handle("cobrowserProxy:currentPac", () => ({ pac: applied.pac || "" }));
}

module.exports = {
  configure,
  registerIpcHandlers,
  publicState,
  setCurrentProfile,
  setButtonEnabled,
  saveProfiles,
  // 纯函数，给单测用
  __test__: { compileAutoPac, normalizeConfig, normalizeProfile, normalizeRule, guessRuleKind, proxyConfigOf, pacTargetOf },
};

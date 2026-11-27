// 主进程与 renderer 共用的纯授权策略；不依赖 Electron、文件系统或用户设置。
// 当前可授权的 API；新增 API 只能加入此表，不能修改历史通配符快照。
const COBROWSER_WEB_API_SCOPES = Object.freeze(["showDocument", "insertReference"]);
const LEGACY_WEB_API_SCOPES = Object.freeze(["showDocument"]);
// 只能逐次确认、永不进授权表的 API：waitForTask 会给第三方后端签发凭据，不允许“总是允许”，
// 也不被“当前全部”覆盖。normalizeWebApiScopes 只收 COBROWSER_WEB_API_SCOPES，所以它天然存不进去。
const PER_REQUEST_WEB_API_SCOPES = Object.freeze(["waitForTask"]);
const WEB_API_GRANT_SCHEMA_VERSION = 2;

function normalizeWebApiOrigin(value) {
  const raw = String(value == null ? "" : value).trim();
  if (!raw || raw.includes("*")) return "";
  let u;
  try {
    u = new URL(raw);
  } catch (_e) {
    return "";
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return "";
  if (!u.hostname || u.username || u.password) return "";
  return u.origin;
}

function normalizeWebApiScopes(value) {
  const list = Array.isArray(value) ? value : typeof value === "string" ? [value] : [];
  const out = [];
  for (const item of list) {
    const s = String(item == null ? "" : item).trim();
    // 无论记录版本，旧客户端送来的 * 都只代表历史 API，绝不覆盖未来能力。
    const scopes = s === "*" ? LEGACY_WEB_API_SCOPES : [s];
    for (const scope of scopes) {
      if (COBROWSER_WEB_API_SCOPES.includes(scope) && !out.includes(scope)) out.push(scope);
    }
  }
  return out;
}

/** 归一化整份授权表：非法项静默丢掉、同 origin 合并、无 scope 的条目丢掉。 */
function normalizeWebApiGrants(value) {
  const list = Array.isArray(value) ? value : [];
  const byOrigin = new Map();
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    // 缺版本/版本 1 是旧记录；未知版本不猜授权含义。
    if (item.grantSchemaVersion != null && ![1, WEB_API_GRANT_SCHEMA_VERSION].includes(item.grantSchemaVersion)) continue;
    const origin = normalizeWebApiOrigin(item.origin);
    const scopes = normalizeWebApiScopes(item.scopes);
    if (!origin || scopes.length === 0) continue;
    const prev = byOrigin.get(origin);
    const at = Number.isFinite(Number(item.at)) ? Number(item.at) : 0;
    if (!prev) {
      byOrigin.set(origin, { origin, scopes, at, grantSchemaVersion: WEB_API_GRANT_SCHEMA_VERSION });
    } else {
      byOrigin.set(origin, { origin, scopes: normalizeWebApiScopes([...prev.scopes, ...scopes]), at: Math.max(prev.at, at), grantSchemaVersion: WEB_API_GRANT_SCHEMA_VERSION });
    }
  }
  return Array.from(byOrigin.values());
}

/** 只检查规范化后的显式 scope；直接传入旧记录也不扩大授权。 */
function webApiGranted(grants, origin, scope) {
  const o = normalizeWebApiOrigin(origin);
  if (!o) return false;
  const g = normalizeWebApiGrants(grants).find((x) => x.origin === o);
  if (!g) return false;
  return g.scopes.includes(String(scope || ""));
}

/** 新 UI 的“当前全部”在点击时展开；返回独立数组，不把通配符交给 IPC。 */
function webApiGrantSelection(selection) {
  return {
    grantSchemaVersion: WEB_API_GRANT_SCHEMA_VERSION,
    scopes: selection === "all-current" ? [...COBROWSER_WEB_API_SCOPES] : normalizeWebApiScopes(selection),
  };
}

module.exports = {
  COBROWSER_WEB_API_SCOPES,
  PER_REQUEST_WEB_API_SCOPES,
  WEB_API_GRANT_SCHEMA_VERSION,
  normalizeWebApiOrigin,
  normalizeWebApiScopes,
  normalizeWebApiGrants,
  webApiGranted,
  webApiGrantSelection,
};

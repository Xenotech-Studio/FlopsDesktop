/**
 * Pure, browser-free helpers for device-local CoBrowser management tabs.
 *
 * Security & multi-device isolation contract:
 * - Management tabs exist ONLY in local UI state on this device.
 * - They NEVER enter shared_tabs, legacy /windows records, or browserView's
 *   website `windows` registry, so peers and agents cannot observe or mutate them.
 * - Uses `flops://` internal URLs (no Chrome branding):
 *   - `flops://passwords` stays an independent device-local tab (separate from settings).
 *   - `flops://settings` is the browser settings root route; its subpages live under
 *     `flops://settings/<subpage>` (`proxy`, `data`, `history`, `permissions`, `security`, `devtools`).
 *   - Legacy top-level `flops://data`, `flops://history`, `flops://permissions` parse as
 *     aliases to the corresponding `flops://settings/<subpage>` routes.
 */

export const INTERNAL_TAB_KINDS = Object.freeze(["passwords", "settings"]);

export const SETTINGS_SUBPAGES = Object.freeze([
  "proxy",
  "data",
  "history",
  "permissions",
  "security",
  "devtools",
]);

export const SETTINGS_SUBPAGE_META = Object.freeze({
  "": Object.freeze({ subpage: "", title: "设置" }),
  proxy: Object.freeze({ subpage: "proxy", title: "设置 · 代理" }),
  data: Object.freeze({ subpage: "data", title: "浏览数据管理" }),
  history: Object.freeze({ subpage: "history", title: "浏览历史" }),
  permissions: Object.freeze({ subpage: "permissions", title: "网站权限" }),
  security: Object.freeze({ subpage: "security", title: "设置 · 安全上下文" }),
  devtools: Object.freeze({ subpage: "devtools", title: "设置 · 开发者工具" }),
});

export const INTERNAL_TAB_META = Object.freeze({
  passwords: Object.freeze({ kind: "passwords", id: "internal:passwords", url: "flops://passwords", title: "密码管理" }),
  settings: Object.freeze({ kind: "settings", id: "internal:settings", url: "flops://settings", title: "设置" }),
});

const LEGACY_SETTINGS_ALIASES = new Set(["data", "history", "permissions"]);

/** Extract a credential-free http(s) origin, or empty string. */
export function normalizeHttpOrigin(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  try {
    const u = new URL(raw);
    if (!/^https?:$/i.test(u.protocol) || u.username || u.password) return "";
    return u.origin;
  } catch {
    return "";
  }
}

/** Validate a credential-free http(s) URL safe to open in an ordinary tab. */
export function isSafeHttpUrl(value) {
  const raw = String(value || "").trim();
  if (!raw || raw.length > 8192) return false;
  try {
    const u = new URL(raw);
    return /^https?:$/i.test(u.protocol) && !u.username && !u.password;
  } catch {
    return false;
  }
}

/** Normalize a settings subpage identifier (`""` for settings root). */
export function normalizeSettingsSubpage(value) {
  const raw = String(value || "").trim().toLowerCase();
  if (!raw) return "";
  return SETTINGS_SUBPAGES.includes(raw) ? raw : null;
}

/** Normalize incoming tab spec (`kind` may be `"passwords"`, `"settings"`, or legacy alias). */
export function normalizeInternalTabSpec(spec = {}) {
  const rawKind = String(spec?.kind || "").trim().toLowerCase();
  if (rawKind === "passwords") {
    return {
      kind: "passwords",
      subpage: "",
      origin: "",
      hasOrigin: false,
      hasSubpage: false,
      hasTargetWindowId: Object.prototype.hasOwnProperty.call(spec, "targetWindowId"),
      targetWindowId: spec?.targetWindowId || null,
    };
  }
  if (LEGACY_SETTINGS_ALIASES.has(rawKind)) {
    const hasOrigin = rawKind === "data" && Object.prototype.hasOwnProperty.call(spec, "origin");
    return {
      kind: "settings",
      subpage: rawKind,
      origin: hasOrigin ? normalizeHttpOrigin(spec.origin) : "",
      hasOrigin,
      hasSubpage: true,
      hasTargetWindowId: false,
      targetWindowId: null,
    };
  }
  if (rawKind === "settings") {
    const hasSubpage = Object.prototype.hasOwnProperty.call(spec, "subpage");
    const subpage = hasSubpage ? normalizeSettingsSubpage(spec.subpage) : "";
    if (subpage === null) return null;
    const hasOrigin = subpage === "data" && Object.prototype.hasOwnProperty.call(spec, "origin");
    return {
      kind: "settings",
      subpage,
      origin: hasOrigin ? normalizeHttpOrigin(spec.origin) : "",
      hasOrigin,
      hasSubpage,
      hasTargetWindowId: false,
      targetWindowId: null,
    };
  }
  return null;
}

/** Title displayed on the browser tab chip for a given internal kind/subpage. */
export function internalTabTitle(kind, subpage = "") {
  if (kind === "passwords") return INTERNAL_TAB_META.passwords.title;
  if (kind === "settings") {
    const normalized = normalizeSettingsSubpage(subpage);
    return (normalized !== null && SETTINGS_SUBPAGE_META[normalized]?.title) || INTERNAL_TAB_META.settings.title;
  }
  return "";
}

/** Build the canonical `flops://` URL for an internal management tab. */
export function buildInternalTabUrl(kind, { subpage = "", origin = "" } = {}) {
  if (kind === "passwords") return INTERNAL_TAB_META.passwords.url;
  if (LEGACY_SETTINGS_ALIASES.has(kind)) {
    return buildInternalTabUrl("settings", { subpage: kind, origin });
  }
  if (kind !== "settings") return "";
  const normalized = normalizeSettingsSubpage(subpage);
  if (normalized === null) return "";
  const base = normalized ? `${INTERNAL_TAB_META.settings.url}/${normalized}` : INTERNAL_TAB_META.settings.url;
  if (normalized === "data") {
    const cleanOrigin = normalizeHttpOrigin(origin);
    return cleanOrigin ? `${base}?origin=${encodeURIComponent(cleanOrigin)}` : base;
  }
  return base;
}

/**
 * Parse a `flops://` internal management URL.
 * Returns `{ id, kind, subpage, origin, url, title }` or `null`.
 * Deliberately rejects `flops://newtab`, `chrome://*`, `flops://settings/passwords`, and unknown paths.
 */
export function parseInternalTabUrl(input) {
  const raw = String(input || "").trim();
  if (!raw || !/^flops:\/\//i.test(raw)) return null;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol.toLowerCase() !== "flops:") return null;
  if (parsed.username || parsed.password || parsed.port) return null;
  const host = String(parsed.hostname || "").toLowerCase();
  const pathname = String(parsed.pathname || "").replace(/\/+$/, "");

  if (host === "passwords") {
    if (pathname !== "") return null;
    return {
      id: INTERNAL_TAB_META.passwords.id,
      kind: "passwords",
      subpage: "",
      title: INTERNAL_TAB_META.passwords.title,
      origin: "",
      url: INTERNAL_TAB_META.passwords.url,
    };
  }

  if (LEGACY_SETTINGS_ALIASES.has(host)) {
    if (pathname !== "") return null;
    const origin = host === "data" ? normalizeHttpOrigin(parsed.searchParams.get("origin") || "") : "";
    return {
      id: INTERNAL_TAB_META.settings.id,
      kind: "settings",
      subpage: host,
      title: internalTabTitle("settings", host),
      origin,
      url: buildInternalTabUrl("settings", { subpage: host, origin }),
    };
  }

  if (host === "settings") {
    const segments = pathname ? pathname.replace(/^\/+/, "").split("/") : [];
    if (segments.length > 1) return null;
    const subpage = normalizeSettingsSubpage(segments[0] || "");
    if (subpage === null) return null;
    const origin = subpage === "data" ? normalizeHttpOrigin(parsed.searchParams.get("origin") || "") : "";
    return {
      id: INTERNAL_TAB_META.settings.id,
      kind: "settings",
      subpage,
      title: internalTabTitle("settings", subpage),
      origin,
      url: buildInternalTabUrl("settings", { subpage, origin }),
    };
  }

  return null;
}

export function isInternalTabUrl(input) {
  return parseInternalTabUrl(input) !== null;
}

/**
 * Open a local management tab or reuse the existing one of the same kind.
 * `passwords` and `settings` are distinct tab identities; settings subpages reuse
 * the single `internal:settings` tab while updating its subroute, URL, and title.
 * Returns `{ tabs, activeId, tab, reused }`.
 */
export function openOrReuseInternalTab(tabs, spec = {}) {
  const list = Array.isArray(tabs) ? tabs : [];
  const norm = normalizeInternalTabSpec(spec);
  if (!norm) return { tabs: list, activeId: null, tab: null, reused: false };
  const meta = INTERNAL_TAB_META[norm.kind];
  const existingIndex = list.findIndex((item) => item && item.kind === norm.kind);

  if (existingIndex >= 0) {
    const prev = list[existingIndex];
    const subpage =
      norm.kind === "settings"
        ? (norm.hasSubpage ? norm.subpage : (prev.subpage || ""))
        : "";
    const origin =
      norm.kind === "settings" && subpage === "data"
        ? (norm.hasOrigin ? norm.origin : (prev.subpage === "data" ? (prev.origin || "") : ""))
        : "";
    const targetWindowId =
      norm.kind === "passwords"
        ? (norm.hasTargetWindowId ? norm.targetWindowId : (prev.targetWindowId || null))
        : null;
    const updated = {
      ...prev,
      id: meta.id,
      kind: meta.kind,
      subpage,
      title: internalTabTitle(meta.kind, subpage),
      origin,
      targetWindowId,
      url: buildInternalTabUrl(meta.kind, { subpage, origin }),
      openRevision: (Number(prev.openRevision) || 0) + 1,
    };
    const nextTabs = list.map((item, idx) => (idx === existingIndex ? updated : item));
    return { tabs: nextTabs, activeId: updated.id, tab: updated, reused: true };
  }

  const subpage = norm.kind === "settings" ? norm.subpage : "";
  const origin = norm.kind === "settings" && subpage === "data" ? norm.origin : "";
  const created = {
    id: meta.id,
    kind: meta.kind,
    subpage,
    title: internalTabTitle(meta.kind, subpage),
    origin,
    targetWindowId: norm.kind === "passwords" && norm.hasTargetWindowId ? norm.targetWindowId : null,
    url: buildInternalTabUrl(meta.kind, { subpage, origin }),
    openRevision: 1,
  };
  return { tabs: [...list, created], activeId: created.id, tab: created, reused: false };
}

/**
 * Close a local management tab by id.
 * If closing the active tab, falls back to its left-neighbor internal tab (if any),
 * or `null` so the caller returns focus to the website tab rail.
 */
export function closeInternalTab(tabs, activeId, closingId) {
  const list = Array.isArray(tabs) ? tabs : [];
  const idx = list.findIndex((item) => item && item.id === closingId);
  if (idx < 0) return { tabs: list, nextActiveId: activeId || null, closedActive: false };
  const nextTabs = list.filter((item) => item && item.id !== closingId);
  if (activeId !== closingId) {
    return { tabs: nextTabs, nextActiveId: activeId || null, closedActive: false };
  }
  const left = idx > 0 ? nextTabs[idx - 1] : null;
  return { tabs: nextTabs, nextActiveId: left ? left.id : null, closedActive: true };
}

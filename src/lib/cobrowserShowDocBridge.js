/**
 * Lightweight main-renderer bridge for CoBrowser webpage -> conversation APIs
 * (selection-quote ref builder & per-conversation showDocument host registry).
 *
 * Keeps `conversationId` scoping strictly explicit so aux-window requests
 * always route to the webpage's original `ownerConversationId` without
 * cross-contaminating whichever conversation happens to be active in main.
 */

const showDocHostsByConv = new Map();

function cleanConvKey(cid) {
  return String(cid == null ? "" : cid).trim();
}

export function registerCobrowserShowDocHost(conversationId, host) {
  const key = cleanConvKey(conversationId);
  if (!key || !host) return () => {};
  let set = showDocHostsByConv.get(key);
  if (!set) {
    set = new Set();
    showDocHostsByConv.set(key, set);
  }
  set.add(host);
  return () => {
    const cur = showDocHostsByConv.get(key);
    if (!cur) return;
    cur.delete(host);
    if (cur.size === 0) {
      showDocHostsByConv.delete(key);
    }
  };
}

export function getCobrowserShowDocHost(conversationId) {
  const key = cleanConvKey(conversationId);
  if (!key) return null;
  const set = showDocHostsByConv.get(key);
  if (!set || set.size === 0) return null;
  let fallback = null;
  for (const host of set) {
    fallback = host;
    try {
      if (typeof host.isActive === "function" && host.isActive()) {
        return host;
      }
    } catch (_e) {}
  }
  return fallback;
}

/**
 * Resolve a webpage `showDocument` path on `deviceId` against `roots` for that device.
 * Used at conversation level (`ChatConversationPanel`) so `showDocument` works identically
 * even when `CobrowserPane` is unmounted (S4 / 2nd consecutive call after switching to Cocoder).
 */
export async function resolveCobrowserShowDocPath({
  deviceId,
  localDeviceId = "",
  conversationId = "",
  path: targetPath,
  roots = [],
  browser = null,
  session = null,
  fetchImpl = typeof fetch === "function" ? fetch : null,
  statFile = null,
  isPathWithinRoot = null,
} = {}) {
  const dev = String(deviceId || "").trim();
  const p = String(targetPath || "").trim();
  if (!dev || !p) return { ok: false, exists: false, kind: null, realPath: p, matchedRoot: null, openPath: "" };
  const devRoots = (Array.isArray(roots) ? roots : [])
    .filter((r) => r && r.deviceId === dev && r.path)
    .map((r) => String(r.path));
  const localDev = String(localDeviceId || "").trim();
  if (dev === localDev && browser && typeof browser.command === "function") {
    try {
      const res = await browser.command("showdoc.resolve", { path: p, roots: devRoots }, conversationId);
      const r = res && res.ok !== false && res.result && typeof res.result === "object" ? res.result : res;
      if (r && r.ok !== false && typeof r.exists === "boolean") return r;
    } catch (_e) {}
  } else if (dev !== localDev && session && session.server_base_url && typeof fetchImpl === "function") {
    const base = String(session.server_base_url || "").replace(/\/+$/, "");
    const tok = String(session.access_token || "").trim();
    if (base) {
      try {
        const resp = await fetchImpl(`${base}/api/cobrowser/exec`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(tok ? { Authorization: `Bearer ${tok}` } : {}),
          },
          body: JSON.stringify({
            device_id: dev,
            conversation_id: conversationId,
            command: "showdoc.resolve",
            args: { path: p, roots: devRoots },
          }),
        });
        if (resp && resp.ok) {
          const res = await resp.json();
          const r = res && res.ok !== false && res.result && typeof res.result === "object" ? res.result : res;
          if (r && r.ok !== false && typeof r.exists === "boolean") return r;
        }
      } catch (_e) {}
    }
  }
  let exists = false;
  let kind = null;
  if (typeof statFile === "function") {
    try {
      await statFile({ deviceId: dev, path: p });
      exists = true;
      kind = "file";
    } catch (e) {
      const msg = String((e && e.message) || e || "");
      if (/not a file/i.test(msg)) {
        exists = true;
        kind = "dir";
      }
    }
  }
  const matched = typeof isPathWithinRoot === "function"
    ? devRoots.find((rp) => isPathWithinRoot(p, rp)) || null
    : null;
  return {
    ok: true,
    exists,
    kind,
    realPath: p,
    matchedRoot: matched ? { path: matched, realPath: matched } : null,
    openPath: matched ? p : "",
    degraded: true,
  };
}

export function buildSelectionQuoteRef(payload, formatTitle = (s) => s) {
  if (!payload || typeof payload !== "object") return null;
  const wid = String(payload.window_id || "").trim();
  const exact = String(payload.exact || "").trim();
  if (!wid || !exact) return null;
  const a = payload.anchors && typeof payload.anchors === "object" ? payload.anchors : {};
  const capturedAt = Number(payload.captured_at) || Math.floor(Date.now() / 1000);
  const pageTitle = String(payload.title || "").trim();
  const snippet = exact.replace(/\s+/g, " ").trim();
  const title = snippet.length > 40 ? `${snippet.slice(0, 40)}…` : snippet || pageTitle || "网页选区";
  return {
    key: `browser_tab_selection:${wid}:${capturedAt}`,
    kind: "browser_tab_selection",
    title,
    mention_text: `@${formatTitle(title)}`,
    content_md: exact,
    char_count: exact.length,
    captured_at: capturedAt,
    source: {
      window_id: wid,
      executor_id: String(payload.executor_id || ""),
      url: String(payload.url || ""),
      title: pageTitle,
      captured_at: capturedAt,
      text_quote: {
        exact,
        prefix: String(a.prefix || ""),
        suffix: String(a.suffix || ""),
      },
      selector: String(a.selector || ""),
      text_position:
        a.text_position && typeof a.text_position === "object"
          ? { start: Number(a.text_position.start) || 0, end: Number(a.text_position.end) || 0 }
          : null,
      scroll_ratio: Number(a.scroll_ratio) || 0,
    },
  };
}

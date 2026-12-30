/**
 * Lightweight main-renderer bridge for CoBrowser webpage -> conversation APIs
 * (selection-quote ref builder & per-conversation showDocument host registry).
 *
 * Keeps `conversationId` scoping strictly explicit so aux-window requests
 * always route to the webpage's original `ownerConversationId` without
 * cross-contaminating whichever conversation happens to be active in main.
 */

const showDocHostsByConv = new Map();
const composerDraftHosts = new Set();
const latestFlushedDraftByConv = new Map(); // cid -> { value, updatedAt }

function cleanConvKey(cid) {
  return String(cid == null ? "" : cid).trim();
}

export function registerComposerDraftHost(host) {
  if (!host || typeof host !== "object") return () => {};
  composerDraftHosts.add(host);
  return () => {
    composerDraftHosts.delete(host);
  };
}

export function recordFlushedComposerDraft({
  conversationId,
  value,
  updatedAt,
  sourceInstance = null,
} = {}) {
  const key = cleanConvKey(conversationId);
  const stamp = Number(updatedAt) || 0;
  if (!key || stamp <= 0) return;
  const prev = latestFlushedDraftByConv.get(key);
  if (prev && stamp < prev.updatedAt) return;
  latestFlushedDraftByConv.set(key, { value: value ?? null, updatedAt: stamp });
  for (const host of composerDraftHosts) {
    if (!host || (sourceInstance && host.token === sourceInstance)) continue;
    try {
      if (cleanConvKey(host.getConversationId?.()) === key) {
        host.syncFromPeer?.({ value: value ?? null, updatedAt: stamp });
      }
    } catch (_e) {}
  }
}

export function getLatestFlushedComposerDraft(conversationId) {
  const key = cleanConvKey(conversationId);
  if (!key) return null;
  return latestFlushedDraftByConv.get(key) || null;
}

export async function flushAllPendingComposerDrafts() {
  const tasks = [];
  for (const host of Array.from(composerDraftHosts)) {
    if (!host || typeof host.flush !== "function") continue;
    try {
      const p = host.flush();
      if (p && typeof p.then === "function") tasks.push(p);
    } catch (_e) {}
  }
  if (tasks.length > 0) {
    await Promise.allSettled(tasks);
  }
}

function isEditableDomElement(el) {
  if (!el || typeof el !== "object") return false;
  const tag = String(el.tagName || "").toUpperCase();
  if (tag === "TEXTAREA" || tag === "SELECT") return true;
  if (tag === "INPUT") {
    const t = String(el.type || "text").toLowerCase();
    return !["button", "submit", "reset", "checkbox", "radio", "file", "range", "color"].includes(t);
  }
  if (el.isContentEditable) return true;
  try {
    if (typeof el.getAttribute === "function" && el.getAttribute("contenteditable") === "true") return true;
    if (typeof el.closest === "function" && el.closest('[contenteditable="true"]')) return true;
  } catch (_e) {}
  return false;
}

/**
 * Returns true if the user is actively typing or IME-composing inside the main window right now.
 * Used to prevent unconfirmed permanent-grant webpage scripts from yanking focus/unmounting
 * ProjectChatDock mid-keystroke without altering permanent grant semantics when idle or visible.
 */
export function isUserActivelyEditingInMain() {
  for (const host of composerDraftHosts) {
    try {
      if (host?.isComposing?.()) return true;
    } catch (_e) {}
  }
  if (typeof document === "undefined") return false;
  let focused = false;
  try {
    focused = typeof document.hasFocus === "function" ? Boolean(document.hasFocus()) : false;
  } catch (_e) {}
  if (!focused) return false;
  return isEditableDomElement(document.activeElement);
}

export function resetComposerDraftCoordinatorForTests() {
  latestFlushedDraftByConv.clear();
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

export function isShowDocHostVisibleAndInteractive(host) {
  if (!host) return false;
  try {
    if (typeof host.isVisibleAndInteractive === "function") {
      return Boolean(host.isVisibleAndInteractive());
    }
    if (typeof host.isActive === "function") {
      return Boolean(host.isActive());
    }
  } catch (_e) {}
  return false;
}

export function getCobrowserShowDocHost(conversationId) {
  const key = cleanConvKey(conversationId);
  if (!key) return null;
  const set = showDocHostsByConv.get(key);
  if (!set || set.size === 0) return null;
  let fallback = null;
  for (const host of set) {
    fallback = host;
    if (isShowDocHostVisibleAndInteractive(host)) {
      return host;
    }
  }
  return fallback;
}

function pickShowDocDeviceId(host, req) {
  const knownDevices = new Set((host?.getDevices?.() || []).map((d) => d?.deviceId).filter(Boolean));
  const localDev = String(host?.getLocalDeviceId?.() || "").trim();
  const reqDev = String(req?.deviceId || "").trim();
  return reqDev && (knownDevices.has(reqDev) || reqDev === localDev) ? reqDev : localDev;
}

/**
 * Pure read-only prepare handler for aux-window `showDocument` (runs BEFORE user approval).
 * NEVER navigates, opens tabs, clears workspaces/overlays, or steals focus.
 */
export async function handleAuxPrepareShowDocument({
  payload,
  canRevealConversation = null,
} = {}) {
  const cid = cleanConvKey(payload?.conversationId);
  const req = payload?.req;
  if (!cid || cid === "__global__" || !req?.path) {
    return { ok: false, hostAvailable: false, hostActive: false, canReveal: false };
  }
  const canReveal = Boolean(
    typeof canRevealConversation === "function" ? canRevealConversation(cid) : canRevealConversation,
  );
  const host = getCobrowserShowDocHost(cid);
  const hostVisible = isShowDocHostVisibleAndInteractive(host);
  if (!host || typeof host.resolvePath !== "function") {
    return { ok: true, hostAvailable: false, hostActive: false, canReveal };
  }
  try {
    const dev = pickShowDocDeviceId(host, req);
    const resolved = await host.resolvePath(dev, req.path);
    const stillVisible = isShowDocHostVisibleAndInteractive(getCobrowserShowDocHost(cid) || host);
    return {
      ok: true,
      hostAvailable: true,
      hostActive: stillVisible,
      canReveal,
      deviceId: dev,
      resolved,
    };
  } catch (_e) {
    return { ok: false, hostAvailable: true, hostActive: hostVisible, canReveal };
  }
}

/**
 * Delivery handler for user-approved (or explicitly site-granted) aux-window `showDocument`.
 *
 * Guarantees (D1 + D2):
 *  1. If the target conversation's real left-pane `ChatTab` host is currently hidden/unmounted
 *     (e.g., user is on Project page / ProjectChatDock / Docs / Settings / Standalone Browser /
 *     overlay / another conversation, or conversation is dock-only), attempts `revealConversation(cid)`
 *     to bring the target conversation into the real visible `ChatTab` without stealing OS focus.
 *  2. Strictly verifies AFTER reveal AND AFTER async `resolvePath` that a real left-pane host is
 *     mounted AND `isVisibleAndInteractive() === true`.
 *  3. If the host cannot become genuinely visible & interactive, returns failure truthfully
 *     (`conversation-inactive` / `unavailable`) for BOTH in-root and out-of-root paths —
 *     NEVER silently succeeds on a hidden panel, NEVER mutates background layout, and NEVER
 *     strands `CocoderAddRootModal` inside a `display: none; inert` subtree.
 */
export async function handleAuxDeliverShowDocument({
  payload,
  revealConversation = null,
  waitForVisibleHostMs = 1500,
  pollIntervalMs = 20,
} = {}) {
  const cid = cleanConvKey(payload?.conversationId);
  const req = payload?.req;
  if (!cid || cid === "__global__" || !req?.path) {
    return { success: false, reason: "unavailable" };
  }

  let host = getCobrowserShowDocHost(cid);
  let visible = isShowDocHostVisibleAndInteractive(host);

  if ((!host || !visible) && typeof revealConversation === "function") {
    // Permanent-grant scripts (`autoGranted`) must NEVER silently yank the user away from an
    // active typing/IME session in the main window (e.g. typing inside ProjectChatDock or another
    // conversation). When the user is not actively typing in main (e.g. focused in the aux window
    // clicking on the webpage, or explicitly clicked "打开" on the confirmation card), flush & await
    // every pending debounced composer draft BEFORE switching/unmounting so zero input is lost.
    const isUnconfirmedAutoGrant =
      payload?.autoGranted === true || (payload?.autoGranted === undefined && payload?.expose === true);
    if (isUnconfirmedAutoGrant && isUserActivelyEditingInMain()) {
      return { success: false, reason: "conversation-inactive" };
    }
    await flushAllPendingComposerDrafts();

    let revealAllowed = true;
    try {
      const res = await revealConversation(cid);
      if (res === false) revealAllowed = false;
    } catch (_e) {
      revealAllowed = false;
    }
    if (revealAllowed) {
      const deadline = Date.now() + Math.max(50, Number(waitForVisibleHostMs) || 1500);
      const stepMs = Math.max(5, Number(pollIntervalMs) || 20);
      while (Date.now() < deadline) {
        host = getCobrowserShowDocHost(cid);
        if (host && typeof host.isDeleted === "function" && host.isDeleted()) {
          return { success: false, reason: "unavailable" };
        }
        visible = isShowDocHostVisibleAndInteractive(host);
        const hydrated = !host || typeof host.isHydrated !== "function" || host.isHydrated();
        if (host && visible && hydrated) break;
        await new Promise((r) => setTimeout(r, stepMs));
      }
      host = getCobrowserShowDocHost(cid);
      visible = isShowDocHostVisibleAndInteractive(host);
    }
  }

  if (!host || typeof host.onShowDocument !== "function") {
    return { success: false, reason: "unavailable" };
  }
  if (typeof host.isDeleted === "function" && host.isDeleted()) {
    return { success: false, reason: "unavailable" };
  }
  if (!visible) {
    return { success: false, reason: "conversation-inactive" };
  }

  try {
    const dev = pickShowDocDeviceId(host, req);
    const resolved = await host.resolvePath?.(dev, req.path);
    if (!resolved || !resolved.exists) {
      return { success: false, reason: "not-found" };
    }
    if (resolved.kind !== "file" && resolved.kind !== "dir") {
      return { success: false, reason: "unsupported-kind" };
    }
    const liveHost = getCobrowserShowDocHost(cid) || host;
    if (!isShowDocHostVisibleAndInteractive(liveHost)) {
      return { success: false, reason: "conversation-inactive" };
    }
    const inRoots = Boolean(resolved.matchedRoot);
    const p = (inRoots ? resolved.openPath : "") || resolved.realPath || req.path;
    const lastSlash = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
    const suggestDir = resolved.kind === "dir" ? p : lastSlash > 0 ? p.slice(0, lastSlash) : p;
    const out = await liveHost.onShowDocument({
      deviceId: dev,
      path: p,
      realPath: resolved.realPath || "",
      kind: resolved.kind,
      selection: req.selection || null,
      origin: req.origin,
      inRoots,
      suggestDir,
    });
    return {
      success: Boolean(out?.success),
      reason: out?.reason || (out?.success ? "opened" : "declined"),
      kind: out?.kind || resolved.kind,
    };
  } catch (_e) {
    return { success: false, reason: "error" };
  }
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

/**
 * App-wide coordinator for CoBrowser management tab requests (`cobrowserManagement:open`:
 * passwords, settings, history, permissions, site data, proxy).
 *
 * Solves the routing gap when an auxiliary window triggers a management tab while:
 *  - main window's CoBrowser was locally collapsed (last tab moved to aux),
 *  - main window is currently in another collaborative editor (CoWriter/CoCoder/CoPlanner/default),
 *  - main window is viewing a different conversation or a non-chat page (Settings/Docs/Project),
 *  - the target conversation is cold-mounting (waits for bootLoading to finish instead of rejecting),
 *  - a disableLeftPane ProjectChatDock panel is mounted for the same conversation (never overrides hosts),
 *  - or main window is temporarily blocked/unauthenticated (explicit failure feedback, never silent drop).
 *
 * Never closes existing collaborative editors or webpages, and never bypasses session/permission checks.
 */

const panelHosts = new Map(); // conversationId -> Set<{ revealForManagementTab }>
const paneConsumers = new Map(); // conversationId -> (spec) => void
const pendingByConv = new Map(); // conversationId -> Array<{ spec, ack, settled, timer }>
const recentRequestIds = new Map(); // requestId -> timestamp

let topLevelRouterCount = 0;

function normalizeSpec(payload) {
  if (!payload || typeof payload !== "object" || !payload.kind) return null;
  const kind = String(payload.kind || "").trim().toLowerCase();
  if (kind !== "passwords" && kind !== "settings") return null;
  const conversationId = String(payload.conversationId || "").trim();
  const requestId = String(payload.requestId || "").trim();
  return {
    conversationId,
    requestId,
    kind,
    ...(Object.prototype.hasOwnProperty.call(payload, "subpage") ? { subpage: String(payload.subpage || "") } : {}),
    ...(Object.prototype.hasOwnProperty.call(payload, "origin") ? { origin: String(payload.origin || "") } : {}),
    ...(kind === "passwords" ? { targetWindowId: payload.targetWindowId || null } : {}),
  };
}

function pruneRecentRequests(now) {
  for (const [id, ts] of recentRequestIds) {
    if (now - ts > 15000) recentRequestIds.delete(id);
  }
}

function settlePending(entry, result) {
  if (!entry || entry.settled) return;
  entry.settled = true;
  if (entry.timer) {
    clearTimeout(entry.timer);
    entry.timer = null;
  }
  try {
    entry.ack?.(result);
  } catch (_e) {}
}

function getLatestHost(cid) {
  const set = panelHosts.get(cid);
  if (!set || set.size === 0) return null;
  let last = null;
  for (const h of set) last = h;
  return last;
}

function drainPendingForConversation(conversationId) {
  const cid = String(conversationId || "").trim();
  const consumer = paneConsumers.get(cid);
  const queue = pendingByConv.get(cid);
  if (!consumer || !queue || queue.length === 0) return;
  const remaining = [];
  for (const entry of queue) {
    if (entry.settled) continue;
    if (entry.deferred) {
      remaining.push(entry);
      continue;
    }
    try {
      consumer(entry.spec);
      settlePending(entry, { ok: true });
    } catch (err) {
      settlePending(entry, {
        ok: false,
        reason: "open_failed",
        userMessage: `打开管理页失败：${err?.message || "未知错误"}`,
      });
    }
  }
  if (remaining.length > 0) pendingByConv.set(cid, remaining);
  else pendingByConv.delete(cid);
}

function notifyHostForPending(conversationId) {
  const cid = String(conversationId || "").trim();
  const host = getLatestHost(cid);
  const queue = pendingByConv.get(cid);
  if (!host || !queue || queue.length === 0) return;
  const remaining = [];
  for (const entry of queue) {
    if (entry.settled) continue;
    let res = { ok: true };
    try {
      res = host.revealForManagementTab?.(entry.spec) || { ok: true };
    } catch (err) {
      res = {
        ok: false,
        reason: "reveal_error",
        userMessage: `无法打开管理页：${err?.message || "主窗口视图切换失败"}`,
      };
    }
    if (res && res.ok === false) {
      settlePending(entry, {
        ok: false,
        reason: res.reason || "host_rejected",
        userMessage: res.userMessage || "当前对话无法打开浏览器管理页。",
      });
    } else if (res && res.deferred) {
      entry.deferred = true;
      remaining.push(entry);
    } else {
      entry.deferred = false;
      remaining.push(entry);
    }
  }
  if (remaining.length > 0) {
    pendingByConv.set(cid, remaining);
    drainPendingForConversation(cid);
  } else {
    pendingByConv.delete(cid);
  }
}

export function registerTopLevelManagementRouter() {
  topLevelRouterCount += 1;
  return () => {
    topLevelRouterCount = Math.max(0, topLevelRouterCount - 1);
  };
}

export function hasTopLevelManagementRouter() {
  return topLevelRouterCount > 0;
}

export function hasRegisteredManagementHost(conversationId) {
  const set = panelHosts.get(String(conversationId || "").trim());
  return Boolean(set && set.size > 0);
}

export function registerCobrowserManagementHost(conversationId, host) {
  const cid = String(conversationId || "").trim();
  if (!cid || !host || typeof host.revealForManagementTab !== "function") return () => {};
  let set = panelHosts.get(cid);
  if (!set) {
    set = new Set();
    panelHosts.set(cid, set);
  }
  set.add(host);
  notifyHostForPending(cid);
  return () => {
    const cur = panelHosts.get(cid);
    if (!cur) return;
    cur.delete(host);
    if (cur.size === 0) panelHosts.delete(cid);
  };
}

/**
 * Called by an already-registered ChatConversationPanel when its readiness changes
 * (e.g. cold-mount `bootLoading` finishes `true -> false`, or `conversationDeleted` updates)
 * so any deferred management-tab requests are immediately re-evaluated without mis-rejecting.
 */
export function notifyCobrowserManagementHostReady(conversationId) {
  const cid = String(conversationId || "").trim();
  if (!cid) return;
  notifyHostForPending(cid);
}

export function registerCobrowserManagementPane(conversationId, consumer) {
  const cid = String(conversationId || "").trim();
  if (!cid || typeof consumer !== "function") return () => {};
  paneConsumers.set(cid, consumer);
  drainPendingForConversation(cid);
  return () => {
    if (paneConsumers.get(cid) === consumer) paneConsumers.delete(cid);
  };
}

export function dispatchCobrowserManagementOpen(
  payload,
  { canRevealConversation = null, revealConversation = null, sendAck = null, timeoutMs = 4500 } = {},
) {
  const spec = normalizeSpec(payload);
  if (!spec) {
    sendAck?.({ requestId: String(payload?.requestId || ""), ok: false, reason: "invalid_payload", userMessage: "无效的管理页请求。" });
    return { ok: false, reason: "invalid_payload" };
  }

  const now = Date.now();
  pruneRecentRequests(now);
  if (spec.requestId) {
    if (recentRequestIds.has(spec.requestId)) {
      return { ok: true, deduplicated: true };
    }
    recentRequestIds.set(spec.requestId, now);
  }

  let ackSent = false;
  const ack = (result) => {
    if (ackSent) return;
    ackSent = true;
    try {
      sendAck?.({
        requestId: spec.requestId,
        conversationId: spec.conversationId,
        ...(result && typeof result === "object" ? result : { ok: Boolean(result) }),
      });
    } catch (_e) {}
  };

  const cid = spec.conversationId;
  if (!cid || cid === "__global__") {
    if (cid && paneConsumers.has(cid)) {
      try {
        paneConsumers.get(cid)(spec);
        ack({ ok: true });
        return { ok: true };
      } catch (err) {
        const fail = { ok: false, reason: "open_failed", userMessage: `打开管理页失败：${err?.message || "未知错误"}` };
        ack(fail);
        return fail;
      }
    }
    const fail = {
      ok: false,
      reason: "standalone_unsupported",
      userMessage: "独立浏览器窗口暂不支持打开该管理页，请切回普通对话后重试。",
    };
    ack(fail);
    return fail;
  }

  if (typeof canRevealConversation === "function" && !canRevealConversation(cid)) {
    const fail = {
      ok: false,
      reason: "main_blocked",
      userMessage: "主窗口当前有未完成的操作或会话未就绪，无法安全切换打开管理页。",
    };
    ack(fail);
    return fail;
  }

  if (typeof revealConversation === "function") {
    const revealed = revealConversation(cid);
    if (revealed === false) {
      const fail = {
        ok: false,
        reason: "conversation_unavailable",
        userMessage: "主窗口无法切换至该对话，请先在主窗口打开对应对话后重试。",
      };
      ack(fail);
      return fail;
    }
  }

  let deferred = false;
  const host = getLatestHost(cid);
  if (host) {
    let revealRes = { ok: true };
    try {
      revealRes = host.revealForManagementTab(spec) || { ok: true };
    } catch (err) {
      revealRes = {
        ok: false,
        reason: "reveal_error",
        userMessage: `无法打开管理页：${err?.message || "主窗口视图切换失败"}`,
      };
    }
    if (revealRes && revealRes.ok === false) {
      const fail = {
        ok: false,
        reason: revealRes.reason || "host_rejected",
        userMessage: revealRes.userMessage || "当前对话无法打开浏览器管理页。",
      };
      ack(fail);
      return fail;
    }
    if (revealRes && revealRes.deferred) {
      deferred = true;
    }
  }

  if (!deferred && paneConsumers.has(cid)) {
    try {
      paneConsumers.get(cid)(spec);
      ack({ ok: true });
      return { ok: true };
    } catch (err) {
      const fail = { ok: false, reason: "open_failed", userMessage: `打开管理页失败：${err?.message || "未知错误"}` };
      ack(fail);
      return fail;
    }
  }

  const entry = { spec, ack, settled: false, deferred, timer: null };
  entry.timer = setTimeout(() => {
    const q = pendingByConv.get(cid);
    if (q) {
      const next = q.filter((item) => item !== entry);
      if (next.length > 0) pendingByConv.set(cid, next);
      else pendingByConv.delete(cid);
    }
    settlePending(entry, {
      ok: false,
      reason: entry.deferred ? "conversation_load_timeout" : "pane_mount_timeout",
      userMessage: entry.deferred
        ? "目标对话加载超时，未能及时打开管理页，请切到主窗口重试。"
        : "目标对话的浏览器管理页未能及时就绪，请切到主窗口重试。",
    });
  }, Math.max(500, Number(timeoutMs) || 4500));
  entry.timer?.unref?.();

  const existing = pendingByConv.get(cid) || [];
  existing.push(entry);
  pendingByConv.set(cid, existing);
  return { ok: true, pending: true, ...(deferred ? { deferred: true } : {}) };
}

export function resetCobrowserManagementRouterForTests() {
  for (const queue of pendingByConv.values()) {
    for (const entry of queue) {
      if (entry.timer) clearTimeout(entry.timer);
    }
  }
  panelHosts.clear();
  paneConsumers.clear();
  pendingByConv.clear();
  recentRequestIds.clear();
  topLevelRouterCount = 0;
}

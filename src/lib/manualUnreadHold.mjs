/**
 * 手动标未读在「当前正打开会话」上的保护态纯逻辑（Desktop index.js 与单测共用）。
 *
 * 目标：
 *  - 用户在当前活跃会话手动标未读（或别端手动标未读推送到本端当前活跃会话）时，
 *    暂缓「当前打开会话即已读」的自动清除，并在活跃 tab 上允许展示未读绿勾；
 *  - 一旦用户切离该会话、重新点击该 tab、该会话起新 run 或服务端广播 unread=false，
 *    保护态即释放，下次再进入该会话时恢复正常的自动清未读语义。
 */

export function setHold(prev, id) {
  const key = String(id || "").trim();
  if (!key || prev[key] === true) return prev;
  return { ...prev, [key]: true };
}

export function clearHold(prev, id) {
  const key = String(id || "").trim();
  if (!key || !(key in prev)) return prev;
  const { [key]: _removed, ...rest } = prev;
  return rest;
}

export function applyInboxUnreadToHold(prevHold, event, activeConversationId, chatVisible = true) {
  const id = String(event?.conversation_id || "").trim();
  if (!id) return prevHold;
  if (!event?.unread) {
    return clearHold(prevHold, id);
  }
  const activeId = String(activeConversationId || "").trim();
  if (chatVisible && event?.reason === "manual" && activeId && id === activeId) {
    return setHold(prevHold, id);
  }
  return prevHold;
}

export function applyInboxSnapshotToHold(
  prevHold,
  unreadSnapshot,
  manualUnreadSnapshot = null,
  activeConversationId = "",
  chatVisible = true,
) {
  const prev = prevHold && typeof prevHold === "object" ? prevHold : {};
  const snap = unreadSnapshot && typeof unreadSnapshot === "object" ? unreadSnapshot : {};
  const manualSnap =
    manualUnreadSnapshot && typeof manualUnreadSnapshot === "object" ? manualUnreadSnapshot : null;
  const activeId = String(activeConversationId || "").trim();
  const next = {};
  let changed = false;

  for (const id of Object.keys(prev)) {
    if (snap[id] === true) {
      next[id] = true;
    } else {
      changed = true;
    }
  }
  // 断线重连/冷启动收到 inbox_snapshot：若当前正可见的活跃会话在服务端被标记为手动未读，
  // 恢复保护态，避免随后「活动会话即已读」effect 立即把它自动洗回已读。
  if (chatVisible && activeId && snap[activeId] === true && manualSnap?.[activeId] === true) {
    if (next[activeId] !== true) {
      next[activeId] = true;
      changed = true;
    }
  }
  return changed ? next : prev;
}

export function shouldAutoClearActiveUnread(
  activeConversationId,
  unreadById,
  holdById,
  chatVisible = true,
) {
  if (!chatVisible) return false;
  const id = String(activeConversationId || "").trim();
  if (!id) return false;
  if (!unreadById?.[id]) return false;
  if (holdById?.[id]) return false;
  return true;
}

export function shouldShowTabUnread({
  tabId,
  activeConversationId,
  tabStreaming,
  tabHasTasks,
  unreadById,
  holdById,
}) {
  if (tabStreaming || tabHasTasks) return false;
  if (!unreadById?.[tabId]) return false;
  return tabId !== activeConversationId || Boolean(holdById?.[tabId]);
}

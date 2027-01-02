"use strict";

/**
 * Pure state machine for VS Code-style Auxiliary Workspace Windows.
 *
 * Architectural invariants:
 * 1. Logical conversation ownership (`ownerConversationId`) is NEVER mutated by
 *    detaching, moving between windows, switching active conversation, or
 *    reclaiming back to main. Only physical placement (`hostWindowId`) changes.
 * 2. Layer-1 active conversation (`activeConversationId`) is bidirectionally
 *    synced across main and all auxiliary windows with monotonic `seq` +
 *    `sourceWindowId` anti-loop. Passive sync targets NEVER steal OS focus and
 *    NEVER prematurely clear unread state.
 * 3. Layer-2 inner selection (`activeItemByConv`) is strictly independent per
 *    `(hostWindowId, conversationId)` so main and auxiliary windows can view
 *    different inner tabs of the same conversation without fighting each other
 *    or corrupting cross-device/server layouts.
 * 4. Single-conversation auxiliary windows suppress the Layer-1 conversation
 *    tab row (`showConversationBar === false`). Multi-conversation auxiliary
 *    windows show only the conversations that hold items in that window.
 *
 * User-decided & safe default behaviors:
 * - Conversation sync when global `activeConversationId` has no items in an aux
 *   window (USER DECIDED): each aux window independently checks whether it holds
 *   items for the target conversation; if NOT, it retains its currently displayed
 *   conversation and live page (NEVER shows an empty state, NEVER mutates page
 *   ownership). Only aux windows that hold pages for the target conversation
 *   follow main's switch; clicking any held conversation tab in an aux window
 *   still drives main (and matching aux windows) to that conversation.
 * - Closing an aux window reclaims all its live items back to `main` under
 *   their original `ownerConversationId` instead of destroying them.
 * - Items that cannot be losslessly transferred or reclaimed (e.g. non-live/
 *   remote/private or unsaved/live-terminal/future items without a verified
 *   lossless path) are explicitly blocked with a structured reason and never
 *   silently recreated or destroyed.
 */

const MAIN_HOST_ID = "main";
const STANDALONE_FLOWTASK_CONV_ID = "__flowtask__";
const VALID_KINDS = new Set(["cobrowser", "cowriter", "cocoder", "coplanner"]);
const CONV_SCOPED_KINDS = new Set(["cowriter", "cocoder", "coplanner"]);

const TEMPORARY_DEFAULTS = Object.freeze({
  emptyConversationBehavior: "retain-current-when-absent",
  closeAuxWindowBehavior: "reclaim-to-main",
  passiveSyncUnreadBehavior: "preserve-unread-when-unfocused",
});

function cleanId(raw) {
  return String(raw == null ? "" : raw).trim();
}

function makeItemKey(kind, itemId, ownerConversationId = "") {
  const k = cleanId(kind).toLowerCase();
  const id = cleanId(itemId);
  if (!VALID_KINDS.has(k) || !id) return "";
  if (CONV_SCOPED_KINDS.has(k)) {
    const owner = cleanId(ownerConversationId);
    if (owner) {
      const prefix = `${owner}::`;
      return id.startsWith(prefix) ? `${k}:${id}` : `${k}:${prefix}${id}`;
    }
  }
  return `${k}:${id}`;
}

function createAuxWorkspaceState() {
  let nextAuxSeq = 1;
  let nextDragSeq = 1;

  // Authoritative Layer-1 active conversation across main + aux windows.
  let activeConversationId = "";
  let activeConversationSeq = 0;
  let lastSyncSourceWindowId = "";

  // Best-effort conversation title cache (published from main renderer).
  const conversationTitles = new Map();

  // Authoritative main-window top conversation tab order (published from main renderer).
  // Each aux window orders its hosted conversations as the exact relative subsequence
  // of `mainConversationOrder`; any hosted conversation absent from `mainConversationOrder`
  // (e.g., before main finishes loading) is retained stably after known conversations.
  let mainConversationOrder = [];
  let mainConversationOrderIndex = new Map();
  let mainConversationOrderAccountKey = "";

  // itemKey -> ItemRecord
  // Only items currently placed in an aux window live here; items in `main` are
  // NOT duplicated here (reclaiming removes placement without touching logical ownership).
  const items = new Map();

  // auxWindowId -> AuxWindowRecord
  // {
  //   id: string,
  //   convOrder: string[],
  //   itemsByConv: Map<convId, string[]>, // ordered itemKeys
  //   activeItemByConv: Map<convId, string>, // itemKey
  //   lastVisibleConvId: string,
  //   createdAt: number,
  // }
  const auxWindows = new Map();

  // Active cross-window drag session (at most one at a time).
  let dragSession = null;

  function conversationTitleOf(convId) {
    const cid = cleanId(convId);
    if (!cid) return "";
    if (conversationTitles.has(cid)) return conversationTitles.get(cid);
    if (cid === "__global__") return "独立浏览";
    if (cid === STANDALONE_FLOWTASK_CONV_ID) return "FlowTask 项目";
    return cid;
  }

  function sortAuxConvOrderInPlace(aux) {
    if (!aux || !Array.isArray(aux.convOrder) || aux.convOrder.length <= 1) return false;
    if (mainConversationOrderIndex.size === 0) return false;
    const prev = aux.convOrder;
    const known = [];
    const unknown = [];
    for (const cid of prev) {
      if (mainConversationOrderIndex.has(cid)) {
        known.push(cid);
      } else {
        unknown.push(cid);
      }
    }
    known.sort((a, b) => mainConversationOrderIndex.get(a) - mainConversationOrderIndex.get(b));
    const next = [...known, ...unknown];
    if (next.length === prev.length && next.every((cid, i) => cid === prev[i])) {
      return false;
    }
    aux.convOrder = next;
    return true;
  }

  function setMainConversationOrder(orderList, { accountKey = undefined } = {}) {
    if (!Array.isArray(orderList)) return { changed: false, affectedAuxWindowIds: [] };
    const nextOrder = [];
    const nextIndex = new Map();
    for (const rawId of orderList) {
      const cid = cleanId(rawId);
      if (!cid || nextIndex.has(cid)) continue;
      nextIndex.set(cid, nextOrder.length);
      nextOrder.push(cid);
    }
    const nextAccountKey = accountKey !== undefined ? cleanId(accountKey) : mainConversationOrderAccountKey;
    const orderUnchanged =
      nextOrder.length === mainConversationOrder.length &&
      nextOrder.every((cid, i) => cid === mainConversationOrder[i]) &&
      nextAccountKey === mainConversationOrderAccountKey;
    mainConversationOrder = nextOrder;
    mainConversationOrderIndex = nextIndex;
    mainConversationOrderAccountKey = nextAccountKey;
    const affectedAuxWindowIds = [];
    for (const [auxId, aux] of auxWindows.entries()) {
      if (sortAuxConvOrderInPlace(aux)) affectedAuxWindowIds.push(auxId);
    }
    return {
      changed: !orderUnchanged || affectedAuxWindowIds.length > 0,
      affectedAuxWindowIds,
    };
  }

  /**
   * B-3: Clear mainConversationOrder on logout or account switch ONLY when the stored
   * order does not already belong to the incoming account (preventing the async race
   * where `env.identify(B)` finishes 1 tick after renderer already pushed B's order!).
   */
  function clearMainConversationOrderForAccountTransition(incomingAccountKey = "") {
    const incoming = cleanId(incomingAccountKey);
    if (incoming && mainConversationOrderAccountKey && mainConversationOrderAccountKey === incoming) {
      return { changed: false, preservedIncoming: true, affectedAuxWindowIds: [] };
    }
    const res = setMainConversationOrder([], { accountKey: "" });
    return { ...res, preservedIncoming: false };
  }

  function setConversationTitles(titleMap) {
    if (!titleMap || typeof titleMap !== "object") return false;
    let changed = false;
    if (Array.isArray(titleMap.__mainConvOrder__)) {
      const orderRes = setMainConversationOrder(titleMap.__mainConvOrder__);
      if (orderRes.changed) changed = true;
    }
    for (const [rawId, rawTitle] of Object.entries(titleMap)) {
      if (rawId === "__mainConvOrder__") continue;
      const cid = cleanId(rawId);
      const title = String(rawTitle == null ? "" : rawTitle).trim();
      if (!cid || !title) continue;
      if (conversationTitles.get(cid) !== title) {
        conversationTitles.set(cid, title);
        changed = true;
      }
    }
    return changed;
  }

  function setActiveConversation({ conversationId, sourceWindowId = MAIN_HOST_ID, userInitiated = true } = {}) {
    const cid = cleanId(conversationId);
    const src = cleanId(sourceWindowId) || MAIN_HOST_ID;
    if (!cid) {
      return { ok: false, changed: false, reason: "invalid_conversation_id" };
    }
    const srcAux = src !== MAIN_HOST_ID ? auxWindows.get(src) : null;
    const srcLocalChanged = Boolean(srcAux && srcAux.itemsByConv.has(cid) && srcAux.lastVisibleConvId !== cid);
    if (cid === activeConversationId && !srcLocalChanged) {
      return {
        ok: true,
        changed: false,
        activeConversationId,
        seq: activeConversationSeq,
        sourceWindowId: src,
        targets: [],
      };
    }

    const globalChanged = cid !== activeConversationId;
    if (globalChanged) {
      activeConversationId = cid;
      activeConversationSeq += 1;
      lastSyncSourceWindowId = src;
    }

    // Per-aux independent follow: ONLY aux windows holding items for `cid`
    // switch their displayed conversation to `cid`. Aux windows without `cid`
    // retain their current `lastVisibleConvId` and live page untouched!
    const targets = [];
    if (globalChanged && src !== MAIN_HOST_ID) {
      targets.push({
        windowId: MAIN_HOST_ID,
        stealFocus: false,
        clearUnread: false,
      });
    }
    for (const [auxId, aux] of auxWindows.entries()) {
      if (!aux.itemsByConv.has(cid)) continue;
      const followed = aux.lastVisibleConvId !== cid;
      aux.lastVisibleConvId = cid;
      if (auxId !== src && (globalChanged || followed)) {
        targets.push({
          windowId: auxId,
          stealFocus: false,
          clearUnread: false,
        });
      }
    }
    return {
      ok: true,
      changed: true,
      activeConversationId,
      seq: activeConversationSeq,
      sourceWindowId: src,
      userInitiated: Boolean(userInitiated),
      targets,
    };
  }

  function ensureAuxWindowRecord(auxWindowId) {
    const id = cleanId(auxWindowId) || `aux-${nextAuxSeq++}`;
    let rec = auxWindows.get(id);
    if (!rec) {
      rec = {
        id,
        convOrder: [],
        itemsByConv: new Map(),
        activeItemByConv: new Map(),
        lastVisibleConvId: "",
        createdAt: Date.now(),
      };
      auxWindows.set(id, rec);
    }
    return rec;
  }

  function removeItemFromAuxRecord(aux, itemKey, ownerConvId) {
    const list = aux.itemsByConv.get(ownerConvId);
    if (!list) return;
    const idx = list.indexOf(itemKey);
    if (idx < 0) return;
    const nextList = list.filter((k) => k !== itemKey);
    if (nextList.length === 0) {
      aux.itemsByConv.delete(ownerConvId);
      aux.activeItemByConv.delete(ownerConvId);
      aux.convOrder = aux.convOrder.filter((c) => c !== ownerConvId);
      if (aux.lastVisibleConvId === ownerConvId) {
        aux.lastVisibleConvId = aux.convOrder[0] || "";
      }
    } else {
      aux.itemsByConv.set(ownerConvId, nextList);
      if (aux.activeItemByConv.get(ownerConvId) === itemKey) {
        const fallbackIdx = Math.max(0, Math.min(idx - 1, nextList.length - 1));
        aux.activeItemByConv.set(ownerConvId, nextList[fallbackIdx]);
      }
    }
  }

  function pruneEmptyAuxWindows() {
    const emptied = [];
    for (const [auxId, aux] of Array.from(auxWindows.entries())) {
      if (aux.convOrder.length === 0) {
        auxWindows.delete(auxId);
        emptied.push(auxId);
      }
    }
    return emptied;
  }

  /**
   * Place (or move) an item into a target auxiliary window (or create a new one).
   * Never mutates logical `ownerConversationId`!
   */
  function placeItemInAux({
    kind,
    itemId,
    itemKey: explicitItemKey = "",
    ownerConversationId,
    targetAuxWindowId = "",
    title = "",
    url = "",
    meta = null,
    canLosslessTransfer = true,
    blockedReason = "",
    insertIndex = -1,
    activateInAux = true,
  } = {}) {
    const ownerConv = cleanId(ownerConversationId);
    const itemKey = cleanId(explicitItemKey) || makeItemKey(kind, itemId, ownerConv);
    if (!itemKey) {
      return {
        ok: false,
        blocked: true,
        reason: "invalid_item",
        userMessage: "无法迁移：无效的标签页标识。",
      };
    }
    if (!ownerConv) {
      return {
        ok: false,
        blocked: true,
        reason: "missing_owner_conversation",
        userMessage: "无法迁移：缺少该标签页的所属对话标识，已阻止操作以防止归属丢失。",
      };
    }
    if (canLosslessTransfer === false) {
      return {
        ok: false,
        blocked: true,
        reason: cleanId(blockedReason) || "lossless_transfer_unavailable",
        userMessage:
          cleanId(blockedReason) ||
          "当前标签页尚不支持无损跨窗口迁移，已阻止拖出以避免丢失未保存内容或会话状态。",
      };
    }

    const existing = items.get(itemKey);
    // Strict invariant: if item is already tracked, keep its original logical owner!
    if (existing && existing.ownerConversationId !== ownerConv) {
      return {
        ok: false,
        blocked: true,
        reason: "owner_mismatch",
        userMessage: "已阻止操作：迁移不得改变页面的所属对话。",
      };
    }

    const targetId = cleanId(targetAuxWindowId);
    if (targetId && !auxWindows.has(targetId)) {
      return {
        ok: false,
        blocked: true,
        reason: "target_aux_not_found",
        userMessage: "目标辅助窗口已不存在，原页面保留在原位置。",
      };
    }

    const previousHostId = existing ? existing.hostWindowId : MAIN_HOST_ID;
    const isNewWindow = !targetId;
    const targetAux = ensureAuxWindowRecord(targetId);

    if (existing && existing.hostWindowId === targetAux.id) {
      // Same aux window: optionally reorder / activate, never mutate owner.
      if (title) existing.title = String(title);
      if (url !== undefined && url !== null) existing.url = String(url);
      if (meta && typeof meta === "object") existing.meta = { ...existing.meta, ...meta };
      const list = targetAux.itemsByConv.get(ownerConv) || [];
      if (Number.isInteger(insertIndex) && insertIndex >= 0 && list.length > 1) {
        const curIdx = list.indexOf(itemKey);
        if (curIdx >= 0) {
          const filtered = list.filter((k) => k !== itemKey);
          const bounded = Math.max(0, Math.min(insertIndex, filtered.length));
          filtered.splice(bounded, 0, itemKey);
          targetAux.itemsByConv.set(ownerConv, filtered);
        }
      }
      if (activateInAux) {
        targetAux.activeItemByConv.set(ownerConv, itemKey);
        targetAux.lastVisibleConvId = ownerConv;
      }
      return {
        ok: true,
        itemKey,
        ownerConversationId: ownerConv,
        previousHostId,
        targetAuxWindowId: targetAux.id,
        isNewWindow: false,
        emptiedAuxWindowIds: [],
      };
    }

    // Detach from previous aux window if moving aux1 -> aux2.
    if (existing && existing.hostWindowId !== MAIN_HOST_ID) {
      const prevAux = auxWindows.get(existing.hostWindowId);
      if (prevAux) removeItemFromAuxRecord(prevAux, itemKey, ownerConv);
    }

    const rec = existing
      ? {
          ...existing,
          hostWindowId: targetAux.id,
          title: title ? String(title) : existing.title,
          url: url !== undefined && url !== null && url !== "" ? String(url) : existing.url,
          meta: meta && typeof meta === "object" ? { ...existing.meta, ...meta } : existing.meta,
        }
      : {
          itemKey,
          kind: cleanId(kind).toLowerCase(),
          itemId: cleanId(itemId),
          ownerConversationId: ownerConv,
          hostWindowId: targetAux.id,
          title: String(title || ""),
          url: String(url || ""),
          meta: meta && typeof meta === "object" ? { ...meta } : {},
        };

    items.set(itemKey, rec);

    if (!targetAux.convOrder.includes(ownerConv)) {
      targetAux.convOrder.push(ownerConv);
      sortAuxConvOrderInPlace(targetAux);
    }
    const bucket = targetAux.itemsByConv.get(ownerConv) || [];
    if (!bucket.includes(itemKey)) {
      if (Number.isInteger(insertIndex) && insertIndex >= 0 && insertIndex <= bucket.length) {
        bucket.splice(insertIndex, 0, itemKey);
      } else {
        bucket.push(itemKey);
      }
      targetAux.itemsByConv.set(ownerConv, bucket);
    }
    if (activateInAux || !targetAux.activeItemByConv.has(ownerConv)) {
      targetAux.activeItemByConv.set(ownerConv, itemKey);
    }
    if (activateInAux || !targetAux.lastVisibleConvId || !targetAux.itemsByConv.has(targetAux.lastVisibleConvId)) {
      targetAux.lastVisibleConvId = ownerConv;
    }

    // If global activeConversationId was unset, seed it with the item's owner conversation.
    if (!activeConversationId) {
      activeConversationId = ownerConv;
      activeConversationSeq += 1;
      lastSyncSourceWindowId = MAIN_HOST_ID;
    }

    const emptiedAuxWindowIds = pruneEmptyAuxWindows();
    return {
      ok: true,
      itemKey,
      ownerConversationId: ownerConv,
      previousHostId,
      targetAuxWindowId: targetAux.id,
      isNewWindow,
      emptiedAuxWindowIds,
    };
  }

  /**
   * Reclaim a single item back to main window under its original `ownerConversationId`.
   * Does NOT destroy the item or mutate logical ownership.
   */
  function reclaimItemToMain({ kind, itemId, ownerConversationId = "", itemKey: rawKey } = {}) {
    const itemKey = cleanId(rawKey) || makeItemKey(kind, itemId, ownerConversationId);
    let rec = items.get(itemKey);
    if (!rec && !rawKey && !ownerConversationId && CONV_SCOPED_KINDS.has(cleanId(kind).toLowerCase())) {
      const k = cleanId(kind).toLowerCase();
      const id = cleanId(itemId);
      for (const candidate of items.values()) {
        if (candidate.kind === k && candidate.itemId === id) {
          rec = candidate;
          break;
        }
      }
    }
    if (!rec) {
      return { ok: false, reason: "item_not_in_aux" };
    }
    const resolvedKey = rec.itemKey;
    const prevHostId = rec.hostWindowId;
    const prevAux = auxWindows.get(prevHostId);
    if (prevAux) {
      removeItemFromAuxRecord(prevAux, resolvedKey, rec.ownerConversationId);
    }
    items.delete(resolvedKey);
    const emptiedAuxWindowIds = pruneEmptyAuxWindows();
    return {
      ok: true,
      itemKey: resolvedKey,
      kind: rec.kind,
      itemId: rec.itemId,
      ownerConversationId: rec.ownerConversationId,
      previousHostId: prevHostId,
      emptiedAuxWindowIds,
    };
  }

  /**
   * Reclaim all eligible items belonging to a specific conversation inside ONE
   * auxiliary window back to main without closing the conversation or affecting
   * other conversations in this or sibling aux windows.
   * Any item rejected by `canReclaimItem` (e.g. future/non-lossless kind) is
   * safely preserved in place and reported in `blockedItems` — never destroyed.
   */
  function reclaimConversationInAux(auxWindowId, conversationId, { canReclaimItem = null } = {}) {
    const auxId = cleanId(auxWindowId);
    const convId = cleanId(conversationId);
    const aux = auxWindows.get(auxId);
    if (!aux || !convId) {
      return {
        ok: false,
        reason: "conversation_not_in_aux",
        reclaimed: [],
        blockedItems: [],
        emptiedAuxWindowIds: [],
      };
    }
    const bucket = (aux.itemsByConv.get(convId) || []).slice();
    if (bucket.length === 0) {
      return {
        ok: false,
        reason: "conversation_not_in_aux",
        reclaimed: [],
        blockedItems: [],
        emptiedAuxWindowIds: [],
      };
    }
    const prevActiveKey = aux.activeItemByConv.get(convId) || "";
    const reclaimed = [];
    const blockedItems = [];
    for (const itemKey of bucket) {
      const rec = items.get(itemKey);
      if (!rec) continue;
      if (typeof canReclaimItem === "function") {
        const check = canReclaimItem({ ...rec });
        if (check && check.ok === false) {
          blockedItems.push({
            itemKey: rec.itemKey,
            kind: rec.kind,
            itemId: rec.itemId,
            ownerConversationId: rec.ownerConversationId,
            reason: check.reason || "lossless_reclaim_unavailable",
            userMessage:
              check.userMessage ||
              "该标签页暂不支持无损收回，已安全保留以防丢失状态。",
          });
          continue;
        }
      }
      removeItemFromAuxRecord(aux, itemKey, rec.ownerConversationId);
      items.delete(itemKey);
      reclaimed.push({
        itemKey: rec.itemKey,
        kind: rec.kind,
        itemId: rec.itemId,
        ownerConversationId: rec.ownerConversationId,
      });
    }
    const emptiedAuxWindowIds = pruneEmptyAuxWindows();
    const blocked = blockedItems.length > 0;
    return {
      ok: !blocked,
      blocked,
      partial: reclaimed.length > 0 && blocked,
      auxWindowId: auxId,
      conversationId: convId,
      previousActiveItemKey: prevActiveKey,
      reclaimed,
      blockedItems,
      emptiedAuxWindowIds,
      userMessage: blocked
        ? blockedItems[0]?.userMessage || "部分标签页暂不支持无损收回，已安全保留在辅助窗口中。"
        : "",
    };
  }

  /**
   * Reclaim all eligible items in an auxiliary window back to `main` under their
   * original `ownerConversationId` — zero destruction, zero ownership mutation.
   * When `canReclaimItem` is provided, any item rejected by it is safely preserved
   * in place inside the aux window and reported in `blockedItems` (`partial: true`
   * when other items succeeded). Without `canReclaimItem`, behaves identically to
   * full unconditional reclaim and prunes the aux window.
   */
  function reclaimAuxWindow(auxWindowId, { canReclaimItem = null } = {}) {
    const auxId = cleanId(auxWindowId);
    const aux = auxWindows.get(auxId);
    if (!aux) {
      return {
        ok: false,
        blocked: false,
        partial: false,
        reason: "aux_not_found",
        reclaimed: [],
        blockedItems: [],
        emptiedAuxWindowIds: [],
      };
    }
    const prevDisplayedConvId =
      aux.lastVisibleConvId && aux.itemsByConv.has(aux.lastVisibleConvId)
        ? aux.lastVisibleConvId
        : (aux.convOrder[0] || "");
    const prevActiveItemKey = prevDisplayedConvId
      ? (aux.activeItemByConv.get(prevDisplayedConvId) || (aux.itemsByConv.get(prevDisplayedConvId) || [])[0] || "")
      : "";
    const prevActiveItemByConv = {};
    for (const cid of aux.convOrder) {
      const keys = aux.itemsByConv.get(cid) || [];
      prevActiveItemByConv[cid] = aux.activeItemByConv.get(cid) || keys[0] || "";
    }

    const reclaimed = [];
    const blockedItems = [];
    for (const convId of aux.convOrder.slice()) {
      const list = (aux.itemsByConv.get(convId) || []).slice();
      for (const itemKey of list) {
        const rec = items.get(itemKey);
        if (!rec) continue;
        if (typeof canReclaimItem === "function") {
          const check = canReclaimItem({ ...rec, meta: { ...rec.meta } });
          if (check && check.ok === false) {
            blockedItems.push({
              itemKey: rec.itemKey,
              kind: rec.kind,
              itemId: rec.itemId,
              ownerConversationId: rec.ownerConversationId,
              title: rec.title,
              reason: check.reason || "lossless_reclaim_unavailable",
              userMessage:
                check.userMessage ||
                "该标签页暂不支持无损收回，已安全保留以防丢失状态。",
            });
            continue;
          }
        }
        removeItemFromAuxRecord(aux, itemKey, rec.ownerConversationId);
        items.delete(itemKey);
        reclaimed.push({
          itemKey: rec.itemKey,
          kind: rec.kind,
          itemId: rec.itemId,
          ownerConversationId: rec.ownerConversationId,
          title: rec.title,
        });
      }
    }
    const emptiedAuxWindowIds = pruneEmptyAuxWindows();
    const blocked = blockedItems.length > 0;
    return {
      ok: !blocked,
      blocked,
      partial: reclaimed.length > 0 && blocked,
      auxWindowId: auxId,
      previousDisplayedConversationId: prevDisplayedConvId,
      previousActiveItemKey: prevActiveItemKey,
      previousActiveItemByConv: prevActiveItemByConv,
      reclaimed,
      blockedItems,
      emptiedAuxWindowIds,
      userMessage: blocked
        ? blockedItems[0]?.userMessage || "部分标签页暂不支持无损收回，已安全保留在辅助窗口中。"
        : "",
    };
  }

  /**
   * Remove placement when the underlying resource was genuinely closed/destroyed
   * externally (e.g. webpage called `window.close()` or explicit tab close).
   */
  function removeDestroyedItem({ kind, itemId, ownerConversationId = "", itemKey: rawKey } = {}) {
    const itemKey = cleanId(rawKey) || makeItemKey(kind, itemId, ownerConversationId);
    let rec = items.get(itemKey);
    if (!rec && !rawKey && !ownerConversationId && CONV_SCOPED_KINDS.has(cleanId(kind).toLowerCase())) {
      const k = cleanId(kind).toLowerCase();
      const id = cleanId(itemId);
      for (const candidate of items.values()) {
        if (candidate.kind === k && candidate.itemId === id) {
          rec = candidate;
          break;
        }
      }
    }
    if (!rec) return { ok: false, emptiedAuxWindowIds: [] };
    const resolvedKey = rec.itemKey;
    const prevHostId = rec.hostWindowId;
    const prevAux = auxWindows.get(prevHostId);
    if (prevAux) {
      removeItemFromAuxRecord(prevAux, resolvedKey, rec.ownerConversationId);
    }
    items.delete(resolvedKey);
    const emptiedAuxWindowIds = pruneEmptyAuxWindows();
    return {
      ok: true,
      itemKey: resolvedKey,
      ownerConversationId: rec.ownerConversationId,
      previousHostId: prevHostId,
      emptiedAuxWindowIds,
    };
  }

  /**
   * Select an inner tab within a specific auxiliary window without affecting
   * other windows' inner selection or logical conversation ownership.
   */
  function selectInnerTabInAux(auxWindowId, itemKey) {
    const aux = auxWindows.get(cleanId(auxWindowId));
    const rec = items.get(cleanId(itemKey));
    if (!aux || !rec || rec.hostWindowId !== aux.id) {
      return { ok: false, reason: "item_not_in_aux" };
    }
    aux.activeItemByConv.set(rec.ownerConversationId, rec.itemKey);
    aux.lastVisibleConvId = rec.ownerConversationId;
    return {
      ok: true,
      auxWindowId: aux.id,
      ownerConversationId: rec.ownerConversationId,
      itemKey: rec.itemKey,
    };
  }

  function reorderInnerTabInAux(auxWindowId, conversationId, itemKey, toIndex) {
    const aux = auxWindows.get(cleanId(auxWindowId));
    const cid = cleanId(conversationId);
    const key = cleanId(itemKey);
    if (!aux || !cid || !key) return { ok: false, reason: "invalid_args" };
    const list = aux.itemsByConv.get(cid);
    if (!list || !list.includes(key)) return { ok: false, reason: "not_found" };
    const rest = list.filter((k) => k !== key);
    const bounded = Math.max(0, Math.min(Math.floor(Number(toIndex) || 0), rest.length));
    rest.splice(bounded, 0, key);
    aux.itemsByConv.set(cid, rest);
    return { ok: true, order: rest.slice() };
  }

  function updateItemMetadata({ kind, itemId, ownerConversationId = "", itemKey: rawKey, patch } = {}) {
    const itemKey = cleanId(rawKey) || makeItemKey(kind, itemId, ownerConversationId);
    const rec = items.get(itemKey);
    if (!rec || !patch || typeof patch !== "object") return false;
    let changed = false;
    if (patch.title !== undefined && String(patch.title) !== rec.title) {
      rec.title = String(patch.title);
      changed = true;
    }
    if (patch.url !== undefined && String(patch.url) !== rec.url) {
      rec.url = String(patch.url);
      changed = true;
    }
    if (patch.meta && typeof patch.meta === "object") {
      const nextMeta = { ...rec.meta, ...patch.meta };
      if (JSON.stringify(nextMeta) !== JSON.stringify(rec.meta)) {
        rec.meta = nextMeta;
        changed = true;
      }
    }
    return changed;
  }

  function getItemPlacement(kind, itemId, ownerConversationId = "") {
    const directKey = makeItemKey(kind, itemId, ownerConversationId);
    let rec = items.get(directKey);
    if (!rec && !ownerConversationId && CONV_SCOPED_KINDS.has(cleanId(kind).toLowerCase())) {
      const k = cleanId(kind).toLowerCase();
      const id = cleanId(itemId);
      for (const candidate of items.values()) {
        if (candidate.kind === k && candidate.itemId === id) {
          rec = candidate;
          break;
        }
      }
    }
    return rec ? { ...rec, meta: { ...rec.meta } } : null;
  }

  function getItemByKey(itemKey) {
    const rec = items.get(cleanId(itemKey));
    return rec ? { ...rec, meta: { ...rec.meta } } : null;
  }

  function getAuxWindowSnapshot(auxWindowId) {
    const aux = auxWindows.get(cleanId(auxWindowId));
    if (!aux) return null;

    // Each aux window independently retains its displayed conversation when
    // global `activeConversationId` has no items in this aux window.
    let displayedConversationId = "";
    if (aux.lastVisibleConvId && aux.itemsByConv.has(aux.lastVisibleConvId)) {
      displayedConversationId = aux.lastVisibleConvId;
    } else if (activeConversationId && aux.itemsByConv.has(activeConversationId)) {
      displayedConversationId = activeConversationId;
    } else {
      displayedConversationId = aux.convOrder[0] || "";
    }
    aux.lastVisibleConvId = displayedConversationId;

    const conversations = aux.convOrder.map((cid) => {
      const keys = aux.itemsByConv.get(cid) || [];
      return {
        conversationId: cid,
        title: conversationTitleOf(cid),
        itemCount: keys.length,
        active: cid === displayedConversationId,
        matchesMainConversation: cid === activeConversationId,
        activeItemKey: aux.activeItemByConv.get(cid) || keys[0] || "",
      };
    });

    const hasDisplayedConv = Boolean(displayedConversationId) && aux.itemsByConv.has(displayedConversationId);
    const displayMode = hasDisplayedConv ? "active" : "empty";
    const visibleKeys = hasDisplayedConv ? aux.itemsByConv.get(displayedConversationId) || [] : [];
    const activeItemKey = hasDisplayedConv
      ? aux.activeItemByConv.get(displayedConversationId) || visibleKeys[0] || ""
      : "";

    const visibleItems = visibleKeys
      .map((k) => items.get(k))
      .filter(Boolean)
      .map((r) => ({
        itemKey: r.itemKey,
        kind: r.kind,
        itemId: r.itemId,
        ownerConversationId: r.ownerConversationId,
        title: r.title,
        url: r.url,
        meta: { ...r.meta },
      }));

    // Single conversation MUST NOT force an extra empty Layer-1 conversation bar.
    const showConversationBar = aux.convOrder.length > 1;
    const allHostedItemKeys = [];
    for (const cid of aux.convOrder) {
      for (const k of aux.itemsByConv.get(cid) || []) {
        allHostedItemKeys.push(k);
      }
    }

    return {
      auxWindowId: aux.id,
      activeConversationId,
      activeConversationTitle: conversationTitleOf(activeConversationId),
      activeConversationSeq,
      displayedConversationId,
      displayedConversationTitle: conversationTitleOf(displayedConversationId),
      matchesMainConversation: Boolean(displayedConversationId && displayedConversationId === activeConversationId),
      displayMode,
      showConversationBar,
      conversations,
      items: visibleItems,
      allHostedItemKeys,
      activeItemKey,
      presentedItemKey: displayMode === "active" ? activeItemKey : "",
      temporaryDefaults: TEMPORARY_DEFAULTS,
      dragActive: Boolean(dragSession),
    };
  }

  function getAuxWindowFullLayout(auxWindowId) {
    const aux = auxWindows.get(cleanId(auxWindowId));
    if (!aux) return null;
    const convOrder = aux.convOrder.slice();
    const itemsByConv = {};
    const activeItemKeyByConv = {};
    for (const cid of convOrder) {
      const keys = aux.itemsByConv.get(cid) || [];
      itemsByConv[cid] = keys
        .map((k) => items.get(k))
        .filter(Boolean)
        .map((r) => ({
          itemKey: r.itemKey,
          kind: r.kind,
          itemId: r.itemId,
          ownerConversationId: r.ownerConversationId,
          title: r.title,
          url: r.url,
          meta: { ...r.meta },
        }));
      activeItemKeyByConv[cid] = aux.activeItemByConv.get(cid) || keys[0] || "";
    }
    const lastVisibleConvId =
      aux.lastVisibleConvId && aux.itemsByConv.has(aux.lastVisibleConvId)
        ? aux.lastVisibleConvId
        : (convOrder[0] || "");
    return {
      auxWindowId: aux.id,
      convOrder,
      lastVisibleConvId,
      itemsByConv,
      activeItemKeyByConv,
    };
  }

  function getGlobalSnapshot() {
    const auxList = [];
    for (const auxId of auxWindows.keys()) {
      const snap = getAuxWindowSnapshot(auxId);
      if (snap) auxList.push(snap);
    }
    const placements = {};
    for (const [key, rec] of items.entries()) {
      placements[key] = {
        itemKey: rec.itemKey,
        kind: rec.kind,
        itemId: rec.itemId,
        ownerConversationId: rec.ownerConversationId,
        hostWindowId: rec.hostWindowId,
        title: rec.title,
        url: rec.url,
      };
    }
    return {
      activeConversationId,
      activeConversationSeq,
      lastSyncSourceWindowId,
      placements,
      auxWindows: auxList,
      temporaryDefaults: TEMPORARY_DEFAULTS,
      dragSession: dragSession ? { ...dragSession } : null,
    };
  }

  function startDragSession({
    kind,
    itemId,
    ownerConversationId,
    sourceWindowId = MAIN_HOST_ID,
    title = "",
    url = "",
    canLosslessTransfer = true,
    blockedReason = "",
    meta = null,
  } = {}) {
    const ownerConv = cleanId(ownerConversationId);
    const itemKey = makeItemKey(kind, itemId, ownerConv);
    if (!itemKey || !ownerConv) {
      return { ok: false, reason: "invalid_drag_item" };
    }
    dragSession = {
      dragId: `drag-${nextDragSeq++}`,
      itemKey,
      kind: cleanId(kind).toLowerCase(),
      itemId: cleanId(itemId),
      ownerConversationId: ownerConv,
      sourceWindowId: cleanId(sourceWindowId) || MAIN_HOST_ID,
      title: String(title || ""),
      url: String(url || ""),
      canLosslessTransfer: canLosslessTransfer !== false,
      blockedReason: cleanId(blockedReason),
      meta: meta && typeof meta === "object" ? { ...meta } : {},
      startedAt: Date.now(),
    };
    return { ok: true, dragSession: { ...dragSession } };
  }

  function getDragSession() {
    return dragSession ? { ...dragSession } : null;
  }

  function clearDragSession(dragId = "") {
    if (!dragSession) return false;
    if (dragId && dragSession.dragId !== dragId) return false;
    dragSession = null;
    return true;
  }

  return {
    MAIN_HOST_ID,
    STANDALONE_FLOWTASK_CONV_ID,
    TEMPORARY_DEFAULTS,
    makeItemKey,
    setConversationTitles,
    setMainConversationOrder,
    clearMainConversationOrderForAccountTransition,
    getMainConversationOrder: () => mainConversationOrder.slice(),
    getMainConversationOrderAccountKey: () => mainConversationOrderAccountKey,
    setActiveConversation,
    placeItemInAux,
    reclaimItemToMain,
    reclaimConversationInAux,
    reclaimAuxWindow,
    removeDestroyedItem,
    selectInnerTabInAux,
    reorderInnerTabInAux,
    updateItemMetadata,
    getItemPlacement,
    getItemByKey,
    getAuxWindowSnapshot,
    getAuxWindowFullLayout,
    getGlobalSnapshot,
    startDragSession,
    getDragSession,
    clearDragSession,
    hasAuxWindows: () => auxWindows.size > 0,
    listAuxWindowIds: () => Array.from(auxWindows.keys()),
  };
}

module.exports = {
  MAIN_HOST_ID,
  STANDALONE_FLOWTASK_CONV_ID,
  TEMPORARY_DEFAULTS,
  makeItemKey,
  createAuxWorkspaceState,
};

/**
 * Pure data helpers and draft-section partitioning for Desktop CowriterFlowDocTreeSidebar.
 *
 * Keeps the normal user directory completely clean (hiding pure `/tmp` draft root and
 * `session-drafts-*` folders from the normal tree) while organizing draft content into
 * a dedicated bottom 「Flops草稿区」 section grouped by conversation across both perspectives:
 * - `mode === "session"` (Chat sidebar): hidden completely when empty; lists only accessible drafts.
 * - `mode === "all"` (Docs mode): always shown, collapsed by default; lists all user drafts.
 */

const EMPTY_NODES = Object.freeze([]);

export const FLOPS_DRAFTS_SECTION_TITLE = "Flops草稿区";
export const CURRENT_SESSION_DRAFTS_TITLE = "本对话草稿区";
export const DRAFT_ROOT_FOLDER_NAME = "tmp";
export const SESSION_DRAFT_PREFIX = "session-drafts-";
export const FALLBACK_DRAFT_CONVERSATION_TITLE = "未命名对话";
export const CURRENT_DRAFT_CONVERSATION_TITLE = "当前对话";

export function resolveDraftVisibilityApiRoot(apiBase) {
  const raw = String(apiBase || "").trim().replace(/\/+$/, "");
  if (!raw) return "";
  return raw.endsWith("/api") ? raw : `${raw}/api`;
}

export function sanitizeDraftConversationTitle(raw, sessionId = "") {
  if (typeof raw !== "string") return "";
  const s = raw.trim();
  if (!s) return "";
  const lower = s.toLowerCase();
  if (lower.startsWith("[encrypted")) return "";
  if (s === "（加密对话）" || s === "(加密对话)") return "";
  if (s.startsWith(SESSION_DRAFT_PREFIX)) return "";
  if (sessionId) {
    const sid = String(sessionId).trim();
    if (s === sid || s === `对话 · ${sid.slice(0, 8)}`) return "";
  }
  return s;
}

function disambiguateDraftGroupLabels(groups) {
  const reserved = new Set(groups.map((g) => g.label));
  const claimed = new Set();
  const nextIdxByBase = new Map();
  for (const g of groups) {
    const base = g.label;
    if (!claimed.has(base)) {
      claimed.add(base);
      continue;
    }
    let n = nextIdxByBase.get(base) || 2;
    let candidate = `${base} (${n})`;
    while (claimed.has(candidate) || reserved.has(candidate)) {
      n += 1;
      candidate = `${base} (${n})`;
    }
    nextIdxByBase.set(base, n + 1);
    claimed.add(candidate);
    g.label = candidate;
  }
}

export function itemLabel(item) {
  if (!item || typeof item !== "object") return "";
  const raw = item.name ?? item.title ?? item.display_name ?? item.label;
  if (raw == null) return String(item.id || "");
  const s = String(raw).trim();
  return s || String(item.id || "");
}

export function idEq(a, b) {
  if (a == null && b == null) return true;
  if (a == null || b == null) return false;
  return String(a) === String(b);
}

function idKey(id) {
  return id == null ? null : String(id);
}

export function sortSiblings(nodes, parentNode) {
  if (parentNode?.children && Array.isArray(parentNode.children) && parentNode.children.length > 0) {
    const orderMap = new Map();
    parentNode.children.forEach((id, idx) => orderMap.set(String(id), idx));
    return [...nodes].sort((a, b) => {
      const ia = orderMap.has(String(a.id)) ? orderMap.get(String(a.id)) : Infinity;
      const ib = orderMap.has(String(b.id)) ? orderMap.get(String(b.id)) : Infinity;
      if (ia !== ib) return ia - ib;
      return (a.createdAt || 0) - (b.createdAt || 0);
    });
  }
  return [...nodes].sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
}

export function buildFlowDocTreeIndex(flat) {
  const byId = new Map();
  const childrenByParent = new Map();
  if (!Array.isArray(flat) || !flat.length) {
    return { byId, childrenByParent };
  }
  for (let i = 0; i < flat.length; i++) {
    const node = flat[i];
    if (!node || typeof node !== "object") continue;
    if (node.id != null) byId.set(String(node.id), node);
    const pKey = idKey(node.parentId);
    let siblings = childrenByParent.get(pKey);
    if (!siblings) {
      siblings = [];
      childrenByParent.set(pKey, siblings);
    }
    siblings.push(node);
  }
  for (const [pKey, siblings] of childrenByParent.entries()) {
    if (siblings.length <= 1) continue;
    const parentNode = pKey != null ? byId.get(pKey) : undefined;
    childrenByParent.set(pKey, sortSiblings(siblings, parentNode));
  }
  return { byId, childrenByParent };
}

export function getSortedChildren(index, parentId) {
  if (!index?.childrenByParent) return EMPTY_NODES;
  return index.childrenByParent.get(idKey(parentId)) ?? EMPTY_NODES;
}

export function getVisibleChildren(index, parentId, visibleIds, excludeIds = null) {
  const all = getSortedChildren(index, parentId);
  if (!all.length) return all;
  if (!visibleIds && (!excludeIds || !excludeIds.size)) return all;
  return all.filter((n) => {
    const sid = String(n.id);
    if (excludeIds && excludeIds.has(sid)) return false;
    if (visibleIds && !visibleIds.has(sid)) return false;
    return true;
  });
}

export function treeNodeHasChildren(index, nodeId, excludeIds = null) {
  const all = getSortedChildren(index, nodeId);
  if (!all.length) return false;
  if (!excludeIds || !excludeIds.size) return true;
  return all.some((n) => !excludeIds.has(String(n.id)));
}

function getNodeMeta(node) {
  return node && typeof node.meta === "object" && node.meta !== null ? node.meta : null;
}

export function extractSessionDraftId(node) {
  if (!node || typeof node !== "object" || node.type !== "folder") return "";
  const meta = getNodeMeta(node);
  const ds = meta?._draftSection && typeof meta._draftSection === "object" ? meta._draftSection : null;
  if (ds?.role === "session" && typeof ds.sessionId === "string" && ds.sessionId.trim()) {
    return ds.sessionId.trim();
  }
  const rawName = String(node.name ?? "").trim();
  const metaSid = typeof meta?.sessionId === "string" ? meta.sessionId.trim() : "";
  if (meta?.systemRole === "session_draft_area" && metaSid) return metaSid;
  if (rawName.startsWith(SESSION_DRAFT_PREFIX)) {
    const rest = rawName.slice(SESSION_DRAFT_PREFIX.length).trim();
    if (rest) return rest;
  }
  return "";
}

function isDraftRootNode(node, rootId, index) {
  if (!node || typeof node !== "object" || node.type !== "folder") return false;
  if (rootId != null && !idEq(node.parentId, rootId)) return false;
  const meta = getNodeMeta(node);
  const ds = meta?._draftSection && typeof meta._draftSection === "object" ? meta._draftSection : null;
  if (ds?.role === "root") return true;
  if (meta?.systemRole === "session_drafts_root") return true;
  if (String(node.name ?? "").trim() !== DRAFT_ROOT_FOLDER_NAME) return false;
  const kids = getSortedChildren(index, node.id);
  // 空的普通用户 /tmp 目录（无 systemRole 且无 session-drafts-* 子目录）必须保留在正常目录中，不得误判隐藏
  return kids.some((ch) => Boolean(extractSessionDraftId(ch)));
}

function lookupConversationTitle(conversationTitleById, sessionId) {
  if (!conversationTitleById || !sessionId) return "";
  if (conversationTitleById instanceof Map) {
    const v = conversationTitleById.get(sessionId);
    return typeof v === "string" ? v.trim() : "";
  }
  if (typeof conversationTitleById === "object") {
    const v = conversationTitleById[sessionId];
    return typeof v === "string" ? v.trim() : "";
  }
  return "";
}

function countDescendantItems(index, folderIds) {
  let count = 0;
  const seen = new Set();
  const stack = [];
  for (const fid of folderIds) {
    const kids = getSortedChildren(index, fid);
    for (let i = 0; i < kids.length; i++) stack.push(kids[i]);
  }
  while (stack.length) {
    const cur = stack.pop();
    if (!cur || cur.id == null) continue;
    const sid = String(cur.id);
    if (seen.has(sid)) continue;
    seen.add(sid);
    count += 1;
    const kids = getSortedChildren(index, cur.id);
    for (let i = 0; i < kids.length; i++) stack.push(kids[i]);
  }
  return count;
}

export function partitionFlowDocDrafts(flatOrIndex, rootId, options = {}) {
  const index = Array.isArray(flatOrIndex) ? buildFlowDocTreeIndex(flatOrIndex) : flatOrIndex;
  const mode = options.mode === "all" ? "all" : "session";
  const currentCid = String(options.currentConversationId || "").trim();
  const titleLookup = options.conversationTitleById || null;

  const hiddenInMainTreeIds = new Set();
  const protectedContainerIds = new Set();
  const draftNodeIds = new Set();
  const readOnlyNodeIds = new Set();
  const sessionFolderMap = new Map();

  if (!index?.byId || !index.byId.size) {
    return {
      mode,
      showSection: mode === "all",
      groups: [],
      currentGroup: null,
      otherGroups: [],
      totalItems: 0,
      hiddenInMainTreeIds,
      protectedContainerIds,
      draftNodeIds,
      readOnlyNodeIds,
    };
  }

  for (const node of index.byId.values()) {
    if (isDraftRootNode(node, rootId, index)) {
      const nid = String(node.id);
      protectedContainerIds.add(nid);
      const kids = getSortedChildren(index, node.id);
      const meta = getNodeMeta(node);
      const explicitLegacy = Boolean(meta?._draftSection?.hasLegacyFormalChildren);
      const hasNonDraftChild = explicitLegacy || kids.some((ch) => !extractSessionDraftId(ch));
      if (!hasNonDraftChild) {
        hiddenInMainTreeIds.add(nid);
      }
    }
    const sid = extractSessionDraftId(node);
    if (sid) {
      const nid = String(node.id);
      hiddenInMainTreeIds.add(nid);
      protectedContainerIds.add(nid);
      draftNodeIds.add(nid);
      let entry = sessionFolderMap.get(sid);
      if (!entry) {
        entry = { sessionId: sid, folderNodes: [] };
        sessionFolderMap.set(sid, entry);
      }
      entry.folderNodes.push(node);
    }
  }

  const groups = [];
  let totalItems = 0;

  for (const { sessionId, folderNodes } of sessionFolderMap.values()) {
    folderNodes.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    const folderIds = folderNodes.map((n) => String(n.id));
    const directChildren = [];
    const seenChild = new Set();
    for (const fnode of folderNodes) {
      const kids = getSortedChildren(index, fnode.id);
      for (const ch of kids) {
        const chId = String(ch.id);
        if (seenChild.has(chId)) continue;
        seenChild.add(chId);
        directChildren.push(ch);
      }
    }

    const groupDescendantIds = [];
    const stack = [...directChildren];
    while (stack.length) {
      const cur = stack.pop();
      if (!cur || cur.id == null) continue;
      const cid = String(cur.id);
      if (draftNodeIds.has(cid)) continue;
      draftNodeIds.add(cid);
      groupDescendantIds.push(cid);
      const kids = getSortedChildren(index, cur.id);
      for (let i = 0; i < kids.length; i++) stack.push(kids[i]);
    }

    // Missing conversation context in chat mode: strictly fail-closed and hide ALL drafts!
    if (mode === "session" && !currentCid) continue;

    const itemCount = countDescendantItems(index, folderIds);
    if (itemCount === 0) continue;
    totalItems += itemCount;

    const primary = folderNodes[0];
    const ds = getNodeMeta(primary)?._draftSection || null;
    const isCurrent = mode === "session" && (Boolean(ds?.isCurrent) || (Boolean(currentCid) && sessionId === currentCid));
    const readOnly = mode === "session" && typeof ds?.readOnly === "boolean" ? ds.readOnly : false;
    if (readOnly) {
      for (const did of groupDescendantIds) readOnlyNodeIds.add(did);
    }

    const clientTitle = sanitizeDraftConversationTitle(
      lookupConversationTitle(titleLookup, sessionId),
      sessionId,
    );
    const serverTitle = sanitizeDraftConversationTitle(ds?.conversationTitle, sessionId);
    const resolvedTitle = mode === "session" ? serverTitle || clientTitle : clientTitle || serverTitle;
    const label = resolvedTitle || (isCurrent ? CURRENT_DRAFT_CONVERSATION_TITLE : FALLBACK_DRAFT_CONVERSATION_TITLE);

    let latestTs = primary.updatedAt || primary.createdAt || 0;
    for (const ch of directChildren) {
      const ts = ch.updatedAt || ch.createdAt || 0;
      if (ts > latestTs) latestTs = ts;
    }

    groups.push({
      sessionId,
      folderId: folderIds[0],
      folderIds,
      label,
      isCurrent,
      readOnly,
      itemCount,
      directChildren,
      latestTs,
    });
  }

  groups.sort((a, b) => {
    if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
    if (a.latestTs !== b.latestTs) return b.latestTs - a.latestTs;
    return a.sessionId.localeCompare(b.sessionId);
  });
  disambiguateDraftGroupLabels(groups);

  const currentGroup = mode === "session" ? groups.find((g) => g.isCurrent) || null : null;
  const otherGroups = mode === "session" ? groups.filter((g) => g !== currentGroup) : [];

  return {
    mode,
    showSection: mode === "all" ? true : totalItems > 0,
    groups,
    currentGroup,
    otherGroups,
    totalItems,
    hiddenInMainTreeIds,
    protectedContainerIds,
    draftNodeIds,
    readOnlyNodeIds,
  };
}

/**
 * Strip draft nodes from a cached flat snapshot so chat-mode stale-while-revalidate
 * never flashes revoked or cross-conversation drafts before live server filtering returns.
 */
export function stripDraftNodesFromCachedFlat(flat, rootId) {
  if (!Array.isArray(flat) || !flat.length) return [];
  const index = buildFlowDocTreeIndex(flat);
  const part = partitionFlowDocDrafts(index, rootId, { mode: "all" });
  if (!part.hiddenInMainTreeIds.size && !part.draftNodeIds.size) return flat;
  return flat.filter((n) => {
    if (!n || n.id == null) return false;
    const nid = String(n.id);
    return !part.hiddenInMainTreeIds.has(nid) && !part.draftNodeIds.has(nid);
  });
}

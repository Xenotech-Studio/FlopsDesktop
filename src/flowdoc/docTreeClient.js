/**
 * 文档树客户端（与 FlowDoc /api/tree 契约一致）
 * Desktop Cowriter 直连远端 Flops：`{serverBase}/api/flowdoc/tx`
 */
import { fetchFlowdocTxItemGetJson } from "./txItemSharedFetch.js";

export function getSubtreeFromFlatTree(flatTree, rootId) {
  const byId = new Map(flatTree.map((item) => [item.id, item]));
  const root = byId.get(rootId);
  if (!root) return [];

  const resultIds = new Set([rootId]);
  let frontier = root.children ? [...root.children] : [];
  while (frontier.length) {
    const id = frontier.shift();
    if (resultIds.has(id)) continue;
    resultIds.add(id);
    const node = byId.get(id);
    if (node?.children) frontier.push(...node.children);
  }

  return flatTree.filter((item) => resultIds.has(item.id));
}

function buildConvQs(getConversationId) {
  if (typeof getConversationId !== "function") return "";
  const c = String(getConversationId() || "").trim();
  return c ? `?conversation_id=${encodeURIComponent(c)}` : "";
}

/**
 * 判断树 API JSON 是否表示成功。
 * FlowDoc 部分版本仅返回 `{ item: {...} }` / `{ tree: [...] }` 而无顶层 ok（直连代理透传）。
 */
function txResponseOk(data) {
  if (!data || typeof data !== "object") return false;
  if (data.ok === true || data.success === true) return true;
  if (data.ok === false || data.success === false) return false;
  if (data.deleted === true) return true;
  if (data.item != null && typeof data.item === "object") return true;
  if (data.data != null && typeof data.data === "object") return true;
  if (Array.isArray(data.tree)) return true;
  if (data.error != null || data.message != null) return false;
  return false;
}

/** 从响应体取出单条树节点（兼容 item / data / 扁平） */
function extractItemPayload(data) {
  if (!data || typeof data !== "object") return null;
  if (data.item != null && typeof data.item === "object") return data.item;
  if (data.data != null && typeof data.data === "object") return data.data;
  if (
    data.id != null &&
    (data.type != null || data.name != null || data.title != null || data.display_name != null)
  ) {
    return data;
  }
  return null;
}

/** 树节点展示名：旧字段 name，新接口可能用 title / display_name */
function normalizeTreeItem(item) {
  if (!item || typeof item !== "object") return item;
  if (item.name != null && String(item.name).trim() !== "") return item;
  const alt = item.title ?? item.display_name ?? item.label;
  if (alt == null) return item;
  return { ...item, name: String(alt) };
}

export function createDocTreeClient({ getAuthHeaders, baseUrl = "/api/tree", getConversationId } = {}) {
  const qs = () => buildConvQs(getConversationId);

  function getFetchOptions(overrides = {}) {
    return {
      ...overrides,
      headers: {
        "Content-Type": "application/json",
        ...getAuthHeaders(),
        ...overrides.headers,
      },
    };
  }

  async function getRootFolder() {
    const res = await fetch(`${baseUrl}/root${qs()}`, getFetchOptions());
    const data = await res.json();
    if (!txResponseOk(data)) throw new Error(data.error || data.message || "Failed to get root folder");
    const raw = extractItemPayload(data);
    if (!raw) throw new Error(data.error || "Failed to get root folder");
    return normalizeTreeItem(raw);
  }

  async function getItem(itemId) {
    const iid = String(itemId ?? "").trim();
    if (!iid) throw new Error("Failed to get item");
    const data = await fetchFlowdocTxItemGetJson({
      baseUrl,
      itemId: iid,
      conversationQuery: qs(),
      getAuthHeaders,
    });
    if (!txResponseOk(data)) throw new Error(data.error || data.message || "Failed to get item");
    const raw = extractItemPayload(data);
    if (!raw) throw new Error(data.error || data.message || "Failed to get item");
    return normalizeTreeItem(raw);
  }

  async function getTree() {
    const res = await fetch(`${baseUrl}/tree${qs()}`, getFetchOptions());
    const data = await res.json();
    if (!txResponseOk(data)) throw new Error(data.error || data.message || "Failed to get tree");
    const tree = Array.isArray(data.tree) ? data.tree : Array.isArray(data.items) ? data.items : [];
    return tree.map((n) => normalizeTreeItem(n));
  }

  async function getSubtreeFrom(rootId) {
    const tree = await getTree();
    return getSubtreeFromFlatTree(tree, rootId);
  }

  async function getChildren(itemId) {
    const tree = await getTree();
    const item = tree.find((i) => i.id === itemId);
    if (!item || !item.children) return [];
    return item.children
      .map((cid) => tree.find((i) => i.id === cid))
      .filter(Boolean)
      .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  }

  async function getRootDocs() {
    const root = await getRootFolder();
    const tree = await getTree();
    return tree
      .filter((item) => item.parentId === root.id && item.type === "document")
      .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  }

  async function createItem(name, type, parentId = null) {
    const res = await fetch(
      `${baseUrl}/item${qs()}`,
      getFetchOptions({
        method: "POST",
        body: JSON.stringify({ name, type, parentId: parentId || null }),
      }),
    );
    const data = await res.json();
    if (!txResponseOk(data)) throw new Error(data.error || data.message || "Failed to create item");
    const raw = extractItemPayload(data);
    if (!raw) throw new Error(data.error || "Failed to create item");
    return normalizeTreeItem(raw);
  }

  async function updateItem(itemId, updates) {
    const res = await fetch(
      `${baseUrl}/item/${itemId}${qs()}`,
      getFetchOptions({
        method: "PUT",
        body: JSON.stringify(updates),
      }),
    );
    const data = await res.json();
    if (!txResponseOk(data)) throw new Error(data.error || data.message || "Failed to update item");
    const raw = extractItemPayload(data);
    if (!raw) throw new Error(data.error || "Failed to update item");
    return normalizeTreeItem(raw);
  }

  async function deleteItem(itemId) {
    const res = await fetch(`${baseUrl}/item/${itemId}${qs()}`, getFetchOptions({ method: "DELETE" }));
    const data = await res.json();
    if (!txResponseOk(data)) throw new Error(data.error || data.message || "Failed to delete item");
    return true;
  }

  /** 内嵌文档移入侧栏树，与宿主同级（与 FlowDoc docTreeClient 一致） */
  async function promoteSubdocToTree(itemId) {
    const res = await fetch(
      `${baseUrl}/item/${encodeURIComponent(itemId)}/promote-subdoc${qs()}`,
      getFetchOptions({ method: "POST", body: "{}" }),
    );
    const data = await res.json();
    if (!txResponseOk(data)) throw new Error(data.error || data.message || "Failed to promote subdoc");
    const raw = extractItemPayload(data);
    if (!raw) throw new Error(data.error || data.message || "Failed to promote subdoc");
    return normalizeTreeItem(raw);
  }

  async function updateChildrenOrder(itemId, childrenIds) {
    const res = await fetch(
      `${baseUrl}/item/${itemId}/children-order${qs()}`,
      getFetchOptions({
        method: "PUT",
        body: JSON.stringify({ children: childrenIds }),
      }),
    );
    const data = await res.json();
    if (!txResponseOk(data)) throw new Error(data.error || data.message || "Failed to update children order");
    const raw = extractItemPayload(data);
    if (!raw) throw new Error(data.error || "Failed to update children order");
    return normalizeTreeItem(raw);
  }

  return {
    getTree,
    getItem,
    getRootFolder,
    getSubtreeFrom,
    getChildren,
    getRootDocs,
    createItem,
    createDoc: (title, parentId) => createItem(title, "document", parentId),
    createFolder: (name, parentId) => createItem(name, "folder", parentId),
    createTranscription: (name, parentId) => createItem(name, "transcription", parentId),
    createWebPage: (name, parentId) => createItem(name, "webpage", parentId),
    createPaper: (name, parentId) => createItem(name, "paper", parentId),
    updateItem,
    updateDocTitle: (docId, title) => updateItem(docId, { name: title }),
    deleteItem,
    promoteSubdocToTree,
    moveItem: (itemId, newParentId) => updateItem(itemId, { parentId: newParentId }),
    updateChildrenOrder,
  };
}

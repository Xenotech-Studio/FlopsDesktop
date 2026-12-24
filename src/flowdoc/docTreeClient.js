/**
 * 文档树客户端（与 FlowDoc /api/tree 契约一致）
 * Desktop Cowriter 直连远端 Flops：`{serverBase}/api/flowdoc/tx`
 */
import { fetchFlowdocTxItemGetJson, invalidateFlowdocTxItemJson } from "./txItemSharedFetch.js";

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

export function createDocTreeClient({ getAuthHeaders, baseUrl = "/api/tree", getConversationId, getKConvWire, treeScope } = {}) {
  const qs = () => buildConvQs(getConversationId);
  const treeQs = () => {
    const baseQs = qs();
    if (treeScope !== "session") return baseQs;
    return baseQs ? `${baseQs}&scope=session` : "?scope=session";
  };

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

  async function resolveKConvWireHeader() {
    if (typeof getKConvWire !== "function") return {};
    try {
      const wire = await getKConvWire();
      if (typeof wire === "string" && wire.trim()) {
        return { "X-Flops-K-Conv-Wire": wire.trim() };
      }
    } catch {
      /* fail-closed: omit header on error */
    }
    return {};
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
    const wireHdr = await resolveKConvWireHeader();
    const res = await fetch(`${baseUrl}/tree${treeQs()}`, getFetchOptions({ headers: wireHdr }));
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

  /**
   * options.skipTreeAttach：建成内嵌文档（不挂侧栏树，服务端写父级 meta.subdocs + 自身
   * meta.subdocOf）。Flops 的 /api/flowdoc/tx 代理原样转发请求体，故该字段可直达 FlowDoc。
   */
  async function createItem(name, type, parentId = null, options = {}) {
    const payload = { name, type, parentId: parentId || null };
    if (options && options.skipTreeAttach) payload.skipTreeAttach = true;
    const res = await fetch(
      `${baseUrl}/item${qs()}`,
      getFetchOptions({
        method: "POST",
        body: JSON.stringify(payload),
      }),
    );
    const data = await res.json();
    if (!txResponseOk(data)) throw new Error(data.error || data.message || "Failed to create item");
    const raw = extractItemPayload(data);
    if (!raw) throw new Error(data.error || "Failed to create item");
    // 内嵌文档：服务端同时改写了父级 meta.subdocs，父级的缓存 JSON 已过期
    if (payload.skipTreeAttach && payload.parentId) invalidateFlowdocTxItemJson(payload.parentId);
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
    invalidateFlowdocTxItemJson(itemId);
    return normalizeTreeItem(raw);
  }

  async function deleteItems(itemIds) {
    const ids = [...new Set(itemIds.map(String))];
    if (!ids.length) throw new Error('请选择要删除的项目');
    const res = await fetch(`${baseUrl}/items/batch-delete${qs()}`, getFetchOptions({
      method: 'POST', body: JSON.stringify({ item_ids: ids }),
    }));
    if (res.status === 404) throw new Error('批量删除服务暂不可用');
    const data = await res.json();
    if (!res.ok || data.success !== true) {
      const detail = data.error || data.message || data.detail;
      const message = typeof detail === 'string' ? detail : detail?.message || '批量删除失败';
      // A proxy timeout or storage recovery response does not imply rollback.
      throw new Error(res.status === 502 || res.status === 503
        ? `${message}；删除结果可能未完全确认，请刷新文档树核实后再操作`
        : message);
    }
    if (!Array.isArray(data.deleted_ids) || !Array.isArray(data.deleted_root_ids)) {
      throw new Error('批量删除响应缺少实际删除范围，请刷新文档树核实');
    }
    const deleted_ids = [...new Set(data.deleted_ids.map(String))];
    for (const id of deleted_ids) invalidateFlowdocTxItemJson(id);
    return { ...data, deleted_ids, deleted_root_ids: data.deleted_root_ids.map(String) };
  }

  async function deleteItem(itemId) {
    const res = await fetch(`${baseUrl}/item/${itemId}${qs()}`, getFetchOptions({ method: "DELETE" }));
    const data = await res.json();
    if (!txResponseOk(data)) throw new Error(data.error || data.message || "Failed to delete item");
    invalidateFlowdocTxItemJson(itemId);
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
    // 自身 meta.subdocOf 与原宿主 meta.subdocs 都变了；宿主 id 由调用方另行刷新
    invalidateFlowdocTxItemJson(itemId);
    return normalizeTreeItem(raw);
  }

  /**
   * 删除内嵌文档：摘除锚点 meta.subdocs 里的指针 + 删除本体，由服务端一次完成。
   *
   * 客户端**不再**自己读锚点、算数组、整份写回——那条老路是 subdoc 丢失的根因：
   * PUT 对 meta 是 merge，但 subdocs 这个 key 一出现就是整数组替换，本地基准只要旧一拍
   * （别端、别标签页，或 agent 在服务端直接建了 subdoc），期间新增的就被连带抹掉指针。
   *
   * @param {string} itemId 内嵌文档 id
   * @param {string} [anchorId] 已知锚点 id，交叉校验用；不匹配服务端回 409 且不做任何改动
   * @returns {Promise<{ anchorId: string, subdocs: unknown[] }>} 服务端回传的最新 subdocs，可直接落 state
   */
  async function deleteSubdoc(itemId, anchorId) {
    const body = anchorId ? JSON.stringify({ anchor_id: String(anchorId) }) : "{}";
    const res = await fetch(
      `${baseUrl}/item/${encodeURIComponent(itemId)}/delete-subdoc${qs()}`,
      getFetchOptions({ method: "POST", body }),
    );
    const data = await res.json();
    if (!txResponseOk(data)) throw new Error(data.error || data.message || "Failed to delete subdoc");
    invalidateFlowdocTxItemJson(itemId);
    if (data.anchor_id) invalidateFlowdocTxItemJson(String(data.anchor_id));
    return {
      anchorId: String(data.anchor_id || anchorId || ""),
      subdocs: Array.isArray(data.subdocs) ? data.subdocs : [],
    };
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
    createSubdoc: (parentId, type, name) => createItem(name, type, parentId, { skipTreeAttach: true }),
    createDoc: (title, parentId) => createItem(title, "document", parentId),
    createFolder: (name, parentId) => createItem(name, "folder", parentId),
    createTranscription: (name, parentId) => createItem(name, "transcription", parentId),
    createWebPage: (name, parentId) => createItem(name, "webpage", parentId),
    createPaper: (name, parentId) => createItem(name, "paper", parentId),
    updateItem,
    updateDocTitle: (docId, title) => updateItem(docId, { name: title }),
    deleteItem,
    deleteItems,
    promoteSubdocToTree,
    deleteSubdoc,
    moveItem: (itemId, newParentId) => updateItem(itemId, { parentId: newParentId }),
    updateChildrenOrder,
  };
}

import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useEscClaim } from "../lib/escClaimRegistry.js";
import {
  Check,
  ChevronRight,
  FilePlus,
  Folder,
  FolderPlus,
  MoreHorizontal,
  Pencil,
  Search,
  Trash2,
  X,
} from "lucide-react";
import {
  FlowDocTreeFileText,
  FlowDocTreeFileWithChildren,
  FlowDocTreeFileWithChildrenOpened,
} from "../icons/Icons.jsx";
import { lsGetJSON, lsSetJSON, LS_KEYS } from "../lib/localSettings.js";
import { backdropDismiss } from "../utils/backdropDismiss.js";

function itemLabel(item) {
  if (!item || typeof item !== "object") return "";
  const raw = item.name ?? item.title ?? item.display_name ?? item.label;
  if (raw == null) return String(item.id || "");
  const s = String(raw).trim();
  return s || String(item.id || "");
}

function sortSiblings(nodes, parentNode) {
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

function idEq(a, b) {
  if (a == null && b == null) return true;
  if (a == null || b == null) return false;
  return String(a) === String(b);
}

/** 会话树根之下含带子文档的文档等非文件夹节点，也需计入路径展开 id（沿用原名导出 callers）。 */
function ancestorFolderIdsToReveal(flat, rootId, activeDocId) {
  if (!Array.isArray(flat) || !flat.length || activeDocId == null || activeDocId === "") return [];
  const byId = new Map();
  for (const n of flat) {
    if (n && n.id != null) byId.set(String(n.id), n);
  }
  const doc = byId.get(String(activeDocId));
  if (!doc) return [];
  const ids = [];
  let pid = doc.parentId;
  while (pid != null && pid !== undefined && !idEq(pid, rootId)) {
    ids.push(pid);
    const parent = byId.get(String(pid));
    if (!parent) break;
    pid = parent.parentId;
  }
  return ids;
}

function treeNodeHasChildren(tree, nodeId) {
  return tree.some((n) => n.parentId == nodeId);
}

/** id → 子树内是否存在 Cowriter 标签栏已打开的文档（用于路径 ·） */
function buildSubtreeContainsOpenDocLookup(flat, rootId, openDocIds) {
  const map = new Map();
  if (!Array.isArray(flat) || !flat.length || rootId == null) return map;
  const opens = Array.isArray(openDocIds)
    ? [...new Set(openDocIds.filter((id) => id != null && id !== "").map(String))]
    : [];
  if (!opens.length) return map;

  const byId = new Map();
  for (const n of flat) {
    if (n && n.id != null) byId.set(String(n.id), n);
  }

  for (const oid of opens) {
    let cur = byId.get(String(oid));
    let guard = 0;
    while (cur && guard++ < 8192) {
      map.set(String(cur.id), true);
      const pid = cur.parentId;
      if (pid == null || idEq(pid, rootId)) {
        map.set(String(rootId), true);
        break;
      }
      cur = byId.get(String(pid));
      if (!cur) break;
    }
  }

  return map;
}

/**
 * 路径上显示 ·；若节点已展开且某一「直接子节点」子树仍含已打开文档，则由下层展示 ·。
 * 标签栏已打开的文档行不显示 ·（由调用方结合 openDocIdSet 排除）。
 */
function shouldShowOpenDotMarker(tree, node, expanded, subtreeContainsOpenDoc) {
  const sid = String(node.id);
  if (subtreeContainsOpenDoc.get(sid) !== true) return false;
  if (!expanded.has(sid)) return true;
  const children = sortSiblings(tree.filter((n) => n.parentId == node.id), node);
  const directChildCoversOpen = children.some(
    (ch) => subtreeContainsOpenDoc.get(String(ch.id)) === true,
  );
  return !directChildCoversOpen;
}

/** Cowriter 树节点可在侧边栏点击打开的文档类型（与 FlowDoc tree item 一致）。 */
function isOpenableDocType(type) {
  return (
    type === "document" ||
    type === "paper" ||
    type === "transcription" ||
    type === "webpage" ||
    type === "flowbase"
  );
}

function FlowDocTreeDocGlyph({ nodeType, hasKids, branchOpen }) {
  if (nodeType === "folder") {
    return <Folder size={14} strokeWidth={2} />;
  }
  if (hasKids && branchOpen) {
    return <FlowDocTreeFileWithChildrenOpened size={14} />;
  }
  if (hasKids) {
    return <FlowDocTreeFileWithChildren size={14} />;
  }
  return <FlowDocTreeFileText size={14} />;
}

/**
 * 内联重命名输入框（带 IME 合成守卫，与 RenameConversationModal 同款）。
 * 中文/日文等输入法用 Enter 确认候选词时，那次 Enter 不能被当成「提交重命名」。
 */
function FlowDocTreeRenameInput({ value, onChange, onCommit, onCancel }) {
  // 合成进行中为 true；合成结束时间戳用于吞掉「确认合成的那次 Enter」
  const composingRef = useRef(false);
  const compositionEndedAtRef = useRef(0);

  return (
    <input
      className="cowriter-flowdoc-tree-edit-input"
      value={value}
      autoFocus
      spellCheck={false}
      onChange={(e) => onChange(e.target.value)}
      onFocus={(e) => e.target.select()}
      onClick={(e) => e.stopPropagation()}
      onCompositionStart={() => {
        composingRef.current = true;
      }}
      onCompositionEnd={() => {
        composingRef.current = false;
        // 记录合成结束时刻。紧随其后（同一次按键）到达的 Enter keydown 视为
        // 「确认合成」而非「提交重命名」，需吞掉。用时间戳而非布尔位，可自动过期，
        // 避免合成被点击/空格等非 Enter 方式结束后误吞掉之后一次正常 Enter。
        compositionEndedAtRef.current =
          (typeof performance !== "undefined" && performance.now()) || Date.now();
      }}
      onKeyDown={(e) => {
        const native = e.nativeEvent || e;
        // 合成进行中：isComposing 为 true，或 keyCode 229（IME 占位键）
        if (composingRef.current || e.isComposing || native.isComposing || native.keyCode === 229) {
          return;
        }
        if (e.key === "Enter") {
          const now = (typeof performance !== "undefined" && performance.now()) || Date.now();
          // 合成刚结束（同一次 Enter 既确认了 IME 又冒到这里），吞掉这次提交
          if (now - compositionEndedAtRef.current < 50) {
            compositionEndedAtRef.current = 0;
            e.preventDefault();
            return;
          }
          e.preventDefault();
          onCommit();
        } else if (e.key === "Escape") {
          e.preventDefault();
          onCancel();
        }
      }}
      onBlur={() => onCommit()}
    />
  );
}

function FlowDocTreeRows({
  tree,
  parentId,
  depth,
  expanded,
  toggle,
  activeDocId,
  openDocIdSet,
  subtreeContainsOpenDoc,
  onOpenDocument,
  onPickDocument,
  rowApi,
  revealHighlightId,
  visibleIds,
}) {
  const children = useMemo(
    () => {
      const parentNode = tree.find((n) => String(n.id) === String(parentId));
      const all = sortSiblings(tree.filter((n) => n.parentId == parentId), parentNode);
      return visibleIds ? all.filter((n) => visibleIds.has(String(n.id))) : all;
    },
    [tree, parentId, visibleIds],
  );

  const editable = !!rowApi?.enabled;

  return (
    <>
      {children.map((node) => {
        const isOpenableDoc = isOpenableDocType(node.type);
        const open = expanded.has(String(node.id));
        const hasKids = treeNodeHasChildren(tree, node.id);
        const label = itemLabel(node);
        const active = isOpenableDoc && idEq(node.id, activeDocId);
        const isOpenTab = isOpenableDoc && openDocIdSet.has(String(node.id));
        const dotEligible = shouldShowOpenDotMarker(tree, node, expanded, subtreeContainsOpenDoc);
        const showOpenDotMarker = dotEligible && !isOpenTab;
        const isEditingRow = editable && rowApi.editingId != null && idEq(rowApi.editingId, node.id);
        const dragging = editable && rowApi.draggedId != null && idEq(rowApi.draggedId, node.id);
        const dropPos =
          editable && rowApi.dropTarget && idEq(rowApi.dropTarget.id, node.id)
            ? rowApi.dropTarget.position
            : null;

        return (
          <React.Fragment key={node.id}>
            <div
              className={`cowriter-flowdoc-tree-row${active ? " cowriter-flowdoc-tree-row--active" : ""}${
                isOpenTab ? " cowriter-flowdoc-tree-row--open-tab" : ""
              }${showOpenDotMarker ? " cowriter-flowdoc-tree-row--open-path" : ""}${
                dragging ? " cowriter-flowdoc-tree-row--dragging" : ""
              }${dropPos ? ` cowriter-flowdoc-tree-row--drop-${dropPos}` : ""}${
                revealHighlightId != null && idEq(revealHighlightId, node.id)
                  ? " cowriter-flowdoc-tree-row--reveal-flash"
                  : ""
              }`}
              data-fdt-id={String(node.id)}
              style={{ "--fdt-indent": `${depth * 14}px`, paddingLeft: "var(--fdt-indent)" }}
              draggable={editable && !isEditingRow}
              onDragStart={editable && !isEditingRow ? (e) => rowApi.onRowDragStart(e, node.id) : undefined}
              onDragOver={editable ? (e) => rowApi.onRowDragOver(e, node.id) : undefined}
              onDragEnd={editable ? rowApi.onRowDragEnd : undefined}
              onDrop={editable ? (e) => rowApi.onRowDrop(e, node.id) : undefined}
              onContextMenu={editable ? (e) => rowApi.onRowContextMenu(e, node.id) : undefined}
            >
              {hasKids ? (
                <button
                  type="button"
                  className={`cowriter-flowdoc-tree-chevron${open ? " cowriter-flowdoc-tree-chevron--open" : ""}`}
                  aria-label={open ? "折叠" : "展开"}
                  aria-expanded={open}
                  onClick={() => toggle(node.id)}
                >
                  <ChevronRight className="cowriter-flowdoc-tree-chevron-icon" size={14} strokeWidth={2} aria-hidden />
                </button>
              ) : (
                <span className="cowriter-flowdoc-tree-chevron-spacer" aria-hidden />
              )}
              <span className="cowriter-flowdoc-tree-icon" aria-hidden>
                <FlowDocTreeDocGlyph nodeType={node.type} hasKids={hasKids} branchOpen={open} />
              </span>
              <div className="cowriter-flowdoc-tree-label-with-marker">
                {isEditingRow ? (
                  <FlowDocTreeRenameInput
                    value={rowApi.editingValue}
                    onChange={rowApi.setEditingValue}
                    onCommit={rowApi.commitRename}
                    onCancel={rowApi.cancelRename}
                  />
                ) : isOpenableDoc ? (
                  <button
                    type="button"
                    className="cowriter-flowdoc-tree-label-btn"
                    title={label}
                    onClick={(e) => {
                      if (onPickDocument) {
                        e.preventDefault();
                        onPickDocument(String(node.id), { label });
                        return;
                      }
                      // 单击：预览方式打开（VS Code 语义）；不支持预览的调用方忽略 opts 即为原行为
                      if (onOpenDocument) onOpenDocument(node.id, e, { preview: true });
                    }}
                    onDoubleClick={(e) => {
                      if (onPickDocument) return;
                      // 双击：常驻方式打开（此前的单击已按预览打开，这里再开一次转常驻）
                      if (onOpenDocument) onOpenDocument(node.id, e, { preview: false });
                    }}
                  >
                    {label}
                  </button>
                ) : (
                  <span className="cowriter-flowdoc-tree-label">{label}</span>
                )}
                {isEditingRow ? null : showOpenDotMarker ? (
                  <span className="cowriter-flowdoc-tree-open-marker" aria-hidden>
                    ·
                  </span>
                ) : active ? (
                  <span className="cowriter-flowdoc-tree-active-check" aria-label="当前选中的标签" title="当前标签">
                    <Check className="cowriter-flowdoc-tree-active-check-icon" size={11} strokeWidth={2} aria-hidden />
                  </span>
                ) : null}
              </div>
              {editable && !isEditingRow ? (
                <button
                  type="button"
                  className={`cowriter-flowdoc-tree-row-more${
                    rowApi.ctxMenuNodeId != null && idEq(rowApi.ctxMenuNodeId, node.id)
                      ? " cowriter-flowdoc-tree-row-more--menu-open"
                      : ""
                  }`}
                  draggable={false}
                  aria-label="更多操作"
                  title="更多操作"
                  aria-haspopup="menu"
                  // 与右键同一入口：openRowContextMenu 自行由 currentTarget 上溯到行并按行几何定位
                  onClick={(e) => rowApi.onRowContextMenu(e, node.id)}
                >
                  <MoreHorizontal size={14} strokeWidth={2} aria-hidden />
                </button>
              ) : null}
            </div>
            {hasKids && open ? (
              <FlowDocTreeRows
                tree={tree}
                parentId={node.id}
                depth={depth + 1}
                expanded={expanded}
                toggle={toggle}
                activeDocId={activeDocId}
                openDocIdSet={openDocIdSet}
                subtreeContainsOpenDoc={subtreeContainsOpenDoc}
                onOpenDocument={onOpenDocument}
                onPickDocument={onPickDocument}
                rowApi={rowApi}
                revealHighlightId={revealHighlightId}
                visibleIds={visibleIds}
              />
            ) : null}
          </React.Fragment>
        );
      })}
    </>
  );
}

/** 文档树本地缓存（stale-while-revalidate）：打开侧栏先显示上次的树，后台请求回来再覆盖。 */
function readCachedTree(cacheKey) {
  if (!cacheKey) return null;
  try {
    const o = lsGetJSON(LS_KEYS.doctreeCachePrefix + cacheKey, null);
    return o && Array.isArray(o.flat) ? o : null;
  } catch {
    return null;
  }
}
function writeCachedTree(cacheKey, data) {
  if (!cacheKey) return;
  try {
    lsSetJSON(LS_KEYS.doctreeCachePrefix + cacheKey, data);
  } catch {
    /* 失败忽略，缓存只是加速 */
  }
}

/**
 * FlowDoc 文档树（与 DocTreeManager / tx API 一致）。drawer：侧滑；dialog：居中模态（如输入区选文）。
 * @param {'drawer'|'dialog'} [props.presentation]
 * @param {(docId: string, detail: { label: string }) => void} [props.onPickDocument] 若提供，点击文档走选取而非 onOpenDocument
 */
export default function CowriterFlowDocTreeSidebar({
  open,
  onClose,
  treeManager,
  activeDocId,
  openDocIds = [],
  onOpenDocument,
  onPickDocument,
  presentation = "drawer",
  panelId,
  pickPanelTitle,
  /** 缓存键（如 user@server）：传入即启用本地树缓存，打开先显示缓存、后台请求回来覆盖。 */
  cacheKey = null,
  /** 头部标题槽（React node，可选）：传入时不渲染文本标题，改渲染此节点（如三态切换器）。 */
  headerSlot = null,
  /** 对话级偏好：active 文档变化时是否自动展开路径+滚动定位（false 时树保持原位不跟随切 tab）。 */
  autoRevealActive = true,
  /** tab 右键「在文件树中定位」请求（{docId,nonce}|null）：展开路径+滚动+短暂高亮，处理后回调 onRevealed。 */
  revealTarget = null,
  onRevealed = null,
  /**
   * 行右键菜单的宿主追加项：`[{ key, label, onClick(nodeId, node) }]`，渲染在「重命名/删除」那组之上。
   * 与 flowtask-core FlowChart 的 nodeContextMenuExtras 同一套约定——树本身不认业务语义（如「引用到对话」），
   * 由宿主注入标签 + 回调。只对具体节点生效，根/空白右键菜单不显示。
   */
  rowContextMenuExtras = [],
}) {
  const [flat, setFlat] = useState(() => readCachedTree(cacheKey)?.flat || []);
  const [rootId, setRootId] = useState(() => readCachedTree(cacheKey)?.rootId ?? null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  // 展开态也从缓存恢复：否则重挂载时树先全折叠、再逐级展开到当前文档，那个「重建」过程看起来像在加载
  const [expanded, setExpanded] = useState(
    () => new Set((readCachedTree(cacheKey)?.expanded || []).map(String)),
  );
  const [query, setQuery] = useState("");
  const searchInputRef = useRef(null);
  useEffect(() => {
    if (open && presentation === "dialog") searchInputRef.current?.focus();
  }, [open, presentation]);
  const treeListRef = useRef(null);
  // 供 load 判断「当前是否已有可显示的数据」而不进 deps（避免每次 flat 变都重建 load）
  const flatRef = useRef(flat);
  useEffect(() => {
    flatRef.current = flat;
  }, [flat]);

  // 展开态变化时同步进缓存，下次挂载即以同样的展开层级瞬间显示（避免折叠→展开的重建感）
  useEffect(() => {
    if (!cacheKey) return;
    writeCachedTree(cacheKey, { ...(readCachedTree(cacheKey) || {}), expanded: [...expanded] });
  }, [expanded, cacheKey]);

  const load = useCallback(async () => {
    if (!treeManager) return;
    // stale-while-revalidate：已有可显示数据（缓存/上次结果）时不进 loading 空态，仅后台刷新
    const hasData = flatRef.current.length > 0;
    if (!hasData) setLoading(true);
    setError(null);
    try {
      const root = await treeManager.getRootFolder();
      const tree = await treeManager.getTree();
      const nextFlat = Array.isArray(tree) ? tree : [];
      const nextRootId = root?.id ?? null;
      setRootId(nextRootId);
      setFlat(nextFlat);
      setExpanded((prev) => {
        const next = new Set([...prev].map((x) => String(x)));
        if (root?.id != null) next.add(String(root.id));
        return next;
      });
      writeCachedTree(cacheKey, {
        ...(readCachedTree(cacheKey) || {}),
        rootId: nextRootId,
        flat: nextFlat,
      });
    } catch (e) {
      // 请求失败时若已有缓存/旧数据，保留显示、吞掉错误；只有完全没东西可显示时才报错清空
      if (!flatRef.current.length) {
        setFlat([]);
        setRootId(null);
        setError(e?.message || "加载文档树失败");
      }
    } finally {
      setLoading(false);
    }
  }, [treeManager, cacheKey]);

  const normalizedOpenDocIds = useMemo(() => {
    if (!Array.isArray(openDocIds)) return [];
    return [...new Set(openDocIds.filter((id) => id != null && id !== "").map(String))];
  }, [openDocIds]);

  const openDocIdsFingerprint = useMemo(() => [...normalizedOpenDocIds].sort().join("\u001e"), [normalizedOpenDocIds]);

  /** 搜索：实时按节点名称过滤树；命中后保留祖先路径并自动展开（仅 dialog 选择器模式渲染搜索框）。 */
  const filterSets = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q || !flat.length) return null;
    const byId = new Map();
    for (const n of flat) if (n?.id != null) byId.set(String(n.id), n);
    const matched = new Set();
    for (const n of flat) {
      const name = itemLabel(n).toLowerCase();
      if (name && name.includes(q)) matched.add(String(n.id));
    }
    const visible = new Set(matched);
    for (const mid of matched) {
      let cur = byId.get(mid);
      while (cur && cur.parentId != null) {
        const pid = String(cur.parentId);
        if (visible.has(pid)) break;
        visible.add(pid);
        cur = byId.get(pid);
      }
    }
    if (rootId != null) visible.add(String(rootId));
    return { matched, visible };
  }, [query, flat, rootId]);

  useEffect(() => {
    if (!filterSets) return;
    setExpanded((prev) => {
      const next = new Set([...prev].map((x) => String(x)));
      for (const id of filterSets.visible) next.add(id);
      return next;
    });
  }, [filterSets]);

  /** 关闭时复位搜索词，避免下次打开残留上次的过滤 */
  useEffect(() => {
    if (open) return;
    setQuery("");
  }, [open]);

  /** 侧边栏打开时：初次加载；已打开标签集合变化时重新拉树，否则 flat 可能不含新文档节点，路径 · 会不准 */
  useEffect(() => {
    if (!open) return;
    void load();
  }, [open, load, openDocIdsFingerprint]);

  useEffect(() => {
    if (!open) return undefined;
    const onTreeChanged = () => {
      void load();
    };
    window.addEventListener("flowdocDocTreeChanged", onTreeChanged);
    return () => window.removeEventListener("flowdocDocTreeChanged", onTreeChanged);
  }, [open, load]);

  /** 切换当前文档或树刷新时：展开通向该文档的路径（之后用户可手动折叠任意节点，含当前分支）。
   *  受对话级偏好 autoRevealActive 门控：关闭后树不跟随切 tab 移动（右键菜单可手动定位）。 */
  useEffect(() => {
    if (!autoRevealActive) return;
    if (!flat.length || rootId == null || activeDocId == null || activeDocId === "") return;
    const ancestorIds = ancestorFolderIdsToReveal(flat, rootId, activeDocId);
    setExpanded((prev) => {
      const next = new Set([...prev].map((x) => String(x)));
      next.add(String(rootId));
      for (const id of ancestorIds) next.add(String(id));
      return next;
    });
  }, [flat, rootId, activeDocId, autoRevealActive]);

  useLayoutEffect(() => {
    if (!autoRevealActive) return;
    if (!open || loading || !treeListRef.current || activeDocId == null || activeDocId === "") return;
    const row = treeListRef.current.querySelector(".cowriter-flowdoc-tree-row--active");
    row?.scrollIntoView?.({ block: "center", behavior: "smooth" });
  }, [open, loading, flat, rootId, activeDocId, expanded, autoRevealActive]);

  /** 「在文件树中定位」请求：展开目标路径 + 标记高亮行（滚动在下方 layout effect，等展开渲染后执行）。
   *  树尚未加载时不消费请求（revealTarget 保留），flat 就绪后本 effect 重跑再定位。 */
  const revealNonce = revealTarget?.nonce;
  const [revealFlashId, setRevealFlashId] = useState(null);
  useEffect(() => {
    if (revealNonce == null) return;
    const target = String(revealTarget?.docId || "").trim();
    if (!target) {
      onRevealed?.();
      return;
    }
    if (!flat.length || rootId == null) return;
    if (!flat.some((n) => idEq(n.id, target))) {
      // 树里没有该节点（如本地草稿 tab）：直接消费请求，不定位
      onRevealed?.();
      return;
    }
    const ancestorIds = ancestorFolderIdsToReveal(flat, rootId, target);
    setExpanded((prev) => {
      const next = new Set([...prev].map((x) => String(x)));
      next.add(String(rootId));
      for (const id of ancestorIds) next.add(String(id));
      return next;
    });
    setRevealFlashId(target);
    onRevealed?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 仅按 nonce/树就绪触发；onRevealed 由宿主保证稳定
  }, [revealNonce, flat, rootId]);

  useLayoutEffect(() => {
    if (revealFlashId == null || !treeListRef.current) return undefined;
    const row = treeListRef.current.querySelector(`[data-fdt-id="${CSS.escape(String(revealFlashId))}"]`);
    row?.scrollIntoView?.({ block: "center", behavior: "smooth" });
    const t = window.setTimeout(() => setRevealFlashId(null), 1600);
    return () => window.clearTimeout(t);
  }, [revealFlashId, flat, expanded]);

  const toggle = useCallback((id) => {
    const sid = String(id);
    setExpanded((prev) => {
      const next = new Set([...prev].map((x) => String(x)));
      if (next.has(sid)) next.delete(sid);
      else next.add(sid);
      return next;
    });
  }, []);

  // ================= 拖拽移动 / 右键菜单 / 内联重命名 =================
  // 选取模式（onPickDocument）为只读文档选择器，不启用增删改；仅抽屉目录可编辑。
  const editable = !onPickDocument;

  // 操作失败的轻量提示（自动消失）
  const [flashMsg, setFlashMsg] = useState(null);
  const flashTimerRef = useRef(null);
  const flash = useCallback((msg) => {
    setFlashMsg(msg);
    if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
    flashTimerRef.current = setTimeout(() => setFlashMsg(null), 2600);
  }, []);
  useEffect(
    () => () => {
      if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
    },
    [],
  );

  // 变更后广播事件，本组件（及其它文档树监听方）据此重新拉树，保持单次刷新
  const notifyTreeChanged = useCallback(() => {
    try {
      window.dispatchEvent(new CustomEvent("flowdocDocTreeChanged"));
    } catch {
      /* ignore */
    }
  }, []);

  // ---- 拖拽 ----
  const draggedIdRef = useRef(null);
  const [draggedId, setDraggedId] = useState(null);
  const [dropTarget, setDropTarget] = useState(null); // { id, position: 'before'|'after'|'inside' }

  // nodeId 是否为 ancestorId 的后代（沿 parentId 上溯），用于禁止拖入自身子树
  const isDescendantOf = useCallback(
    (ancestorId, nodeId) => {
      let cur = flat.find((n) => idEq(n.id, nodeId));
      let guard = 0;
      while (cur && guard++ < 8192) {
        if (idEq(cur.parentId, ancestorId)) return true;
        cur = flat.find((n) => idEq(n.id, cur.parentId));
      }
      return false;
    },
    [flat],
  );

  const clearDrag = useCallback(() => {
    draggedIdRef.current = null;
    setDraggedId(null);
    setDropTarget(null);
  }, []);

  const handleRowDragStart = useCallback((e, nodeId) => {
    const sid = String(nodeId);
    draggedIdRef.current = sid;
    setDraggedId(sid);
    try {
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", sid);
    } catch {
      /* ignore */
    }
  }, []);

  const handleRowDragEnd = useCallback(() => {
    clearDrag();
  }, [clearDrag]);

  const handleRowDragOver = useCallback(
    (e, nodeId) => {
      const dragged = draggedIdRef.current;
      if (dragged == null) return;
      const sid = String(nodeId);
      // 拖到自身或自身子树上：禁止
      if (idEq(sid, dragged) || isDescendantOf(dragged, sid)) {
        e.preventDefault();
        e.dataTransfer.dropEffect = "none";
        setDropTarget(null);
        return;
      }
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      const target = flat.find((n) => idEq(n.id, sid));
      // FlowDoc 的文档节点可以挂子文档，任何节点都可以拖入其内
      const canInside = !!target;
      const rect = e.currentTarget.getBoundingClientRect();
      const y = e.clientY - rect.top;
      const h = rect.height || 30;
      let position;
      if (canInside) position = y < h * 0.3 ? "before" : y > h * 0.7 ? "after" : "inside";
      else position = y < h * 0.5 ? "before" : "after";
      setDropTarget((prev) =>
        prev && idEq(prev.id, sid) && prev.position === position ? prev : { id: sid, position },
      );
    },
    [flat, isDescendantOf],
  );

  const handleRowDrop = useCallback(
    async (e, nodeId) => {
      e.preventDefault();
      e.stopPropagation();
      const dragged = draggedIdRef.current;
      const dt = dropTarget;
      clearDrag();
      if (dragged == null || !dt || !idEq(dt.id, nodeId)) return;
      const draggedNode = flat.find((n) => idEq(n.id, dragged));
      const targetNode = flat.find((n) => idEq(n.id, dt.id));
      if (!draggedNode || !targetNode) return;
      if (idEq(dragged, dt.id) || isDescendantOf(dragged, dt.id)) return;

      const newParentId =
        dt.position === "inside"
          ? String(targetNode.id)
          : targetNode.parentId != null
            ? String(targetNode.parentId)
            : rootId != null
              ? String(rootId)
              : null;
      if (newParentId == null) return;

      try {
        if (!idEq(draggedNode.parentId, newParentId)) {
          await treeManager.moveItem(dragged, newParentId);
        }
        if (dt.position !== "inside") {
          const parentNode = flat.find((n) => idEq(n.id, newParentId));
          const siblings = sortSiblings(flat.filter((n) => idEq(n.parentId, newParentId)), parentNode)
            .map((n) => String(n.id))
            .filter((id) => id !== String(dragged));
          const targetIndex = siblings.indexOf(String(dt.id));
          const at =
            targetIndex < 0 ? siblings.length : dt.position === "before" ? targetIndex : targetIndex + 1;
          const newSiblings = [...siblings.slice(0, at), String(dragged), ...siblings.slice(at)];
          await treeManager.updateChildrenOrder(newParentId, newSiblings);
        }
        setExpanded((prev) => {
          const next = new Set([...prev].map(String));
          next.add(newParentId);
          return next;
        });
        notifyTreeChanged();
      } catch (err) {
        flash(err?.message || "移动失败");
      }
    },
    [dropTarget, flat, rootId, treeManager, isDescendantOf, clearDrag, notifyTreeChanged, flash],
  );

  // ---- 右键菜单 ----
  // 锚点而非最终坐标：{ x, y, flipY, align: 'right'|'left', nodeId }
  //   行菜单 align='right' —— 菜单右缘对齐行右缘、顶边贴行下缘（不跟指针，右键与「…」按钮同一落点）
  //   空白处菜单 align='left' —— 经典的「在指针处弹出」
  // 实际 top/left 由下方 layout effect 依菜单实测尺寸夹回视口内。
  const [ctxMenu, setCtxMenu] = useState(null);
  const [ctxMenuPos, setCtxMenuPos] = useState(null); // { top, left } | null（未定位前不可见）
  const ctxMenuRef = useRef(null);

  const openRowContextMenu = useCallback((e, nodeId) => {
    e.preventDefault();
    e.stopPropagation();
    // 右键：currentTarget 即行本身；「…」按钮：沿 DOM 上溯到所属行 → 两者锚点一致
    const rowEl = e.currentTarget?.closest?.(".cowriter-flowdoc-tree-row") || e.currentTarget || null;
    const r = rowEl?.getBoundingClientRect?.();
    setCtxMenu(
      r
        ? { x: r.right, y: r.bottom, flipY: r.top, align: "right", nodeId: String(nodeId) }
        : // 取不到行几何时退回指针处（理论上不会走到）
          { x: e.clientX || 0, y: e.clientY || 0, flipY: e.clientY || 0, align: "left", nodeId: String(nodeId) },
    );
  }, []);

  const openRootContextMenu = useCallback((e) => {
    // 命中某行的右键由行处理器（stopPropagation）拦下，这里只处理空白区域 → 顶层新建
    if (e.target && e.target.closest && e.target.closest(".cowriter-flowdoc-tree-row")) return;
    e.preventDefault();
    setCtxMenu({ x: e.clientX, y: e.clientY, flipY: e.clientY, align: "left", nodeId: null });
  }, []);

  /** 菜单实测尺寸 → 夹回视口：水平按 align 对齐锚点 x，下方放不下时翻到行/指针上方。
   *  定位前菜单以 (0,0) + visibility:hidden 渲染，避免贴视口右缘时 shrink-to-fit 量出错误宽度。 */
  useLayoutEffect(() => {
    if (!ctxMenu) {
      setCtxMenuPos(null);
      return;
    }
    const el = ctxMenuRef.current;
    if (!el) return;
    const { width, height } = el.getBoundingClientRect();
    const margin = 8;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const left = Math.max(
      margin,
      Math.min(ctxMenu.align === "right" ? ctxMenu.x - width : ctxMenu.x, vw - width - margin),
    );
    let top = ctxMenu.y + 2;
    if (top + height > vh - margin) top = Math.max(margin, ctxMenu.flipY - height - 2);
    setCtxMenuPos({ top: Math.round(top), left: Math.round(left) });
  }, [ctxMenu]);

  useEscClaim(!!ctxMenu);
  useEffect(() => {
    if (!ctxMenu) return undefined;
    const close = () => setCtxMenu(null);
    const onKey = (ev) => {
      if (ev.key === "Escape") setCtxMenu(null);
    };
    window.addEventListener("mousedown", close);
    window.addEventListener("resize", close);
    window.addEventListener("keydown", onKey);
    // 菜单锚在行上，滚动后就与该行脱节了 → 直接关闭（capture 以捕获树列表内部滚动）
    window.addEventListener("scroll", close, true);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("resize", close);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("scroll", close, true);
    };
  }, [ctxMenu]);

  // ---- 内联重命名 ----
  const [editingId, setEditingId] = useState(null);
  const [editingValue, setEditingValue] = useState("");

  const beginRename = useCallback(
    (nodeId) => {
      const node = flat.find((n) => idEq(n.id, nodeId));
      setEditingId(String(nodeId));
      setEditingValue(node ? itemLabel(node) : "");
    },
    [flat],
  );

  const cancelRename = useCallback(() => {
    setEditingId(null);
    setEditingValue("");
  }, []);

  const commitRename = useCallback(async () => {
    const id = editingId;
    if (id == null) return;
    const val = editingValue.trim();
    const node = flat.find((n) => idEq(n.id, id));
    setEditingId(null);
    if (!val || !node || val === itemLabel(node)) return;
    try {
      await treeManager.updateDocTitle(id, val);
      notifyTreeChanged();
    } catch (err) {
      flash(err?.message || "重命名失败");
    }
  }, [editingId, editingValue, flat, treeManager, notifyTreeChanged, flash]);

  // ---- 新建子节点 / 删除 ----
  const handleCreateChild = useCallback(
    async (parentNodeId, kind) => {
      const parent = parentNodeId == null ? (rootId != null ? String(rootId) : null) : String(parentNodeId);
      if (parent == null) {
        flash("文档树尚未加载");
        return;
      }
      const defaultName = kind === "folder" ? "新建文件夹" : "新建文档";
      try {
        const created =
          kind === "folder"
            ? await treeManager.createFolder(defaultName, parent)
            : await treeManager.createDoc(defaultName, parent);
        setExpanded((prev) => {
          const next = new Set([...prev].map(String));
          next.add(parent);
          return next;
        });
        // 新建后进入重命名：刷新后该行会渲染出输入框（editingId 跨刷新保留）
        if (created?.id != null) {
          setEditingId(String(created.id));
          setEditingValue(defaultName);
        }
        notifyTreeChanged();
      } catch (err) {
        flash(err?.message || "创建失败");
      }
    },
    [rootId, treeManager, notifyTreeChanged, flash],
  );

  const handleDelete = useCallback(
    async (nodeId) => {
      const node = flat.find((n) => idEq(n.id, nodeId));
      if (!node) return;
      const hasKids = treeNodeHasChildren(flat, node.id);
      const msg = `确定删除「${itemLabel(node)}」${hasKids ? "及其全部子项" : ""}？此操作不可撤销。`;
      // eslint-disable-next-line no-alert
      if (!window.confirm(msg)) return;
      try {
        await treeManager.deleteItem(nodeId);
        notifyTreeChanged();
      } catch (err) {
        flash(err?.message || "删除失败");
      }
    },
    [flat, treeManager, notifyTreeChanged, flash],
  );

  const rowApi = useMemo(
    () => ({
      enabled: editable,
      draggedId,
      dropTarget,
      onRowDragStart: handleRowDragStart,
      onRowDragOver: handleRowDragOver,
      onRowDragEnd: handleRowDragEnd,
      onRowDrop: handleRowDrop,
      onRowContextMenu: openRowContextMenu,
      // 菜单打开期间该行的「…」保持可见（否则鼠标移到菜单上后按钮就隐藏了）
      ctxMenuNodeId: ctxMenu?.nodeId ?? null,
      editingId,
      editingValue,
      setEditingValue,
      commitRename,
      cancelRename,
    }),
    [
      editable,
      draggedId,
      dropTarget,
      handleRowDragStart,
      handleRowDragOver,
      handleRowDragEnd,
      handleRowDrop,
      openRowContextMenu,
      ctxMenu,
      editingId,
      editingValue,
      commitRename,
      cancelRename,
    ],
  );

  const openDocIdSet = useMemo(() => new Set(normalizedOpenDocIds), [normalizedOpenDocIds]);

  const subtreeContainsOpenDoc = useMemo(
    () =>
      !flat.length || rootId == null
        ? new Map()
        : buildSubtreeContainsOpenDocLookup(flat, rootId, normalizedOpenDocIds),
    [flat, rootId, normalizedOpenDocIds],
  );

  const resolvedPanelId = panelId || "cowriter-flowdoc-tree-panel";
  const isDialog = presentation === "dialog";
  const headerTitle =
    pickPanelTitle != null && String(pickPanelTitle).trim()
      ? String(pickPanelTitle).trim()
      : onPickDocument
        ? "选择 FlowDoc 文档"
        : "文档目录";

  /* dialog（输入区加号 → 选文档）是视口级居中模态，但调用点在 .chat-composer-wrap 里——那层
     position:relative + z-index:1 自成层叠上下文，会把内部 z-index:10050 整个夹到宿主的第 1 层，
     于是被左栏任何 z-index≥2 的东西盖住（Cocoder git 视图 15 / 文档树抽屉 19-20 / 分栏把手 20…）。
     故 dialog 形态 portal 到 body 逃出夹层；drawer 形态仍就地渲染（它本就该跟着分栏走）。 */
  const wrapDialogPortal = (node) => (isDialog ? createPortal(node, document.body) : node);

  return wrapDialogPortal(
    <>
      <div
        className={`cowriter-flowdoc-tree-backdrop${open ? " cowriter-flowdoc-tree-backdrop--visible" : ""}${
          isDialog ? " cowriter-flowdoc-tree-backdrop--fixed" : ""
        }`}
        aria-hidden={!open}
        {...backdropDismiss(onClose)}
      />
      <div
        id={resolvedPanelId}
        className={`cowriter-flowdoc-tree-panel${open ? " cowriter-flowdoc-tree-panel--open" : ""}${
          isDialog ? " cowriter-flowdoc-tree-panel--dialog cowriter-flowdoc-tree-panel--search" : ""
        }`}
        role="dialog"
        aria-modal={isDialog ? "true" : "false"}
        aria-label={headerTitle}
        aria-hidden={!open}
      >
        <div className="cowriter-flowdoc-tree-panel-header">
          {headerSlot ? (
            <div className="cowriter-flowdoc-tree-panel-header-slot">{headerSlot}</div>
          ) : (
            <span className="cowriter-flowdoc-tree-panel-title">{headerTitle}</span>
          )}
          <button
            type="button"
            className="cowriter-flowdoc-tree-panel-close"
            onClick={onClose}
            aria-label="关闭文档树"
            title="关闭"
          >
            <X size={16} strokeWidth={2} aria-hidden />
          </button>
        </div>
        <div
          className="cowriter-flowdoc-tree-panel-body"
          onContextMenu={editable ? openRootContextMenu : undefined}
        >
          {isDialog ? (
            <div className="cowriter-flowdoc-tree-search-sticky">
              <div className="cowriter-flowdoc-tree-search">
                <Search
                  className="cowriter-flowdoc-tree-search-icon"
                  size={14}
                  strokeWidth={2}
                  aria-hidden
                />
                <input
                  ref={searchInputRef}
                  type="text"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="搜索文档"
                  aria-label="搜索文档"
                />
                {query ? (
                  <button
                    type="button"
                    className="cowriter-flowdoc-tree-search-clear"
                    onClick={() => setQuery("")}
                    aria-label="清空搜索"
                    title="清空"
                  >
                    <X size={12} strokeWidth={2} aria-hidden />
                  </button>
                ) : null}
              </div>
            </div>
          ) : null}
          {rootId && flat.length ? (
            // 有数据（缓存或已加载）就显示，后台刷新时不闪空态
            filterSets && filterSets.matched.size === 0 ? (
              <p className="cowriter-flowdoc-tree-hint">无匹配文档</p>
            ) : (
              <div className="cowriter-flowdoc-tree-list" ref={treeListRef}>
                <FlowDocTreeRows
                  tree={flat}
                  parentId={rootId}
                  depth={0}
                  expanded={expanded}
                  toggle={toggle}
                  activeDocId={activeDocId}
                  openDocIdSet={openDocIdSet}
                  subtreeContainsOpenDoc={subtreeContainsOpenDoc}
                  onOpenDocument={onOpenDocument}
                  onPickDocument={onPickDocument}
                  rowApi={rowApi}
                  revealHighlightId={revealFlashId}
                  visibleIds={filterSets?.visible || null}
                />
              </div>
            )
          ) : loading ? (
            <p className="cowriter-flowdoc-tree-hint">加载中…</p>
          ) : error ? (
            <p className="cowriter-flowdoc-tree-error">{error}</p>
          ) : (
            <p className="cowriter-flowdoc-tree-hint">暂无文档</p>
          )}
        </div>
        {flashMsg ? <div className="cowriter-flowdoc-tree-flash">{flashMsg}</div> : null}
      </div>
      {editable && ctxMenu
        ? createPortal(
            <div
              ref={ctxMenuRef}
              className="cowriter-flowdoc-tree-context-menu"
              style={{
                top: ctxMenuPos ? ctxMenuPos.top : 0,
                left: ctxMenuPos ? ctxMenuPos.left : 0,
                visibility: ctxMenuPos ? undefined : "hidden",
              }}
              role="menu"
              onMouseDown={(e) => e.stopPropagation()}
              onContextMenu={(e) => e.preventDefault()}
            >
              <button
                type="button"
                className="cowriter-flowdoc-tree-context-menu-item"
                onClick={() => {
                  const p = ctxMenu.nodeId;
                  setCtxMenu(null);
                  void handleCreateChild(p, "document");
                }}
              >
                <FilePlus size={13} strokeWidth={2} aria-hidden />
                <span>{ctxMenu.nodeId == null ? "新建文档" : "新建子文档"}</span>
              </button>
              <button
                type="button"
                className="cowriter-flowdoc-tree-context-menu-item"
                onClick={() => {
                  const p = ctxMenu.nodeId;
                  setCtxMenu(null);
                  void handleCreateChild(p, "folder");
                }}
              >
                <FolderPlus size={13} strokeWidth={2} aria-hidden />
                <span>{ctxMenu.nodeId == null ? "新建文件夹" : "新建子文件夹"}</span>
              </button>
              {ctxMenu.nodeId != null && rowContextMenuExtras.length > 0 ? (
                <>
                  <div className="cowriter-flowdoc-tree-context-menu-sep" aria-hidden />
                  {rowContextMenuExtras.map((x) => (
                    <button
                      key={x.key}
                      type="button"
                      className="cowriter-flowdoc-tree-context-menu-item"
                      onClick={() => {
                        const id = ctxMenu.nodeId;
                        setCtxMenu(null);
                        x.onClick?.(id, flat.find((n) => idEq(n?.id, id)) || null);
                      }}
                    >
                      <span>{x.label}</span>
                    </button>
                  ))}
                </>
              ) : null}
              {ctxMenu.nodeId != null ? (
                <>
                  <div className="cowriter-flowdoc-tree-context-menu-sep" aria-hidden />
                  <button
                    type="button"
                    className="cowriter-flowdoc-tree-context-menu-item"
                    onClick={() => {
                      const id = ctxMenu.nodeId;
                      setCtxMenu(null);
                      beginRename(id);
                    }}
                  >
                    <Pencil size={13} strokeWidth={2} aria-hidden />
                    <span>重命名</span>
                  </button>
                  <button
                    type="button"
                    className="cowriter-flowdoc-tree-context-menu-item cowriter-flowdoc-tree-context-menu-item--danger"
                    onClick={() => {
                      const id = ctxMenu.nodeId;
                      setCtxMenu(null);
                      void handleDelete(id);
                    }}
                  >
                    <Trash2 size={13} strokeWidth={2} aria-hidden />
                    <span>删除</span>
                  </button>
                </>
              ) : null}
            </div>,
            document.body,
          )
        : null}
    </>,
  );
}

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FileText } from "lucide-react";

import CowriterDocPane from "./CowriterDocPane.jsx";
import CowriterFlowDocTreeSidebar from "./CowriterFlowDocTreeSidebar.jsx";
import { FlowDocItemMetaProvider } from "../flops-chat-ui";
import { DocTreeManager } from "../tree/DocTreeManager.js";
import { readCowriterDocItemSnapshot } from "../flowdoc/cowriterDocItemSnapshot.js";
import { readCowriterChromeTextPreset } from "../utils/cowriterEditorChromePreset.js";
import { lsGet, lsGetJSON, lsSet, lsSetJSON, LS_KEYS } from "../lib/localSettings.js";
import "./docs-workspace.css";

const DEFAULT_TREE_WIDTH_PX = 260;
const MIN_TREE_WIDTH_PX = 180;
const MAX_TREE_WIDTH_PX = 420;

function clampTreeWidth(px) {
  const n = Number(px);
  if (!Number.isFinite(n)) return DEFAULT_TREE_WIDTH_PX;
  return Math.round(Math.min(MAX_TREE_WIDTH_PX, Math.max(MIN_TREE_WIDTH_PX, n)));
}

/**
 * Docs 独立工作区 —— 普通文档页：左侧文档树常驻，右侧文档区，正文居中排版（对齐 FlowDoc 独立站）。
 *
 * 与对话左栏的 Cowriter 模式共用同一批零件（CowriterFlowDocTreeSidebar + CowriterDocPane +
 * DocTreeManager），差别只在宿主与状态归属：
 *   - Cowriter：文档是对话的 companion，打开项随会话落库（cowriter_layout / flowtask 那套）；
 *   - 本页：文档就是主视图，没有会话可挂，打开项只记在本机偏好里（lsSet），
 *     conversationId 传空 —— 文档树/快照/Yjs 的 conversation_id 查询参数都是可选的，空即不带。
 *
 * 「反客为主」的另一半（右侧对话卡 ProjectChatDock）由宿主 ChatTab 渲染在本组件旁边，
 * 文档树行右键的「引用到对话」经 onPickDocRef 上抛，由宿主转成 hostRefRequest 交给卡里的对话。
 */
export default function DocsWorkspace({
  session,
  coreApi,
  /** 文档树行右键「引用到对话」：签名 ({ docId, title }) => void；不传则不渲染该菜单项 */
  onPickDocRef = null,
  /**
   * 右侧对话卡是否展开。卡是本页之外的兄弟节点（宿主 ChatTab 渲染），本组件够不着，
   * 但需要知道它在不在——在，则文档列右侧让出一道间隙，让卡与文档区之间有呼吸、
   * 顶栏那条下边线也就止于间隙、不再顶到卡上；不在，则文档区照常铺到右缘（否则边线会短一截，像没画完）。
   */
  chatDockOpen = false,
  conversationTitleById = null,
}) {
  const serverBaseUrl = String(session?.server_base_url || "").trim().replace(/\/$/, "");
  const token = String(session?.access_token || "").trim();

  const getAuthHeaders = useCallback(() => {
    const h = {};
    const tok = String(session?.access_token || "").trim();
    const dev = String(session?.device_id || "").trim();
    if (tok) h.Authorization = `Bearer ${tok}`;
    if (dev) h["X-Flops-Device-Id"] = dev;
    return h;
  }, [session]);

  const txBase = useMemo(
    () => (serverBaseUrl ? `${serverBaseUrl}/api/flowdoc/tx` : "/api/flowdoc/tx"),
    [serverBaseUrl],
  );

  /** 本页的树客户端：不带 conversation_id（文档树本就是用户级的，会话只是可选归属参数） */
  const treeManager = useMemo(
    () => new DocTreeManager({ getAuthHeaders, baseUrl: txBase }),
    [getAuthHeaders, txBase],
  );

  /**
   * 文档显示名的解析源。useFlowDocItemTitle（顶栏文档名、文档 tab 标签都用它）只认上层
   * FlowDocItemMetaProvider 注入的 fetchName；对话左栏那套由 ChatConversationPanel 提供，
   * 本页没有会话、原先就没铺这层 Provider —— 于是名字恒解析不出来，顶栏只好退回裸 doc id。
   * 这里用本页的树客户端补上：文档名本来就是树节点的 name，和左侧目录里显示的是同一个值。
   */
  const fetchDocItemName = useCallback(
    async (docId) => {
      try {
        const item = await treeManager.getItem(docId);
        const n = item?.name != null ? String(item.name).trim() : "";
        return n || null;
      } catch {
        return null;
      }
    },
    [treeManager],
  );

  /** 首帧 seed：文档区加载文档时写过的本地快照，命中就不必等一次往返（切文档时标题不闪占位）。 */
  const peekDocItemName = useCallback((docId) => {
    const n = readCowriterDocItemSnapshot(docId)?.name;
    const s = n != null ? String(n).trim() : "";
    return s || null;
  }, []);

  /* ── 打开的文档（本机偏好，无服务端布局桶） ── */
  const [openDocIds, setOpenDocIds] = useState(() => {
    const saved = lsGetJSON(LS_KEYS.docsWorkspaceOpenDocs, null);
    const ids = Array.isArray(saved?.docIds) ? saved.docIds.map(String).filter(Boolean) : [];
    return [...new Set(ids)];
  });
  const [activeDocId, setActiveDocId] = useState(() => {
    const saved = lsGetJSON(LS_KEYS.docsWorkspaceOpenDocs, null);
    const id = saved?.activeDocId != null ? String(saved.activeDocId).trim() : "";
    return id || null;
  });
  const openDocIdsRef = useRef(openDocIds);
  openDocIdsRef.current = openDocIds;

  useEffect(() => {
    lsSetJSON(LS_KEYS.docsWorkspaceOpenDocs, { docIds: openDocIds, activeDocId });
  }, [openDocIds, activeDocId]);

  /** 恢复的 active 已不在打开列表里（手改偏好/旧数据）→ 归位到第一条 */
  useEffect(() => {
    if (activeDocId && !openDocIds.includes(activeDocId)) {
      setActiveDocId(openDocIds.length ? openDocIds[0] : null);
    }
  }, [openDocIds, activeDocId]);

  const openDoc = useCallback((docId) => {
    const id = String(docId || "").trim();
    if (!id) return;
    setOpenDocIds((prev) => (prev.includes(id) ? prev : [...prev, id]));
    setActiveDocId(id);
  }, []);

  /** 关 tab 要连带算「下一个激活谁」：用 ref 快照算好再各自 set（同 ProjectChatDock.closeConversationTab） */
  const closeDoc = useCallback((docId) => {
    const id = String(docId || "").trim();
    if (!id) return;
    const prev = openDocIdsRef.current;
    const idx = prev.indexOf(id);
    if (idx < 0) return;
    const next = prev.filter((x) => x !== id);
    setOpenDocIds(next);
    setActiveDocId((cur) =>
      cur !== id ? cur : next.length > 0 ? next[Math.min(idx, next.length - 1)] : null,
    );
  }, []);

  const closeOtherDocs = useCallback((keepDocId) => {
    const id = String(keepDocId || "").trim();
    if (!id) return;
    setOpenDocIds((prev) => (prev.includes(id) ? [id] : prev));
    setActiveDocId(id);
  }, []);

  const reorderDocs = useCallback((fromIdx, toIdx) => {
    setOpenDocIds((prev) => {
      if (fromIdx < 0 || fromIdx >= prev.length) return prev;
      const next = [...prev];
      const [item] = next.splice(fromIdx, 1);
      next.splice(toIdx > fromIdx ? toIdx - 1 : toIdx, 0, item);
      return next.every((x, i) => x === prev[i]) ? prev : next;
    });
  }, []);

  /* ── 文档树列宽（本机偏好 + 右缘拖拽） ── */
  const [treeWidth, setTreeWidth] = useState(() =>
    clampTreeWidth(Number(lsGet(LS_KEYS.docsWorkspaceTreeWidth, DEFAULT_TREE_WIDTH_PX))),
  );
  const [treeResizing, setTreeResizing] = useState(false);
  const treeResizeStartXRef = useRef(0);
  const treeResizeStartWRef = useRef(0);
  const treeWidthRef = useRef(treeWidth);
  treeWidthRef.current = treeWidth;

  const onTreeResizeStart = useCallback((e) => {
    e.preventDefault();
    e.stopPropagation();
    treeResizeStartXRef.current = e.clientX;
    treeResizeStartWRef.current = treeWidthRef.current;
    setTreeResizing(true);
  }, []);

  useEffect(() => {
    if (!treeResizing) return undefined;
    const onMove = (e) => {
      setTreeWidth(clampTreeWidth(treeResizeStartWRef.current + (e.clientX - treeResizeStartXRef.current)));
    };
    const onUp = () => {
      setTreeResizing(false);
      lsSet(LS_KEYS.docsWorkspaceTreeWidth, String(treeWidthRef.current));
    };
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
    document.body.style.userSelect = "none";
    document.body.style.cursor = "col-resize";
    return () => {
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
      document.body.style.userSelect = "";
      document.body.style.cursor = "";
    };
  }, [treeResizing]);

  /** 编辑器字号档：与 Cowriter 共用同一份全局偏好（同一个人的排版口味，不分页面） */
  const [chromeTextPreset, setChromeTextPreset] = useState(() => readCowriterChromeTextPreset());
  useEffect(() => {
    lsSet(LS_KEYS.cowriterChromeTextPreset, chromeTextPreset);
  }, [chromeTextPreset]);

  /** tab 右键「在文件树中定位」：{docId,nonce}，nonce 保证同一文档重复定位也触发 */
  const [treeReveal, setTreeReveal] = useState(null);
  const treeRevealNonceRef = useRef(0);
  const requestRevealInTree = useCallback((docId) => {
    const id = String(docId || "").trim();
    if (!id) return;
    treeRevealNonceRef.current += 1;
    setTreeReveal({ docId: id, nonce: treeRevealNonceRef.current });
  }, []);

  /** 文档树行右键的宿主追加项：把该节点引用进右侧对话卡（对标项目页任务节点的「引用到对话」） */
  const treeRowMenuExtras = useMemo(() => {
    if (typeof onPickDocRef !== "function") return [];
    return [
      {
        key: "insert_doc_ref",
        label: "引用到对话",
        onClick: (nodeId, node) =>
          onPickDocRef({
            docId: nodeId,
            title: String(node?.name || node?.title || "").trim(),
          }),
      },
    ];
  }, [onPickDocRef]);

  const collabUser = useMemo(
    () =>
      session?.user_id
        ? {
            id: String(session.user_id),
            nickname:
              typeof session?.nickname === "string"
                ? session.nickname
                : typeof session?.display_name === "string"
                  ? session.display_name
                  : "",
          }
        : null,
    [session],
  );

  const treeCacheKey = `${session?.user_id || "anon"}@${serverBaseUrl}`;

  return (
    <div className={`docs-workspace${chatDockOpen ? " docs-workspace--with-dock" : ""}`}>
      <div
        className={`docs-workspace__tree cowriter-external-tree-wrap${
          treeResizing ? " docs-workspace__tree--resizing" : ""
        }`}
        style={{ width: `${treeWidth}px` }}
        aria-label="文档目录"
      >
        <CowriterFlowDocTreeSidebar
          open
          onClose={() => {}}
          treeManager={treeManager}
          activeDocId={activeDocId}
          openDocIds={openDocIds}
          onOpenDocument={openDoc}
          cacheKey={treeCacheKey}
          revealTarget={treeReveal}
          onRevealed={() => setTreeReveal(null)}
          rowContextMenuExtras={treeRowMenuExtras}
          draftsSectionMode="all"
          conversationTitleById={conversationTitleById}
        />
        <div
          className="cowriter-external-tree-resize-handle"
          onMouseDown={onTreeResizeStart}
          title="拖拽调整目录宽度"
          role="separator"
          aria-orientation="vertical"
          aria-valuenow={treeWidth}
        />
      </div>

      <div className="docs-workspace__doc" data-cowriter-chrome-text-preset={chromeTextPreset}>
        {openDocIds.length > 0 ? (
          <FlowDocItemMetaProvider
            conversationId=""
            fetchItemName={fetchDocItemName}
            peekItemName={peekDocItemName}
          >
          <CowriterDocPane
            openDocIds={openDocIds}
            activeDocId={activeDocId}
            conversationId=""
            serverBaseUrl={serverBaseUrl}
            getAuthHeaders={getAuthHeaders}
            token={token}
            collabUser={collabUser}
            onSelectDoc={setActiveDocId}
            onOpenDoc={openDoc}
            onCloseDoc={closeDoc}
            onCloseOtherDocs={closeOtherDocs}
            onReorderDocs={reorderDocs}
            onClosePane={() => closeDoc(activeDocId)}
            closePaneLabel="关闭当前文档"
            showSingleDocTitle
            onRequestRevealInTree={requestRevealInTree}
            chromeTextPreset={chromeTextPreset}
            onChromeTextPresetChange={setChromeTextPreset}
            coreApi={coreApi}
            // 目录树是本页常驻的左列，pane 内不再自带抽屉树 / 模式切换器
            hideInlineTreeUI
            onPickDocAsChatRef={
              typeof onPickDocRef === "function"
                ? (docId, opts) => onPickDocRef({ docId, title: opts?.label || "" })
                : null
            }
            paneActive
          />
          </FlowDocItemMetaProvider>
        ) : (
          <div className="docs-workspace__empty">
            <FileText size={40} strokeWidth={1.5} aria-hidden className="docs-workspace__empty-icon" />
            <h2 className="docs-workspace__empty-title">文档</h2>
            <p className="docs-workspace__empty-text">从左侧目录选择一个文档开始，或在目录里右键新建。</p>
          </div>
        )}
      </div>
    </div>
  );
}

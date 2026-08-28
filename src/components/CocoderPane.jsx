import React, { useEffect, useLayoutEffect, useRef, useState, useCallback, useMemo } from "react";
import { createPortal } from "react-dom";
import { X, XCircle, ChevronRight, ChevronLeft, Copy, FolderOpen, Crosshair, Check, SquareTerminal, Plus, GitBranch } from "lucide-react";
import { lsGet, lsSet, LS_KEYS } from "../lib/localSettings.js";
import { backdropDismiss } from "../utils/backdropDismiss.js";
import LeftPaneLeadControls from "./LeftPaneLeadControls.jsx";
import CocoderFileTree from "./CocoderFileTree.jsx";
import CocoderFileView from "./CocoderFileView.jsx";
import CocoderGitView from "../cocoder-ui-core/components/CocoderGitView.jsx";
import CocoderTerminal from "../cocoder-ui-core/components/CocoderTerminal.jsx";
import { cocoderListDir, cocoderProbeStat, pathBasename } from "../cocoder-ui-core/lib/cocoderFs.js";
import { gitTabKeyFor } from "../cocoder-ui-core/lib/cocoderGitTab.js";
import { buildShellSessionRef } from "../cocoder-ui-core/lib/cocoderTerminalRefs.js";
import { useEscClaim } from "../lib/escClaimRegistry.js";
import ConfirmDialog from "./ConfirmDialog.jsx";
import { CocoderFileIcon } from "../cocoder-ui-core/lib/cocoderFileIcon.js";
import "../cocoder-desktop.css";

const COCODER_TREE_PANEL_ID = "cocoder-catalog-tree-panel";

/** 拖拽重排 tab 用的自定义 dataTransfer 类型：页面级附件 drop（ChatConversationPanel 的
 *  onChatPageDrop 只认 kind==="file"）与文件树的文件拖拽都不认它，互不冲突。 */
const COCODER_TAB_DRAG_MIME = "application/x-cocoder-tab";

/** 已打开 tab（复用 cowriter/coplanner 同款 .cowriter-doc-tab-segment 视觉）：点切换、× 关闭。
 *  file.kind==="git"（Git Graph 窗口 tab）：图标换 GitBranch、title 为仓库路径、无预览态。
 *  isPreview（VS Code 风格预览 tab，仅文件）：标签斜体；双击标题转常驻（onPromote）。
 *  isDragSource：本 tab 是拖拽重排的源，半透明提示"正在移动"。
 *  插入位指示线不在 tab 上画（见 track 里的 .cocoder-drag-drop-indicator）。 */
function CocoderFileTab({ file, isActive, isPreview, isDragSource, isOffline = false, disambiguation = null, onSelect, onPromote, onClose, onContextMenu, onDragStart, onDragEnd }) {
  const isGit = file.kind === "git";
  const handleContextMenu = useCallback(
    (e) => {
      e.preventDefault();
      e.stopPropagation();
      const rect = e.currentTarget.getBoundingClientRect();
      onContextMenu({ file, anchorRect: rect });
    },
    [onContextMenu, file],
  );

  return (
    <div
      className={`cowriter-doc-tab-segment cocoder-file-tab${isActive ? " cowriter-doc-tab-segment--active" : ""}${
        isDragSource ? " cocoder-file-tab--dragging" : ""
      }${isOffline ? " cocoder-file-tab--offline" : ""}`}
      role="none"
      draggable
      onDragStart={(e) => {
        e.dataTransfer.setData(COCODER_TAB_DRAG_MIME, file.key);
        e.dataTransfer.effectAllowed = "move";
        onDragStart(file.key);
      }}
      onDragEnd={onDragEnd}
      onContextMenu={handleContextMenu}
      {...(onContextMenu ? { "data-cocoder-tab": file.key } : {})}
    >
      <button
        type="button"
        className="cowriter-doc-tab-segment-main"
        role="tab"
        aria-selected={isActive}
        onClick={() => onSelect(file.key)}
        onDoubleClick={isPreview ? () => onPromote(file.key) : undefined}
        title={isGit ? `Git · ${file.path}` : file.path}
      >
        {isGit ? (
          <GitBranch size={14} className="cocoder-file-tab-icon" aria-hidden />
        ) : (
          <CocoderFileIcon name={file.name} size={14} className="cocoder-file-tab-icon" />
        )}
        <span
          className="cowriter-doc-tab-segment-label"
          style={isPreview ? { fontStyle: "italic" } : undefined}
        >
          {file.name}
        </span>
        {/* 同名 tab 歧义消除后缀（更淡）：宽度不够时先省略后缀、再省略文件名（见 CSS flex-shrink）。 */}
        {disambiguation ? (
          <span className="cocoder-file-tab-disambig" title={disambiguation}>
            {disambiguation}
          </span>
        ) : null}
      </button>
      <button
        type="button"
        className="cowriter-doc-tab-segment-dismiss"
        aria-label={`关闭 ${file.name}`}
        title="关闭"
        onClick={(e) => {
          e.stopPropagation();
          onClose(file.key);
        }}
      >
        <X className="cowriter-doc-tab-segment-dismiss-icon" size={10} strokeWidth={2} aria-hidden />
      </button>
    </div>
  );
}

/**
 * Cocoder 左侧工作区（代码工作区）：多根文件树 + 中间只读文件查看器。
 * 复用 Cowriter 的分屏外壳（.cowriter-doc-pane + floating bar）保证分屏几何一致。
 * 非 wide-tree：目录树在内联叠层抽屉里；wide-tree：树移到外置目录列（由 ChatConversationPanel 渲染），
 * 二者共享同一份 roots / activeFile（在 ChatConversationPanel 提升为状态）。
 */
export default function CocoderPane({
  layoutMode,
  onSelectLayoutMode,
  hideModeSwitcher = false,
  activeLayoutModes = undefined,
  // ── Cocoder 数据 ──
  session,
  // 所属对话 id（宿主 panelId）：透传给内嵌树的搜索面板，对话级「搜索排除目录」的存储 key。
  sessionId = "",
  roots = [],
  deviceLabels = {},
  // 执行端离线集合（Set<deviceId>｜null）+ 重试回调：驱动根 / 文件 tab / 终端的置灰只读与自动恢复。
  offlineDeviceIds = null,
  onRetryDevice = () => {},
  deviceWorkspaceRoots = {},
  onResolveWorkspaceRoot = () => {},
  activeFile = null,
  openFiles = [],
  activeFileKey = null,
  previewFileKey = null,
  onPromoteFile = () => {},
  onOpenFile = () => {},
  // 搜索结果跳转（宿主 openCocoderRef：打开文件 + reveal 行高亮）。仅透传给内嵌树的搜索面板；
  // 宽树模式下生效的是外置树，宿主直接接线（双树渲染点都要接，漏一处=该模式下功能静默消失）。
  onOpenFileAtLine = null,
  onSelectFile = () => {},
  onCloseFile = () => {},
  onCloseFiles = () => {},
  onReorderFiles = () => {},
  onRemoveRoot = () => {},
  onInsertSelectionRef = () => {},
  onInsertDirRef = null,
  onInsertFileRef = null,
  // 通用 flops_refs 引用出口（git 窗口右键「引用给 AI」、终端选区引用等直接给成型的 ref 对象）。
  // 与 onInsertSelectionRef/onInsertDirRef 的区别：那两个是「给参数、宿主拼 ref」，这个是「已拼好」。
  onInsertRef = null,
  safeMode = false,
  onToggleSafeMode = () => {},
  revealTarget = null,
  // 「在文件树中定位」：state 提升到宿主（宽树模式下真正生效的是外置目录列、不在本组件内），
  // 本组件仅从 tab 右键上报请求 + 在 inline 抽屉模式下展开抽屉并把 target 透传给内嵌树。
  treeRevealTarget = null,
  onRequestRevealInTree = () => {},
  onTreeRevealed = () => {},
  // 对话级偏好：打开文件时是否自动在文件树中定位（选中+滚动）。默认 true=当前行为；关闭后打开文件不再自动同步树高亮。
  autoSelectInTree = true,
  onToggleAutoSelectInTree = () => {},
  // 新开一个交互式终端（宿主决定目标执行端并生成 term key，落到底部终端面板）。null=不显示入口。
  onOpenTerminal = null,
  // Git Graph：树根菜单入口（透传给内嵌树；宽树模式下外置树由宿主直接接线——双树渲染点都要接）。
  onOpenGitGraph = null,
  // 当前激活的 git tab { deviceId, path } | null（宿主由 activeFileKey 是否 git key 派生 + isActive 门控，
  // 保证 core 单例唯一：git 视图只为当前激活 tab 挂载，切走即卸载）。
  gitView = null,
  onCloseGitView = () => {},
  // ── 底部终端面板（VS Code 风格，与文件 tab 系统分开）──
  // terminals: [{ key, deviceId, termId, name }]；activeTermKey: 面板内激活 tab；空列表 = 面板整体不渲染。
  terminals = [],
  activeTermKey = null,
  onSelectTerminal = () => {},
  onCloseTerminal = () => {},
  // 双击列表项名称改名（宿主更新名字表并随 term key 持久化）。
  onRenameTerminal = () => {},
  // 「已结束」的 tab 被点击并确认后：原位换一个新 termId 重开。
  onRestartTerminal = () => {},
  // 某终端的会话已经没了（进程退出 / attach_only 撞空）→ 宿主把 tab 标成「已结束」。
  onTerminalSessionGone = () => {},
  // 某终端的会话已建立 → 宿主收回它的创建通行证（跨挂载只许创建一次）。
  onTerminalEstablished = () => {},
  // termId → 初始 cwd（宿主维护的瞬态 map，仅新建终端首连时带给执行端 spawn）。
  terminalCwds = {},
  // 本次会话里亲手新建过的 termId 集合：只有它们允许执行端 create，其余一律 attach_only
  //（从布局恢复出来的 tab 若照旧 create，会得到一个同 id 的空壳 shell —— 历史没了、cwd 回默认）。
  terminalCreatableIds = null,
  // 目录展开状态（受控恢复 + 变化回传持久化）：透传给内嵌 CocoderFileTree。
  expandedKeys = null,
  onExpandedChange = null,
  // 所属对话面板是否激活（ChatPanel 常驻、切换只翻 isActive）：透传给查看器停/起外部改动轮询。
  paneActive = true,
}) {
  const [treeOpen, setTreeOpen] = useState(false);
  const [fetchedWsRoots, setFetchedWsRoots] = useState({}); // deviceId → wsRoot（中心 map 缺失时惰性补齐）
  const [statSupportedMap, setStatSupportedMap] = useState({}); // deviceId → boolean（是否支持 local_stat_file）
  const showInlineTree = !hideModeSwitcher;
  const panelOpen = showInlineTree && treeOpen;
  // 某执行端是否离线（null 集合 = 全在线）。文件 tab / 终端 / 内嵌树据此置灰只读。
  const isOffline = useCallback(
    (deviceId) => !!offlineDeviceIds && !!deviceId && offlineDeviceIds.has(deviceId),
    [offlineDeviceIds],
  );

  // ── tab 右键菜单 ──
  const [tabCtxMenu, setTabCtxMenu] = useState(null); // { fileKey, placement: { top, right } }
  const tabCtxMenuRef = useRef(null);

  // 右键 → 计算下拉位置（tab 底部左对齐）
  const openTabCtxMenu = useCallback(({ file, anchorRect }) => {
    setTabCtxMenu({
      file,
      fileKey: file.key,
      placement: {
        top: anchorRect.bottom + 2,
        left: anchorRect.left,
      },
    });
  }, []);

  // 下拉位置跟踪（窗口 resize / scroll 时同步）
  useLayoutEffect(() => {
    if (!tabCtxMenu) return;
    const sync = () => {
      const el = document.querySelector(`[data-cocoder-tab="${tabCtxMenu.fileKey}"]`);
      if (!el) return;
      const r = el.getBoundingClientRect();
      setTabCtxMenu((prev) => (prev ? { ...prev, placement: { top: r.bottom + 2, left: r.left } } : null));
    };
    sync();
    window.addEventListener("resize", sync);
    window.addEventListener("scroll", sync, true);
    return () => {
      window.removeEventListener("resize", sync);
      window.removeEventListener("scroll", sync, true);
    };
  }, [tabCtxMenu?.fileKey]);

  // 点击外部 / Esc 关闭下拉
  useEscClaim(!!tabCtxMenu);
  useEffect(() => {
    if (!tabCtxMenu) return;
    const close = () => setTabCtxMenu(null);
    const onPointerDown = (e) => {
      if (tabCtxMenuRef.current?.contains(e.target)) return;
      close();
    };
    const onKey = (e) => { if (e.key === "Escape") close(); };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [tabCtxMenu]);

  const closeTabCtxMenu = () => setTabCtxMenu(null);

  // ── 终端列表项右键菜单 ──
  // 单独一套 state（不复用 tabCtxMenu）：文件 tab 的菜单项（关闭其他/在文件树中定位…）对终端
  // 一条都不适用，两者只是碰巧都叫「右键菜单」。位置跟随指针（列表项窄，贴项对齐反而更挤）。
  const [termCtxMenu, setTermCtxMenu] = useState(null); // { term, x, y }
  /** 点了「已结束」的终端 tab → 问是否原位新开一个。{ key, name, ... } | null */
  const [restartAsk, setRestartAsk] = useState(null);
  const termCtxMenuRef = useRef(null);
  useEscClaim(!!termCtxMenu);
  useEffect(() => {
    if (!termCtxMenu) return undefined;
    const close = () => setTermCtxMenu(null);
    const onPointerDown = (e) => {
      if (termCtxMenuRef.current?.contains(e.target)) return;
      close();
    };
    const onKey = (e) => { if (e.key === "Escape") close(); };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [termCtxMenu]);

  const handleTermReferenceToAi = useCallback(() => {
    const t = termCtxMenu?.term;
    setTermCtxMenu(null);
    if (!t || !onInsertRef) return;
    // pointer 模式（content_md 空）：整个终端的 scrollback 动辄几百 KB，不该整包塞进一轮上下文；
    // 服务端投影成 local_terminal_read(mode="tail") 提示，模型要看再自己取。
    const ref = buildShellSessionRef({
      deviceId: t.deviceId,
      termId: t.termId,
      termName: t.name,
      cwd: terminalCwds[t.termId] || "",
    });
    if (ref) onInsertRef(ref);
  }, [termCtxMenu, onInsertRef, terminalCwds]);

  // ── tab 右键菜单操作 ──
  const handleTabClose = useCallback(() => {
    if (!tabCtxMenu) return;
    onCloseFile(tabCtxMenu.fileKey);
    closeTabCtxMenu();
  }, [tabCtxMenu, onCloseFile]);

  const handleTabCloseOthers = useCallback(() => {
    if (!tabCtxMenu) return;
    const keep = tabCtxMenu.fileKey;
    onCloseFiles(openFiles.filter((f) => f.key !== keep).map((f) => f.key));
    closeTabCtxMenu();
  }, [tabCtxMenu, openFiles, onCloseFiles]);

  const handleTabCloseRight = useCallback(() => {
    if (!tabCtxMenu) return;
    const idx = openFiles.findIndex((f) => f.key === tabCtxMenu.fileKey);
    if (idx === -1) return;
    onCloseFiles(openFiles.slice(idx + 1).map((f) => f.key));
    closeTabCtxMenu();
  }, [tabCtxMenu, openFiles, onCloseFiles]);

  const handleTabCloseLeft = useCallback(() => {
    if (!tabCtxMenu) return;
    const idx = openFiles.findIndex((f) => f.key === tabCtxMenu.fileKey);
    if (idx === -1) return;
    onCloseFiles(openFiles.slice(0, idx).map((f) => f.key));
    closeTabCtxMenu();
  }, [tabCtxMenu, openFiles, onCloseFiles]);

  const handleTabCloseAll = useCallback(() => {
    onCloseFiles(openFiles.map((f) => f.key));
    closeTabCtxMenu();
  }, [openFiles, onCloseFiles]);

  const handleTabCopyPath = useCallback(async () => {
    if (!tabCtxMenu) return;
    try { await navigator.clipboard.writeText(tabCtxMenu.file.path || ""); } catch { /* noop */ }
    closeTabCtxMenu();
  }, [tabCtxMenu]);

  const handleTabRevealInTree = useCallback(() => {
    if (!tabCtxMenu) return;
    const f = tabCtxMenu.file;
    // 上报请求给宿主（它带 nonce 递增，驱动当前生效的目录树逐层展开+高亮）。
    onRequestRevealInTree({ deviceId: f.deviceId, path: f.path });
    closeTabCtxMenu();
  }, [tabCtxMenu, onRequestRevealInTree]);

  const handleTabToggleAutoSelect = useCallback(() => {
    onToggleAutoSelectInTree();
    closeTabCtxMenu();
  }, [onToggleAutoSelectInTree]);

  // 收到定位请求时（inline 抽屉模式）自动展开左侧目录抽屉，让内嵌 CocoderFileTree 能滚动/高亮到目标。
  // 宽树模式（!showInlineTree）下目录列常驻、由宿主直接渲染外置树，本组件不处理。
  const treeRevealNonce = treeRevealTarget?.nonce;
  useEffect(() => {
    if (treeRevealNonce == null) return;
    if (showInlineTree) setTreeOpen(true);
  }, [treeRevealNonce, showInlineTree]);

  const openFileAndCloseDrawer = (f, opts) => {
    onOpenFile(f, opts); // opts 透传（树单击带 { preview: true }，双击不带）
    // 不关树——关树会导致 onClick 里 setSelectedKey 的高亮效果在同一个
    // render cycle 内被隐藏，用户看不到已选中状态，造成"要点两次才蓝"的错觉。
  };

  // ── 底部终端面板高度：localSettings 持久化，拖拽松手时落盘 ──
  // 拖拽分隔条调整：向上拖变高。上限在拖拽开始时按 body 实际高算（编辑区至少留 ~140px）。
  const TERM_PANEL_MIN_H = 96;
  const [termPanelHeight, setTermPanelHeight] = useState(() => lsGet(LS_KEYS.cocoderTermPanelHeight, 240));
  const [termPanelResizing, setTermPanelResizing] = useState(false);
  const termPanelHeightRef = useRef(termPanelHeight);
  termPanelHeightRef.current = termPanelHeight;
  const termResizeStartRef = useRef({ y: 0, h: 0, maxH: 600 });
  const paneBodyRef = useRef(null);

  // ── 终端列表项改名（双击名称 → label 原地 contenteditable；Enter/失焦提交、Esc 取消）──
  // ref 镜像编辑态：Enter 提交后编辑元素卸载可能再触发一次 blur，Esc 取消后同理——
  // 提交/取消都先清 ref，后续事件读到 null 即空转，避免闭包读旧值重复提交或取消后又提交。
  const [termRenaming, setTermRenaming] = useState(null); // { key, value } | null
  const termRenamingRef = useRef(null);
  const startTermRename = useCallback((key, currentName) => {
    const next = { key, value: String(currentName || "") };
    termRenamingRef.current = next;
    setTermRenaming(next);
  }, []);
  const updateTermRename = useCallback((value) => {
    const prev = termRenamingRef.current;
    if (!prev) return;
    const next = { key: prev.key, value };
    termRenamingRef.current = next;
    setTermRenaming(next);
  }, []);
  // contenteditable 不受控：初始文案/聚焦/全选只在挂载时做一次，之后 React 不再碰其子树（否则光标被重置）
  const termRenameCeRef = useCallback((el) => {
    if (!el || el.dataset.renameInit) return;
    el.dataset.renameInit = "1";
    const st = termRenamingRef.current;
    el.textContent = st ? st.value : "";
    el.focus();
    const sel = window.getSelection();
    if (sel) {
      const range = document.createRange();
      range.selectNodeContents(el);
      sel.removeAllRanges();
      sel.addRange(range);
    }
  }, []);
  const onTermRenameInput = useCallback((e) => {
    const el = e.currentTarget;
    const text = el.textContent;
    // 换行只可能来自粘贴（Enter 已拦），连同超长一起清理；写回后光标落尾部
    const clean = text.replace(/[\r\n]+/g, "").slice(0, 64);
    if (clean !== text) {
      el.textContent = clean;
      const sel = window.getSelection();
      if (sel) {
        const range = document.createRange();
        range.selectNodeContents(el);
        range.collapse(false);
        sel.removeAllRanges();
        sel.addRange(range);
      }
    }
    updateTermRename(clean);
  }, [updateTermRename]);
  const commitTermRename = useCallback(() => {
    const st = termRenamingRef.current;
    if (!st) return;
    termRenamingRef.current = null;
    setTermRenaming(null);
    const v = String(st.value || "").trim();
    if (v) onRenameTerminal(st.key, v);
  }, [onRenameTerminal]);
  const cancelTermRename = useCallback(() => {
    termRenamingRef.current = null;
    setTermRenaming(null);
  }, []);

  const onTermPanelResizeStart = useCallback((e) => {
    e.preventDefault();
    e.stopPropagation();
    const bodyEl = paneBodyRef.current;
    const maxH = bodyEl ? Math.max(TERM_PANEL_MIN_H, termPanelHeightRef.current + bodyEl.clientHeight - 140) : 600;
    termResizeStartRef.current = { y: e.clientY, h: termPanelHeightRef.current, maxH };
    setTermPanelResizing(true);
  }, []);

  useEffect(() => {
    if (!termPanelResizing) return undefined;
    const onMove = (e) => {
      const { y, h, maxH } = termResizeStartRef.current;
      setTermPanelHeight(Math.min(maxH, Math.max(TERM_PANEL_MIN_H, h + (y - e.clientY))));
    };
    const onUp = (e) => {
      const { y, h, maxH } = termResizeStartRef.current;
      const finalH = Math.min(maxH, Math.max(TERM_PANEL_MIN_H, h + (y - e.clientY)));
      setTermPanelHeight(finalH);
      setTermPanelResizing(false);
      lsSet(LS_KEYS.cocoderTermPanelHeight, finalH);
    };
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
    document.body.style.userSelect = "none";
    document.body.style.cursor = "row-resize";
    return () => {
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
      document.body.style.userSelect = "";
      document.body.style.cursor = "";
    };
  }, [termPanelResizing]);

  // 当前文件所属执行端的「工作区根」（local_* 相对路径起点，如 /home/ubuntu）——非 cocoder 打开的目录。
  // 供 breadcrumb 省略工作区前缀。优先中心 map，其次本地惰性缓存。
  const activeDeviceId = activeFile?.deviceId || "";
  const workspaceRoot = deviceWorkspaceRoots[activeDeviceId] || fetchedWsRoots[activeDeviceId] || "";
  // 某执行端是否支持 local_stat_file：已探明 → boolean；未探明 → null（探测中，UI 走老行为不闪）。
  // keep-alive 池里每个文件实例按自己的执行端取值（隐藏实例不轮询，激活时才需要）。
  const statFor = useCallback(
    (deviceId) =>
      deviceId && Object.prototype.hasOwnProperty.call(statSupportedMap, deviceId) ? statSupportedMap[deviceId] : null,
    [statSupportedMap],
  );

  // 首次遇到某执行端时探一次 stat 支持性（cocoderProbeStat 内部有模块级缓存，重复调也便宜）。
  useEffect(() => {
    if (!session || !activeDeviceId) return undefined;
    if (Object.prototype.hasOwnProperty.call(statSupportedMap, activeDeviceId)) return undefined;
    let cancelled = false;
    cocoderProbeStat({ session, deviceId: activeDeviceId })
      .then(({ ok }) => {
        if (cancelled) return;
        setStatSupportedMap((m) =>
          Object.prototype.hasOwnProperty.call(m, activeDeviceId) ? m : { ...m, [activeDeviceId]: Boolean(ok) },
        );
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [session, activeDeviceId, statSupportedMap]);

  // 未知则惰性 list 空路径拿 baseAbs（= 该执行端工作区根），登记回中心 map + 本地缓存（刷新/旧根兜底）。
  useEffect(() => {
    if (!session || !activeDeviceId || workspaceRoot) return undefined;
    let cancelled = false;
    cocoderListDir({ session, deviceId: activeDeviceId, path: "" })
      .then(({ baseAbs }) => {
        const wr = String(baseAbs || "").trim();
        if (cancelled || !wr) return;
        setFetchedWsRoots((m) => (m[activeDeviceId] ? m : { ...m, [activeDeviceId]: wr }));
        onResolveWorkspaceRoot(activeDeviceId, wr);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [session, activeDeviceId, workspaceRoot, onResolveWorkspaceRoot]);

  // ── 文件 tab 行横向溢出滚动（对齐 CowriterDocPane 同款机制）：量 scrollWidth>clientWidth
  //    切 --overflowing（启用 overflow-x:auto + clip-path，描边叠层移到不滚动的 shell 上），
  //    竖向滚轮转横向滚动；激活 tab 变化时滚入视野（越过 sticky 的模式切换胶囊）。
  const tabsScrollRef = useRef(null);
  const tabsTrackRef = useRef(null);
  const [tabsScrollOverflowing, setTabsScrollOverflowing] = useState(false);
  // 两端被完全滚出视野的 tab 数（VS Code 溢出指示）；leadW 是 sticky 目录胶囊宽，
  // 左指示器要让过它（胶囊常驻左缘，滚到其下方的 tab 同样算隐藏）。
  const [tabsHiddenCounts, setTabsHiddenCounts] = useState({ left: 0, right: 0, leadW: 0, canScrollLeft: false, canScrollRight: false });
  const openFilesKey = openFiles.map((f) => f.key).join("\0");

  // ── 文件 tab keep-alive 池 ──────────────────────────────────────────────
  // 每条打开的文件 tab 保留一个常驻挂载的 CocoderFileView 实例（隐藏而非卸载），切回秒显、
  // 不重新 read_file（对齐底部终端面板常驻 + FlowDoc 文档内存缓存）。关 tab（离开 openFiles）
  // → 实例卸载 → 其 cleanup 兜底 flush 未保存改动。
  // 【预取】原先是懒挂载（只有首次激活才建实例），于是后台 tab 要等切过去才开始读文件。现在改为
  // 进对话即把本对话所有文件 tab 都挂上、各自 read_file 一次，切过去时内容已在（见下方 preload
  // effect 的两拍与作用域说明）。当年怕的「恢复会话 N 个 tab 洪泛」是轮询链路的问题（探测误退化成
  // read_file + 隐藏面板也轮询，见 cocoder-readfile-flood），已分别修掉：这里每条 tab 只多一次
  // 首读，轮询仍由 active（激活 tab 且面板激活）门控，后台实例一次都不轮询。
  const [mountedFileKeys, setMountedFileKeys] = useState([]);
  // 当前激活的是文件 tab 时的 key（activeFile 仅在激活项为文件时非空；git / 无 → null）。
  const activeFileTabKey = activeFile ? activeFileKey : null;
  useEffect(() => {
    if (!activeFileTabKey) return;
    setMountedFileKeys((prev) => (prev.includes(activeFileTabKey) ? prev : [...prev, activeFileTabKey]));
  }, [activeFileTabKey]);
  // 预取其余文件 tab：只对「当前打开的对话」（paneActive）做——后台对话的 CocoderPane 同样常驻挂载
  // （见 chatpanel-panels-persist-isactive），不加这道门会把没被打开的对话的文件也一起读了。
  // 延后一个宏任务：让上面那条 effect 先提交、激活 tab 的实例先挂载并发出它的 read_file，
  // 后台实例的请求排在它之后（前台优先），也不和首帧绘制抢时间。
  useEffect(() => {
    if (!paneActive) return undefined;
    const t = setTimeout(() => {
      setMountedFileKeys((prev) => {
        const missing = openFiles
          .filter((f) => f.kind === "file" && !prev.includes(f.key))
          .map((f) => f.key);
        return missing.length ? [...prev, ...missing] : prev;
      });
    }, 0);
    return () => clearTimeout(t);
  }, [paneActive, openFilesKey]); // eslint-disable-line react-hooks/exhaustive-deps
  // 关闭的文件 tab（不在 openFiles）→ 从池移除，其 CocoderFileView 实例卸载。
  useEffect(() => {
    setMountedFileKeys((prev) => {
      const open = new Set(openFiles.filter((f) => f.kind === "file").map((f) => f.key));
      const next = prev.filter((k) => open.has(k));
      return next.length === prev.length ? prev : next;
    });
  }, [openFilesKey]); // eslint-disable-line react-hooks/exhaustive-deps
  // 实际渲染的文件实例（按 openFiles 顺序 = tab 顺序，仅 file kind 且已入池）。
  const mountedFileTabs = useMemo(
    () => openFiles.filter((f) => f.kind === "file" && mountedFileKeys.includes(f.key)),
    [openFiles, mountedFileKeys],
  );

  // ── Git 视图 keep-alive 池 ──────────────────────────────────────────────
  // 每条打开的 git tab 一个常驻挂载的 <CocoderGitView>/<GitApp>，切 tab 只翻 display——于是
  // 每个仓库各自保留 commit 草稿 / 选中文件 / 滚动位置 / Local Changes-All Commits 视图 / diff，
  // 切回零延迟、不重跑 git log。与文件 tab 池同构，同样预取（不再是「激活过才建实例」）：
  // 进对话时本对话所有 git tab 都建实例，core 的 mount 首刷（refreshPanel）与 visible 无关，
  // 于是后台 tab 的 git log 也在这时候就跑完了，切过去直接是数据。
  // 这曾被 core 的三处全局态挡着（GitProvider/HostBridge 模块单例、hostEvents 全局广播、
  // document.querySelector('.sidebar')），core 1cab587 全部做了按实例隔离，见 CocoderGitView。
  // paneActive=false（对话切走）时清空整池：跨对话保活会随会话线性堆实例，而对话切换本就重，
  // 少这一层保温不影响体感（与改动前的行为一致）。
  //
  // 【必须在渲染期同步派生，不能走 useEffect】：池里没有这条 tab 时（本对话首次开它）激活它，
  // useEffect 版本要等提交后的副作用阶段才把实例加进池——中间那一帧 gitView 已是 git tab、池里
  // 还没有它，git 叠层整个不渲染，body 露出文件视图的空态提示（「从左侧文件树点击一个文件查看
  // 内容」），下一帧才被 git 内容盖住。逐帧录像看到的那次闪烁就是它。
  // 改为 render 期直接算：gitView 一变，同一帧的输出里叠层就已经在了，零中间帧。
  // 派生是幂等的（同样的 props 算出同样的值），StrictMode 双跑无副作用；池自身也不需要触发
  // 重渲染——它只随 props（gitView/paneActive/openFiles）变化，而那些变化本来就带来一次渲染。
  const gitPoolRef = useRef([]); // [{ key, deviceId, path }]，按首次激活序
  // 当前激活项是不是一条 git tab（是则池中对应实例显示，其余隐藏，让位给文件实例/空态）。
  const gitVisible = !!(gitView && gitView.deviceId && gitView.path);
  const activeGitKey = gitVisible ? gitTabKeyFor(gitView.deviceId, gitView.path) : null;
  if (!paneActive) {
    if (gitPoolRef.current.length) gitPoolRef.current = [];
  } else {
    let pool = gitPoolRef.current;
    // 关掉的 git tab（离开 openFiles）→ 出池、实例卸载
    const openGitKeys = new Set(openFiles.filter((f) => f.kind === "git").map((f) => f.key));
    if (pool.some((g) => !openGitKeys.has(g.key))) {
      pool = pool.filter((g) => openGitKeys.has(g.key));
      gitPoolRef.current = pool;
    }
    // 首次激活某条 git tab → 入池
    if (activeGitKey && !pool.some((g) => g.key === activeGitKey)) {
      gitPoolRef.current = [...pool, { key: activeGitKey, deviceId: gitView.deviceId, path: gitView.path }];
    }
  }
  const gitPool = gitPoolRef.current;
  // 预取其余 git tab：与文件池同一套规矩——只对当前打开的对话（paneActive）做，且延后一个宏任务，
  // 让渲染期已进池的「激活那条」先挂载、先发它那趟 git 命令，后台仓库排其后。
  // 池是 ref（渲染期同步派生、本身不驱动渲染），effect 里补进去后要自己 bump 一次才会渲染出来。
  const [, bumpGitPool] = useState(0);
  useEffect(() => {
    if (!paneActive) return undefined;
    const t = setTimeout(() => {
      const have = new Set(gitPoolRef.current.map((g) => g.key));
      const missing = openFiles.filter((f) => f.kind === "git" && !have.has(f.key));
      if (!missing.length) return;
      gitPoolRef.current = [
        ...gitPoolRef.current,
        ...missing.map((f) => ({ key: f.key, deviceId: f.deviceId, path: f.path })),
      ];
      bumpGitPool((n) => n + 1);
    }, 0);
    return () => clearTimeout(t);
  }, [paneActive, openFilesKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const syncTabsScrollOverflow = useCallback(() => {
    const el = tabsScrollRef.current;
    if (!el) return;
    const next = el.scrollWidth > el.clientWidth + 1;
    setTabsScrollOverflowing((prev) => (prev === next ? prev : next));
  }, []);

  const syncTabsHiddenCounts = useCallback(() => {
    const el = tabsScrollRef.current;
    if (!el) return;
    let left = 0;
    let right = 0;
    let leadW = 0;
    if (el.scrollWidth > el.clientWidth + 1) {
      const rect = el.getBoundingClientRect();
      const stickyLead = el.querySelector(".cowriter-doc-catalog-in-track");
      leadW = stickyLead ? stickyLead.offsetWidth : 0;
      el.querySelectorAll(".cocoder-file-tab").forEach((tab) => {
        const r = tab.getBoundingClientRect();
        if (r.right <= rect.left + leadW + 1) left += 1;
        else if (r.left >= rect.right - 1) right += 1;
      });
    }
    const canScrollLeft = el.scrollWidth > el.clientWidth + 1 && el.scrollLeft > 1;
    const canScrollRight = el.scrollWidth > el.clientWidth + 1 && el.scrollLeft < el.scrollWidth - el.clientWidth - 1;
    setTabsHiddenCounts((prev) =>
      prev.left === left && prev.right === right && prev.leadW === leadW && prev.canScrollLeft === canScrollLeft && prev.canScrollRight === canScrollRight
        ? prev
        : { left, right, leadW, canScrollLeft, canScrollRight }
    );
  }, []);

  /** 同名 tab 歧义消除后缀：openFiles 里 basename(name) 出现多次的 tab（文件/git 不分），
   *  追加「设备名 / 根目录basename」。设备名取 deviceLabels[deviceId]，根目录取
   *  deviceWorkspaceRoots[deviceId] 的 basename（缺则空串）。唯一名字不加。key → 后缀字符串。 */
  const disambiguationByKey = useMemo(() => {
    const nameCounts = new Map();
    for (const f of openFiles) nameCounts.set(f.name, (nameCounts.get(f.name) || 0) + 1);
    const out = {};
    for (const f of openFiles) {
      if (f.kind !== "git" && (nameCounts.get(f.name) || 0) <= 1) continue;
      const device = deviceLabels[f.deviceId] || "";
      const rootBase = pathBasename(deviceWorkspaceRoots[f.deviceId] || "") || "";
      const suffix = [device, rootBase].filter(Boolean).join(" / ");
      if (suffix) out[f.key] = suffix;
    }
    return out;
  }, [openFiles, deviceLabels, deviceWorkspaceRoots]);
  // 后缀集合的稳定序列化（按 openFiles 顺序拼各 tab 后缀）：deviceWorkspaceRoots/deviceLabels 惰性
  // 解析后，同名 tab 的后缀会「不改 openFilesKey 地」出现/变长（见上方 workspaceRoot 解析 effect），
  // 截断态随之翻转 —— 用它当依赖，让截断 sync 也在后缀内容变时重跑。
  const disambigKey = openFiles.map((f) => disambiguationByKey[f.key] || "").join("\0");

  // 文件名被 ellipsis 截断时，收窄 label↔disambig 的缝（5px→2px，见 cocoder-desktop.css）。
  // 纯 CSS 测不出截断（label 自然宽随文件名浮动、@container 阈值不准），量 scrollWidth>clientWidth
  // 后在 label 上打 data-label-truncated（data-* 属性 React 不接管、re-render 不清）。
  // Cocoder tab 定宽 140px（cocoder-desktop.css:665 覆盖 flex:0 0 auto）——截断不随容器宽变，
  // 只随「内容」变：文件名长度 + 后缀在/长短。下方 useLayoutEffect 的 scheduleSync 已覆盖 track
  // 尺寸变 / tab 增删；但后缀内容变（同名 tab 的 device/root 惰性解析）不改 openFilesKey，仅靠
  // MutationObserver 的 rAF 对个别 label 时序不稳 → 部分同名 tab 收不到缩缝，故另有一条
  // disambigKey/previewFileKey 触发的 layout effect 显式补测（见下）。
  const syncTabLabelTruncation = useCallback(() => {
    const el = tabsScrollRef.current;
    if (!el) return;
    el.querySelectorAll(".cowriter-doc-tab-segment-label").forEach((label) => {
      label.toggleAttribute("data-label-truncated", label.scrollWidth > label.clientWidth + 3);
    });
  }, []);

  useLayoutEffect(() => {
    const scrollEl = tabsScrollRef.current;
    const trackEl = tabsTrackRef.current;
    if (!scrollEl) return undefined;
    let raf = 0;
    const scheduleSync = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        syncTabsScrollOverflow();
        syncTabsHiddenCounts();
        syncTabLabelTruncation();
      });
    };
    scheduleSync();
    const ro = new ResizeObserver(scheduleSync);
    ro.observe(scrollEl);
    if (trackEl) ro.observe(trackEl);
    let mo;
    if (trackEl && typeof MutationObserver !== "undefined") {
      mo = new MutationObserver(scheduleSync);
      mo.observe(trackEl, { subtree: true, childList: true, characterData: true });
    }
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      mo?.disconnect();
    };
  }, [openFilesKey, activeFileKey, syncTabsScrollOverflow, syncTabsHiddenCounts, syncTabLabelTruncation, tabsScrollOverflowing]);

  // 同名后缀惰性解析 / preview 斜体⇄正体都改 label 内容宽，但都不改 openFilesKey，也都不是 track
  // 尺寸变 / 子树结构或字符变（preview 走 inline font-style 属性，MO 未观测 attributes）——上面的
  // observer 链会漏测。在 disambigKey / previewFileKey 变时显式重测截断（layout effect：DOM 已提交、
  // 绘制前同步量，无闪烁；toggleAttribute 幂等，与 scheduleSync 的那次重复也无副作用）。
  useLayoutEffect(() => {
    syncTabLabelTruncation();
  }, [disambigKey, previewFileKey, syncTabLabelTruncation]);

  // 滚动时实时更新两端隐藏 tab 计数（rAF 合并；ResizeObserver/MutationObserver 路径已覆盖非滚动变化）
  useEffect(() => {
    if (!tabsScrollOverflowing) return undefined;
    const el = tabsScrollRef.current;
    if (!el) return undefined;
    let raf = 0;
    const onScroll = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(syncTabsHiddenCounts);
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      cancelAnimationFrame(raf);
      el.removeEventListener("scroll", onScroll);
    };
  }, [tabsScrollOverflowing, syncTabsHiddenCounts]);

  useEffect(() => {
    if (openFiles.length <= 1) return undefined;
    const el = tabsScrollRef.current;
    if (!el) return undefined;
    const onWheel = (e) => {
      if (el.scrollWidth <= el.clientWidth + 1) return;
      if (Math.abs(e.deltaY) < Math.abs(e.deltaX)) return;
      el.scrollLeft += e.deltaY;
      e.preventDefault();
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [openFiles.length, tabsScrollOverflowing]);

  useLayoutEffect(() => {
    if (!tabsScrollOverflowing) return;
    const scrollEl = tabsScrollRef.current;
    const seg = scrollEl?.querySelector(".cowriter-doc-tab-segment--active");
    if (!scrollEl || !seg) return;
    // sticky 模式切换胶囊常驻左缘会盖住滚到其下方的 tab，左界要多让出它的宽度
    const stickyLead = scrollEl.querySelector(".cowriter-doc-catalog-in-track");
    const leadW = stickyLead ? stickyLead.offsetWidth : 0;
    const segLeft = seg.offsetLeft;
    const segRight = segLeft + seg.offsetWidth;
    if (segLeft - leadW < scrollEl.scrollLeft) {
      scrollEl.scrollLeft = Math.max(0, segLeft - leadW);
    } else if (segRight > scrollEl.scrollLeft + scrollEl.clientWidth) {
      scrollEl.scrollLeft = segRight - scrollEl.clientWidth;
    }
  }, [activeFileKey, tabsScrollOverflowing, openFilesKey]);

  // ── tab 拖拽重排：dragTabKey 记录拖动源 key（dragover 期 dataTransfer 处于保护模式读不到
  //    data，靠本地状态判「插回原位」）；dropIndicatorLeft 是插入指示线在 track 内容坐标系
  //    的 left（null=无指示线），由独立元素 .cocoder-drag-drop-indicator 渲染在缝隙上。
  const [dragTabKey, setDragTabKey] = useState(null);
  const [dropIndicatorLeft, setDropIndicatorLeft] = useState(null);

  // 拖拽悬停在滚动容器边缘 40px 内时自动横向滚动，把滚出视口的 tab 带回来。
  // setInterval 驱动（拖拽期间 rAF 与 dragover 节奏都不可靠）；滚动后不主动重算指示线，
  // Chromium 拖拽中即使指针不动 dragover 也会持续触发，下一次事件自然刷新。
  const tabAutoScrollRef = useRef({ timer: null, dir: 0 });
  const stopTabAutoScroll = useCallback(() => {
    const s = tabAutoScrollRef.current;
    if (s.timer) clearInterval(s.timer);
    s.timer = null;
    s.dir = 0;
  }, []);
  const updateTabAutoScroll = useCallback(
    (clientX) => {
      const scrollEl = tabsScrollRef.current;
      let dir = 0;
      if (scrollEl && scrollEl.scrollWidth > scrollEl.clientWidth + 1) {
        const rect = scrollEl.getBoundingClientRect();
        if (clientX < rect.left + 40) dir = -1;
        else if (clientX > rect.right - 40) dir = 1;
      }
      const s = tabAutoScrollRef.current;
      if (dir === s.dir) return;
      stopTabAutoScroll();
      if (!dir) return;
      s.dir = dir;
      s.timer = setInterval(() => {
        const el = tabsScrollRef.current;
        if (el) el.scrollLeft += dir * 8;
      }, 16);
    },
    [stopTabAutoScroll],
  );
  useEffect(() => stopTabAutoScroll, [stopTabAutoScroll]);

  const handleTabDragStart = useCallback((key) => setDragTabKey(key), []);
  const clearTabDrag = useCallback(() => {
    setDragTabKey(null);
    setDropIndicatorLeft(null);
    stopTabAutoScroll();
  }, [stopTabAutoScroll]);

  // 指针 X → 插入位：落在首个「中点在指针右侧」的 tab 前面；所有中点都在左侧 = 插末尾。
  // left 是 3px 指示线在 track 内容坐标系的位置（tab rect 与 track rect 同帧相减，滚动无关），
  // 居中在缝隙上；首缝 clamp 进 0、末缝整条收进末 tab 右缘内，免被轨道胶囊圆角裁掉。
  const tabDropTargetFromEvent = useCallback((e) => {
    const track = tabsTrackRef.current;
    if (!track) return null;
    const tabs = Array.from(track.querySelectorAll(".cocoder-file-tab"));
    if (!tabs.length) return null;
    const trackLeft = track.getBoundingClientRect().left;
    for (let i = 0; i < tabs.length; i += 1) {
      const r = tabs[i].getBoundingClientRect();
      if (e.clientX < r.left + r.width / 2) {
        return { index: i, left: Math.max(0, r.left - trackLeft - 1.5) };
      }
    }
    const last = tabs[tabs.length - 1].getBoundingClientRect();
    return { index: tabs.length, left: last.right - trackLeft - 3 };
  }, []);

  // 仅认本组件 dragstart 发起的拖拽（dragTabKey 已同步置好）；外部文件拖入 / 文件树拖拽
  // 不带该状态，原样冒泡给页面级附件 drop 处理，互不干扰。
  const onTabsDragOver = useCallback(
    (e) => {
      if (!dragTabKey) return;
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = "move";
      const target = tabDropTargetFromEvent(e);
      // 插回自己原位（自身左缝/右缝）：不画指示线，drop 侧同样忽略
      const fromIdx = openFiles.findIndex((f) => f.key === dragTabKey);
      const noop = !target || (fromIdx >= 0 && (target.index === fromIdx || target.index === fromIdx + 1));
      setDropIndicatorLeft(noop ? null : target.left);
      updateTabAutoScroll(e.clientX);
    },
    [dragTabKey, tabDropTargetFromEvent, openFiles, updateTabAutoScroll],
  );
  // dragleave 在子元素间移动也会触发：relatedTarget 仍在 track 内就不清指示线
  const onTabsDragLeave = useCallback(
    (e) => {
      const rt = e.relatedTarget;
      if (rt && e.currentTarget.contains(rt)) return;
      setDropIndicatorLeft(null);
      stopTabAutoScroll();
    },
    [stopTabAutoScroll],
  );
  const onTabsDrop = useCallback(
    (e) => {
      const key = e.dataTransfer.getData(COCODER_TAB_DRAG_MIME) || dragTabKey;
      if (!key) return;
      e.preventDefault();
      e.stopPropagation();
      const fromIdx = openFiles.findIndex((f) => f.key === key);
      const toIdx = tabDropTargetFromEvent(e)?.index ?? null;
      clearTabDrag();
      if (fromIdx < 0 || toIdx === null) return;
      if (toIdx === fromIdx || toIdx === fromIdx + 1) return;
      onReorderFiles(fromIdx, toIdx);
    },
    [dragTabKey, openFiles, tabDropTargetFromEvent, clearTabDrag, onReorderFiles],
  );

  const fileTabsTrack = (
    <div
      className="cowriter-doc-tabs-track"
      ref={tabsTrackRef}
      onDragOver={onTabsDragOver}
      onDragLeave={onTabsDragLeave}
      onDrop={onTabsDrop}
    >
      {/* wide-tree 下模式切换器移到外置目录头部，这里隐藏；文件 tab 两种模式都常驻 */}
      {hideModeSwitcher ? null : (
        <LeftPaneLeadControls
          mode={layoutMode}
          onSelectMode={onSelectLayoutMode}
          activeModes={activeLayoutModes}
          catalogMode="tree"
          onToggleTree={() => setTreeOpen((v) => !v)}
          treeOpen={treeOpen}
          treeAriaControls={COCODER_TREE_PANEL_ID}
        />
      )}
      {openFiles.map((f, i) => (
        <CocoderFileTab
          key={f.key}
          file={f}
          isActive={f.key === activeFileKey}
          isPreview={f.key === previewFileKey}
          isDragSource={f.key === dragTabKey}
          isOffline={isOffline(f.deviceId)}
          disambiguation={disambiguationByKey[f.key] || null}
          onSelect={onSelectFile}
          onPromote={onPromoteFile}
          onClose={onCloseFile}
          onContextMenu={openTabCtxMenu}
          onDragStart={handleTabDragStart}
          onDragEnd={clearTabDrag}
        />
      ))}
      {dropIndicatorLeft !== null ? (
        <div className="cocoder-drag-drop-indicator" style={{ left: dropIndicatorLeft }} aria-hidden />
      ) : null}
    </div>
  );

  // 新建终端：列表末尾的虚线边框加号（随列表滚动）
  const newTerminalButton = onOpenTerminal ? (
    <button
      type="button"
      className="cocoder-term-new"
      title="新建终端"
      aria-label="新建终端"
      onClick={() => onOpenTerminal()}
    >
      <Plus size={13} aria-hidden />
    </button>
  ) : null;

  return (
    // 终端是与 .cowriter-doc-pane 大卡片平级的第二张独立卡片：两者同为 pane-shell（flex column）
    // 的子节点。放进 aside 会被整卡 overflow:hidden + 圆角吃掉接缝，成不了独立卡片。
    <>
    <aside
      className={`cowriter-doc-pane left-pane-cocoder${
        panelOpen ? " cowriter-doc-pane--flowdoc-tree-open" : ""
      }${terminals.length > 0 ? " left-pane-cocoder--with-term" : ""}`}
      aria-label="代码工作区"
    >
      {showInlineTree ? (
        <>
          <div
            className={`cowriter-flowdoc-tree-backdrop${treeOpen ? " cowriter-flowdoc-tree-backdrop--visible" : ""}`}
            aria-hidden={!treeOpen}
            {...backdropDismiss(() => setTreeOpen(false))}
          />
          <div
            id={COCODER_TREE_PANEL_ID}
            className={`cowriter-flowdoc-tree-panel${treeOpen ? " cowriter-flowdoc-tree-panel--open" : ""}`}
            role="dialog"
            aria-label="代码目录"
            aria-hidden={!treeOpen}
          >
            <CocoderFileTree
              roots={roots}
              session={session}
              sessionId={sessionId}
              deviceLabels={deviceLabels}
              offlineDeviceIds={offlineDeviceIds}
              onRetryDevice={onRetryDevice}
              activeFile={activeFile}
              onOpenFile={openFileAndCloseDrawer}
              onOpenFileAtLine={onOpenFileAtLine}
              onInsertDirRef={onInsertDirRef}
              onInsertFileRef={onInsertFileRef}
              onRemoveRoot={onRemoveRoot}
              headerSlot={<span className="cowriter-flowdoc-tree-panel-title">代码目录</span>}
              safeMode={safeMode}
              onToggleSafeMode={onToggleSafeMode}
              revealTarget={treeRevealTarget}
              onRevealed={onTreeRevealed}
              autoSelectInTree={autoSelectInTree}
              expandedKeys={expandedKeys}
              onExpandedChange={onExpandedChange}
              onOpenTerminal={onOpenTerminal}
              onOpenGitGraph={onOpenGitGraph}
            />
          </div>
        </>
      ) : null}

      <div className="cowriter-doc-floating-bar">
        <div className="cowriter-doc-tabs" role="tablist" aria-label="已打开的文件">
          {tabsScrollOverflowing ? (
            <div
              className={`cowriter-doc-tabs-scroll-shell${
                tabsHiddenCounts.canScrollLeft ? " cocoder-tabs-shell--fade-left" : ""
              }${tabsHiddenCounts.left === 0 && tabsHiddenCounts.canScrollLeft ? " cocoder-tabs-shell--fade-left--short" : ""}${
                tabsHiddenCounts.canScrollRight ? " cocoder-tabs-shell--fade-right" : ""
              }${tabsHiddenCounts.right === 0 && tabsHiddenCounts.canScrollRight ? " cocoder-tabs-shell--fade-right--short" : ""}`}
            >
              <div
                className="cowriter-doc-tabs-scroll cowriter-doc-tabs-scroll--overflowing"
                ref={tabsScrollRef}
              >
                {fileTabsTrack}
              </div>
              <div
                className="cocoder-tab-overflow-fades"
                style={{ "--cocoder-tabs-fade-lead": `${tabsHiddenCounts.leadW}px` }}
                aria-hidden="true"
              >
                {tabsHiddenCounts.left > 0 ? (
                  <span className="cocoder-tab-overflow-fades__label cocoder-tab-overflow-fades__label--left">{tabsHiddenCounts.left}+</span>
                ) : null}
                {tabsHiddenCounts.right > 0 ? (
                  <span className="cocoder-tab-overflow-fades__label cocoder-tab-overflow-fades__label--right">{tabsHiddenCounts.right}+</span>
                ) : null}
              </div>
            </div>
          ) : (
            <div className="cowriter-doc-tabs-scroll" ref={tabsScrollRef}>
              {fileTabsTrack}
            </div>
          )}
        </div>
      </div>

      <div className="left-pane-cocoder__body" ref={paneBodyRef}>
        {/* keep-alive 池：每条被激活过的文件 tab 一个常驻实例，仅激活项可见（display:none 隐藏其余），
            切回秒显不重读。空池（无文件 tab / 仅 git·终端 tab）时渲染单个空态占位。
            revealTarget 只发给激活实例——它自带 fileKey 门控（runReveal 校验），避免隐藏实例误触发。 */}
        {mountedFileTabs.length === 0 ? (
          <CocoderFileView session={session} file={null} active={false} />
        ) : (
          mountedFileTabs.map((f) => {
            const isActiveTab = f.key === activeFileKey;
            return (
              <CocoderFileView
                key={f.key}
                session={session}
                file={f}
                deviceName={deviceLabels[f.deviceId] || f.deviceId}
                workspaceRoot={deviceWorkspaceRoots[f.deviceId] || fetchedWsRoots[f.deviceId] || ""}
                executorSupportsStat={statFor(f.deviceId)}
                onInsertSelectionRef={onInsertSelectionRef}
                onUserEdit={() => {
                  if (f.key === previewFileKey) onPromoteFile(f.key);
                }}
                safeMode={safeMode}
                onToggleSafeMode={onToggleSafeMode}
                revealTarget={isActiveTab ? revealTarget : null}
                active={paneActive && isActiveTab}
                hidden={!isActiveTab}
                offline={isOffline(f.deviceId)}
              />
            );
          })
        )}
      </div>

      {/* Git Graph 视图：作为「当前激活 tab」的内容盖住 body（叠层，起点在 tab 栏下方，见 css top 偏移），
          tab 栏保持可见可切换。大卡片 position:relative + overflow:hidden，圆角天然裁剪。
          keep-alive 池：每条被激活过的 git tab 一个常驻实例（见上方 git 池注释），激活的那个
          display:contents、其余 display:none（contents 包裹不扰乱 .cocoder-git-view 的 absolute 定位）。
          key 恒为 tab key：实例与 (deviceId, repoPath) 一一绑定、终生不换目标。
          双击子模块经 onOpenSubmoduleRepo→openCocoderGitGraph 另开一条 git tab（不在本 tab 内导航）。 */}
      {gitPool.map((g) => {
        const isActiveGit = g.key === activeGitKey;
        return (
          <div key={g.key} style={{ display: isActiveGit ? "contents" : "none" }}>
            <CocoderGitView
              session={session}
              deviceId={g.deviceId}
              deviceName={deviceLabels[g.deviceId] || g.deviceId}
              rootPath={g.path}
              visible={isActiveGit}
              onOpenFileAtLine={onOpenFileAtLine}
              onOpenTerminal={onOpenTerminal}
              onOpenSubmoduleRepo={onOpenGitGraph}
              onInsertRef={onInsertRef}
            />
          </div>
        );
      })}

    </aside>

    {/* 底部终端面板：大卡片下方的第二张独立卡片，中间 6px 接缝（--with-term 收大卡片下圆角）。
        空面板不渲染（不占空间）；终端实例常驻挂载（保住 xterm buffer 与 WS），仅按面板激活 tab 切显隐。 */}
    {terminals.length > 0 ? (
      <div
        className={`cocoder-term-panel${termPanelResizing ? " cocoder-term-panel--resizing" : ""}`}
        style={{ height: termPanelHeight }}
      >
        <div
          className="cocoder-term-panel-resizer"
          onMouseDown={onTermPanelResizeStart}
          role="separator"
          aria-orientation="horizontal"
          aria-label="调整终端面板高度"
          title="拖拽调整终端面板高度"
        />
        {/* 无头部：终端视口直接顶到面板上沿。右侧竖向列表（VS Code 风格）始终显示，
            承担终端名展示与切换；新建入口是列表末尾的虚线加号（随列表滚动） */}
        <div className="cocoder-term-panel__main">
          <div className="cocoder-term-panel__body">
            {terminals.map((t) => (
              <CocoderTerminal
                key={t.key}
                session={session}
                deviceId={t.deviceId}
                termId={t.termId}
                cwd={terminalCwds[t.termId] || ""}
                visible={paneActive && t.key === activeTermKey}
                deviceName={deviceLabels[t.deviceId] || t.deviceId}
                termName={t.name}
                onInsertRef={onInsertRef}
                offline={isOffline(t.deviceId)}
                attachOnly={!terminalCreatableIds?.has?.(t.termId)}
                onSessionGone={() => onTerminalSessionGone(t.key)}
                onSessionEstablished={() => onTerminalEstablished(t.termId)}
              />
            ))}
          </div>
          <div className="cocoder-term-panel__list">
              <div
                className="cocoder-term-panel__list-scroll"
                role="tablist"
                aria-orientation="vertical"
                aria-label="终端"
              >
                {terminals.map((t) => (
                  <div
                    key={t.key}
                    className={`cocoder-term-item${t.key === activeTermKey ? " cocoder-term-item--active" : ""}${isOffline(t.deviceId) ? " cocoder-term-item--offline" : ""}${t.exited ? " cocoder-term-item--exited" : ""}`}
                    role="none"
                    onContextMenu={
                      onInsertRef
                        ? (e) => {
                            e.preventDefault();
                            setTermCtxMenu({ term: t, x: e.clientX, y: e.clientY });
                          }
                        : undefined
                    }
                  >
                    {termRenaming && termRenaming.key === t.key ? (
                      <div className="cocoder-term-item__main cocoder-term-item__main--editing">
                        <SquareTerminal size={13} aria-hidden />
                        {/* label 原地 contenteditable：与显示态同元素同行盒，像素级不变由构造保证
                            （input 内部编辑器对 15.6px 分数基线的取整会把字形画低 1 设备像素，mirror 镜像法救不了） */}
                        <span
                          className="cocoder-term-item__label cocoder-term-item__label--editing"
                          contentEditable="plaintext-only"
                          suppressContentEditableWarning
                          role="textbox"
                          aria-label="重命名终端"
                          ref={termRenameCeRef}
                          onInput={onTermRenameInput}
                          onKeyDown={(e) => {
                            e.stopPropagation();
                            if (e.nativeEvent.isComposing) return; // 中文输入法 Enter 确认候选≠提交改名
                            if (e.key === "Enter") {
                              e.preventDefault();
                              commitTermRename();
                            } else if (e.key === "Escape") cancelTermRename();
                          }}
                          onBlur={commitTermRename}
                        />
                        <span className="cocoder-term-item__device">{deviceLabels[t.deviceId] || t.deviceId}</span>
                      </div>
                    ) : (
                      <button
                        type="button"
                        className="cocoder-term-item__main"
                        role="tab"
                        aria-selected={t.key === activeTermKey}
                        onClick={() => (t.exited ? setRestartAsk(t) : onSelectTerminal(t.key))}
                        onDoubleClick={() => startTermRename(t.key, t.name)}
                        title={
                          t.exited
                            ? `${t.name} @ ${deviceLabels[t.deviceId] || t.deviceId}（会话已结束，点击可新开一个）`
                            : `${t.name} @ ${deviceLabels[t.deviceId] || t.deviceId}（双击重命名）`
                        }
                      >
                        <SquareTerminal size={13} aria-hidden />
                        <span className="cocoder-term-item__label">{t.name}</span>
                        {t.exited ? <span className="cocoder-term-item__exited">已结束</span> : null}
                        <span className="cocoder-term-item__device">{deviceLabels[t.deviceId] || t.deviceId}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      className="cocoder-term-item__close"
                      aria-label={`关闭 ${t.name}`}
                      title="关闭终端"
                      onClick={(e) => {
                        e.stopPropagation();
                        onCloseTerminal(t.key);
                      }}
                    >
                      <X size={10} strokeWidth={2} aria-hidden />
                    </button>
                  </div>
                ))}
              </div>
              {newTerminalButton}
            </div>
        </div>
      </div>
    ) : null}

      {/* 终端列表项右键菜单：portal 到 body，跟随指针 */}
      {termCtxMenu
        ? createPortal(
            <div
              ref={termCtxMenuRef}
              className="webpage-header-subtab-dropdown cocoder-tab-ctx-dropdown"
              style={{ position: "fixed", top: termCtxMenu.y, left: termCtxMenu.x }}
              role="menu"
              onClick={(e) => e.stopPropagation()}
            >
              <button
                type="button"
                role="menuitem"
                className="webpage-header-subtab-dropdown__item"
                onClick={handleTermReferenceToAi}
                title="把这个终端指给 AI；它可以用工具回读这个终端的历史输出（只读）"
              >
                <SquareTerminal size={12} className="cocoder-tab-ctx-dropdown__icon" /> 把这个终端引用给 AI
              </button>
            </div>,
            document.body,
          )
        : null}

      {/* tab 右键菜单：portal 到 body，对齐 tab 位置（非跟随鼠标） */}
      {tabCtxMenu
        ? createPortal(
            <div
              ref={tabCtxMenuRef}
              className="webpage-header-subtab-dropdown cocoder-tab-ctx-dropdown"
              style={{
                position: "fixed",
                top: tabCtxMenu.placement.top,
                left: tabCtxMenu.placement.left,
              }}
              role="menu"
              onClick={(e) => e.stopPropagation()}
            >
              <button type="button" role="menuitem" className="webpage-header-subtab-dropdown__item" onClick={handleTabClose}>
                <X size={12} className="cocoder-tab-ctx-dropdown__icon" /> 关闭
              </button>
              <button type="button" role="menuitem" className="webpage-header-subtab-dropdown__item" onClick={handleTabCloseOthers}>
                <XCircle size={12} className="cocoder-tab-ctx-dropdown__icon" /> 关闭其他
              </button>
              <button type="button" role="menuitem" className="webpage-header-subtab-dropdown__item" onClick={handleTabCloseRight}>
                <ChevronRight size={12} className="cocoder-tab-ctx-dropdown__icon" /> 关闭右边
              </button>
              <button type="button" role="menuitem" className="webpage-header-subtab-dropdown__item" onClick={handleTabCloseLeft}>
                <ChevronLeft size={12} className="cocoder-tab-ctx-dropdown__icon" /> 关闭左边
              </button>
              <button type="button" role="menuitem" className="webpage-header-subtab-dropdown__item" onClick={handleTabCloseAll}>
                <XCircle size={12} className="cocoder-tab-ctx-dropdown__icon" /> 全部关闭
              </button>
              <div className="cocoder-tab-ctx-dropdown__sep" role="separator" />
              <button type="button" role="menuitem" className="webpage-header-subtab-dropdown__item" onClick={handleTabCopyPath}>
                <Copy size={12} className="cocoder-tab-ctx-dropdown__icon" /> 复制路径
              </button>
              <button type="button" role="menuitem" className="webpage-header-subtab-dropdown__item" onClick={handleTabRevealInTree}>
                <FolderOpen size={12} className="cocoder-tab-ctx-dropdown__icon" /> 在文件树中定位
              </button>
              <div className="cocoder-tab-ctx-dropdown__sep" role="separator" />
              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={autoSelectInTree}
                className="webpage-header-subtab-dropdown__item"
                onClick={handleTabToggleAutoSelect}
                style={{ display: "flex", alignItems: "center" }}
              >
                <Crosshair size={12} className="cocoder-tab-ctx-dropdown__icon" />
                <span style={{ flex: 1 }}>自动在文件树中定位</span>
                {autoSelectInTree ? (
                  <Check size={12} style={{ marginLeft: 8, opacity: 0.7 }} />
                ) : (
                  <span style={{ marginLeft: 8, fontSize: 10, opacity: 0.4, fontWeight: 500 }}>OFF</span>
                )}
              </button>
            </div>,
            document.body,
          )
        : null}
      {/* 点了一个「已结束」的 tab：以前这里是执行端静默给你造一个同 id 的空壳 shell，
          现在改成明确问一句 —— 用户知道自己是在新开，而不是以为终端自己抽风把历史弄丢了。 */}
      <ConfirmDialog
        isOpen={!!restartAsk}
        title="终端已结束"
        message={`「${restartAsk?.name || ""}」的会话已经结束（进程退出或被回收），历史输出无法恢复。要在原位新开一个终端吗？新终端从执行端默认工作目录启动。`}
        confirmText="新开一个"
        cancelText="取消"
        onConfirm={() => {
          const t = restartAsk;
          setRestartAsk(null);
          if (t) onRestartTerminal(t.key);
        }}
        onCancel={() => setRestartAsk(null)}
      />
    </>
  );
}

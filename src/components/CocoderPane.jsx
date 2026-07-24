import React, { useEffect, useLayoutEffect, useRef, useState, useCallback } from "react";
import { createPortal } from "react-dom";
import { X, XCircle, ChevronRight, ChevronLeft, Copy, FolderOpen, Crosshair, Check } from "lucide-react";
import LeftPaneLeadControls from "./LeftPaneLeadControls.jsx";
import CocoderFileTree from "./CocoderFileTree.jsx";
import CocoderFileView from "./CocoderFileView.jsx";
import { cocoderListDir, cocoderProbeStat } from "../lib/cocoderFs.js";
import { CocoderFileIcon } from "../lib/cocoderFileIcon.js";
import "../cocoder-desktop.css";

const COCODER_TREE_PANEL_ID = "cocoder-catalog-tree-panel";

/** 已打开文件 tab（复用 cowriter/coplanner 同款 .cowriter-doc-tab-segment 视觉）：点切换、× 关闭。
 *  isPreview（VS Code 风格预览 tab）：标签斜体；双击标题转常驻（onPromote）。 */
function CocoderFileTab({ file, isActive, isPreview, onSelect, onPromote, onClose, onContextMenu }) {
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
      className={`cowriter-doc-tab-segment cocoder-file-tab${isActive ? " cowriter-doc-tab-segment--active" : ""}`}
      role="none"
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
        title={file.path}
      >
        <CocoderFileIcon name={file.name} size={14} className="cocoder-file-tab-icon" />
        <span
          className="cowriter-doc-tab-segment-label"
          style={isPreview ? { fontStyle: "italic" } : undefined}
        >
          {file.name}
        </span>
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
  roots = [],
  deviceLabels = {},
  deviceWorkspaceRoots = {},
  onResolveWorkspaceRoot = () => {},
  activeFile = null,
  openFiles = [],
  activeFileKey = null,
  previewFileKey = null,
  onPromoteFile = () => {},
  onOpenFile = () => {},
  onSelectFile = () => {},
  onCloseFile = () => {},
  onCloseFiles = () => {},
  onRemoveRoot = () => {},
  onInsertSelectionRef = () => {},
  onInsertDirRef = null,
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

  // 编辑器内容被用户编辑：当前文件若是预览 tab → 转常驻（VS Code 语义：编辑即固定）。
  const handleEditorUserEdit = useCallback(() => {
    if (activeFileKey && activeFileKey === previewFileKey) onPromoteFile(activeFileKey);
  }, [activeFileKey, previewFileKey, onPromoteFile]);

  // 当前文件所属执行端的「工作区根」（local_* 相对路径起点，如 /home/ubuntu）——非 cocoder 打开的目录。
  // 供 breadcrumb 省略工作区前缀。优先中心 map，其次本地惰性缓存。
  const activeDeviceId = activeFile?.deviceId || "";
  const workspaceRoot = deviceWorkspaceRoots[activeDeviceId] || fetchedWsRoots[activeDeviceId] || "";
  // 当前执行端是否支持 local_stat_file：已探明 → boolean；未探明 → null（探测中，UI 走老行为不闪）。
  const executorSupportsStat =
    activeDeviceId && Object.prototype.hasOwnProperty.call(statSupportedMap, activeDeviceId)
      ? statSupportedMap[activeDeviceId]
      : null;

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
  }, [openFilesKey, activeFileKey, syncTabsScrollOverflow, syncTabsHiddenCounts, tabsScrollOverflowing]);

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

  const fileTabsTrack = (
    <div className="cowriter-doc-tabs-track" ref={tabsTrackRef}>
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
      {openFiles.map((f) => (
        <CocoderFileTab
          key={f.key}
          file={f}
          isActive={f.key === activeFileKey}
          isPreview={f.key === previewFileKey}
          onSelect={onSelectFile}
          onPromote={onPromoteFile}
          onClose={onCloseFile}
          onContextMenu={openTabCtxMenu}
        />
      ))}
    </div>
  );

  return (
    <aside
      className={`cowriter-doc-pane left-pane-cocoder${
        panelOpen ? " cowriter-doc-pane--flowdoc-tree-open" : ""
      }`}
      aria-label="代码工作区"
    >
      {showInlineTree ? (
        <>
          <div
            className={`cowriter-flowdoc-tree-backdrop${treeOpen ? " cowriter-flowdoc-tree-backdrop--visible" : ""}`}
            aria-hidden={!treeOpen}
            onClick={() => setTreeOpen(false)}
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
              deviceLabels={deviceLabels}
              activeFile={activeFile}
              onOpenFile={openFileAndCloseDrawer}
              onInsertDirRef={onInsertDirRef}
              onRemoveRoot={onRemoveRoot}
              headerSlot={<span className="cowriter-flowdoc-tree-panel-title">代码目录</span>}
              safeMode={safeMode}
              onToggleSafeMode={onToggleSafeMode}
              revealTarget={treeRevealTarget}
              onRevealed={onTreeRevealed}
              autoSelectInTree={autoSelectInTree}
              expandedKeys={expandedKeys}
              onExpandedChange={onExpandedChange}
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

      <div className="left-pane-cocoder__body">
        <CocoderFileView
          session={session}
          file={activeFile}
          deviceName={activeFile ? deviceLabels[activeFile.deviceId] || activeFile.deviceId : ""}
          workspaceRoot={workspaceRoot}
          executorSupportsStat={executorSupportsStat}
          onInsertSelectionRef={onInsertSelectionRef}
          onUserEdit={handleEditorUserEdit}
          safeMode={safeMode}
          onToggleSafeMode={onToggleSafeMode}
          revealTarget={revealTarget}
          active={paneActive}
        />
      </div>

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
    </aside>
  );
}

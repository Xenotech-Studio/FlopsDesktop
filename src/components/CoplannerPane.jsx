import MinimizeWorkspaceButton from "./MinimizeWorkspaceButton.jsx";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { X, XCircle, Settings, Folder, ExternalLink, Quote, ArrowUpRight } from "lucide-react";
import {
  createCobrowserPointerTabDragController,
  serializeClientRect,
} from "../lib/cobrowserPointerTabDrag.mjs";
import { createTabDragClickSuppressor } from "./CobrowserChromeShared.jsx";
import { extractFlowtaskHandoff } from "../lib/auxWorkspaceHandoff.js";
import LeftPaneLeadControls from "./LeftPaneLeadControls.jsx";
import CoplannerProjectTreeSidebar from "./CoplannerProjectTreeSidebar.jsx";
import { ProjectGraphPanel } from "./ProjectGraphPanel.jsx";
import { fetchUserProjects, requestUserInfo } from "../flowtaskCoreInit.js";
import { EditProjectModal } from "../flowtask-core";
import { acquireEscClaim, useEscClaim } from "../lib/escClaimRegistry.js";

const COPLANNER_TREE_PANEL_ID = "coplanner-project-tree-panel";

/** 右键菜单估算尺寸（clamp 用）：与 CowriterDocPane 的 tab 右键菜单同一套定位规则。 */
const FLOWTASK_WEB_ORIGIN = "https://task.xenotech.studio";

const PROJECT_TAB_CTX_MENU_EST_W = 200;
const PROJECT_TAB_CTX_MENU_EST_H = 215;

/**
 * 拉取用户项目列表（与项目胶囊下拉 / 侧栏 / 选择器同源 /api/flowtask/projects）。
 * CoplannerPane 用它解析顶部 tab 的项目名称，并把结果透传给选择器（避免重复请求）。
 */
function useUserProjects() {
  const [projects, setProjects] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [reloadKey, setReloadKey] = useState(0);
  useEffect(() => {
    let cancelled = false;
    setError(null);
    (async () => {
      try {
        const list = await fetchUserProjects({ throwOnError: true });
        if (!cancelled) setProjects(Array.isArray(list) ? list : []);
      } catch (e) {
        if (!cancelled) setError(e?.message || String(e));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [reloadKey]);
  // 新建/归档/删除项目等操作统一广播 flowtask-projects-changed；顶部 tab 的 nameById 也来自
  // 本 hook，若不跟着重拉，刚创建的项目在 tab 上会因为查不到名字而 fallback 显示裸 id。
  useEffect(() => {
    const onChanged = () => setReloadKey((k) => k + 1);
    window.addEventListener("flowtask-projects-changed", onChanged);
    return () => window.removeEventListener("flowtask-projects-changed", onChanged);
  }, []);
  return { projects, loading, error };
}

/** 与 CowriterDocTabSegment 同款：灰色轨道 + 选中项白色浮片；多项目时可关单页；右键菜单同款交互。 */
function CoplannerProjectTab({ pid, name, isActive, onSelect, onCloseTab, allowClose, onContextMenu, onPointerDown = null, dragging = false }) {
  const label = name || pid || "—";
  const dragSuppressorRef = useRef(null);
  if (!dragSuppressorRef.current) {
    dragSuppressorRef.current = createTabDragClickSuppressor();
  }

  const handleContextMenu = useCallback(
    (e) => {
      if (typeof onContextMenu !== "function") return;
      e.preventDefault();
      e.stopPropagation();
      const rect = e.currentTarget.getBoundingClientRect();
      onContextMenu(pid, { rect, label });
    },
    [onContextMenu, pid, label],
  );

  return (
    <div
      className={`cowriter-doc-tab-segment${isActive ? " cowriter-doc-tab-segment--active" : ""}${dragging ? " browser-tab--dragging" : ""}`}
      role="none"
      data-coplanner-tab={pid}
      onContextMenu={handleContextMenu}
      onPointerDown={onPointerDown ? (e) => onPointerDown(e, dragSuppressorRef.current) : undefined}
    >
      <button
        type="button"
        className="cowriter-doc-tab-segment-main"
        role="tab"
        aria-selected={isActive}
        id={`coplanner-tab-${pid}`}
        onClick={() => {
          if (dragging || dragSuppressorRef.current?.isSuppressed?.()) return;
          onSelect(pid);
        }}
        title={label}
      >
        <span className="cowriter-doc-tab-segment-label">{label}</span>
      </button>
      {allowClose ? (
        <button
          type="button"
          className="cowriter-doc-tab-segment-dismiss"
          aria-label={`关闭项目 ${label}`}
          title="关闭此项目"
          onClick={(e) => {
            e.stopPropagation();
            onCloseTab(pid);
          }}
        >
          <X className="cowriter-doc-tab-segment-dismiss-icon" size={10} strokeWidth={2} aria-hidden />
        </button>
      ) : null}
    </div>
  );
}

/**
 * Coplanner 左侧工作区（FlowTask 项目画布）——支持多项目 tab（对标 CowriterDocPane 的文档 tab）。
 * - 顶部 floating bar 渲染所有已打开项目的 tab（≥1 时，单项目也显示，区别于文档 tab），
 *   点击切换 activeProjectId，X 关单项目。
 * - 已选中项目：挂 ProjectGraphPanel（ReactFlow 画布 + 协作），满屏 full-bleed；切 tab 按 activeProjectId
 *   remount（从服务端重载，避免隐藏画布的 ReactFlow 尺寸/多路协作连接问题）。
 * - 任务详情恒在底部：流程图卡片下方的第二张独立卡片（CoplannerTaskDetailCard，可拖拽调高度），
 *   经本组件 aside 之后的槽位 portal 进 pane-shell。
 * - 未打开任何项目：展示项目选择器（同源 /api/flowtask/projects），选中后经 onSelectProject 上抛，
 *   由父级加入 openProjectIds 并设为 active。
 * 复用 Cowriter 的分屏外壳（.cowriter-doc-pane + floating bar），保证左右分屏几何一致。
 */
export default function CoplannerPane({
  coreApi = typeof window !== "undefined" ? window.flopsCore : null,
  layoutMode,
  onSelectLayoutMode,
  onMinimizePane,
  openProjectIds = [],
  activeProjectId = null,
  userId = "",
  onSelectProject,
  onCloseProject,
  onCloseOtherProjects = null,
  onCreateProject = null,
  hideModeSwitcher = false,
  isActive = true,
  paneVisible = true,
  /** string[]：只显示「当前有打开项」的 mode，透传给 LeftPaneLeadControls */
  activeLayoutModes = undefined,
  /** 顶栏模式切换器形态 "menu" | "capsule"，由宿主按宽度桶 / 目录列状态决定（见 LeftPaneLeadControls） */
  leadSwitcher = "menu",
  /** Coplanner 聚焦请求 {requestId,taskId,projectId}：点任务工具卡标题时下发，透传给 ProjectGraphPanel。 */
  focusTaskRequest = null,
  /** 聚焦结果回调 onFocusResult(taskId, success)：透传给 ProjectGraphPanel→FlowChart，供来源卡飘 toast。 */
  onFocusResult = null,
  /** 任务引用回调 onInsertTaskRef({taskId,projectId,title,mode})：引用落到 composer（非直接给 AI）。
   *  本组件据此拼出 flowtask-core 通用的 nodeContextMenuExtras 注入节点右键菜单（submodule 不认业务语义）。 */
  onInsertTaskRef = null,
  /** 内联目录抽屉宽度（px）与拖拽回调：与宽屏外置侧栏同源 */
  treeWidth = undefined,
  onTreeResizeStart = null,
  /** 独立辅助窗口移出/拖拽支持（仅主窗口对话左栏传入） */
  conversationId = "",
  auxWorkspace = null,
  auxWindows = [],
  onAuxDetachProject = null,
  onAuxNotice = null,
}) {
  const paneRef = useRef(null);
  const tabBarRef = useRef(null);
  const [draggingPid, setDraggingPid] = useState("");
  const auxWorkspaceRef = useRef(auxWorkspace);
  auxWorkspaceRef.current = auxWorkspace;
  const onAuxNoticeRef = useRef(onAuxNotice);
  onAuxNoticeRef.current = onAuxNotice;
  const pointerDragRef = useRef(null);
  if (!pointerDragRef.current) {
    pointerDragRef.current = createCobrowserPointerTabDragController({
      getAuxApi: () => auxWorkspaceRef.current,
      onBlocked: (msg) => onAuxNoticeRef.current?.(msg),
    });
  }
  useEffect(() => () => pointerDragRef.current?.cancel?.("unmount"), []);
  useEffect(() => {
    if (!auxWorkspace || typeof auxWorkspace.onPtrDragCancelled !== "function") return undefined;
    return auxWorkspace.onPtrDragCancelled((payload) => {
      pointerDragRef.current?.cancelFromMain?.(payload?.dragId || "", payload?.reason || "main-cancelled");
    });
  }, [auxWorkspace]);
  const usePointerAuxDrag = Boolean(
    conversationId && auxWorkspace && typeof auxWorkspace.ptrDragStart === "function",
  );
  const ids = useMemo(
    () => (Array.isArray(openProjectIds) ? openProjectIds.map((x) => String(x)) : []),
    [openProjectIds],
  );
  const activeId = activeProjectId != null ? String(activeProjectId) : null;
  const hasActiveProject = activeId != null && ids.includes(activeId);

  // 节点右键菜单额外项：宿主提供业务标签「引用到对话 / 引用任务及子树到对话」+ 回调，注入 flowtask-core
  // 的通用 ContextMenu（submodule 不认业务语义，仅遍历渲染）。引用落 composer，非直接给 AI。
  // projectId 用 activeId：画布即该项目、节点均属之，而 onClick(nodeId,nodeData) 签名不带 projectId。
  const nodeContextMenuExtras = useMemo(() => {
    if (typeof onInsertTaskRef !== "function" || !activeId) return [];
    return [
      {
        key: "insert_task_ref",
        label: "引用到对话",
        icon: <Quote size={14} />,
        onClick: (nodeId, nodeData) =>
          onInsertTaskRef({ taskId: nodeId, projectId: activeId, title: nodeData?.title, mode: "task" }),
      },
      {
        key: "insert_task_ref_subtree",
        label: "引用任务及子树到对话",
        icon: <Quote size={14} />,
        onClick: (nodeId, nodeData) =>
          onInsertTaskRef({ taskId: nodeId, projectId: activeId, title: nodeData?.title, mode: "subtree" }),
      },
    ];
  }, [onInsertTaskRef, activeId]);

  const { projects, loading, error } = useUserProjects();
  const nameById = useMemo(() => {
    const m = {};
    for (const p of Array.isArray(projects) ? projects : []) {
      if (p?.id != null) m[String(p.id)] = p.name || "(未命名)";
    }
    return m;
  }, [projects]);

  // 窄屏（无 wide-tree 侧栏）下由目录图标开合的内联项目树叠层。wide-tree 时外置侧栏常驻，
  // 此处双图标组合整体隐藏，叠层也不渲染，避免两处项目树并存。
  const [treeOpen, setTreeOpen] = useState(false);
  const showInlineTree = !hideModeSwitcher;
  useEffect(() => {
    // 切到 wide-tree（外置侧栏接管）时收起内联叠层，避免复现时残留展开态
    if (hideModeSwitcher && treeOpen) setTreeOpen(false);
  }, [hideModeSwitcher, treeOpen]);

  const handleTreeSelectProject = useCallback(
    (pid, proj) => {
      onSelectProject?.(pid, proj);
      setTreeOpen(false);
    },
    [onSelectProject],
  );

  const handleSelectTab = useCallback(
    (pid) => {
      onSelectProject?.(String(pid), nameById[String(pid)] ? { id: pid, name: nameById[String(pid)] } : null);
    },
    [onSelectProject, nameById],
  );

  const handleCloseTab = useCallback(
    (pid) => {
      onCloseProject?.(String(pid));
    },
    [onCloseProject],
  );

  // 顶部项目 tab 右键菜单：关闭 / 关闭其他 / 项目设置（EditProjectModal），对标 CowriterDocPane 的
  // handleTabContextMenu 定位规则（tab 左缘向右错开 18px、底缘下方 4px 开口，溢出视口时往里 clamp）。
  const [tabCtxMenu, setTabCtxMenu] = useState(null);
  const tabCtxMenuRef = useRef(null);
  const [editingProject, setEditingProject] = useState(null);
  useEscClaim(paneVisible && !!tabCtxMenu);

  const handleTabContextMenu = useCallback((pid, payload) => {
    if (!pid) return;
    const rect = payload?.rect;
    if (!rect) return;
    const label = String(payload?.label || "").trim() || pid;
    const pad = 8;
    const menuW = PROJECT_TAB_CTX_MENU_EST_W;
    const menuH = PROJECT_TAB_CTX_MENU_EST_H;
    const vw = typeof window !== "undefined" ? window.innerWidth : 800;
    const vh = typeof window !== "undefined" ? window.innerHeight : 600;
    const x = Math.min(Math.max(pad, rect.left + 18), vw - menuW - pad);
    const y = Math.min(Math.max(pad, rect.bottom + 4), vh - menuH - pad);
    setTabCtxMenu({ pid, label, x, y });
  }, []);

  useEffect(() => {
    if (!tabCtxMenu) return undefined;
    const onEsc = (ev) => {
      if (ev.key === "Escape") setTabCtxMenu(null);
    };
    const onPointerDown = (ev) => {
      if (tabCtxMenuRef.current?.contains(ev.target)) return;
      setTabCtxMenu(null);
    };
    const t = window.setTimeout(() => {
      document.addEventListener("pointerdown", onPointerDown, true);
    }, 0);
    window.addEventListener("keydown", onEsc);
    return () => {
      window.clearTimeout(t);
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onEsc);
    };
  }, [tabCtxMenu]);

  // 任务详情底部卡片的槽位：aside（流程图卡片）之后的 display:contents 空节点，ProjectGraphPanel
  // 把详情卡片 portal 进来，成为 pane-shell 的平级第二张卡（对标 Cocoder 终端面板）。用 state 收
  // DOM 节点（callback ref），挂载后触发一次重渲染把节点交给 ProjectGraphPanel。
  const [detailCardSlot, setDetailCardSlot] = useState(null);

  useEffect(() => {
    const targets = [paneRef.current, detailCardSlot].filter(Boolean);
    if (!targets.length) return undefined;
    const onCompStart = (ev) => {
      const host = targets.find((t) => t.contains(ev.target)) || targets[0];
      host?.setAttribute?.("data-aux-ime-composing", "true");
    };
    const clearIme = () => {
      for (const t of targets) t.removeAttribute("data-aux-ime-composing");
    };
    for (const t of targets) {
      t.addEventListener("compositionstart", onCompStart, true);
      t.addEventListener("compositionend", clearIme, true);
      t.addEventListener("blur", clearIme, true);
    }
    return () => {
      for (const t of targets) {
        t.removeEventListener("compositionstart", onCompStart, true);
        t.removeEventListener("compositionend", clearIme, true);
        t.removeEventListener("blur", clearIme, true);
      }
      clearIme();
    };
  }, [detailCardSlot]);

  return (
    <>
    <aside
      ref={paneRef}
      className={`cowriter-doc-pane left-pane-placeholder left-pane-placeholder--coplanner${
        showInlineTree && treeOpen ? " cowriter-doc-pane--flowdoc-tree-open" : ""
      }`}
      aria-label="项目工作区"
      data-aux-owner-conv={conversationId || undefined}
      data-aux-active-project={activeId || undefined}
    >
      {showInlineTree ? (
        <CoplannerProjectTreeSidebar
          open={treeOpen}
          onClose={() => setTreeOpen(false)}
          panelId={COPLANNER_TREE_PANEL_ID}
          selectedProjectId={activeId}
          openProjectIds={ids}
          onSelectProject={handleTreeSelectProject}
          onCreateProject={onCreateProject}
          treeWidth={treeWidth}
          onResizeStart={onTreeResizeStart}
        />
      ) : null}
      <div className="cowriter-doc-floating-bar" ref={tabBarRef}>
        <div className="cowriter-doc-tabs" role="tablist" aria-label="已打开的项目">
          <div className="cowriter-doc-tabs-scroll">
            <div className="cowriter-doc-tabs-track">
              {/* wide-tree 下侧栏 header 已有切换器，这里隐藏双图标组合，避免并存 */}
              {showInlineTree ? (
                <LeftPaneLeadControls
                  mode={layoutMode}
                  onSelectMode={onSelectLayoutMode}
                  activeModes={activeLayoutModes}
                  catalogMode="tree"
                  onToggleTree={() => setTreeOpen((v) => !v)}
                  treeOpen={treeOpen}
                  treeAriaControls={COPLANNER_TREE_PANEL_ID}
                  switcher={leadSwitcher}
                />
              ) : null}
              {ids.length >= 1
                ? ids.map((pid) => (
                    <CoplannerProjectTab
                      key={pid}
                      pid={pid}
                      name={nameById[pid]}
                      isActive={pid === activeId}
                      dragging={draggingPid === pid}
                      onSelect={handleSelectTab}
                      onCloseTab={handleCloseTab}
                      allowClose
                      onContextMenu={handleTabContextMenu}
                      onPointerDown={
                        usePointerAuxDrag
                          ? (e, clickSuppressor) => {
                              // Snapshot editing state synchronously on pointerdown BEFORE the browser's
                              // default button focus shift can blur an active FlowTask canvas/detail input.
                              const isEditingThisProjectModal = Boolean(
                                editingProject && String(editingProject?.id || "") === String(pid),
                              );
                              const isThisActiveProject = pid === activeId;
                              const extraContainers = detailCardSlot ? [detailCardSlot] : [];
                              const extractedAtDown = isEditingThisProjectModal
                                ? {
                                    ok: false,
                                    blocked: true,
                                    reason: "coplanner_editing_in_progress",
                                    userMessage: "「项目设置」弹窗尚未关闭，请先保存或关闭后再移到独立窗口。",
                                  }
                                : extractFlowtaskHandoff(paneRef.current, {
                                    conversationId,
                                    projectId: pid,
                                    title: nameById[pid] || pid,
                                    extraContainers,
                                    isActiveProject: isThisActiveProject,
                                  });
                              pointerDragRef.current?.begin(e, {
                                getSourceTabStripRect: () => serializeClientRect(tabBarRef.current),
                                getSourceContainerRect: () => serializeClientRect(paneRef.current),
                                getPreviewSize: () => {
                                  const r = serializeClientRect(paneRef.current);
                                  return r ? { width: r.width, height: r.height } : { width: 920, height: 660 };
                                },
                                buildStartPayload: () => {
                                  const isEditingModal = Boolean(
                                    editingProject && String(editingProject?.id || "") === String(pid),
                                  );
                                  const extracted = isEditingModal
                                    ? {
                                        ok: false,
                                        blocked: true,
                                        reason: "coplanner_editing_in_progress",
                                        userMessage: "「项目设置」弹窗尚未关闭，请先保存或关闭后再移到独立窗口。",
                                      }
                                    : !extractedAtDown.ok
                                      ? extractedAtDown
                                      : extractFlowtaskHandoff(paneRef.current, {
                                          conversationId,
                                          projectId: pid,
                                          title: nameById[pid] || pid,
                                          extraContainers,
                                          isActiveProject: isThisActiveProject,
                                        });
                                  return {
                                    kind: "coplanner",
                                    itemId: pid,
                                    ownerConversationId: conversationId,
                                    title: nameById[pid] || pid,
                                    url: "",
                                    meta: { projectId: pid, editing: !extracted.ok },
                                    handoffState: extracted.ok ? extracted.handoff : null,
                                    canLosslessTransfer: extracted.ok,
                                    blockedCode: extracted.ok ? "" : (extracted.reason || "coplanner_editing_in_progress"),
                                    blockedReason: extracted.ok ? "" : (extracted.userMessage || ""),
                                  };
                                },
                                onDragActiveChange: (isActiveDrag) => {
                                  setDraggingPid(isActiveDrag ? pid : "");
                                },
                                onSuppressClickStart: () => clickSuppressor?.markDragStart?.(),
                                onSuppressClickEnd: () => clickSuppressor?.markDragEnd?.(),
                              });
                            }
                          : null
                      }
                    />
                  ))
                : null}
            </div>
          </div>
        </div>
        <div className="cowriter-doc-close-slot">
          <MinimizeWorkspaceButton onClick={onMinimizePane} />
        </div>
      </div>
      {hasActiveProject ? (
        // 面板非激活（切走的对话）时整棵卸载 ReactFlow 子树：ReactFlow 画布在祖先 visibility:hidden
        // 下仍会穿透背景残留，且会白留一条协作 WS/定时器；对齐 ProjectWorkspaceBody 的
        // `activeTab === 'graph' ? <ProjectGraphPanel/> : null`。切回激活时按 activeId remount 从服务端重载。
        isActive ? (
          <div className="coplanner-graph-host">
            <ProjectGraphPanel key={activeId} projectId={activeId} userId={userId} unorganizedTopOffset={44} unorganizedLeftOffset={16} sidebarId="coplanner-task-inspector" uiSize="small" layout="bottom" bottomPanelSlot={detailCardSlot} focusTaskRequest={focusTaskRequest} onFocusResult={onFocusResult} nodeContextMenuExtras={nodeContextMenuExtras} />
          </div>
        ) : null
      ) : (
        <CoplannerProjectPicker
          projects={projects}
          loading={loading}
          error={error}
          onSelectProject={onSelectProject}
        />
      )}
      {paneVisible && tabCtxMenu
        ? createPortal(
            <div
              ref={tabCtxMenuRef}
              className="webpage-header-subtab-dropdown cowriter-doc-tab-context-menu"
              style={{ top: tabCtxMenu.y, left: tabCtxMenu.x }}
              role="menu"
              aria-label="项目标签操作"
              onClick={(e) => e.stopPropagation()}
            >
              <button
                type="button"
                role="menuitem"
                className="webpage-header-subtab-dropdown__item"
                onClick={() => {
                  const pid = tabCtxMenu.pid;
                  setTabCtxMenu(null);
                  if (pid) handleCloseTab(pid);
                }}
              >
                <X className="cowriter-doc-tab-context-menu__item-icon" size={14} strokeWidth={2} aria-hidden />
                <span>关闭</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="webpage-header-subtab-dropdown__item"
                disabled={typeof onCloseOtherProjects !== "function" || ids.length <= 1}
                onClick={() => {
                  const pid = tabCtxMenu.pid;
                  setTabCtxMenu(null);
                  if (pid && typeof onCloseOtherProjects === "function") onCloseOtherProjects(pid);
                }}
              >
                <XCircle className="cowriter-doc-tab-context-menu__item-icon" size={14} strokeWidth={2} aria-hidden />
                <span>关闭其他</span>
              </button>
              {typeof onAuxDetachProject === "function" ? (
                <>
                  <div className="cowriter-doc-tab-context-menu__sep" role="separator" />
                  <button
                    type="button"
                    role="menuitem"
                    className="webpage-header-subtab-dropdown__item"
                    onClick={() => {
                      const pid = tabCtxMenu.pid;
                      const lbl = tabCtxMenu.label;
                      setTabCtxMenu(null);
                      if (!pid) return;
                      if (editingProject && String(editingProject?.id || "") === String(pid)) {
                        onAuxNoticeRef.current?.("「项目设置」弹窗尚未关闭，请先保存或关闭后再移到独立窗口。");
                        return;
                      }
                      onAuxDetachProject(pid, { title: lbl, isActiveProject: pid === activeId });
                    }}
                  >
                    <ArrowUpRight className="cowriter-doc-tab-context-menu__item-icon" size={14} strokeWidth={2} aria-hidden />
                    <span>移出到独立辅助窗口</span>
                  </button>
                  {Array.isArray(auxWindows) && auxWindows.map((aw, awIdx) => (
                    <button
                      key={aw.auxWindowId}
                      type="button"
                      role="menuitem"
                      className="webpage-header-subtab-dropdown__item"
                      onClick={() => {
                        const pid = tabCtxMenu.pid;
                        const lbl = tabCtxMenu.label;
                        setTabCtxMenu(null);
                        if (!pid) return;
                        if (editingProject && String(editingProject?.id || "") === String(pid)) {
                          onAuxNoticeRef.current?.("「项目设置」弹窗尚未关闭，请先保存或关闭后再移到独立窗口。");
                          return;
                        }
                        onAuxDetachProject(pid, { title: lbl, targetAuxWindowId: aw.auxWindowId, isActiveProject: pid === activeId });
                      }}
                    >
                      <ArrowUpRight className="cowriter-doc-tab-context-menu__item-icon" size={14} strokeWidth={2} aria-hidden />
                      <span>移入辅助窗口 {awIdx + 1}</span>
                    </button>
                  ))}
                </>
              ) : null}
              <div className="cowriter-doc-tab-context-menu__sep" role="separator" />
              <button
                type="button"
                role="menuitem"
                className="webpage-header-subtab-dropdown__item"
                disabled={!FLOWTASK_WEB_ORIGIN || typeof coreApi?.openExternal !== "function"}
                onClick={() => {
                  const pid = tabCtxMenu.pid;
                  setTabCtxMenu(null);
                  if (!pid || !FLOWTASK_WEB_ORIGIN) return;
                  const url = new URL(`/p/${encodeURIComponent(pid)}`, FLOWTASK_WEB_ORIGIN);
                  void coreApi.openExternal(url.toString());
                }}
              >
                <ExternalLink className="cowriter-doc-tab-context-menu__item-icon" size={14} strokeWidth={2} aria-hidden />
                <span>在 FlowTask 独立站打开</span>
              </button>
              <div className="cowriter-doc-tab-context-menu__sep" role="separator" />
              <button
                type="button"
                role="menuitem"
                className="webpage-header-subtab-dropdown__item"
                onClick={() => {
                  const pid = tabCtxMenu.pid;
                  setTabCtxMenu(null);
                  const proj = (Array.isArray(projects) ? projects : []).find(
                    (p) => String(p?.id) === String(pid),
                  );
                  if (proj) setEditingProject(proj);
                }}
              >
                <Settings className="cowriter-doc-tab-context-menu__item-icon" size={14} strokeWidth={2} aria-hidden />
                <span>项目设置</span>
              </button>
            </div>,
            document.body,
          )
        : null}
      {editingProject ? (
        <div
          className="ftc-root"
          data-aux-owner-conv={conversationId || undefined}
          data-aux-owner-project={editingProject?.id != null ? String(editingProject.id) : undefined}
        >
          <EditProjectModal
            visible
            project={editingProject}
            onClose={() => setEditingProject(null)}
            onSuccess={() => {
              setEditingProject(null);
              window.dispatchEvent(new Event("flowtask-projects-changed"));
            }}
            onDeleted={(proj) => {
              const pid = proj?.id != null ? String(proj.id) : "";
              setEditingProject(null);
              window.dispatchEvent(new Event("flowtask-projects-changed"));
              // 删的是当前打开的项目 tab 才需要关：走跟顶部 tab「关闭」同一条路径，
              // active 切剩余/空态由 onCloseProject（父级 closeCoplannerProject）负责。
              if (pid && ids.includes(pid)) handleCloseTab(pid);
            }}
            requestUserInfo={requestUserInfo}
            onEscRegister={acquireEscClaim}
          />
        </div>
      ) : null}
    </aside>
    <div
      className="coplanner-detail-slot"
      ref={setDetailCardSlot}
      data-aux-owner-conv={conversationId || undefined}
      data-aux-owner-project={activeId || undefined}
    />
    </>
  );
}

/**
 * 项目选择器：此对话尚未打开任何 FlowTask 项目时的兜底。列表与 index.js 项目胶囊下拉同源
 * （/api/flowtask/projects，归档置底 + 名称本地化排序）。选中后由父级加入 openProjectIds 并设为 active。
 */
function CoplannerProjectPicker({ projects, loading, error, onSelectProject }) {
  const sorted = useMemo(() => {
    return [...(Array.isArray(projects) ? projects : [])].sort((a, b) => {
      const aa = a?.archived ? 1 : 0;
      const ab = b?.archived ? 1 : 0;
      if (aa !== ab) return aa - ab;
      return String(a?.name || "").localeCompare(String(b?.name || ""), "zh-Hans-CN");
    });
  }, [projects]);

  const handlePick = useCallback(
    (proj) => {
      const pid = proj?.id != null ? String(proj.id) : "";
      if (pid) onSelectProject?.(pid, proj);
    },
    [onSelectProject],
  );

  return (
    <div className="left-pane-placeholder__body">
      <div className="coplanner-picker">
        <h3 className="coplanner-picker__title">选择项目</h3>
        <p className="coplanner-picker__hint">此对话尚未打开项目，选择一个开始规划。</p>
        {error ? (
          <p className="coplanner-picker__empty" role="alert">
            {error}
          </p>
        ) : loading && !sorted.length ? (
          <p className="coplanner-picker__empty" aria-live="polite">
            正在加载项目…
          </p>
        ) : sorted.length === 0 ? (
          <p className="coplanner-picker__empty">暂无项目。</p>
        ) : (
          <ul className="coplanner-picker__list">
            {sorted.map((p) => (
              <li key={String(p.id)}>
                <button
                  type="button"
                  className="coplanner-picker__item"
                  onClick={() => handlePick(p)}
                  title={p.name || "(未命名)"}
                >
                  <Folder size={16} strokeWidth={2} aria-hidden className="coplanner-picker__item-icon" />
                  <span className="coplanner-picker__item-name">{p.name || "(未命名)"}</span>
                  {p.archived ? <span className="coplanner-picker__badge">已归档</span> : null}
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

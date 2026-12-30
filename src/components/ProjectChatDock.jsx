import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { MessageSquare, MessagesSquare, Plus, Search, X } from "lucide-react";

import ChatConversationPanel from "./ChatConversationPanel.jsx";
import { formatAgentDisplayLabel, resolveNewConversationAgentId } from "../utils/agentDisplay.js";
import { buildAuthHeaders, fetchUserProjects } from "../flowtaskCoreInit.js";
import { decryptConvListTitles } from "../lib/convTitleDecrypt.js";
import { lsGet, lsGetJSON, lsSet, lsSetJSON, LS_KEYS } from "../lib/localSettings.js";
import { formatUserDateTime, userInstantEpoch } from "../utils/userTime.js";
import "./project-chat-dock.css";

const DEFAULT_WIDTH_PX = 440;
const MIN_WIDTH_PX = 340;

/** 选择器的搜索范围分段（顺序即呈现顺序） */
const SCOPES = [
  { key: "project", label: "项目内", title: "只搜索归属本项目的对话" },
  { key: "all", label: "全部", title: "搜索全部对话（含未归属与别的项目）" },
];

/** 上限跟随窗口宽（项目图至少留 380px 可用），与 Cowriter 分栏同口径的「不许把主视图挤没」。 */
function clampDockWidth(px) {
  const raw = Number(px);
  const winW = typeof window !== "undefined" ? window.innerWidth || 1280 : 1280;
  const max = Math.max(MIN_WIDTH_PX, Math.min(960, winW - 380));
  if (!Number.isFinite(raw)) return Math.min(DEFAULT_WIDTH_PX, max);
  return Math.round(Math.min(max, Math.max(MIN_WIDTH_PX, raw)));
}

function readPersistedWidth(storageKey) {
  return clampDockWidth(Number(lsGet(storageKey, DEFAULT_WIDTH_PX)));
}

/**
 * 读回上次卡内打开的对话（id + 顺序 + 标题 + 活动项）。
 * 数组顺序就是 tab 顺序；标题一并存下来，恢复时 tab 立刻有文案，不必等各面板 boot 回填。
 * 传空 key = 该宿主不持久化（当前项目页即如此，行为不变）。
 */
function readPersistedOpenConvs(storageKey) {
  if (!storageKey) return { ids: [], meta: {}, activeId: null };
  const saved = lsGetJSON(storageKey, null);
  const list = Array.isArray(saved?.convs) ? saved.convs : [];
  const ids = [];
  const meta = {};
  for (const c of list) {
    const id = String(c?.id || "").trim();
    if (!id || ids.includes(id)) continue;
    ids.push(id);
    meta[id] = { title: String(c?.title || "").trim() || "新对话" };
  }
  const rawActive = saved?.activeId != null ? String(saved.activeId).trim() : "";
  return { ids, meta, activeId: (rawActive && ids.includes(rawActive) && rawActive) || ids[0] || null };
}

function formatConvTime(iso) {
  return formatUserDateTime(iso, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** 与 CoplannerProjectTab 同款胶囊（灰色轨道 + 选中白色浮片），换成对话语义。 */
function DockConversationTab({ cid, label, isActive, awaitingUser, streaming, onSelect, onClose }) {
  const text = label || "新对话";
  return (
    <div
      className={`cowriter-doc-tab-segment${isActive ? " cowriter-doc-tab-segment--active" : ""}`}
      role="none"
    >
      <button
        type="button"
        className="cowriter-doc-tab-segment-main"
        role="tab"
        aria-selected={isActive}
        onClick={() => onSelect(cid)}
        title={awaitingUser ? `${text} · 等待你回应` : text}
      >
        {awaitingUser ? (
          <span
            className="project-chat-dock__tab-awaiting-user"
            aria-label="等待你回应"
            title="等待你回应"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z" />
              <circle cx="8" cy="12" r="1.15" fill="currentColor" stroke="none" />
              <circle cx="12" cy="12" r="1.15" fill="currentColor" stroke="none" />
              <circle cx="16" cy="12" r="1.15" fill="currentColor" stroke="none" />
            </svg>
          </span>
        ) : streaming ? (
          <span className="project-chat-dock__tab-spinner" aria-hidden />
        ) : null}
        <span className="cowriter-doc-tab-segment-label">{text}</span>
      </button>
      <button
        type="button"
        className="cowriter-doc-tab-segment-dismiss"
        aria-label={`关闭对话 ${text}`}
        title="关闭此对话"
        onClick={(e) => {
          e.stopPropagation();
          onClose(cid);
        }}
      >
        <X className="cowriter-doc-tab-segment-dismiss-icon" size={10} strokeWidth={2} aria-hidden />
      </button>
    </div>
  );
}

/**
 * 工作区右侧「对话卡」—— Coplanner 的镜像形态，两个工作区共用一份实现。
 *
 * Coplanner：对话是主视图，FlowTask 项目图作为左侧 companion pane（CoplannerPane）。
 * 本组件把这层关系反过来——工作区主体（项目任务图 / Docs 文档）是主视图，对话是右侧 companion：
 *   - 卡片外观 / 顶部悬浮 tab 条 / 关闭钮全部复用 Cowriter 那一套全局类，与 Coplanner 视觉同构；
 *   - 多对话 tab 常驻（对标 ChatTab 的 .chat-panels-stack：非激活面板不卸载，只翻 is-active），
 *     切 tab 不丢流式与草稿；
 *   - 空态 / 顶栏左侧列表钮 → 对话选择器 + 现场新建。
 *
 * 两种宿主的差别只在「有没有项目归属」这一件事上（projectId 传空即 Docs 形态）：
 *   项目页：选择器可在「项目内 / 全部」间切范围，新建的对话自动绑定 flowtask_project_id；
 *   Docs 页：对话与文档之间后端没有归属关系可言，故恒为全部范围、不显范围分段、新建不绑定。
 *
 * 引用（图上任务节点 / 文档树节点右键「引用到对话」）由宿主 ChatTab 收成 hostRefRequest 下发，
 * 这里只负责转交给当前激活的面板；尚未打开任何对话时请求原样挂着，用户选/建对话后由面板 mount 时消费。
 */
export default function ProjectChatDock({
  /** 空 = Docs 等无项目归属的工作区形态（见上方说明） */
  projectId,
  projectName = "",
  session,
  coreApi,
  onClose,
  onError,
  /** 待注入 composer 的引用请求，见 ChatConversationPanel.hostRefRequest */
  hostRefRequest = null,
  onHostRefConsumed,
  /** 当前激活对话变化时上报，供宿主避免同一对话在主聊天栈里重复「激活」 */
  onActiveConversationChange,
  /** 任务聚焦外包：卡内任务工具卡点标题 / 任务卡完成自动聚焦 → 去动宿主那张主任务图 */
  onHostFocusTask,
  /**
   * 卡宽的本地偏好键。两个宿主各存各的——项目图旁想要多宽、文档旁想要多宽是两回事，
   * 共用一个键会让在一边拖宽顺手改掉另一边。不传则沿用项目页那份（向后兼容）。
   */
  widthStorageKey = LS_KEYS.projectChatDockWidth,
  /**
   * 卡内已打开对话（id + 顺序 + 活动项）的本地偏好键；不传 = 不持久化（项目页当前如此）。
   * 与主页 tab 行同样的「记住上次开着哪些、什么顺序、选中谁」，只是主页那份走主进程 userData
   * 的专属槽位（coreApi.setOpenConversations），本卡走本机偏好，见 LS_KEYS 里的说明。
   */
  openConvsStorageKey = null,
  /** ChatTab 透传给 ChatConversationPanel 的公共 props（模型/agent 菜单等） */
  panelProps,
  /** 全局会话元信息回写（标题等），与主聊天列表共用 */
  onConversationMetaUpdate,
  onPanelStreamingChange,
  panelStreamingById = {},
  panelAwaitingUserById = {},
  /** 外层宿主（ChatTab）传入的可见与遮挡状态；被 overlayActive / appOverlayBlocked / hidden 遮挡时为 false */
  surfaceVisible = true,
}) {
  const pid = String(projectId || "").trim();
  /** 无项目归属的宿主（Docs 页）：没有「项目内」这个范围可言，恒走全部、不渲染范围分段 */
  const scoped = Boolean(pid);
  const base = String(session?.server_base_url || "").trim().replace(/\/$/, "");

  /** 上次的卡内 tab 快照，只在挂载那次读一遍盘（三个 state 的懒初值共用） */
  const restoredRef = useRef(undefined);
  if (restoredRef.current === undefined) {
    restoredRef.current = readPersistedOpenConvs(openConvsStorageKey);
  }

  /** 卡内已打开的对话（对标 CoplannerPane 的 openProjectIds），顺序即 tab 顺序 */
  const [openIds, setOpenIds] = useState(() => restoredRef.current.ids);
  const openIdsRef = useRef(openIds);
  openIdsRef.current = openIds;
  const [activeId, setActiveId] = useState(() => restoredRef.current.activeId);
  /** cid → { title, updated_at }：tab 文案，来源为上次快照 + 选择器列表 + 面板回写 */
  const [metaById, setMetaById] = useState(() => restoredRef.current.meta);
  const [pickerOpen, setPickerOpen] = useState(false);
  /**
   * 选择器的搜索范围："project"=只看归属本项目的对话（默认，项目卡的本分）；
   * "all"=全部对话（含未归属与别的项目的）。后者就是 /api/conversations 不带
   * flowtask_project_id 的原样返回，无需后端配合。
   * 两个范围各自缓存一份列表（null=还没拉过）：来回切不重拉、也不会把上一个范围的结果错渲染成新范围。
   */
  const [rawScope, setScope] = useState("project");
  const scope = scoped ? rawScope : "all";
  const [convsByScope, setConvsByScope] = useState({ project: null, all: null });
  const [listLoading, setListLoading] = useState(false);
  const [listError, setListError] = useState(null);
  const [search, setSearch] = useState("");
  const [creating, setCreating] = useState(false);
  /** 「全部」范围下给每条对话标归属用的 项目 id → 名称（懒拉一次，与项目胶囊下拉同源 /api/flowtask/projects） */
  const [projectNameById, setProjectNameById] = useState(null);

  const convs = convsByScope[scope];

  /** 未打开任何对话时选择器常驻（无可关闭的底层内容） */
  const showPicker = pickerOpen || openIds.length === 0;

  /* ── 分栏宽度 + 左缘拖拽 ── */
  const [width, setWidth] = useState(() => readPersistedWidth(widthStorageKey));
  const [resizing, setResizing] = useState(false);
  const resizeStartXRef = useRef(0);
  const resizeStartWidthRef = useRef(0);
  const widthRef = useRef(width);
  widthRef.current = width;

  const onResizeStart = useCallback((e) => {
    e.preventDefault();
    e.stopPropagation();
    resizeStartXRef.current = e.clientX;
    resizeStartWidthRef.current = widthRef.current;
    setResizing(true);
  }, []);

  useEffect(() => {
    if (!resizing) return undefined;
    // 把手在左缘：指针右移 = 卡片变窄，故取负 delta
    const onMove = (e) => {
      setWidth(clampDockWidth(resizeStartWidthRef.current - (e.clientX - resizeStartXRef.current)));
    };
    const onUp = () => {
      setResizing(false);
      lsSet(widthStorageKey, String(widthRef.current));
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
  }, [resizing, widthStorageKey]);

  /**
   * 落盘卡内 tab 快照（开了哪些 / 什么顺序 / 选中谁）。开关 tab、拖顺序、改标题都会走到这里。
   * 注意收起对话卡或离开本页只是卸载组件，不清快照——与主页 tab 行同样的语义：下次回来照旧摆着。
   * 真正的移除只有「关掉这个 tab」（closeConversationTab 改了 openIds）。
   */
  useEffect(() => {
    if (!openConvsStorageKey) return;
    lsSetJSON(openConvsStorageKey, {
      convs: openIds.map((id) => ({ id, title: metaById[id]?.title || "新对话" })),
      activeId: activeId || "",
    });
  }, [openConvsStorageKey, openIds, activeId, metaById]);

  /* ── 选择器数据源（与 ProjectChatPanel 同一端点，只是 scope=all 时不带项目过滤） ── */
  const loadConversations = useCallback(
    async (which) => {
      if (!base) return;
      if (which === "project" && !pid) return;
      setListLoading(true);
      setListError(null);
      try {
        const url =
          which === "all"
            ? `${base}/api/conversations`
            : `${base}/api/conversations?flowtask_project_id=${encodeURIComponent(pid)}`;
        const res = await fetch(url, { headers: buildAuthHeaders() });
        const json = res.ok ? await res.json() : [];
        // 直连网关不经 Core 解密，加密对话 title 是 [encrypted title] 哨兵，本地解一遍
        const list = decryptConvListTitles(Array.isArray(json) ? json : []);
        setConvsByScope((prev) => ({ ...prev, [which]: list }));
      } catch (e) {
        setListError(e?.message || String(e));
        setConvsByScope((prev) => ({ ...prev, [which]: [] }));
      } finally {
        setListLoading(false);
      }
    },
    [pid, base],
  );

  useEffect(() => {
    if (!showPicker) return;
    void loadConversations(scope);
  }, [showPicker, scope, loadConversations]);

  /** 「全部」范围才需要项目名（给每条对话标归属）；拉一次即够，切回项目内不重拉。 */
  useEffect(() => {
    if (scope !== "all" || projectNameById) return;
    let cancelled = false;
    (async () => {
      const list = await fetchUserProjects();
      if (cancelled) return;
      const m = {};
      for (const p of Array.isArray(list) ? list : []) {
        if (p?.id != null) m[String(p.id)] = String(p.name || "").trim() || "(未命名)";
      }
      setProjectNameById(m);
    })();
    return () => {
      cancelled = true;
    };
  }, [scope, projectNameById]);

  useEffect(() => {
    onActiveConversationChange?.(activeId || "");
  }, [activeId, onActiveConversationChange]);

  useEffect(
    () => () => {
      onActiveConversationChange?.("");
    },
    [onActiveConversationChange],
  );

  const openConversation = useCallback((cid, seed) => {
    const id = String(cid || "").trim();
    if (!id) return;
    setMetaById((prev) => ({
      ...prev,
      [id]: {
        ...(prev[id] || {}),
        ...(seed && typeof seed === "object" ? seed : {}),
        title: seed?.title || prev[id]?.title || "新对话",
      },
    }));
    setOpenIds((prev) => (prev.includes(id) ? prev : [...prev, id]));
    setActiveId(id);
    setPickerOpen(false);
  }, []);

  /** 关 tab 要同时算「下一个该激活谁」，两处 state 联动——用 ref 快照算好再各自 set，
   *  别在 setOpenIds 的 updater 里调另一个 setter（与 ChatTab.closeConversationTab 同款写法）。 */
  const closeConversationTab = useCallback((cid) => {
    const id = String(cid || "").trim();
    if (!id) return;
    const prev = openIdsRef.current;
    const idx = prev.indexOf(id);
    if (idx < 0) return;
    const next = prev.filter((x) => x !== id);
    setOpenIds(next);
    setActiveId((cur) =>
      cur !== id ? cur : next.length > 0 ? next[Math.min(idx, next.length - 1)] : null,
    );
  }, []);

  /** 新建一条对话并绑定到本项目（加密口径与主聊天「新建对话」一致）。 */
  const createConversation = useCallback(async () => {
    if (creating) return;
    if (!coreApi || typeof coreApi.startConversation !== "function") {
      onError?.("当前版本不支持新建对话");
      return;
    }
    const hasKUser = (() => {
      try {
        return Boolean(window.localStorage?.getItem("flowuser_kUser"));
      } catch {
        return false;
      }
    })();
    if (!hasKUser) {
      onError?.("本机暂未持有加密主密钥（K_user），请重新登录以解锁新建对话能力。");
      return;
    }
    setCreating(true);
    try {
      // 与主聊天「新建对话」一致：default 还在列表里就用 default，否则落列表第一个。
      const boundAgentId = await resolveNewConversationAgentId(coreApi);
      const res = await coreApi.startConversation({
        encrypted: true,
        ...(boundAgentId ? { bound_agent_id: boundAgentId } : undefined),
      });
      const cid = String(res?.conversation?.id || "").trim();
      if (!cid) throw new Error("未返回新对话");
      // 绑定 flowtask_project_id：服务端据此维护项目 → 对话反向索引，
      // 对话侧进 Coplanner 时也能靠它回填本项目（captureConversationBoundProject）。
      if (typeof coreApi.setConversationFlowtaskProject === "function" && pid) {
        try {
          await coreApi.setConversationFlowtaskProject({
            conversation_id: cid,
            flowtask_project_id: pid,
          });
        } catch (e) {
          console.warn("[project-chat-dock] bind flowtask_project_id failed", e);
        }
      }
      const newBoundAgentId = String(res?.conversation?.bound_agent_id || "").trim();
      const newAgentProfile = res?.conversation?.agent_profile;
      openConversation(cid, {
        title: "新对话",
        updated_at: new Date().toISOString(),
        ...(newBoundAgentId ? { bound_agent_id: newBoundAgentId } : {}),
        ...(newAgentProfile ? { agent_profile: newAgentProfile } : {}),
      });
      // 新建的必然归属本项目，两份缓存都过期了：当前这份就地重拉，另一份置空等下次切过去再拉
      setConvsByScope((prev) =>
        scope === "all" ? { project: null, all: prev.all } : { project: prev.project, all: null },
      );
      void loadConversations(scope);
    } catch (e) {
      onError?.(`新建对话失败：${e?.message || e}`);
    } finally {
      setCreating(false);
    }
  }, [creating, coreApi, pid, scope, onError, openConversation, loadConversations]);

  const handleMetaUpdate = useCallback(
    (cid, patch) => {
      const id = String(cid || "").trim();
      if (id && patch && typeof patch === "object") {
        setMetaById((prev) => {
          const cur = prev[id] || {};
          if (Object.keys(patch).every((k) => cur[k] === patch[k])) return prev;
          return { ...prev, [id]: { ...cur, ...patch } };
        });
      }
      onConversationMetaUpdate?.(cid, patch);
    },
    [onConversationMetaUpdate],
  );

  /** composer 上的 agent 名：口径与 ChatTab 的 panelAgentLabel 一致（profile 显示名 > 绑定 id > default）。 */
  const agentLabelOf = useCallback(
    (cid) => {
      const m = metaById[cid] || {};
      const name =
        typeof m.agent_profile?.display_name === "string" ? m.agent_profile.display_name.trim() : "";
      if (name) return name;
      return formatAgentDisplayLabel(String(m.bound_agent_id || "").trim() || "default");
    },
    [metaById],
  );

  const filteredConvs = useMemo(() => {
    const list = [...(convs || [])].sort(
      (a, b) => userInstantEpoch(b.updated_at) - userInstantEpoch(a.updated_at),
    );
    const q = search.trim().toLowerCase();
    if (!q) return list;
    return list.filter((c) => String(c.title || "新对话").toLowerCase().includes(q));
  }, [convs, search]);

  /** 「全部」范围下每行的归属徽标：本项目 / 别的项目名 / 未归属。项目内范围不显示（恒本项目）。 */
  const ownerOf = useCallback(
    (c) => {
      if (scope !== "all") return null;
      const owner = c?.flowtask_project_id != null ? String(c.flowtask_project_id).trim() : "";
      if (!owner) return { label: "未归属", mine: false };
      if (owner === pid) return { label: "本项目", mine: true };
      // 项目名还没拉回来（或该项目不在我的列表里，如别人共享给我的）→ 先给个中性标，不显 id
      return { label: projectNameById?.[owner] || "其它项目", mine: false };
    },
    [scope, pid, projectNameById],
  );

  /** 还没有对话可注入时，选择器上方提示「已选中 X，选完就插进去」；有活动对话则立刻消费、无需提示 */
  const pendingRef = useMemo(() => {
    if (!hostRefRequest || activeId) return null;
    const isDoc = hostRefRequest.kind === "flowdoc";
    return {
      noun: isDoc ? "文档" : "任务",
      title: String(hostRefRequest.title || "").trim() || (isDoc ? "文档" : "任务"),
    };
  }, [hostRefRequest, activeId]);

  return (
    <div
      className={`project-chat-dock-shell${resizing ? " project-chat-dock-shell--resizing" : ""}`}
      style={{ width: `${width}px` }}
    >
      <div
        className="project-chat-dock-resize-handle"
        onMouseDown={onResizeStart}
        title="拖拽调整对话区宽度"
        role="separator"
        aria-orientation="vertical"
        aria-valuenow={width}
      />
      <aside
        className="cowriter-doc-pane project-chat-dock"
        aria-label={`${projectName || "项目"}的对话`}
        style={{ "--project-chat-dock-width": `${width}px` }}
      >
        <div className="cowriter-doc-floating-bar">
          <div className="cowriter-doc-tabs" role="tablist" aria-label="卡内已打开的对话">
            <div className="cowriter-doc-tabs-scroll">
              <div className="cowriter-doc-tabs-track">
                <div className="cowriter-doc-catalog-in-track cowriter-doc-catalog-in-track--combo">
                  <button
                    type="button"
                    className="cowriter-doc-catalog-inline-btn"
                    onClick={() => setPickerOpen((v) => !v)}
                    title="本项目的对话"
                    aria-label="本项目的对话"
                    aria-expanded={showPicker}
                  >
                    <MessagesSquare size={14} strokeWidth={2} aria-hidden />
                  </button>
                  <span className="cowriter-doc-lead-divider" aria-hidden />
                  <button
                    type="button"
                    className="cowriter-doc-catalog-inline-btn"
                    onClick={createConversation}
                    disabled={creating}
                    title="在本项目新建对话"
                    aria-label="在本项目新建对话"
                  >
                    <Plus size={14} strokeWidth={2} aria-hidden />
                  </button>
                </div>
                {openIds.map((cid) => (
                  <DockConversationTab
                    key={cid}
                    cid={cid}
                    label={metaById[cid]?.title}
                    isActive={cid === activeId}
                    awaitingUser={Boolean(panelAwaitingUserById?.[cid])}
                    streaming={Boolean(panelStreamingById[cid])}
                    onSelect={setActiveId}
                    onClose={closeConversationTab}
                  />
                ))}
              </div>
            </div>
          </div>
          <div className="cowriter-doc-close-slot">
            <button
              type="button"
              className="cowriter-doc-pane-close"
              onClick={onClose}
              title="收起对话区（项目视图恢复整宽）"
              aria-label="收起对话区"
            >
              <X size={16} strokeWidth={2} aria-hidden />
            </button>
          </div>
        </div>

        <div className="project-chat-dock__stack">
          {openIds.map((cid) => {
            const isActive = cid === activeId;
            return (
              <div
                key={cid}
                className={`chat-panel-layer${isActive ? " is-active" : ""}`}
                inert={!isActive || undefined}
                aria-hidden={!isActive}
              >
                <ChatConversationPanel
                  {...panelProps}
                  panelId={cid}
                  isActive={isActive}
                  surfaceVisible={Boolean(surfaceVisible && isActive && !showPicker)}
                  session={session}
                  coreApi={coreApi}
                  onError={onError}
                  onConversationMetaUpdate={handleMetaUpdate}
                  onStreamingChange={onPanelStreamingChange}
                  onRequestCloseTab={closeConversationTab}
                  agentComposerDisplayLabel={agentLabelOf(cid)}
                  boundAgentId={metaById[cid]?.bound_agent_id}
                  disableLeftPane
                  onHostFocusTask={onHostFocusTask}
                  hostRefRequest={isActive ? hostRefRequest : null}
                  onHostRefConsumed={onHostRefConsumed}
                />
              </div>
            );
          })}
        </div>

        {showPicker ? (
          <div className="project-chat-dock__picker">
            <div className="project-chat-dock__picker-head">
              <h3 className="project-chat-dock__picker-title">
                {!scoped
                  ? "对话"
                  : scope === "all"
                    ? "全部对话"
                    : projectName
                      ? `${projectName} · 对话`
                      : "本项目的对话"}
              </h3>
              {pendingRef ? (
                <p className="project-chat-dock__picker-hint project-chat-dock__picker-hint--ref">
                  已选中{pendingRef.noun}「{pendingRef.title}」，选择或新建一条对话后会自动插入输入框。
                </p>
              ) : !scoped ? (
                <p className="project-chat-dock__picker-hint">
                  选择一条已有对话，或新建一条。文档树里右键节点可把文档引用进当前对话。
                </p>
              ) : scope === "all" ? (
                <p className="project-chat-dock__picker-hint">
                  正在搜索全部对话；打开别的项目 / 未归属的对话不会改变它的归属。
                </p>
              ) : (
                <p className="project-chat-dock__picker-hint">
                  选择一条已归属本项目的对话，或新建一条（自动绑定本项目）。
                </p>
              )}
              <button
                type="button"
                className="project-chat-dock__new"
                onClick={createConversation}
                disabled={creating}
              >
                <Plus size={14} strokeWidth={2} aria-hidden />
                <span>{creating ? "正在新建…" : "新建对话"}</span>
              </button>
              <div className="project-chat-dock__search-row">
                <label className="project-chat-dock__search">
                  <Search size={14} strokeWidth={2} aria-hidden />
                  <input
                    type="search"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder={
                      !scoped ? "搜索对话…" : scope === "all" ? "搜索全部对话…" : "搜索本项目对话…"
                    }
                    autoComplete="off"
                    spellCheck={false}
                  />
                </label>
                {/* 搜索范围：项目内（默认）/ 全部。两份列表各自缓存，切换不清搜索词。
                    无项目归属的宿主（Docs 页）没有「项目内」可选，整段不渲染。 */}
                {scoped ? (
                  <div className="project-chat-dock__scope" role="group" aria-label="搜索范围">
                    {SCOPES.map((s) => (
                      <button
                        key={s.key}
                        type="button"
                        className={`project-chat-dock__scope-btn${scope === s.key ? " is-active" : ""}`}
                        aria-pressed={scope === s.key}
                        onClick={() => setScope(s.key)}
                        title={s.title}
                      >
                        {s.label}
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>
            </div>
            {listError ? (
              <p className="project-chat-dock__empty" role="alert">
                {listError}
              </p>
            ) : !convs ? (
              /* 该范围还没拉过（首开 / 刚切范围）→ 加载态；已有缓存则直接渲染旧数据，后台静默刷新 */
              <p className="project-chat-dock__empty" aria-live="polite">
                正在加载对话…
              </p>
            ) : filteredConvs.length === 0 ? (
              <p className="project-chat-dock__empty">
                {search.trim()
                  ? scope === "all"
                    ? "没有匹配的对话。"
                    : "本项目里没有匹配的对话，可切到「全部」再找找。"
                  : scope === "all"
                    ? "还没有任何对话，先新建一条吧。"
                    : "本项目下还没有对话，先新建一条吧。"}
              </p>
            ) : (
              <ul className="project-chat-dock__list">
                {filteredConvs.map((c) => {
                  const cid = String(c.id);
                  const title = c.title || "新对话";
                  const owner = ownerOf(c);
                  const isAwaiting = Boolean(
                    panelAwaitingUserById && Object.prototype.hasOwnProperty.call(panelAwaitingUserById, cid)
                      ? panelAwaitingUserById[cid]
                      : c.chat_v2_awaiting_user,
                  );
                  return (
                    <li key={cid}>
                      <button
                        type="button"
                        className={`project-chat-dock__item${openIds.includes(cid) ? " is-open" : ""}`}
                        onClick={() =>
                          openConversation(cid, {
                            title,
                            updated_at: c.updated_at || "",
                            bound_agent_id: c.bound_agent_id,
                            agent_profile: c.agent_profile,
                          })
                        }
                        title={owner ? `${title}（${owner.label}）` : title}
                      >
                        <MessageSquare
                          size={14}
                          strokeWidth={2}
                          aria-hidden
                          className="project-chat-dock__item-icon"
                        />
                        {/* 归属徽标只在「全部」范围出现，落到标题下面一行：一行塞不下
                            标题+徽标+时间（卡最窄 340px），标题才是主要扫读目标。 */}
                        <span className="project-chat-dock__item-body">
                          <span className="project-chat-dock__item-title">{title}</span>
                          {owner ? (
                            <span
                              className={`project-chat-dock__item-owner${owner.mine ? " is-mine" : ""}`}
                            >
                              {owner.label}
                            </span>
                          ) : null}
                        </span>
                        {isAwaiting ? (
                          <span
                            className="project-chat-dock__tab-awaiting-user"
                            aria-label="等待你回应"
                            title="等待你回应"
                          >
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                              <path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z" />
                              <circle cx="8" cy="12" r="1.15" fill="currentColor" stroke="none" />
                              <circle cx="12" cy="12" r="1.15" fill="currentColor" stroke="none" />
                              <circle cx="16" cy="12" r="1.15" fill="currentColor" stroke="none" />
                            </svg>
                          </span>
                        ) : null}
                        <span className="project-chat-dock__item-time">
                          {formatConvTime(c.updated_at)}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        ) : null}
      </aside>
    </div>
  );
}

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { MessageSquare, MessagesSquare, Plus, Search, X } from "lucide-react";

import ChatConversationPanel from "./ChatConversationPanel.jsx";
import { formatAgentDisplayLabel } from "../utils/agentDisplay.js";
import { buildAuthHeaders } from "../flowtaskCoreInit.js";
import { decryptConvListTitles } from "../lib/convTitleDecrypt.js";
import { lsGet, lsSet, LS_KEYS } from "../lib/localSettings.js";
import "./project-chat-dock.css";

const DEFAULT_WIDTH_PX = 440;
const MIN_WIDTH_PX = 340;

/** 上限跟随窗口宽（项目图至少留 380px 可用），与 Cowriter 分栏同口径的「不许把主视图挤没」。 */
function clampDockWidth(px) {
  const raw = Number(px);
  const winW = typeof window !== "undefined" ? window.innerWidth || 1280 : 1280;
  const max = Math.max(MIN_WIDTH_PX, Math.min(960, winW - 380));
  if (!Number.isFinite(raw)) return Math.min(DEFAULT_WIDTH_PX, max);
  return Math.round(Math.min(max, Math.max(MIN_WIDTH_PX, raw)));
}

function readPersistedWidth() {
  return clampDockWidth(Number(lsGet(LS_KEYS.projectChatDockWidth, DEFAULT_WIDTH_PX)));
}

function formatConvTime(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString("zh-CN", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** 与 CoplannerProjectTab 同款胶囊（灰色轨道 + 选中白色浮片），换成对话语义。 */
function DockConversationTab({ cid, label, isActive, streaming, onSelect, onClose }) {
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
        title={text}
      >
        {streaming ? <span className="project-chat-dock__tab-spinner" aria-hidden /> : null}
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
 * 项目工作区右侧「对话卡」—— Coplanner 的镜像形态。
 *
 * Coplanner：对话是主视图，FlowTask 项目图作为左侧 companion pane（CoplannerPane）。
 * 本组件把这层关系反过来——项目页（任务图）是主视图，对话作为右侧 companion pane：
 *   - 卡片外观 / 顶部悬浮 tab 条 / 关闭钮全部复用 Cowriter 那一套全局类，与 Coplanner 视觉同构；
 *   - 多对话 tab 常驻（对标 ChatTab 的 .chat-panels-stack：非激活面板不卸载，只翻 is-active），
 *     切 tab 不丢流式与草稿；
 *   - 空态 / 顶栏左侧列表钮 → 对话选择器：列出本项目名下的对话（同 ProjectChatPanel 的
 *     /api/conversations?flowtask_project_id=…），也可现场新建一条并绑定到本项目。
 *
 * 任务引用（图上节点右键「引用到对话」）由宿主 ChatTab 收成 taskRefRequest 下发，这里只负责
 * 转交给当前激活的面板；尚未打开任何对话时请求原样挂着，用户选/建对话后由面板 mount 时消费。
 */
export default function ProjectChatDock({
  projectId,
  projectName = "",
  session,
  coreApi,
  onClose,
  onError,
  /** {requestId,taskId,projectId,title,mode}：图上右键选中的任务，待注入 composer */
  taskRefRequest = null,
  onTaskRefConsumed,
  /** 当前激活对话变化时上报，供宿主避免同一对话在主聊天栈里重复「激活」 */
  onActiveConversationChange,
  /** 任务聚焦外包：卡内任务工具卡点标题 / 任务卡完成自动聚焦 → 去动宿主那张主任务图 */
  onHostFocusTask,
  /** ChatTab 透传给 ChatConversationPanel 的公共 props（模型/agent 菜单等） */
  panelProps,
  /** 全局会话元信息回写（标题等），与主聊天列表共用 */
  onConversationMetaUpdate,
  onPanelStreamingChange,
}) {
  const pid = String(projectId || "").trim();
  const base = String(session?.server_base_url || "").trim().replace(/\/$/, "");

  /** 卡内已打开的对话（对标 CoplannerPane 的 openProjectIds） */
  const [openIds, setOpenIds] = useState([]);
  const openIdsRef = useRef(openIds);
  openIdsRef.current = openIds;
  const [activeId, setActiveId] = useState(null);
  /** cid → { title, updated_at }：tab 文案，来源为选择器列表 + 面板回写 */
  const [metaById, setMetaById] = useState({});
  /** cid → bool：本卡内的流式态（tab 转圈），与全局 panelStreamingById 并行维护 */
  const [streamingById, setStreamingById] = useState({});

  const [pickerOpen, setPickerOpen] = useState(false);
  const [convs, setConvs] = useState([]);
  const [listLoading, setListLoading] = useState(false);
  const [listError, setListError] = useState(null);
  const [search, setSearch] = useState("");
  const [creating, setCreating] = useState(false);

  /** 未打开任何对话时选择器常驻（无可关闭的底层内容） */
  const showPicker = pickerOpen || openIds.length === 0;

  /* ── 分栏宽度 + 左缘拖拽 ── */
  const [width, setWidth] = useState(readPersistedWidth);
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
      lsSet(LS_KEYS.projectChatDockWidth, String(widthRef.current));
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
  }, [resizing]);

  /* ── 本项目对话列表（选择器数据源，与 ProjectChatPanel 同一端点） ── */
  const loadConversations = useCallback(async () => {
    if (!pid || !base) return;
    setListLoading(true);
    setListError(null);
    try {
      const res = await fetch(
        `${base}/api/conversations?flowtask_project_id=${encodeURIComponent(pid)}`,
        { headers: buildAuthHeaders() },
      );
      const json = res.ok ? await res.json() : [];
      // 直连网关不经 Core 解密，加密对话 title 是 [encrypted title] 哨兵，本地解一遍
      setConvs(decryptConvListTitles(Array.isArray(json) ? json : []));
    } catch (e) {
      setListError(e?.message || String(e));
      setConvs([]);
    } finally {
      setListLoading(false);
    }
  }, [pid, base]);

  useEffect(() => {
    if (!showPicker) return;
    void loadConversations();
  }, [showPicker, loadConversations]);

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
    setStreamingById((m) => {
      if (!(id in m)) return m;
      const { [id]: _drop, ...rest } = m;
      return rest;
    });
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
      const res = await coreApi.startConversation({ encrypted: true });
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
      openConversation(cid, { title: "新对话", updated_at: new Date().toISOString() });
      void loadConversations();
    } catch (e) {
      onError?.(`新建对话失败：${e?.message || e}`);
    } finally {
      setCreating(false);
    }
  }, [creating, coreApi, pid, onError, openConversation, loadConversations]);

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

  const handleStreamingChange = useCallback(
    (cid, streaming) => {
      const id = String(cid || "").trim();
      if (id) {
        setStreamingById((prev) => {
          if (Boolean(prev[id]) === Boolean(streaming)) return prev;
          if (streaming) return { ...prev, [id]: true };
          const { [id]: _drop, ...rest } = prev;
          return rest;
        });
      }
      onPanelStreamingChange?.(cid, streaming);
    },
    [onPanelStreamingChange],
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
    const list = [...convs].sort(
      (a, b) => new Date(b.updated_at || 0).getTime() - new Date(a.updated_at || 0).getTime(),
    );
    const q = search.trim().toLowerCase();
    if (!q) return list;
    return list.filter((c) => String(c.title || "新对话").toLowerCase().includes(q));
  }, [convs, search]);

  const pendingRefTitle =
    taskRefRequest && !activeId ? String(taskRefRequest.title || "").trim() || "任务" : "";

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
                    streaming={Boolean(streamingById[cid])}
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
                  session={session}
                  coreApi={coreApi}
                  onError={onError}
                  onConversationMetaUpdate={handleMetaUpdate}
                  onStreamingChange={handleStreamingChange}
                  onRequestCloseTab={closeConversationTab}
                  agentComposerDisplayLabel={agentLabelOf(cid)}
                  disableLeftPane
                  onHostFocusTask={onHostFocusTask}
                  taskRefRequest={isActive ? taskRefRequest : null}
                  onTaskRefConsumed={onTaskRefConsumed}
                />
              </div>
            );
          })}
        </div>

        {showPicker ? (
          <div className="project-chat-dock__picker">
            <div className="project-chat-dock__picker-head">
              <h3 className="project-chat-dock__picker-title">
                {projectName ? `${projectName} · 对话` : "本项目的对话"}
              </h3>
              {pendingRefTitle ? (
                <p className="project-chat-dock__picker-hint project-chat-dock__picker-hint--ref">
                  已选中任务「{pendingRefTitle}」，选择或新建一条对话后会自动插入输入框。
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
              <label className="project-chat-dock__search">
                <Search size={14} strokeWidth={2} aria-hidden />
                <input
                  type="search"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="搜索对话…"
                  autoComplete="off"
                  spellCheck={false}
                />
              </label>
            </div>
            {listError ? (
              <p className="project-chat-dock__empty" role="alert">
                {listError}
              </p>
            ) : listLoading && convs.length === 0 ? (
              <p className="project-chat-dock__empty" aria-live="polite">
                正在加载对话…
              </p>
            ) : filteredConvs.length === 0 ? (
              <p className="project-chat-dock__empty">
                {search.trim() ? "没有匹配的对话。" : "本项目下还没有对话，先新建一条吧。"}
              </p>
            ) : (
              <ul className="project-chat-dock__list">
                {filteredConvs.map((c) => {
                  const cid = String(c.id);
                  const title = c.title || "新对话";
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
                        title={title}
                      >
                        <MessageSquare
                          size={14}
                          strokeWidth={2}
                          aria-hidden
                          className="project-chat-dock__item-icon"
                        />
                        <span className="project-chat-dock__item-title">{title}</span>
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

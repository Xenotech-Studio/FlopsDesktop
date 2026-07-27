/**
 * 项目工作区（body 部分）—— 从旧 ProjectsTab 抽出的三态面板，供 ChatTab 在选中项目后复用。
 *
 * 旧 ProjectsTab 把「居中 sub-tab header + 三面板」打包成一个 ProjectWorkspace；
 * 新导航把 sub-tab（Chats / Tasks / Info）上移到 ChatTab 的 conversation-bar 里，这里只保留
 * 受控的 body：由父级传入 activeTab（'chat' | 'graph' | 'info'）决定显示哪个面板。
 *
 * 三个面板（对话列表 / 任务规划图 / 基本信息）逻辑与原 ProjectsTab 一比一，
 * 数据全部直连远端 Flops 网关（见 flowtaskCoreInit.js），不经 core IPC。
 */

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ReactFlowProvider } from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { ViewportStoreProvider } from '../flowtask-core/components/FlowChart/viewport/ViewportStore.js';
import { desktopViewportStore } from './desktopViewportStore.js';
import {
    AtSign,
    Folder,
    FolderPlus,
    MessageSquare,
    Search,
} from 'lucide-react';

import {
    FlowChart,
    TaskInspectorSidebar,
    TaskInspectorBottomPanel,
    useTaskGraph,
    useTaskViewMode,
    getClientInstanceId,
    getDeviceInstanceId,
} from '../flowtask-core';
import {
    taskApi,
    buildAuthHeaders,
} from '../flowtaskCoreInit.js';
import { decryptConvListTitles } from '../lib/convTitleDecrypt.js';
import ProjectFolderModal from './ProjectFolderModal.jsx';
import './projects-tab.css';

const NOOP = () => {};
/** Desktop MVP 无昵称系统：回调 null，UserNameDisplay 回退展示 userId */
const requestUserInfo = (_id, cb) => {
    if (typeof cb === 'function') cb(null);
};

const serverBaseOf = (session) =>
    String(session?.server_base_url || '').trim().replace(/\/$/, '');

/** Desktop MVP 无昵称系统：peek 恒为 null，展示回退到 userId。 */
const peekUserInfo = () => null;

/* ───────────────────────── 协作提示（他人正在编辑/移动） ───────────────────────── */
// 逻辑一比一搬自独立站 FlowTask/src/App.jsx。

function formatTaskIdsForPresence(tasks, taskIds) {
    if (!taskIds?.length) return '节点';
    if (taskIds.length === 1) {
        const t = tasks.find((x) => String(x.id) === String(taskIds[0]));
        return t?.title ? `「${t.title}」` : `任务 ${taskIds[0]}`;
    }
    const first = tasks.find((x) => String(x.id) === String(taskIds[0]));
    const firstLabel = first?.title ? `「${first.title}」` : `任务 ${taskIds[0]}`;
    return `${firstLabel} 等共 ${taskIds.length} 个节点`;
}

/**
 * 协作条展示过滤：
 * - 其他用户：同一 user_id 仅保留 updated_at 最大的一条（最后活跃）。
 * - 当前用户：只展示「其它设备/浏览器」上的会话（device_id 与当前不同）；同设备多标签整设备隐藏，避免重复。
 * - 无 device_id 的旧数据：退化为仅屏蔽当前标签 client_instance_id。
 */
function selectFlowCollabSessionsForViewer(
    sessions,
    viewerUserId,
    localClientInstanceId,
    localDeviceId
) {
    if (!Array.isArray(sessions) || sessions.length === 0) return [];
    const localCid = localClientInstanceId || '';
    const localDev = localDeviceId || '';

    const mine = [];
    const others = [];
    for (const s of sessions) {
        if (!s) continue;
        if (!s.client_instance_id && !s.presence_key) continue;
        const uid = s.user_id != null ? String(s.user_id) : '';
        const sDevice = s.device_id != null ? String(s.device_id) : '';

        const isViewer =
            viewerUserId != null && uid !== '' && uid === String(viewerUserId);

        if (isViewer) {
            if (localDev && sDevice && sDevice === localDev) {
                continue;
            }
            if (!sDevice && s.client_instance_id === localCid) {
                continue;
            }
            mine.push(s);
        } else {
            others.push(s);
        }
    }

    const rowId = (s) => String(s.presence_key || s.client_instance_id || '');
    const bestByUser = new Map();
    for (const s of others) {
        const uid = s.user_id != null ? String(s.user_id) : '';
        const key = uid || `__row_${rowId(s)}`;
        const ts = Number(s.updated_at);
        const t = Number.isFinite(ts) ? ts : 0;
        const prev = bestByUser.get(key);
        const pts = prev ? Number(prev.updated_at) || 0 : -1;
        if (!prev || t > pts || (t === pts && rowId(s) > rowId(prev))) {
            bestByUser.set(key, s);
        }
    }

    return [...mine, ...bestByUser.values()];
}

function collabBarDisplayName(userId, { viewerUserId, viewerNickname, nickByUserId, peekNick }) {
    const suid = userId != null ? String(userId) : '';
    if (!suid) return '未知用户';
    const vn = viewerNickname != null ? String(viewerNickname).trim() : '';
    if (viewerUserId != null && suid === String(viewerUserId) && vn) {
        return vn;
    }
    const fromApi = nickByUserId[suid] || peekNick;
    if (fromApi && String(fromApi).trim()) {
        return String(fromApi).trim();
    }
    if (/^u_[A-Za-z0-9_-]+$/.test(suid)) {
        return '协作者';
    }
    return suid;
}

/** 底部中央：其他人正在改标题 / 拖节点时的协作提示 */
function RemoteCollabPresenceBar({
    sessions,
    tasks,
    requestUserInfo: reqUser,
    viewerUserId,
    viewerNickname,
}) {
    const [nickByUserId, setNickByUserId] = useState({});

    const sessionsKey = useMemo(
        () =>
            sessions
                .map(
                    (s) =>
                        `${s.presence_key || s.client_instance_id || ''}:${s.device_id || ''}:${s.user_id || ''}:${s.kind || ''}:${s.task_id || ''}:${(s.task_ids || []).join(',')}`
                )
                .join('|'),
        [sessions]
    );

    useEffect(() => {
        let cancelled = false;
        for (const s of sessions) {
            const uidRaw = s.user_id;
            if (uidRaw == null || uidRaw === '') continue;
            const uid = String(uidRaw);
            const peeked = peekUserInfo(uid);
            if (peeked?.nickname) {
                setNickByUserId((prev) =>
                    prev[uid] ? prev : { ...prev, [uid]: peeked.nickname }
                );
            }
            reqUser(uid, (info) => {
                if (cancelled) return;
                const nn = info?.nickname != null ? String(info.nickname).trim() : '';
                if (!nn) return;
                setNickByUserId((prev) => (prev[uid] === nn ? prev : { ...prev, [uid]: nn }));
            });
        }
        return () => {
            cancelled = true;
        };
    }, [sessionsKey, sessions, reqUser]);

    if (!sessions.length) return null;

    return (
        <div className="remote-title-editors-bar" role="status">
            <div className="remote-title-editors-bar__inner">
                {sessions.map((s, i) => {
                    const uid = s.user_id != null ? String(s.user_id) : '';
                    const nick = collabBarDisplayName(s.user_id, {
                        viewerUserId,
                        viewerNickname,
                        nickByUserId,
                        peekNick: peekUserInfo(uid)?.nickname,
                    });
                    const showSelfElsewhere =
                        viewerUserId != null &&
                        uid &&
                        String(uid) === String(viewerUserId);
                    const isDrag = s.kind === 'node_drag';
                    let detail;
                    if (isDrag) {
                        detail = formatTaskIdsForPresence(tasks, s.task_ids);
                    } else {
                        const task = tasks.find((t) => String(t.id) === String(s.task_id));
                        detail = task?.title
                            ? `「${task.title}」`
                            : s.task_id
                              ? `任务 ${s.task_id}`
                              : '任务';
                    }
                    return (
                        <Fragment key={s.presence_key || s.client_instance_id || String(i)}>
                            {i > 0 ? (
                                <span className="remote-title-editors-bar__sep" aria-hidden>
                                    ·
                                </span>
                            ) : null}
                            <span className="remote-title-editors-bar__entry">
                                <strong>{nick}</strong>
                                {showSelfElsewhere ? (
                                    <span className="remote-title-editors-bar__hint">（其他窗口或浏览器）</span>
                                ) : null}
                                {isDrag ? ' 正在移动 ' : ' 正在编辑 '}
                                {detail}
                            </span>
                        </Fragment>
                    );
                })}
            </div>
        </div>
    );
}

/* ───────────────────────── 沉浸式任务图 ───────────────────────── */

export function ProjectGraphPanel({ projectId, userId, unorganizedTopOffset = 0, unorganizedLeftOffset = 0, sidebarId = "project-task-inspector", uiSize, sidebarDefaultWidth, layout = 'sidebar', focusTaskRequest = null, onFocusResult = null, onInsertTaskRef = null }) {
    /** WS 消息按 origin 滤自己（即便 MVP 未接 WS，也按 Web 同构保留 origin 身份） */
    const localOriginRef = useRef({
        userId: userId || null,
        tokenHash: null,
        clientInstanceId: getClientInstanceId(),
        deviceId: getDeviceInstanceId(),
    });
    localOriginRef.current.userId = userId || null;

    const taskGraphRef = useRef(null);

    /* ── 协作交互锁：拖拽/标题编辑期间（lock > 0）推迟远程 project_changed 触发的刷新，
     *    解锁后若期间有过远程变更，合并为一次防抖后台重拉，避免打断本地交互。搬自独立站 App.jsx。 ── */
    const flowChartInteractionLockRef = useRef(0);
    const pendingRemoteRefreshWhileLockedRef = useRef(false);
    const projectChangeReloadTimerRef = useRef(null);

    const runDebouncedRemoteReloadRef = useRef(() => {});
    runDebouncedRemoteReloadRef.current = () => {
        if (projectChangeReloadTimerRef.current) {
            window.clearTimeout(projectChangeReloadTimerRef.current);
        }
        projectChangeReloadTimerRef.current = window.setTimeout(() => {
            projectChangeReloadTimerRef.current = null;
            taskGraphRef.current?.loadTasks?.({ background: true });
        }, 220);
    };

    const requestReloadAfterRemoteSignalRef = useRef(() => {});
    requestReloadAfterRemoteSignalRef.current = () => {
        if (flowChartInteractionLockRef.current > 0) {
            pendingRemoteRefreshWhileLockedRef.current = true;
            return;
        }
        runDebouncedRemoteReloadRef.current();
    };

    const onRemoteProjectChanged = useCallback(() => {
        requestReloadAfterRemoteSignalRef.current();
    }, []);

    const adjustFlowChartInteractionLockRef = useRef(() => {});
    adjustFlowChartInteractionLockRef.current = (delta) => {
        flowChartInteractionLockRef.current += delta;
        if (flowChartInteractionLockRef.current < 0) {
            flowChartInteractionLockRef.current = 0;
        }
        if (delta < 0 && flowChartInteractionLockRef.current === 0) {
            const hadPending = pendingRemoteRefreshWhileLockedRef.current;
            pendingRemoteRefreshWhileLockedRef.current = false;
            if (hadPending) {
                runDebouncedRemoteReloadRef.current();
            }
        }
    };
    const adjustFlowChartInteractionLock = useCallback((delta) => {
        adjustFlowChartInteractionLockRef.current(delta);
    }, []);

    useEffect(
        () => () => {
            if (projectChangeReloadTimerRef.current) {
                window.clearTimeout(projectChangeReloadTimerRef.current);
                projectChangeReloadTimerRef.current = null;
            }
        },
        []
    );

    const taskGraph = useTaskGraph({
        projectId,
        api: taskApi,
        authenticated: Boolean(userId),
        userInfoId: userId || null,
        localOriginRef,
        myTasksView: null,
        calendarView: null,
        onRemoteProjectChanged,
    });
    taskGraphRef.current = taskGraph;

    const {
        tasks,
        setTasks,
        selectedTask,
        setSelectedTask,
        loading: tasksLoading,
        loadTasks,
        remoteCollabSessions,
        projectWsRef,
    } = taskGraph;

    /** 标题编辑 / 节点拖拽经 WS 通知服务端，供他人显示协作提示。搬自独立站 App.jsx。 */
    const broadcastCollabPresence = useCallback(
        (partial) => {
            const socket = projectWsRef.current;
            if (!socket || socket.readyState !== WebSocket.OPEN) return;
            const msg = { ...partial };
            if (msg.type === 'title_edit' && msg.action === 'start' && msg.taskId != null) {
                msg.task_id = String(msg.taskId);
                delete msg.taskId;
            }
            if (msg.type === 'node_drag' && Array.isArray(msg.taskIds)) {
                msg.task_ids = msg.taskIds.map(String).slice(0, 32);
                delete msg.taskIds;
            }
            try {
                socket.send(JSON.stringify(msg));
            } catch (_) {
                /* ignore */
            }
        },
        [projectWsRef]
    );

    /** 展示前按当前 viewer 的设备/用户过滤远程会话（隐藏本设备、同用户去重） */
    const visibleRemoteCollabSessions = useMemo(
        () =>
            selectFlowCollabSessionsForViewer(
                remoteCollabSessions,
                userId || null,
                localOriginRef.current.clientInstanceId,
                localOriginRef.current.deviceId
            ),
        [remoteCollabSessions, userId]
    );

    const [sidebarWidth, setSidebarWidth] = useState(0);
    const [centerAfterLoad, setCenterAfterLoad] = useState(null);

    /* 聚焦请求（来自 chat 端任务工具卡点击）：命中本项目时经 centerAfterLoad 交给 FlowChart——
     * 其内建 settleTimer 会等节点加载后 setCenter + 选中，未找到则继续重试、命中后自清。
     * requestId 去重，避免同一请求重复触发（同任务重复点由 requestId 自增天然区分）。 */
    const handledFocusReqIdRef = useRef(0);
    useEffect(() => {
        const req = focusTaskRequest;
        if (!req || req.requestId == null || req.requestId === handledFocusReqIdRef.current) return;
        // project_id 存在且不属于本项目则忽略（update/delete 无 project_id → 落到当前活动项目）
        if (req.projectId != null && String(req.projectId) !== String(projectId)) return;
        const tid = req.taskId != null ? String(req.taskId).trim() : '';
        if (!tid) return;
        handledFocusReqIdRef.current = req.requestId;
        setCenterAfterLoad(tid);
    }, [focusTaskRequest, projectId]);
    /** 选中任务的视图模式（'sidebar'=右侧详情侧栏 + 极简工具栏 | 'toolbar'=完整浮动工具栏、无侧栏）
     *  及其持久化逻辑已下沉到 flowtask-core（useTaskViewMode）。持久化经 getPreferenceStore()——
     *  Desktop 注入的 localSettings 适配器，宿主无需再传 store。onTaskViewModeChange 已按 layout
     *  选好（bottom 不落库、选新任务回默认 sidebar），直接下传 FlowChart。 */
    const { taskViewMode, onTaskViewModeChange } = useTaskViewMode({
        sidebarId,
        layout,
        selectedTaskId: selectedTask?.id ?? null,
    });

    const userOptions = useMemo(() => [], []);
    const projects = useMemo(() => [], []);

    const handleNodeSelect = useCallback(
        (nodeId) => {
            if (!nodeId) {
                setSelectedTask(null);
                return;
            }
            const t = tasks.find((x) => String(x.id) === String(nodeId));
            if (t) setSelectedTask(t);
        },
        [tasks, setSelectedTask],
    );

    const handleInspectorTaskChange = useCallback(
        (next) => {
            if (!next || next.id == null) return;
            setTasks((prev) => prev.map((t) => (String(t.id) === String(next.id) ? next : t)));
            setSelectedTask(next);
        },
        [setTasks, setSelectedTask],
    );

    const reloadProjectTasks = useCallback(() => {
        loadTasks?.({ background: true });
    }, [loadTasks]);

    // 底部面板布局：coplanner 区域长宽比不足时由宿主传 layout='bottom'。
    // 此时任务详情改挂画布下方（TaskInspectorBottomPanel），画布不再让出右侧栏宽度。
    // 仍下传模式切换（用非持久化版）：切 toolbar 时隐藏底部面板、仅留完整浮动工具栏。
    const isBottomLayout = layout === 'bottom';
    // 详情面板（右侧栏 / 底部）当前是否已渲染——与下方渲染条件（selectedTask && taskViewMode==='sidebar'）同口径。
    // 用于聚焦补偿：已开则本次跳转不会再收缩画布，补偿归零，避免二次跳过头。
    const focusPanelOpen = selectedTask != null && taskViewMode === 'sidebar';
    // 「引用给 AI」悬浮胶囊按钮样式（仅 chat coplanner 传入 onInsertTaskRef 时渲染；独立站/无 composer 场景不传即不显）
    const refPillBtnStyle = {
        display: 'inline-flex', alignItems: 'center', gap: 4,
        padding: '3px 9px', border: 'none', borderRadius: 999,
        background: 'transparent', color: '#e8e8ea', fontSize: 12, lineHeight: 1.4,
        cursor: 'pointer', whiteSpace: 'nowrap',
    };
    return (
        <div className={`ftc-root projects-tab-graph-root${isBottomLayout ? ' projects-tab-graph-root--bottom' : ''}`}>
            <div
                className="projects-tab-graph-canvas"
                style={{ opacity: tasksLoading ? 0.4 : 1, position: 'relative' }}
            >
                <ViewportStoreProvider value={desktopViewportStore}>
                    <ReactFlowProvider>
                        <FlowChart
                            projectId={projectId}
                            tasks={tasks}
                            setTasks={setTasks}
                            sideBarWidth={isBottomLayout ? 0 : (taskViewMode === 'sidebar' ? sidebarWidth : 0)}
                            taskViewMode={taskViewMode}
                            onTaskViewModeChange={onTaskViewModeChange}
                            userOptions={userOptions}
                            requestUserInfo={requestUserInfo}
                            onNodeSelect={handleNodeSelect}
                            externalSelection={selectedTask ? selectedTask.id : null}
                            centerAfterLoad={centerAfterLoad}
                            setCenterAfterLoad={setCenterAfterLoad}
                            onFocusResult={onFocusResult}
                            projectViewMode="flowchart"
                            projects={projects}
                            reloadProjectTasks={reloadProjectTasks}
                            onFlowInteractionLockDelta={adjustFlowChartInteractionLock}
                            broadcastCollabPresence={broadcastCollabPresence}
                            applyInspectorTaskToStore={handleInspectorTaskChange}
                            onTitleChanging={NOOP}
                            unorganizedTopOffset={unorganizedTopOffset}
                            unorganizedLeftOffset={unorganizedLeftOffset}
                            uiSize={uiSize}
                            // 聚焦任务（chat 任务卡跳转）时的目标缩放：coplanner small 模式画布窄，用更小的
                            // 缩放 1.2 避免节点顶满视口；标准（项目页大画布）沿用 2。
                            focusZoom={uiSize === 'small' ? 1.2 : 2}
                            // 聚焦补偿：只在「本次跳转会新开面板、画布随后收缩」时给真实尺寸；面板已开（focusPanelOpen）
                            // 时画布已是收缩态、本次不再变化 → 传 0，否则会二次补偿把节点推过头（二次跳 bug）。
                            // 右侧栏 = 面板将开启的宽度（用当前/上次宽度，退默认）；底部面板估算 220px（min-height）。
                            focusSideBarWidth={(!focusPanelOpen && !isBottomLayout) ? (sidebarWidth || sidebarDefaultWidth || 0) : 0}
                            focusBottomPanelHeight={(!focusPanelOpen && isBottomLayout) ? 220 : 0}
                        />
                    </ReactFlowProvider>
                </ViewportStoreProvider>
                {selectedTask && onInsertTaskRef ? (
                    <div
                        className="coplanner-task-ref-actions"
                        style={{
                            position: 'absolute', top: 10, left: '50%', transform: 'translateX(-50%)',
                            zIndex: 20, display: 'flex', gap: 2, alignItems: 'center',
                            padding: '3px 4px', borderRadius: 999,
                            background: 'rgba(28,28,32,0.88)',
                            boxShadow: '0 2px 10px rgba(0,0,0,0.3)',
                        }}
                    >
                        <button
                            type="button"
                            title="把选中任务引用给 AI（指针：AI 按需读取该任务实时状态）"
                            onClick={() => onInsertTaskRef({ taskId: selectedTask.id, projectId, title: selectedTask.title, mode: 'task' })}
                            style={refPillBtnStyle}
                        >
                            <AtSign size={13} aria-hidden /> 引用任务
                        </button>
                        <span style={{ width: 1, height: 14, background: 'rgba(255,255,255,0.16)' }} aria-hidden />
                        <button
                            type="button"
                            title="把选中任务及其整棵子树（该任务 + 全部后代/前置链）引用给 AI（发送时内嵌依赖链文本）"
                            onClick={() => onInsertTaskRef({ taskId: selectedTask.id, projectId, title: selectedTask.title, mode: 'subtree' })}
                            style={refPillBtnStyle}
                        >
                            <AtSign size={13} aria-hidden /> 引用任务及子树
                        </button>
                    </div>
                ) : null}
            </div>
            {visibleRemoteCollabSessions.length > 0 ? (
                <RemoteCollabPresenceBar
                    sessions={visibleRemoteCollabSessions}
                    tasks={tasks}
                    requestUserInfo={requestUserInfo}
                    viewerUserId={userId || null}
                    viewerNickname=""
                />
            ) : null}
            {selectedTask && taskViewMode === 'sidebar' ? (
                isBottomLayout ? (
                    <div className="projects-tab-graph-bottom">
                        <TaskInspectorBottomPanel
                            task={selectedTask}
                            onTaskChange={handleInspectorTaskChange}
                            onClose={() => setSelectedTask(null)}
                            userOptions={userOptions}
                            requestUserInfo={requestUserInfo}
                            projects={projects}
                            reloadProjectTasks={reloadProjectTasks}
                            uiSize={uiSize}
                        />
                    </div>
                ) : (
                    <TaskInspectorSidebar
                        task={selectedTask}
                        onTaskChange={handleInspectorTaskChange}
                        onClose={() => setSelectedTask(null)}
                        onWidthChange={setSidebarWidth}
                        userOptions={userOptions}
                        requestUserInfo={requestUserInfo}
                        projects={projects}
                        reloadProjectTasks={reloadProjectTasks}
                        uiSize={uiSize}
                        sidebarId={sidebarId}
                        defaultWidth={sidebarDefaultWidth}
                    />
                )
            ) : null}
        </div>
    );
}

/* ───────────────────────── 基本信息 ───────────────────────── */

/** 项目「基本信息」sub-tab：基础字段（对齐 Web FlowtaskProjectDetailPage 的 dl 网格）。 */
function ProjectInfoPanel({ project }) {
    const desc = typeof project?.description === 'string' ? project.description.trim() : '';
    const lastEdit = project?.lastediteddatetime;
    const convCount = typeof project?.conversation_count === 'number' ? project.conversation_count : null;
    const members = Array.isArray(project?.users) ? project.users : [];

    return (
        <section className="projects-tab-section projects-tab-section--panel">
            <dl className="projects-tab-dl">
                <dt>项目 ID</dt>
                <dd className="projects-tab-mono">{String(project?.id ?? '')}</dd>
                {desc ? (
                    <>
                        <dt>描述</dt>
                        <dd>{desc}</dd>
                    </>
                ) : null}
                <dt>状态</dt>
                <dd>{project?.archived ? '已归档' : '进行中'}</dd>
                {lastEdit != null && String(lastEdit).trim() ? (
                    <>
                        <dt>最近编辑</dt>
                        <dd>{String(lastEdit)}</dd>
                    </>
                ) : null}
                {members.length > 0 ? (
                    <>
                        <dt>成员</dt>
                        <dd className="projects-tab-mono">{members.join(', ')}</dd>
                    </>
                ) : null}
                {convCount != null ? (
                    <>
                        <dt>Flops 对话（反向索引）</dt>
                        <dd>{convCount}</dd>
                    </>
                ) : null}
            </dl>
        </section>
    );
}

/* ───────────────────────── Chat（对话列表） ───────────────────────── */

/** 渲染单个对话条目（在分组列表与未分组列表之间复用） */
function renderConversationListItem(c, onOpen) {
    const id = String(c.id);
    return (
        <li key={id}>
            <button
                type="button"
                className="projects-tab-conv-item"
                onClick={() =>
                    onOpen?.(id, {
                        title: c.title || '新对话',
                        updated_at: c.updated_at || '',
                    })
                }
                title={c.title || '新对话'}
            >
                <MessageSquare size={16} strokeWidth={2} aria-hidden className="projects-tab-conv-icon" />
                <span className="projects-tab-conv-title">{c.title || '新对话'}</span>
                <span className="projects-tab-conv-time">
                    {c.updated_at
                        ? new Date(c.updated_at).toLocaleString('zh-CN', {
                              month: 'short',
                              day: 'numeric',
                              hour: '2-digit',
                              minute: '2-digit',
                          })
                        : ''}
                </span>
            </button>
        </li>
    );
}

/**
 * Chat sub-tab：本项目下的对话列表，UI 一比一对齐 Web 对话面板
 * （项目标题行 + 粘性工具栏[搜索/新建文件夹] + 文件夹胶囊 + 分组列表）。
 *
 * 对话点击经 onOpenConversation 跳回主 Chat 视图打开。
 */
function ProjectChatPanel({ project, projectId, session, onOpenConversation }) {
    const [conversations, setConversations] = useState([]);
    const [folders, setFolders] = useState([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState(null);
    const [convSearch, setConvSearch] = useState('');
    const [createFolderOpen, setCreateFolderOpen] = useState(false);
    /** 对话列表内「按文件夹」筛选：null = 默认（未归文件夹），否则为 folder id */
    const [activeFolderScopeId, setActiveFolderScopeId] = useState(null);

    const base = serverBaseOf(session);

    const load = useCallback(async () => {
        const pid = String(projectId || '').trim();
        if (!pid || !base) return;
        setLoading(true);
        setError(null);
        try {
            const headers = buildAuthHeaders();
            const [cRes, fRes] = await Promise.all([
                fetch(`${base}/api/conversations?flowtask_project_id=${encodeURIComponent(pid)}`, { headers }),
                fetch(`${base}/api/flowtask/projects/${encodeURIComponent(pid)}/folders`, { headers }),
            ]);
            const cJson = cRes.ok ? await cRes.json() : [];
            let fList = [];
            if (fRes.ok) {
                try {
                    const fJson = await fRes.json();
                    fList = Array.isArray(fJson?.folders) ? fJson.folders : [];
                } catch {
                    fList = [];
                }
            }
            // 直连网关的列表不经 Core 解密，加密对话 title 是哨兵 [encrypted title]，本地解一遍
            setConversations(decryptConvListTitles(Array.isArray(cJson) ? cJson : []));
            setFolders(fList);
        } catch (e) {
            setError(e?.message || String(e));
            setConversations([]);
            setFolders([]);
        } finally {
            setLoading(false);
        }
    }, [projectId, base]);

    useEffect(() => {
        void load();
    }, [load]);

    /** 当前选中文件夹被删 / 不存在时回到「默认」 */
    useEffect(() => {
        if (activeFolderScopeId == null) return;
        const ok = folders.some((f) => String(f.id) === activeFolderScopeId);
        if (!ok) setActiveFolderScopeId(null);
    }, [folders, activeFolderScopeId]);

    const sortedConversations = useMemo(() => {
        const list = [...conversations];
        list.sort((a, b) => {
            const ta = new Date(a.updated_at || 0).getTime();
            const tb = new Date(b.updated_at || 0).getTime();
            return tb - ta;
        });
        return list;
    }, [conversations]);

    const filteredConversations = useMemo(() => {
        const q = convSearch.trim().toLowerCase();
        if (!q) return sortedConversations;
        return sortedConversations.filter((c) => {
            const label = String(c.title || '新对话').toLowerCase();
            return label.includes(q) || String(c.id).toLowerCase().includes(q);
        });
    }, [sortedConversations, convSearch]);

    /** 把（已搜索过的）会话按 folder 分组：{ groups: [{folder, conversations}], ungrouped } */
    const groupedConversations = useMemo(() => {
        const byFolder = new Map();
        const ungrouped = [];
        for (const c of filteredConversations) {
            const fid = typeof c?.flowtask_folder_id === 'string' && c.flowtask_folder_id.trim()
                ? c.flowtask_folder_id.trim()
                : null;
            if (fid) {
                if (!byFolder.has(fid)) byFolder.set(fid, []);
                byFolder.get(fid).push(c);
            } else {
                ungrouped.push(c);
            }
        }
        const groups = folders.map((f) => ({
            folder: f,
            conversations: byFolder.get(String(f.id)) || [],
        }));
        return { groups, ungrouped };
    }, [filteredConversations, folders]);

    const folderTabCounts = useMemo(() => {
        const byFolderId = new Map(
            groupedConversations.groups.map((g) => [String(g.folder.id), g.conversations.length]),
        );
        return { default: groupedConversations.ungrouped.length, byFolderId };
    }, [groupedConversations]);

    const activeFolderConversations = useMemo(() => {
        if (activeFolderScopeId == null) return groupedConversations.ungrouped;
        const g = groupedConversations.groups.find((x) => String(x.folder.id) === activeFolderScopeId);
        return g ? g.conversations : [];
    }, [groupedConversations, activeFolderScopeId]);

    const folderTabSelectedValid =
        activeFolderScopeId == null || folders.some((f) => String(f.id) === activeFolderScopeId);

    const hasFolders = folders.length > 0;
    const noConvAndNoFolders = sortedConversations.length === 0 && folders.length === 0;
    const searchNoMatch = filteredConversations.length === 0 && Boolean(convSearch.trim());
    const showFolderTabs = hasFolders && !searchNoMatch;

    const handleFolderCreated = useCallback((folder) => {
        if (!folder || !folder.id) return;
        setFolders((prev) => {
            const exists = prev.some((f) => String(f.id) === String(folder.id));
            if (exists) return prev;
            return [...prev, { ...folder, conversation_count: 0 }];
        });
    }, []);

    const title = project?.name || '项目';
    const archivedProject = Boolean(project?.archived);

    return (
        <div className="projects-tab-conv-inner">
            <div className="projects-tab-conv-page-head">
                <div className="projects-tab-conv-title-row">
                    <Folder size={22} strokeWidth={2} aria-hidden className="projects-tab-conv-page-icon" />
                    <div className="projects-tab-title-block">
                        <h2 className="projects-tab-conv-page-title">{title}</h2>
                        {archivedProject ? (
                            <span className="projects-tab-badge projects-tab-badge--muted">FlowTask 已归档</span>
                        ) : null}
                    </div>
                </div>
            </div>

            <div className="projects-tab-conv-sticky">
                <div className="projects-tab-conv-toolbar">
                    <label className="projects-tab-conv-search">
                        <Search size={18} strokeWidth={2} aria-hidden className="projects-tab-conv-search-icon" />
                        <input
                            type="search"
                            value={convSearch}
                            onChange={(e) => setConvSearch(e.target.value)}
                            placeholder="搜索对话…"
                            className="projects-tab-conv-search-input"
                            autoComplete="off"
                            spellCheck={false}
                        />
                    </label>
                    <button
                        type="button"
                        className="projects-tab-conv-toolbar-btn"
                        onClick={() => setCreateFolderOpen(true)}
                        title="新建文件夹"
                    >
                        <FolderPlus size={16} strokeWidth={2} aria-hidden />
                        <span>新建文件夹</span>
                    </button>
                </div>
                {showFolderTabs ? (
                    <nav className="projects-tab-folder-tabs" aria-label="按文件夹筛选对话">
                        <div
                            className="projects-tab-folder-tabs-inner"
                            role="tablist"
                            onWheel={(e) => {
                                if (e.deltaY === 0) return;
                                if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
                                e.currentTarget.scrollLeft += e.deltaY;
                                e.preventDefault();
                            }}
                        >
                            <button
                                type="button"
                                role="tab"
                                aria-selected={activeFolderScopeId == null}
                                className={`projects-tab-folder-tab${activeFolderScopeId == null ? ' is-active' : ''}`}
                                onClick={() => setActiveFolderScopeId(null)}
                            >
                                默认
                                <span className="projects-tab-folder-tab-count">{folderTabCounts.default}</span>
                            </button>
                            {folders.map((f) => {
                                const fid = String(f.id);
                                const cnt = folderTabCounts.byFolderId.get(fid) ?? 0;
                                return (
                                    <button
                                        key={fid}
                                        type="button"
                                        role="tab"
                                        aria-selected={activeFolderScopeId === fid}
                                        className={`projects-tab-folder-tab${activeFolderScopeId === fid ? ' is-active' : ''}`}
                                        onClick={() => setActiveFolderScopeId(fid)}
                                        title={f.name || '(未命名)'}
                                    >
                                        <span className="projects-tab-folder-tab-label">{f.name || '(未命名)'}</span>
                                        <span className="projects-tab-folder-tab-count">{cnt}</span>
                                    </button>
                                );
                            })}
                        </div>
                    </nav>
                ) : null}
            </div>

            <section className="projects-tab-section projects-tab-section--panel">
                {error ? (
                    <p className="projects-tab-empty" role="alert">{error}</p>
                ) : loading ? (
                    <p className="projects-tab-empty" aria-live="polite">正在加载对话…</p>
                ) : noConvAndNoFolders ? (
                    <p className="projects-tab-empty">
                        暂无归属本项目的对话。可在 Chat 里把会话移入本项目，或新建文件夹来分类。
                    </p>
                ) : searchNoMatch ? (
                    <p className="projects-tab-empty">没有与「{convSearch.trim()}」匹配的对话。</p>
                ) : hasFolders ? (
                    <div className="projects-tab-folder-panel">
                        {folderTabSelectedValid ? (
                            activeFolderConversations.length === 0 ? (
                                <p className="projects-tab-folder-empty">
                                    {convSearch.trim()
                                        ? '没有匹配的对话'
                                        : activeFolderScopeId == null
                                          ? '暂无未分组的对话'
                                          : '空文件夹'}
                                </p>
                            ) : (
                                <ul className="projects-tab-conv-list">
                                    {activeFolderConversations.map((c) =>
                                        renderConversationListItem(c, onOpenConversation),
                                    )}
                                </ul>
                            )
                        ) : (
                            <p className="projects-tab-folder-empty">文件夹已不存在，请重新选择标签。</p>
                        )}
                    </div>
                ) : (
                    <ul className="projects-tab-conv-list">
                        {filteredConversations.map((c) =>
                            renderConversationListItem(c, onOpenConversation),
                        )}
                    </ul>
                )}
            </section>

            <ProjectFolderModal
                open={createFolderOpen}
                session={session}
                projectId={String(projectId || '')}
                projectName={project?.name || ''}
                onClose={() => setCreateFolderOpen(false)}
                onCreated={handleFolderCreated}
            />
        </div>
    );
}

/* ───────────────────────── 受控 body（三面板） ───────────────────────── */

/**
 * 项目工作区 body：受控的三态面板宿主。sub-tab 由父级（ChatTab 的 conversation-bar）控制，
 * 通过 activeTab（'chat' | 'graph' | 'info'）切面板。无内部 header，故 --ft-header-height 收为 0。
 *
 * 任务规划（graph）panel：absolute 铺满根容器，圆点网格满屏 full-bleed。
 * ReactFlow 在 display:none 容器里测不到尺寸，故仅在 graph 激活时挂图子树。
 */
export default function ProjectWorkspaceBody({
    project,
    projectId,
    userId,
    session,
    activeTab = 'chat',
    onOpenConversation,
}) {
    const immersive = activeTab === 'graph';
    return (
        <div
            className={`projects-tab-detail projects-tab-detail--embedded${immersive ? ' projects-tab-detail--graph-immersive' : ''}`}
        >
            <div className="projects-tab-detail-body">
                <div
                    hidden={activeTab !== 'graph'}
                    className="projects-tab-detail-panel projects-tab-detail-panel--graph"
                >
                    {activeTab === 'graph' ? (
                        <ProjectGraphPanel projectId={String(projectId || '')} userId={userId} />
                    ) : null}
                </div>

                <div hidden={activeTab !== 'info'} className="projects-tab-detail-panel">
                    <ProjectInfoPanel project={project} />
                </div>

                <div hidden={activeTab !== 'chat'} className="projects-tab-detail-panel">
                    <ProjectChatPanel
                        project={project}
                        projectId={String(projectId || '')}
                        session={session}
                        onOpenConversation={onOpenConversation}
                    />
                </div>
            </div>
        </div>
    );
}

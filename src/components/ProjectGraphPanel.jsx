import { LocateFixed } from 'lucide-react';
import { createdTaskFields } from '../flowtask-core/utils/createdTaskFields.js';
/**
 * 沉浸式任务图面板（ProjectGraphPanel）—— 从 ProjectWorkspace.jsx 抽出的独立文件。
 *
 * 供 ProjectWorkspace（项目页 Tasks sub-tab）与 CoplannerPane（对话左栏协同规划）共用，
 * 与 FlopsWeb 的 FlowtaskProjectGraphPanel.jsx 同构。数据全部直连远端 Flops 网关
 * （见 flowtaskCoreInit.js），不经 core IPC。
 *
 * 含协作提示条（RemoteCollabPresenceBar，他人正在编辑/移动时展示）及其展示过滤/命名助手，
 * 逻辑一比一搬自独立站 FlowTask/src/App.jsx。
 */

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ReactFlowProvider } from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { ViewportStoreProvider } from '../flowtask-core/components/FlowChart/viewport/ViewportStore.js';
import { desktopViewportStore } from './desktopViewportStore.js';
import {
    FlowChart,
    TaskInspectorSidebar,
    TaskInspectorBottomPanel,
    TaskAgendaPanel,
    useTaskGraph,
    useTaskViewMode,
    getClientInstanceId,
    getDeviceInstanceId,
    getNewTask,
    getCoreDeps,
    inspectFlowtaskWriteState,
    setFlowtaskInteractionActive,
    runFlowtaskMultiStepTransaction,
} from '../flowtask-core';
import {
    taskApi,
    peekUserInfo,
    requestUserInfo,
} from '../flowtaskCoreInit.js';
import CoplannerTaskDetailCard from './CoplannerTaskDetailCard.jsx';
import { DETAIL_CARD_GAP, readDetailCardHeight } from '../lib/coplannerDetailCardHeight.js';
import './projects-tab.css';

const NOOP = () => {};

/** chat 任务卡传的 taskId 可能是 8 位 hex 短 id 或完整 UUID，task.id 恒为完整 UUID；双向前缀匹配（≥8 位防误配）。 */
function taskIdMatches(nodeId, tid) {
    const a = String(nodeId ?? '');
    const b = String(tid ?? '');
    if (!a || !b) return false;
    return a === b || (b.length >= 8 && a.startsWith(b)) || (a.length >= 8 && b.startsWith(a));
}

// 用户昵称/头像：peekUserInfo（同步缓存）+ requestUserInfo（直连 /api/user/{id}）
// 从 flowtaskCoreInit 导入，与 core 注入点共用同一份缓存。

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

export function ProjectGraphPanel({ projectId, userId, unorganizedTopOffset = 0, unorganizedLeftOffset = 0, sidebarId = "project-task-inspector", uiSize, layout = 'sidebar', bottomPanelSlot = null, focusTaskRequest = null, onFocusResult = null, nodeContextMenuExtras = [] }) {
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
    const flowChartInteractKeyRef = useRef(`fc-interact-${Math.random().toString(36).slice(2, 10)}`);
    const projectIdForLockRef = useRef(projectId);
    projectIdForLockRef.current = projectId;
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
        // M1b: Never trigger background reload when user has unconfirmed local write failures,
        // in-flight writes, or pending commits — prevents WS project_changed from overwriting local edits.
        const wsState = inspectFlowtaskWriteState(projectIdForLockRef.current);
        if (
            flowChartInteractionLockRef.current > 0 ||
            wsState.unconfirmedFailureCount > 0 ||
            wsState.inFlightCount > 0 ||
            wsState.pendingGraphCommitCount > 0 ||
            wsState.pendingBatchDeleteCount > 0
        ) {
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
        setFlowtaskInteractionActive(
            projectIdForLockRef.current,
            flowChartInteractKeyRef.current,
            flowChartInteractionLockRef.current > 0,
        );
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
            setFlowtaskInteractionActive(projectIdForLockRef.current, flowChartInteractKeyRef.current, false);
            if (projectChangeReloadTimerRef.current) {
                window.clearTimeout(projectChangeReloadTimerRef.current);
                projectChangeReloadTimerRef.current = null;
            }
        },
        [projectId]
    );

    const [graphBootstrap, setGraphBootstrap] = useState('loading');
    const graphApi = useMemo(() => layout !== 'bottom' ? taskApi : {
        ...taskApi,
        fetchTasks(options, onResult) {
            taskApi.fetchTasks(options, (tasks, error) => {
                onResult(tasks, error);
                setGraphBootstrap(status => !error || status === 'ready' ? 'ready' : 'error');
            });
        },
    }, [layout]);

    const taskGraph = useTaskGraph({
        projectId,
        api: graphApi,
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

    /** 画布跳转由宿主注入：只聚焦，不打开详情；菜单位置紧接「查看 JSON」。
     *  底部日历卡片「下一步」侧栏不需要「引用任务及子树到对话」——按 key 剔除，画布节点菜单
     *  （上面的 FlowChart）不受影响，照常拿完整 extras。flowtask-core 不认业务语义，过滤只能
     *  发生在这层宿主接线处，不能让 key 字符串渗进 submodule。 */
    const agendaNodeContextMenuExtras = useMemo(
        () => [
            {
                key: 'focus_task_in_graph',
                label: '跳转到图中对应位置',
                icon: <LocateFixed size={14} />,
                onClick: (nodeId) => setCenterAfterLoad({ task_id: String(nodeId), openDetails: false }),
            },
            ...nodeContextMenuExtras.filter((item) => item?.key !== 'insert_task_ref_subtree'),
        ],
        [nodeContextMenuExtras, setCenterAfterLoad],
    );


    /* 聚焦请求（来自 chat 端任务工具卡点击）：命中本项目时经 centerAfterLoad 交给 FlowChart——
     * 其内建 settleTimer 会等节点加载后 setCenter + 选中，未找到则继续重试、命中后自清。
     * requestId 去重，避免同一请求重复触发（同任务重复点由 requestId 自增天然区分）。
     *
     * create_task 坑：新建的节点此刻还不在已加载的 tasks 里（图靠 WS/重拉才看得到），直接 setCenterAfterLoad
     * 会被 FlowChart 的"数据已加载但目标缺席"800ms 快速放弃逻辑当成"已删/被过滤"提前丢弃 → create 不聚焦。
     * 故：目标已在图中 → 立即交 FlowChart（update/delete 路径不变）；不在 → 先后台重拉，转入 pendingFocus
     * 等节点到位再交 FlowChart，绕开快速放弃。 */
    const handledFocusReqIdRef = useRef(0);
    // { taskId, startTs, poll }：目标暂不在图中，等后台重拉把新节点带进来再聚焦
    const [pendingFocus, setPendingFocus] = useState(null);
    useEffect(() => {
        const req = focusTaskRequest;
        if (!req || req.requestId == null || req.requestId === handledFocusReqIdRef.current) return;
        // project_id 存在且不属于本项目则忽略（update/delete 无 project_id → 落到当前活动项目）
        if (req.projectId != null && String(req.projectId) !== String(projectId)) return;
        const tid = req.taskId != null ? String(req.taskId).trim() : '';
        if (!tid) return;
        handledFocusReqIdRef.current = req.requestId;
        if (tasks.some((t) => taskIdMatches(t.id, tid))) {
            setPendingFocus(null);
            setCenterAfterLoad(tid);
        } else {
            // 多为刚 create 的新节点：主动后台重拉（不等 WS），转 pendingFocus 等节点出现
            setPendingFocus({ taskId: tid, startTs: Date.now(), poll: 0 });
            loadTasks?.({ background: true });
        }
    }, [focusTaskRequest, projectId, tasks, loadTasks]);

    // pendingFocus 解析：目标节点在后续重拉中出现 → 交 FlowChart 聚焦；~10s 仍未出现 → 判失败回报宿主
    // （飘 toast + resolve 卡片 promise）。WS 未兜住重拉时按 1.5s 轮询兜底，保证最终收敛。
    useEffect(() => {
        if (!pendingFocus) return;
        const tid = pendingFocus.taskId;
        if (tasks.some((t) => taskIdMatches(t.id, tid))) {
            setPendingFocus(null);
            setCenterAfterLoad(tid);
            return;
        }
        if (Date.now() - pendingFocus.startTs >= 10000) {
            setPendingFocus(null);
            onFocusResult && onFocusResult(tid, false);
            return;
        }
        const timer = setTimeout(() => {
            loadTasks?.({ background: true });
            setPendingFocus((p) => (p && p.taskId === tid ? { ...p, poll: p.poll + 1 } : p));
        }, 1500);
        return () => clearTimeout(timer);
    }, [pendingFocus, tasks, loadTasks, onFocusResult]);

    // 切项目时丢弃指向旧项目的 pendingFocus，避免其在新项目里找不到节点、10s 后误报失败
    useEffect(() => {
        setPendingFocus(null);
    }, [projectId]);
    /** 选中任务的视图模式（'sidebar'=右侧详情侧栏 + 极简工具栏 | 'toolbar'=完整浮动工具栏、无侧栏）
     *  及其持久化逻辑已下沉到 flowtask-core（useTaskViewMode）。持久化经 getPreferenceStore()——
     *  Desktop 注入的 localSettings 适配器，宿主无需再传 store。onTaskViewModeChange 已按 layout
     *  选好（bottom 不落库、选新任务回默认 sidebar），直接下传 FlowChart。 */
    const { taskViewMode, onTaskViewModeChange } = useTaskViewMode({
        sidebarId,
        layout,
        selectedTaskId: selectedTask?.id ?? null,
    });

    // 负责人指派候选：走 shell 注入的 fetchUserCandidates（聚合网关 /api/flowtask/projects
    // 里各项目的成员），与 FlowTask 独立站同源。嵌入宿主原来恒传空数组 → coplanner 指派
    // 下拉零选项；这里拉真实候选并映射成 userId 字符串数组喂给 FlowChart/详情栏。
    const [userOptions, setUserOptions] = useState([]);
    useEffect(() => {
        if (!userId) { setUserOptions([]); return; }
        const controller = new AbortController();
        let alive = true;
        Promise.resolve(getCoreDeps().fetchUserCandidates?.({ signal: controller.signal }))
            .then((list) => {
                if (!alive || !Array.isArray(list)) return;
                setUserOptions(
                    Array.from(new Set(list.map((o) => String(o?.userId || '')).filter(Boolean))),
                );
            })
            .catch((err) => {
                if (err?.name !== 'AbortError') {
                    console.warn('[ProjectGraphPanel] fetchUserCandidates failed:', err);
                }
            });
        return () => { alive = false; controller.abort(); };
    }, [userId, projectId]);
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

    // 日程占位里勾选完成：只写回 tasks（diff-sync），不切到详情
    const handleAgendaTaskChange = useCallback(
        (next) => {
            if (!next || next.id == null) return;
            setTasks((prev) => prev.map((t) => (String(t.id) === String(next.id) ? next : t)));
        },
        [setTasks],
    );

    const reloadProjectTasks = useCallback(() => {
        loadTasks?.({ background: true });
    }, [loadTasks]);

    /** 空白画布右键建节点：在右键落点（flowPosition 画布坐标）建一个指定 type 的节点。
     *  逻辑一比一对齐独立站 App.handleAddNode 的建节点路径——先 taskApi.addTask 拿服务端 id，
     *  再把整条任务 append 进本地 tasks（diff-sync 只对已存在 id 发 update，纯本地新增不会持久化，
     *  故必须显式 addTask），最后选中新节点打开详情。type 支持 task/milestone/chore_area/periodic_group
     *  （getNewTask 按 type 给默认形态）。负责人使用服务端创建结果。 */
    const handleAddNode = useCallback(
        async (type, flowPosition) => {
            await runFlowtaskMultiStepTransaction(projectId, 'add_node', async () => {
                const x = flowPosition?.x ?? 0;
                const y = flowPosition?.y ?? 0;
                const newTaskBody = getNewTask(null, type, projectId, { x, y });
                if (userId) newTaskBody.creator = userId;
                const createdFields = createdTaskFields(await taskApi.addTask(newTaskBody));
                const newTaskId = createdFields?.id;
                if (!newTaskId) {
                    console.error('[ProjectGraphPanel] handleAddNode: addTask failed');
                    return;
                }
                const newTask = { ...getNewTask(newTaskId, type, projectId, { x, y }), ...createdFields };
                if (userId) newTask.creator = userId;
                setTasks((prev) => [...prev, newTask]);
                setSelectedTask(newTask);
            });
        },
        [projectId, userId, setTasks, setSelectedTask],
    );

    /** 空白画布右键菜单额外项（通用 API，透传 FlowChart→ContextMenu）。与独立站 FlowTask 空白菜单
     *  对齐——四种建节点（任务/里程碑/Chore 区/周期性任务组）；任务图无撤销/粘贴故不含这些项。
     *  onClick 收 flowPosition 落点画布坐标。 */
    const paneContextMenuExtras = useMemo(
        () => [
            { key: 'add_task', label: '新建任务', onClick: (fp) => handleAddNode('task', fp) },
            { key: 'add_milestone', label: '新建里程碑', onClick: (fp) => handleAddNode('milestone', fp) },
            { key: 'add_chore_area', label: '新建 Chore 区', onClick: (fp) => handleAddNode('chore_area', fp) },
            { key: 'add_periodic_group', label: '新建周期性任务组', onClick: (fp) => handleAddNode('periodic_group', fp) },
        ],
        [handleAddNode],
    );

    // 底部卡片布局：coplanner 恒传 layout='bottom' + bottomPanelSlot（其 aside 之后的槽位）。
    // CoplannerTaskDetailCard portal 到槽位，成为流程图卡片下方的独立第二张卡，sidebar 模式下常驻：
    // 选中任务 → 任务详情（TaskInspectorBottomPanel，右上角「返回日历」）；未选中 → 日程占位
    // （TaskAgendaPanel：左月历 + 右当日任务）。画布不再让出右侧栏宽度。项目页（ProjectWorkspace）走默认右侧栏。
    // 仍下传模式切换（用非持久化版）：切 toolbar 时隐藏底部卡片、仅留完整浮动工具栏。
    const isBottomLayout = layout === 'bottom';
    // 详情面板（右侧栏 / 底部卡片）当前是否已渲染——与下方渲染条件同口径。底部卡片 sidebar 模式下常驻，
    // 不依赖 selectedTask。用于聚焦补偿：已开则本次跳转不会再收缩画布，补偿归零，避免二次跳过头。
    const focusPanelOpen = taskViewMode === 'sidebar' && (isBottomLayout || selectedTask != null);
    return (
        <div className="ftc-root projects-tab-graph-root">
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
                            nodeContextMenuExtras={nodeContextMenuExtras}
                            paneContextMenuExtras={paneContextMenuExtras}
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
                            // 右侧栏 = 面板将开启的宽度（用当前/上次宽度）；底部卡片 = 持久化高度 + 两卡接缝。
                            focusSideBarWidth={(!focusPanelOpen && !isBottomLayout) ? sidebarWidth : 0}
                            focusBottomPanelHeight={(!focusPanelOpen && isBottomLayout) ? readDetailCardHeight() + DETAIL_CARD_GAP : 0}
                        />
                    </ReactFlowProvider>
                </ViewportStoreProvider>
                {isBottomLayout && graphBootstrap === 'error' ? (
                    <div
                        className="coplanner-graph-load-error"
                        role="alert"
                        style={{
                            position: 'absolute',
                            inset: '48px 12px auto',
                            textAlign: 'center',
                            color: 'var(--color-text-secondary, #666)',
                            fontSize: 13,
                            pointerEvents: 'none',
                        }}
                    >
                        无法加载项目任务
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
            {isBottomLayout && taskViewMode === 'sidebar' && bottomPanelSlot ? createPortal(
                <CoplannerTaskDetailCard>
                    {selectedTask ? (
                        <TaskInspectorBottomPanel
                            task={selectedTask}
                            onTaskChange={handleInspectorTaskChange}
                            onClose={() => setSelectedTask(null)}
                            bottomBackLabel="返回日历"
                            userOptions={userOptions}
                            requestUserInfo={requestUserInfo}
                            projects={projects}
                            reloadProjectTasks={reloadProjectTasks}
                            uiSize={uiSize}
                        />
                    ) : null}
                    {/* 看详情时只隐藏不卸载：「返回日历」回到原先选中的日期 / 折叠状态 */}
                    <TaskAgendaPanel
                        projectId={projectId}
                        hidden={selectedTask != null}
                        tasks={tasks}
                        onTaskSelect={setSelectedTask}
                        onTaskChange={handleAgendaTaskChange}
                        setTasks={setTasks}
                        reloadProjectTasks={reloadProjectTasks}
                        projects={projects}
                        requestUserInfo={requestUserInfo}
                        nodeContextMenuExtras={agendaNodeContextMenuExtras}
                        uiSize={uiSize}
                    />
                </CoplannerTaskDetailCard>,
                bottomPanelSlot,
            ) : null}
            {!isBottomLayout && selectedTask && taskViewMode === 'sidebar' ? (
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
                />
            ) : null}
        </div>
    );
}

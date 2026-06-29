/**
 * 「Projects」Tab —— 左侧项目列表 + 右侧项目工作区（综合体）。
 *
 * 右侧工作区一比一对齐 FlopsWeb 的 FlowtaskProjectDetailPage：顶部居中 sub-tab 栏，
 * 三个面板共享同一套版心 / --color-* 设计 token。
 *   - Chat：本项目下的对话列表（搜索 + 新建文件夹 + 文件夹胶囊 + 对话条目）；
 *           点击对话经 onOpenConversation 跳回主 Chat tab 打开。
 *   - 任务规划：沉浸式全屏任务图（flowtask-core 的 useTaskGraph + FlowChart + TaskInspectorSidebar）。
 *   - 基本信息：项目基础字段。
 *
 * 数据全部走直连远端 Flops 网关（见 flowtaskCoreInit.js），不经 core IPC。
 * 项目列表自取（GET /api/flowtask/projects）；项目内对话取
 * GET /api/conversations?flowtask_project_id=xxx；文件夹取
 * GET /api/flowtask/projects/{pid}/folders。
 *
 * MVP 约束：WebSocket 实时协作未接，进出项目 / 操作后由 loadTasks / 重拉兜底。
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ReactFlowProvider } from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import {
    ChevronLeft,
    Folder,
    FolderKanban,
    FolderPlus,
    MessageSquare,
    Plus,
    RefreshCw,
    Search,
} from 'lucide-react';

import {
    FlowChart,
    TaskInspectorSidebar,
    useTaskGraph,
    getClientInstanceId,
    getDeviceInstanceId,
} from '../flowtask-core';
import {
    taskApi,
    buildAuthHeaders,
    setFlowtaskSession,
} from '../flowtaskCoreInit.js';
import ProjectFolderModal from './ProjectFolderModal.jsx';
import './projects-tab.css';

const NOOP = () => {};
/** Desktop MVP 无昵称系统：回调 null，UserNameDisplay 回退展示 userId */
const requestUserInfo = (_id, cb) => {
    if (typeof cb === 'function') cb(null);
};

const serverBaseOf = (session) =>
    String(session?.server_base_url || '').trim().replace(/\/$/, '');

/* ───────────────────────── 沉浸式任务图 ───────────────────────── */

function ProjectGraphPanel({ projectId, userId }) {
    /** WS 消息按 origin 滤自己（即便 MVP 未接 WS，也按 Web 同构保留 origin 身份） */
    const localOriginRef = useRef({
        userId: userId || null,
        tokenHash: null,
        clientInstanceId: getClientInstanceId(),
        deviceId: getDeviceInstanceId(),
    });
    localOriginRef.current.userId = userId || null;

    const taskGraphRef = useRef(null);
    const onRemoteProjectChanged = useCallback(() => {
        taskGraphRef.current?.loadTasks?.({ background: true });
    }, []);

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
    } = taskGraph;

    const [sidebarWidth, setSidebarWidth] = useState(0);
    const [centerAfterLoad, setCenterAfterLoad] = useState(null);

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

    return (
        <div className="ftc-root projects-tab-graph-root">
            <div
                className="projects-tab-graph-canvas"
                style={{ opacity: tasksLoading ? 0.4 : 1 }}
            >
                <ReactFlowProvider>
                    <FlowChart
                        projectId={projectId}
                        tasks={tasks}
                        setTasks={setTasks}
                        sideBarWidth={sidebarWidth}
                        userOptions={userOptions}
                        requestUserInfo={requestUserInfo}
                        onNodeSelect={handleNodeSelect}
                        externalSelection={selectedTask ? selectedTask.id : null}
                        centerAfterLoad={centerAfterLoad}
                        setCenterAfterLoad={setCenterAfterLoad}
                        projectViewMode="flowchart"
                        projects={projects}
                        reloadProjectTasks={reloadProjectTasks}
                        onFlowInteractionLockDelta={NOOP}
                        broadcastCollabPresence={NOOP}
                        applyInspectorTaskToStore={handleInspectorTaskChange}
                        onTitleChanging={NOOP}
                    />
                </ReactFlowProvider>
            </div>
            {selectedTask ? (
                <TaskInspectorSidebar
                    task={selectedTask}
                    onTaskChange={handleInspectorTaskChange}
                    onClose={() => setSelectedTask(null)}
                    onWidthChange={setSidebarWidth}
                    userOptions={userOptions}
                    requestUserInfo={requestUserInfo}
                    projects={projects}
                    reloadProjectTasks={reloadProjectTasks}
                />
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
 * 对话点击经 onOpenConversation 跳回主 Chat tab 打开。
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
            setConversations(Array.isArray(cJson) ? cJson : []);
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

/* ───────────────────────── 项目工作区（居中 header + 三面板） ───────────────────────── */

/**
 * 右侧项目工作区，一比一对齐 Web FlowtaskProjectDetailPage：
 * 顶部绝对悬挂的居中 sub-tab 栏 + 用 --ft-header-height 留白避让的滚动 body。
 * 由上层按 projectId key 整体重挂，故切项目时 activeTab 自然回到默认（Chat）。
 */
function ProjectWorkspace({ project, projectId, userId, session, listCollapsed, onToggleList, onOpenConversation }) {
    /** 'chat' | 'graph' | 'info' */
    const [activeTab, setActiveTab] = useState('chat');
    const rootRef = useRef(null);
    const headerRef = useRef(null);

    // header 绝对悬挂，body 用 --ft-header-height 留白避让；用 ResizeObserver 实测 header
    // 像素高度回填，消除估算 δ（对齐 Web FlowtaskProjectDetailPage）。
    useLayoutEffect(() => {
        const root = rootRef.current;
        const header = headerRef.current;
        if (!root || !header || typeof ResizeObserver === 'undefined') return undefined;
        const apply = () => {
            root.style.setProperty('--ft-header-height', `${header.offsetHeight}px`);
        };
        apply();
        const ro = new ResizeObserver(apply);
        ro.observe(header);
        return () => ro.disconnect();
    }, []);

    const immersive = activeTab === 'graph';

    return (
        <div
            ref={rootRef}
            className={`projects-tab-detail${immersive ? ' projects-tab-detail--graph-immersive' : ''}`}
        >
            <header ref={headerRef} className="projects-tab-detail-header">
                <button
                    type="button"
                    className="projects-tab-icon-btn projects-tab-detail-collapse"
                    onClick={onToggleList}
                    title={listCollapsed ? '展开项目列表' : '收起项目列表'}
                >
                    <ChevronLeft
                        size={16}
                        strokeWidth={2}
                        aria-hidden
                        style={{ transform: listCollapsed ? 'rotate(180deg)' : 'none' }}
                    />
                </button>
                <nav className="projects-tab-detail-tabs" aria-label="项目视图">
                    <div className="projects-tab-detail-tabs-inner" role="tablist">
                        <button
                            type="button"
                            role="tab"
                            aria-selected={activeTab === 'chat'}
                            className={`projects-tab-detail-tab${activeTab === 'chat' ? ' is-active' : ''}`}
                            onClick={() => setActiveTab('chat')}
                        >
                            Chat
                        </button>
                        <button
                            type="button"
                            role="tab"
                            aria-selected={activeTab === 'graph'}
                            className={`projects-tab-detail-tab${activeTab === 'graph' ? ' is-active' : ''}`}
                            onClick={() => setActiveTab('graph')}
                        >
                            任务规划
                        </button>
                        <button
                            type="button"
                            role="tab"
                            aria-selected={activeTab === 'info'}
                            className={`projects-tab-detail-tab${activeTab === 'info' ? ' is-active' : ''}`}
                            onClick={() => setActiveTab('info')}
                        >
                            基本信息
                        </button>
                    </div>
                </nav>
            </header>

            <div className="projects-tab-detail-body">
                {/* 任务规划：absolute 铺满整个根容器（含 header 背后），圆点网格满屏 full-bleed。
                    ReactFlow 在 display:none 容器里测不到尺寸，故仅在 graph 激活时挂图子树。 */}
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

/* ───────────────────────── Tab 外壳 ───────────────────────── */

export default function ProjectsTab({ hidden, session, onOpenConversation }) {
    const userId = session?.user_id ? String(session.user_id) : '';

    const [projects, setProjects] = useState([]);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState(null);
    const [selectedProjectId, setSelectedProjectId] = useState(null);
    const [listCollapsed, setListCollapsed] = useState(false);

    // session 变化时同步进 flowtaskCoreInit 模块单例，taskApi 闭包随之读到最新 token
    useEffect(() => {
        setFlowtaskSession(session || null);
    }, [session]);

    const loadProjects = useCallback(async () => {
        const base = serverBaseOf(session);
        if (!base) return;
        setLoading(true);
        setError(null);
        try {
            const res = await fetch(`${base}/api/flowtask/projects`, { headers: buildAuthHeaders() });
            if (!res.ok) {
                throw new Error(`HTTP ${res.status}`);
            }
            const data = await res.json();
            const list = Array.isArray(data) ? data : (Array.isArray(data?.projects) ? data.projects : []);
            setProjects(list);
        } catch (e) {
            setError(e?.message || String(e));
            setProjects([]);
        } finally {
            setLoading(false);
        }
    }, [session?.server_base_url]);

    // 进入 Tab（首次可见）或 session 就绪时拉一次项目列表
    useEffect(() => {
        if (hidden) return;
        void loadProjects();
    }, [hidden, loadProjects]);

    // 选中项目若已不在列表里则清空选择
    useEffect(() => {
        if (selectedProjectId == null) return;
        const ok = projects.some((p) => String(p.id) === String(selectedProjectId));
        if (!ok) setSelectedProjectId(null);
    }, [projects, selectedProjectId]);

    const sortedProjects = useMemo(() => {
        const list = [...projects];
        list.sort((a, b) => {
            // 非归档优先，其次按名称
            const aa = a?.archived ? 1 : 0;
            const ab = b?.archived ? 1 : 0;
            if (aa !== ab) return aa - ab;
            return String(a?.name || '').localeCompare(String(b?.name || ''), 'zh-Hans-CN');
        });
        return list;
    }, [projects]);

    const selectedProject = useMemo(
        () => projects.find((p) => String(p.id) === String(selectedProjectId)) || null,
        [projects, selectedProjectId],
    );

    return (
        <div className="projects-tab" hidden={hidden}>
            <div className={`projects-tab-layout${listCollapsed ? ' is-list-collapsed' : ''}`}>
                <aside className="projects-tab-projects" aria-label="项目列表">
                    <div className="projects-tab-projects-head">
                        <div className="projects-tab-projects-title">
                            <FolderKanban size={18} strokeWidth={2} aria-hidden />
                            <span>Projects</span>
                        </div>
                        <button
                            type="button"
                            className="projects-tab-icon-btn"
                            onClick={() => void loadProjects()}
                            title="刷新项目列表"
                            disabled={loading}
                        >
                            <RefreshCw size={15} strokeWidth={2} aria-hidden className={loading ? 'is-spinning' : ''} />
                        </button>
                    </div>

                    {error ? (
                        <div className="projects-tab-projects-error" role="alert">
                            {error}
                        </div>
                    ) : null}

                    <div className="projects-tab-projects-list">
                        {sortedProjects.length === 0 && !loading ? (
                            <p className="projects-tab-projects-empty">
                                {error ? '加载失败，请重试。' : '暂无项目。'}
                            </p>
                        ) : (
                            <ul>
                                {sortedProjects.map((p) => {
                                    const pid = String(p.id);
                                    const active = pid === String(selectedProjectId);
                                    return (
                                        <li key={pid}>
                                            <button
                                                type="button"
                                                className={`projects-tab-project-item${active ? ' is-active' : ''}`}
                                                onClick={() => setSelectedProjectId(pid)}
                                                title={p.name || '(未命名项目)'}
                                            >
                                                <span className="projects-tab-project-name">
                                                    {p.name || '(未命名项目)'}
                                                </span>
                                                {p.archived ? (
                                                    <span className="projects-tab-project-badge">归档</span>
                                                ) : null}
                                            </button>
                                        </li>
                                    );
                                })}
                            </ul>
                        )}
                    </div>
                </aside>

                <main className="projects-tab-workspace">
                    {selectedProjectId && !hidden ? (
                        <ProjectWorkspace
                            key={selectedProjectId}
                            project={selectedProject}
                            projectId={String(selectedProjectId)}
                            userId={userId}
                            session={session}
                            listCollapsed={listCollapsed}
                            onToggleList={() => setListCollapsed((v) => !v)}
                            onOpenConversation={onOpenConversation}
                        />
                    ) : (
                        <div className="projects-tab-workspace-empty">
                            <FolderKanban size={40} strokeWidth={1.5} aria-hidden />
                            <p>从左侧选择一个项目以查看对话、任务规划与基本信息</p>
                        </div>
                    )}
                </main>
            </div>
        </div>
    );
}

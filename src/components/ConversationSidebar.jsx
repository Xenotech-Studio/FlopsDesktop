/**
 * Chat 页左侧「全部对话」侧边栏（Desktop 版）。
 *
 * 取代旧的 conversation-history-view overlay：点顶栏「全部对话」按钮在聊天区左侧展开
 * 一条 ~300px 的抽屉。结构对齐 FlopsWeb 的 ConversationList，但裁成 MVP：
 *   - 上方：搜对话的搜索框；
 *   - 下方内容区：
 *       · 有搜索词 → 跨全部对话的扁平筛选结果（来自 historyList）；
 *       · 无搜索词 → 「项目」分组（展开后按文件夹二级分组，对齐 Web buildSidebarRows）+「近期对话」。
 *
 * 数据来源：
 *   - 对话（项目内 + 近期）全部来自父级 historyList（coreApi.listConversations 经 Core IPC，
 *     title 已在 Python 侧解密，且每条带 flowtask_project_id / flowtask_folder_id 归属字段），
 *     项目分组/文件夹分组均为客户端切分，不再按项目直连网关拉列表；
 *   - 项目列表   GET /api/flowtask/projects（直连网关，flowtask 层无 Core 路由）
 *   - 文件夹名   GET /api/flowtask/projects/{pid}/folders（项目首次展开时懒加载，仅含名称等明文 meta）
 *
 * 关/开：父级用 historyDropdownOpen 控制；rootRef 透传到根节点，侧边栏自身通过
 * sidebarOutsideClose 监听释放阶段（pointerup / click）做「点击外部收起」，确保从右侧
 * 按下并拖入顶部对话 tab 到侧栏项目/文件夹时不会在 mousedown 就提前关闭。 */

import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Archive, ArchiveRestore, ArrowLeft, ChevronRight, ExternalLink, FileText, Folder, FolderOpen, FolderPlus, MessageSquare, MessageSquarePlus, Pencil, Search, Trash2, Volume2, X } from 'lucide-react';
import { buildAuthHeaders, setFlowtaskSession } from '../flowtaskCoreInit.js';
import { lsGetJSON, lsSetJSON, LS_KEYS } from '../lib/localSettings.js';
import { acquireEscClaim, hasVisibleAriaModal, hasVisibleBlockingModal, isEscClaimActive } from '../lib/escClaimRegistry.js';
import { createSidebarOutsideCloseController } from '../lib/sidebarOutsideClose.mjs';
import { createPlacementCoordinator } from '../lib/sidebarPlacementQueue.mjs';
import { isConversationDeleting } from './conversationDeletionState.js';
import { isMac } from '../shortcuts/core.mjs';
import {
    isImeKeyEvent,
    matchSidebarProjectEqualShortcut,
    resolveSidebarHighlightIndex,
    resolveSidebarStepKey,
    sidebarProjectShortcutHint,
    stepSidebarHighlightIndex,
} from '../lib/sidebarSearchNav.mjs';
import {
    DEFAULT_RECENT_FILTER,
    RECENT_FILTER_ALL,
    RECENT_FILTER_NON_PROJECT,
    buildSidebarConversationDragDescriptor,
    createProjectConversation,
    filterRecentConversations,
    normalizeRecentFilter,
    paginateRecentConversations,
    readRecentFilterPreference,
    saveRecentFilterPreference,
} from '../lib/sidebarRecentFilter.mjs';
import { TAB_DRAG_MIMES, tabDragSession } from '../flops-chat-ui/tabDragSession.js';
import { resolveNewConversationAgentId } from '../utils/agentDisplay.js';
import {
    buildCollapsedProjectAriaLabel,
    buildCollapsedProjectMinimalSummary,
    buildProjectRowTooltip,
    normalizeConversationId,
    resolveConversationStatus,
    summarizeProjectConversationStatuses,
} from '../lib/conversationSidebarStatus.mjs';
import DeleteConversationModal from './DeleteConversationModal.jsx';
import ProjectFolderModal from './ProjectFolderModal.jsx';
import { formatUserDateTime, userInstantEpoch } from '../utils/userTime.js';
import './conversation-sidebar.css';
import './shortcut-focus-cue.css';

const serverBaseOf = (session) =>
    String(session?.server_base_url || '').trim().replace(/\/$/, '');

const EMPTY_ARCHIVED_IDS = new Set();
const EMPTY_PROJECTS = [];
const EMPTY_FOLDERS_MAP = {};
const EMPTY_OVERRIDES = {};

/** flowtask 归属 id 归一化：非空 trim 字符串 → 值本身，其它 → null */
const normAssignId = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);

const formatTime = (ts) => {
    return formatUserDateTime(ts, {
        month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
    });
};

/** 把 title 中匹配 query 的片段包成 <mark> 高亮（大小写不敏感、可命中多处） */
function highlightTitle(title, query) {
    const q = query.trim();
    if (!q) return title;
    const lower = title.toLowerCase();
    const needle = q.toLowerCase();
    const parts = [];
    let from = 0;
    let hit = lower.indexOf(needle, from);
    while (hit !== -1) {
        if (hit > from) parts.push(title.slice(from, hit));
        parts.push(
            <mark key={hit} className="conv-sidebar-hl">{title.slice(hit, hit + q.length)}</mark>,
        );
        from = hit + q.length;
        hit = lower.indexOf(needle, from);
    }
    if (from < title.length) parts.push(title.slice(from));
    return parts;
}

/** 渲染与顶部对话 tab 完全同款的状态图标（等待回应 / 流式转圈 / 后台任务时钟 / 未读对勾 / 声音喇叭） */
function renderStatusGlyph(kind, { audioSize = 14, awaitingSize = 14 } = {}) {
    if (kind === 'audible') {
        return <Volume2 size={audioSize} strokeWidth={2.2} aria-hidden="true" />;
    }
    if (kind === 'awaiting_user') {
        return (
            <span className="conv-sidebar-status-awaiting-user" aria-hidden="true">
                <svg
                    width={awaitingSize}
                    height={awaitingSize}
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.1"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                >
                    <path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z" />
                    <circle cx="8" cy="12" r="1.15" fill="currentColor" stroke="none" />
                    <circle cx="12" cy="12" r="1.15" fill="currentColor" stroke="none" />
                    <circle cx="16" cy="12" r="1.15" fill="currentColor" stroke="none" />
                </svg>
            </span>
        );
    }
    if (kind === 'streaming') {
        return <span className="conv-sidebar-status-spinner" aria-hidden="true" />;
    }
    if (kind === 'tasks') {
        return (
            <svg
                width="13"
                height="13"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
                className="conv-sidebar-status-task-icon"
            >
                <circle cx="12" cy="12" r="9" />
                <polyline points="12 7 12 12 15 14" />
            </svg>
        );
    }
    if (kind === 'unread') {
        return (
            <svg
                width="11"
                height="11"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="3"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
                className="conv-sidebar-status-unread-check"
            >
                <polyline points="20 6 9 17 4 12" />
            </svg>
        );
    }
    return null;
}

/** 单条对话行（在搜索结果 / 近期 / 项目展开列表之间复用）
 *  三态：active（当前打开）/ opened（已打开非当前，标题旁小圆点）/ 默认。
 *  右侧显示与顶部对话 tab 同源的实时状态图标；hover 时让位给「重命名 / 删除」操作按钮。 */
const ConvRow = memo(function ConvRow({
    conv,
    active,
    opened,
    archived = false,
    indented,
    indented2,
    highlighted,
    query,
    primaryStatus = null,
    audible = false,
    statusLabel = '',
    ariaDescription,
    onOpen,
    onRename,
    onArchive,
    onUnarchive,
    archiveUnconfirmed = false,
    onReconcileArchive = null,
    onDismissUnknownArchive = null,
    onDelete,
    onRetryDelete = null,
    onDragStart,
    onDragEnd,
}) {
    const id = String(conv?.id ?? '');
    const deleting = isConversationDeleting(conv);
    const canDrag = Boolean(!archived && !deleting && onDragStart && buildSidebarConversationDragDescriptor(conv));
    // S9 加密子对话未解锁：钥匙在发起它的那个对话手里，本次会话还没打开过它。
    // 服务端落库的哨兵是 [encrypted title]，直接显示只会让人以为坏了。
    const locked = conv.locked_reason === 'need_parent';
    const title = locked ? '子对话 · 待解锁' : (conv.title || '新对话');
    const hasStatuses = Boolean(audible || primaryStatus);
    const hasActions = Boolean(!deleting && (onRename || onDelete || (archived ? onUnarchive : onArchive)));
    return (
        <div
            className={`conv-sidebar-item${active ? ' is-active' : ''}${
                opened && !active ? ' is-opened' : ''
            }${archived ? ' is-archived' : ''}${deleting ? ' is-deleting' : ''}${indented ? ' is-indented' : ''}${indented2 ? ' is-indented2' : ''}${
                primaryStatus === 'awaiting_user' ? ' is-awaiting-user' : ''
            }${
                primaryStatus === 'streaming' ? ' is-streaming' : ''
            }${primaryStatus === 'tasks' ? ' is-tasks-running' : ''}${
                primaryStatus === 'unread' ? ' is-unread' : ''
            }${audible ? ' is-audible' : ''}`}
            data-conv-id={id || undefined}
            data-conv-archived={archived ? 'true' : undefined}
            data-conv-deleting={deleting ? 'true' : undefined}
            data-archive-unconfirmed={archiveUnconfirmed ? 'true' : undefined}
            data-conv-status={primaryStatus || undefined}
            data-conv-audible={audible ? 'true' : undefined}
            data-kb-highlight={highlighted ? '' : undefined}
            draggable={canDrag ? true : undefined}
            onDragStart={canDrag ? (e) => onDragStart(e, conv) : undefined}
            onDragEnd={canDrag ? (onDragEnd || undefined) : undefined}
        >
            <button
                type="button"
                className="conv-sidebar-item-main"
                disabled={deleting}
                onClick={() => !deleting && onOpen(id, { title, updated_at: conv.updated_at || '' })}
                title={deleting ? (conv.deletion_error || '后台正在清理草稿并完成删除') : (locked ? '这是子 agent 的对话，密钥由发起它的对话保管。先打开那个对话即可解锁。' : title)}
                aria-description={ariaDescription}
                /* button 原生吃掉 mousedown，不会替父 div 发起拖拽——自己也标 draggable，
                   dragstart 冒泡到外层 div 的 onDragStart（无拖动位移时 click 照常触发） */
                draggable={canDrag ? true : undefined}
            >
                <MessageSquare size={15} strokeWidth={2} aria-hidden className="conv-sidebar-item-icon" />
                <span className={`conv-sidebar-item-title${locked ? ' is-locked' : ''}`}>
                    {query && !locked ? highlightTitle(title, query) : title}
                </span>
                {hasStatuses ? (
                    <span className="conv-sidebar-item-statuses" aria-hidden="true">
                        {audible ? (
                            <span
                                className="conv-sidebar-status-audio"
                                data-status-kind="audible"
                                title="正在播放声音"
                            >
                                {renderStatusGlyph('audible', { audioSize: 14 })}
                            </span>
                        ) : null}
                        {primaryStatus ? (
                            <span
                                className={`conv-sidebar-status-slot is-${primaryStatus}`}
                                data-status-kind={primaryStatus}
                                title={statusLabel}
                            >
                                {renderStatusGlyph(primaryStatus)}
                            </span>
                        ) : null}
                    </span>
                ) : null}
            </button>
            {deleting ? (
                <span
                    className="conv-sidebar-deleting-badge"
                    data-conv-deleting-badge="true"
                    title={conv.deletion_error || '后台正在清理草稿并完成删除'}
                >
                    <span>删除中</span>
                    {onRetryDelete || onDelete ? (
                        <button
                            type="button"
                            className="conv-sidebar-deleting-retry-btn"
                            aria-label="重试删除对话"
                            onClick={(e) => {
                                e.stopPropagation();
                                if (onRetryDelete) {
                                    void onRetryDelete(id);
                                } else {
                                    onDelete({ id, title });
                                }
                            }}
                        >
                            重试
                        </button>
                    ) : null}
                </span>
            ) : null}
            {archiveUnconfirmed ? (
                <span
                    className="conv-sidebar-archive-unconfirmed"
                    data-archive-unconfirmed-badge="true"
                >
                    <span>结果未知</span>
                    {onReconcileArchive ? (
                        <button
                            type="button"
                            className="conv-sidebar-archive-reconcile-btn"
                            aria-label="查询归档操作状态"
                            onClick={(e) => {
                                e.stopPropagation();
                                void onReconcileArchive(id);
                            }}
                        >
                            查询状态
                        </button>
                    ) : null}
                    {onDismissUnknownArchive ? (
                        <button
                            type="button"
                            className="conv-sidebar-archive-reconcile-btn"
                            aria-label="忽略未知状态提示"
                            title="仅隐藏提示，不会取消先前发出的请求，旧操作仍可能在服务端稍后执行"
                            onClick={(e) => {
                                e.stopPropagation();
                                onDismissUnknownArchive(id);
                            }}
                        >
                            忽略
                        </button>
                    ) : null}
                </span>
            ) : null}
            {hasActions ? (
                <span className="conv-sidebar-item-actions">
                    {archived && onUnarchive && !archiveUnconfirmed ? (
                        <button
                            type="button"
                            className="conv-sidebar-item-action"
                            onClick={(e) => {
                                e.stopPropagation();
                                onUnarchive(id);
                            }}
                            title="恢复对话"
                            aria-label="恢复对话"
                        >
                            <ArchiveRestore size={13} strokeWidth={2} aria-hidden />
                        </button>
                    ) : null}
                    {!archived && onArchive && !archiveUnconfirmed ? (
                        <button
                            type="button"
                            className="conv-sidebar-item-action"
                            onClick={(e) => {
                                e.stopPropagation();
                                onArchive(id);
                            }}
                            title="归档"
                            aria-label="归档对话"
                        >
                            <Archive size={13} strokeWidth={2} aria-hidden />
                        </button>
                    ) : null}
                    {onRename ? (
                        <button
                            type="button"
                            className="conv-sidebar-item-action"
                            onClick={(e) => {
                                e.stopPropagation();
                                onRename(id);
                            }}
                            title="重命名"
                            aria-label="重命名对话"
                        >
                            <Pencil size={13} strokeWidth={2} aria-hidden />
                        </button>
                    ) : null}
                    {onDelete ? (
                        <button
                            type="button"
                            className="conv-sidebar-item-action conv-sidebar-item-action--danger"
                            onClick={(e) => {
                                e.stopPropagation();
                                onDelete({ id, title });
                            }}
                            title="删除"
                            aria-label="删除对话"
                        >
                            <Trash2 size={13} strokeWidth={2} aria-hidden />
                        </button>
                    ) : null}
                </span>
            ) : null}
        </div>
    );
});

function ConversationSidebar({
    open,
    rootRef,
    searchInputRef,
    coreApi = null,
    session,
    historyList = [],
    historyFetchEpoch = null,
    archivedIds = EMPTY_ARCHIVED_IDS,
    unconfirmedArchiveIds = EMPTY_ARCHIVED_IDS,
    archiveSupported = false,
    onSetConversationArchived = null,
    onRefreshArchives = null,
    onCheckUnknownArchiveOp = null,
    onDismissUnknownArchiveOp = null,
    conversationList = [],
    conversationId,
    onOpenConversation,
    onDeleteConversation,
    onRenameConversation,
    onClose,
    /** 当前选中的项目 id（点项目行进入项目工作区时高亮该行）；null = 未选中 */
    selectedProjectId = null,
    /** 点击项目行右侧「打开项目页面」按钮 → 把整个 project 对象上抛给 ChatTab 进入项目工作区 */
    onSelectProject,
    /** 可选覆盖：点击项目行右侧「新建对话」按钮时在对应项目下新建对话 */
    onCreateProjectConversation = null,
    /** 可选回调：通知宿主「侧边栏打开且当前键盘高亮为项目行」，用于上下文优先接管 Mod+= */
    onHighlightedProjectChange = null,
    /** Docs 工作区是否打开（高亮侧栏 Docs 入口）；取代旧的顶栏 Docs 按钮 */
    docsActive = false,
    /** 点击 Docs 入口 → 进入 Docs 工作区 */
    onSelectDocs,
    cmdBadgeVisible = false,
    docsCmdHint = '',
    /** 与顶部对话 tab 完全同源的实时状态投影（缺省为 null，不影响不传状态的调用方） */
    panelStreamingById = null,
    panelRunningTasksById = null,
    panelUnreadById = null,
    panelAwaitingUserById = null,
    manualUnreadHoldById = null,
    audibleConversations = null,
    /** historyList 是否为完整未分页快照；Desktop coreApi.listConversations() 为全量列表，若调用方显式标为 false 则折叠项目不伪造局部计数 */
    historyComplete = true,
}) {
    const base = serverBaseOf(session);
    const sidebarAccountKey = base && session?.user_id ? `${base}|${String(session.user_id)}` : '';
    const sidebarAccountKeyRef = useRef(sidebarAccountKey);
    sidebarAccountKeyRef.current = sidebarAccountKey;
    const placementAccountKey =
        sidebarAccountKey || (base ? `${base}|tok:${String(session?.access_token || '')}` : '');
    const placementAccountKeyRef = useRef(placementAccountKey);
    placementAccountKeyRef.current = placementAccountKey;
    const loadProjectsAcRef = useRef(null);

    const [query, setQuery] = useState('');
    const [projectsBucket, setProjectsBucket] = useState({ accountKey: sidebarAccountKey, value: EMPTY_PROJECTS });
    const projects = projectsBucket.accountKey === sidebarAccountKey ? projectsBucket.value : EMPTY_PROJECTS;
    const setProjects = useCallback((updater, targetKey = sidebarAccountKeyRef.current) => {
        setProjectsBucket((prev) => {
            const cur = prev.accountKey === targetKey ? prev.value : EMPTY_PROJECTS;
            const next = typeof updater === 'function' ? updater(cur) : updater;
            return { accountKey: targetKey, value: next };
        });
    }, []);
    const [projectsLoading, setProjectsLoading] = useState(false);
    const [projectsError, setProjectsError] = useState(null);
    /** 已展开的项目 id 集合 */
    const [expandedIds, setExpandedIds] = useState(() => {
        const saved = lsGetJSON(LS_KEYS.convSidebarExpandedProjects, []);
        return new Set(Array.isArray(saved) ? saved.map(String) : []);
    });
    /** 文件夹名懒加载缓存：{ [pid]: { loading, folders } }（按账号+服务端身份隔离） */
    const [foldersBucket, setFoldersBucket] = useState({ accountKey: sidebarAccountKey, value: EMPTY_FOLDERS_MAP });
    const foldersByProject =
        foldersBucket.accountKey === sidebarAccountKey ? foldersBucket.value : EMPTY_FOLDERS_MAP;
    const setFoldersByProject = useCallback((updater, targetKey = sidebarAccountKeyRef.current) => {
        setFoldersBucket((prev) => {
            const cur = prev.accountKey === targetKey ? prev.value : EMPTY_FOLDERS_MAP;
            const next = typeof updater === 'function' ? updater(cur) : updater;
            return { accountKey: targetKey, value: next };
        });
    }, []);
    /** 已展开的文件夹 id 集合（跨重启持久化，对齐 Web expandedFolderIds） */
    const [expandedFolderIds, setExpandedFolderIds] = useState(() => {
        const saved = lsGetJSON(LS_KEYS.convSidebarExpandedFolders, []);
        return new Set(Array.isArray(saved) ? saved.map(String) : []);
    });
    /** 项目内已归档折叠展开状态（本机 UI 展开偏好） */
    const [projectArchivedExpandedIds, setProjectArchivedExpandedIds] = useState(() => {
        const saved = lsGetJSON(LS_KEYS.convSidebarProjectArchivedExpanded, []);
        return new Set(Array.isArray(saved) ? saved.map(String) : []);
    });
    /** 近期区下方「已归档」折叠展开状态（本机 UI 展开偏好） */
    const [globalArchivedExpanded, setGlobalArchivedExpanded] = useState(() =>
        Boolean(lsGetJSON(LS_KEYS.convSidebarGlobalArchivedExpanded, false)),
    );
    /** 顶部独立「已归档的对话」筛选视图开关（按账号+服务端隔离，仅 archiveSupported 时可用） */
    const [archivedViewBucket, setArchivedViewBucket] = useState({ accountKey: sidebarAccountKey, open: false });
    const archivedViewOpen = Boolean(
        archiveSupported && archivedViewBucket.accountKey === sidebarAccountKey && archivedViewBucket.open,
    );
    const setArchivedViewOpen = useCallback((updater) => {
        const key = sidebarAccountKeyRef.current;
        setArchivedViewBucket((prev) => {
            const cur = prev.accountKey === key ? prev.open : false;
            const next = typeof updater === 'function' ? updater(cur) : Boolean(updater);
            return { accountKey: key, open: next };
        });
    }, []);
    const hasLayoutPrefSource = Boolean(
        (coreApi && typeof coreApi.getLayoutPreferences === 'function') ||
        (base && session?.access_token),
    );
    const sessionPrefIdentity = `${base}|${session?.user_id || ''}|${session?.access_token || ''}`;

    /** 「近期对话」无限滚动：默认只渲染前 30 条，滚到底再 +30 */
    const [displayCount, setDisplayCount] = useState(30);
    /** 「近期对话」筛选：权威存储走账号级 layout-preferences（conv_sidebar_recent_filter，跨设备同步）。
     *  首次无保存值 / 未知值默认 'non-project'；初始拉取未完成前保持 null + hydrating，避免先闪错态再跳变。 */
    const [recentFilter, setRecentFilter] = useState(() =>
        hasLayoutPrefSource ? null : DEFAULT_RECENT_FILTER,
    );
    const [recentFilterHydrating, setRecentFilterHydrating] = useState(() => hasLayoutPrefSource);
    const recentFilterAllRef = useRef(null);
    const recentFilterNonProjectRef = useRef(null);
    const recentFilterSelectionSeqRef = useRef(0);
    const recentFilterPendingSavesRef = useRef(0);
    const recentFilterHydratedIdentityRef = useRef(hasLayoutPrefSource ? null : sessionPrefIdentity);
    /** 项目行「新建对话」进行中的项目 id（防重复点击）与错误提示（按账号隔离，切号不串错） */
    const [creatingProjectId, setCreatingProjectId] = useState(null);
    const creatingProjectIdRef = useRef(null);
    const [projectActionErrorBucket, setProjectActionErrorBucket] = useState({
        accountKey: sidebarAccountKey,
        message: null,
    });
    const projectActionError =
        projectActionErrorBucket.accountKey === sidebarAccountKey
            ? projectActionErrorBucket.message
            : null;
    const setProjectActionError = useCallback((message, targetKey = sidebarAccountKeyRef.current) => {
        if (targetKey !== sidebarAccountKeyRef.current) return;
        setProjectActionErrorBucket({ accountKey: targetKey, message: message || null });
    }, []);
    /** 待删除对话（null = 弹窗关闭），确认后调 onDeleteConversation 再清空 */
    const [deleteTarget, setDeleteTarget] = useState(null);
    /** 新建文件夹目标项目（null = 弹窗关闭），复用 ProjectFolderModal */
    const [createFolderTarget, setCreateFolderTarget] = useState(null);
    /** 拖拽中的对话 id（dragover 阶段 dataTransfer 读不到，ref 兜底，对齐 Web dragSourceConvIdRef） */
    const dragConvIdRef = useRef(null);
    /** 共享 tabDragSession 会话 id（供拖入 composer 复用顶部 tab 的对话引用 pill / 加密授权链） */
    const dragTabSessionIdRef = useRef(null);
    /** 拖拽悬停折叠项目时的自动展开定时器（支持拖顶部 tab 直接落入折叠项目内的嵌套文件夹） */
    const dragExpandTimerRef = useRef({ pid: null, timerId: null });
    /** 当前悬停的 drop target（仅视觉高亮）：`project:{pid}` / `folder:{fid}` / 'recent' */
    const [dropTarget, setDropTarget] = useState(null);
    /** 拖拽落夹后的乐观/已确认归属覆盖：按 placementAccountKey 分桶隔离，避免旧账号在途响应冲毁新账号覆盖。 */
    const [placementOverridesByAccount, setPlacementOverridesByAccount] = useState(() => ({}));
    const placementOverrides = placementOverridesByAccount[placementAccountKey] || EMPTY_OVERRIDES;
    const setPlacementOverrides = useCallback((updater, targetKey = placementAccountKeyRef.current) => {
        setPlacementOverridesByAccount((prev) => {
            const cur = prev[targetKey] || EMPTY_OVERRIDES;
            const next = typeof updater === 'function' ? updater(cur) : updater;
            if (next === cur) return prev;
            if (!next || Object.keys(next).length === 0) {
                if (!Object.prototype.hasOwnProperty.call(prev, targetKey)) return prev;
                const copy = { ...prev };
                delete copy[targetKey];
                return copy;
            }
            return { ...prev, [targetKey]: next };
        });
    }, []);
    /** 键盘导航高亮索引（-1 = 无；搜索态有结果时默认 0，默认态仅靠箭头键驱动） */
    const [highlightIndex, setHighlightIndex] = useState(-1);
    const highlightedKeyRef = useRef(null);
    const prevQueryRef = useRef('');
    const composingRef = useRef(false);
    const compositionEndedAtRef = useRef(0);
    const hideTimerRef = useRef(null);
    const keyNavTimerRef = useRef(null);

    const showScrollbarNow = useCallback(() => {
        if (hideTimerRef.current != null) { clearTimeout(hideTimerRef.current); hideTimerRef.current = null; }
        if (bodyRef.current) bodyRef.current.style.setProperty('--sb-thumb-color', 'var(--color-border-strong)');
    }, []);

    const startFadeOut = useCallback(() => {
        if (hideTimerRef.current != null) return; // already fading
        hideTimerRef.current = setTimeout(() => {
            if (bodyRef.current) bodyRef.current.style.setProperty('--sb-thumb-color', 'transparent');
            hideTimerRef.current = null;
        }, 1000);
    }, []);

    const bodyRef = useRef(null);
    const localRootRef = useRef(null);
    const setAsideRef = useCallback(
        (el) => {
            localRootRef.current = el;
            if (typeof rootRef === 'function') rootRef(el);
            else if (rootRef && typeof rootRef === 'object') rootRef.current = el;
        },
        [rootRef],
    );

    const onCloseRef = useRef(onClose);
    onCloseRef.current = onClose;
    const openRef = useRef(open);
    openRef.current = open;
    const hasSidebarModalRef = useRef(false);
    hasSidebarModalRef.current = deleteTarget !== null || createFolderTarget !== null;

    // 侧边栏打开时挂接「点击外部释放才关闭」控制器（click vs drag 语义）：
    // · 在右侧按下不关闭，从而允许把顶部对话 tab 拖进侧栏项目/文件夹；
    // · 外部拖入/拖出/取消/选字拖拽/侧栏内起拖释放到外部/可见弹窗期间均不关闭；
    // · 普通右侧轻击在释放（click / pointerup fallback）时关闭。
    useEffect(() => {
        if (!open) return undefined;
        const ctrl = createSidebarOutsideCloseController({
            getRootEl: () => localRootRef.current || rootRef?.current || null,
            onClose: () => onCloseRef.current?.(),
            isOpen: () => Boolean(openRef.current),
            hasBlockingModal: () => hasSidebarModalRef.current || hasVisibleBlockingModal(),
        });
        ctrl.attach();
        return () => ctrl.detach();
    }, [open, rootRef]);

    // session 变化时同步进 flowtaskCoreInit 单例，buildAuthHeaders 随之读到最新 token
    useEffect(() => {
        setFlowtaskSession(session || null);
    }, [session]);

    // 账号级布局偏好首载（常驻挂载即预载，避免按 Esc 打开时闪烁）：
    // 仅在账号身份（sessionPrefIdentity）或 coreApi 变化时重拉，不因父组件重渲染传入新 session 对象引用而重置。
    // 无保存值 / 未知值回落默认 'non-project'；若用户在请求返回前已显式点击，丢弃过期的 GET 结果。
    useEffect(() => {
        recentFilterSelectionSeqRef.current += 1;
        const reqSeq = recentFilterSelectionSeqRef.current;
        if (!hasLayoutPrefSource) {
            recentFilterHydratedIdentityRef.current = sessionPrefIdentity;
            setRecentFilter(DEFAULT_RECENT_FILTER);
            setRecentFilterHydrating(false);
            return undefined;
        }
        let cancelled = false;
        recentFilterHydratedIdentityRef.current = null;
        setRecentFilter(null);
        setRecentFilterHydrating(true);
        void readRecentFilterPreference({
            coreApi,
            sessionBase: base,
            buildAuthHeaders,
        }).then((res) => {
            if (cancelled || reqSeq !== recentFilterSelectionSeqRef.current) return;
            recentFilterHydratedIdentityRef.current = sessionPrefIdentity;
            setRecentFilter(res.value);
            setRecentFilterHydrating(false);
        });
        return () => {
            cancelled = true;
        };
    }, [hasLayoutPrefSource, sessionPrefIdentity, coreApi, base]);

    // 侧栏再次打开时静默校验跨设备布局偏好更新：
    // 仅当远端返回明确的合法保存值（status==='valid'）且本端无在途保存/更新点击时才同步，绝不覆盖用户显式选择。
    useEffect(() => {
        if (!open || !hasLayoutPrefSource) return undefined;
        if (recentFilterHydratedIdentityRef.current !== sessionPrefIdentity) return undefined;
        if (recentFilterPendingSavesRef.current > 0) return undefined;
        let cancelled = false;
        const reqSeq = recentFilterSelectionSeqRef.current;
        void readRecentFilterPreference({
            coreApi,
            sessionBase: base,
            buildAuthHeaders,
        }).then((res) => {
            if (
                cancelled ||
                reqSeq !== recentFilterSelectionSeqRef.current ||
                recentFilterPendingSavesRef.current > 0
            ) {
                return;
            }
            if (res.ok && res.status === 'valid') {
                setRecentFilter((prev) => (prev === res.value ? prev : res.value));
            }
        });
        return () => {
            cancelled = true;
        };
    }, [open, hasLayoutPrefSource, sessionPrefIdentity, coreApi, base]);

    const loadProjects = useCallback(async () => {
        const capturedKey = sidebarAccountKeyRef.current;
        if (!base || !capturedKey) return;
        try { loadProjectsAcRef.current?.abort(); } catch { /* ignore */ }
        const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
        loadProjectsAcRef.current = ac;
        setProjectsLoading(true);
        setProjectsError(null);
        try {
            const res = await fetch(`${base}/api/flowtask/projects`, {
                headers: buildAuthHeaders(),
                ...(ac ? { signal: ac.signal } : {}),
            });
            if (ac?.signal.aborted || sidebarAccountKeyRef.current !== capturedKey) return;
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const data = await res.json();
            if (ac?.signal.aborted || sidebarAccountKeyRef.current !== capturedKey) return;
            const list = Array.isArray(data) ? data : (Array.isArray(data?.projects) ? data.projects : []);
            setProjects(list, capturedKey);
        } catch (e) {
            if (e?.name === 'AbortError' || sidebarAccountKeyRef.current !== capturedKey) return;
            setProjectsError(e?.message || String(e));
            setProjects([], capturedKey);
        } finally {
            if (loadProjectsAcRef.current === ac) loadProjectsAcRef.current = null;
            if (sidebarAccountKeyRef.current === capturedKey) setProjectsLoading(false);
        }
    }, [base, setProjects]);

    // 预载项目列表：base（session）就绪即拉一次，不必等侧栏打开——使侧栏一打开就有项目，项目行计数/分组零延迟。
    // 侧栏常驻挂载（open 只控可见），故本 effect 在 ChatTab 挂载后即随 base 就绪触发。
    // 打开时的 loadProjects 退化为后台刷新：已有数据时渲染处 `projectsLoading && length===0` 门控使其不显示加载态。
    useEffect(() => {
        if (base && sidebarAccountKey) void loadProjects();
        return () => {
            try { loadProjectsAcRef.current?.abort(); } catch { /* ignore */ }
            loadProjectsAcRef.current = null;
        };
    }, [base, sidebarAccountKey, loadProjects]);

    // 打开侧边栏时刷新项目列表并回收原生 Electron 焦点（焦点在 CoBrowser WebContentsView
    // 时仅调用 DOM .focus() 无法接管键盘输入）；关闭时清搜索词 + 复位无限滚动游标。
    useEffect(() => {
        if (!open) {
            setQuery('');
            setDisplayCount(30);
            setProjectActionError(null);
            composingRef.current = false;
            compositionEndedAtRef.current = 0;
            return;
        }
        let alive = true;
        void loadProjects();
        const focusSearchInput = () => {
            if (!alive || hasVisibleAriaModal()) return;
            const input = searchInputRef.current;
            if (!input) return;
            const root = rootRef?.current;
            if (
                root &&
                document.activeElement &&
                root.contains(document.activeElement) &&
                document.activeElement !== bodyRef.current
            ) {
                return;
            }
            input.focus();
        };
        const claim = coreApi?.browser?.claimSidebarFocus;
        if (typeof claim === 'function') {
            Promise.resolve(claim()).then(
                () => focusSearchInput(),
                () => {
                    coreApi?.browser?.focusChatComposer?.();
                    focusSearchInput();
                },
            );
        } else {
            coreApi?.browser?.focusChatComposer?.();
        }
        focusSearchInput();
        const onWindowFocus = () => focusSearchInput();
        window.addEventListener('focus', onWindowFocus, { once: true });
        const t = setTimeout(() => {
            focusSearchInput();
            bodyRef.current?.scrollTo(0, 0);
        }, 40);
        return () => {
            alive = false;
            window.removeEventListener('focus', onWindowFocus);
            clearTimeout(t);
        };
    }, [open, loadProjects, coreApi, rootRef]);

    /** 侧边栏打开时数字键 1-9 选择第 N 个项目（对齐 Cmd+数字切换对话）。
     *  与 index.js 的「按住 Esc + 数字」是两条独立路径，本路径不需要 Esc——单纯「侧边栏开着 + 按数字」
     *  就会触发，故必须自己挡住「数字其实是打给搜索框」的情形：字面输入（含中文输入法选候选词，
     *  此时 target 也是搜索框、isComposing 为 true）一律放行给输入框，不当作跳转快捷键消费。 */
    useEffect(() => {
        if (!open || projects.length === 0) return;
        const onKey = (e) => {
            if (e.metaKey || e.ctrlKey || e.altKey) return;
            if (e.target === searchInputRef.current) return;
            const n = parseInt(e.key, 10);
            if (isNaN(n) || n < 1 || n > 9) return;
            if (n > projects.length) return;
            e.preventDefault();
            const proj = projects[n - 1];
            onSelectProject?.(proj);
            onClose?.();
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, [open, projects, onSelectProject, onClose]);

    const loadProjectFolders = useCallback(
        async (pid) => {
            if (!base || !pid) return;
            setFoldersByProject((prev) => ({
                ...prev,
                [pid]: { ...(prev[pid] || {}), loading: true },
            }));
            try {
                const res = await fetch(
                    `${base}/api/flowtask/projects/${encodeURIComponent(pid)}/folders`,
                    { headers: buildAuthHeaders() },
                );
                const data = res.ok ? await res.json() : null;
                const folders = Array.isArray(data?.folders) ? data.folders : [];
                setFoldersByProject((prev) => ({ ...prev, [pid]: { loading: false, folders } }));
            } catch {
                // 拉不到文件夹名不致命：归入这些文件夹的对话兜底进「未分组」平铺，行不丢
                setFoldersByProject((prev) => ({ ...prev, [pid]: { loading: false, folders: [] } }));
            }
        },
        [base],
    );

    const toggleProject = useCallback(
        (pid) => {
            setExpandedIds((prev) => {
                const next = new Set(prev);
                if (next.has(pid)) {
                    next.delete(pid);
                } else {
                    next.add(pid);
                    // 首次展开懒加载文件夹名（对话本身来自 historyList，无需再拉）
                    if (!foldersByProject[pid]) void loadProjectFolders(pid);
                }
                lsSetJSON(LS_KEYS.convSidebarExpandedProjects, [...next]);
                return next;
            });
        },
        [foldersByProject, loadProjectFolders],
    );

    const ensureProjectExpanded = useCallback(
        (pid) => {
            const key = String(pid || '').trim();
            if (!key) return;
            setExpandedIds((prev) => {
                if (prev.has(key)) return prev;
                const next = new Set(prev);
                next.add(key);
                lsSetJSON(LS_KEYS.convSidebarExpandedProjects, [...next]);
                return next;
            });
            if (!foldersByProject[key]) void loadProjectFolders(key);
        },
        [foldersByProject, loadProjectFolders],
    );

    const toggleFolder = useCallback((fid) => {
        setExpandedFolderIds((prev) => {
            const next = new Set(prev);
            if (next.has(fid)) next.delete(fid);
            else next.add(fid);
            lsSetJSON(LS_KEYS.convSidebarExpandedFolders, [...next]);
            return next;
        });
    }, []);

    /** 拖拽落夹成功后自动展开目标文件夹（对齐 Web ensureFolderExpanded） */
    const ensureFolderExpanded = useCallback((fid) => {
        setExpandedFolderIds((prev) => {
            if (prev.has(fid)) return prev;
            const next = new Set(prev);
            next.add(fid);
            lsSetJSON(LS_KEYS.convSidebarExpandedFolders, [...next]);
            return next;
        });
    }, []);

    /** 项目行「新建文件夹」弹窗创建成功：乐观插入目标项目、自动展开项目与新文件夹，并通知同页刷新 */
    const handleFolderCreated = useCallback(
        (folder) => {
            const fid = folder?.id != null ? String(folder.id).trim() : '';
            const pid = String(folder?.project_id || createFolderTarget?.id || '').trim();
            if (!fid || !pid) return;
            setFoldersByProject((prev) => {
                const curEntry = prev[pid];
                const curList = Array.isArray(curEntry?.folders) ? curEntry.folders : [];
                if (curList.some((f) => String(f.id) === fid)) return prev;
                return {
                    ...prev,
                    [pid]: {
                        loading: false,
                        folders: [...curList, { ...folder, id: fid, project_id: pid }],
                    },
                };
            });
            setExpandedIds((prev) => {
                if (prev.has(pid)) return prev;
                const next = new Set(prev);
                next.add(pid);
                lsSetJSON(LS_KEYS.convSidebarExpandedProjects, [...next]);
                return next;
            });
            ensureFolderExpanded(fid);
            void loadProjectFolders(pid);
            try {
                window.dispatchEvent(
                    new CustomEvent('flowtask-folders-changed', { detail: { project_id: pid } }),
                );
            } catch { /* ignore */ }
        },
        [createFolderTarget, ensureFolderExpanded, loadProjectFolders],
    );

    const sortedProjects = useMemo(() => {
        const list = [...projects];
        list.sort((a, b) => {
            const aa = a?.archived ? 1 : 0;
            const ab = b?.archived ? 1 : 0;
            if (aa !== ab) return aa - ab;
            return String(a?.name || '').localeCompare(String(b?.name || ''), 'zh-Hans-CN');
        });
        return list;
    }, [projects]);

    const sortedHistory = useMemo(() => {
        const list = [...historyList];
        list.sort(
            (a, b) => userInstantEpoch(b.updated_at) - userInstantEpoch(a.updated_at),
        );
        // 按归一化对话 ID 去重（保留最新 updated_at 一条），防止重复项在近期/搜索/项目中重复渲染或重复计数；
        // 无效空 ID 保留给渲染层原有守卫处理，避免吞掉边界测试条目。
        const seen = new Set();
        const unique = [];
        for (const c of list) {
            const cid = normalizeConversationId(c?.id);
            if (cid) {
                if (seen.has(cid)) continue;
                seen.add(cid);
            }
            unique.push(c);
        }
        return unique;
    }, [historyList]);

    /** sortedHistory 叠加拖拽乐观覆盖后的有效列表：分组一律以此为准，
     *  服务端确认前 UI 就把对话画进目标项目/文件夹（含刚创建尚未同步进 historyList 的顶部 tab）。 */
    const effectiveHistory = useMemo(() => {
        const overrideKeys = Object.keys(placementOverrides);
        if (overrideKeys.length === 0) return sortedHistory;
        const seen = new Set();
        const mapped = sortedHistory.map((c) => {
            const cid = String(c.id);
            seen.add(cid);
            const o = placementOverrides[cid];
            return o ? { ...c, flowtask_project_id: o.pid, flowtask_folder_id: o.fid } : c;
        });
        for (const cid of overrideKeys) {
            if (seen.has(cid)) continue;
            const o = placementOverrides[cid];
            if (o?.fallbackConv) {
                mapped.unshift({
                    ...o.fallbackConv,
                    id: cid,
                    flowtask_project_id: o.pid,
                    flowtask_folder_id: o.fid,
                });
            }
        }
        return mapped;
    }, [sortedHistory, placementOverrides]);

    const ensureProjectExpandedRef = useRef(ensureProjectExpanded);
    ensureProjectExpandedRef.current = ensureProjectExpanded;
    const ensureFolderExpandedRef = useRef(ensureFolderExpanded);
    ensureFolderExpandedRef.current = ensureFolderExpanded;

    const placementCoordinatorRef = useRef(null);
    if (!placementCoordinatorRef.current) {
        placementCoordinatorRef.current = createPlacementCoordinator({
            executeRequest: async ({ cid, pid, fid, requestContext }) => {
                const reqBase = requestContext?.base || '';
                const reqHeaders = requestContext?.headers || { 'Content-Type': 'application/json' };
                if (!reqBase) throw new Error('未连接服务');
                const res = await fetch(
                    `${reqBase}/api/conversations/${encodeURIComponent(cid)}/placement`,
                    {
                        method: 'POST',
                        headers: reqHeaders,
                        body: JSON.stringify({ flowtask_project_id: pid, flowtask_folder_id: fid }),
                    },
                );
                if (!res.ok) {
                    let detail = '';
                    try {
                        const errBody = await res.json();
                        if (typeof errBody?.detail === 'string' && errBody.detail.trim()) {
                            detail = errBody.detail.trim();
                        } else if (typeof errBody?.error === 'string' && errBody.error.trim()) {
                            detail = errBody.error.trim();
                        }
                    } catch { /* ignore */ }
                    throw new Error(detail || `HTTP ${res.status}`);
                }
                try {
                    return await res.json();
                } catch {
                    return { flowtask_project_id: pid, flowtask_folder_id: fid };
                }
            },
            onOverridesChange: (nextOverrides, accountKey) => {
                setPlacementOverrides(nextOverrides, accountKey);
            },
            onConfirmed: ({ accountKey, pid, fid, hasMoreQueued }) => {
                if (accountKey !== placementAccountKeyRef.current) return;
                if (!hasMoreQueued && fid) {
                    if (pid) ensureProjectExpandedRef.current(pid);
                    ensureFolderExpandedRef.current(fid);
                }
            },
            onError: ({ accountKey, message }) => {
                if (accountKey !== placementAccountKeyRef.current) return;
                console.warn('[conv-sidebar] reassign conversation placement failed:', message);
                setProjectActionError(`设置对话归属失败：${message}`, sidebarAccountKeyRef.current);
            },
            onClearError: (accountKey) => {
                if (accountKey !== placementAccountKeyRef.current) return;
                setProjectActionError(null, sidebarAccountKeyRef.current);
            },
            isAccountActive: (accountKey) => placementAccountKeyRef.current === accountKey,
        });
    }

    useEffect(() => () => {
        placementCoordinatorRef.current?.dispose();
    }, []);

    // 账号/服务端切换时：立即取消旧账号未发出的排队归属请求，并清空错误横幅避免串号展示
    useEffect(() => {
        placementCoordinatorRef.current?.setActiveAccount(placementAccountKey);
        setProjectActionErrorBucket({ accountKey: sidebarAccountKey, message: null });
    }, [placementAccountKey, sidebarAccountKey]);

    // historyList 刷新后经串行队列对账：基于 historyFetchEpoch 区分确认前旧刷新与确认后权威刷新；
    // 无 epoch 的独立宿主场景走有界 1-shot + TTL 宽限，绝不永久吞掉外部移回历史目标。
    useEffect(() => {
        placementCoordinatorRef.current?.reconcile({
            accountKey: placementAccountKey,
            historyList,
            conversationList,
            historyFetchEpoch,
        });
    }, [placementAccountKey, historyList, conversationList, historyFetchEpoch]);

    const isConvArchived = useCallback(
        (c) => Boolean(archivedIds && archivedIds.size > 0 && archivedIds.has(String(c?.id ?? ''))),
        [archivedIds],
    );

    const handleArchiveConv = useMemo(
        () =>
            archiveSupported && onSetConversationArchived
                ? (id) => {
                      void Promise.resolve(onSetConversationArchived(id, true)).catch(() => {});
                  }
                : null,
        [archiveSupported, onSetConversationArchived],
    );

    const handleUnarchiveConv = useMemo(
        () =>
            archiveSupported && onSetConversationArchived
                ? (id) => {
                      void Promise.resolve(onSetConversationArchived(id, false)).catch(() => {});
                  }
                : null,
        [archiveSupported, onSetConversationArchived],
    );

    const toggleProjectArchivedExpanded = useCallback((pid) => {
        const s = String(pid);
        setProjectArchivedExpandedIds((prev) => {
            const next = new Set(prev);
            if (next.has(s)) next.delete(s);
            else next.add(s);
            lsSetJSON(LS_KEYS.convSidebarProjectArchivedExpanded, [...next]);
            return next;
        });
    }, []);

    const toggleGlobalArchivedExpanded = useCallback(() => {
        setGlobalArchivedExpanded((prev) => {
            const next = !prev;
            lsSetJSON(LS_KEYS.convSidebarGlobalArchivedExpanded, next);
            return next;
        });
    }, []);

    useEffect(() => {
        if (!archiveSupported || !open) {
            setArchivedViewOpen(false);
        }
    }, [archiveSupported, open]);

    useEffect(() => {
        setArchivedViewOpen(false);
    }, [session?.user_id, base]);

    /** 项目内活跃对话 = effectiveHistory 未归档且归属项目者按 flowtask_project_id 分桶（对齐 Web buildSidebarRows）。 */
    const { convsByProject, archivedConvsByProject } = useMemo(() => {
        const activeMap = new Map();
        const archivedMap = new Map();
        const seenByProject = new Map();
        for (const c of effectiveHistory) {
            const pid = normAssignId(c?.flowtask_project_id);
            const cid = normalizeConversationId(c?.id);
            if (!pid || !cid) continue;
            let seen = seenByProject.get(pid);
            if (!seen) {
                seen = new Set();
                seenByProject.set(pid, seen);
            }
            if (seen.has(cid)) continue;
            seen.add(cid);
            const targetMap = isConvArchived(c) ? archivedMap : activeMap;
            if (!targetMap.has(pid)) targetMap.set(pid, []);
            targetMap.get(pid).push(c);
        }
        return { convsByProject: activeMap, archivedConvsByProject: archivedMap };
    }, [effectiveHistory, isConvArchived]);

    /** pid → { folders: [{ folder, convs }], unfoldered: [conv], archived: [conv] }：项目展开后的二级文件夹与已归档分组。 */
    const projectTree = useMemo(() => {
        const out = new Map();
        for (const p of projects) {
            const pid = String(p.id);
            const convs = convsByProject.get(pid) || [];
            const archived = archivedConvsByProject.get(pid) || [];
            const folders = foldersByProject[pid]?.folders || [];
            const knownFids = new Set(folders.map((f) => String(f.id)));
            const byFolder = new Map();
            const unfoldered = [];
            for (const c of convs) {
                const fid = normAssignId(c?.flowtask_folder_id);
                if (fid && knownFids.has(fid)) {
                    if (!byFolder.has(fid)) byFolder.set(fid, []);
                    byFolder.get(fid).push(c);
                } else {
                    unfoldered.push(c);
                }
            }
            out.set(pid, {
                folders: folders.map((f) => ({ folder: f, convs: byFolder.get(String(f.id)) || [] })),
                unfoldered,
                archived,
            });
        }
        return out;
    }, [projects, convsByProject, archivedConvsByProject, foldersByProject]);

    const clearDragExpandTimer = useCallback(() => {
        const cur = dragExpandTimerRef.current;
        if (cur.timerId != null) {
            clearTimeout(cur.timerId);
            cur.timerId = null;
        }
        cur.pid = null;
    }, []);

    const scheduleDragExpandProject = useCallback(
        (pid) => {
            const key = String(pid || '').trim();
            if (!key || expandedIds.has(key)) {
                clearDragExpandTimer();
                return;
            }
            const cur = dragExpandTimerRef.current;
            if (cur.pid === key && cur.timerId != null) return;
            clearDragExpandTimer();
            cur.pid = key;
            cur.timerId = setTimeout(() => {
                dragExpandTimerRef.current.timerId = null;
                dragExpandTimerRef.current.pid = null;
                ensureProjectExpanded(key);
            }, 450);
        },
        [expandedIds, clearDragExpandTimer, ensureProjectExpanded],
    );

    /** 原子设置对话「项目 + 文件夹」归属：POST /api/conversations/{cid}/placement（与 Web
     *  reassignConversationPlacement 同一后端接口；显式 null = 移出归属）。
     *  经 per-cid 串行合并队列（createPlacementCoordinator）执行：
     *  - 同一会话同一时刻最多 1 个在途请求，消除乱序覆盖；
     *  - 快速连拖时按用户最后意图合并排队并即时乐观预览；
     *  - 失败严格回滚至上次服务端已确认基线（绝不回滚到已失败的中间态，绝不删除对话）。 */
    const reassignConversationPlacement = useCallback(
        (rawCid, rawPid, rawFid, { refDescriptor = null } = {}) => {
            const cid = normalizeConversationId(rawCid);
            if (!base || !cid) return;
            const rawInHistory = sortedHistory.find((c) => normalizeConversationId(c?.id) === cid);
            const curInTabs = !rawInHistory
                ? (conversationList || []).find((c) => normalizeConversationId(c?.id) === cid)
                : null;
            const fallbackConv = !rawInHistory
                ? (curInTabs || {
                    id: cid,
                    title: String(refDescriptor?.title || '新对话'),
                    updated_at: new Date().toISOString(),
                    encrypted: Boolean(refDescriptor?.encrypted),
                    flowtask_project_id: null,
                    flowtask_folder_id: null,
                })
                : null;
            const requestHeaders = {
                ...buildAuthHeaders(session),
                'Content-Type': 'application/json',
            };
            placementCoordinatorRef.current?.enqueue({
                accountKey: placementAccountKeyRef.current,
                cid,
                pid: rawPid,
                fid: rawFid,
                serverPid: rawInHistory ? rawInHistory.flowtask_project_id : null,
                serverFid: rawInHistory ? rawInHistory.flowtask_folder_id : null,
                inHistory: Boolean(rawInHistory),
                fallbackConv,
                requestContext: {
                    base,
                    headers: requestHeaders,
                },
            });
        },
        [base, session, sortedHistory, conversationList],
    );

    useEffect(() => {
        let releaseEscClaim = null;
        const syncEscClaim = (snap) => {
            const active = Boolean(
                open &&
                snap &&
                !snap.settled &&
                !snap.cancelled &&
                snap.sourceKind === 'conversation',
            );
            if (active && !releaseEscClaim) {
                releaseEscClaim = acquireEscClaim({
                    onEscape: () => {
                        const cur = tabDragSession.getSnapshot();
                        if (cur && !cur.settled && !cur.cancelled && cur.sourceKind === 'conversation') {
                            tabDragSession.cancelSession(cur.id);
                        }
                    },
                });
            } else if (!active && releaseEscClaim) {
                const fn = releaseEscClaim;
                releaseEscClaim = null;
                fn();
            }
        };
        syncEscClaim(tabDragSession.getSnapshot());
        const unsub = tabDragSession.subscribe((snap) => {
            syncEscClaim(snap);
            if (!snap) {
                clearDragExpandTimer();
                setDropTarget(null);
            }
        });
        return () => {
            unsub();
            if (releaseEscClaim) {
                releaseEscClaim();
                releaseEscClaim = null;
            }
            clearDragExpandTimer();
            if (dragTabSessionIdRef.current != null) {
                tabDragSession.endSession(dragTabSessionIdRef.current);
                dragTabSessionIdRef.current = null;
            }
        };
    }, [open, clearDragExpandTimer]);

    // ---- 会话拖拽：同时支持侧栏内部对话与顶部对话 tab 落项目/文件夹/近期（move），以及拖入 composer 引用（copy）----
    const hasIncomingConversationDrag = useCallback((e) => {
        if (dragConvIdRef.current) return true;
        const snap = tabDragSession.getSnapshot();
        if (
            snap &&
            !snap.settled &&
            !snap.cancelled &&
            snap.sourceKind === 'conversation' &&
            Boolean(normalizeConversationId(snap.dragItemId || snap.refDescriptor?.conversationId))
        ) {
            return true;
        }
        try {
            const types = e?.dataTransfer?.types;
            if (types && typeof types[Symbol.iterator] === 'function') {
                for (const t of types) {
                    if (t === 'application/x-flops-conversation-id' || t === TAB_DRAG_MIMES.CONVERSATION) {
                        return true;
                    }
                }
            }
        } catch { /* ignore */ }
        return false;
    }, []);

    /** 当外部顶部对话 tab 拖入侧栏落点时，清除顶部 tab 栏的重排白线，避免释放或取消时误触重排 */
    const suppressTopTabReorderIndicator = useCallback(() => {
        const snap = tabDragSession.getSnapshot();
        if (
            snap &&
            !snap.settled &&
            !snap.cancelled &&
            snap.sourceKind === 'conversation' &&
            snap.id !== dragTabSessionIdRef.current &&
            snap.lastValidReorder != null
        ) {
            tabDragSession.setReorderTarget(snap.id, null);
        }
    }, []);

    const handleConvDragStart = useCallback((e, conv) => {
        const refDescriptor = buildSidebarConversationDragDescriptor(conv);
        if (!refDescriptor) {
            e?.preventDefault?.();
            return;
        }
        const cid = refDescriptor.conversationId;
        dragConvIdRef.current = cid;
        try {
            e.dataTransfer.effectAllowed = 'copyMove';
            e.dataTransfer.setData('application/x-flops-conversation-id', cid);
            e.dataTransfer.setData(TAB_DRAG_MIMES.CONVERSATION, cid);
            e.dataTransfer.setData('text/plain', cid);
        } catch { /* ignore */ }
        const sessionId = tabDragSession.startSession({
            sourceKind: 'conversation',
            mime: TAB_DRAG_MIMES.CONVERSATION,
            dragItemId: cid,
            refDescriptor,
            onEnd: () => {
                if (dragTabSessionIdRef.current === sessionId) {
                    dragTabSessionIdRef.current = null;
                }
                dragConvIdRef.current = null;
                clearDragExpandTimer();
                setDropTarget(null);
            },
        });
        dragTabSessionIdRef.current = sessionId;
    }, [clearDragExpandTimer]);

    const handleConvDragEnd = useCallback(() => {
        clearDragExpandTimer();
        const sessionId = dragTabSessionIdRef.current;
        if (sessionId != null) {
            tabDragSession.endSession(sessionId);
        } else {
            dragConvIdRef.current = null;
            setDropTarget(null);
        }
    }, [clearDragExpandTimer]);

    /** drop 阶段读 dataTransfer / ref / 共享 tabDragSession，并原子结束拖拽会话（防止触发顶部 tab 重排） */
    const takeDroppedConversation = useCallback((e) => {
        clearDragExpandTimer();
        const snap = tabDragSession.getSnapshot();
        const activeTabSnap =
            snap && !snap.settled && !snap.cancelled && snap.sourceKind === 'conversation'
                ? snap
                : null;
        let cid = null;
        try {
            cid =
                e.dataTransfer?.getData('application/x-flops-conversation-id') ||
                e.dataTransfer?.getData(TAB_DRAG_MIMES.CONVERSATION) ||
                null;
        } catch { /* ignore */ }
        cid = cid || dragConvIdRef.current || activeTabSnap?.dragItemId || activeTabSnap?.refDescriptor?.conversationId || null;
        const refDescriptor = activeTabSnap?.refDescriptor || null;

        const ownSessionId = dragTabSessionIdRef.current;
        if (ownSessionId != null) {
            tabDragSession.endSession(ownSessionId);
        } else if (activeTabSnap != null) {
            tabDragSession.endSession(activeTabSnap.id);
        } else {
            dragConvIdRef.current = null;
            setDropTarget(null);
        }
        return {
            cid: normalizeConversationId(cid) || null,
            refDescriptor,
        };
    }, [clearDragExpandTimer]);

    const handleFolderDragOver = useCallback((e, fid) => {
        if (!hasIncomingConversationDrag(e)) return;
        e.preventDefault();
        e.stopPropagation();
        try { e.dataTransfer.dropEffect = 'move'; } catch { /* ignore */ }
        suppressTopTabReorderIndicator();
        clearDragExpandTimer();
        const key = `folder:${fid}`;
        setDropTarget((prev) => (prev === key ? prev : key));
    }, [hasIncomingConversationDrag, suppressTopTabReorderIndicator, clearDragExpandTimer]);

    const handleFolderDragLeave = useCallback((e, fid) => {
        if (e?.relatedTarget && e.currentTarget?.contains?.(e.relatedTarget)) return;
        const key = `folder:${fid}`;
        setDropTarget((prev) => (prev === key ? null : prev));
    }, []);

    const handleFolderDrop = useCallback(
        (e, pid, fid) => {
            if (!hasIncomingConversationDrag(e)) return;
            e.preventDefault();
            e.stopPropagation();
            const { cid, refDescriptor } = takeDroppedConversation(e);
            if (cid) void reassignConversationPlacement(cid, pid, fid, { refDescriptor });
        },
        [hasIncomingConversationDrag, takeDroppedConversation, reassignConversationPlacement],
    );

    // 项目行也是 drop target：落下 = 归入该项目、不进任何文件夹（fid 显式 null；
    // 悬停折叠项目 ~450ms 自动展开以便直接拖入其嵌套文件夹）
    const handleProjectDragOver = useCallback((e, pid) => {
        if (!hasIncomingConversationDrag(e)) return;
        e.preventDefault();
        e.stopPropagation();
        try { e.dataTransfer.dropEffect = 'move'; } catch { /* ignore */ }
        suppressTopTabReorderIndicator();
        scheduleDragExpandProject(pid);
        const key = `project:${pid}`;
        setDropTarget((prev) => (prev === key ? prev : key));
    }, [hasIncomingConversationDrag, suppressTopTabReorderIndicator, scheduleDragExpandProject]);

    const handleProjectDragLeave = useCallback((e, pid) => {
        if (e?.relatedTarget && e.currentTarget?.contains?.(e.relatedTarget)) return;
        if (dragExpandTimerRef.current.pid === String(pid)) {
            clearDragExpandTimer();
        }
        const key = `project:${pid}`;
        setDropTarget((prev) => (prev === key ? null : prev));
    }, [clearDragExpandTimer]);

    const handleProjectDrop = useCallback(
        (e, pid) => {
            if (!hasIncomingConversationDrag(e)) return;
            e.preventDefault();
            e.stopPropagation();
            const { cid, refDescriptor } = takeDroppedConversation(e);
            if (cid) void reassignConversationPlacement(cid, pid, null, { refDescriptor });
        },
        [hasIncomingConversationDrag, takeDroppedConversation, reassignConversationPlacement],
    );

    // 「近期对话」整个 section 作为 drop target：落下 = 移出项目/文件夹归属（placement 双 null）
    const handleRecentDragOver = useCallback((e) => {
        if (!hasIncomingConversationDrag(e)) return;
        e.preventDefault();
        e.stopPropagation();
        try { e.dataTransfer.dropEffect = 'move'; } catch { /* ignore */ }
        suppressTopTabReorderIndicator();
        clearDragExpandTimer();
        setDropTarget((prev) => (prev === 'recent' ? prev : 'recent'));
    }, [hasIncomingConversationDrag, suppressTopTabReorderIndicator, clearDragExpandTimer]);

    const handleRecentDragLeave = useCallback((e) => {
        if (e?.relatedTarget && e.currentTarget?.contains?.(e.relatedTarget)) return;
        setDropTarget((prev) => (prev === 'recent' ? null : prev));
    }, []);

    const handleRecentDrop = useCallback(
        (e) => {
            if (!hasIncomingConversationDrag(e)) return;
            e.preventDefault();
            e.stopPropagation();
            const { cid, refDescriptor } = takeDroppedConversation(e);
            if (cid) void reassignConversationPlacement(cid, null, null, { refDescriptor });
        },
        [hasIncomingConversationDrag, takeDroppedConversation, reassignConversationPlacement],
    );

    const allArchivedHistory = useMemo(
        () => effectiveHistory.filter((c) => isConvArchived(c)),
        [effectiveHistory, isConvArchived],
    );

    const activeHistory = useMemo(
        () => effectiveHistory.filter((c) => !isConvArchived(c)),
        [effectiveHistory, isConvArchived],
    );

    const { searchResults, archivedSearchResults } = useMemo(() => {
        const q = query.trim().toLowerCase();
        if (!q) return { searchResults: [], archivedSearchResults: [] };
        const matches = (c) => {
            const label = String(c.title || '新对话').toLowerCase();
            return label.includes(q) || String(c.id).toLowerCase().includes(q);
        };
        if (archivedViewOpen) {
            return {
                searchResults: allArchivedHistory.filter(matches),
                archivedSearchResults: [],
            };
        }
        return {
            searchResults: activeHistory.filter(matches),
            archivedSearchResults: allArchivedHistory.filter(matches),
        };
    }, [query, activeHistory, allArchivedHistory, archivedViewOpen]);

    const searching = Boolean(query.trim());

    const handleSelectRecentFilter = useCallback(
        (mode) => {
            const next = normalizeRecentFilter(mode);
            recentFilterSelectionSeqRef.current += 1;
            recentFilterHydratedIdentityRef.current = sessionPrefIdentity;
            setRecentFilter(next);
            setRecentFilterHydrating(false);
            setDisplayCount(30);
            if (!hasLayoutPrefSource) return;
            recentFilterPendingSavesRef.current += 1;
            void saveRecentFilterPreference(next, {
                coreApi,
                sessionBase: base,
                buildAuthHeaders,
            })
                .then((res) => {
                    if (!res.ok) {
                        console.warn('[conv-sidebar] save recent filter preference failed:', res.error);
                    }
                })
                .finally(() => {
                    recentFilterPendingSavesRef.current = Math.max(0, recentFilterPendingSavesRef.current - 1);
                });
        },
        [hasLayoutPrefSource, sessionPrefIdentity, coreApi, base],
    );

    const handleRecentFilterKeyDown = useCallback(
        (e) => {
            if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
                e.preventDefault();
                e.stopPropagation();
                let next;
                if (recentFilter === null) {
                    next = e.key === 'ArrowLeft' ? RECENT_FILTER_ALL : RECENT_FILTER_NON_PROJECT;
                } else {
                    next = recentFilter === RECENT_FILTER_ALL
                        ? RECENT_FILTER_NON_PROJECT
                        : RECENT_FILTER_ALL;
                }
                handleSelectRecentFilter(next);
                const targetRef = next === RECENT_FILTER_ALL
                    ? recentFilterAllRef
                    : recentFilterNonProjectRef;
                targetRef.current?.focus();
            } else if (e.key === 'Home') {
                e.preventDefault();
                e.stopPropagation();
                handleSelectRecentFilter(RECENT_FILTER_ALL);
                recentFilterAllRef.current?.focus();
            } else if (e.key === 'End') {
                e.preventDefault();
                e.stopPropagation();
                handleSelectRecentFilter(RECENT_FILTER_NON_PROJECT);
                recentFilterNonProjectRef.current?.focus();
            }
        },
        [recentFilter, handleSelectRecentFilter],
    );

    const handleCreateProjectConversation = useCallback(
        async (project) => {
            const pid = project?.id != null ? String(project.id).trim() : '';
            if (!pid || creatingProjectIdRef.current) return;
            const acctKey = sidebarAccountKeyRef.current;
            creatingProjectIdRef.current = pid;
            setCreatingProjectId(pid);
            setProjectActionError(null, acctKey);
            try {
                if (typeof onCreateProjectConversation === 'function') {
                    const res = await onCreateProjectConversation(project);
                    if (res && res.ok === false && res.error) {
                        setProjectActionError(res.error, acctKey);
                    }
                    return;
                }
                const res = await createProjectConversation({
                    coreApi,
                    projectId: pid,
                    sessionBase: base,
                    buildAuthHeaders: () => buildAuthHeaders(session),
                    resolveAgentId: resolveNewConversationAgentId,
                    onOpenConversation,
                });
                if (!res.ok) {
                    setProjectActionError(res.error || '新建对话失败', acctKey);
                    return;
                }
                if (res.bindError) {
                    console.warn(
                        '[conv-sidebar] bind flowtask_project_id failed:',
                        res.bindError?.message || res.bindError,
                    );
                }
            } catch (e) {
                setProjectActionError(`新建对话失败：${e?.message || e}`, acctKey);
            } finally {
                creatingProjectIdRef.current = null;
                setCreatingProjectId(null);
            }
        },
        [onCreateProjectConversation, coreApi, base, session, onOpenConversation, setProjectActionError],
    );

    /** 「近期对话」筛选后的有效列表（已过滤已归档，基于 activeHistory，拖拽变更归属时立即生效） */
    const recentHistory = useMemo(
        () => (recentFilter === null ? [] : filterRecentConversations(activeHistory, recentFilter)),
        [activeHistory, recentFilter],
    );

    /** 近期区下方「已归档」折叠区：非项目模式下展示未归项目的已归档对话（对齐 Web），全部模式下展示全部已归档对话 */
    const globalArchivedHistory = useMemo(() => {
        if (recentFilter === RECENT_FILTER_ALL) return allArchivedHistory;
        return allArchivedHistory.filter((c) => !normAssignId(c?.flowtask_project_id));
    }, [allArchivedHistory, recentFilter]);

    /** 「近期对话」当前可见的切片（无限滚动）；搜索态不限制 */
    const visibleHistory = useMemo(
        () => paginateRecentConversations(recentHistory, displayCount),
        [recentHistory, displayCount],
    );

    /** 滚到底（距底 < 100px）继续加载 30 条；无更多则停；同时 JS 驱动滚动条渐隐 */
    const handleBodyScroll = useCallback(
        (e) => {
            const st = e.currentTarget.scrollTop;
            if (st > 0) showScrollbarNow(); else startFadeOut();
            if (searching) return;
            if (displayCount >= recentHistory.length) return;
            const el = e.currentTarget;
            if (st + el.clientHeight >= el.scrollHeight - 100) {
                setDisplayCount((c) => c + 30);
            }
        },
        [searching, displayCount, recentHistory.length, showScrollbarNow, startFadeOut],
    );

    const handleBodyMouseEnter = useCallback(() => {
        const el = bodyRef.current;
        if (el && el.scrollTop > 0) showScrollbarNow();
    }, [showScrollbarNow]);
    const handleBodyMouseLeave = useCallback(() => startFadeOut(), [startFadeOut]);

    /** 已打开对话 id 集合（用于「已打开非当前」小圆点） */
    const openedIds = useMemo(
        () => new Set((conversationList || []).map((c) => String(c.id))),
        [conversationList],
    );
    const activeId = conversationId == null ? null : String(conversationId);
    /** 处于项目/Docs 工作区时对话面板隐藏且服务端暂缓自动清未读；非工作区时与顶部 tab 活动会话语义完全一致。 */
    const effectiveActiveConversationId = selectedProjectId || docsActive ? '' : (activeId || '');
    const statusContext = useMemo(
        () => ({
            panelAwaitingUserById,
            panelStreamingById,
            panelRunningTasksById,
            panelUnreadById,
            manualUnreadHoldById,
            audibleConversations,
            activeConversationId: effectiveActiveConversationId,
        }),
        [
            panelAwaitingUserById,
            panelStreamingById,
            panelRunningTasksById,
            panelUnreadById,
            manualUnreadHoldById,
            audibleConversations,
            effectiveActiveConversationId,
        ],
    );

    /** 折叠项目的对话状态汇总（含项目下文件夹与未分组全部层级，按对话 ID 去重；展开项不汇总）。 */
    const collapsedProjectStatusByPid = useMemo(() => {
        const out = new Map();
        for (const p of sortedProjects) {
            const pid = String(p.id);
            if (expandedIds.has(pid)) continue;
            const convs = convsByProject.get(pid) || [];
            out.set(
                pid,
                summarizeProjectConversationStatuses(convs, statusContext, {
                    complete: historyComplete,
                }),
            );
        }
        return out;
    }, [sortedProjects, expandedIds, convsByProject, statusContext, historyComplete]);

    /** 键盘导航的「可高亮项」扁平列表，顺序严格对齐渲染顺序：
     *    搜索态 → 筛选结果对话；
     *    默认态 → 每个项目行，其后紧跟（若已展开）文件夹行 +（若文件夹已展开）夹内对话，
     *    再是该项目「未分组」对话，最后是「近期对话」可见切片。
     *  每项一个带区段前缀的稳定 key（同一对话可同时出现在项目内/近期，前缀避免撞 key），
     *  渲染时各行用 `highlightKey === 自身key` 自判高亮；Enter 据 kind 分派。 */
    const navItems = useMemo(() => {
        if (archivedViewOpen) {
            const list = searching ? searchResults : allArchivedHistory;
            return list.map((c) => ({ key: `av:${c.id}`, kind: 'conv', conv: c }));
        }
        if (searching) {
            return [
                ...searchResults.map((c) => ({ key: `s:${c.id}`, kind: 'conv', conv: c })),
                ...archivedSearchResults.map((c) => ({ key: `sa:${c.id}`, kind: 'conv', conv: c })),
            ];
        }
        const items = [{ key: 'docs', kind: 'docs' }];
        for (const p of sortedProjects) {
            const pid = String(p.id);
            items.push({ key: `p:${pid}`, kind: 'project', pid });
            if (expandedIds.has(pid)) {
                const tree = projectTree.get(pid);
                for (const { folder, convs } of (tree?.folders || [])) {
                    const fid = String(folder.id);
                    items.push({ key: `f:${pid}:${fid}`, kind: 'folder', pid, fid });
                    if (expandedFolderIds.has(fid)) {
                        for (const c of convs) {
                            items.push({ key: `fc:${fid}:${c.id}`, kind: 'conv', conv: c });
                        }
                    }
                }
                for (const c of (tree?.unfoldered || [])) {
                    items.push({ key: `c:${pid}:${c.id}`, kind: 'conv', conv: c });
                }
                const projArchived = tree?.archived || [];
                if (projArchived.length > 0) {
                    items.push({ key: `pat:${pid}`, kind: 'project-archived-toggle', pid });
                    if (projectArchivedExpandedIds.has(pid)) {
                        for (const c of projArchived) {
                            items.push({ key: `pa:${pid}:${c.id}`, kind: 'conv', conv: c });
                        }
                    }
                }
            }
        }
        for (const c of visibleHistory) {
            items.push({ key: `r:${c.id}`, kind: 'conv', conv: c });
        }
        if (globalArchivedHistory.length > 0) {
            items.push({ key: 'gat', kind: 'global-archived-toggle' });
            if (globalArchivedExpanded) {
                for (const c of globalArchivedHistory) {
                    items.push({ key: `ga:${c.id}`, kind: 'conv', conv: c });
                }
            }
        }
        return items;
    }, [
        archivedViewOpen,
        searching,
        searchResults,
        archivedSearchResults,
        allArchivedHistory,
        sortedProjects,
        expandedIds,
        expandedFolderIds,
        projectArchivedExpandedIds,
        globalArchivedExpanded,
        globalArchivedHistory,
        projectTree,
        visibleHistory,
    ]);
    // 注意：navItems 默认态首项恒为 Docs 入口（kind:'docs'），故箭头键第 0 项即 Docs

    /** 当前高亮项的 key（-1 → null），下发给各行自判高亮 */
    const highlightedItem = highlightIndex >= 0 ? (navItems[highlightIndex] ?? null) : null;
    const highlightKey = highlightedItem?.key ?? null;
    highlightedKeyRef.current = highlightKey;

    const highlightedProject = useMemo(() => {
        if (!open || searching || highlightedItem?.kind !== 'project') return null;
        return projects.find((pp) => String(pp.id) === String(highlightedItem.pid)) || null;
    }, [open, searching, highlightedItem, projects]);

    const projectShortcutCtxRef = useRef(null);
    projectShortcutCtxRef.current = {
        open,
        searching,
        highlightedProject,
        hasModalOpen: deleteTarget !== null || createFolderTarget !== null,
        onCreateChat: handleCreateProjectConversation,
        onOpenCreateFolder: (proj) => {
            if (!proj || proj.id == null) return;
            setCreateFolderTarget({ id: String(proj.id), name: proj.name || '(未命名项目)' });
        },
    };

    useEffect(() => {
        onHighlightedProjectChange?.(Boolean(highlightedProject) && deleteTarget === null && createFolderTarget === null);
        return () => {
            onHighlightedProjectChange?.(false);
        };
    }, [highlightedProject, deleteTarget, createFolderTarget, onHighlightedProjectChange]);

    // 侧边栏打开且键盘高亮项目行时，上下文优先接管：
    //   Mac: Command + Equal（物理键）新建该项目对话；Command + Shift + Equal 新建该项目文件夹
    //   Windows: Control + Equal / Control + Shift + Equal
    // 挂在常驻 capture 监听上确保优先于 ChatConversationPanel 的 Cmd+Shift+Equal 协同编辑器折叠；
    // 非「侧边栏打开且高亮项目」或聚焦输入/弹窗/IME 时一律不拦截，保持原有快捷键行为。
    useEffect(() => {
        const onCaptureKeyDown = (e) => {
            const ctx = projectShortcutCtxRef.current;
            if (!ctx || !ctx.open || ctx.searching || !ctx.highlightedProject || ctx.hasModalOpen) return;
            if (hasVisibleAriaModal() || isEscClaimActive()) return;
            const target = e.target;
            if (
                target === searchInputRef.current ||
                (typeof Element !== 'undefined' &&
                    target instanceof Element &&
                    Boolean(target.closest('input,textarea,select,[contenteditable]:not([contenteditable="false"]),.cm-editor,.xterm')))
            ) {
                return;
            }
            const now = () => (typeof performance !== 'undefined' && performance.now()) || Date.now();
            const matched = matchSidebarProjectEqualShortcut(e, {
                mac: isMac(),
                composing: composingRef.current,
                compositionEndedAt: compositionEndedAtRef.current,
                now,
            });
            if (!matched) return;
            e.preventDefault();
            e.stopPropagation();
            e.stopImmediatePropagation?.();
            if (matched === 'new-folder') {
                ctx.onOpenCreateFolder(ctx.highlightedProject);
            } else {
                void ctx.onCreateChat(ctx.highlightedProject);
            }
        };
        window.addEventListener('keydown', onCaptureKeyDown, true);
        return () => window.removeEventListener('keydown', onCaptureKeyDown, true);
    }, []);

    // 列表内容/搜索词/异步刷新变化时统一校准高亮：
    // · 搜索态有结果自动选中第 0 项（异步补齐且原高亮项仍在时保住该项，空结果复位 -1）
    // · 默认态清空搜索或关闭侧栏复位 -1，列表缩短时夹回末项
    useEffect(() => {
        const queryChanged = prevQueryRef.current !== query;
        prevQueryRef.current = query;
        if (!open) {
            setHighlightIndex(-1);
            highlightedKeyRef.current = null;
            return;
        }
        setHighlightIndex((prevIndex) => {
            const next = resolveSidebarHighlightIndex({
                searching,
                navItems,
                prevIndex,
                prevKey: highlightedKeyRef.current,
                queryChanged,
            });
            highlightedKeyRef.current = next >= 0 ? (navItems[next]?.key ?? null) : null;
            return next;
        });
    }, [query, open, searching, navItems]);

    // 高亮项滚入可视区（鼠标 hover 不会改 highlightIndex，故这里只为键盘移动服务）
    useEffect(() => {
        if (highlightIndex < 0) return;
        bodyRef.current
            ?.querySelector('[data-kb-highlight]')
            ?.scrollIntoView({ block: 'nearest' });
    }, [highlightIndex]);

    const openConv = useCallback(
        (conv) => {
            onOpenConversation?.(String(conv.id), {
                title: conv.title || '新对话',
                updated_at: conv.updated_at || '',
                encrypted: conv.encrypted,
            });
        },
        [onOpenConversation],
    );

    /** 高亮项的「选中」动作：项目行 → 进入工作区；文件夹行 → 展开/折叠；对话行 → 打开 */
    const activateItem = useCallback(
        (item) => {
            if (!item) return;
            if (item.kind === 'docs') {
                onSelectDocs?.();
            }
            else if (item.kind === 'project') {
                const proj = projects.find((pp) => String(pp.id) === String(item.pid));
                if (proj) onSelectProject(proj);
            }
            else if (item.kind === 'folder') {
                toggleFolder(item.fid);
            }
            else if (item.kind === 'project-archived-toggle') {
                toggleProjectArchivedExpanded(item.pid);
            }
            else if (item.kind === 'global-archived-toggle') {
                toggleGlobalArchivedExpanded();
            }
            else openConv(item.conv);
        },
        [onSelectDocs, onSelectProject, openConv, projects, toggleFolder, toggleProjectArchivedExpanded, toggleGlobalArchivedExpanded],
    );

    const focusSearch = useCallback(() => {
        const el = searchInputRef.current;
        if (el) { el.focus(); el.select?.(); }
    }, []);

    /** 整个抽屉内的键盘导航：事件冒泡到 inner 统一处理，焦点在搜索框 / body 区域间切换。
     *  搜索态有结果时首项自动高亮，Enter 直接跳转，↓/↑ 与 Tab/Shift+Tab 从首项切换且焦点留在搜索框便于继续编辑；
     *  默认态 ↓/Tab 首次从搜索框进入列表第 0 项（焦点交给 body），↑/Shift+Tab 到顶回搜索框；
     *  弹窗、IME 合成期间、带修饰键的 Tab（如 Option+Tab）及按钮/单选等明确子控件一律保留原生行为。 */
    const handleKeyDown = useCallback(
        (e) => {
            if (
                e.key !== 'ArrowDown' &&
                e.key !== 'ArrowUp' &&
                e.key !== 'ArrowRight' &&
                e.key !== 'ArrowLeft' &&
                e.key !== ' ' &&
                e.key !== 'Enter' &&
                e.key !== 'Escape' &&
                e.key !== 'Tab'
            ) return;
            const now = () => (typeof performance !== 'undefined' && performance.now()) || Date.now();
            if (isImeKeyEvent(e, {
                composing: composingRef.current,
                compositionEndedAt: compositionEndedAtRef.current,
                now,
            })) {
                const native = e.nativeEvent || e;
                if (e.key === 'Enter' && !composingRef.current && !e.isComposing && !native.isComposing && native.keyCode !== 229) {
                    compositionEndedAtRef.current = 0;
                    e.preventDefault();
                }
                return;
            }

            const isControlTarget =
                typeof Element !== 'undefined' &&
                e.target instanceof Element &&
                e.target !== bodyRef.current &&
                e.target !== searchInputRef.current &&
                Boolean(e.target.closest('button, a, input, select, textarea, [role="radio"], [contenteditable]:not([contenteditable="false"])'));

            if (e.key === 'ArrowRight' || e.key === 'ArrowLeft' || e.key === ' ') {
                if (searching || isControlTarget || e.target !== bodyRef.current) return;
                if (highlightIndex < 0 || highlightIndex >= navItems.length) return;
                const item = navItems[highlightIndex];
                if (!item || (item.kind !== 'project' && item.kind !== 'folder')) return;
                if (keyNavTimerRef.current) clearTimeout(keyNavTimerRef.current);
                keyNavTimerRef.current = setTimeout(() => { keyNavTimerRef.current = null; }, 500);
                if (item.kind === 'project') {
                    const isExp = expandedIds.has(item.pid);
                    if (e.key === ' ' || (e.key === 'ArrowRight' && !isExp) || (e.key === 'ArrowLeft' && isExp)) {
                        e.preventDefault();
                        toggleProject(item.pid);
                    }
                } else {
                    const isExp = expandedFolderIds.has(item.fid);
                    if (e.key === ' ' || (e.key === 'ArrowRight' && !isExp) || (e.key === 'ArrowLeft' && isExp)) {
                        e.preventDefault();
                        toggleFolder(item.fid);
                    }
                }
                return;
            }

            const stepKey = resolveSidebarStepKey(e);
            if (stepKey) {
                if (e.key === 'Tab') {
                    if (isControlTarget || deleteTarget !== null || createFolderTarget !== null || hasVisibleAriaModal() || isEscClaimActive()) {
                        return;
                    }
                }
                // 抑制后续鼠标移动 500ms——Mac 触控板在按键时可能产生微小光标移动触发 onMouseMove 清除高亮
                if (keyNavTimerRef.current) clearTimeout(keyNavTimerRef.current);
                keyNavTimerRef.current = setTimeout(() => { keyNavTimerRef.current = null; }, 500);

                const step = stepSidebarHighlightIndex({
                    key: stepKey,
                    searching,
                    navItems,
                    highlightIndex,
                });
                if (step.focusTarget === null) {
                    // Tab / Shift+Tab 在搜索框顶部或空结果时阻止浏览器焦点逃出侧边栏
                    if (e.key === 'Tab') e.preventDefault();
                    return;
                }
                e.preventDefault();
                if (step.focusTarget === 'body') bodyRef.current?.focus();
                else if (step.focusTarget === 'search') focusSearch();
                setHighlightIndex(step.index);
                highlightedKeyRef.current = step.index >= 0 ? (navItems[step.index]?.key ?? null) : null;
            } else if (e.key === 'Enter') {
                if (isControlTarget) return;
                if (keyNavTimerRef.current) clearTimeout(keyNavTimerRef.current);
                keyNavTimerRef.current = setTimeout(() => { keyNavTimerRef.current = null; }, 500);
                const targetIndex = highlightIndex >= 0
                    ? highlightIndex
                    : (searching && navItems.length > 0 ? 0 : -1);
                if (targetIndex >= 0 && targetIndex < navItems.length) {
                    e.preventDefault();
                    activateItem(navItems[targetIndex]);
                }
            } else if (e.key === 'Escape') {
                if (keyNavTimerRef.current) clearTimeout(keyNavTimerRef.current);
                keyNavTimerRef.current = setTimeout(() => { keyNavTimerRef.current = null; }, 500);
                if (searching) {
                    // 搜索态优先清空搜索词回到完整列表，避免留下词条却丢掉首项高亮
                    e.preventDefault();
                    e.stopPropagation();
                    setQuery('');
                    setHighlightIndex(-1);
                    highlightedKeyRef.current = null;
                    focusSearch();
                } else if (archivedViewOpen) {
                    e.preventDefault();
                    e.stopPropagation();
                    setArchivedViewOpen(false);
                    setHighlightIndex(-1);
                    highlightedKeyRef.current = null;
                    focusSearch();
                } else if (highlightIndex >= 0) {
                    // 优先退出键盘导航（吞掉事件，不让全局 Esc 顺手收起侧栏）
                    e.preventDefault();
                    e.stopPropagation();
                    setHighlightIndex(-1);
                    highlightedKeyRef.current = null;
                    focusSearch();
                }
            }
        },
        [
            searching,
            archivedViewOpen,
            navItems,
            highlightIndex,
            activateItem,
            focusSearch,
            deleteTarget,
            createFolderTarget,
            expandedIds,
            expandedFolderIds,
            toggleProject,
            toggleFolder,
        ],
    );

    // 鼠标一动交还控制权：默认态清掉键盘高亮；搜索态保持当前首项/选中项，避免微动打断 Enter 直达
    const clearHighlight = useCallback(() => {
        if (keyNavTimerRef.current || searching) return;
        setHighlightIndex((i) => (i === -1 ? i : -1));
    }, [searching]);

    // 侧栏根容器兜底拦截：外部对话 tab 拖入侧栏任意区域（含头部/搜索框/空白非落点区）时
    // 立即清除顶栏重排白线，且松手在非落点区时结束拖拽会话、阻止冒泡到 window 误触顶栏重排。
    const handleSidebarDragOver = useCallback((e) => {
        if (!hasIncomingConversationDrag(e)) return;
        suppressTopTabReorderIndicator();
        if (
            typeof Element !== 'undefined' &&
            e.target instanceof Element &&
            e.target.closest('.conv-sidebar-search-input')
        ) {
            e.preventDefault();
            try { e.dataTransfer.dropEffect = 'none'; } catch { /* ignore */ }
        }
    }, [hasIncomingConversationDrag, suppressTopTabReorderIndicator]);

    const handleSidebarDrop = useCallback((e) => {
        if (!hasIncomingConversationDrag(e)) return;
        e.preventDefault();
        e.stopPropagation();
        suppressTopTabReorderIndicator();
        clearDragExpandTimer();
        const snap = tabDragSession.getSnapshot();
        if (snap && !snap.settled && !snap.cancelled && snap.sourceKind === 'conversation') {
            tabDragSession.endSession(snap.id);
        }
        setDropTarget(null);
    }, [hasIncomingConversationDrag, suppressTopTabReorderIndicator, clearDragExpandTimer]);

    return (
        <>
        <aside
            ref={setAsideRef}
            className={`conv-sidebar${open ? ' is-open' : ''}`}
            aria-hidden={!open}
            inert={!open || undefined}
            onDragOver={handleSidebarDragOver}
            onDrop={handleSidebarDrop}
        >
            <div className="conv-sidebar-inner" onKeyDown={handleKeyDown}>
                <div className="conv-sidebar-head">
                    <label className="conv-sidebar-search">
                        <Search size={16} strokeWidth={2} aria-hidden className="conv-sidebar-search-icon" />
                        <input
                            ref={searchInputRef}
                            type="search"
                            className="conv-sidebar-search-input"
                            placeholder={archivedViewOpen ? '搜索已归档对话…' : '搜索对话…'}
                            value={query}
                            onChange={(e) => setQuery(e.target.value)}
                            onCompositionStart={() => {
                                composingRef.current = true;
                            }}
                            onCompositionEnd={() => {
                                composingRef.current = false;
                                compositionEndedAtRef.current =
                                    (typeof performance !== 'undefined' && performance.now()) || Date.now();
                            }}
                            autoComplete="off"
                            spellCheck={false}
                        />
                    </label>
                    {archiveSupported ? (
                        <button
                            type="button"
                            className={`conv-sidebar-head-btn${archivedViewOpen ? ' is-active' : ''}`}
                            onClick={() => {
                                setArchivedViewOpen((v) => {
                                    const next = !v;
                                    if (next) void onRefreshArchives?.();
                                    return next;
                                });
                            }}
                            aria-pressed={archivedViewOpen}
                            title={archivedViewOpen ? '返回全部对话' : `已归档的对话（${allArchivedHistory.length}）`}
                            aria-label={archivedViewOpen ? '返回全部对话' : '已归档的对话'}
                        >
                            <Archive size={16} strokeWidth={2} aria-hidden />
                        </button>
                    ) : null}
                    <button
                        type="button"
                        className="conv-sidebar-close"
                        onClick={() => onClose?.()}
                        title="收起"
                        aria-label="收起侧边栏"
                    >
                        <X size={18} strokeWidth={2.2} aria-hidden />
                    </button>
                </div>
                {archivedViewOpen ? (
                    <div className="conv-sidebar-archived-bar" role="toolbar" aria-label="已归档的对话">
                        <div className="conv-sidebar-archived-bar-main">
                            <Archive size={14} strokeWidth={2} aria-hidden />
                            <span>已归档</span>
                            <span className="conv-sidebar-archived-bar-count">· {allArchivedHistory.length}</span>
                        </div>
                        <button
                            type="button"
                            className="conv-sidebar-archived-bar-back"
                            onClick={() => setArchivedViewOpen(false)}
                            title="返回全部对话"
                            aria-label="返回全部对话"
                        >
                            <ArrowLeft size={14} strokeWidth={2} aria-hidden />
                            <span>返回</span>
                        </button>
                    </div>
                ) : null}

                <div
                    className="conv-sidebar-body"
                    ref={bodyRef}
                    tabIndex={-1}
                    onScroll={handleBodyScroll}
                    onMouseEnter={handleBodyMouseEnter}
                    onMouseLeave={handleBodyMouseLeave}
                    onMouseMove={clearHighlight}
                >
                    {archivedViewOpen ? (
                        (searching ? searchResults : allArchivedHistory).length === 0 ? (
                            <p className="conv-sidebar-empty">
                                {searching
                                    ? `已归档对话中没有与「${query.trim()}」匹配的项。`
                                    : '暂无已归档对话'}
                            </p>
                        ) : (
                            <ul className="conv-sidebar-list">
                                {(searching ? searchResults : allArchivedHistory).map((c) => {
                                    const rowStatus = resolveConversationStatus(c.id, statusContext);
                                    return (
                                        <li key={c.id}>
                                            <ConvRow
                                                conv={c}
                                                archived
                                                active={activeId === String(c.id)}
                                                opened={openedIds.has(String(c.id))}
                                                highlighted={highlightKey === `av:${c.id}`}
                                                query={searching ? query : ''}
                                                primaryStatus={rowStatus.primaryStatus}
                                                audible={rowStatus.audible}
                                                statusLabel={rowStatus.statusLabel}
                                                ariaDescription={rowStatus.ariaDescription}
                                                onOpen={onOpenConversation}
                                                onRename={onRenameConversation}
                                                onUnarchive={handleUnarchiveConv}
                                                archiveUnconfirmed={Boolean(unconfirmedArchiveIds?.has(String(c.id)))}
                                                onReconcileArchive={onCheckUnknownArchiveOp || onRefreshArchives}
                                                onDismissUnknownArchive={onDismissUnknownArchiveOp}
                                                onDelete={setDeleteTarget}
                                                onRetryDelete={onDeleteConversation}
                                            />
                                        </li>
                                    );
                                })}
                            </ul>
                        )
                    ) : searching ? (
                        searchResults.length === 0 && archivedSearchResults.length === 0 ? (
                            <p className="conv-sidebar-empty">没有与「{query.trim()}」匹配的对话。</p>
                        ) : (
                            <>
                                {searchResults.length > 0 ? (
                                    <ul className="conv-sidebar-list">
                                        {searchResults.map((c) => {
                                            const rowStatus = resolveConversationStatus(c.id, statusContext);
                                            return (
                                                <li key={c.id}>
                                                    <ConvRow
                                                        conv={c}
                                                        active={activeId === String(c.id)}
                                                        opened={openedIds.has(String(c.id))}
                                                        highlighted={highlightKey === `s:${c.id}`}
                                                        query={query}
                                                        primaryStatus={rowStatus.primaryStatus}
                                                        audible={rowStatus.audible}
                                                        statusLabel={rowStatus.statusLabel}
                                                        ariaDescription={rowStatus.ariaDescription}
                                                        onOpen={onOpenConversation}
                                                        onRename={onRenameConversation}
                                                        onArchive={handleArchiveConv}
                                                        archiveUnconfirmed={Boolean(unconfirmedArchiveIds?.has(String(c.id)))}
                                                        onReconcileArchive={onCheckUnknownArchiveOp || onRefreshArchives}
                                                onDismissUnknownArchive={onDismissUnknownArchiveOp}
                                                        onDelete={setDeleteTarget}
                                                onRetryDelete={onDeleteConversation}
                                                        onDragStart={handleConvDragStart}
                                                        onDragEnd={handleConvDragEnd}
                                                    />
                                                </li>
                                            );
                                        })}
                                    </ul>
                                ) : null}
                                {archivedSearchResults.length > 0 ? (
                                    <div className="conv-sidebar-section conv-sidebar-section--archived-hits">
                                        <div className="conv-sidebar-section-title">
                                            已归档 · {archivedSearchResults.length}
                                        </div>
                                        <ul className="conv-sidebar-list">
                                            {archivedSearchResults.map((c) => {
                                                const rowStatus = resolveConversationStatus(c.id, statusContext);
                                                return (
                                                    <li key={c.id}>
                                                        <ConvRow
                                                            conv={c}
                                                            archived
                                                            active={activeId === String(c.id)}
                                                            opened={openedIds.has(String(c.id))}
                                                            highlighted={highlightKey === `sa:${c.id}`}
                                                            query={query}
                                                            primaryStatus={rowStatus.primaryStatus}
                                                            audible={rowStatus.audible}
                                                            statusLabel={rowStatus.statusLabel}
                                                            ariaDescription={rowStatus.ariaDescription}
                                                            onOpen={onOpenConversation}
                                                            onRename={onRenameConversation}
                                                            onUnarchive={handleUnarchiveConv}
                                                            archiveUnconfirmed={Boolean(unconfirmedArchiveIds?.has(String(c.id)))}
                                                            onReconcileArchive={onCheckUnknownArchiveOp || onRefreshArchives}
                                                onDismissUnknownArchive={onDismissUnknownArchiveOp}
                                                            onDelete={setDeleteTarget}
                                                onRetryDelete={onDeleteConversation}
                                                        />
                                                    </li>
                                                );
                                            })}
                                        </ul>
                                    </div>
                                ) : null}
                            </>
                        )
                    ) : (
                        <>
                            <div className="conv-sidebar-section conv-sidebar-section--docs">
                                <ul className="conv-sidebar-list">
                                    <li>
                                        <div
                                            className={`conv-sidebar-project conv-sidebar-docs${docsActive ? ' is-current' : ''}`}
                                            title="Docs"
                                            data-kb-highlight={highlightKey === 'docs' ? '' : undefined}
                                        >
                                            <button
                                                type="button"
                                                className="conv-sidebar-project-main"
                                                onClick={() => onSelectDocs?.()}
                                                aria-current={docsActive || undefined}
                                            >
                                                <FileText
                                                    size={15}
                                                    strokeWidth={2}
                                                    aria-hidden
                                                    className="conv-sidebar-project-icon"
                                                />
                                                <span className="conv-sidebar-project-name">Docs</span>
                                            </button>
                                            {cmdBadgeVisible && docsCmdHint ? (
                                                <span className="conversation-tab-cmd-badge" data-docs-cmd-badge={docsCmdHint} aria-hidden="true">
                                                    {docsCmdHint}
                                                </span>
                                            ) : null}
                                        </div>
                                    </li>
                                </ul>
                            </div>

                            <div className="conv-sidebar-section">
                                <div className="conv-sidebar-section-title">项目</div>
                                {projectActionError ? (
                                    <p className="conv-sidebar-empty conv-sidebar-empty--error" role="alert">
                                        {projectActionError}
                                    </p>
                                ) : null}
                                {projectsError ? (
                                    <p className="conv-sidebar-empty" role="alert">{projectsError}</p>
                                ) : projectsLoading && sortedProjects.length === 0 ? (
                                    <p className="conv-sidebar-empty">正在加载项目…</p>
                                ) : sortedProjects.length === 0 ? (
                                    <p className="conv-sidebar-empty">暂无项目</p>
                                ) : (
                                    <ul className="conv-sidebar-list">
                                        {sortedProjects.map((p) => {
                                            const pid = String(p.id);
                                            const projectName = p.name || '(未命名项目)';
                                            const expanded = expandedIds.has(pid);
                                            const tree = projectTree.get(pid);
                                            const folderGroups = tree?.folders || [];
                                            const unfoldered = tree?.unfoldered || [];
                                            const projArchived = tree?.archived || [];
                                            const projArchivedOpen = projectArchivedExpandedIds.has(pid);
                                            // 项目活跃对话总数（含文件夹内 + 未分组，不含已归档），对齐 Web row.count=projUnarchived.length
                                            const projCount = convsByProject.get(pid)?.length || 0;
                                            const collapsedStatusSummary = !expanded
                                                ? collapsedProjectStatusByPid.get(pid)
                                                : null;
                                            const minimalStatus = buildCollapsedProjectMinimalSummary(collapsedStatusSummary);
                                            const summaryForMeta = collapsedStatusSummary ?? {
                                                complete: historyComplete,
                                                ariaSummary: '',
                                            };
                                            const projectMainAriaLabel = buildCollapsedProjectAriaLabel(
                                                projectName,
                                                projCount,
                                                summaryForMeta,
                                            );
                                            const projectRowTitle = buildProjectRowTooltip(
                                                projectName,
                                                projCount,
                                                summaryForMeta,
                                                { expanded },
                                            );
                                            const isCurrent = selectedProjectId != null && String(selectedProjectId) === pid;
                                            const isCreatingHere = creatingProjectId === pid;
                                            return (
                                                <li key={pid}>
                                                    <div
                                                        className={`conv-sidebar-project conv-sidebar-project--row${expanded ? ' is-expanded' : ''}${isCurrent ? ' is-current' : ''}${minimalStatus.hasStatus ? ' has-live-status' : ''}${dropTarget === `project:${pid}` ? ' is-drop-target' : ''}`}
                                                        data-project-id={pid}
                                                        data-project-count={projCount}
                                                        title={projectRowTitle}
                                                        data-kb-highlight={highlightKey === `p:${pid}` ? '' : undefined}
                                                        onClick={() => toggleProject(pid)}
                                                        onDragOver={(e) => handleProjectDragOver(e, pid)}
                                                        onDragLeave={(e) => handleProjectDragLeave(e, pid)}
                                                        onDrop={(e) => handleProjectDrop(e, pid)}
                                                    >
                                                        <button
                                                            type="button"
                                                            className="conv-sidebar-project-main"
                                                            onClick={(e) => {
                                                                e.stopPropagation();
                                                                toggleProject(pid);
                                                            }}
                                                            aria-expanded={expanded}
                                                            aria-current={isCurrent || undefined}
                                                            aria-label={projectMainAriaLabel}
                                                        >
                                                            <span className="conv-sidebar-project-chevron-slot" aria-hidden="true">
                                                                <ChevronRight
                                                                    size={14}
                                                                    strokeWidth={2}
                                                                    className="conv-sidebar-project-chevron"
                                                                />
                                                            </span>
                                                            <span className="conv-sidebar-project-name">
                                                                {projectName}
                                                            </span>
                                                            {minimalStatus.hasStatus ? (
                                                                <span
                                                                    className="conv-sidebar-project-statuses"
                                                                    aria-hidden="true"
                                                                >
                                                                    {minimalStatus.audible ? (
                                                                        <span
                                                                            className="conv-sidebar-project-status-primary is-audible"
                                                                            data-project-status="audible"
                                                                            data-project-status-count={minimalStatus.audible.count}
                                                                            title={minimalStatus.audible.description}
                                                                        >
                                                                            <span className="conv-sidebar-project-status-icon">
                                                                                {renderStatusGlyph('audible', { audioSize: 12 })}
                                                                            </span>
                                                                            {minimalStatus.audible.showCount ? (
                                                                                <span className="conv-sidebar-project-status-count">
                                                                                    {minimalStatus.audible.count}
                                                                                </span>
                                                                            ) : null}
                                                                        </span>
                                                                    ) : null}
                                                                    {minimalStatus.primary ? (
                                                                        <span
                                                                            className={`conv-sidebar-project-status-primary is-${minimalStatus.primary.key}`}
                                                                            data-project-status={minimalStatus.primary.key}
                                                                            data-project-status-count={minimalStatus.primary.count}
                                                                            title={minimalStatus.primary.description}
                                                                        >
                                                                            <span className="conv-sidebar-project-status-icon">
                                                                                {renderStatusGlyph(minimalStatus.primary.key, { audioSize: 12, awaitingSize: 13 })}
                                                                            </span>
                                                                            {minimalStatus.primary.showCount ? (
                                                                                <span className="conv-sidebar-project-status-count">
                                                                                    {minimalStatus.primary.count}
                                                                                </span>
                                                                            ) : null}
                                                                        </span>
                                                                    ) : null}
                                                                    {minimalStatus.secondary.length > 0 ? (
                                                                        <span className="conv-sidebar-project-status-dots">
                                                                            {minimalStatus.secondary.map((item) => (
                                                                                <span
                                                                                    key={item.key}
                                                                                    className={`conv-sidebar-project-status-dot is-${item.key}`}
                                                                                    data-project-status={item.key}
                                                                                    data-project-status-count={item.count}
                                                                                    title={item.description}
                                                                                />
                                                                            ))}
                                                                        </span>
                                                                    ) : null}
                                                                </span>
                                                            ) : null}
                                                        </button>
                                                        <span className="conv-sidebar-project-actions">
                                                            <button
                                                                type="button"
                                                                className="conv-sidebar-item-action conv-sidebar-project-action"
                                                                onClick={(e) => {
                                                                    e.stopPropagation();
                                                                    setCreateFolderTarget({ id: pid, name: projectName });
                                                                }}
                                                                title={`在该项目下新建文件夹（选中项目时 ${sidebarProjectShortcutHint('new-folder', isMac())}）`}
                                                                aria-label={`在项目「${projectName}」下新建文件夹`}
                                                                aria-keyshortcuts={isMac() ? 'Meta+Shift+Equal' : 'Control+Shift+Equal'}
                                                            >
                                                                <FolderPlus size={14} strokeWidth={2} aria-hidden />
                                                            </button>
                                                            <button
                                                                type="button"
                                                                className="conv-sidebar-item-action conv-sidebar-project-action"
                                                                disabled={isCreatingHere}
                                                                onClick={(e) => {
                                                                    e.stopPropagation();
                                                                    void handleCreateProjectConversation(p);
                                                                }}
                                                                title={`在该项目下新建对话（选中项目时 ${sidebarProjectShortcutHint('new-chat', isMac())}）`}
                                                                aria-label={`在项目「${projectName}」下新建对话`}
                                                                aria-keyshortcuts={isMac() ? 'Meta+Equal' : 'Control+Equal'}
                                                            >
                                                                <MessageSquarePlus size={14} strokeWidth={2} aria-hidden />
                                                            </button>
                                                            <button
                                                                type="button"
                                                                className="conv-sidebar-item-action conv-sidebar-project-action"
                                                                onClick={(e) => {
                                                                    e.stopPropagation();
                                                                    onSelectProject?.(p);
                                                                }}
                                                                title="打开项目页面"
                                                                aria-label={`打开项目「${projectName}」页面`}
                                                            >
                                                                <ExternalLink size={13} strokeWidth={2} aria-hidden />
                                                            </button>
                                                        </span>
                                                    </div>
                                                    {expanded ? (
                                                        <div className="conv-sidebar-project-children">
                                                            {folderGroups.length === 0 && unfoldered.length === 0 && projArchived.length === 0 ? (
                                                                <p className="conv-sidebar-empty conv-sidebar-empty--sub">暂无对话</p>
                                                            ) : (
                                                                <ul className="conv-sidebar-list">
                                                                    {folderGroups.map(({ folder, convs }) => {
                                                                        const fid = String(folder.id);
                                                                        const folderName = folder.name || '(未命名)';
                                                                        const fExpanded = expandedFolderIds.has(fid);
                                                                        return (
                                                                            <li key={`f-${fid}`}>
                                                                                <div
                                                                                    className={`conv-sidebar-project conv-sidebar-folder${fExpanded ? ' is-expanded' : ''}${dropTarget === `folder:${fid}` ? ' is-drop-target' : ''}`}
                                                                                    data-project-id={pid}
                                                                                    data-folder-id={fid}
                                                                                    title={convs.length > 0 ? `${folderName} · 共 ${convs.length} 个对话` : folderName}
                                                                                    data-kb-highlight={highlightKey === `f:${pid}:${fid}` ? '' : undefined}
                                                                                    onDragOver={(e) => handleFolderDragOver(e, fid)}
                                                                                    onDragLeave={(e) => handleFolderDragLeave(e, fid)}
                                                                                    onDrop={(e) => handleFolderDrop(e, pid, fid)}
                                                                                >
                                                                                    <button
                                                                                        type="button"
                                                                                        className="conv-sidebar-project-main"
                                                                                        onClick={() => toggleFolder(fid)}
                                                                                        aria-expanded={fExpanded}
                                                                                        aria-label={convs.length > 0 ? `${folderName}，${convs.length} 个对话` : folderName}
                                                                                    >
                                                                                        <span className="conv-sidebar-folder-icon-slot" aria-hidden="true">
                                                                                            {fExpanded ? (
                                                                                                <FolderOpen
                                                                                                    size={14}
                                                                                                    strokeWidth={1.9}
                                                                                                    className="conv-sidebar-folder-icon is-open"
                                                                                                />
                                                                                            ) : (
                                                                                                <Folder
                                                                                                    size={14}
                                                                                                    strokeWidth={1.9}
                                                                                                    className="conv-sidebar-folder-icon"
                                                                                                />
                                                                                            )}
                                                                                        </span>
                                                                                        <span className="conv-sidebar-project-name">
                                                                                            {folderName}
                                                                                        </span>
                                                                                        {convs.length > 0 ? (
                                                                                            <span className="conv-sidebar-folder-count">{convs.length}</span>
                                                                                        ) : null}
                                                                                    </button>
                                                                                </div>
                                                                                {fExpanded && convs.length > 0 ? (
                                                                                    <ul className="conv-sidebar-list">
                                                                                        {convs.map((c) => {
                                                                                            const rowStatus = resolveConversationStatus(c.id, statusContext);
                                                                                            return (
                                                                                                <li key={c.id}>
                                                                                                    <ConvRow
                                                                                                        conv={c}
                                                                                                        active={activeId === String(c.id)}
                                                                                                        opened={openedIds.has(String(c.id))}
                                                                                                        indented2
                                                                                                        highlighted={highlightKey === `fc:${fid}:${c.id}`}
                                                                                                        primaryStatus={rowStatus.primaryStatus}
                                                                                                        audible={rowStatus.audible}
                                                                                                        statusLabel={rowStatus.statusLabel}
                                                                                                        ariaDescription={rowStatus.ariaDescription}
                                                                                                        onOpen={onOpenConversation}
                                                                                                        onRename={onRenameConversation}
                                                                                                        onArchive={handleArchiveConv}
                                                                                                        archiveUnconfirmed={Boolean(unconfirmedArchiveIds?.has(String(c.id)))}
                                                                                                        onReconcileArchive={onCheckUnknownArchiveOp || onRefreshArchives}
                                                onDismissUnknownArchive={onDismissUnknownArchiveOp}
                                                                                                        onDelete={setDeleteTarget}
                                                onRetryDelete={onDeleteConversation}
                                                                                                        onDragStart={handleConvDragStart}
                                                                                                        onDragEnd={handleConvDragEnd}
                                                                                                    />
                                                                                                </li>
                                                                                            );
                                                                                        })}
                                                                                    </ul>
                                                                                ) : null}
                                                                            </li>
                                                                        );
                                                                    })}
                                                                    {unfoldered.map((c) => {
                                                                        const rowStatus = resolveConversationStatus(c.id, statusContext);
                                                                        return (
                                                                            <li key={c.id}>
                                                                                <ConvRow
                                                                                    conv={c}
                                                                                    active={activeId === String(c.id)}
                                                                                    opened={openedIds.has(String(c.id))}
                                                                                    indented
                                                                                    highlighted={highlightKey === `c:${pid}:${c.id}`}
                                                                                    primaryStatus={rowStatus.primaryStatus}
                                                                                    audible={rowStatus.audible}
                                                                                    statusLabel={rowStatus.statusLabel}
                                                                                    ariaDescription={rowStatus.ariaDescription}
                                                                                    onOpen={onOpenConversation}
                                                                                    onRename={onRenameConversation}
                                                                                    onArchive={handleArchiveConv}
                                                                                    archiveUnconfirmed={Boolean(unconfirmedArchiveIds?.has(String(c.id)))}
                                                                                    onReconcileArchive={onCheckUnknownArchiveOp || onRefreshArchives}
                                                onDismissUnknownArchive={onDismissUnknownArchiveOp}
                                                                                    onDelete={setDeleteTarget}
                                                onRetryDelete={onDeleteConversation}
                                                                                    onDragStart={handleConvDragStart}
                                                                                    onDragEnd={handleConvDragEnd}
                                                                                />
                                                                            </li>
                                                                        );
                                                                    })}
                                                                    {projArchived.length > 0 ? (
                                                                        <li key={`pat-${pid}`}>
                                                                            <button
                                                                                type="button"
                                                                                className={`conv-sidebar-archived-toggle conv-sidebar-archived-toggle--project${projArchivedOpen ? ' is-expanded' : ''}`}
                                                                                data-kb-highlight={highlightKey === `pat:${pid}` ? '' : undefined}
                                                                                aria-expanded={projArchivedOpen}
                                                                                onClick={() => toggleProjectArchivedExpanded(pid)}
                                                                            >
                                                                                <ChevronRight
                                                                                    size={12}
                                                                                    strokeWidth={2.5}
                                                                                    aria-hidden
                                                                                    className="conv-sidebar-archived-toggle-caret"
                                                                                />
                                                                                <Archive size={12} strokeWidth={2} aria-hidden />
                                                                                <span>已归档</span>
                                                                                <span className="conv-sidebar-archived-toggle-count">· {projArchived.length}</span>
                                                                            </button>
                                                                            {projArchivedOpen ? (
                                                                                <ul className="conv-sidebar-list">
                                                                                    {projArchived.map((c) => {
                                                                                        const rowStatus = resolveConversationStatus(c.id, statusContext);
                                                                                        return (
                                                                                            <li key={c.id}>
                                                                                                <ConvRow
                                                                                                    conv={c}
                                                                                                    archived
                                                                                                    active={activeId === String(c.id)}
                                                                                                    opened={openedIds.has(String(c.id))}
                                                                                                    indented
                                                                                                    highlighted={highlightKey === `pa:${pid}:${c.id}`}
                                                                                                    primaryStatus={rowStatus.primaryStatus}
                                                                                                    audible={rowStatus.audible}
                                                                                                    statusLabel={rowStatus.statusLabel}
                                                                                                    ariaDescription={rowStatus.ariaDescription}
                                                                                                    onOpen={onOpenConversation}
                                                                                                    onRename={onRenameConversation}
                                                                                                    onUnarchive={handleUnarchiveConv}
                                                                                                    archiveUnconfirmed={Boolean(unconfirmedArchiveIds?.has(String(c.id)))}
                                                                                                    onReconcileArchive={onCheckUnknownArchiveOp || onRefreshArchives}
                                                onDismissUnknownArchive={onDismissUnknownArchiveOp}
                                                                                                    onDelete={setDeleteTarget}
                                                onRetryDelete={onDeleteConversation}
                                                                                                />
                                                                                            </li>
                                                                                        );
                                                                                    })}
                                                                                </ul>
                                                                            ) : null}
                                                                        </li>
                                                                    ) : null}
                                                                </ul>
                                                            )}
                                                        </div>
                                                    ) : null}
                                                </li>
                                            );
                                        })}
                                    </ul>
                                )}
                            </div>

                            <div
                                className={`conv-sidebar-section${dropTarget === 'recent' ? ' is-drop-target' : ''}`}
                                onDragOver={handleRecentDragOver}
                                onDragLeave={handleRecentDragLeave}
                                onDrop={handleRecentDrop}
                            >
                                <div className="conv-sidebar-section-header">
                                    <div className="conv-sidebar-section-title">近期对话</div>
                                    <div
                                        className={`conv-sidebar-recent-filter${recentFilterHydrating ? ' is-hydrating' : ''}`}
                                        role="radiogroup"
                                        aria-label="近期对话筛选"
                                        aria-busy={recentFilterHydrating || undefined}
                                        onKeyDown={handleRecentFilterKeyDown}
                                    >
                                        <button
                                            ref={recentFilterAllRef}
                                            type="button"
                                            role="radio"
                                            aria-checked={recentFilter === RECENT_FILTER_ALL}
                                            tabIndex={recentFilter === RECENT_FILTER_ALL ? 0 : -1}
                                            className={`conv-sidebar-recent-filter-btn${recentFilter === RECENT_FILTER_ALL ? ' is-active' : ''}`}
                                            onClick={() => handleSelectRecentFilter(RECENT_FILTER_ALL)}
                                        >
                                            全部
                                        </button>
                                        <button
                                            ref={recentFilterNonProjectRef}
                                            type="button"
                                            role="radio"
                                            aria-checked={recentFilter === RECENT_FILTER_NON_PROJECT}
                                            tabIndex={recentFilter === RECENT_FILTER_NON_PROJECT || recentFilter === null ? 0 : -1}
                                            className={`conv-sidebar-recent-filter-btn${recentFilter === RECENT_FILTER_NON_PROJECT ? ' is-active' : ''}`}
                                            onClick={() => handleSelectRecentFilter(RECENT_FILTER_NON_PROJECT)}
                                        >
                                            非项目
                                        </button>
                                    </div>
                                </div>
                                {recentFilterHydrating ? (
                                    <p className="conv-sidebar-empty conv-sidebar-empty--loading" role="status">
                                        正在加载偏好…
                                    </p>
                                ) : recentHistory.length === 0 ? (
                                    <p className="conv-sidebar-empty">
                                        {recentFilter === RECENT_FILTER_NON_PROJECT ? '暂无未归项目的对话' : '暂无历史对话'}
                                    </p>
                                ) : (
                                    <ul className="conv-sidebar-list">
                                        {visibleHistory.map((c) => {
                                            const rowStatus = resolveConversationStatus(c.id, statusContext);
                                            return (
                                                <li key={c.id}>
                                                    <ConvRow
                                                        conv={c}
                                                        active={activeId === String(c.id)}
                                                        opened={openedIds.has(String(c.id))}
                                                        highlighted={highlightKey === `r:${c.id}`}
                                                        primaryStatus={rowStatus.primaryStatus}
                                                        audible={rowStatus.audible}
                                                        statusLabel={rowStatus.statusLabel}
                                                        ariaDescription={rowStatus.ariaDescription}
                                                        onOpen={onOpenConversation}
                                                        onRename={onRenameConversation}
                                                        onArchive={handleArchiveConv}
                                                        archiveUnconfirmed={Boolean(unconfirmedArchiveIds?.has(String(c.id)))}
                                                        onReconcileArchive={onCheckUnknownArchiveOp || onRefreshArchives}
                                                onDismissUnknownArchive={onDismissUnknownArchiveOp}
                                                        onDelete={setDeleteTarget}
                                                onRetryDelete={onDeleteConversation}
                                                        onDragStart={handleConvDragStart}
                                                        onDragEnd={handleConvDragEnd}
                                                    />
                                                </li>
                                            );
                                        })}
                                    </ul>
                                )}
                                {!recentFilterHydrating && globalArchivedHistory.length > 0 ? (
                                    <div className="conv-sidebar-global-archived">
                                        <button
                                            type="button"
                                            className={`conv-sidebar-archived-toggle conv-sidebar-archived-toggle--global${globalArchivedExpanded ? ' is-expanded' : ''}`}
                                            data-kb-highlight={highlightKey === 'gat' ? '' : undefined}
                                            aria-expanded={globalArchivedExpanded}
                                            onClick={toggleGlobalArchivedExpanded}
                                        >
                                            <ChevronRight
                                                size={13}
                                                strokeWidth={2.5}
                                                aria-hidden
                                                className="conv-sidebar-archived-toggle-caret"
                                            />
                                            <Archive size={13} strokeWidth={2} aria-hidden />
                                            <span>已归档</span>
                                            <span className="conv-sidebar-archived-toggle-count">· {globalArchivedHistory.length}</span>
                                        </button>
                                        {globalArchivedExpanded ? (
                                            <ul className="conv-sidebar-list">
                                                {globalArchivedHistory.map((c) => {
                                                    const rowStatus = resolveConversationStatus(c.id, statusContext);
                                                    return (
                                                        <li key={c.id}>
                                                            <ConvRow
                                                                conv={c}
                                                                archived
                                                                active={activeId === String(c.id)}
                                                                opened={openedIds.has(String(c.id))}
                                                                highlighted={highlightKey === `ga:${c.id}`}
                                                                primaryStatus={rowStatus.primaryStatus}
                                                                audible={rowStatus.audible}
                                                                statusLabel={rowStatus.statusLabel}
                                                                ariaDescription={rowStatus.ariaDescription}
                                                                onOpen={onOpenConversation}
                                                                onRename={onRenameConversation}
                                                                onUnarchive={handleUnarchiveConv}
                                                                archiveUnconfirmed={Boolean(unconfirmedArchiveIds?.has(String(c.id)))}
                                                                onReconcileArchive={onCheckUnknownArchiveOp || onRefreshArchives}
                                                onDismissUnknownArchive={onDismissUnknownArchiveOp}
                                                                onDelete={setDeleteTarget}
                                                onRetryDelete={onDeleteConversation}
                                                            />
                                                        </li>
                                                    );
                                                })}
                                            </ul>
                                        ) : null}
                                    </div>
                                ) : null}
                            </div>
                        </>
                    )}
                </div>
            </div>
        </aside>
        <DeleteConversationModal
            open={deleteTarget !== null}
            title={deleteTarget?.title || ''}
            onCancel={() => setDeleteTarget(null)}
            onConfirm={() => {
                if (deleteTarget) onDeleteConversation(deleteTarget.id);
                setDeleteTarget(null);
            }}
        />
        <ProjectFolderModal
            open={createFolderTarget !== null}
            session={session}
            projectId={createFolderTarget?.id || null}
            projectName={createFolderTarget?.name || ''}
            onClose={() => setCreateFolderTarget(null)}
            onCreated={handleFolderCreated}
        />
        </>
    );
}

export default memo(ConversationSidebar);

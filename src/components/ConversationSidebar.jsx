/**
 * Chat 页左侧「全部对话」侧边栏（Desktop 版）。
 *
 * 取代旧的 conversation-history-view overlay：点顶栏「全部对话」按钮在聊天区左侧展开
 * 一条 ~300px 的抽屉。结构对齐 FlopsWeb 的 ConversationList，但裁成 MVP：
 *   - 上方：搜对话的搜索框；
 *   - 下方内容区：
 *       · 有搜索词 → 跨全部对话的扁平筛选结果（来自 historyList）；
 *       · 无搜索词 → 「项目」分组（可展开/折叠，展开后懒加载该项目下对话）+「近期对话」。
 *
 * 数据直连远端 Flops 网关（与 ProjectsTab / flowtaskCoreInit 同构）：
 *   - 项目列表   GET /api/flowtask/projects
 *   - 项目内对话 GET /api/conversations?flowtask_project_id=xxx
 *   - 近期对话   由父级 historyList 透传（coreApi.listConversations 结果）
 *
 * 关/开：父级用 historyDropdownOpen 控制；rootRef 透传到根节点，供 index.js 的
 * document mousedown 监听做「点外部收起」。顶栏按钮自带 onMouseDown stopPropagation 规避竞态。
 */

import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronRight, FileText, Folder, MessageSquare, Pencil, Search, Trash2, X } from 'lucide-react';
import { buildAuthHeaders, setFlowtaskSession } from '../flowtaskCoreInit.js';
import { decryptConvListTitles } from '../lib/convTitleDecrypt.js';
import DeleteConversationModal from './DeleteConversationModal.jsx';
import './conversation-sidebar.css';

const serverBaseOf = (session) =>
    String(session?.server_base_url || '').trim().replace(/\/$/, '');

const formatTime = (ts) => {
    if (!ts) return '';
    try {
        return new Date(ts).toLocaleString('zh-CN', {
            month: 'short',
            day: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
        });
    } catch {
        return '';
    }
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

/** 单条对话行（在搜索结果 / 近期 / 项目展开列表之间复用）
 *  三态：active（当前打开）/ opened（已打开非当前，标题旁小圆点）/ 默认。
 *  右侧 hover 才出现的「重命名 / 删除」操作按钮。 */
const ConvRow = memo(function ConvRow({ conv, active, opened, indented, highlighted, query, onOpen, onRename, onDelete }) {
    const id = String(conv.id);
    const title = conv.title || '新对话';
    return (
        <div
            className={`conv-sidebar-item${active ? ' is-active' : ''}${
                opened && !active ? ' is-opened' : ''
            }${indented ? ' is-indented' : ''}`}
            data-kb-highlight={highlighted ? '' : undefined}
        >
            <button
                type="button"
                className="conv-sidebar-item-main"
                onClick={() => onOpen(id, { title, updated_at: conv.updated_at || '' })}
                title={title}
            >
                <MessageSquare size={15} strokeWidth={2} aria-hidden className="conv-sidebar-item-icon" />
                <span className="conv-sidebar-item-title">
                    {query ? highlightTitle(title, query) : title}
                </span>
            </button>
            {(onRename || onDelete) ? (
                <span className="conv-sidebar-item-actions">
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
    session,
    historyList = [],
    conversationList = [],
    conversationId,
    onOpenConversation,
    onDeleteConversation,
    onRenameConversation,
    onClose,
    /** 当前选中的项目 id（点项目行进入项目工作区时高亮该行）；null = 未选中 */
    selectedProjectId = null,
    /** 点击项目行（非箭头区域）→ 把整个 project 对象上拋给 ChatTab 进入项目工作区 */
    onSelectProject,
    /** Docs 工作区是否打开（高亮侧栏 Docs 入口）；取代旧的顶栏 Docs 按钮 */
    docsActive = false,
    /** 点击 Docs 入口 → 进入 Docs 工作区 */
    onSelectDocs,
}) {
    const [query, setQuery] = useState('');
    const [projects, setProjects] = useState([]);
    const [projectsLoading, setProjectsLoading] = useState(false);
    const [projectsError, setProjectsError] = useState(null);
    /** 已展开的项目 id 集合 */
    const [expandedIds, setExpandedIds] = useState(() => new Set());
    /** 懒加载缓存：{ [pid]: { loading, error, conversations } } */
    const [convByProject, setConvByProject] = useState({});
    /** 「近期对话」无限滚动：默认只渲染前 30 条，滚到底再 +30 */
    const [displayCount, setDisplayCount] = useState(30);
    /** 待删除对话（null = 弹窗关闭），确认后调 onDeleteConversation 再清空 */
    const [deleteTarget, setDeleteTarget] = useState(null);
    /** 键盘导航高亮索引（-1 = 无；鼠标交互一律不触发，仅靠箭头键驱动） */
    const [highlightIndex, setHighlightIndex] = useState(-1);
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

    const base = serverBaseOf(session);
    const searchInputRef = useRef(null);
    const bodyRef = useRef(null);

    // session 变化时同步进 flowtaskCoreInit 单例，buildAuthHeaders 随之读到最新 token
    useEffect(() => {
        setFlowtaskSession(session || null);
    }, [session]);

    const loadProjects = useCallback(async () => {
        if (!base) return;
        setProjectsLoading(true);
        setProjectsError(null);
        try {
            const res = await fetch(`${base}/api/flowtask/projects`, { headers: buildAuthHeaders() });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const data = await res.json();
            const list = Array.isArray(data) ? data : (Array.isArray(data?.projects) ? data.projects : []);
            setProjects(list);
        } catch (e) {
            setProjectsError(e?.message || String(e));
            setProjects([]);
        } finally {
            setProjectsLoading(false);
        }
    }, [base]);

    // 打开侧边栏时拉项目列表（关闭时清搜索词 + 复位无限滚动游标，下次打开是干净状态）
    useEffect(() => {
        if (!open) {
            setQuery('');
            setDisplayCount(30);
            return;
        }
        void loadProjects();
        const t = setTimeout(() => {
            searchInputRef.current?.focus();
            bodyRef.current?.scrollTo(0, 0);
        }, 40);
        return () => clearTimeout(t);
    }, [open, loadProjects]);

    /** 侧边栏打开时数字键 1-9 选择第 N 个项目（对齐 Cmd+数字切换对话） */
    useEffect(() => {
        if (!open || projects.length === 0) return;
        const onKey = (e) => {
            if (e.metaKey || e.ctrlKey || e.altKey) return;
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

    const loadProjectConversations = useCallback(
        async (pid) => {
            if (!base || !pid) return;
            setConvByProject((prev) => ({
                ...prev,
                [pid]: { ...(prev[pid] || {}), loading: true, error: null },
            }));
            try {
                const res = await fetch(
                    `${base}/api/conversations?flowtask_project_id=${encodeURIComponent(pid)}`,
                    { headers: buildAuthHeaders() },
                );
                const data = res.ok ? await res.json() : [];
                // 直连网关的列表不经 Core 解密，加密对话 title 是哨兵 [encrypted title]，本地解一遍
                const list = decryptConvListTitles(Array.isArray(data) ? data : []);
                list.sort(
                    (a, b) => new Date(b.updated_at || 0).getTime() - new Date(a.updated_at || 0).getTime(),
                );
                setConvByProject((prev) => ({
                    ...prev,
                    [pid]: { loading: false, error: null, conversations: list },
                }));
            } catch (e) {
                setConvByProject((prev) => ({
                    ...prev,
                    [pid]: { loading: false, error: e?.message || String(e), conversations: [] },
                }));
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
                    // 首次展开懒加载
                    if (!convByProject[pid]) void loadProjectConversations(pid);
                }
                return next;
            });
        },
        [convByProject, loadProjectConversations],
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
            (a, b) => new Date(b.updated_at || 0).getTime() - new Date(a.updated_at || 0).getTime(),
        );
        return list;
    }, [historyList]);

    const searchResults = useMemo(() => {
        const q = query.trim().toLowerCase();
        if (!q) return [];
        return sortedHistory.filter((c) => {
            const label = String(c.title || '新对话').toLowerCase();
            return label.includes(q) || String(c.id).toLowerCase().includes(q);
        });
    }, [query, sortedHistory]);

    const searching = Boolean(query.trim());

    /** 「近期对话」当前可见的切片（无限滚动）；搜索态不限制 */
    const visibleHistory = useMemo(
        () => sortedHistory.slice(0, displayCount),
        [sortedHistory, displayCount],
    );

    /** 滚到底（距底 < 100px）继续加载 30 条；无更多则停；同时 JS 驱动滚动条渐隐 */
    const handleBodyScroll = useCallback(
        (e) => {
            const st = e.currentTarget.scrollTop;
            if (st > 0) showScrollbarNow(); else startFadeOut();
            if (searching) return;
            if (displayCount >= sortedHistory.length) return;
            const el = e.currentTarget;
            if (st + el.clientHeight >= el.scrollHeight - 100) {
                setDisplayCount((c) => c + 30);
            }
        },
        [searching, displayCount, sortedHistory.length, showScrollbarNow, startFadeOut],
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

    /** 键盘导航的「可高亮项」扁平列表，顺序严格对齐渲染顺序：
     *    搜索态 → 筛选结果对话；
     *    默认态 → 每个项目行，其后紧跟（若已展开）该项目下对话，最后是「近期对话」可见切片。
     *  每项一个带区段前缀的稳定 key（同一对话可同时出现在项目内/近期，前缀避免撞 key），
     *  渲染时各行用 `highlightKey === 自身key` 自判高亮；Enter 据 kind 分派。 */
    const navItems = useMemo(() => {
        if (searching) {
            return searchResults.map((c) => ({ key: `s:${c.id}`, kind: 'conv', conv: c }));
        }
        const items = [{ key: 'docs', kind: 'docs' }];
        for (const p of sortedProjects) {
            const pid = String(p.id);
            items.push({ key: `p:${pid}`, kind: 'project', pid });
            if (expandedIds.has(pid)) {
                for (const c of (convByProject[pid]?.conversations || [])) {
                    items.push({ key: `c:${pid}:${c.id}`, kind: 'conv', conv: c });
                }
            }
        }
        for (const c of visibleHistory) {
            items.push({ key: `r:${c.id}`, kind: 'conv', conv: c });
        }
        return items;
    }, [searching, searchResults, sortedProjects, expandedIds, convByProject, visibleHistory]);
    // 注意：navItems 默认态首项恒为 Docs 入口（kind:'docs'），故箭头键第 0 项即 Docs

    /** 当前高亮项的 key（-1 → null），下发给各行自判高亮 */
    const highlightKey = highlightIndex >= 0 ? (navItems[highlightIndex]?.key ?? null) : null;

    // 列表内容变化（切换搜索词 / 开关侧边栏）→ 复位高亮，避免索引悬空
    useEffect(() => {
        setHighlightIndex(-1);
    }, [query, open]);

    // 列表缩短（折叠项目等）后把越界高亮夹回末项
    useEffect(() => {
        setHighlightIndex((i) => (i >= navItems.length ? navItems.length - 1 : i));
    }, [navItems.length]);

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
            });
        },
        [onOpenConversation],
    );

    /** 高亮项的「选中」动作：项目行 → 展开/折叠；对话行 → 打开 */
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
            else openConv(item.conv);
        },
        [onSelectDocs, onSelectProject, openConv, projects],
    );

    const focusSearch = useCallback(() => {
        const el = searchInputRef.current;
        if (el) { el.focus(); el.select?.(); }
    }, []);

    /** 整个抽屉内的键盘导航：事件冒泡到 inner 统一处理，焦点在搜索框 / body 区域间切换。
     *  ↓ 首次从搜索框进入列表第 0 项（搜索框失焦、焦点交给 body）后逐项下移；
     *  ↑ 逐项上移，到顶回搜索框；Enter 选中当前高亮项；Esc 退出键盘导航回搜索框。 */
    const handleKeyDown = useCallback(
        (e) => {
            if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Enter' && e.key !== 'Escape' && e.key !== 'Tab') return;
            // 抑制后续鼠标移动 500ms——Mac 触控板在按键时可能产生微小光标移动触发 onMouseMove 清除高亮
            if (keyNavTimerRef.current) clearTimeout(keyNavTimerRef.current);
            keyNavTimerRef.current = setTimeout(() => { keyNavTimerRef.current = null; }, 500);
            
            if (e.key === 'ArrowDown') {
                if (!navItems.length) return;
                e.preventDefault();
                if (highlightIndex < 0) {
                    bodyRef.current?.focus();
                    setHighlightIndex(0);
                } else {
                    setHighlightIndex(Math.min(highlightIndex + 1, navItems.length - 1));
                }
            } else if (e.key === 'ArrowUp') {
                if (highlightIndex < 0) return;
                e.preventDefault();
                if (highlightIndex === 0) {
                    setHighlightIndex(-1);
                    focusSearch();
                } else {
                    setHighlightIndex(highlightIndex - 1);
                }
            } else if (e.key === 'Enter') {
                if (highlightIndex >= 0 && highlightIndex < navItems.length) {
                    e.preventDefault();
                    activateItem(navItems[highlightIndex]);
                }
            } else if (e.key === 'Tab') {
                if (highlightIndex >= 0 && highlightIndex < navItems.length && navItems[highlightIndex].kind === 'project') {
                    e.preventDefault();
                    toggleProject(navItems[highlightIndex].pid);
                }
            } else if (e.key === 'Escape') {
                if (highlightIndex >= 0) {
                    // 优先退出键盘导航（吞掉事件，不让全局 Esc 顺手收起侧栏）
                    e.preventDefault();
                    e.stopPropagation();
                    setHighlightIndex(-1);
                    focusSearch();
                }
            }
        },
        [navItems, highlightIndex, activateItem, focusSearch, toggleProject],
    );

    // 鼠标一动交还控制权：清掉键盘高亮（键盘导航 500ms 窗口期内不响应，防止触控板幽灵移动）
    const clearHighlight = useCallback(() => {
        if (keyNavTimerRef.current) return;
        setHighlightIndex((i) => (i === -1 ? i : -1));
    }, []);

    return (
        <>
        <aside
            ref={rootRef}
            className={`conv-sidebar${open ? ' is-open' : ''}`}
            aria-hidden={!open}
            inert={!open || undefined}
        >
            <div className="conv-sidebar-inner" onKeyDown={handleKeyDown}>
                <div className="conv-sidebar-head">
                    <label className="conv-sidebar-search">
                        <Search size={16} strokeWidth={2} aria-hidden className="conv-sidebar-search-icon" />
                        <input
                            ref={searchInputRef}
                            type="search"
                            className="conv-sidebar-search-input"
                            placeholder="搜索对话…"
                            value={query}
                            onChange={(e) => setQuery(e.target.value)}
                            autoComplete="off"
                            spellCheck={false}
                        />
                    </label>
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

                <div
                    className="conv-sidebar-body"
                    ref={bodyRef}
                    tabIndex={-1}
                    onScroll={handleBodyScroll}
                    onMouseEnter={handleBodyMouseEnter}
                    onMouseLeave={handleBodyMouseLeave}
                    onMouseMove={clearHighlight}
                >
                    {searching ? (
                        searchResults.length === 0 ? (
                            <p className="conv-sidebar-empty">没有与「{query.trim()}」匹配的对话。</p>
                        ) : (
                            <ul className="conv-sidebar-list">
                                {searchResults.map((c) => (
                                    <li key={c.id}>
                                        <ConvRow
                                            conv={c}
                                            active={activeId === String(c.id)}
                                            opened={openedIds.has(String(c.id))}
                                            highlighted={highlightKey === `s:${c.id}`}
                                            query={query}
                                            onOpen={onOpenConversation}
                                            onRename={onRenameConversation}
                                            onDelete={setDeleteTarget}
                                        />
                                    </li>
                                ))}
                            </ul>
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
                                        </div>
                                    </li>
                                </ul>
                            </div>

                            <div className="conv-sidebar-section">
                                <div className="conv-sidebar-section-title">项目</div>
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
                                            const expanded = expandedIds.has(pid);
                                            const entry = convByProject[pid];
                                            const isCurrent = selectedProjectId != null && String(selectedProjectId) === pid;
                                            return (
                                                <li key={pid}>
                                                    <div
                                                        className={`conv-sidebar-project${expanded ? ' is-expanded' : ''}${isCurrent ? ' is-current' : ''}`}
                                                        title={p.name || '(未命名项目)'}
                                                        data-kb-highlight={highlightKey === `p:${pid}` ? '' : undefined}
                                                    >
                                                        <button
                                                            type="button"
                                                            className="conv-sidebar-project-chevron-btn"
                                                            onClick={() => toggleProject(pid)}
                                                            aria-expanded={expanded}
                                                            aria-label={expanded ? '折叠' : '展开'}
                                                        >
                                                            <ChevronRight
                                                                size={15}
                                                                strokeWidth={2.2}
                                                                aria-hidden
                                                                className="conv-sidebar-project-chevron"
                                                            />
                                                        </button>
                                                        <button
                                                            type="button"
                                                            className="conv-sidebar-project-main"
                                                            onClick={() => onSelectProject?.(p)}
                                                            aria-current={isCurrent || undefined}
                                                        >
                                                            <Folder
                                                                size={15}
                                                                strokeWidth={2}
                                                                aria-hidden
                                                                className="conv-sidebar-project-icon"
                                                            />
                                                            <span className="conv-sidebar-project-name">
                                                                {p.name || '(未命名项目)'}
                                                            </span>
                                                        </button>
                                                    </div>
                                                    {expanded ? (
                                                        <div className="conv-sidebar-project-children">
                                                            {entry?.loading ? (
                                                                <p className="conv-sidebar-empty conv-sidebar-empty--sub">加载中…</p>
                                                            ) : entry?.error ? (
                                                                <p className="conv-sidebar-empty conv-sidebar-empty--sub" role="alert">
                                                                    {entry.error}
                                                                </p>
                                                            ) : (entry?.conversations?.length || 0) === 0 ? (
                                                                <p className="conv-sidebar-empty conv-sidebar-empty--sub">暂无对话</p>
                                                            ) : (
                                                                <ul className="conv-sidebar-list">
                                                                    {entry.conversations.map((c) => (
                                                                        <li key={c.id}>
                                                                            <ConvRow
                                                                                conv={c}
                                                                                active={activeId === String(c.id)}
                                                                                opened={openedIds.has(String(c.id))}
                                                                                indented
                                                                                highlighted={highlightKey === `c:${pid}:${c.id}`}
                                                                                onOpen={onOpenConversation}
                                                                                onRename={onRenameConversation}
                                                                                onDelete={setDeleteTarget}
                                                                            />
                                                                        </li>
                                                                    ))}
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

                            <div className="conv-sidebar-section">
                                <div className="conv-sidebar-section-title">近期对话</div>
                                {sortedHistory.length === 0 ? (
                                    <p className="conv-sidebar-empty">暂无历史对话</p>
                                ) : (
                                    <ul className="conv-sidebar-list">
                                        {visibleHistory.map((c) => (
                                            <li key={c.id}>
                                                <ConvRow
                                                    conv={c}
                                                    active={activeId === String(c.id)}
                                                    opened={openedIds.has(String(c.id))}
                                                    highlighted={highlightKey === `r:${c.id}`}
                                                    onOpen={onOpenConversation}
                                                    onRename={onRenameConversation}
                                                    onDelete={setDeleteTarget}
                                                />
                                            </li>
                                        ))}
                                    </ul>
                                )}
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
        </>
    );
}

export default memo(ConversationSidebar);

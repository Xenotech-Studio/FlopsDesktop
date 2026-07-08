import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronRight, Folder } from "lucide-react";
import { fetchUserProjects } from "../flowtaskCoreInit.js";

/**
 * Coplanner wide-tree 侧栏：项目列表（对标 FlowTask 独立站 LeftSidebar 的活跃/归档两段）。
 * 复用 Cowriter 文档树侧栏的外壳类名（.cowriter-flowdoc-tree-panel*），继承 wide-tree 下的
 * 透明底 / 无边框 / 头部内边距等样式；正文用 .coplanner-tree-* 自有样式（点击项目 = 选中高亮）。
 *
 * 数据自取（与 index.js 项目胶囊、CoplannerPane 选择器同源 /api/flowtask/projects），
 * 避免把 projects 一路穿过 ChatConversationPanel；也接受 projects prop 覆盖（若父级已有）。
 *
 * @param {Array<{id:any,name?:string,archived?:boolean}>} [props.projects] 可选：外部已有的项目列表（传入即不自取）
 * @param {string|null} props.selectedProjectId 当前选中项目 id
 * @param {(pid: string, proj: object) => void} props.onSelectProject 选中项目回调
 * @param {React.ReactNode} [props.headerSlot] 头部槽（wide-tree 下渲染模式切换器）
 */
export default function CoplannerProjectTreeSidebar({
  projects: projectsProp = null,
  selectedProjectId = null,
  onSelectProject,
  headerSlot = null,
}) {
  const controlled = Array.isArray(projectsProp);
  const [projects, setProjects] = useState(() => (controlled ? projectsProp : []));
  const [loading, setLoading] = useState(!controlled);
  const [error, setError] = useState(null);
  const [showArchived, setShowArchived] = useState(false);
  const listRef = useRef(null);

  useEffect(() => {
    if (controlled) {
      setProjects(projectsProp);
      setLoading(false);
      return undefined;
    }
    let cancelled = false;
    setError(null);
    (async () => {
      try {
        const list = await fetchUserProjects();
        if (cancelled) return;
        setProjects(Array.isArray(list) ? list : []);
      } catch (e) {
        if (!cancelled) setError(e?.message || String(e));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [controlled, projectsProp]);

  const { activeProjects, archivedProjects } = useMemo(() => {
    const byName = (a, b) =>
      String(a?.name || "").localeCompare(String(b?.name || ""), "zh-Hans-CN");
    const active = [];
    const archived = [];
    for (const p of Array.isArray(projects) ? projects : []) {
      if (p?.archived) archived.push(p);
      else active.push(p);
    }
    active.sort(byName);
    archived.sort(byName);
    return { activeProjects: active, archivedProjects: archived };
  }, [projects]);

  const handlePick = useCallback(
    (proj) => {
      const pid = proj?.id != null ? String(proj.id) : "";
      if (pid) onSelectProject?.(pid, proj);
    },
    [onSelectProject],
  );

  const renderItem = (p) => {
    const pid = String(p.id);
    const active = selectedProjectId != null && String(selectedProjectId) === pid;
    const name = p.name || "(未命名)";
    return (
      <li key={pid}>
        <button
          type="button"
          className={`coplanner-tree-item${active ? " coplanner-tree-item--active" : ""}`}
          onClick={() => handlePick(p)}
          title={name}
          aria-current={active ? "true" : undefined}
        >
          <Folder size={14} strokeWidth={2} aria-hidden className="coplanner-tree-item-icon" />
          <span className="coplanner-tree-item-name">{name}</span>
        </button>
      </li>
    );
  };

  return (
    <div
      className="cowriter-flowdoc-tree-panel cowriter-flowdoc-tree-panel--open"
      role="region"
      aria-label="项目目录"
    >
      <div className="cowriter-flowdoc-tree-panel-header">
        {headerSlot ? (
          <div className="cowriter-flowdoc-tree-panel-header-slot">{headerSlot}</div>
        ) : (
          <span className="cowriter-flowdoc-tree-panel-title">项目目录</span>
        )}
      </div>
      <div className="cowriter-flowdoc-tree-panel-body">
        {error ? (
          <p className="cowriter-flowdoc-tree-error">{error}</p>
        ) : loading && !projects.length ? (
          <p className="cowriter-flowdoc-tree-hint">加载中…</p>
        ) : !activeProjects.length && !archivedProjects.length ? (
          <p className="cowriter-flowdoc-tree-hint">暂无项目</p>
        ) : (
          <div className="coplanner-tree-list" ref={listRef}>
            {activeProjects.length ? (
              <ul className="coplanner-tree-group">{activeProjects.map(renderItem)}</ul>
            ) : (
              <p className="cowriter-flowdoc-tree-hint">暂无活跃项目</p>
            )}
            {archivedProjects.length ? (
              <div className="coplanner-tree-archived">
                <button
                  type="button"
                  className={`coplanner-tree-archived-toggle${
                    showArchived ? " coplanner-tree-archived-toggle--open" : ""
                  }`}
                  aria-expanded={showArchived}
                  onClick={() => setShowArchived((v) => !v)}
                >
                  <ChevronRight
                    className="coplanner-tree-archived-chevron"
                    size={14}
                    strokeWidth={2}
                    aria-hidden
                  />
                  <span className="coplanner-tree-archived-label">已归档</span>
                  <span className="coplanner-tree-archived-count">{archivedProjects.length}</span>
                </button>
                {showArchived ? (
                  <ul className="coplanner-tree-group coplanner-tree-group--archived">
                    {archivedProjects.map(renderItem)}
                  </ul>
                ) : null}
              </div>
            ) : null}
          </div>
        )}
      </div>
    </div>
  );
}

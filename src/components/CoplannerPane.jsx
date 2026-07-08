import React, { useCallback, useEffect, useState } from "react";
import { X, Folder } from "lucide-react";
import LeftPaneLeadControls from "./LeftPaneLeadControls.jsx";
import { ProjectGraphPanel } from "./ProjectWorkspace.jsx";
import { fetchUserProjects } from "../flowtaskCoreInit.js";

/**
 * Coplanner 左侧工作区（FlowTask 项目画布）。
 * - 已绑定项目：直接挂 ProjectGraphPanel（ReactFlow 画布 + 协作），满屏 full-bleed，
 *   floating bar 绝对定位覆盖顶部，与 Cowriter 分屏几何一致。ProjectGraphPanel 内部自带
 *   ReactFlowProvider，无需在此再包一层。
 * - 未绑定项目：展示项目选择器（同源 /api/flowtask/projects），选中后经 onSelectProject
 *   上抛，由父级写 coplannerProjectId。
 * 复用 Cowriter 的分屏外壳（.cowriter-doc-pane + floating bar），保证左右分屏几何一致。
 */
export default function CoplannerPane({
  layoutMode,
  onSelectLayoutMode,
  onClosePane,
  projectId = null,
  userId = "",
  onSelectProject,
  hideModeSwitcher = false,
}) {
  const hasProject = projectId != null && String(projectId).trim() !== "";
  return (
    <aside className="cowriter-doc-pane left-pane-placeholder left-pane-placeholder--coplanner" aria-label="项目工作区">
      <div className="cowriter-doc-floating-bar">
        <div className="cowriter-doc-tabs">
          {/* wide-tree 下侧栏 header 已有切换器，这里隐藏双图标组合，避免并存 */}
          {hideModeSwitcher ? null : (
            <div className="cowriter-doc-tabs-scroll">
              <div className="cowriter-doc-tabs-track">
                <LeftPaneLeadControls
                  mode={layoutMode}
                  onSelectMode={onSelectLayoutMode}
                  catalogMode="menu"
                />
              </div>
            </div>
          )}
        </div>
        <div className="cowriter-doc-close-slot">
          <button
            type="button"
            className="cowriter-doc-pane-close"
            onClick={onClosePane}
            title="收起整个工作区（恢复单列聊天）"
            aria-label="收起工作区"
          >
            <X size={16} strokeWidth={2} aria-hidden />
          </button>
        </div>
      </div>
      {hasProject ? (
        <ProjectGraphPanel projectId={String(projectId)} userId={userId} />
      ) : (
        <CoplannerProjectPicker onSelectProject={onSelectProject} />
      )}
    </aside>
  );
}

/**
 * 项目选择器：此对话尚未绑定 FlowTask 项目时的兜底。列表与 index.js 项目胶囊下拉同源
 * （/api/flowtask/projects，归档置底 + 名称本地化排序）。选中后由父级设 coplannerProjectId。
 */
function CoplannerProjectPicker({ onSelectProject }) {
  const [projects, setProjects] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    (async () => {
      try {
        const list = await fetchUserProjects();
        if (cancelled) return;
        const sorted = [...(Array.isArray(list) ? list : [])].sort((a, b) => {
          const aa = a?.archived ? 1 : 0;
          const ab = b?.archived ? 1 : 0;
          if (aa !== ab) return aa - ab;
          return String(a?.name || "").localeCompare(String(b?.name || ""), "zh-Hans-CN");
        });
        setProjects(sorted);
      } catch (e) {
        if (!cancelled) setError(e?.message || String(e));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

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
        <p className="coplanner-picker__hint">此对话尚未绑定项目，选择一个开始规划。</p>
        {error ? (
          <p className="coplanner-picker__empty" role="alert">
            {error}
          </p>
        ) : loading ? (
          <p className="coplanner-picker__empty" aria-live="polite">
            正在加载项目…
          </p>
        ) : projects.length === 0 ? (
          <p className="coplanner-picker__empty">暂无项目。</p>
        ) : (
          <ul className="coplanner-picker__list">
            {projects.map((p) => (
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

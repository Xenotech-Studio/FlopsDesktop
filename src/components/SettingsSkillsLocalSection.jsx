import React, { useCallback, useEffect, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import SettingsHelpHint from "./SettingsHelpHint.jsx";

/** 将工作区根路径与相对路径（POSIX）拼成当前平台路径 */
function joinWorkspaceRelative(workspaceRoot, relativePosix) {
  const root = String(workspaceRoot || "").trim();
  if (!root) return "";
  const rel = String(relativePosix || "")
    .replace(/\\/g, "/")
    .replace(/^\/+/, "");
  if (!rel) return root;
  const sep = root.includes("\\") ? "\\" : "/";
  const rootNorm = root.replace(/[\\/]+$/, "");
  return rootNorm + sep + rel.split("/").join(sep);
}

/** `.flops/skills/foo/SKILL.md` → `.flops/skills/foo` */
function skillDirRelative(skillMdRelative) {
  const r = String(skillMdRelative || "").replace(/\\/g, "/");
  if (!r) return "";
  const i = r.lastIndexOf("/");
  return i >= 0 ? r.slice(0, i) : "";
}

function skillSourceLabel(ss) {
  if (!ss || typeof ss !== "object") return null;
  const s = String(ss.source || "").toLowerCase();
  if (s === "clawhub") return "ClawHub";
  if (s === "github") return "GitHub";
  return null;
}

function SkillRow({ workspaceRoot, item, onOpenPath, platform, highlighted = false, rowRef = null }) {
  const slug = String(item?.skill_slug || "").trim() || "—";
  const desc = typeof item?.description === "string" ? item.description.trim() : "";
  const relMd = typeof item?.skill_md_relative === "string" ? item.skill_md_relative : "";
  const dirAbs = joinWorkspaceRelative(workspaceRoot, skillDirRelative(relMd));
  const src = skillSourceLabel(item?.skill_source);

  return (
    <div
      ref={rowRef}
      data-skill-slug={slug}
      className={`settings-skills-local-row${highlighted ? " is-highlighted" : ""}`}
    >
      <div className="settings-skills-local-row-main">
        <div className="settings-skills-local-slug">
          {slug}
          {src ? <span className="settings-skills-local-badge">{src}</span> : null}
        </div>
        {desc ? <div className="settings-skills-local-desc">{desc}</div> : null}
        {relMd ? (
          <div className="settings-skills-local-relpath">
            <code>{relMd}</code>
          </div>
        ) : null}
      </div>
      <button
        type="button"
        className="app-update-check-btn settings-skills-local-open-btn"
        disabled={!dirAbs}
        onClick={() => onOpenPath(dirAbs)}
        title={
          dirAbs
            ? platform === "darwin"
              ? `在访达中打开：${dirAbs}`
              : platform === "win32"
                ? `在资源管理器中打开：${dirAbs}`
                : `打开：${dirAbs}`
            : undefined
        }
      >
        打开
      </button>
    </div>
  );
}

export default function SettingsSkillsLocalSection({ coreApi, onGoToExecutorTab, focusTargetEntry = null }) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [loadErr, setLoadErr] = useState("");
  const [openErr, setOpenErr] = useState("");
  const [highlightedSlug, setHighlightedSlug] = useState("");
  const rowRefs = useRef(new Map());
  const handledFocusTokenRef = useRef(0);

  const platform = coreApi?.platform || "";

  const load = useCallback(async () => {
    if (!coreApi?.getExecutorSkillsShow) return;
    setLoading(true);
    setLoadErr("");
    try {
      const res = await coreApi.getExecutorSkillsShow();
      setData(res && typeof res === "object" ? res : null);
    } catch (e) {
      setData(null);
      setLoadErr(e?.message || String(e));
    } finally {
      setLoading(false);
    }
  }, [coreApi]);

  useEffect(() => {
    void load();
  }, [load]);

  const workspaceRoot = typeof data?.workspace_root === "string" ? data.workspace_root.trim() : "";
  const effective = Array.isArray(data?.effective_for_model) ? data.effective_for_model : [];

  useEffect(() => {
    const token = Number(focusTargetEntry?.token || 0);
    const slug = String(focusTargetEntry?.target?.slug || "").trim().toLowerCase();
    if (!token || !slug || token === handledFocusTokenRef.current || effective.length === 0) return;
    const match = effective.find((item) => String(item?.skill_slug || "").trim().toLowerCase() === slug);
    if (!match) return;
    handledFocusTokenRef.current = token;
    const matchedSlug = String(match.skill_slug || "").trim();
    setHighlightedSlug(matchedSlug);
    requestAnimationFrame(() => {
      const node = rowRefs.current.get(matchedSlug.toLowerCase());
      node?.scrollIntoView?.({ behavior: "smooth", block: "center" });
    });
  }, [focusTargetEntry, effective]);

  const onOpenPath = useCallback(
    async (absPath) => {
      const p = String(absPath || "").trim();
      if (!p || !coreApi?.openLocalPath) return;
      setOpenErr("");
      try {
        const r = await coreApi.openLocalPath({ path: p });
        if (!r?.ok) {
          setOpenErr(typeof r?.error === "string" ? r.error : "无法打开路径");
        }
      } catch (e) {
        setOpenErr(e?.message || String(e));
      }
    },
    [coreApi],
  );

  const flopsRootAbs = workspaceRoot ? joinWorkspaceRelative(workspaceRoot, ".flops/skills") : "";

  return (
    <section className="settings-section">
      <div className="settings-skills-local-heading">
        <h4 className="settings-section-title settings-skills-local-heading-title">本机</h4>
        <SettingsHelpHint label="本机技能说明">
          <span className="settings-help-hint__inner">
            <p>
              下列为合并后的技能列表（与对话一致）；同名时以 <code>.flops/skills</code> 为准，并兼容根目录{" "}
              <code>skills</code>。
            </p>
            <p>「打开 skills」即打开工作区下的 <code>.flops/skills</code> 文件夹。</p>
            <p>在对话中使用前，请在聊天中打开「Skills」工具包。</p>
            <p>安装新技能请切换到「发现」标签。</p>
          </span>
        </SettingsHelpHint>
      </div>

      {!workspaceRoot ? (
        <div className="settings-skills-local-toolbar">
          <button
            type="button"
            className="settings-refresh-usage settings-skills-local-refresh-btn"
            onClick={() => void load()}
            disabled={loading}
          >
            {loading ? (
              "刷新中…"
            ) : (
              <>
                <RefreshCw size={14} className="settings-skills-local-refresh-icon" aria-hidden />
                <span>刷新</span>
              </>
            )}
          </button>
        </div>
      ) : null}

      {loadErr ? <p className="error-message settings-error">{loadErr}</p> : null}

      {!workspaceRoot && !loading && !loadErr ? (
        <div className="settings-skills-local-hint">
          <p className="settings-section-desc" style={{ marginBottom: 8 }}>
            未配置工作区。
          </p>
          {typeof onGoToExecutorTab === "function" ? (
            <button type="button" className="app-update-check-btn" onClick={onGoToExecutorTab}>
              执行端设置
            </button>
          ) : null}
        </div>
      ) : null}

      {workspaceRoot ? (
        <>
          <div className="settings-skills-local-workspace-block">
            <div className="settings-skills-local-workspace-main">
              <span className="settings-skills-local-workspace-label">工作区</span>
              <div className="settings-skills-local-path" title={workspaceRoot}>
                {workspaceRoot}
              </div>
            </div>
            <button
              type="button"
              className="app-update-check-btn settings-skills-local-workspace-open-btn"
              disabled={!flopsRootAbs}
              title={
                flopsRootAbs
                  ? platform === "darwin"
                    ? `在访达中打开：${flopsRootAbs}`
                    : platform === "win32"
                      ? `在资源管理器中打开：${flopsRootAbs}`
                      : `打开：${flopsRootAbs}`
                  : undefined
              }
              onClick={() => void onOpenPath(flopsRootAbs)}
            >
              打开 skills
            </button>
          </div>

          {typeof data?.note === "string" && data.note ? (
            <p className="settings-section-desc settings-skills-local-note">{data.note}</p>
          ) : null}

          <div className="settings-skills-local-skills-head">
            <h5 className="settings-skills-local-subtitle settings-skills-local-subtitle--row settings-skills-local-subtitle--in-head">
              技能
              <SettingsHelpHint label="技能列表说明">
                <span className="settings-help-hint__inner">
                  <p>
                    与对话上下文一致；同名以 <code>.flops/skills</code> 为准，并合并根目录 <code>skills</code>。
                  </p>
                </span>
              </SettingsHelpHint>
            </h5>
            <button
              type="button"
              className="settings-refresh-usage settings-skills-local-refresh-btn settings-skills-local-refresh-btn--head"
              onClick={() => void load()}
              disabled={loading}
            >
              {loading ? (
                "刷新中…"
              ) : (
                <>
                  <RefreshCw size={14} className="settings-skills-local-refresh-icon" aria-hidden />
                  <span>刷新</span>
                </>
              )}
            </button>
          </div>
          {effective.length === 0 ? (
            <p className="settings-section-desc settings-skills-local-empty">空</p>
          ) : (
            <div className="settings-skills-local-list">
              {effective.map((item, idx) => {
                const slugKey = String(item?.skill_slug || "").trim().toLowerCase();
                return (
                  <SkillRow
                    key={`${item?.skill_slug || idx}-eff`}
                    workspaceRoot={workspaceRoot}
                    item={item}
                    onOpenPath={onOpenPath}
                    platform={platform}
                    highlighted={Boolean(highlightedSlug && slugKey === highlightedSlug.toLowerCase())}
                    rowRef={(el) => {
                      if (!slugKey) return;
                      if (el) rowRefs.current.set(slugKey, el);
                      else rowRefs.current.delete(slugKey);
                    }}
                  />
                );
              })}
            </div>
          )}
        </>
      ) : null}

      {openErr ? (
        <p className="error-message settings-error settings-skills-local-global-open-err">{openErr}</p>
      ) : null}
    </section>
  );
}

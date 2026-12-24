/**
 * Pure helpers for Desktop "设置 → 技能 → 本地" path display, source classification,
 * and risk-graded delete confirmation messages.
 */

/** 将工作区根路径与相对路径（POSIX）拼成当前平台路径 */
export function joinWorkspaceRelative(workspaceRoot, relativePosix) {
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
export function skillDirRelative(skillMdRelative) {
  const r = String(skillMdRelative || "").replace(/\\/g, "/");
  if (!r) return "";
  const i = r.lastIndexOf("/");
  return i >= 0 ? r.slice(0, i) : "";
}

export function skillSourceLabel(ss) {
  if (!ss || typeof ss !== "object") return null;
  const s = String(ss.source || "").toLowerCase();
  if (s === "clawhub") return "ClawHub";
  if (s === "github") return "GitHub";
  return null;
}

export function isLegacyWorkspaceSkillPath(skillMdRelative) {
  const norm = String(skillMdRelative || "")
    .replace(/\\/g, "/")
    .replace(/^\/+/, "");
  return norm.startsWith("skills/");
}

export function trashDestinationLabel(platform) {
  if (platform === "darwin") return "废纸篓";
  if (platform === "win32") return "回收站";
  return "系统回收站";
}

export function getLocalSkillDeleteKey(item) {
  const slug = String(item?.skill_slug || "").trim().toLowerCase();
  const rel = String(item?.skill_md_relative || "")
    .trim()
    .replace(/\\/g, "/")
    .toLowerCase();
  return `${slug}::${rel}`;
}

/**
 * Build a clear, risk-graded confirmation message for deleting a local skill folder.
 * Always displays the exact directory path, notes that all files/generated artifacts
 * inside the folder are removed together, and highlights extra risk for self-authored,
 * unmanaged, or legacy `skills/` directories.
 */
export function buildLocalSkillDeleteConfirmMessage({ item, workspaceRoot, platform = "" }) {
  const slug = String(item?.skill_slug || "").trim() || "该技能";
  const relMd = String(item?.skill_md_relative || "").trim();
  const relDir = skillDirRelative(relMd);
  const absDir = joinWorkspaceRelative(workspaceRoot, relDir);
  const src = skillSourceLabel(item?.skill_source);
  const legacy = isLegacyWorkspaceSkillPath(relMd);
  const trashName = trashDestinationLabel(platform);

  const lines = [
    `确认将本地技能「${slug}」移入${trashName}？`,
    "",
    `目标目录：${absDir || relDir || slug}`,
  ];
  if (relDir && absDir && absDir !== relDir) {
    lines.push(`相对路径：${relDir}`);
  }
  lines.push(
    "",
    `该目录下的所有文件、本地修改及生成物都将一并移入${trashName}（若移入${trashName}失败，不会退化为永久删除）。`,
  );

  if (!src) {
    lines.push(
      "",
      "⚠️ 注意：此技能为本机自建或非市场托管技能（无 ClawHub/GitHub 安装来源记录），移除后无法直接从技能市场一键重装，请确认目录内没有需要保留的自写代码或数据。",
    );
  } else {
    lines.push(
      "",
      `来源：${src}（技能本身可从 ${src} 重新安装，但目录内的本地修改或运行产物仍会一并移除）。`,
    );
  }

  if (legacy) {
    lines.push(
      "",
      "⚠️ 兼容路径提示：该技能位于工作区根目录 skills/ 下，可能与项目文件或其它工具共用，请务必核对目标目录路径。",
    );
  }

  return lines.join("\n");
}

/**
 * Shared state-machine driver for deleting one local skill from "设置 → 技能 → 本地".
 * Enforces:
 * - Single-flight guard via `inFlightRef` (prevents duplicate clicks / concurrent deletions)
 * - Confirmation cancel = no-op (zero IPC call)
 * - Missing Trash IPC channel = clear error, never falls back to permanent deletion
 * - Success refreshes list via `reload()`; failure preserves list and surfaces error
 */
export async function executeLocalSkillDelete({
  item,
  workspaceRoot,
  platform = "",
  inFlightRef,
  confirmFn,
  uninstallExecutorSkill,
  onStart,
  onSuccess,
  onError,
  onFinish,
  reload,
}) {
  if (inFlightRef?.current) {
    return { status: "busy" };
  }
  const slug = String(item?.skill_slug || "").trim();
  const relMd = String(item?.skill_md_relative || "").trim();
  if (!slug && !relMd) {
    onError?.("缺少技能标识，无法删除");
    return { status: "invalid" };
  }
  if (typeof uninstallExecutorSkill !== "function") {
    onError?.("当前运行中的客户端尚未加载本机废纸篓删除通道，请重启桌面端后再试（未执行永久删除）。");
    return { status: "unavailable" };
  }
  const confirmMsg = buildLocalSkillDeleteConfirmMessage({ item, workspaceRoot, platform });
  if (!confirmFn?.(confirmMsg)) {
    return { status: "cancelled" };
  }
  const key = getLocalSkillDeleteKey(item);
  if (inFlightRef) inFlightRef.current = true;
  onStart?.(key);
  try {
    const res = await uninstallExecutorSkill({
      ...(slug ? { skill_slug: slug } : {}),
      ...(relMd ? { skill_md_relative: relMd } : {}),
    });
    if (!res || res.ok !== true) {
      throw new Error(
        (res && typeof res.error === "string" && res.error) ||
          (res && typeof res.detail === "string" && res.detail) ||
          "删除失败（未执行永久删除）",
      );
    }
    const trashName = trashDestinationLabel(platform);
    onSuccess?.({
      slug,
      relMd,
      message: `已将「${slug || relMd}」移入${trashName}`,
      result: res,
    });
    if (typeof reload === "function") {
      await reload();
    }
    return { status: "deleted", result: res };
  } catch (err) {
    onError?.(err?.message || String(err));
    return { status: "failed", error: err?.message || String(err) };
  } finally {
    if (inFlightRef) inFlightRef.current = false;
    onFinish?.();
  }
}


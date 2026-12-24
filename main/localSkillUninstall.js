"use strict";

const fs = require("fs");
const path = require("path");

/**
 * Check whether `candidateRootReal` is strictly `<workspaceReal>/.flops/skills` or `<workspaceReal>/skills`,
 * and that none of the intermediate skill root segments is a symlink.
 */
function isVerifiedWorkspaceSkillRoot(workspaceRoot, skillRootAbs, { lstatSync, realpathSync }) {
  if (!workspaceRoot || !skillRootAbs) return false;
  if (workspaceRoot.includes("\0") || skillRootAbs.includes("\0")) return false;
  if (!path.isAbsolute(workspaceRoot) || !path.isAbsolute(skillRootAbs)) return false;

  let wsReal;
  let rootReal;
  try {
    wsReal = realpathSync(workspaceRoot);
    rootReal = realpathSync(skillRootAbs);
  } catch {
    return false;
  }

  const allowedSpecs = [
    [".flops", "skills"],
    ["skills"],
  ];
  for (const segs of allowedSpecs) {
    let cur = wsReal;
    let symlinkFound = false;
    let existsAll = true;
    for (const seg of segs) {
      cur = path.join(cur, seg);
      try {
        const st = lstatSync(cur);
        if (st.isSymbolicLink()) {
          symlinkFound = true;
          break;
        }
      } catch {
        existsAll = false;
        break;
      }
    }
    if (symlinkFound || !existsAll) continue;
    try {
      if (realpathSync(cur) === rootReal) {
        return true;
      }
    } catch {
      /* continue */
    }
  }
  return false;
}

/**
 * Local-only skill uninstall via OS Trash / Recycle Bin (`shell.trashItem`).
 *
 * Security invariants:
 * - Never trusts or consumes any raw filesystem path from renderer `payload`;
 *   forwards only `{ skill_slug, skill_md_relative }` to Core for authoritative validation.
 * - Re-verifies in main process before `trashItem`:
 *   1. skill root is strictly `<workspace>/.flops/skills` or `<workspace>/skills` (non-symlink);
 *   2. target is a real, non-symlink, direct 1-level child directory of that skill root;
 *   3. target contains a regular 1-level `SKILL.md` file.
 * - If OS Trash fails, returns `{ ok: false, trashed: false, error }` and NEVER silently
 *   falls back to permanent deletion (`rm` / `rmtree`).
 * - After moving to Trash, best-effort triggers Core WS `update_workspace_skills` sync.
 */
async function uninstallLocalSkillViaTrash({
  payload,
  resolveSkill,
  trashItem,
  syncWorkspaceSkills = null,
  lstatSync = fs.lstatSync,
  realpathSync = fs.realpathSync,
}) {
  const raw = payload && typeof payload === "object" ? payload : {};
  const skill_slug = typeof raw.skill_slug === "string" ? raw.skill_slug.trim() : "";
  const skill_md_relative =
    typeof raw.skill_md_relative === "string" ? raw.skill_md_relative.trim() : "";

  if (!skill_slug && !skill_md_relative) {
    return { ok: false, trashed: false, error: "缺少技能标识" };
  }
  if (skill_slug.includes("\0") || skill_md_relative.includes("\0")) {
    return { ok: false, trashed: false, error: "无效的技能标识" };
  }

  let resolved;
  try {
    resolved = await resolveSkill({
      ...(skill_slug ? { skill_slug } : {}),
      ...(skill_md_relative ? { skill_md_relative } : {}),
    });
  } catch (err) {
    return {
      ok: false,
      trashed: false,
      error: (err && err.message) || String(err) || "校验本地技能路径失败",
    };
  }

  if (!resolved || resolved.ok !== true) {
    return {
      ok: false,
      trashed: false,
      error: (resolved && typeof resolved.error === "string" && resolved.error) || "无效的本地技能路径",
    };
  }

  const skillDirAbs = typeof resolved.skill_dir_abs === "string" ? resolved.skill_dir_abs.trim() : "";
  const skillRootAbs = typeof resolved.skill_root_abs === "string" ? resolved.skill_root_abs.trim() : "";
  const workspaceRoot = typeof resolved.workspace_root === "string" ? resolved.workspace_root.trim() : "";
  const removedRelative = typeof resolved.removed_relative === "string" ? resolved.removed_relative.trim() : "";
  const resolvedSlug = typeof resolved.skill_slug === "string" ? resolved.skill_slug.trim() : skill_slug;

  if (!skillDirAbs || skillDirAbs.includes("\0") || !path.isAbsolute(skillDirAbs)) {
    return { ok: false, trashed: false, error: "本地技能路径校验失败" };
  }
  if (!isVerifiedWorkspaceSkillRoot(workspaceRoot, skillRootAbs, { lstatSync, realpathSync })) {
    return { ok: false, trashed: false, error: "技能根目录安全校验未通过，已阻止删除" };
  }

  let dirStat;
  try {
    dirStat = lstatSync(skillDirAbs);
  } catch {
    return { ok: false, trashed: false, error: "技能目录不存在" };
  }
  if (dirStat.isSymbolicLink()) {
    return { ok: false, trashed: false, error: "检测到软链接技能目录，已阻止自动删除；请手动移除该链接" };
  }
  if (!dirStat.isDirectory()) {
    return { ok: false, trashed: false, error: "目标路径不是有效目录" };
  }

  const parentDir = path.dirname(skillDirAbs);
  if (parentDir === skillDirAbs) {
    return { ok: false, trashed: false, error: "拒绝删除根目录" };
  }
  let parentReal;
  let rootReal;
  try {
    parentReal = realpathSync(parentDir);
    rootReal = realpathSync(skillRootAbs);
  } catch {
    return { ok: false, trashed: false, error: "技能父目录校验失败" };
  }
  if (parentReal !== rootReal) {
    return { ok: false, trashed: false, error: "目标不是技能根目录下的直接一级子目录，已阻止删除" };
  }

  const skillMdPath = path.join(skillDirAbs, "SKILL.md");
  let mdStat;
  try {
    mdStat = lstatSync(skillMdPath);
  } catch {
    return { ok: false, trashed: false, error: "目标目录缺少一级 SKILL.md，已阻止删除" };
  }
  if (!mdStat.isFile()) {
    return { ok: false, trashed: false, error: "目标目录 SKILL.md 不是常规文件，已阻止删除" };
  }

  if (typeof trashItem !== "function") {
    return {
      ok: false,
      trashed: false,
      error: "系统废纸篓能力不可用（未执行永久删除）",
    };
  }

  try {
    await trashItem(skillDirAbs);
  } catch (err) {
    const detail = (err && err.message) || String(err) || "未知错误";
    return {
      ok: false,
      trashed: false,
      error: `移入系统废纸篓失败（未执行永久删除）：${detail}`,
    };
  }

  let synced = false;
  if (typeof syncWorkspaceSkills === "function") {
    try {
      const syncRes = await syncWorkspaceSkills();
      synced = Boolean(syncRes && syncRes.synced);
    } catch {
      /* best-effort sync */
    }
  }

  return {
    ok: true,
    trashed: true,
    removed_relative: removedRelative,
    skill_slug: resolvedSlug,
    synced,
  };
}

module.exports = {
  isVerifiedWorkspaceSkillRoot,
  uninstallLocalSkillViaTrash,
};

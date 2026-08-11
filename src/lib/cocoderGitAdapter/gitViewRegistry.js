/**
 * 已挂载的 Git Graph 面板实例登记处 —— 供「Agent 跑了 git 写操作」的实时事件精确找到要刷新的面板。
 *
 * 为什么需要它：core 的 hostEvents 是按 channel 投递的，而 channel 是 CocoderGitView 实例私有的
 * 自增串（同一仓库可能在两个对话里各开一条 tab，路径不足以区分实例）。外部事件只知道
 * (deviceId, repoPath)，必须靠这张表反查出所有匹配实例的刷新句柄。
 *
 * 生命周期跟着组件走：挂载登记、卸载注销。用户没开 git tab 时表是空的，事件直接落空 —— 零开销。
 */

/** @type {Map<number, {deviceId: string, repoPath: string, refresh: (reason: string) => void}>} */
const _entries = new Map();
let _seq = 0;

/** 路径归一：去掉尾部分隔符、统一成正斜杠；Windows 再折成小写（盘符大小写与分隔符都可能不一致）。 */
function normalizePath(p) {
  let s = String(p || "").trim().replace(/\\/g, "/");
  while (s.length > 1 && s.endsWith("/")) s = s.slice(0, -1);
  // 带盘符的 Windows 路径大小写不敏感；POSIX 路径大小写敏感，不能一起折
  if (/^[a-zA-Z]:/.test(s)) s = s.toLowerCase();
  return s;
}

/**
 * 登记一个面板实例。
 * @returns {() => void} 注销函数（组件卸载时调）
 */
export function registerGitView({ deviceId, repoPath, refresh }) {
  if (typeof refresh !== "function") return () => {};
  _seq += 1;
  const id = _seq;
  _entries.set(id, {
    deviceId: String(deviceId || "").trim(),
    repoPath: normalizePath(repoPath),
    refresh,
  });
  return () => {
    _entries.delete(id);
  };
}

/**
 * 按 (deviceId, repoPath) 通知所有匹配的实例刷新；返回命中数量（0 = 用户没开这个仓库的面板）。
 * 同一仓库开了多条 tab（不同对话）时全部刷新。
 */
export function notifyGitWrite({ deviceId, repoPath, reason = "git_write" }) {
  const dev = String(deviceId || "").trim();
  const path = normalizePath(repoPath);
  if (!dev || !path) return 0;
  let hit = 0;
  for (const entry of Array.from(_entries.values())) {
    if (entry.deviceId !== dev || entry.repoPath !== path) continue;
    hit += 1;
    try {
      entry.refresh(reason);
    } catch (_e) {
      /* 单个实例刷新失败不影响其它实例 */
    }
  }
  return hit;
}

/** 仅供自测/诊断：当前登记的实例（deviceId + repoPath）。 */
export function listGitViews() {
  return Array.from(_entries.values()).map((e) => ({
    deviceId: e.deviceId,
    repoPath: e.repoPath,
  }));
}

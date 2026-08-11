/**
 * 已挂载的 Git Graph 面板实例登记处 —— 供「Agent 跑了 git 写操作」的事件精确找到要刷新的面板。
 *
 * 为什么需要它：core 的 hostEvents 按 channel 投递，而 channel 是 CocoderGitView 实例私有的
 * 自增串（同一仓库可能在两个对话里各开一条 tab，路径不足以区分实例）。外部只知道
 * (deviceId, 命令的工作目录)，必须靠这张表反查出所有匹配实例的刷新句柄。
 *
 * 它还顺带解决了「这条 git 命令属于哪个仓库」——前端没有文件系统、走不了 .git 向上查找，
 * 但这张表本来就记着当前开着哪些仓库根，反过来做**前缀匹配**即可（见 notifyGitWrite）。
 *
 * 生命周期跟着组件走：挂载登记、卸载注销。用户没开 git tab 时表是空的，事件直接落空——零开销。
 */

/** @type {Map<number, {deviceId: string, repoPath: string, refresh: (reason: string) => void}>} */
const _entries = new Map();
let _seq = 0;

/** 路径归一：反斜杠转正斜杠、去尾部分隔符；带盘符的 Windows 路径再折小写（大小写不敏感）。 */
function normalizePath(p) {
  let s = String(p || "").trim().replace(/\\/g, "/");
  while (s.length > 1 && s.endsWith("/")) s = s.slice(0, -1);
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
 * 通知「某执行端上、某个目录里发生了 git 写操作」，刷新所有覆盖该目录的面板。
 *
 * 匹配规则是**目录落在仓库根之内**（相等或以 `根/` 开头），而不是路径相等：命令常常跑在
 * 仓库子目录里（`cd repo/src && git commit`），按相等匹配就全漏了。
 * 子模块场景下父仓库与子模块两个面板会同时命中，这是对的——子模块提交后父仓库的
 * working tree 确实多出一条「子模块指针变了」。
 *
 * @returns {number} 命中并刷新的实例数（0 = 用户没开覆盖该目录的面板）
 */
export function notifyGitWrite({ deviceId, dir, reason = "git" }) {
  const dev = String(deviceId || "").trim();
  const target = normalizePath(dir);
  if (!dev || !target) return 0;
  let hit = 0;
  for (const entry of Array.from(_entries.values())) {
    if (entry.deviceId !== dev) continue;
    if (target !== entry.repoPath && !target.startsWith(`${entry.repoPath}/`)) continue;
    hit += 1;
    try {
      entry.refresh(reason);
    } catch (_e) {
      /* 单个实例刷新失败不影响其它实例 */
    }
  }
  return hit;
}

/** 仅供诊断：当前登记的实例。 */
export function listGitViews() {
  return Array.from(_entries.values()).map((e) => ({
    deviceId: e.deviceId,
    repoPath: e.repoPath,
  }));
}

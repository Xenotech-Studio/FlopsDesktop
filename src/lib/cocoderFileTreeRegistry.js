/**
 * 已挂载的 Cocoder 文件树实例登记处 —— 供「Agent 往磁盘写了东西」的事件找到要刷新的树。
 *
 * 为什么需要它：目录树把每个目录的 children 缓存在组件 state 里，而文件树面板是**按对话
 * 常驻**的（切走只是 display 翻转，实例不卸载）。于是 Agent 新建的文件不会出现在这棵树上，
 * 而在另一个对话里打开同一个文件夹却能看到——那是另一个实例，挂载时重新拉过。
 * 这张表让「写盘」事件能反向找到所有相关实例。
 *
 * 与 gitViewRegistry 同一个套路（前端在 tool_result 里认出 Agent 的写操作 → 注册表分发），
 * 刻意不新增执行端/服务端链路。区别是这里不做前缀匹配的仓库归属推断——树自己知道
 * 它加载了哪些目录，由它自行判定命中，注册表只负责广播。
 *
 * 生命周期跟着组件走：挂载登记、卸载注销。没开 Cocoder 时表是空的，事件直接落空——零开销。
 */

/** @type {Map<number, (evt: {deviceId: string, path: string, recursive: boolean, reason: string}) => void>} */
const _entries = new Map();
let _seq = 0;

/** 路径归一：反斜杠转正斜杠、去尾部分隔符；带盘符的 Windows 路径再折小写（大小写不敏感）。 */
export function normalizeTreePath(p) {
  let s = String(p || "").trim().replace(/\\/g, "/");
  while (s.length > 1 && s.endsWith("/")) s = s.slice(0, -1);
  if (/^[a-zA-Z]:/.test(s)) s = s.toLowerCase();
  return s;
}

/** 取父目录（已归一路径）。根（"/" 或 "C:"）返回自身。 */
export function parentTreePath(p) {
  const s = normalizeTreePath(p);
  const i = s.lastIndexOf("/");
  if (i < 0) return s;
  if (i === 0) return "/";
  return s.slice(0, i);
}

/**
 * 登记一棵树。
 * @param {(evt: {deviceId: string, path: string, recursive: boolean, reason: string}) => void} onFsWrite
 * @returns {() => void} 注销函数
 */
export function registerFileTree(onFsWrite) {
  if (typeof onFsWrite !== "function") return () => {};
  _seq += 1;
  const id = _seq;
  _entries.set(id, onFsWrite);
  return () => {
    _entries.delete(id);
  };
}

/**
 * 广播「某执行端上、某个路径被写过了」。
 *
 * @param {object} p
 * @param {string} p.deviceId 执行端
 * @param {string} p.path     被写的文件或目录的绝对路径
 * @param {boolean} [p.recursive] true = 连同该路径下所有已加载的子目录一起刷新
 *        （local_exec_command 只知道 cwd，命令可能在任意子目录里造文件）；
 *        false = 只刷该路径本身与它的父目录（local_write_file 这类明确知道落点的）
 * @param {string} [p.reason] 诊断用
 * @returns {number} 收到广播的树实例数（0 = 没开 Cocoder，正常情况）
 */
export function notifyFsWrite({ deviceId, path, recursive = false, reason = "write" }) {
  const dev = String(deviceId || "").trim();
  const target = normalizeTreePath(path);
  if (!dev || !target) return 0;
  let hit = 0;
  for (const fn of Array.from(_entries.values())) {
    hit += 1;
    try {
      fn({ deviceId: dev, path: target, recursive: !!recursive, reason });
    } catch (_e) {
      /* 单棵树处理失败不影响其它实例 */
    }
  }
  return hit;
}

/** 仅供诊断：当前登记的树数量。 */
export function countFileTrees() {
  return _entries.size;
}

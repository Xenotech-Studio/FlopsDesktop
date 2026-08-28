/**
 * Agent 往磁盘写了东西之后，刷新 Cocoder 目录树里受影响的目录。
 *
 * 纯前端，与 gitWriteToolWatch / dispatchCowriterAnchorSubdocsRefreshForToolResult 同一个
 * 位置、同一个套路（createAssistantChatStreamSession 的 tool_result 分支）：前端本来就能看到
 * Agent 的每一次工具调用，结果里带 device_id（server 对所有 local_* 结果统一注入）与落点路径，
 * 判一下就够了，不需要执行端做文件监听、也不需要服务端新事件。
 *
 * 只在**实时流**里触发：翻历史消息时工具早就是 completed 态，不会重放刷新——正合适。
 * 用户自己在树里的增删改走的是另外的局部更新路径，天然不会误触。
 *
 * 宁可漏报不可误报：漏了只是少刷一次（用户手动点刷新即可），误报是白发一趟 list_dirs。
 */
import { notifyFsWrite } from "../cocoder-ui-core/lib/cocoderFileTreeRegistry.js";

/**
 * 落点明确的写工具：结果里带被写文件/目录的绝对路径。
 * 只刷该路径本身与其父目录——这类工具不会在别处凭空造文件。
 * 注：local_edit_file 不在表内，它改的是已存在文件的内容，目录列表不变。
 */
const PATH_WRITE_TOOLS = {
  local_write_file: (r) => r.path || r.file_path,
  local_url_to_workspace_file: (r) => r.path || r.file_path,
  local_flowdrive_download: (r) => r.path || r.file_path,
  local_delete_file: (r) => r.path || r.file_path,
};

/** 目录级写工具：只知道工作目录，命令可能在任意子目录里造文件 → 递归刷已加载的子目录。 */
const CWD_WRITE_TOOLS = new Set(["local_exec_command"]);

function parseToolResultObject(result) {
  if (result && typeof result === "object" && !Array.isArray(result)) return result;
  if (typeof result === "string") {
    try {
      const o = JSON.parse(result);
      if (o && typeof o === "object" && !Array.isArray(o)) return o;
    } catch {
      /* ignore */
    }
  }
  return null;
}

/**
 * Agent 的一条工具调用跑完后：命中写工具就通知目录树刷新对应目录。
 *
 * @param {string} toolName
 * @param {unknown} rawResult tool_result 里的 result（可能是 JSON 字符串）
 * @returns {number} 收到通知的树实例数（0 = 没开 Cocoder / 不是写工具，正常情况）
 */
export function dispatchFileTreeRefreshForToolResult(toolName, rawResult) {
  const name = String(toolName || "").trim();
  if (!name.startsWith("local_")) return 0;
  const result = parseToolResultObject(rawResult);
  if (!result) return 0;
  // 工具自己报失败就别刷了：磁盘多半没变。
  if (result.ok === false || result.success === false) return 0;
  const deviceId = String(result.device_id || "").trim();
  if (!deviceId) return 0;

  const pick = PATH_WRITE_TOOLS[name];
  if (pick) {
    const path = String(pick(result) || "").trim();
    if (!path) return 0;
    return notifyFsWrite({ deviceId, path, recursive: false, reason: name });
  }

  if (CWD_WRITE_TOOLS.has(name)) {
    // 命令非零退出：多半没写成，跳过（与 gitWriteToolWatch 同口径）。
    // exit_code 缺失（后台任务等）同样跳过——不知道成没成就别白刷。
    if (Number(result.exit_code) !== 0) return 0;
    const cwd = String(result.cwd || "").trim();
    if (!cwd) return 0;
    return notifyFsWrite({ deviceId, path: cwd, recursive: true, reason: name });
  }

  return 0;
}

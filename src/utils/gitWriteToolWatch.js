/**
 * Agent 跑完一条改变仓库状态的 git 命令后，刷新对应的 Git Graph 面板。
 *
 * 纯前端：前端本来就能看到 Agent 的每一次工具调用（tool_result 事件里带 command / cwd /
 * device_id / exit_code），在这里判一下就够了，不需要执行端做词法分析、也不需要服务端新事件。
 * 与 dispatchCowriterAnchorSubdocsRefreshForToolResult 同一个位置、同一个套路
 * （createAssistantChatStreamSession 的 tool_result 分支）。
 *
 * 只在**实时流**里触发：翻历史消息时工具早就是 completed 态，不会重放刷新——正合适。
 * 用户自己在 git 面板里的操作不经过 Agent 工具调用，天然不会误触。
 *
 * 「这条命令属于哪个仓库」不在这里算：前端没有文件系统、走不了 .git 向上查找。
 * 改由 gitViewRegistry 反过来匹配——它知道当前开着哪些仓库根，只要命令的工作目录落在
 * 某个根之内就刷那个面板（见 notifyGitWrite 的前缀匹配）。
 */
import { notifyGitWrite } from "../cocoder-ui-core/lib/cocoderGitAdapter/gitViewRegistry.js";

/* ── git 子命令分类 ──────────────────────────────────────────────────────────
   宁可漏报不可误报：漏了只是少刷一次（用户手动刷即可），误报会让大仓库凭空重拉一趟 git log。*/

/** 无条件视为写操作 */
const ALWAYS_WRITE = new Set([
  "commit", "push", "pull", "fetch", "merge", "rebase", "reset", "revert",
  "cherry-pick", "cherrypick", "checkout", "switch", "restore", "am", "apply",
  "rm", "mv", "clean", "stash", "worktree", "notes", "prune", "gc", "repack",
  "filter-branch", "replace", "update-ref", "symbolic-ref",
]);

/** 明确只读——命中即跳过本段，别再往下猜 */
const READ_ONLY = new Set([
  "status", "log", "diff", "show", "blame", "grep", "ls-files", "ls-tree",
  "ls-remote", "cat-file", "rev-parse", "rev-list", "describe", "shortlog",
  "whatchanged", "bisect", "help", "version", "var", "check-ignore",
  "verify-commit", "verify-tag", "count-objects", "fsck", "annotate",
  "merge-base", "name-rev", "for-each-ref", "diff-tree", "diff-index", "config",
]);

/** 读写同名的子命令：必须见到明确的写标志/子动作才算写 */
const CONDITIONAL = {
  // `git branch -D x` 写、`git branch newname` 写、`git branch -a` 读
  branch: {
    write: new Set(["-d", "-D", "--delete", "-m", "-M", "--move", "-c", "-C", "--copy",
      "-u", "--set-upstream-to", "--unset-upstream", "--edit-description"]),
    read: new Set(["-l", "--list", "-a", "--all", "-r", "--remotes", "-v", "-vv", "--verbose",
      "--show-current", "--contains", "--merged", "--no-merged", "--points-at", "--format", "--sort"]),
    positionalIsWrite: true,
  },
  // `git tag v1` / `git tag -d v1` 写、`git tag -l` 与无参读
  tag: {
    write: new Set(["-a", "-s", "-d", "-D", "--delete", "-f", "--force", "-m", "-F", "-u"]),
    read: new Set(["-l", "--list", "--contains", "--points-at", "--merged", "--no-merged",
      "--format", "--sort", "-n"]),
    positionalIsWrite: true,
  },
  remote: { subverbs: new Set(["add", "remove", "rm", "rename", "set-url", "set-head", "set-branches", "prune", "update"]) },
  submodule: { subverbs: new Set(["update", "add", "sync", "deinit", "set-url", "set-branch", "absorbgitdirs", "init"]) },
};
/** git stash 的只读子动作 */
const STASH_READ = new Set(["list", "show"]);

/** git 全局选项（出现在子命令之前），带值的要多跳一个 token */
const GLOBAL_WITH_VALUE = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path"]);
const GLOBAL_BOOL = new Set(["--no-pager", "-P", "--paginate", "--bare", "--literal-pathspecs",
  "--no-replace-objects", "--no-optional-locks"]);

const SEPARATORS = ["&&", "||", ";", "|", "\n", "\r"];

/** 按 shell 连接符拆段，尊重引号。不求完备（不处理 $() 嵌套/here-doc），最坏是漏一次刷新。 */
function splitSegments(command) {
  const segs = [];
  let buf = "";
  let quote = null;
  for (let i = 0; i < command.length; ) {
    const ch = command[i];
    if (quote) {
      buf += ch;
      if (ch === quote && command[i - 1] !== "\\") quote = null;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      buf += ch;
      i += 1;
      continue;
    }
    const sep = SEPARATORS.find((s) => command.startsWith(s, i));
    if (sep) {
      segs.push(buf);
      buf = "";
      i += sep.length;
      continue;
    }
    buf += ch;
    i += 1;
  }
  segs.push(buf);
  return segs.map((s) => s.trim()).filter(Boolean);
}

/** 极简分词：按空白切、剥成对引号（不能因为引号没闭合就抛异常中断整条链路） */
function tokenize(segment) {
  const toks = [];
  let buf = "";
  let quote = null;
  for (const ch of segment) {
    if (quote) {
      if (ch === quote) quote = null;
      else buf += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (buf) {
        toks.push(buf);
        buf = "";
      }
      continue;
    }
    buf += ch;
  }
  if (buf) toks.push(buf);
  return toks;
}

function isGitExe(tok) {
  if (!tok) return false;
  let base = String(tok).replace(/\\/g, "/").split("/").pop().toLowerCase();
  if (base.endsWith(".exe")) base = base.slice(0, -4);
  return base === "git";
}

/** 从一段 token 里取 (子命令, 其后参数, -C 路径)；不是 git 命令返回 null */
function parseGitSegment(tokens) {
  let idx = 0;
  // 跳过前置 env 赋值（FOO=bar git ...）
  while (idx < tokens.length && tokens[idx].includes("=") && !tokens[idx].startsWith("-")) idx += 1;
  if (idx >= tokens.length || !isGitExe(tokens[idx])) return null;
  idx += 1;
  let dashC = null;
  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (!tok.startsWith("-")) break;
    if (tok.includes("=")) {
      if (tok.split("=", 1)[0] === "-C") dashC = tok.slice(tok.indexOf("=") + 1);
      idx += 1;
      continue;
    }
    if (GLOBAL_WITH_VALUE.has(tok)) {
      if (tok === "-C" && idx + 1 < tokens.length) dashC = tokens[idx + 1];
      idx += 2;
      continue;
    }
    idx += 1; // GLOBAL_BOOL 与未知全局选项都只跳自己
  }
  if (idx >= tokens.length) return null;
  return { sub: tokens[idx].toLowerCase(), args: tokens.slice(idx + 1), dashC };
}

function subcommandIsWrite(sub, args) {
  if (READ_ONLY.has(sub)) return false;
  if (sub === "stash") {
    const first = args.find((a) => !a.startsWith("-")) || "";
    return !STASH_READ.has(first.toLowerCase());
  }
  const rule = CONDITIONAL[sub];
  if (rule) {
    if (rule.subverbs) {
      const first = args.find((a) => !a.startsWith("-")) || "";
      return rule.subverbs.has(first.toLowerCase());
    }
    for (const a of args) {
      const name = a.split("=")[0];
      if (rule.write.has(name)) return true;
      if (rule.read.has(name)) return false;
      // 合并短选项（-dr）：任一字母命中写标志即算写
      if (a.length > 1 && a[0] === "-" && a[1] !== "-") {
        for (const letter of a.slice(1)) if (rule.write.has(`-${letter}`)) return true;
      }
    }
    return rule.positionalIsWrite ? args.some((a) => !a.startsWith("-")) : false;
  }
  return ALWAYS_WRITE.has(sub);
}

/** POSIX/Windows 通吃的「把相对路径接到基准目录后面」+ 规整 .. 与 . */
function joinPath(base, rel) {
  const r = String(rel).replace(/\\/g, "/");
  if (r.startsWith("/") || /^[a-zA-Z]:/.test(r)) return normalizeDots(r);
  const b = String(base || "").replace(/\\/g, "/").replace(/\/+$/, "");
  return normalizeDots(`${b}/${r}`);
}
function normalizeDots(p) {
  const isAbs = p.startsWith("/");
  const drive = /^([a-zA-Z]:)/.exec(p);
  const body = drive ? p.slice(2) : p;
  const out = [];
  for (const part of body.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (out.length) out.pop();
      continue;
    }
    out.push(part);
  }
  const joined = out.join("/");
  if (drive) return `${drive[1]}/${joined}`;
  return isAbs ? `/${joined}` : joined;
}

/**
 * 扫一条命令串，返回所有「写操作发生在哪个目录」（已去重）。
 *
 * `cd repo && git commit` 是 Agent 的主流写法（比 `git -C` 常见得多），所以要追踪 cd：
 * 整段就是一个 cd 时把基准目录挪过去，后续段沿用。更花哨的写法（子 shell / 变量路径 /
 * pushd）不追踪 —— 最坏漏一次刷新。
 *
 * @param {string} command 完整命令串
 * @param {string} cwd 命令的工作目录（tool_result 里执行端解析后的绝对路径）
 * @returns {{dir: string, verb: string}[]}
 */
export function detectGitWriteDirs(command, cwd) {
  const cmd = String(command || "");
  if (!cmd.trim()) return [];
  const out = [];
  const seen = new Set();
  let curCwd = String(cwd || "").replace(/\\/g, "/");
  for (const seg of splitSegments(cmd)) {
    const toks = tokenize(seg);
    if (toks.length && toks[0] === "cd") {
      const target = toks.slice(1).find((t) => !t.startsWith("-"));
      if (target) curCwd = joinPath(curCwd, target);
      continue;
    }
    const parsed = parseGitSegment(toks);
    if (!parsed) continue;
    if (!subcommandIsWrite(parsed.sub, parsed.args)) continue;
    const dir = parsed.dashC ? joinPath(curCwd, parsed.dashC) : curCwd;
    if (!dir || seen.has(dir)) continue;
    seen.add(dir);
    out.push({ dir, verb: parsed.sub });
  }
  return out;
}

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
 * Agent 的 local_exec_command 跑完后：命令里有 git 写操作就刷新对应的 Git Graph 面板。
 *
 * @param {string} toolName
 * @param {unknown} rawResult tool_result 里的 result（可能是 JSON 字符串）
 * @returns {number} 实际刷新的面板数（0 = 没开对应仓库的面板，正常情况）
 */
export function dispatchGitGraphRefreshForToolResult(toolName, rawResult) {
  if (String(toolName || "").trim() !== "local_exec_command") return 0;
  const result = parseToolResultObject(rawResult);
  if (!result) return 0;
  // 命令失败就别刷了：仓库多半没变，刷一趟纯属浪费。exit_code 缺失（后台任务等）同样跳过。
  if (Number(result.exit_code) !== 0) return 0;
  const deviceId = String(result.device_id || "").trim();
  const cwd = String(result.cwd || "").trim();
  const command = String(result.command || "");
  if (!deviceId || !cwd || !command) return 0;
  let hits = 0;
  for (const { dir, verb } of detectGitWriteDirs(command, cwd)) {
    hits += notifyGitWrite({ deviceId, dir, reason: verb });
  }
  return hits;
}

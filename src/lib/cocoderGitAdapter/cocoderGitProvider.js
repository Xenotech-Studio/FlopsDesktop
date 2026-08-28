/**
 * GitProvider 的 Cocoder 实现：把 git-util-ui-core 需要的每个 git 操作映射到
 * 执行端上的 git 命令（经 gitBatch 的「一次 exec 多命令 + 文件读回」通道）。
 *
 * 与 VSCodeGitUtil extension.ts 的对应关系：那边每个消息 handler 一组 runGit 调用，
 * 这边同一组命令合并成一个 batch（一次执行端往返），解析逻辑在 gitParse.js 逐一移植。
 * 数据形状与 core 契约（git-util-ui-core/README）严格对齐。
 *
 * 错误反馈：VS Code 版走 showErrorMessage；这里经 opts.notify 冒泡给 CocoderGitView
 * 的横幅。动作失败也照样 resolve 刷新后的数据（core 的 runPanelAction 若拿不到
 * resolve 会把 loading 永久挂起）。
 *
 * 执行端 OS 无关：批量命令通道按路径形态选后端（POSIX sh → gitBatch.js，Windows → gitBatchPs.js），
 * 两者协议与返回形状一致，本文件只组装 { args, cwd } / { ancestry } 这类与 shell 无关的命令。
 */

import { cocoderReadFile, pathBasename, timingLog, timingNow, cocoderTimingOn } from "../../cocoder-ui-core/lib/cocoderFs.js";
import { emitHostEvent } from "../../git-util-ui-core/hostEvents.js";
import { runGitBatch, isWindowsPath } from "./gitBatch.js";
import { runGitBatchPs } from "./gitBatchPs.js";
import {
  parseCommits,
  parseShaSet,
  parseBranches,
  parseLines,
  parseTags,
  parseSubmodules,
  parseRefsForGraph,
  parseLocalChanges,
  countStatusLines,
  parseNameStatus,
  parsePorcelainZPaths,
  parseSubmoduleShaFromLsTree,
  parseShaShortSubjectLog,
} from "./gitParse.js";

/* ── 账号级本地偏好（拉/推默认值、面板布局；对齐 VS Code 版的 globalState 语义）── */

const PREF_LAYOUT = "cocoderGit.layoutState";
const PREF_PULL = "cocoderGit.pullDefaults";
const PREF_PUSH_FORCE = "cocoderGit.pushForce";
const PREF_RESET_MODE = "cocoderGit.graphResetMode";

/** 「不是 Git 仓库」判定：git 的 fatal 文案，中英文两种（执行端的 git 可能被本地化）。
 *  英文："fatal: not a git repository (or any of the parent directories): .git"
 *  中文："fatal: 不是一个 git 仓库（或者任何父目录）：.git" —— 宽松匹配「不是…git…仓库/版本库」。 */
const NOT_A_REPO_RE = /not a git repository|不是(?:一个)?\s*git\s*(?:仓库|版本库)/i;

/** 绝对路径判定（POSIX /、Windows 盘符 C:/ 或 C:\、UNC \\host）：rev-parse --show-toplevel 的健全性检查。 */
const isAbsolutePath = (p) => {
  const s = String(p || "");
  return s.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(s) || s.startsWith("\\\\");
};

const readPref = (key, fallback) => {
  try {
    const v = window.localSettings?.get(key, fallback);
    return v === undefined || v === null ? fallback : v;
  } catch {
    return fallback;
  }
};
const writePref = (key, value) => {
  try {
    window.localSettings?.set(key, value);
  } catch {
    /* ignore */
  }
};

/* ── 命令模板 ── */

// 字段分隔符用 %x1f（git 展开为 0x1F）：命令串全程可见字符，输出文件里才出现控制符。
const LOG_FORMAT = "%H%x1f%P%x1f%h%x1f%an%x1f%ad%x1f%s";
const LOG_DATE = "--date=format:%Y-%m-%dT%H:%M";
const REFS_FMT_HEADS = "--format=%(objectname)|||%(refname:short)|||%(refname)";
const REFS_FMT_TAGS = "--format=%(refname:short)|||%(*objectname)|||%(objectname)";
const REFS_FMT_UPSTREAM = "--format=%(refname:short)|||%(upstream:short)";

/** commits 两条命令：log 窗口 + 求「窗口内且在 HEAD 祖先链上」的 sha（onCurrentBranch）。
 *  第二条交给传输层的 ancestry 命令（各后端自己实现交集算法，见 gitBatch.js 的命令说明）。
 *  root 参数保留是为了与其它 *Cmds 保持同一签名——ancestry 恒跑在 repo root 上。 */
function commitsCmds(root, { skip = 0, limit = 50 }, logIdx) {
  const logCmd = {
    args: [
      "log",
      "--all",
      `-${limit}`,
      ...(skip > 0 ? [`--skip=${skip}`] : []),
      `--format=${LOG_FORMAT}`,
      LOG_DATE,
    ],
  };
  return [logCmd, { ancestry: { logIdx } }];
}

const PANEL_CMD_COUNT = 12;

/** panelData 的 12 条命令（base 为它们在 batch 里的起始下标，供动作命令前置时偏移）。 */
function panelCmds(root, base) {
  return [
    ...commitsCmds(root, {}, base), // base+0 log, base+1 comm
    { args: ["branch"] }, // +2
    { args: ["remote"] }, // +3
    { args: ["for-each-ref", "refs/tags", "--format=%(refname:short)"] }, // +4
    { args: ["submodule", "status"] }, // +5
    { args: ["status", "--short", "-u"] }, // +6
    { args: ["for-each-ref", "refs/heads", "refs/remotes", REFS_FMT_HEADS] }, // +7
    { args: ["for-each-ref", "refs/tags", REFS_FMT_TAGS] }, // +8
    { args: ["rev-parse", "HEAD"] }, // +9
    { args: ["symbolic-ref", "HEAD", "-q"] }, // +10
    { args: ["for-each-ref", "refs/heads", REFS_FMT_UPSTREAM] }, // +11
  ];
}

/** localChangesData 的 7 条命令。 */
function localCmds() {
  return [
    { args: ["status", "--porcelain", "-u"] }, // +0
    { args: ["rev-parse", "-q", "HEAD"] }, // +1
    { args: ["log", "-1", "--format=%s"] }, // +2
    { args: ["log", "-1", "--format=%b"] }, // +3
    { args: ["diff-tree", "--no-commit-id", "--name-status", "-r", "HEAD"] }, // +4
    { args: ["rev-parse", "-q", "HEAD~1"] }, // +5
    { args: ["diff", "--cached", "--name-status", "HEAD~1"] }, // +6
  ];
}

/* ── 跨挂载 payload 缓存（按 deviceId + tab rootPath）──────────────────────────
 * provider 每次产出 panelData / localChangesData 都顺手写入这里（mount 首刷、动作刷新、
 * commit 收尾全覆盖）。git tab 池化后每条 tab 一个常驻实例、切 tab 不再重挂，但实例仍会在
 * 「对话切走 → 切回来」时重建：那时先读缓存瞬时铺满 core，再等真数据 revalidate，消除空窗。
 * 键用「tab 的 rootPath」（可能是子目录，未必是 rev-parse 解析后的 toplevel），与 CocoderGitView
 * 持有的 repoPath 对齐，避免查不中。 */
const _payloadCache = new Map(); // `${deviceId}\0${rootPath}` -> { panel?, local? }

/** Desktop 侧读缓存：命中返回 { panel?, local? }，未命中 null。 */
export function readGitPayloadCache(deviceId, rootPath) {
  return _payloadCache.get(`${String(deviceId || "")}\0${String(rootPath || "")}`) || null;
}

/* ── 已解析 repo root 的跨挂载缓存 ─────────────────────────────────────────────
 * 新建的 provider 要先跑一趟 `rev-parse --show-toplevel` 才能发出第一条真命令——那是一整次
 * 执行端往返，垫在这个实例的所有数据（面板/本地改动、选中文件的 diff）之前。仓库的 toplevel
 * 在一次会话里不会变，按 (deviceId, tab rootPath) 记住即可，键与 _payloadCache 同口径，
 * 于是「对话切走再切回」重建的 provider 直接省掉这一趟。
 * 目录中途不再是仓库的情况自愈：后续批次的输出会被 detectFatalFromResults 嗅出并 markFatal。 */
const _rootCache = new Map(); // `${deviceId}\0${rootPath}` -> toplevel 绝对路径

/* ── 文件 diff 缓存 ───────────────────────────────────────────────────────────
 * core 每次应用 localChangesData 都会给「自动选中的那个文件」重拉一次 diff（见 core
 * LocalChangesView.applyLocalChanges → fetchDiffFor），而 diff 内容此前完全不进缓存——于是实例
 * 重建（对话切走再切回）时文件列表/变更数虽然被缓存瞬时铺满，右侧 diff 面板却要再等一趟
 * git diff 往返才填上。这里把 diff 也纳入跨挂载缓存，重建后自动取用的那一发直接命中
 *（见 ctx.instantDiff），与列表同帧显示；紧随其后的首刷会再推一次 localChangesData，
 * core 据此重拉，那一发走真命令，内容随即被校正。
 * 有上限：diff 可以很大，超大的不进缓存，条目数满了按插入序淘汰。 */
const _diffCache = new Map(); // `${deviceId}\0${rootPath}\0${flags}\0${path}` -> content
const DIFF_CACHE_MAX_ENTRIES = 120;
const DIFF_CACHE_MAX_LEN = 256 * 1024;

/**
 * 创建绑定到 (session, deviceId, rootPath) 的 GitProvider——一条 git tab 一个实例，目标终生不变
 * （切 tab 只是另一个实例接管显示，见 CocoderPane 的 git tab 池）。
 * @param {object} opts { session, deviceId, rootPath, channel, notify?(message, level) }
 *   channel：本实例的 core 事件频道，provider 主动推 panelData/localChangesData 时带上，
 *   避免广播灌进池里其它仓库的面板。
 */
export function createCocoderGitProvider(opts) {
  const ctx = {
    session: opts.session,
    deviceId: String(opts.deviceId || ""),
    rootPath: String(opts.rootPath || ""),
    channel: opts.channel || undefined,
    notify: typeof opts.notify === "function" ? opts.notify : () => {},
    // reset 模式选择弹窗（Electron 无 window.prompt，由 CocoderGitView 注入）：
    // ({ ref, targetSha, defaultMode }) => Promise<'soft'|'mixed'|'hard'|null>
    pickResetMode: typeof opts.pickResetMode === "function" ? opts.pickResetMode : null,
    root: null, // rev-parse --show-toplevel 解析结果（缓存）
    rootPromise: null,
    fatal: null, // 「不是 Git 仓库」等致命错误的消息（一经判定即幂等，且已 onFatal 上报）
    submodulePaths: null, // Set<string>：最近一次 panel/submodule status 的子模块路径（discardFile 判定用）
    lastRemotes: [], // createTag push 用（reference 语义：remotes[0] || 'origin'）
    q: Promise.resolve(), // batch 串行队列：避免并发 exec 互相挤执行端
    // 「允许用缓存 diff 秒答一次」的一次性窗口：provider 刚建好时开（宿主 mount 后会推缓存的
    // localChangesData，core 据此自动取一次 diff），被第一发 diff 请求消费掉，首刷落地时也强制
    // 关闭。详见 _diffCache 说明。
    instantDiff: true,
  };

  const notify = (msg, level = "error") => ctx.notify(String(msg || ""), level);

  // 批量命令后端：Windows 执行端跑 PowerShell 脚本，其余跑 POSIX sh 脚本。执行端不上报 OS，
  // 只能从 tab 路径形态推断（rootPath 来自 list_dirs 的 absPath，Windows 上是 C:\… 反斜杠形态）。
  const runBatch = isWindowsPath(ctx.rootPath) ? runGitBatchPs : runGitBatch;

  // core 事件推送出口：一律带本实例频道，避免灌进池里其它仓库的面板（见 core hostEvents.js）。
  const emit = (name, payload) => emitHostEvent(name, payload, ctx.channel);

  // 跨挂载缓存的键。目标（deviceId + rootPath）在实例存活期内不变——一条 git tab 一个 provider，
  // 不再有热切换，故这里是个常量。
  const CACHE_KEY = `${ctx.deviceId}\0${ctx.rootPath}`;
  const cachePanel = (payload) => {
    _payloadCache.set(CACHE_KEY, { ...(_payloadCache.get(CACHE_KEY) || {}), panel: payload });
  };
  const cacheLocal = (payload) => {
    _payloadCache.set(CACHE_KEY, { ...(_payloadCache.get(CACHE_KEY) || {}), local: payload });
  };

  // diff 缓存键：同一文件在 staged / amend / fromLastCommitOnly 三种取法下是三份不同的 diff，
  // 全部编进 key，否则会拿另一种取法的内容秒答（比慢更糟）。
  const diffKey = (path, { staged, amend, fromLastCommitOnly }) =>
    `${CACHE_KEY}\0${staged ? "s" : "w"}${amend ? "a" : ""}${fromLastCommitOnly ? "1" : ""}\0${path}`;
  const cacheDiff = (k, content) => {
    if (typeof content !== "string" || content.length > DIFF_CACHE_MAX_LEN) return;
    if (_diffCache.has(k)) _diffCache.delete(k); // 重新插到末尾，保持「按插入序淘汰」的语义
    else if (_diffCache.size >= DIFF_CACHE_MAX_ENTRIES) _diffCache.delete(_diffCache.keys().next().value);
    _diffCache.set(k, content);
  };
  // 关掉「缓存秒答」窗口并返回它此前是否开着。一次性：只有 mount 后 core 自动取用的那一发能命中，
  // 之后用户在本仓库里点文件必须走真命令——那时缓存可能已被磁盘改动甩在后面，而单次点击没有
  // 后续的整包刷新来校正，秒答一份旧 diff 就再也改不回来了。
  const takeInstantDiff = () => {
    const v = ctx.instantDiff;
    ctx.instantDiff = false;
    return v;
  };

  // 致命错误上报（当前唯一来源：目标目录不是 Git 仓库）。幂等——宿主据此渲染友好错误面板
  // 并卸载 core <App>，此后不再有命令下发。onFatal 由 CocoderGitView 注入。
  const onFatal = typeof opts.onFatal === "function" ? opts.onFatal : () => {};
  const markFatal = (message) => {
    if (ctx.fatal) return;
    ctx.fatal = String(message || "不是 Git 仓库");
    try {
      onFatal(ctx.fatal);
    } catch {
      /* ignore */
    }
  };

  // 从一批命令输出里嗅探「不是 Git 仓库」：任一命令以非零码 + 该文案退出即判定。
  // 覆盖「运行中 .git 被删/移动」的兜底（首次 rev-parse 的判定见 ensureRoot）。
  const detectFatalFromResults = (results) => {
    if (ctx.fatal || !Array.isArray(results)) return;
    for (const r of results) {
      if (r && r.code !== 0 && NOT_A_REPO_RE.test(r.out || "")) {
        markFatal(`不是 Git 仓库：${ctx.rootPath}`);
        return;
      }
    }
  };

  // 读操作统一出口：任何异常（含 ensureRoot 对非仓库/离线的 reject）都收敛成 resolve(null)，
  // 绝不 reject。core 的读消费方（getLocalChanges/getCommitFiles/getFileDiff…）的 .then 均做了
  // `msg && …` 空值兜底，但都【没有 .catch】——一旦 reject 就会冒泡成 webpack dev 全屏 error
  // overlay（把宿主 tab 栏 / 关闭按钮一并盖掉、用户被困）。失败原因已由 ensureRoot 的横幅 /
  // onFatal 面板呈现，这里静默返回 null 即可。
  const safeRead = (fn) => async (...args) => {
    try {
      return await fn(...args);
    } catch {
      return null;
    }
  };

  const enqueue = (fn) => {
    const p = ctx.q.then(fn, fn);
    ctx.q = p.then(
      () => {},
      () => {},
    );
    return p;
  };

  /** 跑一批命令（串行队列内）。cwd 默认 repo root。 */
  const batch = (cmds, { repoPath } = {}) => {
    return enqueue(async () => {
      const root = repoPath || (await ensureRoot());
      const results = await runBatch({ session: ctx.session, deviceId: ctx.deviceId, repoPath: root, cmds });
      // 仅当整批命令都跑在 root（无 repoPath 覆写、无逐条 cwd）时才嗅探致命错误。子模块 diff /
      // 递归 pull 会对子目录发命令，未初始化的子模块同样报「不是 Git 仓库」，那是局部状态、不代表
      // 用户打开的顶层目录非仓库——扫描全量结果会把整窗口误判为 fatal。
      if (!repoPath && (cmds || []).every((c) => !c.cwd)) detectFatalFromResults(results);
      return results;
    });
  };

  /** 单命令便捷（recursive pull 等 JS 驱动的多步流程用）。 */
  const runOne = async (repoPath, args) => {
    const [r] = await batch([{ args }], { repoPath });
    return r;
  };

  async function ensureRoot() {
    if (ctx.root) return ctx.root;
    if (ctx.fatal) throw new Error(ctx.fatal); // 已判定非仓库：直接失败，不再往执行端发命令
    // 本会话解析过这个目标：直接复用，省掉垫在所有数据前面的那趟 rev-parse（见 _rootCache）
    const known = _rootCache.get(CACHE_KEY);
    if (known) {
      ctx.root = known;
      return known;
    }
    if (!ctx.rootPromise) {
      const { deviceId, rootPath } = ctx;
      ctx.rootPromise = (async () => {
        const [r] = await runBatch({
          session: ctx.session,
          deviceId,
          repoPath: rootPath,
          cmds: [{ args: ["rev-parse", "--show-toplevel"], cwd: rootPath }],
        });
        const top = (r.out || "").trim().split(/\r?\n/)[0] || "";
        // 绝对路径判定要认 Windows 形态：--show-toplevel 在 Windows 上给的是 `C:/Projects/x`（正斜杠）。
        if (r.code !== 0 || !isAbsolutePath(top)) {
          // 区分「不是 Git 仓库」（致命：markFatal → 宿主渲染友好面板）与其它失败（执行端
          // 离线/权限等，可重试：仅横幅提示、不 markFatal）。中英文两种 git 文案都判。
          const out = (r.out || "").trim();
          if (NOT_A_REPO_RE.test(out)) {
            const msg = `不是 Git 仓库：${rootPath}`;
            markFatal(msg);
            throw new Error(msg);
          }
          throw new Error(out ? `无法解析仓库根目录：${out.slice(0, 200)}` : `无法解析仓库根目录：${rootPath}`);
        }
        ctx.root = top;
        _rootCache.set(CACHE_KEY, top);
        return top;
      })();
      ctx.rootPromise.catch((e) => {
        ctx.rootPromise = null; // 失败可重试（如执行端临时离线）
        if (!ctx.fatal) notify(e?.message || e); // 致命错误由 onFatal 驱动持久面板，不再叠横幅
      });
    }
    return ctx.rootPromise;
  }

  /* ── payload 组装 ── */

  function pullDefaults() {
    const v = readPref(PREF_PULL, null) || {};
    return { pullRebase: v.rebase === true, pullStash: v.stash === true, pullTags: v.tags === true };
  }

  function buildPanelPayload(results, base, root) {
    const r = (i) => results[base + i] || { out: "", code: -1 };
    const branchData = parseBranches(r(2).out);
    const submodules = parseSubmodules(r(5).out);
    ctx.submodulePaths = new Set(submodules.map((s) => s.path));
    const remotes = parseLines(r(3).out);
    ctx.lastRemotes = remotes;
    const payload = {
      type: "panelData",
      commits: parseCommits(r(0).out, parseShaSet(r(1).out)),
      currentBranch: branchData.currentBranch,
      branches: branchData.branches,
      remotes,
      tags: parseTags(r(4).out),
      submodules,
      localChangesCount: countStatusLines(r(6).out),
      refsForGraph: parseRefsForGraph({
        headsRemotesOut: r(7).out,
        tagsOut: r(8).out,
        headOut: r(9).code === 0 ? r(9).out : "",
        symRefOut: r(10).code === 0 ? r(10).out : "",
        upstreamOut: r(11).out,
      }),
      repoName: pathBasename(root) || root,
      repoTabLabel: root.length > 40 ? `${root.slice(0, 37)}...` : root,
      version: "",
      ...pullDefaults(),
      pushForce: readPref(PREF_PUSH_FORCE, false) === true,
      layoutState: readPref(PREF_LAYOUT, null) || {},
    };
    cachePanel(payload);
    return payload;
  }

  function buildLocalPayload(results, base) {
    const r = (i) => results[base + i] || { out: "", code: -1 };
    const { unstaged, staged } = parseLocalChanges(r(0).out);
    const hasHead = r(1).code === 0 && r(1).out.trim() !== "";
    const lastCommitInfo = hasHead
      ? {
          subject: r(2).code === 0 ? r(2).out.trim() : "",
          description: r(3).code === 0 ? r(3).out.trim() : "",
          files: parseNameStatus(r(4).out),
        }
      : undefined;
    const hasParent = r(5).code === 0 && r(5).out.trim() !== "";
    const stagedForAmend = hasParent ? parseNameStatus(r(6).out) : undefined;
    const payload = {
      type: "localChangesData",
      unstaged,
      staged,
      localChangesCount: countStatusLines(r(0).out),
      lastCommitInfo,
      stagedForAmend,
    };
    cacheLocal(payload);
    return payload;
  }

  async function refreshPanel() {
    const root = await ensureRoot();
    const results = await batch(panelCmds(root, 0));
    return buildPanelPayload(results, 0, root);
  }

  async function refreshLocal() {
    await ensureRoot();
    const results = await batch(localCmds());
    // 真数据落地即关秒答窗：core 收到它会重拉选中文件的 diff，那一发必须走真命令。空仓库/无选中时
    // 没有任何 diff 请求来消费窗口，不在这里关就会一直开着、留给用户的第一次点击（见 takeInstantDiff）。
    ctx.instantDiff = false;
    return buildLocalPayload(results, 0);
  }

  /** panelData + localChangesData 一次 batch 拉齐（19 条命令一趟往返）。 */
  async function refreshAll() {
    const _t0 = cocoderTimingOn() ? timingNow() : 0;
    const _rootWasCached = Boolean(ctx.root || _rootCache.get(CACHE_KEY));
    const root = await ensureRoot();
    const _tRoot = cocoderTimingOn() ? timingNow() : 0;
    timingLog(`gitGraph.refreshAll ensureRoot=${(_tRoot - _t0).toFixed(0)}ms rootCached=${_rootWasCached}`);
    const results = await batch([...panelCmds(root, 0), ...localCmds()]);
    ctx.instantDiff = false; // 理由同 refreshLocal
    timingLog(
      `gitGraph.refreshAll TOTAL=${(timingNow() - _t0).toFixed(0)}ms (batch19=${(timingNow() - _tRoot).toFixed(0)}ms) — ` +
        `exec_command 计数：rev-parse ${_rootWasCached ? 0 : 1} + 19cmd批 1 = ${_rootWasCached ? 1 : 2} 发（另 fire&forget 清理 ${_rootWasCached ? 1 : 2} 发）`,
    );
    return { panel: buildPanelPayload(results, 0, root), local: buildLocalPayload(results, PANEL_CMD_COUNT) };
  }

  /* ── 首刷合批 ──────────────────────────────────────────────────────────────
   * core 挂载时会各拉一次：LocalChangesView（子）的 mount 效应先跑 getLocalChanges，App（父）的
   * 后跑 getPanelData。两发都进 ctx.q 串行队列 → 两趟执行端往返，冷启动等待白白翻倍。它们同处
   * 一次 passive effect flush（中间无 await），故用一个微任务把这一 tick 内到齐的调用并成一批。
   * 只覆盖首批飞行中的那一段（期间用户抢先点的刷新也并进来），落地即关——之后 getPanelData 各拉
   * 各的，否则刷新 commit 图会顺带白拉 7 条 local changes 命令。 */
  let firstLoad = null; // Promise<{panel,local}|null> | null
  let firstLoadDone = false;
  const joinFirstLoad = () => {
    if (firstLoadDone) return null;
    if (!firstLoad) {
      firstLoad = Promise.resolve()
        .then(refreshAll)
        .catch(() => null);
      firstLoad.then(() => {
        firstLoadDone = true;
        firstLoad = null;
      });
    }
    return firstLoad;
  };

  /** 动作 + panel 刷新合并为一个 batch；动作失败 → notify（照样返回刷新后的 panel）。 */
  async function actionThenPanel(actionCmds, { failLabel } = {}) {
    const root = await ensureRoot();
    const results = await batch([...actionCmds, ...panelCmds(root, actionCmds.length)]);
    for (let i = 0; i < actionCmds.length; i += 1) {
      if (results[i].code !== 0) {
        notify(`${failLabel || "git 命令"}失败：${(results[i].out || "").trim().slice(0, 300)}`);
        break;
      }
    }
    return buildPanelPayload(results, actionCmds.length, root);
  }

  /** 动作 + local changes 刷新合并为一个 batch（暂存区操作的统一出口）。 */
  async function actionThenLocal(actionCmds, { failLabel, allowFailRetry } = {}) {
    await ensureRoot();
    const results = await batch([...actionCmds, ...localCmds()]);
    const failed = actionCmds.length > 0 && results[0].code !== 0;
    if (failed && allowFailRetry && allowFailRetry.test(results[0].out || "")) {
      return null; // 交调用方走 fallback（amend 的 HEAD~1 → HEAD 降级）
    }
    if (failed) {
      notify(`${failLabel || "git 命令"}失败：${(results[0].out || "").trim().slice(0, 300)}`);
    }
    return buildLocalPayload(results, actionCmds.length);
  }

  async function getSubmodulePathsCached() {
    if (ctx.submodulePaths) return ctx.submodulePaths;
    const r = await runOne(await ensureRoot(), ["submodule", "status"]);
    ctx.submodulePaths = new Set(parseSubmodules(r.out).map((s) => s.path));
    return ctx.submodulePaths;
  }

  /* ── recursive pull（移植 extension.ts；JS 驱动多次往返，用户触发的长操作可接受）── */

  const joinPath = (a, b) => `${String(a).replace(/\/+$/, "")}/${String(b).replace(/^\/+/, "")}`;

  async function fetchTagsAndPrune(repoPath, remote) {
    const r = await runOne(repoPath, ["fetch", "--prune", "--prune-tags", remote]);
    const out = (r.out || "").trim().slice(0, 300);
    return { success: r.code === 0, message: out || (r.code === 0 ? "已同步并 prune（无变化）" : "tags 同步失败") };
  }

  async function loadSubmodulesAt(repoPath) {
    const r = await runOne(repoPath, ["submodule", "status"]);
    return parseSubmodules(r.out);
  }

  async function detectMainBranch(repoPath) {
    const symRef = await runOne(repoPath, ["symbolic-ref", "refs/remotes/origin/HEAD"]);
    if (symRef.code === 0) {
      const m = symRef.out.trim().match(/^refs\/remotes\/origin\/(.+)$/);
      if (m) return m[1];
    }
    const local = await runOne(repoPath, ["for-each-ref", "refs/heads", "--format=%(refname:short)"]);
    if (local.code === 0) {
      const list = parseLines(local.out);
      if (list.includes("main")) return "main";
      if (list.includes("master")) return "master";
    }
    return "main";
  }

  async function pullCurrentBranchInRepo(repoPath, level, rootPath) {
    const relPath = repoPath === rootPath ? "（顶层）" : repoPath.slice(rootPath.length).replace(/^\//, "");
    const symRef = await runOne(repoPath, ["symbolic-ref", "--short", "HEAD"]);
    if (symRef.code !== 0) {
      return { repoPath: relPath, level, branch: null, success: false, skipped: true, message: "detached HEAD，已跳过" };
    }
    const branch = symRef.out.trim();
    const remoteResult = await runOne(repoPath, ["config", `branch.${branch}.remote`]);
    const remote = remoteResult.code === 0 && remoteResult.out.trim() ? remoteResult.out.trim() : "origin";
    const pullResult = await runOne(repoPath, ["pull", remote, branch]);
    const msg = (pullResult.out || "").trim().slice(0, 300);
    const item = {
      repoPath: relPath,
      level,
      branch,
      success: pullResult.code === 0,
      skipped: false,
      message: msg || (pullResult.code === 0 ? "Already up to date." : "Pull failed"),
    };
    if (pullResult.code === 0) {
      const tagsRes = await fetchTagsAndPrune(repoPath, remote);
      item.tagsSuccess = tagsRes.success;
      item.tagsMessage = tagsRes.message;
    }
    return item;
  }

  async function getAllRepoPathsRecursive(repoPath, level = 0) {
    const result = [{ path: repoPath, level }];
    const subs = await loadSubmodulesAt(repoPath);
    for (const sub of subs) {
      const nested = await getAllRepoPathsRecursive(joinPath(repoPath, sub.path), level + 1);
      result.push(...nested);
    }
    return result;
  }

  /** 「标准」递归 pull：顶层 pull 当前分支；每层子模块 stash 保命 → force checkout 主分支 →
   *  reset --hard 到父仓库指针（force-align；ahead commit 靠 reflog 找回）。语义同参考实现。 */
  async function pullRecursiveStandard(repoPath, expectedSha, level, rootPath, results) {
    const relPath = repoPath === rootPath ? "（顶层）" : repoPath.slice(rootPath.length).replace(/^\//, "");
    notify(`Recursive Pull：${relPath}…`, "info");

    if (expectedSha === null) {
      const symRef = await runOne(repoPath, ["symbolic-ref", "--short", "HEAD"]);
      if (symRef.code !== 0) {
        results.push({ repoPath: relPath, level, branch: null, success: false, skipped: true, message: "detached HEAD，跳过整棵子树" });
        return;
      }
      const branch = symRef.out.trim();
      const remoteResult = await runOne(repoPath, ["config", `branch.${branch}.remote`]);
      const remote = remoteResult.code === 0 && remoteResult.out.trim() ? remoteResult.out.trim() : "origin";
      const pullResult = await runOne(repoPath, ["pull", remote, branch]);
      const msg = (pullResult.out || "").trim().slice(0, 300);
      const item = {
        repoPath: relPath,
        level,
        branch,
        success: pullResult.code === 0,
        skipped: false,
        message: msg || (pullResult.code === 0 ? "Already up to date." : "Pull failed"),
      };
      results.push(item);
      if (pullResult.code !== 0) return;
      const tagsRes = await fetchTagsAndPrune(repoPath, remote);
      item.tagsSuccess = tagsRes.success;
      item.tagsMessage = tagsRes.message;
    } else {
      const mainBranch = await detectMainBranch(repoPath);
      await runOne(repoPath, ["fetch"]);

      const verify = await runOne(repoPath, ["cat-file", "-e", `${expectedSha}^{commit}`]);
      if (verify.code !== 0) {
        results.push({
          repoPath: relPath,
          level,
          branch: mainBranch,
          success: false,
          skipped: false,
          message: `父仓库指针 ${expectedSha.slice(0, 7)} 在仓库内找不到（fetch 后仍不可达），跳过整棵子树`,
        });
        return;
      }

      const aheadCheck = await runOne(repoPath, ["rev-list", "--count", `${expectedSha}..refs/heads/${mainBranch}`]);
      const aheadCount = aheadCheck.code === 0 ? parseInt(aheadCheck.out.trim() || "0", 10) : 0;

      const dirtyCheckZ = await runOne(repoPath, ["status", "--porcelain", "-z", "--untracked-files=no", "--ignore-submodules=all"]);
      const dirtyPaths = dirtyCheckZ.code === 0 ? parsePorcelainZPaths(dirtyCheckZ.out) : [];

      let stashShortSha = null;
      if (dirtyPaths.length > 0) {
        const stashMsg = `CocoderGitUtil Recursive Pull auto-stash @ ${new Date().toISOString()} (${relPath})`;
        const stashRes = await runOne(repoPath, ["stash", "push", "-m", stashMsg, "--", ...dirtyPaths]);
        if (stashRes.code !== 0) {
          results.push({
            repoPath: relPath,
            level,
            branch: mainBranch,
            success: false,
            skipped: true,
            message: `工作区有 ${dirtyPaths.length} 处改动且 stash 失败（${(stashRes.out || "").trim().slice(0, 200)}），跳过避免丢失`,
          });
          return;
        }
        const stashRev = await runOne(repoPath, ["rev-parse", "stash@{0}"]);
        stashShortSha = stashRev.code === 0 ? stashRev.out.trim().slice(0, 7) : null;
      }

      const checkoutResult = await runOne(repoPath, ["checkout", "-f", mainBranch]);
      if (checkoutResult.code !== 0) {
        results.push({
          repoPath: relPath,
          level,
          branch: mainBranch,
          success: false,
          skipped: false,
          message: `checkout ${mainBranch} 失败: ${(checkoutResult.out || "").trim().slice(0, 200)}`,
        });
        return;
      }

      const resetResult = await runOne(repoPath, ["reset", "--hard", expectedSha]);
      const resetMsg = (resetResult.out || "").trim().slice(0, 300);
      const forceParts = [];
      if (dirtyPaths.length > 0) {
        forceParts.push(`已 stash ${dirtyPaths.length} 处工作区改动${stashShortSha ? `（${stashShortSha}，stash@{0}）` : ""}`);
      }
      if (aheadCount > 0) forceParts.push(`丢弃 ${aheadCount} 条 ahead commit（reflog 可恢复）`);
      const forced = forceParts.length > 0;
      const item = {
        repoPath: relPath,
        level,
        branch: mainBranch,
        success: resetResult.code === 0,
        skipped: false,
        message:
          resetResult.code === 0
            ? `已${forced ? "强制 " : ""}reset ${mainBranch} → ${expectedSha.slice(0, 7)}${forced ? `（${forceParts.join("；")}）` : ""}${resetMsg ? `（${resetMsg.slice(0, 80)}）` : ""}`
            : `reset --hard 失败: ${resetMsg.slice(0, 200)}`,
      };
      results.push(item);
      if (resetResult.code !== 0) return;
      const tagsRes = await fetchTagsAndPrune(repoPath, "origin");
      item.tagsSuccess = tagsRes.success;
      item.tagsMessage = tagsRes.message;
    }

    const subs = await loadSubmodulesAt(repoPath);
    for (const sub of subs) {
      const lsTree = await runOne(repoPath, ["ls-tree", "HEAD", "--", sub.path]);
      if (lsTree.code !== 0 || !lsTree.out.trim()) continue;
      const subSha = parseSubmoduleShaFromLsTree(lsTree.out);
      if (!subSha) continue;
      await pullRecursiveStandard(joinPath(repoPath, sub.path), subSha, level + 1, rootPath, results);
    }
  }

  function summarizeRecursive(results, label) {
    const ok = results.filter((r) => r.success).length;
    const failed = results.filter((r) => !r.success && !r.skipped).length;
    const skipped = results.filter((r) => r.skipped).length;
    const summary = `${label} 完成：${ok} 成功${skipped ? `，${skipped} 跳过` : ""}${failed ? `，${failed} 失败` : ""}`;
    // 明细进 console（VS Code 版是 OutputChannel；桌面端横幅只放摘要）
    // eslint-disable-next-line no-console
    console.log(`[CocoderGit] ${label} 明细`, results);
    notify(summary, failed > 0 ? "error" : "info");
  }

  /* ── GitProvider 契约实现 ── */

  const api = {
    // ---- 只读 / 数据获取 ----
    getPanelData: async () => {
      const combo = joinFirstLoad();
      if (!combo) return refreshPanel();
      const d = await combo;
      return d ? d.panel : null;
    },

    getLocalChanges: async () => {
      const combo = joinFirstLoad();
      if (!combo) return refreshLocal();
      const d = await combo;
      return d ? d.local : null;
    },

    loadMoreCommits: async ({ skip, limit } = {}) => {
      const root = await ensureRoot();
      const s = Math.max(0, Number(skip) || 0);
      const l = Math.max(1, Math.min(1000, Number(limit) || 200));
      const results = await batch(commitsCmds(root, { skip: s, limit: l }, 0));
      const commits = parseCommits(results[0].out, parseShaSet(results[1].out));
      return { type: "moreCommits", skip: s, limit: l, commits, hasMore: commits.length === l };
    },

    getCommitFiles: async (sha) => {
      const s = String(sha || "").trim();
      // 同一趟 batch 里连着预取首个文件的 diff（showFirstFile 读 diff-tree 输出的首行文件名再 show）：
      // 点开提交后宿主会自动选中首个文件并拉它的 diff，合批省掉第二趟 exec_command——Windows 上一趟 exec
      // 冷启 PowerShell ~2s，两趟就是点开提交要等 ~4s 的主因。
      const [r, rDiff] = await batch([
        { args: ["diff-tree", "--no-commit-id", "--name-only", "-r", s] },
        { showFirstFile: { sha: s, filesIdx: 0 } },
      ]);
      const paths = r.code === 0 ? parseLines(r.out) : [];
      // 预取的 diff 内容口径与 getCommitFileDiff 完全一致（成功时去掉前导空白）；仅在干净成功且有文件时给出，
      // 否则置 null，宿主退回正常的 getCommitFileDiff 逐个拉。
      let firstFileDiff = null;
      if (paths.length && rDiff && rDiff.code === 0) {
        firstFileDiff = { path: paths[0], content: (rDiff.out || "").replace(/^\s+/, "") };
      }
      return { type: "commitFiles", sha: s, paths, firstFileDiff };
    },

    getCommitFileDiff: async (sha, path) => {
      const s = String(sha || "").trim();
      const p = String(path || "").trim();
      const [r] = await batch([{ args: ["show", "--format=", s, "--", p] }]);
      const content = r.code === 0 ? (r.out || "").replace(/^\s+/, "") : `（无法读取）\n${r.out || ""}`;
      return { type: "commitFileDiff", sha: s, path: p, content };
    },

    getFileDiff: async ({ path, staged, status, amend, fromLastCommitOnly } = {}) => {
      const p = String(path || "").trim();
      // 实例重建后 core 自动取用的那一发：命中缓存就同步答，让 diff 与文件列表同帧出现，不再让
      // 空 diff 面板挂在屏幕上等一趟往返。紧随其后的首刷会推 localChangesData，
      // core 据此重拉一次——那一发窗口已关、走真命令，内容随即校正。
      const dkey = diffKey(p, { staged, amend, fromLastCommitOnly });
      if (takeInstantDiff()) {
        const hit = _diffCache.get(dkey);
        if (hit != null) return { type: "fileDiff", path: p, staged: !!staged, content: hit };
      }
      const root = await ensureRoot();
      // 未跟踪文件无 index 版本，git diff 无输出：读工作区内容合成「新文件」diff（同参考实现）。
      if (!staged && status === "??") {
        let content;
        try {
          const r = await cocoderReadFile({ session: ctx.session, deviceId: ctx.deviceId, path: joinPath(root, p) });
          const raw = r.content || "";
          if (raw.includes("\0") || raw.includes("�")) {
            content = "（二进制文件，无法以 diff 展示）";
          } else {
            const lines = raw.split(/\r?\n/);
            content = ["--- /dev/null", `+++ b/${p}`, ...lines.map((l) => "+" + (l ? " " + l : ""))].join("\n");
          }
        } catch (e) {
          content = `（无法读取文件）${e?.message || e}`;
          return { type: "fileDiff", path: p, staged: false, content }; // 读失败不进缓存
        }
        cacheDiff(dkey, content);
        return { type: "fileDiff", path: p, staged: false, content };
      }
      let args;
      if (staged && amend) {
        // amend 视图：上一 commit 独有的文件用 show HEAD；否则 HEAD~1→index 的合并 diff
        args = fromLastCommitOnly ? ["show", "HEAD", "--", p] : ["diff", "--cached", "HEAD~1", "--", p];
      } else if (staged) {
        args = ["diff", "--cached", "--", p];
      } else {
        args = ["diff", "--", p];
      }
      const [r] = await batch([{ args }]);
      const content = r.code !== 0 ? `（无法读取）\n${r.out || ""}` : r.out || "";
      if (r.code === 0) cacheDiff(dkey, content); // 失败输出不进缓存：下次切回来该重试，不该秒答一句报错
      return { type: "fileDiff", path: p, staged: !!staged, content };
    },

    getSubmoduleDiff: async ({ path, staged } = {}) => {
      // 子模块 diff 不进缓存（多趟命令合成、成本也不在这条路上），但同样消费掉秒答窗口：
      // 切换后自动选中的若是子模块，窗口不能留给用户之后在本仓库里点的第一个普通文件。
      takeInstantDiff();
      const subPath = String(path || "").trim();
      const root = await ensureRoot();
      const subDir = joinPath(root, subPath);

      const round1 = await batch([
        { args: ["ls-tree", "HEAD", "--", subPath] },
        { args: ["ls-files", "-s", "--", subPath] },
        { args: ["rev-parse", "HEAD"], cwd: subDir },
      ]);
      let headInSuper = null;
      let indexInSuper = null;
      let submoduleHead = null;
      const headSha = parseSubmoduleShaFromLsTree(round1[0].out);
      if (headSha) headInSuper = { sha: headSha, shortSha: headSha.slice(0, 7) };
      const indexLine = (round1[1].out || "").trim().split(/\r?\n/)[0] || "";
      const im = indexLine.match(/^160000\s+([0-9a-f]+)\s+/i);
      if (im) indexInSuper = { sha: im[1], shortSha: im[1].slice(0, 7) };
      if (round1[2].code === 0 && round1[2].out.trim()) {
        const sha = round1[2].out.trim();
        submoduleHead = { sha, shortSha: sha.slice(0, 7) };
      }

      const pointers = [headInSuper, indexInSuper, submoduleHead];
      const cmds = pointers.map((pt) => ({
        args: ["log", "-1", "--oneline", pt ? pt.sha : "HEAD"],
        cwd: subDir,
      }));
      const statusIdx = cmds.length;
      cmds.push({ args: ["status", "--porcelain", "-u"], cwd: subDir });
      const rawDiffIdx = cmds.length;
      cmds.push({ args: staged ? ["diff", "--cached", "--", subPath] : ["diff", "--", subPath] });
      let logsIdx = -1;
      if (headInSuper?.sha && submoduleHead?.sha) {
        logsIdx = cmds.length;
        cmds.push(
          { args: ["log", "--format=%H %h %s", `${headInSuper.sha}..${submoduleHead.sha}`], cwd: subDir },
          { args: ["log", "--format=%H %h %s", `${submoduleHead.sha}..${headInSuper.sha}`], cwd: subDir },
        );
      }
      const round2 = await batch(cmds);
      pointers.forEach((pt, i) => {
        if (pt && round2[i].code === 0 && round2[i].out.trim()) pt.describe = round2[i].out.trim();
      });
      const aheadRight = logsIdx >= 0 ? parseShaShortSubjectLog(round2[logsIdx].out) : [];
      const aheadLeft = logsIdx >= 0 ? parseShaShortSubjectLog(round2[logsIdx + 1].out) : [];

      const rows = [];
      if (headInSuper && submoduleHead) {
        if (headInSuper.sha === submoduleHead.sha) {
          rows.push({ left: headInSuper, right: submoduleHead });
        } else if (aheadRight.length > 0) {
          for (const rr of aheadRight) rows.push({ left: null, right: rr });
          rows.push({ left: headInSuper, right: headInSuper });
        } else if (aheadLeft.length > 0) {
          for (const rr of aheadLeft) rows.push({ left: rr, right: null });
          rows.push({ left: submoduleHead, right: submoduleHead });
        } else {
          rows.push({ left: headInSuper, right: submoduleHead });
        }
      } else if (headInSuper || submoduleHead) {
        rows.push({ left: headInSuper, right: submoduleHead });
      }

      const { unstaged, staged: stagedItems } = parseLocalChanges(round2[statusIdx].code === 0 ? round2[statusIdx].out : "");
      const data = {
        path: subPath,
        rawDiff: round2[rawDiffIdx].out || "",
        commitDiff: { headInSuper, indexInSuper, submoduleHead, rows },
        staged: stagedItems,
        unstaged,
      };
      return { type: "submoduleDiffData", path: subPath, data };
    },

    // ---- 暂存区操作（响应均为 localChangesData 形状）----
    stageFile: (path) => actionThenLocal([{ args: ["add", "--", String(path || "").trim()] }], { failLabel: "git add" }),

    stageFiles: (paths) =>
      actionThenLocal([{ args: ["add", "--", ...(paths || []).map((p) => String(p).trim())] }], { failLabel: "git add" }),

    stageAll: () => actionThenLocal([{ args: ["add", "-A"] }], { failLabel: "git add -A" }),

    unstageFile: async ({ path, amend } = {}) => {
      const p = String(path || "").trim();
      const ref = amend ? "HEAD~1" : "HEAD";
      const retry = amend ? /invalid ref|unknown revision|HEAD~1/i : null;
      const payload = await actionThenLocal([{ args: ["reset", ref, "--", p] }], { failLabel: "git reset", allowFailRetry: retry });
      if (payload) return payload;
      return actionThenLocal([{ args: ["reset", "HEAD", "--", p] }], { failLabel: "git reset" });
    },

    unstageFiles: async ({ paths, amend } = {}) => {
      const list = (paths || []).map((p) => String(p).trim());
      const ref = amend ? "HEAD~1" : "HEAD";
      const retry = amend ? /invalid ref|unknown revision|HEAD~1/i : null;
      const payload = await actionThenLocal([{ args: ["reset", ref, "--", ...list] }], { failLabel: "git reset", allowFailRetry: retry });
      if (payload) return payload;
      return actionThenLocal([{ args: ["reset", "HEAD", "--", ...list] }], { failLabel: "git reset" });
    },

    unstageAll: async ({ amend } = {}) => {
      const ref = amend ? "HEAD~1" : "HEAD";
      const retry = amend ? /invalid ref|unknown revision|HEAD~1/i : null;
      const payload = await actionThenLocal([{ args: ["reset", ref] }], { failLabel: "git reset", allowFailRetry: retry });
      if (payload) return payload;
      return actionThenLocal([{ args: ["reset", "HEAD"] }], { failLabel: "git reset" });
    },

    discardFile: async ({ path, status } = {}) => {
      const p = String(path || "").trim();
      const isUntracked = status === "??";
      const subPaths = await getSubmodulePathsCached();
      const args = isUntracked
        ? ["clean", "-fd", "--", p]
        : subPaths.has(p)
          ? ["submodule", "update", "--", p]
          : ["checkout", "--", p];
      return actionThenLocal([{ args }], { failLabel: "Discard" });
    },

    // ---- commit：resolve {success} 之外同时补发事件（core 两条路径都能收尾）----
    commit: async ({ subject, description, amend } = {}) => {
      const subj = String(subject || "").trim();
      if (!subj) {
        notify("请填写 commit subject。", "info");
        emit("commitResult", { type: "commitResult", success: false });
        return { success: false };
      }
      const args = ["commit", ...(amend ? ["--amend"] : []), "-m", subj];
      if (String(description || "").trim()) args.push("-m", String(description).trim());
      const [r] = await batch([{ args }]);
      if (r.code !== 0) {
        notify(`提交失败：${(r.out || "").trim().slice(0, 300)}`);
        emit("commitResult", { type: "commitResult", success: false });
        return { success: false };
      }
      const root = await ensureRoot();
      const results = await batch([...panelCmds(root, 0), ...localCmds()]);
      emit("panelData", buildPanelPayload(results, 0, root));
      emit("localChangesData", buildLocalPayload(results, PANEL_CMD_COUNT));
      emit("commitSuccess", { type: "commitSuccess" });
      return { success: true };
    },

    // ---- 远程 / 分支 / 标签（响应均为 panelData 形状）----
    runGit: async (argsStr) => {
      const tokens = String(argsStr || "").trim().split(/\s+/).filter(Boolean);
      if (!tokens.length) return refreshPanel();
      const root = await ensureRoot();
      // stash 等动作也会动 local changes：panel + local 一并刷新，local 走事件推送
      const results = await batch([{ args: tokens }, ...panelCmds(root, 1), ...localCmds()]);
      if (results[0].code !== 0) {
        notify(`git ${tokens.join(" ")} 失败：${(results[0].out || "").trim().slice(0, 300)}`);
      }
      emit("localChangesData", buildLocalPayload(results, 1 + PANEL_CMD_COUNT));
      return buildPanelPayload(results, 1, root);
    },

    runPull: async ({ remote, branch, rebase, stash, tags } = {}) => {
      const remoteName = String(remote || "").trim();
      const branchName = String(branch || "").trim();
      if (!remoteName || !branchName) {
        notify("Pull 需要指定 remote 和 branch");
        return refreshPanel();
      }
      if (stash) {
        const r = await runOne(await ensureRoot(), ["stash", "push", "-u", "-m", "git-util pull stash"]);
        if (r.code !== 0) {
          notify(`Stash 失败：${(r.out || "").trim().slice(0, 200)}`);
          return refreshPanel();
        }
      }
      const pullArgs = rebase ? ["pull", "--rebase", remoteName, branchName] : ["pull", remoteName, branchName];
      const pullResult = await runOne(await ensureRoot(), pullArgs);
      if (pullResult.code !== 0) {
        notify(`Pull 失败：${(pullResult.out || "").trim().slice(0, 300)}`);
        if (stash) await runOne(await ensureRoot(), ["stash", "pop"]);
        return refreshPanel();
      }
      if (stash) {
        const pop = await runOne(await ensureRoot(), ["stash", "pop"]);
        if (pop.code !== 0) notify(`Pull 成功，但 stash pop 失败：${(pop.out || "").trim().slice(0, 200)}`, "info");
      }
      if (tags) {
        const tagsRes = await fetchTagsAndPrune(await ensureRoot(), remoteName);
        if (!tagsRes.success) notify(`Pull 成功，但同步 tag 失败：${tagsRes.message.slice(0, 200)}`, "info");
      }
      writePref(PREF_PULL, { rebase: !!rebase, stash: !!stash, tags: !!tags });
      return refreshPanel();
    },

    runPush: async ({ remote, force } = {}) => {
      const remoteName = String(remote || "").trim();
      if (!remoteName) {
        notify("Push 需要选择 remote");
        return refreshPanel();
      }
      const symRef = await runOne(await ensureRoot(), ["symbolic-ref", "--short", "HEAD"]);
      const currentBranch = symRef.code === 0 ? symRef.out.trim() : "";
      if (!currentBranch) {
        notify("Push 需要当前在分支上（非 detached HEAD）");
        return refreshPanel();
      }
      writePref(PREF_PUSH_FORCE, !!force);
      return actionThenPanel([{ args: ["push", ...(force ? ["--force"] : []), remoteName, currentBranch] }], { failLabel: "Push" });
    },

    runRecursivePull: async () => {
      const root = await ensureRoot();
      const results = [];
      await pullRecursiveStandard(root, null, 0, root, results);
      summarizeRecursive(results, "Recursive Pull");
      return refreshPanel();
    },

    runRecursivePullLatest: async () => {
      const root = await ensureRoot();
      const entries = await getAllRepoPathsRecursive(root);
      const results = [];
      for (const entry of entries) {
        notify(`All Latest：${entry.path === root ? "（顶层）" : entry.path.slice(root.length).replace(/^\//, "")}…`, "info");
        results.push(await pullCurrentBranchInRepo(entry.path, entry.level, root));
      }
      summarizeRecursive(results, "All Latest");
      return refreshPanel();
    },

    checkoutBranch: async (branch) => {
      const b = String(branch || "").trim();
      if (!b) return refreshPanel();
      return actionThenPanel([{ args: ["checkout", b] }], { failLabel: "git checkout" });
    },

    graphCheckout: async ({ sha, localRefs, remoteRefs } = {}) => {
      const s = String(sha || "").trim();
      if (!s) return refreshPanel();
      const locals = localRefs || [];
      const remotes = remoteRefs || [];
      if (locals.length > 0) {
        return actionThenPanel([{ args: ["checkout", locals[0]] }], { failLabel: "git checkout" });
      }
      if (remotes.length > 0) {
        if (!window.confirm(`将根据远程分支 ${remotes[0]} 创建并检出本地分支（跟踪远程），是否继续？`)) {
          return refreshPanel();
        }
        return actionThenPanel([{ args: ["checkout", "--track", remotes[0]] }], { failLabel: "git checkout --track" });
      }
      if (!window.confirm(`将进入 detached HEAD 状态（指向 ${s.slice(0, 7)}），是否继续？`)) {
        return refreshPanel();
      }
      return actionThenPanel([{ args: ["checkout", s] }], { failLabel: "git checkout" });
    },

    graphReset: async ({ ref, targetSha } = {}) => {
      const target = String(targetSha || "").trim();
      if (!String(ref || "").trim() || !target) return refreshPanel();
      const last = String(readPref(PREF_RESET_MODE, "mixed") || "mixed");
      const mode = ctx.pickResetMode
        ? await ctx.pickResetMode({ ref, targetSha: target, defaultMode: last })
        : window.confirm(`Reset ${ref} → ${target.slice(0, 7)}（模式 ${last}）？`)
          ? last
          : null;
      if (!mode || !["soft", "mixed", "hard"].includes(mode)) return refreshPanel();
      writePref(PREF_RESET_MODE, mode);
      return actionThenPanel([{ args: ["reset", `--${mode}`, target] }], { failLabel: "git reset" });
    },

    createTag: async ({ name, message, push, ref } = {}) => {
      const tagName = String(name || "").trim();
      if (!tagName) {
        notify("请填写标签名称。", "info");
        return refreshPanel();
      }
      const refPart = String(ref || "").trim();
      const tagArgs = String(message || "").trim()
        ? ["tag", "-a", "-m", String(message).trim(), tagName, ...(refPart ? [refPart] : [])]
        : ["tag", tagName, ...(refPart ? [refPart] : [])];
      const root = await ensureRoot();
      const results = await batch([{ args: tagArgs }, ...panelCmds(root, 1)]);
      const payload = buildPanelPayload(results, 1, root);
      if (results[0].code !== 0) {
        notify(`创建标签失败：${(results[0].out || "").trim().slice(0, 300)}`);
        return payload;
      }
      if (push) {
        const remoteName = ctx.lastRemotes.length ? ctx.lastRemotes[0] : "origin";
        const pushRes = await runOne(root, ["push", remoteName, `refs/tags/${tagName}`]);
        if (pushRes.code !== 0) notify(`推送标签失败：${(pushRes.out || "").trim().slice(0, 300)}`);
      }
      return payload;
    },

    deleteTag: async ({ name, deleteRemote } = {}) => {
      const tagName = String(name || "").trim();
      if (!tagName) {
        notify("请指定要删除的标签。", "info");
        return refreshPanel();
      }
      const root = await ensureRoot();
      const results = await batch([{ args: ["tag", "-d", tagName] }, ...panelCmds(root, 1)]);
      const payload = buildPanelPayload(results, 1, root);
      if (results[0].code !== 0) {
        notify(`删除本地标签失败：${(results[0].out || "").trim().slice(0, 300)}`);
        return payload;
      }
      if (deleteRemote) {
        const remoteName = ctx.lastRemotes.length ? ctx.lastRemotes[0] : "origin";
        const pushRes = await runOne(root, ["push", remoteName, "--delete", `refs/tags/${tagName}`]);
        if (pushRes.code !== 0) notify(`删除远程标签失败：${(pushRes.out || "").trim().slice(0, 300)}`);
      }
      return payload;
    },

    /** 非契约方法：CocoderGitView 拿解析后的 repo root（复制绝对路径 / 打开终端用）。 */
    _getResolvedRoot: () => ctx.root || ctx.rootPath,

    /**
     * 非契约方法：「引用给 AI」取一条提交的概览（完整 message + diffstat），一次 batch 两条命令。
     *
     * 不复用 getCommitFiles：那只有文件名，而 `--stat` 顺带给出每个文件的增删行数——同样一趟往返，
     * 信息量更大，正是引用正文想要的密度。message 单独取是因为 commits 列表走 `log --format=%s`
     * 只有 subject，没有 body。
     * 失败不抛：返回的字段为空串，宿主照样能拼出一条（退化的）引用。
     */
    _getCommitOverview: async (sha) => {
      const s = String(sha || "").trim();
      if (!s) return { sha: s, message: "", stat: "" };
      try {
        const [msgRes, statRes] = await batch([
          { args: ["show", "-s", "--format=%B", s] },
          { args: ["show", "--stat", "--format=", s] },
        ]);
        return {
          sha: s,
          message: msgRes.code === 0 ? (msgRes.out || "").trim() : "",
          stat: statRes.code === 0 ? (statRes.out || "").trim() : "",
        };
      } catch {
        return { sha: s, message: "", stat: "" };
      }
    },
  };

  const READ_METHODS = [
    "getPanelData",
    "getLocalChanges",
    "loadMoreCommits",
    "getCommitFiles",
    "getCommitFileDiff",
    "getFileDiff",
    "getSubmoduleDiff",
  ];

  // 读方法统一包 safeRead：把任何 reject（非仓库 / 执行端离线 / 意外抛错）收敛成 resolve(null)，
  // 杜绝冒泡成 webpack 全屏 overlay（详见 safeRead 注释）。动作类方法不包——它们仅用户交互触发，
  // 且致命错误后 core <App> 已被卸载、不可能再点到。
  for (const name of READ_METHODS) {
    api[name] = safeRead(api[name]);
  }
  return api;
}

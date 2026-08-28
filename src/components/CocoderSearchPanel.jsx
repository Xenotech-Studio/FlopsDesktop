import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Search, X, Loader2, CaseSensitive, Regex, AlertTriangle, ChevronDown, ChevronRight, Filter, MonitorUp, Settings, Plus } from "lucide-react";
import { useEscClaim } from "../lib/escClaimRegistry.js";
import { backdropDismiss } from "../utils/backdropDismiss.js";
import { cocoderSearchFiles, cocoderListDevices, cocoderListDirsBatch, pathDirname } from "../cocoder-ui-core/lib/cocoderFs.js";
import { DEFAULT_SEARCH_EXCLUDE_PATTERNS, derivePatternType, getSessionSearchExcludePatterns, getSessionSearchExcludeRules, setSessionSearchExcludeRules, validatePattern } from "../lib/cocoderRootMeta.js";
import { CocoderFileIcon } from "../cocoder-ui-core/lib/cocoderFileIcon.js";

/**
 * Cocoder 全局搜索浮层（VS Code 搜索面板式）：挂在文件树容器内（absolute 覆盖树身），
 * 两个 tab：
 *   - 内容：POST /api/cocoder/search_files（执行端 tree_grep 引擎，300ms 防抖，多根并发、按文件分组）。
 *     旧执行端无 executor.files.search 能力 → 服务端 400 missing capabilities → 显示「需升级执行端」。
 *   - 文件名：服务端无 filename 检索端点 → 前端经 list_dirs 分层 BFS 自建索引（60s TTL 模块级缓存、
 *     忽略规则 + 硬上限截断），索引未就绪时先用文件树已加载目录的缓存做快速首屏过滤。旧执行端也可用。
 * 点结果 → onOpenFileAtLine（宿主 openCocoderRef：打开文件 + revealTarget 行高亮脉冲），preview 语义打开。
 * 双树渲染点（外置宽树 / CocoderPane 内嵌树）都渲染本组件——面板长在 CocoderFileTree 内部，两边天然共享。
 * 头部设置钮编辑对话级「搜索排除目录」（cocoderRootMeta 按 sessionId 存，所有根共用）；保存即以新配置重搜当前 query。
 * 输入行漏斗钮展开 files to include / exclude（VS Code 风格，| 或 , 分隔多条，语法同排除规则）：
 * 组件 state 不落库，仅本次面板会话生效；exclude 与齿轮默认排除合并，include 单独随 include_patterns 透传。
 */

const DEBOUNCE_MS = 300;
/** 与后端 tree_grep MAX_RESULTS_CAP 对齐（产品确认的硬上限，别悄悄改）。 */
const CONTENT_MAX_RESULTS = 200;
/** 文件名索引：模块级缓存 TTL 与 BFS 硬上限（防 runaway；截断时 UI 明示不完整）。 */
const INDEX_TTL_MS = 60_000;
const INDEX_MAX_FILES = 20000;
const INDEX_MAX_DIRS = 2000;
const INDEX_BATCH = 32;
const FILENAME_MAX_SHOWN = 200;

// root.id（deviceId:absPath）→ { at, files:[{name,absPath,relPath,deviceId}], truncated }
const filenameIndexCache = new Map();

/** 能力/部署类错误 → 「需升级执行端」而非普通报错。文案对齐 server 400 detail 与执行端工具级错误。 */
const isUpgradeError = (msg) => /missing capabilities|unknown local tool/i.test(String(msg || ""));

/** include/exclude 过滤输入 → 规则数组：| 或 , 分隔（gitignore 子集规则本体不含这俩字符，
 *  | 对齐弹窗 placeholder 的写法，, 兼容 VS Code 习惯）。 */
const parseFilterInput = (raw) =>
  String(raw || "")
    .split(/[|,]/)
    .map((s) => s.trim())
    .filter(Boolean);

/** ── 焦点归还不画蓝框 ──
 * 关面板归还焦点是程序化 focus，但 Chromium 若判定上一次输入来自键盘（Esc 关面板正是），
 * 归还目标照样进 :focus-visible 画蓝框；逐元素 outline:none 是打地鼠且误伤真键盘用户。
 * 系统化方案：首选 focus({ focusVisible:false }) 从源头不进 focus-visible 态（getter 探测
 * 引擎是否认识该 dict 成员）；不支持则聚焦后若命中 :focus-visible，临时内联压掉 outline，
 * 下一次真实键盘操作或失焦即还原——Tab 导航的焦点框不受影响。
 * 实测 Electron 40（Chromium 144）尚不认识 focusVisible，现走兜底路径；探测留作前向兼容。 */
let supportsFocusVisibleOption = false;
try {
  document.createElement("button").focus({
    get focusVisible() {
      supportsFocusVisibleOption = true;
      return false;
    },
  });
} catch {
  /* 探测异常按不支持走兜底 */
}

function restoreFocusQuietly(el) {
  if (supportsFocusVisibleOption) {
    el.focus({ focusVisible: false });
    return;
  }
  el.focus();
  if (!el.matches(":focus-visible")) return;
  const prevOutline = el.style.outline;
  el.style.outline = "none";
  const restore = () => {
    el.style.outline = prevOutline;
    el.removeEventListener("blur", restore);
    window.removeEventListener("keydown", restore, true);
  };
  el.addEventListener("blur", restore);
  window.addEventListener("keydown", restore, true);
}

/**
 * 分层 BFS 建某根的文件名索引：cocoderListDirsBatch 一层多目录一把拉，深度优先级=层序。
 * isExcludedName 恒用忽略规则（与树的「隐藏通用忽略项」开关无关——索引进 node_modules 就爆了）。
 */
async function buildFilenameIndex({ session, root, isExcludedName, signal, onProgress }) {
  const hit = filenameIndexCache.get(root.id);
  if (hit && Date.now() - hit.at < INDEX_TTL_MS) return hit;
  const rootBase = String(root.path || "").replace(/[/\\]+$/, "");
  const files = [];
  const queue = [root.path];
  let visited = 0;
  let truncated = false;
  while (queue.length) {
    if (signal?.aborted) {
      const e = new Error("aborted");
      e.name = "AbortError";
      throw e;
    }
    if (visited >= INDEX_MAX_DIRS || files.length >= INDEX_MAX_FILES) {
      truncated = true;
      break;
    }
    const batch = queue.splice(0, INDEX_BATCH);
    visited += batch.length;
    const results = await cocoderListDirsBatch(session, root.deviceId, batch, { signal });
    for (const p of batch) {
      const r = results[p];
      if (!r || !r.ok) continue;
      for (const e of r.entries) {
        if (isExcludedName(e.name)) continue;
        if (e.type === "dir") {
          queue.push(e.absPath);
        } else if (files.length < INDEX_MAX_FILES) {
          const rel =
            e.absPath.startsWith(rootBase) && rootBase
              ? e.absPath.slice(rootBase.length).replace(/^[/\\]+/, "")
              : e.absPath;
          files.push({ name: e.name, absPath: e.absPath, relPath: rel, deviceId: root.deviceId });
        } else {
          truncated = true;
        }
      }
    }
    onProgress?.(files.length);
  }
  const entry = { at: Date.now(), files, truncated };
  filenameIndexCache.set(root.id, entry);
  return entry;
}

/** 命中太靠右时截头（让 <mark> 落进可视区）。colIdx 是 0-based 命中起点，返回同构 { text, colIdx }。 */
function clipForDisplay(text, colIdx) {
  if (colIdx <= 48) return { text, colIdx };
  const start = colIdx - 24;
  return { text: "…" + text.slice(start), colIdx: colIdx - start + 1 };
}

/** 把匹配行拆成 [前, 命中, 后] 三段供 <mark> 渲染。regex 命中长度经 JS 重跑该位置的 regex 求得；
 *  Python/JS regex 方言差异导致重跑失败时退化为整行无内嵌高亮（[text,"",""]）。 */
function splitMatch(text, col, query, { isRegex, caseSensitive }) {
  const idx = Math.max(0, (Number(col) || 1) - 1);
  if (idx >= text.length) return [text, "", ""];
  if (!isRegex) {
    const len = Math.max(1, String(query).length);
    return [text.slice(0, idx), text.slice(idx, idx + len), text.slice(idx + len)];
  }
  try {
    const re = new RegExp(query, caseSensitive ? "" : "i");
    const m = re.exec(text.slice(idx));
    if (m && m.index === 0 && m[0]) return [text.slice(0, idx), m[0], text.slice(idx + m[0].length)];
  } catch {
    /* JS 不认这个 pattern：退化 */
  }
  return [text, "", ""];
}

export default function CocoderSearchPanel({
  isOpen = true,
  session,
  // 所属 Cocoder 对话 id（宿主 ChatConversationPanel 的 panelId）：对话级搜索排除目录的存储 key。
  sessionId = "",
  roots = [],
  deviceLabels = {},
  onClose = () => {},
  onOpenFile = () => {},
  onOpenFileAtLine = null,
  // 文件树已加载目录缓存的快照（() => [{ deviceId, name, absPath }]）：文件名索引未就绪时的快速首屏。
  getCachedFiles = null,
  // 索引 BFS 的目录/文件名排除（默认忽略项 + 用户规则，恒生效）。
  isExcludedName = () => false,
}) {
  // 关闭时释放 Esc 声明，避免挡到其他组件
  useEscClaim(isOpen);
  const [mode, setMode] = useState("content"); // content | filename
  // 输入框显示值与搜索 query 分离：受控 input 在 IME composition 期间若不 setState，
  // React 会把 DOM 值重置回旧 prop 打断输入法，所以显示值恒跟随；query 仅在非组合态提交。
  const [inputValue, setInputValue] = useState("");
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const composingRef = useRef(false); // IME 组合中（拼音未上屏）：不提交搜索、不响应导航键
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [isRegex, setIsRegex] = useState(false);
  // 内容检索聚合：{ status: idle|loading|ok, groups, totalMatches, fileCount, capped, timedOut, errors, upgradeRoots }
  const [contentRes, setContentRes] = useState({ status: "idle" });
  // 文件名索引：{ status: idle|building|ok|error, files?, truncated?, count?, error? }
  const [indexState, setIndexState] = useState({ status: "idle" });
  // 折叠的分组 key 集合（内容模式按文件分组，点组头折叠/展开）。
  const [collapsed, setCollapsed] = useState(() => new Set());
  // 当前选中结果 key（点击/方向键）：行高亮 + Enter 打开。
  const [selKey, setSelKey] = useState("");
  const inputRef = useRef(null);
  const bodyRef = useRef(null);
  // 内容检索单飞：根id → 在途搜索的 AbortController。新一轮先掐同根旧搜索，
  // abort 经 server 向执行端传播 cancel_tool，掐掉僵尸 tree_grep 线程。
  const contentAbortRef = useRef(new Map());
  const rootsSig = roots.map((r) => r.id).join("\n");
  // 根目录搜索开关：Set<rootId>，只搜 toggled on 的根。roots 变动时新根基默认 on。
  const [rootToggles, setRootToggles] = useState(() => new Set(roots.map((r) => r.id)));
  const rootTogglesSig = [...rootToggles].sort().join(",");
  useEffect(() => {
    setRootToggles((prev) => {
      const next = new Set(prev);
      let changed = false;
      for (const r of roots) {
        if (!next.has(r.id)) { next.add(r.id); changed = true; }
      }
      // 已移除的根顺手清理
      const ids = new Set(roots.map((r) => r.id));
      for (const id of next) {
        if (!ids.has(id)) { next.delete(id); changed = true; }
      }
      return changed ? next : prev;
    });
  }, [rootsSig]);

  // ── 搜索排除规则（对话级配置，存 cocoderRootMeta 按 sessionId，gitignore 子集语法，随 exclude_patterns 透传执行端 tree_grep）──
  // 入口在头部设置钮（自文件树根三点菜单迁来）：所有根共用同一份配置，直接开弹窗。
  // 取消/保存语义同通用忽略规则弹窗：开关/删除/新增全是草稿操作，保存才落库。
  const [excludeOpen, setExcludeOpen] = useState(false);
  const [excludeDraft, setExcludeDraft] = useState([]); // [{name, enabled}]，行序即展示序
  const [excludeNewName, setExcludeNewName] = useState(""); // 底部加号行输入框
  // 保存后 +1：内容搜索 effect 依赖它，立即以新配置重搜当前 query。
  const [excludeNonce, setExcludeNonce] = useState(0);
  const excludeListRef = useRef(null); // 新增规则后滚到底：追加行在列表溢出时不可见，无反馈
  const openExcludeModal = useCallback(() => {
    setExcludeDraft(getSessionSearchExcludeRules(sessionId));
    setExcludeNewName("");
    setExcludeOpen(true);
  }, [sessionId]);
  const closeExcludeModal = useCallback(() => {
    setExcludeOpen(false);
    inputRef.current?.focus(); // 焦点归还输入框（面板惯例：焦点恒在输入框）
  }, []);
  const saveExcludeModal = useCallback(() => {
    // 点灭项一并落库（重开弹窗还在，只是不参与排除）；去空白/去重在 setter 内部
    setSessionSearchExcludeRules(sessionId, excludeDraft);
    setExcludeNonce((n) => n + 1);
    setExcludeOpen(false);
    inputRef.current?.focus();
  }, [sessionId, excludeDraft]);
  const toggleExcludeRule = useCallback((name) => {
    setExcludeDraft((rules) => rules.map((r) => (r.name === name ? { ...r, enabled: !r.enabled } : r)));
  }, []);
  const removeExcludeRule = useCallback((name) => {
    setExcludeDraft((rules) => rules.filter((r) => r.name !== name));
  }, []);
  const addExcludeRule = useCallback(() => {
    const name = excludeNewName.trim();
    if (!name) return;
    // 重名不加重复行：点亮既有行（可能正点灭着）即等价于「加回来」
    const exists = excludeDraft.some((r) => r.name === name);
    setExcludeDraft(
      exists
        ? excludeDraft.map((r) => (r.name === name ? { ...r, enabled: true } : r))
        : [...excludeDraft, { name, enabled: true }],
    );
    if (!exists) {
      requestAnimationFrame(() => {
        const el = excludeListRef.current;
        if (el) el.scrollTop = el.scrollHeight;
      });
    }
    setExcludeNewName(""); // 清空留焦，支持连续添加
  }, [excludeNewName, excludeDraft]);
  // 弹窗 Esc 兜底：点弹窗内非焦点区后焦点落 body，keydown 不经 portal 的 React 树，
  // 弹窗容器的 onKeyDown 收不到——document 级监听补这条路（焦点在 textarea 时容器已
  // stopPropagation 原生事件，此监听不会重复触发；即便触发 close 也幂等）。
  useEffect(() => {
    if (!excludeOpen) return undefined;
    const onKey = (e) => { if (e.key === "Escape") closeExcludeModal(); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [excludeOpen, closeExcludeModal]);

  // ── files to include / exclude（VS Code 风格，仅内容模式）：本次搜索的临时过滤，
  //    组件 state 不落库；exclude 与齿轮弹窗的对话级默认排除**合并**生效，include 单独生效。
  //    折叠后输入保留且继续生效（漏斗钮亮徽标点提示）。──
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [includeValue, setIncludeValue] = useState("");
  const [excludeValue, setExcludeValue] = useState("");
  // 与 query 同款 300ms 防抖：过滤框每个键入都重发搜索太凶。
  const [debouncedInclude, setDebouncedInclude] = useState("");
  const [debouncedExclude, setDebouncedExclude] = useState("");
  useEffect(() => {
    const t = setTimeout(() => {
      setDebouncedInclude(includeValue);
      setDebouncedExclude(excludeValue);
    }, DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [includeValue, excludeValue]);
  const hasFilterInput = Boolean(includeValue.trim() || excludeValue.trim());
  // 不支持语法（**、! 取反）只警告不拦截：引擎编译时静默跳过该规则（对齐排除弹窗行为）。
  const filterWarn = useMemo(() => {
    for (const p of [...parseFilterInput(includeValue), ...parseFilterInput(excludeValue)]) {
      const w = validatePattern(p);
      if (w) return `${p}：${w}`;
    }
    return "";
  }, [includeValue, excludeValue]);

  // ── 能力探测（主动）：拉一次设备列表，capabilities 明确缺 executor.files.search 的根不发内容检索 ──
  const [deviceCaps, setDeviceCaps] = useState(null); // deviceId → capabilities[]；null=未知（照常尝试）
  useEffect(() => {
    let alive = true;
    cocoderListDevices({ session })
      .then((list) => {
        if (!alive) return;
        const m = {};
        for (const d of list) m[d.deviceId] = d.capabilities;
        setDeviceCaps(m);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [session]);
  const proactiveUpgradeRoots = useMemo(() => {
    if (!deviceCaps) return [];
    return roots.filter((r) => {
      const caps = deviceCaps[r.deviceId];
      return Array.isArray(caps) && caps.length > 0 && !caps.includes("executor.files.search");
    });
  }, [deviceCaps, roots]);

  // ── dialog 焦点还原：挂载时记录来源焦点（树行/放大镜按钮），关闭 unmount 归还，树容器的 Ctrl/Cmd+F 才能续用。
  //    须声明在下方聚焦输入框的 effect 之前——同批 effect 按声明序执行，晚了记到的就是输入框自己。──
  useEffect(() => {
    const prev = document.activeElement;
    return () => {
      if (prev instanceof HTMLElement && prev.isConnected) restoreFocusQuietly(prev);
    };
  }, []);

  // ── 打开即聚焦输入框 ──
  useEffect(() => {
    if (isOpen) inputRef.current?.focus();
  }, [mode, isOpen]);

  // ── 防抖（内容检索用；文件名过滤纯本地、即时）──
  useEffect(() => {
    const t = setTimeout(() => setDebouncedQuery(query), DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [query]);

  // ── 内容检索：多根并发，聚合分组 ──
  useEffect(() => {
    if (mode !== "content") return undefined;
    const q = debouncedQuery.trim();
    if (!q) {
      setContentRes({ status: "idle" });
      return undefined;
    }
    const proactiveIds = new Set(proactiveUpgradeRoots.map((r) => r.id));
    const disabledIds = new Set(roots.filter((r) => !rootToggles.has(r.id)).map((r) => r.id));
    const targets = roots.filter((r) => !proactiveIds.has(r.id) && !disabledIds.has(r.id));
    if (!targets.length) {
      setContentRes({ status: "ok", groups: [], totalMatches: 0, fileCount: 0, capped: false, timedOut: false, errors: [], upgradeRoots: [...proactiveUpgradeRoots] });
      return undefined;
    }
    const abortMap = contentAbortRef.current;
    let alive = true;
    setContentRes((prev) => ({ ...prev, status: "loading" }));
    (async () => {
      const per = await Promise.all(
        targets.map(async (root) => {
          // 单飞：同根旧搜索先 abort（effect cleanup 之外的兜底），再登记新 controller
          abortMap.get(root.id)?.abort();
          const ctrl = new AbortController();
          abortMap.set(root.id, ctrl);
          try {
            const r = await cocoderSearchFiles({
              session,
              deviceId: root.deviceId,
              query: q,
              path: root.path,
              isRegex,
              caseSensitive,
              maxResults: CONTENT_MAX_RESULTS,
              includePatterns: parseFilterInput(debouncedInclude),
              // 每次搜索现读对话级配置（所有根同一份）：保存后 excludeNonce 触发本 effect 重跑，立即生效。
              // 面板 exclude 输入是临时叠加：合并（Set 去重）而非覆盖齿轮配置。
              excludePatterns: [...new Set([...getSessionSearchExcludePatterns(sessionId), ...parseFilterInput(debouncedExclude)])],
              signal: ctrl.signal,
            });
            return { root, ok: true, ...r };
          } catch (e) {
            if (e?.name === "AbortError") return { root, aborted: true };
            return { root, ok: false, error: String(e?.message || e) };
          } finally {
            if (abortMap.get(root.id) === ctrl) abortMap.delete(root.id);
          }
        }),
      );
      if (!alive) return;
      const groups = [];
      const errors = [];
      const upgradeRoots = [...proactiveUpgradeRoots];
      let totalMatches = 0;
      let fileCount = 0;
      // truncated 别裸 OR：某根 timeout 时 truncated=true 但可能只有几条结果，
      // 挂"已达上限"就是误报。上限提示只在某根真的打满 max_results 时给（该根必然贡献满额条数）。
      let capped = false;
      let timedOut = false;
      for (const r of per) {
        if (r.aborted) return;
        if (!r.ok) {
          if (isUpgradeError(r.error)) upgradeRoots.push(r.root);
          else errors.push({ root: r.root, error: r.error });
          continue;
        }
        totalMatches += r.totalMatches;
        fileCount += r.fileCount;
        if (r.truncated) {
          if (r.truncateReason === "timeout") timedOut = true;
          else if (r.totalMatches >= CONTENT_MAX_RESULTS) capped = true;
        }
        for (const f of r.files) {
          groups.push({ key: `${r.root.id}\n${f.relPath}`, root: r.root, ...f });
        }
      }
      setContentRes({ status: "ok", groups, totalMatches, fileCount, capped, timedOut, errors, upgradeRoots });
    })();
    return () => {
      alive = false;
      for (const c of contentAbortRef.current.values()) c.abort();
      contentAbortRef.current.clear();
    };
    // proactiveUpgradeRoots 以 id 串入依赖（数组引用每次都新）。
  }, [mode, debouncedQuery, isRegex, caseSensitive, rootsSig, rootTogglesSig, session, sessionId, excludeNonce, debouncedInclude, debouncedExclude, proactiveUpgradeRoots.map((r) => r.id).join("\n")]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── 文件名索引：切到 filename tab 时按根构建（模块缓存 60s 内直接命中）──
  useEffect(() => {
    if (!isOpen) return undefined;
    if (mode !== "filename") return undefined;
    const ctrl = new AbortController();
    let alive = true;
    setIndexState({ status: "building", count: 0 });
    (async () => {
      const all = [];
      let truncated = false;
      for (const root of roots) {
        const r = await buildFilenameIndex({
          session,
          root,
          isExcludedName,
          signal: ctrl.signal,
          onProgress: (n) => {
            if (alive) setIndexState((s) => (s.status === "building" ? { ...s, count: all.length + n } : s));
          },
        });
        all.push(...r.files);
        truncated = truncated || r.truncated;
      }
      if (!alive) return;
      setIndexState({ status: "ok", files: all, truncated });
    })().catch((e) => {
      if (!alive || e?.name === "AbortError") return;
      setIndexState({ status: "error", error: String(e?.message || e) });
    });
    return () => {
      alive = false;
      ctrl.abort();
    };
  }, [mode, rootsSig, session, isExcludedName]);

  // ── 文件名过滤（即时，不防抖）：索引就绪用全量索引，构建中用树缓存做快速首屏 ──
  const filenameResults = useMemo(() => {
    if (mode !== "filename") return null;
    const q = query.trim().toLowerCase();
    let source;
    let fromCache = false;
    if (indexState.status === "ok") {
      source = indexState.files;
    } else {
      fromCache = true;
      const cached = typeof getCachedFiles === "function" ? getCachedFiles() : [];
      source = cached
        .filter((f) => !isExcludedName(f.name))
        .map((f) => {
          const root = roots.find(
            (r) => r.deviceId === f.deviceId && (f.absPath === r.path || f.absPath.startsWith(String(r.path).replace(/[/\\]+$/, "") + "/") || f.absPath.startsWith(String(r.path).replace(/[/\\]+$/, "") + "\\")),
          );
          const base = root ? String(root.path).replace(/[/\\]+$/, "") : "";
          const rel = base && f.absPath.startsWith(base) ? f.absPath.slice(base.length).replace(/^[/\\]+/, "") : f.absPath;
          return { name: f.name, absPath: f.absPath, relPath: rel, deviceId: f.deviceId };
        });
    }
    if (!q) return { files: [], total: 0, fromCache };
    const terms = q.split(/\s+/).filter(Boolean);
    const scored = [];
    const seen = new Set(); // 嵌套根（根 A 含根 B）时两份索引重复同一文件：按 deviceId+absPath 去重
    for (const f of source) {
      const dedupeKey = `${f.deviceId}:${f.absPath}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      const name = f.name.toLowerCase();
      const rel = String(f.relPath || f.absPath).toLowerCase();
      if (!terms.every((t) => (t.includes("/") ? rel.includes(t) : name.includes(t) || rel.includes(t)))) continue;
      const primary = terms[0] || "";
      const score = name.startsWith(primary) ? 0 : name.includes(primary) ? 1 : 2;
      scored.push([score, f]);
    }
    scored.sort((a, b) => a[0] - b[0] || a[1].name.localeCompare(b[1].name));
    const files = scored.slice(0, FILENAME_MAX_SHOWN).map((x) => x[1]);
    return { files, total: scored.length, clipped: scored.length > files.length, fromCache };
  }, [mode, query, indexState, getCachedFiles, isExcludedName, rootsSig]); // eslint-disable-line react-hooks/exhaustive-deps

  /* ── 打开结果 ── */

  const openMatch = useCallback(
    (group, m, itemKey) => {
      setSelKey(itemKey);
      if (typeof onOpenFileAtLine === "function") {
        onOpenFileAtLine({
          deviceId: group.root.deviceId,
          path: group.absPath,
          lineStart: m.line,
          lineEnd: m.line,
          preview: true,
        });
      } else {
        onOpenFile({ deviceId: group.root.deviceId, path: group.absPath }, { preview: true });
      }
    },
    [onOpenFileAtLine, onOpenFile],
  );

  const openFileResult = useCallback(
    (f, itemKey) => {
      setSelKey(itemKey);
      onOpenFile({ deviceId: f.deviceId, path: f.absPath }, { preview: true });
    },
    [onOpenFile],
  );

  /* ── 键盘导航：↑↓ 移动选中、Enter 打开、Esc 关闭 ── */

  const flatItems = useMemo(() => {
    const items = [];
    if (mode === "content" && (contentRes.status === "ok" || contentRes.status === "loading") && Array.isArray(contentRes.groups)) {
      for (const g of contentRes.groups) {
        if (collapsed.has(g.key)) continue;
        for (const m of g.matches) {
          const key = `${g.key}:${m.line}:${m.col}`;
          items.push({ key, open: () => openMatch(g, m, key) });
        }
      }
    } else if (mode === "filename" && filenameResults) {
      for (const f of filenameResults.files) {
        const key = `${f.deviceId}:${f.absPath}`;
        items.push({ key, open: () => openFileResult(f, key) });
      }
    }
    return items;
  }, [mode, contentRes, filenameResults, collapsed, openMatch, openFileResult]);

  // 选中项滚入视野。
  useEffect(() => {
    if (!selKey || !bodyRef.current) return;
    const el = bodyRef.current.querySelector(`[data-skey="${CSS.escape(selKey)}"]`);
    el?.scrollIntoView({ block: "nearest" });
  }, [selKey]);

  const onPanelKeyDown = useCallback(
    (e) => {
      // IME 组合中：Esc 取消候选、↑↓ 选候选、Enter 上屏，均不进面板逻辑（keydown 此时 isComposing=true）
      if (composingRef.current || e.nativeEvent?.isComposing) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        // 排除目录弹窗开着时 Esc 只关它（弹窗按键正常被容器截断，此为兜底），面板留着。
        if (excludeOpen) {
          closeExcludeModal();
          return;
        }
        onClose();
        return;
      }
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        if (!flatItems.length) return;
        e.preventDefault();
        const idx = flatItems.findIndex((i) => i.key === selKey);
        const next =
          e.key === "ArrowDown" ? Math.min(flatItems.length - 1, idx + 1) : Math.max(0, idx <= 0 ? 0 : idx - 1);
        setSelKey(flatItems[next].key);
        return;
      }
      if (e.key === "Enter") {
        const item = flatItems.find((i) => i.key === selKey) || flatItems[0];
        if (item) {
          e.preventDefault();
          item.open();
        }
      }
    },
    [flatItems, selKey, onClose, excludeOpen, closeExcludeModal],
  );

  const toggleGroup = useCallback((key) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  /* ── 渲染 ── */

  const multiRoot = roots.length > 1;
  const deviceName = (id) => deviceLabels[id] || id;
  // 多根同名文件夹：pill 追加执行端名后缀区分（仅重名时显示，超长截断）
  const rootLabelCounts = new Map();
  for (const r of roots) {
    const l = r.label || r.path;
    rootLabelCounts.set(l, (rootLabelCounts.get(l) || 0) + 1);
  }
  const truncDeviceName = (s) => (s.length > 5 ? `${s.slice(0, 5)}…` : s);
  const q = query.trim();

  // 「需升级执行端」：主动探测 ∪ 检索报错反推，去重。
  const upgradeRoots = useMemo(() => {
    const seen = new Set();
    const out = [];
    for (const r of [...proactiveUpgradeRoots, ...(contentRes.upgradeRoots || [])]) {
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      out.push(r);
    }
    return out;
  }, [proactiveUpgradeRoots, contentRes.upgradeRoots]);
  const allRootsNeedUpgrade = mode === "content" && roots.length > 0 && upgradeRoots.length >= roots.length;

  const contentLoading = mode === "content" && contentRes.status === "loading";
  const indexBuilding = mode === "filename" && indexState.status === "building";

  // 计数行文案。
  let metaText = "";
  if (mode === "content") {
    if (contentRes.status === "ok" || (contentRes.status === "loading" && Array.isArray(contentRes.groups))) {
      const total = contentRes.totalMatches || 0;
      const fc = (contentRes.groups || []).length;
      metaText = q ? `${total} 个结果，${fc} 个文件` : "";
    }
  } else if (filenameResults && q) {
    metaText = `${filenameResults.total} 个文件`;
  }

  if (!isOpen) return null;

  return (
    <div className="cocoder-search-panel" role="dialog" aria-label="全局搜索" onKeyDown={onPanelKeyDown}>
      <div className="cocoder-search-head">
        {/* 面板内所有可点元素 onMouseDown preventDefault：焦点恒留输入框（对齐 find widget），
            否则点 toggle/tab/结果行后继续打字失效、Esc 前输入框焦点框闪断。 */}
        <div className="cocoder-search-tabs" role="tablist" aria-label="搜索模式">
          <button
            type="button"
            role="tab"
            aria-selected={mode === "content"}
            className={`cocoder-search-tab${mode === "content" ? " cocoder-search-tab--active" : ""}`}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => setMode("content")}
          >
            内容
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === "filename"}
            className={`cocoder-search-tab${mode === "filename" ? " cocoder-search-tab--active" : ""}`}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => setMode("filename")}
          >
            文件名
          </button>
        </div>
        <button
          type="button"
          className="cocoder-search-close cocoder-search-gear"
          aria-label="搜索排除目录"
          title="搜索排除目录"
          aria-haspopup="dialog"
          onMouseDown={(e) => e.preventDefault()}
          onClick={openExcludeModal}
        >
          <Settings size={14} aria-hidden />
        </button>
        <button
          type="button"
          className="cocoder-search-close"
          aria-label="关闭搜索"
          title="关闭（Esc）"
          onMouseDown={(e) => e.preventDefault()}
          onClick={onClose}
        >
          <X size={14} aria-hidden />
        </button>
      </div>

      <div className="cocoder-search-inputrow">
        <Search size={12} className="cocoder-search-inputicon" aria-hidden />
        <input
          ref={inputRef}
          className="cocoder-search-input"
          type="text"
          value={inputValue}
          placeholder={mode === "content" ? "搜索文件内容…" : "搜索文件名…"}
          spellCheck={false}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={(e) => {
            composingRef.current = false;
            setQuery(e.target.value); // Chromium 里最后的 input 事件先于 compositionend，上屏文本在这里统一提交
          }}
          onChange={(e) => {
            setInputValue(e.target.value);
            if (!composingRef.current && !e.nativeEvent?.isComposing) setQuery(e.target.value);
          }}
        />
        {mode === "content" ? (
          <>
            <button
              type="button"
              className={`cocoder-search-opt${caseSensitive ? " cocoder-search-opt--on" : ""}`}
              title="区分大小写"
              aria-label="区分大小写"
              aria-pressed={caseSensitive}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => setCaseSensitive((v) => !v)}
            >
              <CaseSensitive size={16} aria-hidden />
            </button>
            <button
              type="button"
              className={`cocoder-search-opt${isRegex ? " cocoder-search-opt--on" : ""}`}
              title="正则表达式"
              aria-label="正则表达式"
              aria-pressed={isRegex}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => setIsRegex((v) => !v)}
            >
              <Regex size={16} aria-hidden />
            </button>
            <button
              type="button"
              className={`cocoder-search-opt cocoder-search-filtertoggle${filtersOpen ? " cocoder-search-opt--on" : ""}${hasFilterInput ? " cocoder-search-filtertoggle--dot" : ""}`}
              title="文件过滤（include / exclude）"
              aria-label="文件过滤"
              aria-expanded={filtersOpen}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                setFiltersOpen((v) => !v);
                // 收起时若焦点在过滤框，会随 visibility:hidden 丢到 body（面板 Esc/导航全失效）——归还主输入框。
                if (filtersOpen) inputRef.current?.focus();
              }}
            >
              <Filter size={13} aria-hidden />
            </button>
          </>
        ) : null}
      </div>

      {/* files to include / exclude：常驻挂载靠 class 折叠（max-height 过渡），
          折叠态 visibility:hidden 挡 Tab 焦点；输入不落库，折叠后仍生效（漏斗徽标点提示）。 */}
      {mode === "content" ? (
        <div className={`cocoder-search-filters${filtersOpen ? " cocoder-search-filters--open" : ""}`} aria-hidden={!filtersOpen}>
          <label className="cocoder-search-filterfield">
            <span className="cocoder-search-filterlabel">要包含的文件</span>
            <input
              className="cocoder-search-filterinput"
              type="text"
              value={includeValue}
              placeholder="src/ | *.js"
              spellCheck={false}
              tabIndex={filtersOpen ? 0 : -1}
              onChange={(e) => setIncludeValue(e.target.value)}
              onKeyDown={(e) => {
                // Enter/↑↓ 不透传成面板结果导航（Esc 仍冒泡：关面板）
                if (e.key === "Enter" || e.key === "ArrowDown" || e.key === "ArrowUp") e.stopPropagation();
              }}
            />
          </label>
          <label className="cocoder-search-filterfield">
            <span className="cocoder-search-filterlabel">要排除的文件（叠加在默认排除之上）</span>
            <input
              className="cocoder-search-filterinput"
              type="text"
              value={excludeValue}
              placeholder="*.min.js | test/"
              spellCheck={false}
              tabIndex={filtersOpen ? 0 : -1}
              onChange={(e) => setExcludeValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === "ArrowDown" || e.key === "ArrowUp") e.stopPropagation();
              }}
            />
          </label>
          {filterWarn ? <div className="cocoder-search-filterwarn" role="alert">{filterWarn}</div> : null}
          {roots.length > 1 ? (
            <label className="cocoder-search-filterfield">
              <span className="cocoder-search-filterlabel">搜索的文件夹</span>
              <div className="cocoder-search-roots">
                {roots.map((r) => {
                  const on = rootToggles.has(r.id);
                  const label = r.label || r.path;
                  const dup = rootLabelCounts.get(label) > 1;
                  return (
                    <button
                      key={r.id}
                      type="button"
                      className={`cocoder-search-roottag${on ? "" : " cocoder-search-roottag--off"}`}
                      title={dup ? `${r.absPath} · ${deviceName(r.deviceId)}` : r.absPath}
                      tabIndex={filtersOpen ? 0 : -1}
                      onClick={() => setRootToggles((prev) => { if (on && prev.size <= 1) return prev; const next = new Set(prev); if (on) next.delete(r.id); else next.add(r.id); return next; })}
                    >
                      {label}
                      {dup ? (
                        <span className="cocoder-search-roottag__dev"> · {truncDeviceName(deviceName(r.deviceId))}</span>
                      ) : null}
                    </button>
                  );
                })}
                </div>
            </label>
          ) : null}
        </div>
      ) : null}

      {metaText || contentLoading || indexBuilding ? (
        <div className="cocoder-search-meta" role="status">
          {contentLoading || indexBuilding ? <Loader2 size={11} className="cocoder-add-spin" aria-hidden /> : null}
          <span>
            {metaText}
            {indexBuilding ? `${metaText ? " · " : ""}索引中（${indexState.count || 0} 个文件）…` : ""}
          </span>
        </div>
      ) : null}

      {/* 截断/不完整提示 */}
      {mode === "content" && contentRes.status === "ok" && (contentRes.capped || contentRes.timedOut) ? (
        <div className="cocoder-search-note" role="status">
          {contentRes.capped ? `已达 ${CONTENT_MAX_RESULTS} 条上限${contentRes.timedOut ? "（部分搜索超时）" : ""}` : "搜索超时"}，结果可能不完整
        </div>
      ) : null}
      {mode === "filename" && indexState.status === "ok" && indexState.truncated ? (
        <div className="cocoder-search-note" role="status">文件过多，索引不完整（已收录 {indexState.files.length} 个）</div>
      ) : null}
      {mode === "filename" && filenameResults?.clipped ? (
        <div className="cocoder-search-note" role="status">仅显示前 {FILENAME_MAX_SHOWN} 个文件</div>
      ) : null}
      {/* 部分根所在执行端需升级 */}
      {mode === "content" && !allRootsNeedUpgrade && upgradeRoots.length > 0 ? (
        <div className="cocoder-search-note cocoder-search-note--warn" role="status">
          <AlertTriangle size={11} aria-hidden />
          <span>{upgradeRoots.map((r) => r.label).join("、")} 所在执行端需升级后才能搜索内容</span>
        </div>
      ) : null}
      {mode === "content" && contentRes.status === "ok" && (contentRes.errors || []).length > 0 ? (
        <div className="cocoder-search-note cocoder-search-note--warn" role="status">
          <AlertTriangle size={11} aria-hidden />
          <span>
            {(contentRes.errors || [])
              .map((x) => `${multiRoot ? `${x.root.label}：` : ""}${x.error}`)
              .join("；")}
          </span>
        </div>
      ) : null}

      <div className="cocoder-search-body" ref={bodyRef}>
        {allRootsNeedUpgrade ? (
          <div className="cocoder-search-upgrade">
            <MonitorUp size={22} aria-hidden />
            <p className="cocoder-search-upgrade-title">当前执行端不支持全局内容搜索</p>
            <p className="cocoder-search-upgrade-hint">
              升级执行端 CLI 到最新版后重试（{[...new Set(upgradeRoots.map((r) => deviceName(r.deviceId)))].join("、")}）
            </p>
          </div>
        ) : mode === "content" ? (
          !q ? (
            <div className="cocoder-search-hint">输入关键词，在工作区所有文件内容中搜索</div>
          ) : contentRes.status === "ok" && !(contentRes.groups || []).length && !contentLoading ? (
            <div className="cocoder-search-hint">无匹配结果</div>
          ) : (
            (contentRes.groups || []).map((g) => {
              const isCollapsed = collapsed.has(g.key);
              const dir = pathDirname(g.relPath);
              const fileName = g.relPath.split(/[/\\]/).pop();
              return (
                <div key={g.key} className="cocoder-search-group">
                  <div
                    className="cocoder-search-grouphead"
                    role="button"
                    tabIndex={-1}
                    title={g.absPath}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => toggleGroup(g.key)}
                  >
                    {isCollapsed ? <ChevronRight size={12} aria-hidden /> : <ChevronDown size={12} aria-hidden />}
                    <CocoderFileIcon name={fileName} size={13} />
                    <span className="cocoder-search-groupname">{fileName}</span>
                    <span className="cocoder-search-groupdir">{multiRoot ? g.absPath : dir}</span>
                    <span className="cocoder-search-groupcount">{g.matches.length}</span>
                  </div>
                  {!isCollapsed
                    ? g.matches.map((m) => {
                        const itemKey = `${g.key}:${m.line}:${m.col}`;
                        const clipped = clipForDisplay(m.text, Math.max(0, (m.col || 1) - 1));
                        const [pre, hit, post] = splitMatch(clipped.text, clipped.colIdx + 1, debouncedQuery.trim(), {
                          isRegex,
                          caseSensitive,
                        });
                        return (
                          <div
                            key={itemKey}
                            data-skey={itemKey}
                            className={`cocoder-search-match${selKey === itemKey ? " cocoder-search-match--sel" : ""}`}
                            role="button"
                            tabIndex={-1}
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() => openMatch(g, m, itemKey)}
                          >
                            <span className="cocoder-search-lineno">{m.line}</span>
                            <span className="cocoder-search-linetext">
                              {pre}
                              {hit ? <mark>{hit}</mark> : null}
                              {post}
                            </span>
                          </div>
                        );
                      })
                    : null}
                  {!isCollapsed && g.matchesTruncated ? (
                    <div className="cocoder-search-note">该文件命中过多，已截断</div>
                  ) : null}
                </div>
              );
            })
          )
        ) : indexState.status === "error" ? (
          <div className="cocoder-search-hint cocoder-search-hint--error">索引失败：{indexState.error}</div>
        ) : !q ? (
          <div className="cocoder-search-hint">输入文件名过滤（多个关键词以空格分隔）</div>
        ) : filenameResults && !filenameResults.files.length && !indexBuilding ? (
          <div className="cocoder-search-hint">无匹配文件</div>
        ) : (
          (filenameResults?.files || []).map((f) => {
            const itemKey = `${f.deviceId}:${f.absPath}`;
            const dir = pathDirname(f.relPath);
            return (
              <div
                key={itemKey}
                data-skey={itemKey}
                className={`cocoder-search-fileitem${selKey === itemKey ? " cocoder-search-match--sel" : ""}`}
                role="button"
                tabIndex={-1}
                title={f.absPath}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => openFileResult(f, itemKey)}
              >
                <CocoderFileIcon name={f.name} size={13} />
                <span className="cocoder-search-groupname">{f.name}</span>
                <span className="cocoder-search-groupdir">{dir}</span>
              </div>
            );
          })
        )}
      </div>

      {/* 搜索排除目录弹窗：一行一条规则（开关点亮/点灭 + 目录名 + 删除），底部加号行添加。
          目录名纯展示——改名走删除+新加；点灭的规则保存后仍在列表里，只是不参与排除。
          portal 事件仍沿 React 树冒回面板 onKeyDown——容器级 stopPropagation 全截断：
          Esc 只关本弹窗、加号行里 Enter/方向键不透传成结果导航。 */}
      {excludeOpen
        ? createPortal(
            <div
              className="cocoder-add-backdrop"
              {...backdropDismiss(closeExcludeModal)}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (e.key === "Escape" && !e.nativeEvent?.isComposing) closeExcludeModal();
              }}
            >
              <div
                className="cocoder-add-modal cocoder-ignore-modal"
                onClick={(e) => e.stopPropagation()}
                role="dialog"
                aria-label="配置搜索排除规则"
              >
                <div className="cocoder-add-header">
                  <span className="cocoder-add-title">搜索排除规则</span>
                  <button type="button" className="cocoder-add-close" onClick={closeExcludeModal} aria-label="关闭">
                    <X size={16} aria-hidden />
                  </button>
                </div>

                <label className="cocoder-add-label">
                  内容搜索时跳过点亮的规则；点灭 = 暂不排除。目录名任意层级剪枝；*.lock 匹配文件和目录；尾 / 只匹配目录；含 / 从文件夹根算路径。作用于本对话的所有文件夹
                </label>
                <div className="cocoder-ignore-list" ref={excludeListRef} role="list">
                  {excludeDraft.map((r) => (
                    <div key={r.name} className="cocoder-ignore-row" role="listitem">
                      <button
                        type="button"
                        role="switch"
                        aria-checked={r.enabled}
                        className={`cocoder-ignore-toggle${r.enabled ? " is-on" : ""}`}
                        onClick={() => toggleExcludeRule(r.name)}
                        aria-label={`${r.enabled ? "停用" : "启用"}排除 ${r.name}`}
                      >
                        <span className="cocoder-ignore-toggle-thumb" />
                      </button>
                      <span className={`cocoder-ignore-name${r.enabled ? "" : " cocoder-ignore-name--off"}`} title={r.name}>
                        {r.name}
                      </span>
                      <span className="cocoder-ignore-type" aria-hidden>{derivePatternType(r.name)}</span>
                      <button
                        type="button"
                        className="cocoder-ignore-del"
                        onClick={() => removeExcludeRule(r.name)}
                        aria-label={`删除排除规则 ${r.name}`}
                      >
                        <X size={13} aria-hidden />
                      </button>
                    </div>
                  ))}
                  {excludeDraft.length === 0 ? <div className="cocoder-ignore-empty">暂无规则：不排除任何目录</div> : null}
                </div>
                <div className="cocoder-ignore-addrow">
                  <button
                    type="button"
                    className="cocoder-ignore-addbtn"
                    onClick={addExcludeRule}
                    disabled={!excludeNewName.trim()}
                    aria-label="添加排除规则"
                  >
                    <Plus size={14} aria-hidden />
                  </button>
                  <input
                    className="cocoder-add-input cocoder-ignore-addinput"
                    value={excludeNewName}
                    placeholder="build/ | *.lock | /dist"
                    spellCheck={false}
                    autoFocus
                    onChange={(e) => setExcludeNewName(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.nativeEvent?.isComposing) addExcludeRule();
                    }}
                  />
                </div>
                {/* 不支持语法（**、! 取反）只警告不阻止添加：引擎侧编译时静默跳过该规则 */}
                {validatePattern(excludeNewName) ? (
                  <div className="cocoder-ignore-warn" role="alert">{validatePattern(excludeNewName)}</div>
                ) : null}

                <div className="cocoder-add-actions">
                  <button
                    type="button"
                    className="cocoder-add-cancel cocoder-ignore-reset"
                    onClick={() => {
                      setExcludeDraft(DEFAULT_SEARCH_EXCLUDE_PATTERNS.map((name) => ({ name, enabled: true })));
                      setExcludeNewName("");
                    }}
                  >
                    恢复默认
                  </button>
                  <button type="button" className="cocoder-add-cancel" onClick={closeExcludeModal}>取消</button>
                  <button type="button" className="cocoder-add-confirm" onClick={saveExcludeModal}>保存</button>
                </div>
              </div>
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}

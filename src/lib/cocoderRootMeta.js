/**
 * Cocoder 搜索排除规则（本地 localSettings，跨设备不同步、服务器不管）。
 * 按对话存一份规则数组（key: sessionId=conversation id）：该对话下所有工作区根共用同一份，
 * 每次搜索经 /api/cocoder/search_files 的 exclude_patterns 透传到执行端 tree_grep。
 * 规则语法是 gitignore 子集（引擎实现见 tree_grep.compile_exclude_rules）：
 *   纯目录名精确剪枝（node_modules）｜名称 glob 文件目录都吃（*.lock、test_*）
 *   尾斜杠只匹配目录（build/、glob 加尾斜杠同理）｜含 / 锚定工作区根的路径（/dist、dist/assets）
 *   不支持 ! 取反与 **（validatePattern 输入时提示，引擎静默不生效）。
 *   （块注释里写不了「glob 加尾斜杠」的字面例子——* 后跟 / 会终止注释，别改回去）
 * 存储项为 {name, enabled}——name 字段语义从「目录名」升级为「pattern」，结构不变；
 * 点灭的规则保留在列表里（重开弹窗可再点亮），只是不参与排除；
 * 旧数据是纯 string[]，读取时视作全部 enabled，写回即升级为对象格式。
 * 未配置过的对话读到默认列表；对话删除后配置残留本地（条目极小，不做清理）。
 */

import { lsGetJSON, lsSetJSON } from "./localSettings.js";

const META_KEY = "cocoder.sessionSearchExcludeDirs"; // cocoder.* 命名空间：清空本地偏好时保留（对齐 cocoder.ignorePatterns）

/**
 * 搜索默认排除规则——与执行端 runtime_service.DEFAULT_SEARCH_EXCLUDE_DIRS +
 * DEFAULT_SEARCH_EXCLUDE_PATTERNS 保持严格一致
 * （前端要展示/可编辑，所以必须有自己的一份；改动须两处同步：runtime_service + 这里）。
 * 目录只收「几乎不可能是手写源码」的依赖/产物/缓存目录；bin、lib、deps 这类
 * 常放真实源码的名字刻意不收，宁可慢也不能漏检。
 * 文件级只收 lockfile 与压缩产物；不排 *.log——logs/ 目录已排，文件级再排过头。
 */
export const DEFAULT_SEARCH_EXCLUDE_PATTERNS = [
  // 版本控制
  ".git", ".hg", ".svn",
  // JS / 前端依赖与框架产物
  "node_modules", "bower_components", ".next", ".nuxt", ".output",
  ".svelte-kit", ".astro", ".docusaurus", ".angular", ".expo",
  ".turbo", ".parcel-cache", ".yarn", ".npm", ".pnpm-store", ".nyc_output",
  // Python 虚拟环境 / 缓存
  "__pycache__", ".venv", "venv", "env", "site-packages",
  ".tox", ".nox", ".mypy_cache", ".pytest_cache", ".ruff_cache",
  ".eggs", ".ipynb_checkpoints", "htmlcov",
  // 通用构建产物
  "dist", "build", "out", "target", "release", "debug", "obj",
  "_build", "zig-cache", "zig-out", "cmake-build-debug", "cmake-build-release",
  // vendoring / 移动端 / JVM
  "vendor", "Pods", "Carthage", "DerivedData", ".build", ".gradle", ".dart_tool",
  // 其他缓存 / 基础设施
  ".cache", "coverage", ".terraform", ".serverless", ".vercel", ".stack-work", "logs",
  // 文件级：lockfile / 压缩产物
  "package-lock.json", "yarn.lock", "pnpm-lock.yaml", "Cargo.lock", "poetry.lock",
  "*.min.js", "*.min.css",
];

/**
 * 从 pattern 推导类型徽标：'dir'（目录）| 'name'（名称 glob，文件目录都匹配）| 'path'（根锚定路径）。
 * 纯字面无斜杠归 'dir'——兼容旧目录名规则的展示语义（引擎侧同名文件其实也会被排除）。
 */
export function derivePatternType(pattern) {
  const p = String(pattern || "").trim();
  if (p.endsWith("/")) return "dir";
  if (p.includes("/")) return "path";
  if (/[*?[]/.test(p)) return "name";
  return "dir";
}

/** 校验 pattern：返回 null（合法）或警告字符串（不阻止添加，引擎会静默跳过不支持的规则）。 */
export function validatePattern(pattern) {
  const p = String(pattern || "").trim();
  if (p.includes("**")) return "** 暂不支持，该规则不会生效";
  if (p.includes("!")) return "! 取反暂不支持，该规则不会生效";
  return null;
}

function readMetaMap() {
  const m = lsGetJSON(META_KEY, null);
  return m && typeof m === "object" && !Array.isArray(m) ? m : {};
}

/** 条目宽容归一：string（旧格式，视作 enabled）或 {name, enabled}；去空白、按 name 去重（保留首见状态）。 */
function normalizeRules(rules) {
  const seen = new Set();
  const out = [];
  for (const r of Array.isArray(rules) ? rules : []) {
    const isObj = r && typeof r === "object";
    const name = String((isObj ? r.name : r) || "").trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push({ name, enabled: isObj ? r.enabled !== false : true });
  }
  return out;
}

/**
 * 某对话的完整排除规则（含点灭项，弹窗展示用）。未配置过（新对话/异端首用）回退默认列表全开。
 * 返回新数组（元素也是新对象），调用方可随意改；空数组是合法值（用户清空 = 全不排除）。
 */
export function getSessionSearchExcludeRules(sessionId) {
  const raw = readMetaMap()[String(sessionId || "")];
  return Array.isArray(raw) ? normalizeRules(raw) : DEFAULT_SEARCH_EXCLUDE_PATTERNS.map((name) => ({ name, enabled: true }));
}

/** 写某对话的排除规则（含点灭项）。sessionId 为空（欢迎态无 cid）时静默不落库。 */
export function setSessionSearchExcludeRules(sessionId, rules) {
  const id = String(sessionId || "").trim();
  if (!id) return;
  const map = readMetaMap();
  map[id] = normalizeRules(rules);
  lsSetJSON(META_KEY, map);
}

/** 某对话实际生效的排除 pattern（仅点亮项）——搜索链路的消费口，随 exclude_patterns 上行。 */
export function getSessionSearchExcludePatterns(sessionId) {
  return getSessionSearchExcludeRules(sessionId).filter((r) => r.enabled).map((r) => r.name);
}

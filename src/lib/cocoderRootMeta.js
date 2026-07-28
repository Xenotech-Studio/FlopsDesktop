/**
 * Cocoder 工作区根级 meta（本地 localSettings，跨设备不同步、服务器不管）。
 * cocoder 桶（服务端）只存根 id 列表；根级配置放这里，key: rootId（deviceId:absPath）。
 * 目前唯一字段 searchExcludeDirs：全局内容搜索的排除目录名列表（string[]），
 * 每次搜索经 /api/cocoder/search_files 的 exclude_dirs 透传到执行端 tree_grep。
 * 根关闭后 meta 保留——同一根重新添加时沿用用户改过的配置。
 */

import { lsGetJSON, lsSetJSON } from "./localSettings.js";

const META_KEY = "cocoder.rootMeta"; // cocoder.* 命名空间：清空本地偏好时保留（对齐 cocoder.ignorePatterns）

/**
 * 搜索默认排除目录——与执行端 runtime_service.DEFAULT_SEARCH_EXCLUDE_DIRS 保持一致
 * （前端要展示/可编辑，所以必须有自己的一份；改动时两边同步）。
 * 只收「几乎不可能是手写源码」的依赖/产物/缓存目录；bin、lib、deps 这类
 * 常放真实源码的名字刻意不收，宁可慢也不能漏检。
 */
export const DEFAULT_SEARCH_EXCLUDE_DIRS = [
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
];

function readMetaMap() {
  const m = lsGetJSON(META_KEY, null);
  return m && typeof m === "object" && !Array.isArray(m) ? m : {};
}

function normalizeDirs(dirs) {
  return Array.from(new Set((Array.isArray(dirs) ? dirs : []).map((d) => String(d || "").trim()).filter(Boolean)));
}

/**
 * 某根的搜索排除目录。未配置过（旧根/异端添加）回退默认列表。
 * 返回新数组，调用方可随意持有；空数组是合法值（用户清空 = 全不排除）。
 */
export function getRootSearchExcludeDirs(rootId) {
  const meta = readMetaMap()[String(rootId || "")];
  const dirs = meta && Array.isArray(meta.searchExcludeDirs) ? meta.searchExcludeDirs : null;
  return dirs ? normalizeDirs(dirs) : [...DEFAULT_SEARCH_EXCLUDE_DIRS];
}

/** 写某根的搜索排除目录（去重去空白）。 */
export function setRootSearchExcludeDirs(rootId, dirs) {
  const id = String(rootId || "").trim();
  if (!id) return;
  const map = readMetaMap();
  map[id] = { ...(map[id] || {}), searchExcludeDirs: normalizeDirs(dirs) };
  lsSetJSON(META_KEY, map);
}

/** 新建根时初始化：已有配置（同根重新添加）不覆盖，否则落默认列表。 */
export function initRootSearchExcludeDirs(rootId) {
  const id = String(rootId || "").trim();
  if (!id) return;
  const map = readMetaMap();
  if (map[id] && Array.isArray(map[id].searchExcludeDirs)) return;
  map[id] = { ...(map[id] || {}), searchExcludeDirs: [...DEFAULT_SEARCH_EXCLUDE_DIRS] };
  lsSetJSON(META_KEY, map);
}

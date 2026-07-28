"""目录树全文检索引擎（Cocoder 全局搜索 / local_search_files 共用）。

纯 Python、零系统依赖：os.walk 递归 + 字面量 str.find / re 行匹配。
两个消费方共用同一套排除规则与结果结构，各自只做序列化：
  - runtime_service.search_workspace_files → local_search_files 工具（LLM agent）
  - server /api/cocoder/search_files → Cocoder 全局搜索 UI

设计约束（与产品确认过，改动前先想清楚）：
  - 三重硬上限：max_results（200）、单文件 1.5MB、总超时 10s；truncated 必须返回
  - 二进制判定用文本扩展名白名单，**不做 NUL 嗅探**——自家源码里就有字面 NUL
    （CocoderFileTree 等），嗅探会把它们误伤成 binary
  - 单行匹配前截到 10k 字符，防超长行上的 ReDoS / O(n²) 字面量扫描
  - 默认字面量匹配；is_regex=True 才走 re，re.error 由 grep_tree 转成结构化错误
"""

from __future__ import annotations

import os
import re
import threading
import time
from pathlib import Path
from typing import Any, Callable, Dict, Generator, List, Optional

MAX_RESULTS_CAP = 200
DEFAULT_MAX_FILE_BYTES = 1_572_864  # 1.5MB
DEFAULT_TIMEOUT_SECONDS = 10.0
MAX_LINE_MATCH_CHARS = 10_000  # 匹配前的单行截断
MAX_LINE_OUTPUT_CHARS = 400  # 返回给消费方的单行展示截断
MAX_MATCHES_PER_FILE = 100  # 单文件命中上限，防一个 lock 文件吃光全局预算

# 硬编码默认排除目录（按目录名精确剪枝，任意层级生效）。
# 只收「几乎不可能是手写源码」的依赖/产物/缓存目录；bin、lib、deps 这类
# 常放真实源码的名字刻意不收，宁可慢也不能漏检。
EXCLUDED_DIR_NAMES = frozenset(
    {
        # 版本控制
        ".git", ".hg", ".svn",
        # JS / 前端依赖与框架产物
        "node_modules", "bower_components", ".next", ".nuxt", ".output",
        ".svelte-kit", ".astro", ".docusaurus", ".angular", ".expo",
        ".turbo", ".parcel-cache", ".yarn", ".npm", ".pnpm-store", ".nyc_output",
        # Python 虚拟环境 / 缓存
        "__pycache__", ".venv", "venv", "env", "site-packages",
        ".tox", ".nox", ".mypy_cache", ".pytest_cache", ".ruff_cache",
        ".eggs", ".ipynb_checkpoints", "htmlcov",
        # 通用构建产物（release/debug 兼 Rust target 子目录与 MSVC/CMake 输出）
        "dist", "build", "out", "target", "release", "debug", "obj",
        "_build", "zig-cache", "zig-out", "cmake-build-debug", "cmake-build-release",
        # vendoring / 移动端 / JVM
        "vendor", "Pods", "Carthage", "DerivedData", ".build", ".gradle", ".dart_tool",
        # 其他缓存 / 基础设施
        ".cache", "coverage", ".terraform", ".serverless", ".vercel", ".stack-work",
    }
)

# 文本扩展名白名单（小写、不含点）。不在名单且文件名也不认识的一律跳过。
TEXT_FILE_EXTENSIONS = frozenset(
    {
        # 代码
        "py", "pyi", "pyx", "js", "jsx", "ts", "tsx", "mjs", "cjs", "vue", "svelte",
        "c", "h", "cc", "hh", "cpp", "hpp", "cxx", "hxx", "m", "mm", "swift",
        "java", "kt", "kts", "groovy", "go", "rs", "rb", "erb", "php", "pl", "pm",
        "lua", "r", "jl", "ex", "exs", "erl", "hrl", "hs", "elm", "scala", "sc",
        "clj", "cljs", "cljc", "edn", "dart", "zig", "sol", "cs", "fs", "vb",
        # 脚本 / shell
        "sh", "bash", "zsh", "fish", "ps1", "psm1", "bat", "cmd", "awk", "sed",
        # 标记 / 文档
        "md", "markdown", "txt", "text", "rst", "org", "adoc", "tex", "bib",
        "html", "htm", "xhtml", "xml", "xsl", "xsd", "svg",
        # 样式
        "css", "scss", "sass", "less", "styl",
        # 配置 / 数据
        "json", "jsonc", "json5", "yaml", "yml", "toml", "ini", "cfg", "conf",
        "properties", "env", "gradle", "tf", "tfvars", "nix", "editorconfig",
        "sql", "graphql", "gql", "proto", "csv", "tsv", "log", "lock",
        "diff", "patch",
    }
)

# 无扩展名/点开头但已知是文本的文件名（小写精确匹配；.env* 前缀族单独放行）
TEXT_FILE_NAMES = frozenset(
    {
        "makefile", "dockerfile", "gemfile", "rakefile", "procfile", "brewfile",
        "justfile", "vagrantfile", "license", "notice", "authors", "changelog",
        "readme", "todo", "codeowners",
        ".gitignore", ".gitattributes", ".gitmodules", ".dockerignore",
        ".npmrc", ".nvmrc", ".prettierrc", ".prettierignore", ".eslintrc",
        ".eslintignore", ".babelrc", ".editorconfig", ".flake8", ".pylintrc",
    }
)


class GrepStats:
    """iter_grep 的带外统计：生成器提前收束时把原因带出来给收集器。"""

    __slots__ = ("files_scanned", "files_skipped_large", "stop_reason")

    def __init__(self) -> None:
        self.files_scanned = 0
        self.files_skipped_large = 0
        self.stop_reason: Optional[str] = None  # None | "timeout" | "cancelled"


def is_searchable_text_file(name: str) -> bool:
    lower = name.lower()
    if lower in TEXT_FILE_NAMES or lower.startswith(".env"):
        return True
    dot = lower.rfind(".")
    if dot <= 0:  # 无扩展名，或 .foo 这种点开头单段名
        return False
    return lower[dot + 1 :] in TEXT_FILE_EXTENSIONS


def _build_matcher(
    query: str, is_regex: bool, case_sensitive: bool
) -> Callable[[str], Optional[int]]:
    """返回 line -> 首个命中的 0-based 列号（未命中 None）。is_regex 时可能抛 re.error。"""
    if is_regex:
        rx = re.compile(query, 0 if case_sensitive else re.IGNORECASE)

        def _match_regex(line: str) -> Optional[int]:
            m = rx.search(line)
            return m.start() if m else None

        return _match_regex

    needle = query if case_sensitive else query.lower()

    def _match_literal(line: str) -> Optional[int]:
        hay = line if case_sensitive else line.lower()
        idx = hay.find(needle)
        return idx if idx >= 0 else None

    return _match_literal


_REGEX_META = frozenset(".^$*+?{}[]()|\\")


def _regex_required_prefix(pattern: str) -> str:
    """提取 regex 开头的必需字面前缀，用于文件内容级 C 速预筛。

    必须保守：返回值要满足「所有匹配都以它开头」，宁可返回 ""（不预筛、走全逐行）
    也不能多给一个字符造成漏检。顶层 alternation（|）使前缀整体作废；
    *?{ 量词使前一字符可选，回退一个；+ 至少一次，前缀完整保留。
    """
    out: List[str] = []
    for ch in pattern:
        if ch in _REGEX_META:
            if ch == "|":
                return ""
            if ch in "*?{" and out:
                out.pop()
            break
        out.append(ch)
    return "".join(out)


def _clip_line(line: str, idx: int) -> tuple:
    """把展示文本截到 MAX_LINE_OUTPUT_CHARS，保证命中位置可见；返回 (text, 1-based col)。"""
    if len(line) <= MAX_LINE_OUTPUT_CHARS:
        return line, idx + 1
    if idx < MAX_LINE_OUTPUT_CHARS - 40:
        return line[:MAX_LINE_OUTPUT_CHARS] + "…", idx + 1
    start = idx - 80
    clipped = "…" + line[start : start + MAX_LINE_OUTPUT_CHARS] + "…"
    return clipped, (idx - start) + 2  # +1 转 1-based，+1 补头部省略号


def iter_grep(
    base_path: Path,
    query: str,
    *,
    is_regex: bool = False,
    case_sensitive: bool = False,
    max_file_bytes: int = DEFAULT_MAX_FILE_BYTES,
    max_matches_per_file: int = MAX_MATCHES_PER_FILE,
    deadline: Optional[float] = None,
    stats: Optional[GrepStats] = None,
    stop_event: Optional[threading.Event] = None,
) -> Generator[Dict[str, Any], None, None]:
    """逐文件 yield {"path", "matches":[{"line","col","text"}], "matches_truncated"?}。

    生成器只在有命中的文件上 yield；消费方收集够了直接停（close）即可。
    deadline 为 time.monotonic() 绝对值；超时置 stats.stop_reason 后静默收束。
    stop_event 供外部（cancel_tool 传播）中途取消：置位后在下一检查点收束，
    stop_reason="cancelled"——僵尸搜索线程跑满 10s 抢 GIL 会拖垮后续搜索。
    """
    matcher = _build_matcher(query, is_regex, case_sensitive)
    # 文件级快速拒绝：整文件内容一次 C 级 find，没命中就不进逐行循环。
    # 罕见词全扫（最坏路径）绝大多数文件在这里 O(n) 跳过，是 30ms/1s 基线的关键。
    # 字面量直接用 query；regex 只用「必需字面前缀」预筛（提取不出就全逐行），
    # 正则本体始终逐行 + 10k 截断——不对 1.5MB 整文件跑 re，守住 ReDoS 防线。
    if is_regex:
        _prefix = _regex_required_prefix(query)
        prefilter_needle = (
            (_prefix if case_sensitive else _prefix.lower()) if len(_prefix) >= 3 else None
        )
    else:
        prefilter_needle = query if case_sensitive else query.lower()
    stats = stats if stats is not None else GrepStats()

    def _stopped() -> bool:
        if stop_event is not None and stop_event.is_set():
            stats.stop_reason = "cancelled"
            return True
        if deadline is not None and time.monotonic() > deadline:
            stats.stop_reason = "timeout"
            return True
        return False

    for root, dirs, files in os.walk(base_path, topdown=True):
        if _stopped():
            return
        dirs[:] = sorted(d for d in dirs if d not in EXCLUDED_DIR_NAMES)
        files.sort()
        for name in files:
            if _stopped():
                return
            if not is_searchable_text_file(name):
                continue
            fpath = os.path.join(root, name)
            try:
                if os.stat(fpath).st_size > max_file_bytes:
                    stats.files_skipped_large += 1
                    continue
                with open(fpath, "r", encoding="utf-8", errors="replace") as fh:
                    content = fh.read()
            except OSError:
                continue
            stats.files_scanned += 1
            if prefilter_needle is not None:
                hay = content if case_sensitive else content.lower()
                if prefilter_needle not in hay:
                    continue

            matches: List[Dict[str, Any]] = []
            matches_truncated = False
            for lineno, line in enumerate(content.split("\n"), 1):
                if lineno % 512 == 0 and _stopped():
                    break
                if line.endswith("\r"):
                    line = line[:-1]
                if len(line) > MAX_LINE_MATCH_CHARS:
                    line = line[:MAX_LINE_MATCH_CHARS]
                idx = matcher(line)
                if idx is None:
                    continue
                text, col = _clip_line(line, idx)
                matches.append({"line": lineno, "col": col, "text": text})
                if len(matches) >= max_matches_per_file:
                    matches_truncated = True
                    break

            if matches:
                hit: Dict[str, Any] = {"path": fpath, "matches": matches}
                if matches_truncated:
                    hit["matches_truncated"] = True
                yield hit
            if stats.stop_reason is not None:
                return


def grep_tree(
    base_path: Path,
    query: str,
    *,
    is_regex: bool = False,
    case_sensitive: bool = False,
    max_results: int = MAX_RESULTS_CAP,
    timeout_seconds: float = DEFAULT_TIMEOUT_SECONDS,
    max_file_bytes: int = DEFAULT_MAX_FILE_BYTES,
    stop_event: Optional[threading.Event] = None,
) -> Dict[str, Any]:
    """一次性收集版：跑到 max_results / 超时 / 取消 / 走完为止，返回统一结果结构。

    返回（两个消费方都直接用这一坨，别各自再造字段）：
      {"ok": True, "base_path", "query", "is_regex", "case_sensitive",
       "files": [{"path": 相对 base_path 的 / 分隔路径, "matches": [...]}],
       "file_count", "total_matches", "truncated", "truncate_reason",
       "files_scanned", "elapsed_ms"}
    非法正则返回 {"ok": False, "error": "..."}（不抛，消费方原样透传）。
    """
    max_results = max(1, min(int(max_results), MAX_RESULTS_CAP))
    timeout_seconds = max(0.5, min(float(timeout_seconds), DEFAULT_TIMEOUT_SECONDS))
    started = time.monotonic()
    deadline = started + timeout_seconds
    stats = GrepStats()
    base = Path(base_path)

    files_out: List[Dict[str, Any]] = []
    total = 0
    truncated = False
    truncate_reason: Optional[str] = None

    gen = iter_grep(
        base,
        query,
        is_regex=is_regex,
        case_sensitive=case_sensitive,
        max_file_bytes=max_file_bytes,
        deadline=deadline,
        stats=stats,
        stop_event=stop_event,
    )
    try:
        for hit in gen:
            remaining = max_results - total
            matches = hit["matches"]
            if len(matches) > remaining:
                hit["matches"] = matches[:remaining]
                hit["matches_truncated"] = True
            try:
                rel = os.path.relpath(hit["path"], base)
            except ValueError:  # Windows 跨盘符
                rel = hit["path"]
            hit["path"] = rel.replace(os.sep, "/")
            files_out.append(hit)
            total += len(hit["matches"])
            if total >= max_results:
                truncated = True
                truncate_reason = "max_results"
                break
    except re.error as exc:
        return {"ok": False, "error": f"Invalid regex: {exc}"}
    finally:
        gen.close()

    if stats.stop_reason is not None:  # "timeout" | "cancelled"
        truncated = True
        truncate_reason = truncate_reason or stats.stop_reason

    return {
        "ok": True,
        "base_path": str(base),
        "query": query,
        "is_regex": bool(is_regex),
        "case_sensitive": bool(case_sensitive),
        "files": files_out,
        "file_count": len(files_out),
        "total_matches": total,
        "truncated": truncated,
        "truncate_reason": truncate_reason,
        "files_scanned": stats.files_scanned,
        "elapsed_ms": int((time.monotonic() - started) * 1000),
    }

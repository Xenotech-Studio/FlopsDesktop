"""目录树全文检索引擎（Cocoder 全局搜索 / local_search_files 共用）。

纯 Python、零系统依赖：os.walk 递归 + 字面量 str.find / re 行匹配。
两个消费方共用同一套结果结构，各自只做序列化：
  - runtime_service.search_workspace_files → local_search_files 工具（LLM agent）
  - server /api/cocoder/search_files → Cocoder 全局搜索 UI
排除规则不在引擎里硬编码：由调用者传入（None = 不排除任何东西），默认列表见
runtime_service.DEFAULT_SEARCH_EXCLUDE_DIRS / DEFAULT_SEARCH_EXCLUDE_PATTERNS。
规则语法是 gitignore 子集（compile_exclude_rules）：精确目录名 / 名称 glob（*.lock）/
尾 / 只匹配目录（build/、test_*/）/ 含 / 锚定根的路径规则（/dist、dist/assets）。
不支持 ! 取反与 **（编译时静默跳过，UI 负责输入时提示）。
旧调用方仍可传 exclude_dirs（目录名精确剪枝），内部转成纯 exact_dirs 的 ExcludeRules。
include_rules（files to include）与 exclude 同语法同编译产物，语义取严格对偶：
文件命中 include ⇔ 同规则集作为 exclude 会把它排掉（见 _include_matches）；
命中 = (include 为 None 或 匹配 include) 且 不匹配 exclude。include 只过滤文件不剪目录
——目录不命中不代表子树里没有命中文件，walk 照走，靠 exclude 剪枝控成本。

设计约束（与产品确认过，改动前先想清楚）：
  - 三重硬上限：max_results（200）、单文件 1.5MB、总超时 10s；truncated 必须返回
  - 二进制判定用文本扩展名白名单，**不做 NUL 嗅探**——自家源码里就有字面 NUL
    （CocoderFileTree 等），嗅探会把它们误伤成 binary
  - 单行匹配前截到 10k 字符，防超长行上的 ReDoS / O(n²) 字面量扫描
  - 默认字面量匹配；is_regex=True 才走 re，re.error 由 grep_tree 转成结构化错误
"""

from __future__ import annotations

import fnmatch
import os
import re
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Dict, Generator, List, Optional, Set, Tuple, Union

MAX_RESULTS_CAP = 200
DEFAULT_MAX_FILE_BYTES = 1_572_864  # 1.5MB
DEFAULT_TIMEOUT_SECONDS = 10.0
MAX_LINE_MATCH_CHARS = 10_000  # 匹配前的单行截断
MAX_LINE_OUTPUT_CHARS = 400  # 返回给消费方的单行展示截断
MAX_MATCHES_PER_FILE = 100  # 单文件命中上限，防一个 lock 文件吃光全局预算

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


# 路径规则的段：字面 str 精确比较，含 glob 的段编译成单段全匹配 regex。
_PathSegment = Union[str, "re.Pattern[str]"]


@dataclass
class ExcludeRules:
    """compile_exclude_rules 的产物；无规则时各字段为空/None，walk 循环零额外开销。

    gitignore 语义：不带尾 / 的名字规则同时吃文件和目录（package-lock.json 既排文件
    也排同名目录），所以字面名拆两个 set——exact_dirs 剪目录、exact_files 排文件；
    尾 / 的字面规则只进 exact_dirs。glob 同理拆 dir/file 两条合并 regex（test_*/ 这类
    dir-only glob 不能混进文件排除）。路径规则锚定搜索根，剪目录时 dir_only 与否都参与
    （非 dir_only 的 /dist 命中目录当然也剪），排文件只看非 dir_only 规则。
    """

    exact_dirs: Set[str] = field(default_factory=set)  # 精确目录名 O(1) 剪枝（兼容旧 exclude_dirs）
    exact_files: Set[str] = field(default_factory=set)  # 精确文件名 O(1) 排除
    dir_glob_re: Optional["re.Pattern[str]"] = None  # 目录名 glob，| 合并成一条
    file_glob_re: Optional["re.Pattern[str]"] = None  # 文件名 glob，| 合并成一条
    path_rules: List[Tuple[bool, List[_PathSegment]]] = field(default_factory=list)  # (dir_only, 段列表)


def _has_glob(text: str) -> bool:
    return any(ch in text for ch in "*?[")


def _match_segments(rule_segs: List[_PathSegment], path_segs: List[str]) -> bool:
    """路径规则逐段匹配：段数必须相等（规则命中目录后靠剪枝覆盖子树，无需前缀语义）。"""
    if len(rule_segs) != len(path_segs):
        return False
    for rs, ps in zip(rule_segs, path_segs):
        if isinstance(rs, str):
            if rs != ps:
                return False
        elif rs.match(ps) is None:  # fnmatch.translate 产物自带 \Z，match 即全段匹配
            return False
    return True


def _include_matches(name: str, rel_segs: List[str], rules: ExcludeRules) -> bool:
    """include 语义：文件是否被规则集打中（与同规则作 exclude 排掉该文件严格对偶）。

    - exact_files / file_glob_re：文件名直接命中（src、*.js）
    - exact_dirs / dir_glob_re：任一祖先目录名命中（src/、test_*/ ——任意层级，
      与 exclude 侧 _dir_excluded 的任意层级剪枝对齐）
    - path_rules：dir_only（dist/assets/）→ rel_segs 以规则段为前缀（文件在该路径之下）；
      非 dir_only（/dist）→ 全路径全等（文件本体）或同样的前缀（目录本体——对齐
      exclude 侧「非 dir_only 命中目录也剪」）
    """
    if name in rules.exact_files:
        return True
    if rules.file_glob_re is not None and rules.file_glob_re.match(name):
        return True
    if rules.exact_dirs or rules.dir_glob_re is not None:
        for seg in rel_segs:
            if seg in rules.exact_dirs:
                return True
            if rules.dir_glob_re is not None and rules.dir_glob_re.match(seg):
                return True
    for dir_only, rsegs in rules.path_rules:
        if not dir_only and _match_segments(rsegs, rel_segs + [name]):
            return True
        n = len(rsegs)
        if len(rel_segs) >= n and _match_segments(rsegs, rel_segs[:n]):
            return True
    return False


def compile_exclude_rules(patterns: Optional[List[str]]) -> ExcludeRules:
    """把 gitignore 子集规则列表编译成 ExcludeRules（语法见模块 docstring）。

    逐条：trim → 跳过空行/# 注释/含 ! 或 ** 的不支持规则（静默不生效，UI 输入时已提示）。
    尾 / 记 dir_only；含 / 走路径规则（锚定根，逐段 字面 or fnmatch.translate 单段 regex）；
    不含 / 按有无 glob 字符分流到精确名 set 或名称 glob（| 合并编译一次）。
    """
    exact_dirs: Set[str] = set()
    exact_files: Set[str] = set()
    dir_globs: List[str] = []
    file_globs: List[str] = []
    path_rules: List[Tuple[bool, List[_PathSegment]]] = []

    for raw in patterns or []:
        pat = str(raw).strip()
        if not pat or pat.startswith("#") or "!" in pat or "**" in pat:
            continue
        dir_only = pat.endswith("/")
        pat = pat.rstrip("/")
        if not pat:
            continue
        if "/" in pat:
            segs: List[_PathSegment] = [
                re.compile(fnmatch.translate(s)) if _has_glob(s) else s
                for s in pat.split("/")
                if s  # 丢 /dist 的空首段与连续 // 的空段
            ]
            if segs:
                path_rules.append((dir_only, segs))
        elif _has_glob(pat):
            piece = f"(?:{fnmatch.translate(pat)})"
            dir_globs.append(piece)
            if not dir_only:
                file_globs.append(piece)
        else:
            exact_dirs.add(pat)
            if not dir_only:
                exact_files.add(pat)

    return ExcludeRules(
        exact_dirs=exact_dirs,
        exact_files=exact_files,
        dir_glob_re=re.compile("|".join(dir_globs)) if dir_globs else None,
        file_glob_re=re.compile("|".join(file_globs)) if file_globs else None,
        path_rules=path_rules,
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
    exclude_rules: Optional[ExcludeRules] = None,
    exclude_dirs: Optional[Set[str]] = None,
    include_rules: Optional[ExcludeRules] = None,
    deadline: Optional[float] = None,
    stats: Optional[GrepStats] = None,
    stop_event: Optional[threading.Event] = None,
) -> Generator[Dict[str, Any], None, None]:
    """逐文件 yield {"path", "matches":[{"line","col","text"}], "matches_truncated"?}。

    生成器只在有命中的文件上 yield；消费方收集够了直接停（close）即可。
    exclude_rules（compile_exclude_rules 产物）为目录剪枝 + 文件排除规则；
    exclude_dirs 是 legacy 入参（目录名精确剪枝，exclude_rules 缺省时转成纯 exact_dirs），
    两者都 None = 不排除任何东西。
    include_rules（同 compile_exclude_rules 产物）为 files to include 过滤：
    非 None 时仅未被 exclude 排掉且 _include_matches 命中的文件参与搜索；
    None = 不过滤。注意空 ExcludeRules 会匹配不到任何文件——调用者应把
    空/全被跳过的 include 列表转成 None（见 runtime_service）。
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
    if exclude_rules is None:
        exclude_rules = ExcludeRules(exact_dirs=set(exclude_dirs)) if exclude_dirs else ExcludeRules()
    rules = exclude_rules
    # 非 dir_only 的路径规则才参与文件排除；剪目录时全部路径规则参与。
    file_path_rules = [segs for d_only, segs in rules.path_rules if not d_only]
    # include 的目录名/glob/路径类规则要看祖先段，同样需要 rel_segs。
    need_rel = bool(rules.path_rules) or (
        include_rules is not None
        and bool(
            include_rules.exact_dirs
            or include_rules.dir_glob_re is not None
            or include_rules.path_rules
        )
    )

    def _dir_excluded(name: str, parent_segs: List[str]) -> bool:
        if name in rules.exact_dirs:  # O(1) 快路径先查；无 glob/路径规则时后两支零回退
            return True
        if rules.dir_glob_re is not None and rules.dir_glob_re.match(name):
            return True
        if rules.path_rules:
            segs = parent_segs + [name]
            for _d_only, rsegs in rules.path_rules:
                if _match_segments(rsegs, segs):
                    return True
        return False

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
        if need_rel:
            rel = os.path.relpath(root, base_path)
            rel_segs = [] if rel == "." else rel.replace(os.sep, "/").split("/")
        else:
            rel_segs = []
        dirs[:] = sorted(d for d in dirs if not _dir_excluded(d, rel_segs))
        files.sort()
        for name in files:
            if _stopped():
                return
            if name in rules.exact_files:
                continue
            if rules.file_glob_re is not None and rules.file_glob_re.match(name):
                continue
            if file_path_rules:
                fsegs = rel_segs + [name]
                if any(_match_segments(rsegs, fsegs) for rsegs in file_path_rules):
                    continue
            if include_rules is not None and not _include_matches(name, rel_segs, include_rules):
                continue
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
    exclude_rules: Optional[ExcludeRules] = None,
    exclude_dirs: Optional[Set[str]] = None,
    include_rules: Optional[ExcludeRules] = None,
    stop_event: Optional[threading.Event] = None,
) -> Dict[str, Any]:
    """一次性收集版：跑到 max_results / 超时 / 取消 / 走完为止，返回统一结果结构。

    exclude_rules / legacy exclude_dirs / include_rules 透传 iter_grep
    （exclude 都 None = 不排除任何东西，调用者自带默认列表，见 runtime_service；
    include None = 不过滤）。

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
        exclude_rules=exclude_rules,
        exclude_dirs=exclude_dirs,
        include_rules=include_rules,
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

"""tree_grep 基准 + 冒烟测试（standalone，直接 python3 执行，不依赖包上下文）。

用法：
    python3 python_core/executor/tree_grep_bench.py [单项目树路径] [全仓库路径]

缺省用脚本自身位置推导：单项目树 = FlopsDesktop/src，全仓库 = Flops 超级项目根。
性能基线（与产品确认）：单项目树 30ms 级、全仓库（排除 node_modules 后）1s 级。
"""

from __future__ import annotations

import os
import sys
import time
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from tree_grep import _regex_required_prefix, grep_tree  # noqa: E402

# 引擎不再内置排除规则（exclude_dirs 由调用者传入，生产默认见
# runtime_service.DEFAULT_SEARCH_EXCLUDE_DIRS——standalone 不便 import，这里放一份
# 代表性子集）。bench 必须带排除跑，否则全仓库扫进 node_modules，基线失真。
BENCH_EXCLUDE_DIRS = {
    ".git", "node_modules", "__pycache__", ".venv", "venv",
    "dist", "build", "out", "target", "release", "debug", ".cache", "logs",
}


def bench(label: str, base: Path, query: str, *, is_regex: bool = False, runs: int = 3) -> None:
    best = None
    result = None
    for _ in range(runs):
        t0 = time.perf_counter()
        result = grep_tree(base, query, is_regex=is_regex, exclude_dirs=BENCH_EXCLUDE_DIRS)
        dt = (time.perf_counter() - t0) * 1000
        best = dt if best is None else min(best, dt)
    assert result is not None
    if not result.get("ok"):
        print(f"  {label:<44s} ERROR: {result.get('error')}")
        return
    print(
        f"  {label:<44s} {best:8.1f}ms  "
        f"files_scanned={result['files_scanned']:<6d} "
        f"matches={result['total_matches']:<5d} "
        f"truncated={result['truncated']} ({result['truncate_reason']})"
    )


def smoke() -> None:
    """结果结构 / 错误路径冒烟，全过才有资格谈性能。"""
    here = Path(__file__).resolve().parent  # python_core/executor
    r = grep_tree(here, "def grep_tree", case_sensitive=True)
    assert r["ok"] and r["total_matches"] >= 1, r
    assert any(f["path"].endswith("tree_grep.py") for f in r["files"]), r["files"]
    m = r["files"][0]["matches"][0]
    assert set(m) == {"line", "col", "text"}, m

    upper_q = "DEF GREP_" + "TREE"  # 运行时拼接，避免本文件字面量自匹配
    r = grep_tree(here, upper_q)  # 默认大小写不敏感
    assert r["total_matches"] >= 1, r
    r = grep_tree(here, upper_q, case_sensitive=True)
    assert r["total_matches"] == 0, r

    r = grep_tree(here, r"def\s+grep_\w+", is_regex=True)
    assert r["ok"] and r["total_matches"] >= 1, r

    r = grep_tree(here, "def (", is_regex=True)  # 非法正则 → 结构化错误
    assert r["ok"] is False and "Invalid regex" in r["error"], r

    r = grep_tree(here, "def", max_results=3)  # max_results 截断
    assert r["total_matches"] == 3 and r["truncated"] and r["truncate_reason"] == "max_results", r

    # regex 预筛前缀提取：唯一可能漏检的环节，保守性必须钉死
    assert _regex_required_prefix(r"async def \w+_files") == "async def "
    assert _regex_required_prefix(r"ab|cd") == ""  # 顶层 alternation 作废
    assert _regex_required_prefix(r"ab*c") == "a"  # * 使前一字符可选
    assert _regex_required_prefix(r"ab+c") == "ab"  # + 至少一次，保留
    assert _regex_required_prefix(r"ab?c") == "a"
    assert _regex_required_prefix(r"ab{0,3}") == "a"
    assert _regex_required_prefix(r"^foo") == ""
    assert _regex_required_prefix(r"\bfoo") == ""
    assert _regex_required_prefix(r"use(State|Effect)") == "use"
    r = grep_tree(here, r"grep_tree|iter_grep", is_regex=True)  # 无前缀可提，全逐行仍正确
    assert r["ok"] and r["total_matches"] >= 2, r
    print("  smoke: all assertions passed")


def main() -> None:
    here = Path(__file__).resolve()
    desktop_root = here.parents[2]  # FlopsDesktop
    default_project = desktop_root / "src"
    default_repo = here.parents[3]  # Flops 超级项目根

    project_tree = Path(sys.argv[1]) if len(sys.argv) > 1 else default_project
    repo_tree = Path(sys.argv[2]) if len(sys.argv) > 2 else default_repo

    print("== smoke ==")
    smoke()

    print(f"\n== 单项目树: {project_tree} (基线 30ms 级) ==")
    bench("literal 常见词 'useEffect'", project_tree, "useEffect")
    bench("literal 罕见词 'xyzzy_no_such_token'", project_tree, "xyzzy_no_such_token")
    bench("regex 'use(State|Effect|Memo)\\('", project_tree, r"use(State|Effect|Memo)\(", is_regex=True)

    print(f"\n== 全仓库: {repo_tree} (基线 1s 级) ==")
    bench("literal 常见词 'def '", repo_tree, "def ")
    bench("literal 罕见词 'xyzzy_no_such_token'", repo_tree, "xyzzy_no_such_token")
    bench("regex 'async def \\w+_files'", repo_tree, r"async def \w+_files", is_regex=True)


if __name__ == "__main__":
    main()

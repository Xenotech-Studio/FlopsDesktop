"""tree_grep 基准 + 冒烟测试（standalone，直接 python3 执行，不依赖包上下文）。

用法：
    python3 python_core/executor/tree_grep_bench.py [单项目树路径] [全仓库路径]

缺省用脚本自身位置推导：单项目树 = FlopsDesktop/src，全仓库 = Flops 超级项目根。
性能基线（与产品确认）：单项目树 30ms 级、全仓库（排除 node_modules 后）1s 级。
"""

from __future__ import annotations

import os
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from tree_grep import _regex_required_prefix, compile_exclude_rules, grep_tree  # noqa: E402

# 引擎不再内置排除规则（由调用者传入，生产默认见 runtime_service.DEFAULT_SEARCH_EXCLUDE_DIRS
# / DEFAULT_SEARCH_EXCLUDE_PATTERNS——standalone 不便 import，这里放一份代表性子集）。
# bench 必须带排除跑，否则全仓库扫进 node_modules，基线失真。
# 走 legacy exclude_dirs 入参：既是基线也是旧签名兼容的常跑验证。
BENCH_EXCLUDE_DIRS = {
    ".git", "node_modules", "__pycache__", ".venv", "venv",
    "dist", "build", "out", "target", "release", "debug", ".cache", "logs",
}
# gitignore 子集规则版（含名称 glob）：对照 legacy 纯 set 剪枝，量 glob 路径的开销。
BENCH_EXCLUDE_PATTERNS = sorted(BENCH_EXCLUDE_DIRS) + [
    "package-lock.json", "yarn.lock", "*.min.js", "*.min.css",
]


def bench(label: str, base: Path, query: str, *, is_regex: bool = False, runs: int = 3, rules=None) -> None:
    best = None
    result = None
    for _ in range(runs):
        t0 = time.perf_counter()
        if rules is not None:
            result = grep_tree(base, query, is_regex=is_regex, exclude_rules=rules)
        else:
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


def smoke_exclude() -> None:
    """gitignore 子集排除规则：compile_exclude_rules 编译分流 + walk 剪枝/文件排除行为。"""
    # ── 编译分流 ──
    r = compile_exclude_rules(["node_modules"])  # 纯字面：目录剪枝 + 同名文件排除（gitignore 语义）
    assert r.exact_dirs == {"node_modules"} and r.exact_files == {"node_modules"}, r
    assert r.dir_glob_re is None and r.file_glob_re is None and not r.path_rules, r
    r = compile_exclude_rules(["build/"])  # 尾 / 字面：只剪目录，不排同名文件
    assert r.exact_dirs == {"build"} and not r.exact_files, r
    r = compile_exclude_rules(["*.lock"])  # 名称 glob：文件目录都吃
    assert r.dir_glob_re is not None and r.file_glob_re is not None, r
    assert r.file_glob_re.match("Cargo.lock") and not r.file_glob_re.match("Cargo.lock.bak"), r
    r = compile_exclude_rules(["test_*/"])  # 尾 / glob：只剪目录
    assert r.dir_glob_re is not None and r.file_glob_re is None, r
    r = compile_exclude_rules(["/dist", "dist/assets"])  # 含 / 锚定根，段全字面
    assert r.path_rules == [(False, ["dist"]), (False, ["dist", "assets"])], r.path_rules
    r = compile_exclude_rules(["!foo", "a**b", "**/x", "#注释", "  "])  # 不支持/注释/空白：静默跳过
    assert not r.exact_dirs and not r.exact_files and not r.path_rules, r
    assert r.dir_glob_re is None and r.file_glob_re is None, r

    # ── walk 行为（临时目录树）──
    token = "xgrep_" + "target_token"  # 运行时拼接，避免本文件字面量自匹配
    all_paths = frozenset(
        {
            "keep.py", "app.min.js", "package-lock.json", "cache_x.py",
            "build/inner.py", "dist/top.py", "dist/assets/a.py", "dist/other.py",
            "sub/dist/nested.py", "cache_stuff/in.py",
        }
    )
    with tempfile.TemporaryDirectory() as td:
        for rel in all_paths:
            p = Path(td) / rel
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(f"hit {token}\n", encoding="utf-8")

        def hit_paths(**kwargs) -> set:
            res = grep_tree(Path(td), token, **kwargs)
            assert res["ok"], res
            return {f["path"] for f in res["files"]}

        assert hit_paths() == all_paths  # 无规则全命中
        rules = compile_exclude_rules(["*.min.js", "package-lock.json", "build/", "/dist", "cache_*/"])
        got = hit_paths(exclude_rules=rules)
        # /dist 锚定根：sub/dist 不受影响；cache_*/ 只剪目录：文件 cache_x.py 保留
        assert got == {"keep.py", "cache_x.py", "sub/dist/nested.py"}, got
        got = hit_paths(exclude_rules=compile_exclude_rules(["dist/assets"]))
        assert got == all_paths - {"dist/assets/a.py"}, got
        got = hit_paths(exclude_dirs={"build", "dist"})  # legacy 入参：目录名任意层级剪枝语义不变
        assert got == all_paths - {
            "build/inner.py", "dist/top.py", "dist/assets/a.py", "dist/other.py",
            "sub/dist/nested.py",  # 与锚定根的 /dist 不同：按名剪枝对深层 dist 同样生效
        }, got
    print("  smoke_exclude: all assertions passed")


def main() -> None:
    here = Path(__file__).resolve()
    desktop_root = here.parents[2]  # FlopsDesktop
    default_project = desktop_root / "src"
    default_repo = here.parents[3]  # Flops 超级项目根

    project_tree = Path(sys.argv[1]) if len(sys.argv) > 1 else default_project
    repo_tree = Path(sys.argv[2]) if len(sys.argv) > 2 else default_repo

    print("== smoke ==")
    smoke()
    smoke_exclude()

    print(f"\n== 单项目树: {project_tree} (基线 30ms 级) ==")
    bench("literal 常见词 'useEffect'", project_tree, "useEffect")
    bench("literal 罕见词 'xyzzy_no_such_token'", project_tree, "xyzzy_no_such_token")
    bench("regex 'use(State|Effect|Memo)\\('", project_tree, r"use(State|Effect|Memo)\(", is_regex=True)

    print(f"\n== 全仓库: {repo_tree} (基线 1s 级) ==")
    bench("literal 常见词 'def '", repo_tree, "def ")
    bench("literal 罕见词 'xyzzy_no_such_token'", repo_tree, "xyzzy_no_such_token")
    bench("regex 'async def \\w+_files'", repo_tree, r"async def \w+_files", is_regex=True)
    # gitignore 子集规则版（含名称 glob）：与上面 legacy 纯 set 剪枝的罕见词行对照看 glob 开销
    bench(
        "literal 罕见词 + glob 排除规则",
        repo_tree,
        "xyzzy_no_such_token",
        rules=compile_exclude_rules(BENCH_EXCLUDE_PATTERNS),
    )


if __name__ == "__main__":
    main()

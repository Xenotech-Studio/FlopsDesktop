"""识别「会改变仓库状态的 git 命令」，并定位它作用的仓库根。

用途：Agent 通过 local_exec_command 跑 git 写操作后，执行端据此向服务端推一条 git_write，
最终让用户正开着的对应 Git Graph 面板自动刷新（见 runtime_service.exec_workspace_command）。

设计取舍
--------
* **宁可漏报，不可误报**：漏了只是少刷一次（用户手动刷即可）；误报会让面板凭空重拉，
  在大仓库上是可感知的开销。因此只认白名单动词，且对 branch/tag/stash/remote/submodule
  这类「同一动词既能读又能写」的命令，必须看到明确的写标志才算。
* 命令行是**一整串 shell**，可能串了好几条（`git add -A && git commit -m x && git push`）。
  逐段扫描，任意一段命中即算写；这也让 `cd repo && git commit` 这种写法能拿到正确的 -C 语义
  （-C 只在本段有效，cd 改的是后续段的 cwd——见 detect_git_writes 的 cwd 处理说明）。
* 只做**词法**判断，不执行任何东西。
"""

from __future__ import annotations

import os
from typing import Dict, List, Optional, Tuple

# 无条件视为写操作的子命令
_ALWAYS_WRITE = {
    "commit", "push", "pull", "fetch", "merge", "rebase", "reset", "revert",
    "cherry-pick", "cherrypick", "checkout", "switch", "restore", "am", "apply",
    "rm", "mv", "clean", "stash", "worktree", "notes", "prune", "gc", "repack",
    "filter-branch", "replace", "update-ref", "symbolic-ref", "commit-tree",
    "reflog",  # expire/delete 会改；单纯 reflog show 也无所谓，刷一次不亏
}
# 明确的只读子命令（出现即跳过本段，别再往下猜）
_READ_ONLY = {
    "status", "log", "diff", "show", "blame", "grep", "ls-files", "ls-tree",
    "ls-remote", "cat-file", "rev-parse", "rev-list", "describe", "shortlog",
    "whatchanged", "bisect", "help", "version", "var", "check-ignore",
    "verify-commit", "verify-tag", "count-objects", "fsck", "annotate",
    "merge-base", "name-rev", "for-each-ref", "diff-tree", "diff-index",
}
# 「读写同名」的子命令：只有出现下列标志/子动作才算写
_CONDITIONAL_WRITE = {
    # git branch：删除/改名/复制/改上游才是写；-l/-a/-r/-v/--show-current 与无参都是读。
    # 另外 `git branch <name>` 建分支也是写 —— 由 positional 判定兜底。
    "branch": {
        "flags": {"-d", "-D", "--delete", "-m", "-M", "--move", "-c", "-C", "--copy",
                  "-u", "--set-upstream-to", "--unset-upstream", "--edit-description"},
        "read_flags": {"-l", "--list", "-a", "--all", "-r", "--remotes", "-v", "-vv",
                       "--verbose", "--show-current", "--contains", "--merged",
                       "--no-merged", "--points-at", "--format", "--sort"},
        "positional_is_write": True,
    },
    # git tag：打/删标签是写；-l/--list/--contains/--points-at 与无参是读。
    "tag": {
        "flags": {"-a", "-s", "-d", "-D", "--delete", "-f", "--force", "-m", "-F", "-u"},
        "read_flags": {"-l", "--list", "--contains", "--points-at", "--merged",
                       "--no-merged", "--format", "--sort", "-n"},
        "positional_is_write": True,
    },
    # git remote：add/remove/rename/set-url/set-head/prune 是写；show/-v/get-url 是读。
    "remote": {
        "subverbs_write": {"add", "remove", "rm", "rename", "set-url", "set-head",
                           "set-branches", "prune", "update"},
        "positional_is_write": False,
    },
    # git submodule：update/add/sync/deinit/set-url 是写；status/summary/foreach 视为读。
    "submodule": {
        "subverbs_write": {"update", "add", "sync", "deinit", "set-url", "set-branch",
                           "absorbgitdirs", "init"},
        "positional_is_write": False,
    },
    # git config 改的是 .git/config：只有真写入（非 --get/--list）才算，且只有 remote/branch
    # 相关的改动才影响图，收益低噪音高 —— 一律不算写。这里显式列出以免落到 positional 兜底。
    "config": {"never": True},
}
# git stash 的只读子动作
_STASH_READ_SUBVERBS = {"list", "show"}

# git 的全局选项：出现在子命令之前，解析时要跳过。带值的单独处理。
_GLOBAL_FLAGS_WITH_VALUE = {"-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path"}
_GLOBAL_FLAGS_BOOL = {"--no-pager", "-P", "--paginate", "--bare", "--literal-pathspecs",
                      "--no-replace-objects", "--no-optional-locks", "--html-path",
                      "--man-path", "--info-path"}

# 段分隔符：把一整串 shell 拆成独立命令段
_SEPARATORS = ("&&", "||", ";", "|", "\n", "\r")


def _split_segments(command: str) -> List[str]:
    """按 shell 连接符把命令串拆成段，尊重引号（引号内的分隔符不算）。

    不求完备解析（不处理 $(...) 嵌套、here-doc 等）——那些场景最坏是漏报一次刷新。
    """
    segs: List[str] = []
    buf: List[str] = []
    quote: Optional[str] = None
    i = 0
    n = len(command)
    while i < n:
        ch = command[i]
        if quote:
            buf.append(ch)
            if ch == quote and (i == 0 or command[i - 1] != "\\"):
                quote = None
            i += 1
            continue
        if ch in ("'", '"'):
            quote = ch
            buf.append(ch)
            i += 1
            continue
        matched = None
        for sep in _SEPARATORS:
            if command.startswith(sep, i):
                matched = sep
                break
        if matched:
            segs.append("".join(buf))
            buf = []
            i += len(matched)
            continue
        buf.append(ch)
        i += 1
    segs.append("".join(buf))
    return [s.strip() for s in segs if s.strip()]


def _tokenize(segment: str) -> List[str]:
    """极简分词：按空白切，剥掉成对引号。shlex 遇到未闭合引号会抛，这里不能让它中断整条链路。"""
    toks: List[str] = []
    buf: List[str] = []
    quote: Optional[str] = None
    for ch in segment:
        if quote:
            if ch == quote:
                quote = None
            else:
                buf.append(ch)
            continue
        if ch in ("'", '"'):
            quote = ch
            continue
        if ch.isspace():
            if buf:
                toks.append("".join(buf))
                buf = []
            continue
        buf.append(ch)
    if buf:
        toks.append("".join(buf))
    return toks


def _is_git_executable(tok: str) -> bool:
    """`git` / `/usr/bin/git` / `git.exe` / Windows 全路径都算。"""
    if not tok:
        return False
    base = os.path.basename(tok.replace("\\", "/")).lower()
    if base.endswith(".exe"):
        base = base[:-4]
    return base == "git"


def _parse_git_segment(tokens: List[str]) -> Optional[Tuple[str, List[str], Optional[str]]]:
    """从一段的 token 里取出 (子命令, 子命令之后的参数, -C 指定的路径)。不是 git 命令时返回 None。"""
    # 跳过前置的 env 赋值（FOO=bar git ...）
    idx = 0
    while idx < len(tokens) and "=" in tokens[idx] and not tokens[idx].startswith("-"):
        idx += 1
    if idx >= len(tokens) or not _is_git_executable(tokens[idx]):
        return None
    idx += 1
    dash_c_path: Optional[str] = None
    while idx < len(tokens):
        tok = tokens[idx]
        if not tok.startswith("-"):
            break
        # --git-dir=/x 形式
        if "=" in tok:
            name = tok.split("=", 1)[0]
            if name == "-C":
                dash_c_path = tok.split("=", 1)[1]
            idx += 1
            continue
        if tok in _GLOBAL_FLAGS_WITH_VALUE:
            if tok == "-C" and idx + 1 < len(tokens):
                dash_c_path = tokens[idx + 1]
            idx += 2
            continue
        if tok in _GLOBAL_FLAGS_BOOL:
            idx += 1
            continue
        # 未知的 git 全局选项：保守跳过一个 token
        idx += 1
    if idx >= len(tokens):
        return None
    return tokens[idx], tokens[idx + 1:], dash_c_path


def _subcommand_is_write(sub: str, args: List[str]) -> bool:
    sub = sub.lower()
    if sub in _READ_ONLY:
        return False
    if sub == "stash":
        first = next((a for a in args if not a.startswith("-")), "")
        return first.lower() not in _STASH_READ_SUBVERBS
    if sub in _CONDITIONAL_WRITE:
        rule = _CONDITIONAL_WRITE[sub]
        if rule.get("never"):
            return False
        if "subverbs_write" in rule:
            first = next((a for a in args if not a.startswith("-")), "")
            return first.lower() in rule["subverbs_write"]
        flags = rule.get("flags", set())
        read_flags = rule.get("read_flags", set())
        for a in args:
            name = a.split("=", 1)[0]
            if name in flags:
                return True
            if name in read_flags:
                return False
            # 合并短选项（-dr）：任一字母命中写标志即算写
            if len(a) > 1 and a[0] == "-" and a[1] != "-":
                for letter in a[1:]:
                    if f"-{letter}" in flags:
                        return True
        if rule.get("positional_is_write"):
            return any(not a.startswith("-") for a in args)
        return False
    if sub in _ALWAYS_WRITE:
        return True
    return False


def find_repo_root(start_dir: str) -> Optional[str]:
    """从 start_dir 向上找到含 .git 的目录（.git 可以是目录，也可以是 worktree/子模块的文件）。"""
    if not start_dir:
        return None
    try:
        cur = os.path.abspath(start_dir)
    except Exception:
        return None
    seen = 0
    while cur and seen < 64:
        try:
            if os.path.exists(os.path.join(cur, ".git")):
                return cur
        except Exception:
            return None
        parent = os.path.dirname(cur)
        if parent == cur:
            break
        cur = parent
        seen += 1
    return None


def detect_git_writes(command: str, cwd: str) -> List[Dict[str, str]]:
    """扫描整条命令串，返回命中的写操作列表 [{"repo_path":…, "verb":…}, …]（已按 repo 去重）。

    cwd 语义：
      * `git -C <path>`：path 相对当前 cwd 解析，且必须真实存在（否则该段跳过）。
      * `cd <path> && git …`：**追踪**——Agent 极常这么写（实测 `cd repo && git commit` 是主流
        写法），不追踪就等于对一半的真实用例失明。只认「整段就是一个 cd」这种直白形式，
        路径按当前 cwd 逐段累积；`cd` 到不存在的目录则保持原 cwd（那条命令本身也会失败）。
      * 更花哨的写法（子 shell、变量路径、pushd）不追踪 —— 最坏是漏一次刷新。
    """
    if not command or not command.strip():
        return []
    out: List[Dict[str, str]] = []
    seen_repos = set()
    cur_cwd = cwd or ""
    for seg in _split_segments(command):
        toks = _tokenize(seg)
        if toks and toks[0] == "cd":
            target = next((t for t in toks[1:] if not t.startswith("-")), "")
            if target:
                nxt = target if os.path.isabs(target) else os.path.join(cur_cwd, target)
                try:
                    if os.path.isdir(nxt):
                        cur_cwd = os.path.abspath(nxt)
                except Exception:
                    pass
            continue
        parsed = _parse_git_segment(toks)
        if parsed is None:
            continue
        sub, args, dash_c = parsed
        if not _subcommand_is_write(sub, args):
            continue
        base_dir = cur_cwd
        if dash_c:
            base_dir = dash_c if os.path.isabs(dash_c) else os.path.join(cur_cwd, dash_c)
            # -C 指到不存在的目录时不要退回 cwd 的仓库：那条 git 本身就会失败，跟着刷新是误报。
            try:
                if not os.path.isdir(base_dir):
                    continue
            except Exception:
                continue
        root = find_repo_root(base_dir)
        if not root or root in seen_repos:
            continue
        seen_repos.add(root)
        out.append({"repo_path": root, "verb": sub.lower()})
    return out

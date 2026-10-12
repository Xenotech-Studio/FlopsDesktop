# `flops_refs` 扩展 · 服务端补丁（Flops backend）

> **历史文档，禁止照抄覆盖现有实现。** 下列补丁已被后续重构及 Ref 加密存储契约取代，
> 文件路径、定位行号和完整替换代码仅用于理解当时的设计。
> 当前契约见主仓库 [FLOPS-REFS.md](../../docs/devdoc/FLOPS-REFS.md)，尤其是「加密存储」章节；
> 服务端实现以 `backend/agent/conversation_system/message_normalize.py`、`message_crypto.py` 为准。

下文保留当时的 Desktop / 执行端与服务端补丁记录，不作为当前实施步骤。

涉及三个文件：

| 文件 | 改什么 |
| --- | --- |
| `backend/tools/message_normalize.py` | 新 kind 的投影（label / refetch hint / excerpt 属性白名单）+ 属性转义修复 |
| `backend/tools/tool_defs.py` | `local_terminal_read` / `local_terminal_list` 两个工具 schema + 能力门禁 + 包归属 |
| `backend/tools/on_executor/meta.py` | 新增 `/tools/on_executor/terminal` 包元数据 |
| `backend/tools/packages.py` | 把新包排进 `_ORDER` |

新增的 ref kind 共 5 个（Desktop 侧发出，服务端只负责投影）：

| kind | 模式 | source 字段 |
| --- | --- | --- |
| `git_commit` | excerpt（内嵌 `git show --stat`） | `device_id, repo_path, repo_name, sha, short_sha` |
| `git_commit_file` | excerpt（内嵌该提交内单文件 patch） | 同上 + `rel_path` |
| `git_working_file` | excerpt（内嵌 `git diff [--cached] -- path`） | `device_id, repo_path, repo_name, rel_path, staged, git_status` |
| `shell_selection` | excerpt（内嵌选中的终端文本） | `device_id, term_name, cwd` +（可追溯模式才有）`term_id, anchor_sha256, anchor_nth_from_end` |
| `shell_session` | pointer（`content_md` 空） | `device_id, term_id, term_name, cwd` |

---

## 1. `backend/tools/message_normalize.py`

### 1.1 新增属性转义助手

在 `_flops_ref_refetch_hint`（第 347 行附近）**之前**插入：

```python
def _flops_ref_attr_escape(value: Any) -> str:
    """把任意值转成可安全嵌进 `<flops_ref name="...">` 的属性文本。

    此前属性一律裸拼 f-string：commit subject 里一个双引号（`fix: don't break "foo"`）就能把标签
    截断成非法 XML——模型侧读到半截属性，assistant 侧的 pill 解析（前端 `([^"]*)`）更是直接错位。
    这里做最小实体转义（& < > " 四个）并把换行压成空格（属性值不允许裸换行）。
    前端 `parseAttrs` 已配套反转义，模型侧则本来就按 XML 常识读。"""
    s = "" if value is None else str(value)
    s = (
        s.replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace('"', "&quot;")
    )
    return s.replace("\r\n", " ").replace("\n", " ").replace("\r", " ")


def _flops_ref_attr(name: str, value: Any) -> str:
    """渲染单个已转义的属性对。bool 统一成小写 true/false（`staged="False"` 对模型是噪声）。"""
    if isinstance(value, bool):
        value = "true" if value else "false"
    return f'{name}="{_flops_ref_attr_escape(value)}"'
```

### 1.2 `_flops_ref_refetch_hint` —— 整函数替换（第 347–389 行）

```python
def _flops_ref_refetch_hint(kind: str, source: Dict[str, Any]) -> str:
    """根据 kind 给模型一行可读的"如何获取/重新获取"提示。未知 kind 返回空串。"""
    if not isinstance(source, dict):
        source = {}
    if kind in ("flowdoc_full", "flowdoc_selection"):
        doc_id = str(source.get("doc_id") or "").strip()
        if doc_id:
            return f'doc_read(doc_id="{doc_id}")'
        return ""
    if kind in ("local_file_full", "local_file_lines"):
        path = str(source.get("path") or "").strip()
        if not path:
            return ""
        device_id = str(source.get("device_id") or "").strip()
        dev = f', device_id="{device_id}"' if device_id else ""
        ls = source.get("line_start")
        le = source.get("line_end")
        if kind == "local_file_lines" and ls and le:
            return f'local_read_file(path="{path}", line_start={ls}, line_end={le}{dev})'
        return f'local_read_file(path="{path}"{dev})'
    if kind == "local_dir":
        path = str(source.get("path") or "").strip()
        if not path:
            return ""
        device_id = str(source.get("device_id") or "").strip()
        dev = f', device_id="{device_id}"' if device_id else ""
        # 目录=列目录，非读文件；需递归/筛选/统计时改用 local_exec_command 跑 ls -R / find / tree 等
        return f'local_list_files(path="{path}"{dev}) 列目录内容（需递归/筛选可改用 local_exec_command 跑 ls -R / find / tree）'
    if kind in _FLOPS_REF_GIT_KINDS:
        return _flops_ref_git_hint(kind, source)
    if kind in _FLOPS_REF_SHELL_KINDS:
        return _flops_ref_shell_hint(kind, source)
    if kind in ("flowtask_task", "flowtask_subtree"):
        project_id = str(source.get("project_id") or "").strip()
        if not project_id:
            return ""
        task_id = str(source.get("task_id") or "").strip()
        short = task_id[:8] if task_id else ""
        loc = f"（在树中找 id 前缀 {short} 的任务）" if short else ""
        # 单任务/子树都指向整项目树工具；需备注/截止等字段可加 include_task_fields，或 get_tasks 拉全量
        return f'show_task_tree_in_project(project_id="{project_id}"){loc}'
    if kind == "url_full":
        url = str(source.get("url") or "").strip()
        if url:
            return f'fetch_url(url="{url}")'
        return ""
    return ""
```

### 1.3 git / shell 的 hint 生成 —— 紧跟在 `_flops_ref_refetch_hint` **之后**插入

```python
_FLOPS_REF_GIT_KINDS = ("git_commit", "git_commit_file", "git_working_file")
_FLOPS_REF_SHELL_KINDS = ("shell_selection", "shell_session")


def _flops_ref_git_hint(kind: str, source: Dict[str, Any]) -> str:
    """git 系引用的取数提示：一律指向 local_exec_command + 具体 git 子命令 + cwd=仓库根。

    刻意**不**引入专用 git 工具：仓库在执行端上、命令是一行的事，用户开的 `/tools/on_executor/basic`
    已经够；再加一个工具只会多一层要 open 的包。cwd 必须显式给（会话默认工作区未必是这个仓库）。"""
    repo_path = str(source.get("repo_path") or "").strip()
    device_id = str(source.get("device_id") or "").strip()
    cwd = f', cwd="{repo_path}"' if repo_path else ""
    dev = f', device_id="{device_id}"' if device_id else ""
    sha = str(source.get("sha") or source.get("short_sha") or "").strip()
    rel_path = str(source.get("rel_path") or "").strip()
    if kind == "git_commit":
        if not sha:
            return ""
        return (
            f'local_exec_command(command="git show --stat {sha}"{cwd}{dev}) '
            f"查看提交概览；需完整 patch 去掉 --stat"
        )
    if kind == "git_commit_file":
        if not sha or not rel_path:
            return ""
        return (
            f'local_exec_command(command="git show {sha} -- {rel_path}"{cwd}{dev}) '
            f"查看该文件在此提交中的完整改动"
        )
    # git_working_file
    if not rel_path:
        return ""
    staged = bool(source.get("staged"))
    cached = " --cached" if staged else ""
    return (
        f'local_exec_command(command="git diff{cached} -- {rel_path}"{cwd}{dev}) '
        f"查看文件改动（工作区随时在变，需最新状态就重跑）"
    )


def _flops_ref_shell_hint(kind: str, source: Dict[str, Any]) -> str:
    """终端系引用的取数提示。

    **无 term_id = 只读引用**：用户只把这段文本贴过来，没有授权你回读那个终端 → 返回空串（不给提示）。
    有 term_id 才给 local_terminal_read；`around` 模式靠 anchor_sha256 内容寻址定位到那一段再取前后文，
    比行号稳（终端还在滚，行号一直在漂）。"""
    term_id = str(source.get("term_id") or "").strip()
    if not term_id:
        return ""
    device_id = str(source.get("device_id") or "").strip()
    dev = f', device_id="{device_id}"' if device_id else ""
    if kind == "shell_selection":
        anchor = str(source.get("anchor_sha256") or "").strip()
        if anchor:
            try:
                nth = int(source.get("anchor_nth_from_end") or 1)
            except (TypeError, ValueError):
                nth = 1
            return (
                f'local_terminal_read(term_id="{term_id}", mode="around", '
                f'anchor_sha256="{anchor}", nth_from_end={max(1, nth)}, before=40, after=40{dev}) '
                f"取该片段前后的终端上下文"
            )
        return f'local_terminal_read(term_id="{term_id}", mode="tail", lines=200{dev}) 读该终端最近输出'
    # shell_session
    return (
        f'local_terminal_read(term_id="{term_id}", mode="tail", lines=200{dev}) '
        f"读该终端最近输出（只读；本工具不会向用户的交互 shell 注入任何输入）"
    )
```

### 1.4 `_flops_ref_kind_label` —— 整函数替换（第 392–406 行）

```python
def _flops_ref_kind_label(kind: str) -> str:
    """指针段使用的人话资源类型短描述。未知 kind 用 "资源"。"""
    if kind in ("flowdoc_full", "flowdoc_selection"):
        return "FlowDoc 文档"
    if kind in ("local_file_full", "local_file_lines"):
        return "本地文件"
    if kind == "local_dir":
        return "本地文件夹"
    if kind == "git_commit":
        return "Git 提交"
    if kind == "git_commit_file":
        return "Git 提交内的文件改动"
    if kind == "git_working_file":
        return "Git 工作区文件改动"
    if kind == "shell_selection":
        return "终端输出片段"
    if kind == "shell_session":
        return "终端会话"
    if kind == "flowtask_task":
        return "FlowTask 任务"
    if kind == "flowtask_subtree":
        return "FlowTask 任务子树"
    if kind == "url_full":
        return "网页"
    return "资源"
```

### 1.5 `_flops_ref_excerpt_attrs` —— 整函数替换（第 428–449 行）

```python
def _flops_ref_excerpt_attrs(r: Dict[str, Any]) -> str:
    """渲染摘录段 <flops_ref ...> 标签的属性串。"""
    source = r.get("source") if isinstance(r.get("source"), dict) else {}
    attrs: List[str] = [
        _flops_ref_attr("kind", r.get("kind") or ""),
        _flops_ref_attr("key", r.get("key") or ""),
        _flops_ref_attr("title", r.get("title") or ""),
        _flops_ref_attr("char_count", r.get("char_count", 0)),
    ]
    mention = str(r.get("mention_text") or "").strip()
    if mention:
        attrs.append(_flops_ref_attr("mention", mention))
    for sk in (
        "doc_id", "host_doc_id", "host_title",
        "path", "line_start", "line_end", "device_id", "url",
        "task_id", "project_id", "task_count",
        # git 系
        "sha", "short_sha", "repo_path", "repo_name", "rel_path", "staged", "git_status",
        # shell 系
        "term_id", "term_name", "cwd", "anchor_sha256", "anchor_nth_from_end",
    ):
        sv = source.get(sk) if isinstance(source, dict) else None
        # bool False 是有意义的（staged=false ≠ 缺省），不能被 `sv == ""` 那条吃掉
        if sv is None or (not isinstance(sv, bool) and sv == ""):
            continue
        attrs.append(_flops_ref_attr(sk, sv))
    return " ".join(attrs)
```

### 1.6 `_flops_ref_assistant_attrs` —— 只改属性拼装那两行（第 463–468 行）

原：

```python
    attrs: List[str] = [f'kind="{kind}"', f'title="{title}"']
    for sk in ("path", "line_start", "line_end", "device_id"):
        sv = source.get(sk) if isinstance(source, dict) else None
        if sv is None or sv == "":
            continue
        attrs.append(f'{sk}="{sv}"')
```

改成：

```python
    attrs: List[str] = [_flops_ref_attr("kind", kind), _flops_ref_attr("title", title)]
    for sk in ("path", "line_start", "line_end", "device_id"):
        sv = source.get(sk) if isinstance(source, dict) else None
        if sv is None or sv == "":
            continue
        attrs.append(_flops_ref_attr(sk, sv))
```

> Desktop 侧 `AssistantMarkdownWithRefs.parseAttrs` 已配套加了实体反转义（本次一并提交），
> 所以 `&quot;` 不会漏到 pill 文案里。

---

## 2. `backend/tools/tool_defs.py`

### 2.1 两个工具 schema —— 追加进 `LOCAL_EXECUTOR_TOOLS` 列表末尾（`local_task_wait` 之后、`]` 之前）

```python
    {
        "type": "function",
        "function": {
            "name": "local_terminal_read",
            "description": "**只读**回看执行端上某个交互式终端（Cocoder 终端面板里用户自己开的那种）的 scrollback。**本工具永远不会向用户的 shell 写入任何输入**，只是把已经滚过去的输出解码成纯文本给你看。典型场景：用户在聊天里引用了一段终端输出（你会在 isMeta 的资源引用里看到 term_id 与 anchor_sha256），你想看那段前后的上下文；或用户说「看看我那个终端里跑成什么样了」。两种模式：`mode=\"tail\"` 取最后 lines 行（默认 200，上限 2000）；`mode=\"around\"` 用 anchor_sha256（对**规范化后**文本求的 sha256）在缓冲区里做内容寻址，命中后回它前 before 行、后 after 行——终端一直在滚，行号会漂，内容寻址才稳。anchor 不命中时返回 anchor_found:false 并**降级给出尾部内容**，不报错。终端已被杀/TTL 过期 → 返回 alive:false（结构化，不是错误）。输出里 TUI 全屏区段（vim/htop 等，进过 alternate screen）无法还原成文本，会被折叠成一行占位说明。",
            "parameters": {
                "type": "object",
                "properties": {
                    "device_id": {"type": "string", "description": "可选。目标执行端ID。不填则使用当前会话绑定的设备。"},
                    "term_id": {"type": "string", "description": "终端会话 ID。来自用户引用的资源里的 term_id；不知道有哪些终端时先用 local_terminal_list。"},
                    "mode": {"type": "string", "enum": ["tail", "around"], "description": "tail=取末尾若干行；around=按 anchor_sha256 内容寻址取上下文。默认 tail。"},
                    "lines": {"type": "integer", "description": "可选，仅 mode=tail。取末尾多少行，默认 200，上限 2000。"},
                    "anchor_sha256": {"type": "string", "description": "可选，仅 mode=around。锚点文本规范化后的 sha256 十六进制串（用户引用终端片段时由客户端算好一并带上）。"},
                    "anchor_text": {"type": "string", "description": "可选，仅 mode=around。直接给锚点原文（服务端自己规范化后求 sha256 再找）。与 anchor_sha256 二选一，都给时以 anchor_sha256 为准。"},
                    "nth_from_end": {"type": "integer", "description": "可选，仅 mode=around。同一段文本在缓冲区里重复出现时取倒数第几个匹配，默认 1（最靠后的那次）。"},
                    "before": {"type": "integer", "description": "可选，仅 mode=around。锚点之前取多少行，默认 40，上限 500。"},
                    "after": {"type": "integer", "description": "可选，仅 mode=around。锚点之后取多少行，默认 40，上限 500。"}
                },
                "required": ["term_id"]
            }
        }
    },
    {
        "type": "function",
        "function": {
            "name": "local_terminal_list",
            "description": "列出执行端上当前存在的交互式终端会话：term_id / 是否存活 / 初始 cwd / 已缓冲行数 / 是否 attach 着客户端。用于「用户提到某个终端但没给 term_id」时先找到它，再用 local_terminal_read 回看。只读，不影响任何会话。",
            "parameters": {
                "type": "object",
                "properties": {
                    "device_id": {"type": "string", "description": "可选。目标执行端ID。不填则使用当前会话绑定的设备。"}
                },
                "required": []
            }
        }
    },
```

### 2.2 能力门禁 —— `LOCAL_TOOL_CAPABILITY_REQUIREMENTS` 里加两行

放在 `"local_task_wait": ["executor.task.wait"],` 之后：

```python
    "local_terminal_read": ["executor.terminal"],
    "local_terminal_list": ["executor.terminal"],
```

### 2.3 包归属 —— `LOCAL_EXECUTOR_TOOLS_BY_DOMAIN` 里加一个包

`"/tools/on_executor/basic"` 那一项**保持不动**，在它后面加：

```python
    # 终端回看：需要显式打开。read 只要有 term_id 就能用（无害），但 list 会枚举用户所有终端会话，
    # 属于「主动窥视」——两个一起放进独立包，由用户/模型显式 open 后才可见。
    "/tools/on_executor/terminal": [
        "local_terminal_read",
        "local_terminal_list",
    ],
```

> **注意**：原设计说 `local_terminal_read` 放 `/tools/on_executor/basic`。实现时改成了独立包，理由写在上面的注释里——
> `local_terminal_list` 必须要显式包（它枚举用户所有终端），而把 read 和 list 拆到两个包里会让模型
> 「读得到但列不出」，体验割裂。若你坚持 read 进 basic，把 `"local_terminal_read"` 那行挪进 basic 列表即可，
> 其余代码无需改动。

---

## 3. `backend/tools/on_executor/meta.py`

在 `PACKAGES` 列表里追加一条（`/tools/on_executor/basic` 之后）：

```python
    {
        "path": '/tools/on_executor/terminal',
        "name": "执行端终端回看工具包",
        "description": "**只读**回看执行端上用户自己开着的交互式终端（Cocoder 终端面板）的历史输出：按尾部若干行取，或按内容锚点定位取上下文；也可列出当前有哪些终端会话。不会向用户的 shell 写入任何输入。需执行端具备 `executor.terminal` 能力（POSIX 执行端）。",
        "system_prompt": """## 执行端终端回看工具包（已打开）

**这是只读通道。** `local_terminal_read` 只会把执行端上那个终端**已经滚过去的输出**解码成文本给你，
**永远不会**向用户正在用的交互式 shell 注入任何按键或命令。要跑命令请用 `local_exec_command`（另一个包）。

**什么时候用**
- 用户在消息里引用了一段终端输出（你会在【系统元信息】的资源引用里看到 `term_id`、多数时候还有 `anchor_sha256`）：
  想看那段**前后**发生了什么 → `local_terminal_read(term_id=..., mode="around", anchor_sha256=..., nth_from_end=..., before=40, after=40)`。
- 用户说「看下我那个终端现在什么情况」 → `mode="tail"`，`lines` 默认 200 够用；要更多再加，上限 2000。
- 用户提了终端但没给 term_id → 先 `local_terminal_list()` 看有哪些会话（含 cwd 与缓冲行数），再挑一个读。

**读出来的东西怎么理解**
- 行号是**当前缓冲区内**的相对行号，终端一直在滚，**同一段内容下次读行号会变**——别把行号写进回复当定位依据，
  要指向某段输出就复述那段文本本身。`evicted:true` 表示更早的输出已被环形缓冲挤掉，永远取不回来了。
- 进度条 / `\\r` 覆盖写的行已经被折叠成最终形态（你看到的是那一行的最后一版，不是几百版叠在一起）。
- 全屏 TUI（vim、htop、top、less 等）的区段无法还原成文本，会显示成
  `[TUI session (vim/htop/etc.), cannot recover as text]` 一行占位——**别把它当成真实输出去解读**，
  需要那里的信息就直接问用户。
- `alive:false` 表示这个终端已经退出或被回收（TTL）：`lines` 里可能还有最后的残留输出，也可能什么都没有。
  这不是错误，别重试，如实告诉用户那个终端已经不在了。

**锚点定位（mode="around"）**
`anchor_sha256` 是对**规范化后**文本（去 ANSI 转义 → 每行 rstrip → `\\n` 连接）求的 sha256，
用内容而非行号寻址，正是因为行号会漂。同一段文本在缓冲区里出现多次时用 `nth_from_end` 选（1=最后一次）。
锚点找不到（那段已被挤出缓冲区、或终端重开过）时返回 `anchor_found:false` 并**降级回尾部内容**——
此时不要假装你看到了用户引用的那一段。""",
    },
```

## 4. `backend/tools/packages.py`

`_ORDER` 里 `"/tools/on_executor/basic",` 之后加一行：

```python
    "/tools/on_executor/terminal",
```

---

## 5. 执行端侧（已在 FlopsDesktop 完成，此处仅列契约供对照）

- 能力：`_get_executor_capabilities_list()` 已含 `"executor.terminal"`（POSIX 执行端才声明，见 `runtime_service.py`）。
- 分发：`_run_local_tool_task` 已加 `local_terminal_read` / `local_terminal_list` 两个分支。
- `local_terminal_read` 返回形状：

```jsonc
{
  "ok": true,
  "term_id": "t_abc",
  "alive": true,
  "cwd": "/Users/steven/Projects/Foo",
  "total_lines": 1873,       // 当前缓冲区解码后总行数
  "evicted": true,           // 环形缓冲已丢过更早的输出
  "anchor_found": true,      // mode=around 才有意义
  "anchor_line": 1502,       // 命中行（缓冲区内相对行号）
  "line_start": 1462,        // lines[] 对应的起止（1 基，含端点）
  "line_end": 1542,
  "lines": ["...", "..."],
  "truncated": false         // 是否因为总字符上限被截
}
```

- `local_terminal_list` 返回形状：

```jsonc
{
  "ok": true,
  "count": 2,
  "terminals": [
    {"term_id": "t_abc", "alive": true, "attached": true, "cwd": "/x", "cols": 120, "rows": 32,
     "total_lines": 1873, "evicted": true, "buffered_bytes": 524288}
  ]
}
```

会话不存在 / 已回收 → `local_terminal_read` 回 `{"ok": true, "term_id": ..., "alive": false, "lines": [], ...}`，
**不返回错误字符串**（设计约束：session gone 必须是结构化的 `alive:false`）。

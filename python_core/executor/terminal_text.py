"""PTY scrollback 原始字节 → 可读纯文本行。

终端 scrollback 不是文本，是「给终端仿真器的指令流」：光标移动、颜色、清屏、回车覆盖写、退格。
直接 ``bytes.decode()`` 出来的东西模型没法看——进度条会变成同一行的几百个副本，颜色转义把每个词
都裹进 ``\\x1b[32m`` 里。本模块做一次**面向可读性**的降解：保留字符与换行，丢掉一切样式与定位。

**不是**完整的终端仿真器（那需要维护屏幕矩阵）。刻意只处理「输出流里真正影响最终可读文本」的四类：

1. **转义序列剥离** —— CSI（``ESC [ … 终止符``）、OSC（``ESC ] … BEL|ST``）、以及其余
   ``ESC X`` / ``ESC ( X`` 之类的双/三字节序列。
2. **``\\r`` 覆盖写语义** —— ``pip``/``curl``/``tqdm`` 的进度条是「回到行首重画同一行」，
   一行里可能有几百个版本。按「回车后从列 0 开始覆盖」折叠成最终形态（**不是**简单丢弃 ``\\r``
   前的内容：``\\r`` 后的新内容可能比旧的短，短出来的尾巴仍属于该行的最终画面）。
3. **``\\b`` 退格** —— 交互式 shell 的行编辑、以及 ``\\b \\b`` 抹字符的老式写法。
4. **alternate screen（``ESC [ ? 1049 h`` / ``l``）** —— vim/htop/less 在备用屏幕上作画，
   那是二维屏幕状态，一维输出流里根本没有「最终画面」可言。整段折叠成一行占位说明，
   免得几万行光标乱跳的垃圾把上下文淹掉。

对外只有 :func:`decode_scrollback`。纯函数、无 I/O、无全局状态 —— 便于单测（见 tests/）。
"""

from __future__ import annotations

from typing import List

#: alternate screen 区段的替代文本。用户/模型看到它就该知道「这里的内容无法以文本还原」。
ALT_SCREEN_PLACEHOLDER = "[TUI session (vim/htop/etc.), cannot recover as text]"

_ESC = 0x1B
_BEL = 0x07

# CSI 序列的终止字节范围：0x40–0x7E（'@' ~ '~'）。中间是参数字节 0x30–0x3F 与中间字节 0x20–0x2F。
_CSI_FINAL_LO, _CSI_FINAL_HI = 0x40, 0x7E

# 进入/退出备用屏幕。1049 是现代写法；47 / 1047 是老写法，一并认。
_ALT_ENTER_PARAMS = ("?1049", "?1047", "?47")
_ALT_EXIT_PARAMS = ("?1049", "?1047", "?47")


def _decode_utf8(raw: bytes) -> str:
    """UTF-8 解码，坏字节替换成 U+FFFD。

    环形缓冲按**字节**截断，头部很可能砍在某个多字节码点中间——那几个续字节（0x80–0xBF）解出来
    是孤零零的替换符，正好落在输出开头。先把它们剥掉，别让第一行以 "??" 起头。
    """
    i = 0
    n = len(raw)
    while i < n and 0x80 <= raw[i] <= 0xBF:
        i += 1
    return raw[i:].decode("utf-8", errors="replace")


def _strip_escapes(text: str) -> List[str]:
    """剥离转义序列，切出「段」列表。

    返回的是**片段序列**：普通片段是字符串，alternate screen 区段用 ``None`` 占位（由调用方
    换成 :data:`ALT_SCREEN_PLACEHOLDER`）。这样 alt-screen 的边界不会被后续的 ``\\r`` 折叠
    逻辑跨越——vim 里那堆光标指令不该影响它前后真实命令行的行内容。
    """
    out: List = []
    buf: List[str] = []
    i = 0
    n = len(text)
    alt_depth = 0  # >0 表示当前在备用屏幕里（嵌套很罕见，但 1049 与 47 混用时会出现）

    def flush() -> None:
        if buf:
            if alt_depth == 0:
                out.append("".join(buf))
            buf.clear()

    while i < n:
        ch = text[i]
        if ord(ch) != _ESC:
            if alt_depth == 0:
                buf.append(ch)
            i += 1
            continue

        # ---- ESC 开头 ----
        if i + 1 >= n:
            i += 1  # 流末尾的孤立 ESC：丢弃
            continue
        nxt = text[i + 1]

        if nxt == "[":  # CSI
            j = i + 2
            params: List[str] = []
            while j < n and not (_CSI_FINAL_LO <= ord(text[j]) <= _CSI_FINAL_HI):
                params.append(text[j])
                j += 1
            final = text[j] if j < n else ""
            param_str = "".join(params)
            if final in ("h", "l") and param_str in _ALT_ENTER_PARAMS:
                if final == "h":
                    flush()          # 进 alt screen：先把之前的普通输出定稿
                    if alt_depth == 0:
                        out.append(None)
                    alt_depth += 1
                elif alt_depth > 0:  # 'l' 退出（没进过就忽略，别把 depth 弄成负数）
                    alt_depth -= 1
            i = j + 1
            continue

        if nxt == "]":  # OSC：ESC ] … BEL 或 ESC ] … ESC \
            j = i + 2
            while j < n:
                if ord(text[j]) == _BEL:
                    j += 1
                    break
                if ord(text[j]) == _ESC and j + 1 < n and text[j + 1] == "\\":
                    j += 2
                    break
                j += 1
            i = j
            continue

        if nxt in "PX^_":  # DCS / SOS / PM / APC：一律读到 ST（ESC \）或 BEL
            j = i + 2
            while j < n:
                if ord(text[j]) == _BEL:
                    j += 1
                    break
                if ord(text[j]) == _ESC and j + 1 < n and text[j + 1] == "\\":
                    j += 2
                    break
                j += 1
            i = j
            continue

        if nxt in "()*+":  # 字符集选择：ESC ( B 之类，三字节
            i = min(i + 3, n)
            continue

        # 其余双字节 ESC 序列（ESC = / ESC > / ESC M / ESC 7 …）
        i += 2

    flush()
    return out


def _apply_line_edits(line: str) -> str:
    """在**单行内**应用 ``\\r`` 覆盖写与 ``\\b`` 退格，返回该行的最终画面。

    模型是「一维行缓冲 + 光标列」：普通字符写在光标处并右移；``\\r`` 把光标拉回列 0（**不清行**，
    所以后写的短内容只覆盖前缀、旧行更长的尾巴仍留着——这正是终端的真实行为）；``\\b`` 光标左移一格。
    ``\\t`` 展开到下一个 8 列制表位（不展开的话进度条/表格列会全糊在一起）。
    """
    if "\r" not in line and "\b" not in line and "\t" not in line:
        return line
    buf: List[str] = []
    col = 0
    for ch in line:
        if ch == "\r":
            col = 0
        elif ch == "\b":
            if col > 0:
                col -= 1
        elif ch == "\t":
            # 制表只**移动光标**，不擦除已有字符（同真实终端）：只在越过行尾时用空格补位
            target = ((col // 8) + 1) * 8
            while len(buf) < target:
                buf.append(" ")
            col = target
        else:
            if col < len(buf):
                buf[col] = ch
            else:
                while len(buf) < col:
                    buf.append(" ")
                buf.append(ch)
            col += 1
    return "".join(buf)


def decode_scrollback(raw_bytes: bytes) -> List[str]:
    """PTY scrollback 原始字节 → 规范化文本行列表。

    规范化口径（**客户端算 anchor_sha256 时必须用同一套**，见 CocoderTerminal.jsx
    ``normalizeTerminalText``）：剥转义 → 应用 ``\\r`` / ``\\b`` / ``\\t`` → 每行 ``rstrip()``。
    调用方把行用 ``"\\n"`` 连接即得可比对的规范文本。

    :param raw_bytes: 环形缓冲里的原始 PTY 输出（可能从任意字节边界起头）
    :return: 行列表（不含行尾换行符）。空输入返回 ``[]``。
    """
    if not raw_bytes:
        return []
    text = _decode_utf8(bytes(raw_bytes))
    segments = _strip_escapes(text)
    if not segments:
        return []

    lines: List[str] = [""]
    for seg in segments:
        if seg is None:  # alternate screen 占位：自成一行，不与前后行粘连
            if lines[-1].strip():
                lines.append("")
            lines[-1] = ALT_SCREEN_PLACEHOLDER
            lines.append("")
            continue
        parts = seg.split("\n")
        lines[-1] += parts[0]
        for p in parts[1:]:
            lines.append(p)

    out = [_apply_line_edits(ln).rstrip() for ln in lines]
    # 连续的 alt-screen 占位折叠成一条：一次 vim 会话里 1049h/l 可能来回切好几次，
    # 逐次留一行占位读起来像坏了。
    deduped: List[str] = []
    for ln in out:
        if ln == ALT_SCREEN_PLACEHOLDER and deduped and deduped[-1] == ALT_SCREEN_PLACEHOLDER:
            continue
        deduped.append(ln)
    # 末尾的空行（最后一段以 \n 收尾时必然产生）去掉，但保留正文中间的空行
    while deduped and not deduped[-1]:
        deduped.pop()
    return deduped


def normalize_text(text: str) -> str:
    """把一段**已经是文本**的终端内容按同一口径规范化（供 anchor 比对）。

    客户端选中的是 xterm 渲染后的文本（已无转义序列），但可能带尾随空格 / CRLF；服务端拿到
    anchor_text 时也走这里，保证与 :func:`decode_scrollback` 的输出可以逐行比对。
    """
    if not text:
        return ""
    s = text.replace("\r\n", "\n").replace("\r", "\n")
    return "\n".join(ln.rstrip() for ln in s.split("\n")).strip("\n")

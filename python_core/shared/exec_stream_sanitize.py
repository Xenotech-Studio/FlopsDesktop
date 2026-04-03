"""流式命令输出兜底：去掉流首常见的 less/TUI 初始化序列，避免聊天 UI 出现孤立「=」等碎片。

与 noninteractive_exec_env 配合：环境尽量禁 pager；仍漏网的序列在此剥离。
"""

from __future__ import annotations

from typing import Tuple

# 最长优先：与 git 着色等 \x1b[3xm 区分，避免误剥内容。
_ORDERED_LEADING_PREFIXES: Tuple[str, ...] = (
    "\x1b[?1049h",
    "\x1b[?1049l",
    "\x1b[?25l",
    "\x1b[?25h",
    "\x1b[?1h",
    "\x1b[?1l",
    "\x1b=",
    "\x1b>",
    "\r\n",
    "\n",
    "\r",
)

# 流首若仅为不完整 ESC 序列，暂存等待后续 chunk；过长则放弃等待以免死锁。
_MAX_ESC_HOLD = 32


def strip_leading_pager_tui_full(text: str) -> str:
    """对整段 stdout 反复剥离开头已知 TUI/pager 前缀（用于最终 API 字段与 env 兜底对齐）。"""
    s = text
    while True:
        matched = False
        for p in _ORDERED_LEADING_PREFIXES:
            if s.startswith(p):
                s = s[len(p) :]
                matched = True
                break
        if not matched:
            return s


class ExecStreamSanitizeState:
    """按 chunk 处理：仅在流开头剥离前缀；支持不完整 ESC 的短暂存。"""

    __slots__ = ("_buf", "at_start")

    def __init__(self) -> None:
        self._buf = ""
        self.at_start = True

    def feed(self, chunk: str) -> str:
        if not chunk:
            return ""
        if not self.at_start:
            return chunk
        self._buf += chunk
        while self._buf:
            matched = False
            for p in _ORDERED_LEADING_PREFIXES:
                if self._buf.startswith(p):
                    self._buf = self._buf[len(p) :]
                    matched = True
                    break
            if not matched:
                break
        if self._buf:
            if len(self._buf) < _MAX_ESC_HOLD and any(p.startswith(self._buf) for p in _ORDERED_LEADING_PREFIXES):
                return ""
        out = self._buf
        self._buf = ""
        if out:
            self.at_start = False
        return out

    def flush(self) -> str:
        """流结束：吐出残留缓冲（含未等到补全的 ESC 片段）。"""
        if not self.at_start:
            return ""
        out = self._buf
        self._buf = ""
        self.at_start = False
        return out

"""本地执行命令时的子进程环境：统一弱化 pager / 交互式分页，便于 PTY 下自动消费输出。

覆盖常见工具各自认的环境变量；在 merge 时以本模块为准覆盖传入 env 中的同名项（执行器策略优先）。
"""

from __future__ import annotations

import os
from typing import Dict, Mapping, MutableMapping, Optional

# 值均为 str；空字符串表示「关闭」（如 AWS CLI v2）。
_NONINTERACTIVE_PAGER_ENV: Dict[str, str] = {
    # Git / 通用
    "GIT_PAGER": "cat",
    "PAGER": "cat",
    # less 若仍被调用：尽量非交互、不清屏
    "LESS": "FRX",
    # man / systemd / AWS / GitHub CLI / bat / delta
    "MANPAGER": "cat",
    "SYSTEMD_PAGER": "cat",
    "AWS_PAGER": "",
    "GH_PAGER": "cat",
    "BAT_PAGER": "cat",
    "DELTA_PAGER": "cat",
    # 其它常见分页器开关（存在则有效，忽略未知）
    "UV_NO_PAGER": "1",
    "COMPOSER_NO_INTERACTION": "1",
}


def merge_noninteractive_exec_env(base: Optional[Mapping[str, str]] = None) -> Dict[str, str]:
    """复制 base（默认 os.environ），再应用 NONINTERACTIVE 覆盖。"""
    out: Dict[str, str] = dict(base if base is not None else os.environ)
    out.update(_NONINTERACTIVE_PAGER_ENV)
    return out


def apply_noninteractive_pager_env(target: MutableMapping[str, str]) -> None:
    """就地更新 target（用于已有 dict）。"""
    target.update(_NONINTERACTIVE_PAGER_ENV)

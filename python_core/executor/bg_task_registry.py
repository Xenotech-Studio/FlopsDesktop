"""
执行端后台任务注册表与生命周期管理。

设计意图（与 docs 讨论一致）：
- 执行端本机内存维护 task_id → 进程/元数据 映射，是本设备所有后台任务的权威源。
- spawn 立即返回 {task_id, pid, log_path}，进程在独立会话/进程组里继续跑（脱离父进程）。
- stdout/stderr 合并落到本机磁盘文件，模型用 local_read_file 自己读 tail，不进 tool result。
- 进程退出由一个 daemon 线程感知，通过外部注入的 async_event_sender 推 task_finished 给 server。
  发送失败的事件挂在记录上等下次 WS 重连时重发（通过 set_async_event_sender 的钩子）。
- kill 走整个 process group：避免只杀掉 leader 进程留下孙进程的常见坑。
- 后台 GC 线程定期回收 24h 前的非 running 记录及其 log 文件。
- 解释器退出（atexit）时 SIGTERM 自己起的所有 running 任务，避免泄露孤儿进程。

注册表在执行端进程内存里。执行端强制重启即丢失任务记录——但同时进程也就没了，
所以"看不见"和"实际不在"是一致的，不需要持久化。
"""
from __future__ import annotations

from python_core.shared.device_attribution import current_origin_device_id, origin_environment

import atexit
import base64
import json
import os
import signal
import subprocess
import sys
import threading
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional

_IS_WINDOWS = sys.platform.startswith("win")

# 调参常量集中放这里，方便后续单点调整
_DEFAULT_TASK_RETENTION_SECONDS = 24 * 3600
_DEFAULT_GC_INTERVAL_SECONDS = 600  # 10 min
_DEFAULT_LOG_TAIL_BYTES = 2048
_DETAIL_TAIL_LINES = 3  # 任务详情弹窗只展示末 N 行（执行端就截断，省 wire 流量）
_WAIT_TIMEOUT_CAP_SECONDS = 180.0
_SHUTDOWN_GRACE_SECONDS_DEFAULT = 2.0
# 完整会话块/标准输出留在各 controller ledger 或原生 transcript，绝不塞进轻量任务表。
_HEAVY_RECORD_FIELDS = frozenset({"agent_blocks", "stdout", "response"})
# list_tasks 对外列表白名单：只承载 UI 面板、服务端对账、会话路由与 LLM 选任务所需的有界摘要。
# 详情字段（result_text、terminal_error、pending_question、log_tail 等）由 get_task / get_task_detail 按需读取。
_LIST_SUMMARY_FIELDS = frozenset({
    "task_id",
    "pid",
    "description",
    "command",
    "cwd",
    "log_path",
    "started_at",
    "started_at_ts",
    "status",
    "exit_code",
    "ended_at",
    "ended_at_ts",
    "runtime_seconds",
    "conversation_id",
    "user_id",
    "device_id",
    "origin_device_id",
    "kind",
    "stall_reason",
    "subagent_kind",
    "subagent_track",
    "subagent_wake_on_done",
    "session_id",
    "agent_cwd",
    "prompt_preview",
    "title",
    "title_source",
    "title_status",
    "model",
    "requested_model",
    "actual_model",
    "actual_model_status",
    "agent_ok",
    "codex_control",
    "claude_control",
    "agy_control",
    "turn_id",
    "turn_sequence",
    "message_id",
    "delivery",
    "execution_status",
    "partial",
    "interrupted_for_question",
    "superseded",
    "superseded_by_task_id",
    "superseded_by_sequence",
    "background_tools_pending",
    "result_state",
    "result_text_truncated",
    "result_text_total_chars",
})
_LIST_COMMAND_MAX_CHARS = 1024
_LIST_DESCRIPTION_MAX_CHARS = 512
_LIST_PROMPT_PREVIEW_MAX_CHARS = 256
_LIST_DEFAULT_HISTORY_LIMIT = 200
_LIST_MAX_LIMIT = 500
_LIST_MAX_RESPONSE_BYTES = 512 * 1024  # 512 KiB single-page summary budget
# P3：_watch_proc 有界等待的轮询间隔（原 _PtyJob.wait 是 0.05s；这里 watcher 层稍放宽即可）。
_WATCH_POLL_INTERVAL_SECONDS = 0.2
# P2：PID 存活审计线程扫描周期。兜住 watcher 漏终态化（主进程真的死了但 wait 收不到/线程异常）。
_LIVENESS_AUDIT_INTERVAL_SECONDS = 60.0

# ── 卡死看门狗（layer-1）：kind=subagent 运行中但**产出心跳长时间冻结** → 疑似卡死（API 挂起/死循环）──
# 产出心跳 = log 文件（executor 捕获的 claude stdout）mtime，等价于 claude transcript mtime：claude 健康
# 时实时写 stdout/transcript，卡死则冻结。阈值可配（不同任务合理耗时不同）。**安全护栏**：只在进程树
# "空闲"（无 CPU，典型 API 挂起 socket 阻塞）时才自动杀；在算（本地训练/模型保存/死循环）只告警不杀，
# 避免误杀合法长计算。见 _liveness_audit_once。
def _wd_env_float(name: str, default: float) -> float:
    try:
        return float(os.environ.get(name, "") or default)
    except (TypeError, ValueError):
        return default


_SUBAGENT_OUTPUT_STALL_SECONDS = _wd_env_float("FLOPS_SUBAGENT_OUTPUT_STALL_SECONDS", 900.0)  # 15 min 无产出
_SUBAGENT_WATCHDOG_ENABLED = str(os.environ.get("FLOPS_SUBAGENT_WATCHDOG", "1")).strip().lower() not in ("0", "false", "no", "off")
_WATCHDOG_CPU_ACTIVE_PCT = _wd_env_float("FLOPS_SUBAGENT_WATCHDOG_CPU_PCT", 5.0)  # 进程树 CPU% 超此=在算，不自动杀
_WATCHDOG_WARN_INTERVAL_SECONDS = 300.0  # "在算但无产出"告警节流


def _task_output_heartbeat(rec: Dict[str, Any]) -> float:
    """任务的产出心跳时间戳：log 文件（claude stdout 捕获）最后写入时间；无 log 时回退 started_at_ts。
    claude 会话健康时实时写 stdout/transcript → mtime 持续推进；卡死则冻结。这是比 PID 存活更准的信号。"""
    lp = rec.get("log_path")
    if lp:
        try:
            return os.path.getmtime(lp)
        except OSError:
            pass
    return float(rec.get("started_at_ts") or 0.0)


def _proc_tree_cpu_active(pid: int, sample_seconds: float = 0.4) -> Optional[bool]:
    """进程 + 子孙 在采样窗口内是否在消耗 CPU（总 CPU% > 阈值）。卡死判定的安全护栏：
    在算（本地训练/模型保存/死循环）→ True（不自动杀）；空闲（典型 API 挂起 socket 阻塞）→ False（可判卡死）。
    psutil 不可用/进程已逝 → None（调用方保守处理：无法确认在算时，不因 CPU 未知而放过 idle 判定）。"""
    if pid <= 0:
        return None
    try:
        import psutil
    except Exception:
        return None
    try:
        p = psutil.Process(pid)
        procs = [p] + p.children(recursive=True)
        for q in procs:  # 首次调用建立基线（psutil 语义：第一次 cpu_percent 返回 0）
            try:
                q.cpu_percent(None)
            except Exception:
                pass
        time.sleep(max(0.1, sample_seconds))
        total = 0.0
        for q in procs:
            try:
                total += q.cpu_percent(None)
            except Exception:
                pass
        return total > _WATCHDOG_CPU_ACTIVE_PCT
    except psutil.NoSuchProcess:
        return None
    except Exception:
        return None


def _pid_alive(pid: int) -> bool:
    """跨平台 PID 存活探测。**仅作辅助**——主判恒用 ``proc.poll()``（PtyJob/subprocess 通用、
    能拿退出码）；本函数用于 proc 句柄缺失、或 waitpid 因 reparent/ECHILD 收不到时的兜底判死。

    判死方向必须保守（宁可判活不可误判死，否则会把还在跑的任务熄灯，且不可恢复）：
      - POSIX：``os.kill(pid,0)`` —— 存在返 True（含未 reap 的 zombie）；ProcessLookupError→False；
        PermissionError（存在但无权）→ True；其它 OSError → 保守 True。
      - Windows：OpenProcess(QUERY_LIMITED_INFORMATION) + GetExitCodeProcess==STILL_ACTIVE；
        打不开且 GetLastError==ERROR_INVALID_PARAMETER(87,无此 pid)→死，其余（权限等）→保守 True。
      - 探测本身抛错 / pid<=0 → 一律保守 True。
    """
    if pid <= 0:
        return True
    if _IS_WINDOWS:
        try:
            import ctypes  # 局部 import：仅 Windows 用到，避免 POSIX 端多余依赖
            k32 = ctypes.windll.kernel32
            PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
            STILL_ACTIVE = 259
            ERROR_INVALID_PARAMETER = 87
            h = k32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, int(pid))
            if not h:
                return k32.GetLastError() != ERROR_INVALID_PARAMETER
            try:
                code = ctypes.c_ulong()
                if k32.GetExitCodeProcess(h, ctypes.byref(code)):
                    return code.value == STILL_ACTIVE
                return True
            finally:
                k32.CloseHandle(h)
        except Exception:
            return True
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except (OSError, OverflowError, ValueError):
        return True


def default_task_log_dir() -> Path:
    """`~/.flops/tasks/`，不存在则建。失败回落到系统临时目录。"""
    try:
        home = Path.home()
        d = home / ".flops" / "tasks"
        d.mkdir(parents=True, exist_ok=True)
        return d
    except Exception:
        import tempfile
        d = Path(tempfile.gettempdir()) / "flops-tasks"
        d.mkdir(parents=True, exist_ok=True)
        return d


def _now_iso() -> str:
    # tz-aware UTC（带 +00:00），让前端 new Date() 能正确换算到浏览器本地时区。
    # 早先用 datetime.now()（裸本地时间无 offset），服务器跑 Core 时会被前端当本地时间，差一个时区。
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _collapse_carriage_returns(text: str) -> str:
    r"""折叠终端式 \r 原地覆盖语义，只保留每行最终态。

    tqdm / 进度条靠 \r 回到行首覆盖同一行（而非 \n 换行），日志里因此堆叠了大量
    中间帧。浏览器 <pre> 不认 \r 覆盖，会把每帧都显示出来。这里按终端规则收敛：
    \n 换行；行内每个 \r 段从行首覆盖，较短的段保留被覆盖行的尾部。普通逐行日志
    （无 \r）原样返回，零影响。
    """
    if "\r" not in text:
        return text
    out_lines = []
    for line in text.split("\n"):
        if "\r" not in line:
            out_lines.append(line)
            continue
        cur = ""
        for seg in line.split("\r"):
            if len(seg) >= len(cur):
                cur = seg
            else:
                cur = seg + cur[len(seg):]
        out_lines.append(cur)
    return "\n".join(out_lines)


def _read_log_tail(log_path: str, max_bytes: int = _DEFAULT_LOG_TAIL_BYTES) -> Dict[str, Any]:
    """读 log 文件尾部 max_bytes 字节，截到首个换行边界避免半行。
    返回 {"text", "size", "truncated"}：truncated=True 表示前面还有更多。"""
    try:
        size = os.path.getsize(log_path)
    except Exception:
        return {"text": "", "size": 0, "truncated": False}
    if size <= 0:
        return {"text": "", "size": 0, "truncated": False}
    try:
        with open(log_path, "rb") as f:
            seek_to = max(0, size - max_bytes)
            f.seek(seek_to)
            data = f.read()
    except Exception:
        return {"text": "", "size": size, "truncated": False}
    truncated = seek_to > 0
    if truncated:
        # 半行起始：丢到第一个换行后
        nl = data.find(b"\n")
        if 0 <= nl < len(data) - 1:
            data = data[nl + 1:]
    text = _collapse_carriage_returns(data.decode("utf-8", errors="replace"))
    return {"text": text, "size": size, "truncated": truncated}



def _signal_task_group(pid: int, sig: int) -> None:
    """Signal a task's process group, but never our own.

    Tasks we spawn get their own session. A process registered from elsewhere
    may still share our group; killpg on it would take this process down too
    (and, in tests, the whole pytest run). Fall back to the single pid then.
    """
    if pid == os.getpid():
        return  # A registry never signals the process it lives in.
    pgid = os.getpgid(pid)
    if pgid == os.getpgrp():
        os.kill(pid, sig)
    else:
        os.killpg(pgid, sig)

def interrupt_agent_process(proc, authorized, on_signal=None) -> None:
    """Signal the owned process tree. Its actual exit settles the task."""
    from .running_agent_sessions import InterruptError

    if not authorized():
        raise InterruptError("session_changed")
    if proc.poll() is not None:
        raise InterruptError("session_not_running")
    try:
        if _IS_WINDOWS:
            result = subprocess.run(
                ["taskkill", "/F", "/T", "/PID", str(proc.pid)],
                capture_output=True, timeout=4,
            )
            if result.returncode:
                if proc.poll() is not None:
                    raise InterruptError("session_not_running")
                raise InterruptError("interrupt_failed")
            if on_signal is not None:
                on_signal()
        else:
            _signal_task_group(proc.pid, signal.SIGTERM)
            if on_signal is not None:
                on_signal()
            deadline = time.monotonic() + 1.5
            while proc.poll() is None and time.monotonic() < deadline:
                time.sleep(0.05)
            if proc.poll() is None:
                if not authorized():
                    raise InterruptError("interrupt_uncertain")
                try:
                    _signal_task_group(proc.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                except OSError:
                    raise InterruptError("interrupt_uncertain") from None
    except ProcessLookupError:
        raise InterruptError("session_not_running") from None
    except subprocess.TimeoutExpired:
        raise InterruptError("interrupt_uncertain") from None
    except OSError:
        raise InterruptError("interrupt_failed") from None


class BgTaskRegistry:
    """进程内后台任务表。线程安全；不持久化。"""

    def __init__(
        self,
        *,
        retention_seconds: float = _DEFAULT_TASK_RETENTION_SECONDS,
        gc_interval_seconds: float = _DEFAULT_GC_INTERVAL_SECONDS,
        log_tail_bytes: int = _DEFAULT_LOG_TAIL_BYTES,
    ) -> None:
        self._lock = threading.Lock()
        self._pending_conv_keys: Dict[str, tuple[float, str]] = {}
        self._tasks: Dict[str, Dict[str, Any]] = {}
        self._pending_task_diagnostics = {}
        # 外部注入：在 WS 已建立时，bg_task_registry 通过它把 task_finished 发给 server
        self._async_event_sender: Optional[Callable[[Dict[str, Any]], None]] = None
        # 外部注入（runtime_service 提供）：把 K_user-包裹的 k_conv_blob / k_agent_blob 现场
        # 解出 K_conv / K_agent 再用 server transport.pub 包成 wire。返回 {"k_conv_wire","k_agent_wire"}。
        # registry 本身不碰密钥/网络，保持低层纯净。
        self._wire_provider: Optional[Callable[[str, str], Dict[str, str]]] = None
        # 共享执行端：把内存里暂存的别人对话的 K_conv 包成 wire（server transport.pub）。
        self._escrow_wrapper: Optional[Callable[[bytes], str]] = None
        self._retention_seconds = float(retention_seconds)
        self._gc_interval = float(gc_interval_seconds)
        self._log_tail_bytes = int(log_tail_bytes)
        self._shutdown_event = threading.Event()
        self._gc_thread = threading.Thread(
            target=self._gc_loop, name="bg-task-gc", daemon=True
        )
        self._gc_thread.start()
        # P2：PID 存活审计线程 —— 周期性把「进程已死但 watcher 没能终态化」的 running 条目强制收尾，
        # 断掉「僵尸 running 条目每次重连被重申 → 服务端假 ⏳」的根。与 _gc_thread 同生命周期。
        self._audit_thread = threading.Thread(
            target=self._liveness_audit_loop, name="bg-task-liveness-audit", daemon=True
        )
        self._audit_thread.start()
        # 注册 atexit 让进程退出时杀掉自己起的 bg 任务
        atexit.register(self._atexit_shutdown)

    # ── 异步事件发送通道 ───────────────────────────────────────────────────
    def set_async_event_sender(
        self, sender: Optional[Callable[[Dict[str, Any]], None]]
    ) -> None:
        """WS 建好/断开时由 executor.remote 调。建好 (non-None) 时顺手把之前没发出去的
        finished 事件重发一遍——覆盖 watcher 触发但 WS 恰好断开的窗口。"""
        with self._lock:
            prev = self._async_event_sender
            self._async_event_sender = sender
        if sender is not None and prev is None:
            self._reemit_pending_finished()
            # 同时把所有仍在 running 的任务的 task_started 重发一遍：服务端「运行中集合」是幂等 SADD，
            # 服务端重启 / 首连丢事件后借此重建，tab ⏳ / pill 状态自愈。
            self._reemit_running_started()
            # 最后补发一条「当前 running 全量快照」：服务端拿它跟本设备反向索引做差集，索引里有而
            # 快照里没有的 = 已死（典型：本执行端断电重启，注册表清空 → 快照为空 → 服务端把该设备
            # 名下所有僵尸任务熄灯）。必须在 _reemit_running_started 之后发，保证服务端先重建再差集。
            # 即使无 running 任务也要发（空快照正是断电重启要传达的信号）。
            self._emit_running_snapshot()

    def compute_wires(self, k_conv_blob: str, k_agent_blob: str = "") -> Dict[str, str]:
        """把 K_user-包裹的 blob 现场算成给服务端用的 wire，复用 _emit_finished 用的**同一个**
        wire_provider（runtime_service 在 WS 建好时注入的那个）。

        给「非子进程型事件」用：它们没有任务记录可挂 blob，但只要拿得到 blob 就该能算出 wire，
        没道理让加密对话因为事件种类不同就收不到通知。首个调用方是浏览器下载事件。
        """
        with self._lock:
            provider = self._wire_provider
        if provider is None or not (k_conv_blob or k_agent_blob):
            return {}
        try:
            got = provider(k_conv_blob or "", k_agent_blob or "")
            return dict(got) if isinstance(got, dict) else {}
        except Exception as e:
            print(f"[bg_task_registry] compute_wires failed: {e}", file=sys.stderr)
            return {}

    def emit_async_event(self, payload: Dict[str, Any]) -> bool:
        """把一条**非子进程型**的异步事件借这条 WS 通道发给服务端。

        本注册表原本只服务于自己 spawn/register 的子进程任务，但那条「executor → WS →
        server → pending_task_events → drain 成 isMeta」的链路是通用的：任何执行端侧发生的、
        需要穿插进对话（或在会话空闲时唤起一轮 run）的事件都该走它，没必要各修一条。
        首个外部调用方是内建浏览器的下载事件（主进程 will-download → core HTTP → 这里）。

        与 _emit_finished 的区别：payload 由调用方给全，本方法不碰注册表、不做重发挂起
        （下载事件错过就错过，不值得为它引入一套待发队列——真需要时 agent 自己看目录即可）。
        """
        with self._lock:
            sender = self._async_event_sender
        if sender is None:
            return False
        try:
            sender(dict(payload or {}))
            return True
        except Exception as e:
            print(f"[bg_task_registry] emit_async_event failed: {e}", file=sys.stderr)
            return False

    def set_escrow_wrapper(self, wrapper: Optional[Callable[[bytes], str]]) -> None:
        with self._lock:
            self._escrow_wrapper = wrapper

    def stage_conv_key(self, task_id: str, key: str) -> None:
        """Keep dispatch keys in memory while the execution controller starts."""
        with self._lock:
            self._pending_conv_keys[task_id] = (time.monotonic() + 300, key)

    def forget_conv_keys(self, task_ids: List[str]) -> int:
        """丢弃指定任务暂存的对话密钥（含已算好的 wire）。返回实际清掉的条数。任务本身不受影响。"""
        wanted = {str(t).strip() for t in task_ids or [] if str(t).strip()}
        n = 0
        with self._lock:
            for tid in wanted:
                if self._pending_conv_keys.pop(tid, None) is not None:
                    n += 1
            for tid, rec in self._tasks.items():
                if tid in wanted and (rec.get("_k_conv_escrow") or rec.get("_k_conv_escrow_wire")):
                    rec["_k_conv_escrow"] = ""
                    rec["_k_conv_escrow_wire"] = ""
                    n += 1
        return n

    def _escrow_wire_for(self, task_id: str) -> str:
        """共享执行端任务：第一次需要时把暂存的 K_conv 包成 wire 并缓存，随即丢掉明文 K_conv。

        之后（含重连重发）复用缓存的 wire；包失败（如暂时拿不到传输公钥）保留明文待下次重试。
        """
        with self._lock:
            rec = self._tasks.get(task_id)
            if rec is None:
                return ""
            cached = str(rec.get("_k_conv_escrow_wire") or "")
            if cached:
                return cached
            raw_b64 = str(rec.get("_k_conv_escrow") or "")
            wrapper = self._escrow_wrapper
        if not raw_b64 or wrapper is None:
            return ""
        try:
            kconv = base64.b64decode(raw_b64)
            if len(kconv) != 32:
                raise ValueError("escrowed key has wrong length")
            wire = str(wrapper(kconv) or "")
        except Exception as e:
            # 只打异常类型：消息里不可能也不允许带出密钥材料。
            print(f"[bg_task_registry] escrow wire failed for {task_id}: {type(e).__name__}", file=sys.stderr)
            return ""
        with self._lock:
            rec = self._tasks.get(task_id)
            if rec is not None and wire and rec.get("_k_conv_escrow"):
                rec["_k_conv_escrow_wire"] = wire
                rec["_k_conv_escrow"] = ""
        return wire

    def set_wire_provider(
        self, provider: Optional[Callable[[str, str], Dict[str, str]]]
    ) -> None:
        """注入「blob → wire」转换器（runtime_service 用本机 K_user + server transport.pub 实现）。"""
        with self._lock:
            self._wire_provider = provider

    def _emit_finished(self, task_id: str) -> bool:
        """根据当前注册表记录构造 task_finished payload 并尝试发送。成功标 _finished_emitted。
        返回是否真的成功送出（不含异步：sender 抛错算失败）。"""
        with self._lock:
            rec = self._tasks.get(task_id)
            if rec is None or rec.get("status") == "finishing":
                return False
            done = rec.get("_finished_event")
            if rec.get("_display_interrupt") and done is not None and not done.is_set():
                return False
            sender = self._async_event_sender
        # Controller-managed turns have no child process whose watcher can retry
        # the event.  Keep their terminal receipt in the durable outbox even
        # while WS is down; a later reconnect will replay it idempotently.
        error = rec.get("terminal_error")
        turn_receipt = bool(rec.get("codex_control") or rec.get("claude_control") or rec.get("agy_control")
                            or (isinstance(error, dict) and error.get("code") == "user_interrupted"))
        if sender is None and not turn_receipt:
            return False
        payload = self._build_finished_payload(task_id)
        if payload is None:
            return False
        # 可靠投递：先把 task_finished 落 outbox（复合键 {task_id}|finished，避免与同调用的工具 result
        # 主键相撞），再尝试发送。发不出 / server 没回 task_event_ack → 重连时由 remote.py 的 outbox
        # replay 重发直到 ack 删除。根治「fire-and-forget 单发一抖就永久丢」。
        try:
            from .result_outbox import get_outbox
            if not rec.get("_outbox_persisted"):
                get_outbox().put(f"{task_id}|finished", payload)
                if turn_receipt:
                    with self._lock:
                        rec["_outbox_persisted"] = True
        except Exception as _ob_e:
            print(f"[bg_task_registry] outbox.put finished failed for {task_id}: {_ob_e}", file=sys.stderr)
            if turn_receipt:
                return False
        if sender is None:
            return False
        try:
            sender(payload)
        except Exception as e:
            print(
                f"[bg_task_registry] emit task_finished failed for {task_id}: {e}",
                file=sys.stderr,
            )
            return False
        with self._lock:
            r = self._tasks.get(task_id)
            if r is not None:
                r["_finished_emitted"] = True
                r["_finished_emitted_at"] = _now_iso()
        return True

    def _reemit_pending_finished(self) -> None:
        """重连后把所有 status != running 且 _finished_emitted == False 的记录重发一遍。"""
        with self._lock:
            candidates = [
                tid
                for tid, r in self._tasks.items()
                if r.get("status") not in ("running", "finishing") and not r.get("_finished_emitted")
            ]
        if not candidates:
            return
        print(
            f"[bg_task_registry] re-emitting {len(candidates)} pending task_finished event(s) on reconnect",
            file=sys.stderr,
        )
        for tid in candidates:
            self._emit_finished(tid)

    def _emit_started(self, task_id: str) -> bool:
        """构造 task_started payload 并尝试发送。用于会话级「运行中后台任务」状态（tab ⏳ / pill 脉冲）。
        与 _emit_finished 不同：不落 _finished_emitted 标记，也不做单连接内去重——服务端 SADD 幂等，
        重连重发安全。sender 未接（WS 未建）时静默失败，重连时 _reemit_running_started 兜底。"""
        with self._lock:
            rec = self._tasks.get(task_id)
            sender = self._async_event_sender
        if rec is None:
            return False
        payload = self._build_started_payload(task_id)
        if payload is None or (sender is None and not (payload.get("claude_control") or payload.get("agy_control"))):
            return False
        # 可靠投递：同 _emit_finished，task_started 也落 outbox（复合键 {task_id}|started），
        # 重连由 outbox replay 兜底、收 task_event_ack 才删——修「任务在断连窗口内又起又完 → task_started
        # 从未送达 → 服务端从没 SADD 进运行集」（17e8ffd2 现象）。
        try:
            from .result_outbox import get_outbox, task_event_key
            if (payload.get("claude_control") or payload.get("agy_control")) and (payload.get("delivery") or {}).get("status") == "accepted":
                payload["event_id"] = "accepted"
            get_outbox().put(task_event_key(task_id, "started", payload.get("event_id", "")), payload)
        except Exception as _ob_e:
            print(f"[bg_task_registry] outbox.put started failed for {task_id}: {_ob_e}", file=sys.stderr)
        if sender is None:
            return False
        try:
            sender(payload)
        except Exception as e:
            print(
                f"[bg_task_registry] emit task_started failed for {task_id}: {e}",
                file=sys.stderr,
            )
            return False
        return True

    def _reemit_running_started(self) -> None:
        """重连后把所有 status == running 的任务的 task_started 重发一遍（服务端幂等重建运行集）。"""
        with self._lock:
            candidates = [
                tid for tid, r in self._tasks.items() if r.get("status") == "running"
            ]
        for tid in candidates:
            self._emit_started(tid)

    def _emit_running_snapshot(self) -> None:
        """重连后补发一条 task_snapshot：当前本设备所有 running 任务的 task_id 全量。
        服务端据此跟设备反向索引做差集，剔除已死（快照里没有）的僵尸任务。空快照（断电重启后
        注册表为空）正是要传达的信号——服务端应把该设备名下全部残留运行任务熄灯，故无条件发。"""
        with self._lock:
            running_ids = [
                tid for tid, r in self._tasks.items() if r.get("status") == "running"
            ]
            sender = self._async_event_sender
        if sender is None:
            return
        try:
            sender({"type": "task_snapshot", "running_task_ids": running_ids})
        except Exception as e:
            print(
                f"[bg_task_registry] emit task_snapshot failed: {e}",
                file=sys.stderr,
            )

    @staticmethod
    def _subagent_fields(snap: Dict[str, Any]) -> Dict[str, Any]:
        """子 agent 型任务（kind=="subagent"）特有的上报字段，仅在有值时出现。

        服务端据 `kind`/`task_id` 判定这是异步 sub agent，据 `session_id` 把完成信号挂回
        subagent 会话注册表（普通命令型后台任务无这些字段，payload 形状不变）。
        """
        if snap.get("kind") != "subagent":
            return {}
        out: Dict[str, Any] = {"kind": "subagent"}
        for k in (
            "subagent_kind",
            "subagent_track",
            "subagent_wake_on_done",
            "requested_model",
            "session_id",
            "agent_cwd",
            "prompt_preview",
            "title", "title_source", "title_status", "title_update", "title_native_source",
            "model",
            "actual_model",
            "actual_model_source",
            "actual_model_status",
            "result_text",
            "result_text_truncated",
            "result_text_total_chars",
            "result_state",
            "partial",
            "denied_actions",
            "terminal_error",
            "model_discovery",
            "pending_question",
            "interrupted_for_question",
            "agent_ok",
            "codex_control", "claude_control", "agy_control", "turn_id", "turn_sequence", "message_id", "message_ids",
            "delivery", "execution_status", "subscription_quota",
            "superseded", "superseded_by_task_id", "superseded_by_sequence", "background_tools_pending",
        ):
            v = snap.get(k)
            if v is not None and v != "":
                out[k] = v
        return out

    def _build_started_payload(self, task_id: str) -> Optional[Dict[str, Any]]:
        with self._lock:
            r = self._tasks.get(task_id)
            if r is None:
                return None
            snap = {k: v for k, v in r.items() if not k.startswith("_")}
        return {
            "type": "task_started",
            "task_id": task_id,
            "status": "running",
            "description": snap.get("description", ""),
            "command": snap.get("command", ""),
            "cwd": snap.get("cwd", ""),
            "conversation_id": snap.get("conversation_id", ""),
            "user_id": snap.get("user_id", ""),
            "device_id": snap.get("device_id", ""),
            "origin_device_id": snap.get("origin_device_id", ""),
            "started_at": snap.get("started_at", ""),
            **self._subagent_fields(snap),
        }

    def _build_finished_payload(self, task_id: str) -> Optional[Dict[str, Any]]:
        with self._lock:
            r = self._tasks.get(task_id)
            if r is None:
                return None
            snap = {k: v for k, v in r.items() if not k.startswith("_")}
            k_conv_blob = str(r.get("_k_conv_blob") or "")
            k_agent_blob = str(r.get("_k_agent_blob") or "")
            wire_provider = self._wire_provider
        # 加密对话：现场把 blob 转成 wire，供服务端为本对话自主起 run 拿到 K_conv（服务端零持有）。
        # 失败/无 provider 时静默——加密对话的自主触发届时 server 端会安全跳过（记 warning）。
        wires: Dict[str, str] = {}
        if wire_provider is not None and (k_conv_blob or k_agent_blob):
            try:
                got = wire_provider(k_conv_blob, k_agent_blob)
                if isinstance(got, dict):
                    if got.get("k_conv_wire"):
                        wires["k_conv_wire"] = str(got["k_conv_wire"])
                    if got.get("k_agent_wire"):
                        wires["k_agent_wire"] = str(got["k_agent_wire"])
            except Exception as e:
                print(
                    f"[bg_task_registry] wire_provider failed for {task_id}: {e}",
                    file=sys.stderr,
                )
        # 共享执行端：本任务属于被授权账号，没有可用的 K_user blob，用暂存的对话密钥。
        if not wires.get("k_conv_wire"):
            escrow_wire = self._escrow_wire_for(task_id)
            if escrow_wire:
                wires["k_conv_wire"] = escrow_wire
        log_path = snap.get("log_path") or ""
        tail = _read_log_tail(log_path, self._log_tail_bytes) if log_path else {
            "text": "",
            "size": 0,
            "truncated": False,
        }
        suppress_raw_tail = snap.get("kind") == "subagent" and snap.get("subagent_kind") == "agy"
        return {
            "type": "task_finished",
            "task_id": task_id,
            "status": snap.get("status"),
            "exit_code": snap.get("exit_code"),
            "runtime_seconds": snap.get("runtime_seconds"),
            "log_path": log_path,
            "log_size_bytes": tail.get("size") or 0,
            "log_tail": "" if suppress_raw_tail else (tail.get("text") or ""),
            "log_tail_truncated": False if suppress_raw_tail else bool(tail.get("truncated")),
            "command": snap.get("command", ""),
            "description": snap.get("description", ""),
            "cwd": snap.get("cwd", ""),
            "conversation_id": snap.get("conversation_id", ""),
            "user_id": snap.get("user_id", ""),
            "device_id": snap.get("device_id", ""),
            "origin_device_id": snap.get("origin_device_id", ""),
            "ended_at": snap.get("ended_at", ""),
            **self._subagent_fields(snap),
            **wires,
        }

    # ── spawn / watch ────────────────────────────────────────────────────
    def spawn(
        self,
        *,
        command: str,
        cwd: str,
        env: Optional[Dict[str, str]] = None,
        use_wsl: bool = False,
        conversation_id: str = "",
        user_id: str = "",
        device_id: str = "",
        task_id: Optional[str] = None,
        description: str = "",
        log_dir: Optional[Path] = None,
        k_conv_blob: str = "",
        k_agent_blob: str = "",
    ) -> Dict[str, Any]:
        if not command or not command.strip():
            raise ValueError("command is required for background task")

        tid = (task_id or uuid.uuid4().hex).strip()
        if not tid:
            tid = uuid.uuid4().hex

        ldir = log_dir or default_task_log_dir()
        log_path = ldir / f"{tid}.log"

        if _IS_WINDOWS and use_wsl:
            # 【已废弃 / 勿走 exec 场景】WSL 后台已改走 runtime_service 的 register()/run_via_user_shell
            # （bash -lic + Linux 侧 script pty，~/.bashrc 完整加载 → conda/nvm/alias 可用，reader 读 PIPE）。
            # 本分支 `stdout=log_fp` 的裸文件句柄会被 wsl.exe 的输出中继丢弃（0 字节日志）、且 `bash -lc`
            # 非交互吃不到 ~/.bashrc hook —— 正是它导致的历史 bug。保留仅为 spawn() 被直接调用时的兜底，
            # exec 路径不再抵达。切勿把 exec 后台改回这里。
            from .shell_runner import wsl_executable

            shell_argv = [wsl_executable(), "--cd", cwd or ".", "--", "bash", "-lc", command]
            creationflags = 0
            try:
                creationflags = (
                    getattr(subprocess, "DETACHED_PROCESS", 0)
                    | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
                )
            except Exception:
                pass
            popen_kwargs = {"creationflags": creationflags}
        elif _IS_WINDOWS:
            # 【已废弃 / 勿走 exec 场景】原生 Windows（非 WSL）后台已改走 runtime_service 的
            # register()/run_via_user_shell（pwsh -Login -File，加载 profile → conda/PATH 可用）。
            # 本分支的 `-NoProfile` + DETACHED_PROCESS 会让 profile 不加载（conda run 秒退空跑），
            # 且无 console —— 正是它导致的历史 bug。保留仅为 spawn() 被直接调用时的最简兜底，
            # exec 路径不再抵达（use_wsl=True 才走 spawn，见上一分支）。切勿把 exec 后台改回这里。
            shell_argv = ["powershell", "-NoProfile", "-NonInteractive", "-Command", command]
            creationflags = 0
            try:
                creationflags = (
                    getattr(subprocess, "DETACHED_PROCESS", 0)
                    | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
                )
            except Exception:
                pass
            popen_kwargs = {"creationflags": creationflags}
        else:
            # Unix 后台默认已改走 runtime_service 的 register()/run_via_user_shell（PTY + $SHELL -il，
            # 环境与前台一致）。此 spawn() 分支仅在被直接调用时兜底，保持最简 /bin/sh。
            shell_argv = ["/bin/sh", "-c", command]
            popen_kwargs = {"start_new_session": True}

        log_fp = open(log_path, "ab", buffering=0)
        try:
            proc = subprocess.Popen(
                shell_argv,
                cwd=cwd or None,
                env=origin_environment(env if env is not None else dict(os.environ)),
                stdout=log_fp,
                stderr=subprocess.STDOUT,
                stdin=subprocess.DEVNULL,
                close_fds=True,
                **popen_kwargs,
            )
        except Exception:
            try:
                log_fp.close()
            except Exception:
                pass
            raise
        try:
            log_fp.close()
        except Exception:
            pass

        started_at = _now_iso()
        started_at_ts = time.time()
        finished_event = threading.Event()
        record = {
            "task_id": tid,
            "pid": int(proc.pid),
            "description": (description or "").strip(),
            "command": command,
            "cwd": cwd,
            "log_path": str(log_path),
            "started_at": started_at,
            "started_at_ts": started_at_ts,
            "status": "running",
            "exit_code": None,
            "ended_at": None,
            "ended_at_ts": None,
            "runtime_seconds": None,
            "conversation_id": conversation_id,
            "user_id": user_id,
            "device_id": device_id,
            "origin_device_id": current_origin_device_id() or "",
            "kind": "command",
            # K_user-包裹的密钥 blob（仅加密对话有），下划线前缀：不进 task_finished 快照，
            # 只在 _build_finished_payload 里喂给 wire_provider 算 wire。
            "_k_conv_blob": (k_conv_blob or "").strip(),
            "_k_agent_blob": (k_agent_blob or "").strip(),
            "_proc": proc,
            "_finished_event": finished_event,
            "_finished_emitted": False,
        }
        with self._lock:
            self._tasks[tid] = record

        watcher = threading.Thread(
            target=self._watch_proc,
            args=(tid,),
            name=f"bg-task-watch-{tid[:8]}",
            daemon=True,
        )
        watcher.start()

        # 启动即广播：让服务端把本任务加入会话运行集并推 task_status(running)。WS 未建时静默失败，
        # 重连 _reemit_running_started 兜底。
        self._emit_started(tid)

        return {
            "task_id": tid,
            "pid": int(proc.pid),
            "log_path": str(log_path),
            "description": record["description"],
            "command": command,
            "cwd": cwd,
            "started_at": started_at,
        }

    def register(
        self,
        *,
        task_id: str,
        proc: Any,
        log_path: Any,
        reader_thread: Optional[threading.Thread] = None,
        log_fp: Optional[Any] = None,
        command: str = "",
        cwd: str = "",
        description: str = "",
        conversation_id: str = "",
        user_id: str = "",
        device_id: str = "",
        k_conv_blob: str = "",
        k_agent_blob: str = "",
        kind: str = "command",
        extra: Optional[Dict[str, Any]] = None,
        finalize_hook: Optional[Callable[[], Dict[str, Any]]] = None,
        managed_cancel: Optional[Callable[[], Any]] = None,
        managed_pid: int = 0,
        emit_started: bool = True,
        k_conv_escrow: str = "",
        display_launch_id: str = "",
        only_if_absent: bool = False,
        pending_terminal: bool = False,
    ) -> Dict[str, Any]:
        """Adopt 一个已经由调用方（runtime_service 走 run_via_user_shell）起好的进程/PTY job。

        与 spawn() 的区别：spawn() 自己 Popen + 让 OS 把 child stdout 直接写日志文件；register() 接手一个
        已在跑的 _PtyJob（$SHELL -il + PTY，与前台同一 launcher），输出由外部 reader 线程边读边写日志，
        因此额外托管 reader_thread + log_fp，交给 _watch_proc 在退出时收尾。生命周期（watcher / task_finished /
        stop 走进程组 / GC / atexit）与 spawn() 完全一致。

        kind / extra / finalize_hook（子 agent 异步化引入）：
        - kind="subagent" 让 task_started / task_finished 额外带 subagent 字段（session_id 等）。
        - extra 是登记时就已知的公开字段（subagent_kind / prompt_preview / agent_cwd …）。
        - finalize_hook 在进程退出、状态定稿之后、发 task_finished 之前调用一次，返回值合并进
          记录 —— 给调用方一个「收尾解析（session_id / 结论摘要 / 待答问题）」的钩子，保证这些
          字段一定赶得上同一条 task_finished。抛异常只记 warning，不阻断事件发送。
        """
        tid = (task_id or uuid.uuid4().hex).strip() or uuid.uuid4().hex
        started_at = _now_iso()
        started_at_ts = time.time()
        finished_event = threading.Event()
        record = {
            "task_id": tid,
            "pid": int(managed_pid or getattr(proc, "pid", 0) or 0),
            "description": (description or "").strip(),
            "command": command,
            "cwd": cwd,
            "log_path": str(log_path),
            "started_at": started_at,
            "started_at_ts": started_at_ts,
            "status": "finishing" if pending_terminal else "running",
            "exit_code": None,
            "ended_at": None,
            "ended_at_ts": None,
            "runtime_seconds": None,
            "conversation_id": conversation_id,
            "user_id": user_id,
            "device_id": device_id,
            "origin_device_id": current_origin_device_id() or "",
            "kind": (kind or "command").strip() or "command",
            "_k_conv_blob": (k_conv_blob or "").strip(),
            "_k_agent_blob": (k_agent_blob or "").strip(),
            # 共享执行端：别的账号这一个对话的 K_conv（base64），仅内存；下划线字段不进任何对外快照。
            "_k_conv_escrow": (k_conv_escrow or "").strip(),
            "_k_conv_escrow_wire": "",
            "_proc": proc,
            "_reader_thread": reader_thread,
            "_log_fp": log_fp,
            "_finished_event": finished_event,
            "_finished_emitted": False,
            "_finalize_hook": finalize_hook,
            "_managed_cancel": managed_cancel,
        }
        if isinstance(extra, dict):
            for k, v in extra.items():
                ks = str(k)
                if ks.startswith("_") or ks in _HEAVY_RECORD_FIELDS or ks in record:
                    continue
                record[ks] = v
        with self._lock:
            if only_if_absent and tid in self._tasks:
                return {}
            pending = self._pending_conv_keys.pop(tid, None)
            if pending is not None and pending[0] > time.monotonic():
                record["_k_conv_escrow"] = pending[1]
            record["_display_launch_id"] = display_launch_id
            diagnostics = self._pending_task_diagnostics.pop((tid, display_launch_id), None)
            if diagnostics is not None:
                record["_task_diagnostics"] = diagnostics
            self._tasks[tid] = record

        if managed_cancel is None:
            watcher = threading.Thread(
                target=self._watch_proc,
                args=(tid,),
                name=f"bg-task-watch-{tid[:8]}",
                daemon=True,
            )
            watcher.start()

        # 恢复一个已经失去 controller 的逻辑任务时，不得重新宣布它正在运行；
        # 只让其终态进入 outbox。普通注册仍维持启动即广播的既有行为。
        if emit_started:
            self._emit_started(tid)

        return {
            "task_id": tid,
            "pid": record["pid"],
            "log_path": str(log_path),
            "description": record["description"],
            "command": command,
            "cwd": cwd,
            "started_at": started_at,
        }

    def track_task_diagnostics(self, task_id, launch_id, diagnostics):
        with self._lock:
            pending = self._pending_task_diagnostics
            if len(pending) >= 512:
                pending.pop(next(iter(pending)))
            pending[(task_id, launch_id)] = diagnostics

    def discard_task_diagnostics(self, task_id, launch_id):
        with self._lock:
            return self._pending_task_diagnostics.pop((task_id, launch_id), None) is not None

    def register_managed(self, *, task_id: str, pid: int, cancel: Callable[[], Any], **kwargs: Any) -> Dict[str, Any]:
        """A native Codex turn has logical completion independent of process exit."""
        return self.register(task_id=task_id, proc=None, log_path="", kind="subagent",
                             managed_cancel=cancel, managed_pid=pid, **kwargs)

    def complete_unstarted_agent(self, task_id, agent, context, payload, result):
        """Persist a logical terminal receipt for a dispatch cancelled before agent input."""
        registered = self.register_managed(
            task_id=task_id, pid=0, cancel=lambda: False, emit_started=False,
            only_if_absent=True, pending_terminal=True,
            user_id=str(context.get("user_id") or ""), device_id=str(context.get("device_id") or ""),
            conversation_id=str(context.get("conversation_id") or ""),
            k_conv_blob=str(payload.get("_k_conv_blob") or ""), k_agent_blob=str(payload.get("_k_agent_blob") or ""),
            extra={
                "subagent_kind": agent,
                "subagent_track": payload.get("_subagent_track") or "none",
                **({"subagent_wake_on_done": False} if payload.get("_subagent_wake_on_done") is False else {}),
            },
        )
        if registered:
            self.complete_managed(task_id, result, result["exit_code"])

    def complete_managed(self, task_id: str, fields: Dict[str, Any], exit_code: int) -> bool:
        """Finalize a logical turn; return whether its completion is durable."""
        with self._lock:
            rec = self._tasks.get(task_id)
            if rec is None or rec.get("_managed_cancel") is None:
                return False
            finalized = rec.get("_finalized")
        if not finalized:
            self.update_task_fields(task_id, fields)
            self._finalize_running_task(task_id, exit_code)
        elif not rec.get("_outbox_persisted"):
            self._emit_finished(task_id)
        return bool(rec.get("_outbox_persisted"))

    def update_task_fields(
        self,
        task_id: str,
        fields: Dict[str, Any],
        *,
        reemit_started: bool = False,
    ) -> bool:
        """把若干公开字段合并进任务记录（下划线开头的私字段一律拒绝）。

        典型用法：CLI 子 agent 起来后从 stream-json 首行拿到 session_id，回填进记录并
        `reemit_started=True` 让服务端补上这条关联（task_started 服务端幂等，重发安全）。
        任务已结束（非 running）时只更新记录、不重发 started。
        """
        if not task_id or not isinstance(fields, dict) or not fields:
            return False
        with self._lock:
            r = self._tasks.get(task_id)
            if r is None:
                return False
            for k, v in fields.items():
                ks = str(k)
                if ks.startswith("_") or ks in _HEAVY_RECORD_FIELDS:
                    continue
                r[ks] = v
            still_running = r.get("status") == "running"
        if reemit_started and still_running:
            self._emit_started(task_id)
        return True

    def _run_finalize_hook(self, task_id: str) -> None:
        """进程退出、状态定稿后、发 task_finished 之前跑一次调用方的收尾钩子。"""
        with self._lock:
            r = self._tasks.get(task_id)
            hook = r.get("_finalize_hook") if r is not None else None
            if r is not None:
                r.pop("_finalize_hook", None)
        if hook is None:
            return
        try:
            got = hook()
        except Exception as e:
            print(f"[bg_task_registry] finalize_hook failed for {task_id}: {e}", file=sys.stderr)
            return
        if isinstance(got, dict) and got:
            self.update_task_fields(task_id, got)

    def _wait_proc_bounded(self, proc: Any, task_id: str) -> Optional[int]:
        """P3：有界等待子进程退出。原来直接 ``proc.wait()`` 无 timeout —— _PtyJob.wait 是 waitpid
        轮询，直接子进程（登录 shell）被长命前台孙进程拖着不退时可**永不返回**；进程被 reparent 后
        waitpid 也可能收不到。这里改成 poll 轮询 + PID 存活双判：

          - ``proc.poll()`` 给出退出码 → 立即返回（正常路径，语义与原 wait 完全一致，返回真实退出码）；
          - poll 恒 None 但 OS 层该 PID 已不存在（reparent/ECHILD）→ 判死返回 None，交定稿路径收尾；
          - 直接子进程**确实还活着**（如 shell 在等一个 7 天的前台 dev-server）→ poll None + PID 存活
            → 继续等（这是**真的在跑**，不该误杀；这类"进程活着但已被放弃"的收敛属绝对时龄兜底范畴，
            不在 P2/P3 的 PID 存活语义内，见交付说明）。
        进程退出前遇到解释器 shutdown 也返回（None），交由 shutdown/atexit 收尾。"""
        pid = int(getattr(proc, "pid", 0) or 0)
        while not self._shutdown_event.is_set():
            try:
                rc = proc.poll()
            except Exception as e:
                # poll 本身抛错（句柄异常等）：无法再等，判死收尾，避免线程永久卡死
                print(f"[bg_task_registry] poll failed for {task_id}: {e}", file=sys.stderr)
                return None
            if rc is not None:
                return rc
            if pid > 0 and not _pid_alive(pid):
                return None
            time.sleep(_WATCH_POLL_INTERVAL_SECONDS)
        return None

    def _finalize_running_task(
        self, task_id: str, exit_code: Optional[int], *, forced: bool = False
    ) -> bool:
        """把一个任务**定稿并发 task_finished**。``_watch_proc``（正常退出）与 PID 审计线程（强制收尾）
        共用这一段——同一把锁、同一套字段、同一条发送路径，杜绝两路径状态/次序不一致。

        幂等靠记录里的 ``_finalized`` 标记（锁内一次性置位）：谁先拿到锁谁定稿，另一方直接返回 False。
        与 stop() 不抢：stop() 只置 killing/killed + 杀进程，定稿仍由本方（经 watcher/审计）完成；这里读
        当前 status，killing/killed → 终态 killed，否则 exited —— 保持原 _watch_proc 的映射不变。"""
        ended_at = _now_iso()
        ended_at_ts = time.time()
        with self._lock:
            record = self._tasks.get(task_id)
            attempt = record.get("_display_interrupt") if record is not None else None
        if attempt is not None and exit_code not in (None, 0):
            attempt[0].wait(5)
        with self._lock:
            r = self._tasks.get(task_id)
            if r is None or r is not record or r.get("_finalized"):
                return False
            r["_finalized"] = True
            prev_status = r.get("status")
            display_interrupted = bool(
                attempt is not None and attempt[1].is_set() and (
                    exit_code not in (None, 0) if _IS_WINDOWS else exit_code in (
                        -signal.SIGTERM, 128 + signal.SIGTERM, -signal.SIGKILL, 128 + signal.SIGKILL,
                    )
                )
            )
            r["status"] = "killed" if display_interrupted or prev_status in ("killing", "killed") else "exited"
            r["exit_code"] = int(exit_code) if exit_code is not None else None
            r["ended_at"] = ended_at
            r["ended_at_ts"] = ended_at_ts
            r["runtime_seconds"] = max(0, int(ended_at_ts - r.get("started_at_ts", ended_at_ts)))
            r.pop("_proc", None)
            rt = r.get("_reader_thread")
            lf = r.get("_log_fp")
            ev = r.get("_finished_event")
        # adopt() 路径（PTY）：等 reader 把残余输出刷完再关句柄，保证 emit 读到完整 log tail；有孙进程
        # 占住 tty 时 join 超时即返回，不无限等。锁外做（join/close 可能阻塞，不能占着 self._lock）。
        if rt is not None:
            try:
                rt.join(timeout=5.0)
            except Exception:
                pass
        if lf is not None:
            try:
                lf.close()
            except Exception:
                pass
        # 收尾钩子先跑（子 agent 在这里解析 session_id / 结论摘要 / 待答问题），保证这些字段赶得上
        # 同一条 task_finished；再置 finished_event，让 wait_task 拿到的也是定稿快照。
        self._run_finalize_hook(task_id)
        if display_interrupted:
            self.update_task_fields(task_id, {
                "agent_ok": False, "partial": False, "interrupted_for_question": False,
                "execution_status": "interrupted",
                "terminal_error": {"code": "user_interrupted", "message": "Subagent interrupted by user.",
                                   "source": "executor"},
            })
        diagnostics = r.pop("_task_diagnostics", None)
        if diagnostics is not None:
            diagnostics.record_task_result(r, interrupted=r.get("status") == "killed")
        if ev is not None:
            ev.set()
        # 尝试发送；发送失败时记录留在表里（_finished_emitted 未置），下次重连 _reemit_pending_finished 重发。
        self._emit_finished(task_id)
        if forced:
            print(
                f"[bg_task_registry] liveness-audit force-finalized dead task {task_id} "
                f"(exit={exit_code}) —— watcher 未能终态化，审计线程兜底",
                file=sys.stderr,
            )
        return True

    def _watch_proc(self, task_id: str) -> None:
        with self._lock:
            rec = self._tasks.get(task_id)
        if rec is None:
            return
        proc = rec["_proc"]
        exit_code = self._wait_proc_bounded(proc, task_id)
        self._finalize_running_task(task_id, exit_code)

    # ── P2：PID 存活审计（兜住 watcher 漏终态化的僵尸 running 条目）──────────────
    def _liveness_audit_loop(self) -> None:
        # 启动延迟一会儿再首次扫，避开冷启动时与 watcher 抢锁（与 _gc_loop 同款节奏）
        if self._shutdown_event.wait(min(60.0, _LIVENESS_AUDIT_INTERVAL_SECONDS)):
            return
        while not self._shutdown_event.is_set():
            try:
                self._liveness_audit_once()
            except Exception as e:
                print(f"[bg_task_registry] liveness audit error: {e}", file=sys.stderr)
            if self._shutdown_event.wait(_LIVENESS_AUDIT_INTERVAL_SECONDS):
                return

    def _liveness_audit_once(self) -> None:
        """遍历 running 条目，把**进程已死却没终态化**的强制收尾。主判 proc.poll()（跨平台、带退出码），
        辅判 _pid_alive()（proc 句柄缺失/reparent 兜底）。判活的一律不动（含"进程真活着但已被放弃"——
        那不在本审计的 PID 存活语义内）。锁内只取轻量快照，poll/kill 与 finalize 都在锁外做，避免占锁阻塞。"""
        now = time.time()
        candidates: List[tuple] = []  # (tid, proc, pid, kind, heartbeat, started_ts)
        with self._lock:
            for tid, r in self._tasks.items():
                if r.get("status") != "running" or r.get("_finalized") or r.get("_managed_cancel"):
                    continue
                candidates.append((
                    tid, r.get("_proc"), int(r.get("pid") or 0),
                    str(r.get("kind") or ""), _task_output_heartbeat(r),
                    float(r.get("started_at_ts") or now),
                ))
        for tid, proc, pid, kind, heartbeat, started_ts in candidates:
            dead = False
            exit_code: Optional[int] = None
            if proc is not None:
                try:
                    rc = proc.poll()
                except Exception:
                    rc = None
                if rc is not None:
                    dead, exit_code = True, rc
            # proc 缺失、或 poll 恒 None 时的兜底：OS 层 PID 已不存在 → 判死（exit 未知）
            if not dead and (proc is None or pid > 0) and not _pid_alive(pid):
                dead, exit_code = True, None
            if dead:
                self._finalize_running_task(tid, exit_code, forced=True)
                continue
            # ── 卡死看门狗：进程活着但 kind=subagent 的产出心跳长时间冻结 → 疑似卡死 ──
            if not (_SUBAGENT_WATCHDOG_ENABLED and kind == "subagent"):
                continue
            stale = now - heartbeat
            age = now - started_ts
            if stale < _SUBAGENT_OUTPUT_STALL_SECONDS or age < _SUBAGENT_OUTPUT_STALL_SECONDS:
                continue  # 未超阈值，或任务太年轻（给 log 建起来的时间）
            # 安全护栏：在算（本地训练/模型保存/死循环）不自动杀，只节流告警；空闲（API 挂起）才杀。
            active = _proc_tree_cpu_active(pid)
            if active is True:
                # 在算但无产出：可能合法长计算/模型保存，也可能死循环——不自动杀，节流告警交人工判断。
                with self._lock:
                    r = self._tasks.get(tid)
                    _last_warn = float(r.get("_wd_warn_ts") or 0.0) if r is not None else now
                    _should_warn = r is not None and (now - _last_warn) > _WATCHDOG_WARN_INTERVAL_SECONDS
                    if _should_warn:
                        r["_wd_warn_ts"] = now
                if _should_warn:
                    print(
                        f"[bg_task_registry] WATCHDOG subagent {tid} 无产出 {int(stale)}s 但进程树在算 "
                        f"→ 只告警不杀（可能合法长计算/死循环，需人工判断）",
                        file=sys.stderr,
                    )
                continue
            # active in (False, None)：空闲 or 无法确认 → 判卡死，杀进程树 + 终态化 failed
            print(
                f"[bg_task_registry] WATCHDOG killing stalled subagent {tid}: 无产出 {int(stale)}s "
                f"且进程树空闲（cpu_active={active}）—— 疑似 API 挂起/卡死",
                file=sys.stderr,
            )
            with self._lock:
                r = self._tasks.get(tid)
                if r is not None and r.get("status") == "running":
                    r["stall_reason"] = f"watchdog: no output for {int(stale)}s (suspected stall)"
                    r["exit_code"] = None
            try:
                # 复用 stop()：killpg SIGTERM→SIGKILL、置 killed；watcher 随之终态化 + 发 task_finished(killed)
                # → 服务端映射 failed → subagent_done(failed) 卡 + 唤醒 spawner，agent 循环被驱动知道失败。
                self.stop(tid, grace_seconds=3.0)
            except Exception as e:
                print(f"[bg_task_registry] WATCHDOG stop failed {tid}: {e}", file=sys.stderr)

    # ── 查询 ────────────────────────────────────────────────────────────
    def interrupt_agent_process(self, task_id, launch_id, authorized):
        from .running_agent_sessions import InterruptError

        with self._lock:
            rec = self._tasks.get(task_id)
            if (rec is None or rec.get("_display_launch_id") != launch_id
                    or rec.get("status") != "running" or rec.get("_proc") is None
                    or rec.get("_managed_cancel") is not None):
                raise InterruptError("session_not_running")
            proc = rec["_proc"]
            settled, signaled = threading.Event(), threading.Event()
            rec["_display_interrupt"] = (settled, signaled)

        def on_signal():
            signaled.set()
            settled.set()

        def still_authorized():
            if not authorized():
                return False
            with self._lock:
                return self._tasks.get(task_id) is rec and rec.get("status") == "running"

        try:
            interrupt_agent_process(proc, still_authorized, on_signal)
        finally:
            settled.set()

    def running_agent_task(self, task_id: str):
        """Small internal snapshot for the running-session view."""
        with self._lock:
            rec = self._tasks.get(task_id)
            if rec is None or rec.get("kind") != "subagent":
                return None
            launch_id = rec.get("_display_launch_id")
            if not launch_id or rec.get("status") != "running":
                return None
            proc = rec.get("_proc")
            agent, sid = rec.get("subagent_kind"), rec.get("session_id")
        if proc is not None:
            try:
                if proc.poll() is not None:
                    return None
            except OSError:
                return None
        return launch_id, agent, sid, proc is not None

    @staticmethod
    def _project_list_summary(rec: Dict[str, Any]) -> Dict[str, Any]:
        """将单条任务记录投影为有界列表摘要（白名单字段 + 超长字符串有界化）。"""
        row: Dict[str, Any] = {}
        for k, v in rec.items():
            if k.startswith("_") or k not in _LIST_SUMMARY_FIELDS:
                continue
            if k == "command" and isinstance(v, str) and len(v) > _LIST_COMMAND_MAX_CHARS:
                row[k] = v[:_LIST_COMMAND_MAX_CHARS]
                row["command_truncated"] = True
            elif k == "description" and isinstance(v, str) and len(v) > _LIST_DESCRIPTION_MAX_CHARS:
                row[k] = v[:_LIST_DESCRIPTION_MAX_CHARS]
            elif k == "prompt_preview" and isinstance(v, str) and len(v) > _LIST_PROMPT_PREVIEW_MAX_CHARS:
                row[k] = v[:_LIST_PROMPT_PREVIEW_MAX_CHARS]
            elif k == "delivery" and isinstance(v, dict):
                row[k] = {
                    dk: dv
                    for dk, dv in v.items()
                    if isinstance(dk, str) and isinstance(dv, (str, int, float, bool, type(None)))
                }
            else:
                row[k] = v
        return row

    def list_tasks_page(
        self,
        *,
        include_running_only: bool = False,
        limit: Optional[int] = None,
        offset: int = 0,
        max_bytes: Optional[int] = None,
    ) -> Dict[str, Any]:
        """分页/有界返回后台任务摘要列表。

        - include_running_only=True 时默认返回全部 running 任务（确保服务端 pill 对账不误剔），
          每条仍走 _project_list_summary 白名单投影。
        - include_running_only=False 时默认 limit=200（可传 limit/offset 分页），并受单页字节预算约束。
        """
        with self._lock:
            recs = list(self._tasks.values())
        recs.sort(key=lambda r: r.get("started_at_ts", 0), reverse=True)
        if include_running_only:
            filtered = [r for r in recs if r.get("status") == "running"]
        else:
            filtered = recs
        total_count = len(filtered)
        if include_running_only:
            # running_only 用于对账（dead_tasks_from_snapshot），严禁按条数或偏移截断 live 运行集。
            safe_offset = 0
            eff_limit: Optional[int] = None
        else:
            safe_offset = max(0, int(offset or 0))
            if limit is None:
                eff_limit = _LIST_DEFAULT_HISTORY_LIMIT
            else:
                eff_limit = max(1, min(int(limit), _LIST_MAX_LIMIT))
        budget = _LIST_MAX_RESPONSE_BYTES if max_bytes is None else max(1024, int(max_bytes))

        window = filtered[safe_offset:] if eff_limit is None else filtered[safe_offset : safe_offset + eff_limit]
        out: List[Dict[str, Any]] = []
        used_bytes = 2  # []
        byte_truncated = False
        for r in window:
            summary = self._project_list_summary(r)
            item_bytes = len(json.dumps(summary, ensure_ascii=False).encode("utf-8")) + 1
            # 至少保留首条，避免单条合法元数据刚好略超自定义测试预算时返回空页。
            if out and not include_running_only and (used_bytes + item_bytes) > budget:
                byte_truncated = True
                break
            out.append(summary)
            used_bytes += item_bytes
        has_more = (safe_offset + len(out)) < total_count
        return {
            "tasks": out,
            "count": len(out),
            "total_count": total_count,
            "offset": safe_offset,
            "limit": eff_limit,
            "has_more": has_more,
            "truncated": bool(has_more or byte_truncated),
        }

    def list_tasks(
        self,
        *,
        include_running_only: bool = False,
        limit: Optional[int] = None,
        offset: int = 0,
    ) -> List[Dict[str, Any]]:
        return self.list_tasks_page(
            include_running_only=include_running_only,
            limit=limit,
            offset=offset,
        )["tasks"]

    def get_task(self, task_id: str) -> Optional[Dict[str, Any]]:
        with self._lock:
            r = self._tasks.get(task_id)
            if r is None:
                return None
            return {
                k: v
                for k, v in r.items()
                if not k.startswith("_") and k not in _HEAVY_RECORD_FIELDS
            }

    def get_task_detail(self, task_id: str, *, tail_bytes: Optional[int] = None) -> Optional[Dict[str, Any]]:
        """单任务快照 + 实时日志尾部（前端任务详情弹窗用）。running 任务也现场读文件尾。"""
        snap = self.get_task(task_id)
        if snap is None:
            return None
        try:
            nb = int(tail_bytes) if tail_bytes is not None else self._log_tail_bytes
        except (TypeError, ValueError):
            nb = self._log_tail_bytes
        nb = max(256, min(nb, 65536))
        log_path = snap.get("log_path") or ""
        tail = _read_log_tail(log_path, nb) if log_path else {
            "text": "",
            "size": 0,
            "truncated": False,
        }
        # 弹窗只展示末 3 行：在执行端就截断，wire 上不传整段尾部省流量。
        # 前面还有内容时首行用 … 标记（前端共显示最多 4 行）。
        full_text = tail.get("text") or ""
        lines = full_text.rstrip("\n").split("\n") if full_text else []
        more_lines = len(lines) > _DETAIL_TAIL_LINES
        kept = lines[-_DETAIL_TAIL_LINES:]
        snap["log_tail"] = "\n".join(["…", *kept]) if more_lines else "\n".join(kept)
        # truncated：字节窗口截断 或 行数截断，任一即真（前端"仅显示尾部"提示）
        snap["log_tail_truncated"] = bool(tail.get("truncated")) or more_lines
        snap["log_size_bytes"] = int(tail.get("size") or 0)
        return snap

    # ── 等待（同步阻塞，模型显式选择，server 侧有 timeout 兜底）─────────────
    def wait_task(self, task_id: str, timeout_seconds: float = 30.0) -> Dict[str, Any]:
        """等指定任务退出，最多 timeout_seconds 秒。已经退出的立即返回。
        timeout 上限 180s——超过自动 clamp，避免模型瞎传卡死 LLM 回合。"""
        ts = max(0.1, min(float(timeout_seconds or 30.0), _WAIT_TIMEOUT_CAP_SECONDS))
        with self._lock:
            rec = self._tasks.get(task_id)
            if rec is None:
                return {"ok": False, "error": f"task not found: {task_id}", "task_id": task_id}
            current_status = rec.get("status")
            ev = rec.get("_finished_event")
        if current_status != "running" or ev is None:
            return self._wait_result_finished(task_id)
        wait_started = time.time()
        completed = ev.wait(timeout=ts)
        elapsed = time.time() - wait_started
        if completed:
            return self._wait_result_finished(task_id, waited_seconds=elapsed)
        return {
            "ok": True,
            "status": "still_running",
            "task_id": task_id,
            "waited_seconds": int(elapsed),
            "timeout_seconds": int(ts),
        }

    def _wait_result_finished(self, task_id: str, waited_seconds: float = 0.0) -> Dict[str, Any]:
        snap = self.get_task(task_id)
        if snap is None:
            return {"ok": False, "error": f"task not found: {task_id}", "task_id": task_id}
        log_path = snap.get("log_path") or ""
        tail = _read_log_tail(log_path, self._log_tail_bytes) if log_path else {
            "text": "",
            "size": 0,
            "truncated": False,
        }
        return {
            "ok": True,
            "status": "finished",
            "task_id": task_id,
            "final_status": snap.get("status"),
            "exit_code": snap.get("exit_code"),
            "runtime_seconds": snap.get("runtime_seconds"),
            "waited_seconds": int(waited_seconds),
            **self._subagent_fields(snap),
            "log_path": log_path,
            "log_size_bytes": tail.get("size") or 0,
            "log_tail": tail.get("text") or "",
            "log_tail_truncated": bool(tail.get("truncated")),
            "description": snap.get("description", ""),
            "command": snap.get("command", ""),
        }

    # ── 停止单任务 ──────────────────────────────────────────────────────
    def stop(self, task_id: str, *, grace_seconds: float = 3.0) -> Dict[str, Any]:
        with self._lock:
            rec = self._tasks.get(task_id)
        if rec is None:
            return {"ok": False, "error": f"task not found: {task_id}"}
        if rec.get("status") != "running":
            return {
                "ok": True,
                "already_stopped": True,
                "status": rec.get("status"),
                "exit_code": rec.get("exit_code"),
                "task_id": task_id,
            }
        if rec.get("_managed_cancel") is not None:
            try:
                rec["_managed_cancel"]()  # explicit stop only; never used to steer
                return {"ok": True, "task_id": task_id, "status": "interrupt_requested"}
            except Exception as exc:
                return {"ok": False, "task_id": task_id, "error": str(exc)}
        proc: Optional[subprocess.Popen] = rec.get("_proc")
        if proc is None:
            return {"ok": False, "error": f"task {task_id} has no live process handle"}

        with self._lock:
            r = self._tasks.get(task_id)
            if r is not None and r.get("status") == "running":
                r["status"] = "killing"

        try:
            if _IS_WINDOWS:
                try:
                    subprocess.run(
                        ["taskkill", "/F", "/T", "/PID", str(proc.pid)],
                        capture_output=True,
                        timeout=max(1.0, grace_seconds),
                    )
                except Exception:
                    proc.terminate()
            else:
                try:
                    _signal_task_group(proc.pid, signal.SIGTERM)
                except ProcessLookupError:
                    pass

            deadline = time.time() + grace_seconds
            while time.time() < deadline:
                if proc.poll() is not None:
                    break
                time.sleep(0.1)

            if proc.poll() is None and not _IS_WINDOWS:
                try:
                    _signal_task_group(proc.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                time.sleep(0.2)
        except Exception as e:
            with self._lock:
                r = self._tasks.get(task_id)
                if r is not None and r.get("status") == "killing":
                    r["status"] = "running"
            return {"ok": False, "error": f"stop failed: {e}", "task_id": task_id}

        with self._lock:
            r = self._tasks.get(task_id)
            if r is not None and r.get("status") in ("running", "killing"):
                r["status"] = "killed"

        return {
            "ok": True,
            "task_id": task_id,
            "status": "killed",
            "pid": rec.get("pid"),
        }

    # ── 进程退出钩子 ────────────────────────────────────────────────────
    def shutdown(self, grace_seconds: float = _SHUTDOWN_GRACE_SECONDS_DEFAULT) -> None:
        """主动停止所有 running 任务并停 GC 线程。runtime_service / atexit 调用。"""
        with self._lock:
            running_tids = [
                tid for tid, r in self._tasks.items() if r.get("status") == "running"
            ]
        if running_tids:
            print(
                f"[bg_task_registry] shutdown: killing {len(running_tids)} running bg task(s)",
                file=sys.stderr,
            )
        for tid in running_tids:
            try:
                self.stop(tid, grace_seconds=grace_seconds)
            except Exception as e:
                print(f"[bg_task_registry] shutdown stop {tid} failed: {e}", file=sys.stderr)
        self._shutdown_event.set()

    def _atexit_shutdown(self) -> None:
        # atexit 时不依赖 sender，能杀就杀
        try:
            self.shutdown(grace_seconds=_SHUTDOWN_GRACE_SECONDS_DEFAULT)
        except Exception:
            pass

    # ── GC ─────────────────────────────────────────────────────────────
    def _gc_loop(self) -> None:
        # 启动延迟一会儿再首次扫，避免冷启动时和 watcher 抢锁
        if self._shutdown_event.wait(min(60.0, self._gc_interval)):
            return
        while not self._shutdown_event.is_set():
            try:
                self._gc_once()
            except Exception as e:
                print(f"[bg_task_registry] gc error: {e}", file=sys.stderr)
            if self._shutdown_event.wait(self._gc_interval):
                return

    def _gc_once(self) -> None:
        cutoff = time.time() - self._retention_seconds
        evict: List[tuple] = []
        with self._lock:
            now = time.monotonic()
            for tid, (deadline, _) in list(self._pending_conv_keys.items()):
                if deadline <= now:
                    self._pending_conv_keys.pop(tid, None)
            for tid, r in list(self._tasks.items()):
                if r.get("status") == "running":
                    continue
                ended_at_ts = r.get("ended_at_ts")
                if ended_at_ts is None:
                    # 没记录 ended_at_ts 的（旧路径），按启动时间老化
                    ended_at_ts = r.get("started_at_ts") or 0
                if ended_at_ts < cutoff:
                    evict.append((tid, r.get("log_path")))
            for tid, _ in evict:
                self._tasks.pop(tid, None)
        for tid, log_path in evict:
            if not log_path:
                continue
            try:
                os.unlink(log_path)
            except FileNotFoundError:
                pass
            except OSError as e:
                print(
                    f"[bg_task_registry] gc unlink {log_path} failed: {e}",
                    file=sys.stderr,
                )
        if evict:
            print(
                f"[bg_task_registry] gc evicted {len(evict)} task record(s) older than {int(self._retention_seconds)}s",
                file=sys.stderr,
            )


_GLOBAL_REGISTRY: Optional[BgTaskRegistry] = None
_GLOBAL_REGISTRY_LOCK = threading.Lock()


def get_registry() -> BgTaskRegistry:
    """模块级单例：执行端整个进程共享一个 BgTaskRegistry。"""
    global _GLOBAL_REGISTRY
    with _GLOBAL_REGISTRY_LOCK:
        if _GLOBAL_REGISTRY is None:
            _GLOBAL_REGISTRY = BgTaskRegistry()
        return _GLOBAL_REGISTRY

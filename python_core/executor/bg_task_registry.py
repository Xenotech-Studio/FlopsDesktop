"""
执行端后台任务注册表与生命周期管理。

设计意图（与 docs 讨论一致）：
- 执行端本机内存维护 task_id → 进程/元数据 映射，是本设备所有后台任务的权威源。
- spawn 立即返回 {task_id, pid, log_path}，进程在独立会话/进程组里继续跑（脱离父进程）。
- stdout/stderr 合并落到本机磁盘文件，模型用 local_read_file 自己读 tail，不进 tool result。
- 进程退出由一个 daemon 线程感知，通过外部注入的 async_event_sender 推 task_finished 给 server。
- kill 走整个 process group：避免只杀掉 leader 进程留下孙进程的常见坑。

注册表在执行端进程内存里。执行端重启即丢失。可接受——
真正的进程也跟着没了，恢复一份"幽灵记录"没有意义。
"""
from __future__ import annotations

import os
import shlex
import signal
import subprocess
import sys
import threading
import time
import uuid
from datetime import datetime
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional

_IS_WINDOWS = sys.platform.startswith("win")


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
    return datetime.now().isoformat(timespec="seconds")


class BgTaskRegistry:
    """进程内后台任务表。线程安全；不持久化。"""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._tasks: Dict[str, Dict[str, Any]] = {}
        # 外部注入：在 WS 已建立时，bg_task_registry 通过它把 task_finished 发给 server
        self._async_event_sender: Optional[Callable[[Dict[str, Any]], None]] = None

    def set_async_event_sender(self, sender: Optional[Callable[[Dict[str, Any]], None]]) -> None:
        with self._lock:
            self._async_event_sender = sender

    def _emit_finished(self, payload: Dict[str, Any]) -> None:
        with self._lock:
            sender = self._async_event_sender
        if sender is None:
            # WS 还没建好：丢掉。下一次 server 看到的就是 task_list 里的 exited 记录。
            return
        try:
            sender(payload)
        except Exception as e:
            # 不要因为发送失败把守护线程搞炸
            print(f"[bg_task_registry] emit task_finished failed: {e}", file=sys.stderr)

    def spawn(
        self,
        *,
        command: str,
        cwd: str,
        env: Optional[Dict[str, str]] = None,
        conversation_id: str = "",
        user_id: str = "",
        device_id: str = "",
        task_id: Optional[str] = None,
        log_dir: Optional[Path] = None,
    ) -> Dict[str, Any]:
        """以脱离父进程的方式启动 command，立刻返回 {task_id, pid, log_path, ...}。

        Unix：start_new_session=True 让子进程成为独立 session leader & process group leader，
        这样杀 pgid 能带走孙进程。stdout/stderr 合并重定向到 log_path。
        Windows：DETACHED_PROCESS + CREATE_NEW_PROCESS_GROUP。
        """
        if not command or not command.strip():
            raise ValueError("command is required for background task")

        tid = (task_id or uuid.uuid4().hex).strip()
        if not tid:
            tid = uuid.uuid4().hex

        ldir = log_dir or default_task_log_dir()
        log_path = ldir / f"{tid}.log"

        # 通过 shell 解释命令（一致于 local_exec_command 的预期：用户写的是 shell 字符串而非 argv）
        if _IS_WINDOWS:
            # PowerShell 走 -Command 单行解释；保持与 local_exec_command 习惯一致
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
            # /bin/sh -c 让用户能写管道、引号等
            shell_argv = ["/bin/sh", "-c", command]
            popen_kwargs = {"start_new_session": True}

        # 打开 log 文件——子进程拥有 fd，父进程可以关掉自己这边
        log_fp = open(log_path, "ab", buffering=0)
        try:
            proc = subprocess.Popen(
                shell_argv,
                cwd=cwd or None,
                env=env if env is not None else None,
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
        # 父进程持有的 fd 关掉；子进程自己保留
        try:
            log_fp.close()
        except Exception:
            pass

        started_at = _now_iso()
        record = {
            "task_id": tid,
            "pid": int(proc.pid),
            "command": command,
            "cwd": cwd,
            "log_path": str(log_path),
            "started_at": started_at,
            "started_at_ts": time.time(),
            "status": "running",
            "exit_code": None,
            "conversation_id": conversation_id,
            "user_id": user_id,
            "device_id": device_id,
            "_proc": proc,  # 不导出给外部，仅 watcher 用
        }
        with self._lock:
            self._tasks[tid] = record

        # 守护线程：等子进程退出 → 更新表 → 发 task_finished
        watcher = threading.Thread(
            target=self._watch_proc,
            args=(tid,),
            name=f"bg-task-watch-{tid[:8]}",
            daemon=True,
        )
        watcher.start()

        return {
            "task_id": tid,
            "pid": int(proc.pid),
            "log_path": str(log_path),
            "command": command,
            "cwd": cwd,
            "started_at": started_at,
        }

    def _watch_proc(self, task_id: str) -> None:
        with self._lock:
            rec = self._tasks.get(task_id)
        if rec is None:
            return
        proc: subprocess.Popen = rec["_proc"]
        try:
            exit_code = proc.wait()
        except Exception as e:
            exit_code = -1
            print(f"[bg_task_registry] wait failed for {task_id}: {e}", file=sys.stderr)

        ended_at = _now_iso()
        runtime_seconds = max(0, int(time.time() - rec.get("started_at_ts", time.time())))
        with self._lock:
            r = self._tasks.get(task_id)
            if r is not None:
                prev_status = r.get("status")
                # stop() 路径下 prev_status 可能是 killing（信号已发但 stop 还没把状态落到 killed）
                # 或 killed（stop 已经走完）。两种都视为人为中止。
                if prev_status in ("killing", "killed"):
                    final_status = "killed"
                else:
                    final_status = "exited"
                r["status"] = final_status
                r["exit_code"] = int(exit_code) if exit_code is not None else None
                r["ended_at"] = ended_at
                r["runtime_seconds"] = runtime_seconds
                r.pop("_proc", None)
                payload_status = final_status
            else:
                payload_status = "exited"

        log_size = 0
        try:
            log_size = os.path.getsize(rec["log_path"])
        except Exception:
            pass

        self._emit_finished(
            {
                "type": "task_finished",
                "task_id": task_id,
                "status": payload_status,
                "exit_code": int(exit_code) if exit_code is not None else None,
                "runtime_seconds": runtime_seconds,
                "log_path": rec["log_path"],
                "log_size_bytes": log_size,
                "command": rec.get("command", ""),
                "cwd": rec.get("cwd", ""),
                "conversation_id": rec.get("conversation_id", ""),
                "user_id": rec.get("user_id", ""),
                "device_id": rec.get("device_id", ""),
                "ended_at": ended_at,
            }
        )

    def list_tasks(self, *, include_running_only: bool = False) -> List[Dict[str, Any]]:
        with self._lock:
            recs = list(self._tasks.values())
        # 按启动时间倒序：最近的在前
        recs.sort(key=lambda r: r.get("started_at_ts", 0), reverse=True)
        out: List[Dict[str, Any]] = []
        for r in recs:
            if include_running_only and r.get("status") != "running":
                continue
            out.append(
                {
                    k: v
                    for k, v in r.items()
                    if not k.startswith("_")
                }
            )
        return out

    def get_task(self, task_id: str) -> Optional[Dict[str, Any]]:
        with self._lock:
            r = self._tasks.get(task_id)
            if r is None:
                return None
            return {k: v for k, v in r.items() if not k.startswith("_")}

    def stop(self, task_id: str, *, grace_seconds: float = 3.0) -> Dict[str, Any]:
        """杀掉整个进程组：先 SIGTERM，等 grace_seconds，仍活就 SIGKILL。"""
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
        proc: Optional[subprocess.Popen] = rec.get("_proc")
        if proc is None:
            return {"ok": False, "error": f"task {task_id} has no live process handle"}

        # 标 killed 以便 watcher 把状态固化为 killed 而不是 exited
        with self._lock:
            r = self._tasks.get(task_id)
            if r is not None and r.get("status") == "running":
                r["status"] = "killing"

        try:
            if _IS_WINDOWS:
                # Windows 没有 process group SIGTERM 概念；用 taskkill /F /T 杀进程树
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
                    pgid = os.getpgid(proc.pid)
                    os.killpg(pgid, signal.SIGTERM)
                except ProcessLookupError:
                    pass

            deadline = time.time() + grace_seconds
            while time.time() < deadline:
                if proc.poll() is not None:
                    break
                time.sleep(0.1)

            if proc.poll() is None and not _IS_WINDOWS:
                try:
                    pgid = os.getpgid(proc.pid)
                    os.killpg(pgid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                time.sleep(0.2)
        except Exception as e:
            with self._lock:
                r = self._tasks.get(task_id)
                if r is not None and r.get("status") == "killing":
                    r["status"] = "running"
            return {"ok": False, "error": f"stop failed: {e}", "task_id": task_id}

        # 把状态显式标为 killed —— watcher 拿到这个状态后会保留它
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


_GLOBAL_REGISTRY: Optional[BgTaskRegistry] = None
_GLOBAL_REGISTRY_LOCK = threading.Lock()


def get_registry() -> BgTaskRegistry:
    """模块级单例：执行端整个进程共享一个 BgTaskRegistry。"""
    global _GLOBAL_REGISTRY
    with _GLOBAL_REGISTRY_LOCK:
        if _GLOBAL_REGISTRY is None:
            _GLOBAL_REGISTRY = BgTaskRegistry()
        return _GLOBAL_REGISTRY

"""Core 生命周期：单实例守卫 / 自报身份 / 锁文件 / SIGTERM 优雅停机。

这些是「多来源 Core 互相清得掉、清得干净」的地基，都是跨进程行为，所以起真的
``python_core/runtime.py`` 子进程来验，不 mock：

* **自报身份**：``/health`` 带 pid/launcher/port —— 停止方靠它认出端口上是谁的 core。
* **单实例守卫**：第二个实例必须在 ``start_executor_presence_loop()`` **之前**退出。
  device_id 存 ``~/.flops-desktop`` 且三种启动方式共用，晚退一步就会有两个 executor
  用同一身份抢远端派发的任务。
* **SIGTERM 清得干净**：后台任务用 ``start_new_session=True`` 起、PTY 用 ``os.setsid()``，
  都不在 core 的进程组里，杀进程组带不走 —— 只有 core 自己的清理路径能收走它们，
  而 SIGTERM 默认行为连 ``atexit`` 都不跑。故 handler 是必需品，不是锦上添花。

每个用例用独立的临时 ``HOME``：SESSION_DIR 是 ``Path.home()/".flops-desktop"``，
改 HOME 就能把锁文件和 session 与本机真实环境隔离（也确保测试不会真的去远端注册 executor）。

跑法（FlopsDesktop 根目录）::

    python3 -m unittest python_core.tests.test_runtime_lifecycle -v
"""

from __future__ import annotations

import json
import os
import signal
import socket
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.request
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
RUNTIME_ENTRY = REPO_ROOT / "python_core" / "runtime.py"

IS_WINDOWS = sys.platform.startswith("win")

# 探本机端口一律绕开 http_proxy：urllib 默认连 127.0.0.1 也走代理。
_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def child_env(home: str, launcher: str) -> dict:
    env = dict(os.environ)
    env["HOME"] = home
    env["USERPROFILE"] = home
    env["FLOPS_CORE_LAUNCHER"] = launcher
    env["PYTHONUNBUFFERED"] = "1"
    for key in ("http_proxy", "https_proxy", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"):
        env.pop(key, None)
    return env


def get_health(port: int, timeout: float = 1.0):
    try:
        with _OPENER.open(f"http://127.0.0.1:{port}/health", timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8") or "{}")
    except Exception:
        return None


def wait_for_health(port: int, timeout: float = 40.0):
    deadline = time.time() + timeout
    while time.time() < deadline:
        payload = get_health(port)
        if payload:
            return payload
        time.sleep(0.2)
    return None


def pid_alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False
    return True


class RuntimeLifecycleTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="flops-core-test-")
        self.home = self._tmp.name
        self.port = free_port()
        self.procs: list[subprocess.Popen] = []

    def tearDown(self) -> None:
        for proc in self.procs:
            if proc.poll() is None:
                try:
                    proc.kill()
                    proc.wait(timeout=10)
                except Exception:
                    pass
        self._tmp.cleanup()

    def start_core(self, launcher: str = "desktop-dev") -> subprocess.Popen:
        proc = subprocess.Popen(
            [sys.executable, str(RUNTIME_ENTRY), "--port", str(self.port)],
            cwd=str(REPO_ROOT),
            env=child_env(self.home, launcher),
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            # core 往 stderr 写中文（"[runtime] 已停止…"）；不指定就走平台默认，
            # Windows 是 cp1252，解码 UTF-8 中文即崩，把 stdout 读成 None。
            encoding="utf-8",
            errors="replace",
            start_new_session=not IS_WINDOWS,
        )
        self.procs.append(proc)
        return proc

    def graceful_shutdown(self, proc: subprocess.Popen) -> None:
        """请 core 优雅停机，让它跑完 run_server 的 finally（释放锁 / 清后台任务）。

        Unix：SIGTERM（Popen.terminate()）走 core 的信号 handler。
        Windows：没有可捕获的 SIGTERM，Popen.terminate() 是 TerminateProcess 硬杀，
        atexit/finally 全不跑；改用产品自身的协作式停机入口 POST /core/runtime/shutdown
        （flops stop 的第一段也是它），run_server 的 finally 会 release_lock 后退出。
        """
        if IS_WINDOWS:
            try:
                req = urllib.request.Request(
                    f"http://127.0.0.1:{self.port}/core/runtime/shutdown",
                    data=b"{}",
                    method="POST",
                    headers={"Content-Type": "application/json"},
                )
                _OPENER.open(req, timeout=5).read()
            except Exception:
                proc.terminate()  # 兜底：连协作式都不通就硬杀
        else:
            proc.terminate()
        proc.wait(timeout=30)

    @property
    def lock_path(self) -> Path:
        return Path(self.home) / ".flops-desktop" / "runtime.pid"

    # ── 身份 ────────────────────────────────────────────────────────────
    def test_health_reports_identity(self) -> None:
        proc = self.start_core("desktop-dev")
        payload = wait_for_health(self.port)
        self.assertIsNotNone(payload, "core 未在超时内就绪")
        self.assertTrue(payload.get("ok"), "/health 必须保持 ok 字段（旧客户端只读这个）")
        self.assertEqual(payload.get("pid"), proc.pid)
        self.assertEqual(payload.get("port"), self.port)
        self.assertEqual(payload.get("launcher"), "desktop-dev")
        self.assertTrue(payload.get("exe"), "应上报解释器/二进制路径")

    def test_lock_file_written_and_removed(self) -> None:
        proc = self.start_core("cli")
        self.assertIsNotNone(wait_for_health(self.port), "core 未在超时内就绪")

        info = json.loads(self.lock_path.read_text(encoding="utf-8"))
        self.assertEqual(info["pid"], proc.pid)
        self.assertEqual(info["port"], self.port)
        self.assertEqual(info["launcher"], "cli")

        self.graceful_shutdown(proc)
        self.assertFalse(self.lock_path.exists(), "优雅退出时必须删掉自己的锁文件")

    # ── 单实例守卫 ──────────────────────────────────────────────────────
    def test_second_instance_refuses_to_start(self) -> None:
        first = self.start_core("desktop-packaged")
        self.assertIsNotNone(wait_for_health(self.port), "第一个 core 未就绪")

        second = subprocess.run(
            [sys.executable, str(RUNTIME_ENTRY), "--port", str(self.port)],
            cwd=str(REPO_ROOT),
            env=child_env(self.home, "cli"),
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=60,
        )
        self.assertEqual(second.returncode, 3, f"重复实例应以 3 退出，实到 stdout：{second.stdout}")
        self.assertIn("本机已有 core", second.stdout)
        # 必须认出占用者是谁 —— UI/CLI 要靠这个告诉用户"关掉的是哪一个"
        self.assertIn(str(first.pid), second.stdout)
        # 关键：不能在退出前碰 executor（否则两个实例用同一 device_id 抢任务）
        self.assertNotIn("Executor will connect", second.stdout)

        self.assertIsNotNone(get_health(self.port), "守卫不得影响在跑的实例")
        info = json.loads(self.lock_path.read_text(encoding="utf-8"))
        self.assertEqual(info["pid"], first.pid, "重复实例不得覆盖锁文件")

    def test_second_instance_starts_after_first_stops(self) -> None:
        first = self.start_core("desktop-dev")
        self.assertIsNotNone(wait_for_health(self.port), "第一个 core 未就绪")
        first.terminate()
        first.wait(timeout=30)

        second = self.start_core("cli")
        payload = wait_for_health(self.port)
        self.assertIsNotNone(payload, "前一个停掉后必须能接管端口（SO_REUSEADDR 不该挡住重启）")
        self.assertEqual(payload.get("pid"), second.pid)
        self.assertEqual(payload.get("launcher"), "cli")

    def test_stale_lock_file_is_ignored(self) -> None:
        lock = self.lock_path
        lock.parent.mkdir(parents=True, exist_ok=True)
        lock.write_text(
            json.dumps({"pid": 999999, "port": self.port, "launcher": "cli"}),
            encoding="utf-8",
        )
        proc = self.start_core("desktop-dev")
        payload = wait_for_health(self.port)
        self.assertIsNotNone(payload, "陈旧锁文件不得挡住启动")
        self.assertEqual(payload.get("pid"), proc.pid)

    # ── 优雅停机 ────────────────────────────────────────────────────────
    @unittest.skipIf(IS_WINDOWS, "SIGTERM 语义仅 Unix")
    def test_sigterm_triggers_graceful_shutdown(self) -> None:
        proc = self.start_core("desktop-dev")
        self.assertIsNotNone(wait_for_health(self.port), "core 未就绪")

        os.kill(proc.pid, signal.SIGTERM)
        proc.wait(timeout=30)

        output = proc.stdout.read() if proc.stdout else ""
        # 没有 handler 时 SIGTERM 直接终止进程，这两行都不会出现，
        # bg_task_registry.shutdown() / terminal shutdown 也就不会跑。
        self.assertIn("收到信号", output)
        self.assertIn("已停止", output)
        self.assertFalse(self.lock_path.exists())
        self.assertIsNone(get_health(self.port), "端口必须真的空出来")

    @unittest.skipIf(IS_WINDOWS, "进程组语义仅 Unix")
    def test_sigterm_reaps_background_task_outside_process_group(self) -> None:
        """后台任务不在 core 进程组里，只有 core 自己的清理路径能收走它。"""
        child = (
            "import sys, threading;"
            f"sys.path.insert(0, {str(REPO_ROOT)!r});"
            "from python_core.executor.bg_task_registry import get_registry;"
            "from python_core.shared.service.server import _install_signal_handlers;"
            "reg = get_registry();"
            "rec = reg.spawn(command='sleep 600', cwd='/tmp', description='probe');"
            "print('BGPID=%s' % rec.get('pid'), flush=True);"
            "stop = threading.Event();"
            "_install_signal_handlers(lambda: (reg.shutdown(grace_seconds=2.0), stop.set()));"
            "print('READY', flush=True);"
            "stop.wait(60)"
        )
        proc = subprocess.Popen(
            [sys.executable, "-c", child],
            cwd=str(REPO_ROOT),
            env=child_env(self.home, "desktop-dev"),
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            start_new_session=True,
        )
        self.procs.append(proc)

        bg_pid = None
        deadline = time.time() + 40
        while time.time() < deadline:
            line = proc.stdout.readline()
            if not line:
                break
            line = line.strip()
            if line.startswith("BGPID="):
                bg_pid = int(line.split("=", 1)[1])
            if line == "READY":
                break
        self.assertIsNotNone(bg_pid, "后台任务没起来")
        self.assertTrue(pid_alive(bg_pid))
        self.assertNotEqual(
            os.getpgid(proc.pid),
            os.getpgid(bg_pid),
            "前提失效：后台任务竟与 core 同进程组（那样杀进程组就够了）",
        )

        os.kill(proc.pid, signal.SIGTERM)
        proc.wait(timeout=40)

        for _ in range(100):
            if not pid_alive(bg_pid):
                break
            time.sleep(0.1)
        if pid_alive(bg_pid):
            os.kill(bg_pid, signal.SIGKILL)
            self.fail(f"后台任务 {bg_pid} 在 core 退出后仍存活（孤儿）")


if __name__ == "__main__":
    unittest.main()

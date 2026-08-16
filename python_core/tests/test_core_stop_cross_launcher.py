"""跨启动来源互相清得掉：CLI 停 Desktop 起的 Core，反之亦然。

这是本次修复的验收点。以前两端各走各的：Desktop 只会协作式 HTTP 自杀（关不掉就
放弃），CLI 只会按端口单发 SIGTERM（core 没有 handler，后台任务和 PTY 变孤儿）。
现在两端统一成「定位 → 协作 → 强杀」，且都能认出对方起的实例。

用真的 ``python_core/runtime.py`` 子进程，用不同的 ``FLOPS_CORE_LAUNCHER`` 模拟
三种启动来源；停止逻辑直接调 CLI 的 ``_stop_local_core``（与桌面端
``main/runtime.js::stopCoreServiceFromUi`` 同一套语义，JS 侧由
``scripts/test-core-process.js`` 覆盖）。

跑法（FlopsDesktop 根目录）::

    python3 -m unittest python_core.tests.test_core_stop_cross_launcher -v
"""

from __future__ import annotations

import importlib.util
import json
import os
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
CLI_PATH = REPO_ROOT / "python_cli" / "flops_cli.py"

IS_WINDOWS = sys.platform.startswith("win")
_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def load_cli_module(port: int, home: str):
    """按测试端口加载 CLI 模块。

    RUNTIME_BASE_URL 是模块级常量，加载后改不动，所以每个用例单独加载一份并把
    常量重绑到测试端口 —— 否则会打到开发者本机真正跑着的 core 上。
    """
    spec = importlib.util.spec_from_file_location(f"flops_cli_test_{port}", CLI_PATH)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    module.RUNTIME_BASE_URL = f"http://127.0.0.1:{port}"
    module.CORE_LOCK_FILE = Path(home) / ".flops-desktop" / "runtime.pid"
    return module


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def health(port: int, timeout: float = 1.0):
    try:
        with _OPENER.open(f"http://127.0.0.1:{port}/health", timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8") or "{}")
    except Exception:
        return None


def wait_for_health(port: int, timeout: float = 40.0):
    deadline = time.time() + timeout
    while time.time() < deadline:
        payload = health(port)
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


@unittest.skipIf(IS_WINDOWS, "进程/信号语义仅 Unix；Windows 侧走 taskkill /T 未在此覆盖")
class CrossLauncherStopTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="flops-cross-")
        self.home = self._tmp.name
        self.port = free_port()
        self.cli = load_cli_module(self.port, self.home)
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

    def start_core(self, launcher: str) -> subprocess.Popen:
        env = dict(os.environ)
        env["HOME"] = self.home
        env["FLOPS_CORE_LAUNCHER"] = launcher
        env["PYTHONUNBUFFERED"] = "1"
        for key in ("http_proxy", "https_proxy", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"):
            env.pop(key, None)
        proc = subprocess.Popen(
            [sys.executable, str(RUNTIME_ENTRY), "--port", str(self.port)],
            cwd=str(REPO_ROOT),
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            start_new_session=True,  # 与 Electron detached / CLI start_new_session 一致
        )
        self.procs.append(proc)
        self.assertIsNotNone(wait_for_health(self.port), f"{launcher} core 未就绪")
        return proc

    def assert_stopped(self, proc: subprocess.Popen) -> None:
        # 用 wait() 而不是 kill(pid,0)：core 是本测试进程的子进程，退出后在被回收前
        # 是僵尸，signal 0 依然成功。
        try:
            proc.wait(timeout=15)
        except subprocess.TimeoutExpired:
            self.fail("core 进程必须真的没了（等待超时）")
        self.assertIsNone(health(self.port), "端口必须空出来")
        lock = Path(self.home) / ".flops-desktop" / "runtime.pid"
        self.assertFalse(lock.exists(), "锁文件必须被清掉，否则挡住下次启动")

    # ── 互相清得掉 ──────────────────────────────────────────────────────
    def test_cli_stops_desktop_dev_core(self) -> None:
        proc = self.start_core("desktop-dev")
        self.assertEqual(self.cli._stop_local_core("stop"), 0)
        self.assert_stopped(proc)

    def test_cli_stops_packaged_core(self) -> None:
        proc = self.start_core("desktop-packaged")
        self.assertEqual(self.cli._stop_local_core("stop"), 0)
        self.assert_stopped(proc)

    def test_cli_stops_cli_started_core(self) -> None:
        proc = self.start_core("cli")
        self.assertEqual(self.cli._stop_local_core("stop"), 0)
        self.assert_stopped(proc)

    def test_stop_is_idempotent(self) -> None:
        proc = self.start_core("desktop-dev")
        self.assertEqual(self.cli._stop_local_core("stop"), 0)
        self.assert_stopped(proc)
        # 再停一次不该报错（用户连点两下 / 脚本重试）
        self.assertEqual(self.cli._stop_local_core("stop"), 0)

    # ── 定位能力 ────────────────────────────────────────────────────────
    def test_resolves_core_by_identity_and_reports_launcher(self) -> None:
        proc = self.start_core("desktop-packaged")
        targets = self.cli._resolve_core_pids(self.port)
        self.assertTrue(targets, "必须能定位到 core")
        self.assertEqual(targets[0]["pid"], proc.pid)
        self.assertIn("桌面端 / 开机启动", self.cli._describe_core(targets[0]))

    def test_resolves_core_by_port_when_identity_missing(self) -> None:
        """旧版 core 不自报 pid、也没有锁文件时，仍须能按端口找到它。"""
        proc = self.start_core("desktop-dev")
        original = self.cli._fetch_core_identity
        self.cli._fetch_core_identity = lambda: {"ok": True}  # 模拟旧版 /health
        self.cli.CORE_LOCK_FILE = Path(self.home) / "nonexistent.pid"
        try:
            targets = self.cli._resolve_core_pids(self.port)
            self.assertTrue(targets, "端口扫兜底必须生效")
            self.assertEqual(targets[0]["pid"], proc.pid)
            self.assertEqual(targets[0]["source"], "port_scan")
        finally:
            self.cli._fetch_core_identity = original

    def test_stop_when_nothing_running_is_success(self) -> None:
        self.assertEqual(self.cli._stop_local_core("stop"), 0)

    # ── 清得干净 ────────────────────────────────────────────────────────
    def test_stop_goes_through_graceful_cleanup_not_bare_kill(self) -> None:
        """CLI 停 core 必须走完 core 自己的清理路径，而不是一刀 SIGKILL。

        这条是「清得干净」的关键：core 的后台任务（start_new_session=True）与 PTY
        （os.setsid()）都不在它进程组里，外部怎么杀都带不走，只有 core 跑完
        stop_executor_presence_loop() 才收得干净。孤儿进程本身的断言在
        test_runtime_lifecycle.test_sigterm_reaps_background_task_outside_process_group。
        """
        proc = self.start_core("desktop-dev")
        self.assertEqual(self.cli._stop_local_core("stop"), 0)
        self.assert_stopped(proc)

        output = proc.stdout.read() if proc.stdout else ""
        self.assertIn(
            "已停止（后台任务与终端会话已清理）",
            output,
            f"core 未走完优雅停机，实际输出：{output[-800:]}",
        )

    def test_force_kill_when_core_ignores_shutdown(self) -> None:
        """core 卡到不响应时必须升级强杀 —— 旧实现到这一步就放弃了（"杀不掉"）。"""
        proc = self.start_core("desktop-dev")

        # 让 core 对协作式关停无动于衷：SIGTERM 屏蔽 + shutdown 端点打不通
        original_shutdown = self.cli._request_core_shutdown
        self.cli._request_core_shutdown = lambda: False
        import signal as _signal

        os.kill(proc.pid, _signal.SIGSTOP)  # 冻住：既不回 HTTP 也处理不了 SIGTERM
        try:
            rc = self.cli._stop_local_core("stop")
        finally:
            self.cli._request_core_shutdown = original_shutdown
            if pid_alive(proc.pid):
                try:
                    os.kill(proc.pid, _signal.SIGCONT)
                except OSError:
                    pass

        self.assertEqual(rc, 0, "卡死的 core 也必须被清掉")
        try:
            proc.wait(timeout=15)
        except subprocess.TimeoutExpired:
            self.fail("卡死的 core 必须被强杀掉")
        self.assertIsNone(health(self.port))


if __name__ == "__main__":
    unittest.main()

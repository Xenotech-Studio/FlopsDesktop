"""``python_cli/flops_cli.py`` 停 core 链路（定位 → 协作式 → 强杀）的测试。

放在 python_core/tests 下只是为了跟其余测试同一个 discover 根；被测对象是 CLI。

CLI 以前是"按端口找 PID 然后 SIGTERM"一步到位，两个问题：

* 不先请 core 优雅停机 —— core 的后台任务（``start_new_session=True``）与 PTY
  （``os.setsid()``）都不在它的进程组里，外部怎么杀都带不走，只有 core 自己的
  ``bg_task_registry.shutdown()`` 能收干净。
* 只认端口这一条线索，且 ``_runtime_healthy()`` 走 urllib 默认代理，设了
  ``http_proxy`` 的机器上恒为 False（连本机 127.0.0.1 也被送去代理）。

这里用假 core 而不是真 core：要精确制造"不理 shutdown 请求""不理 SIGTERM"这些
姿态，真 core 太听话反而测不出强杀那一段。真 core 的生命周期由
``test_runtime_lifecycle.py`` 覆盖。

跑法（FlopsDesktop 根目录）::

    python3 -m unittest python_core.tests.test_cli_core_stop -v
"""

from __future__ import annotations

import json
import os
import socket
import subprocess
import sys
import tempfile
import textwrap
import time
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO_ROOT / "python_cli"))

import flops_cli  # noqa: E402

IS_WINDOWS = sys.platform.startswith("win")


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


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


def process_visible(pid: int) -> bool:
    """``ps`` 里还看不看得到这个 pid（僵尸已被回收则看不到）。

    刻意不用被测代码的 ``_pid_exists``，也不用 ``Popen.returncode``：前者是被测对象
    本身，后者会被被测代码的回收动作污染成 0。
    """
    return (
        subprocess.run(
            ["ps", "-p", str(pid)],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=10,
            check=False,
        ).returncode
        == 0
    )


FAKE_CORE = textwrap.dedent(
    """
    import json, signal, sys, threading
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

    PORT = int(sys.argv[1])
    OBEY_SHUTDOWN = sys.argv[2] == "1"
    OBEY_SIGTERM = sys.argv[3] == "1"
    MARKER = sys.argv[4]

    class H(BaseHTTPRequestHandler):
        def _send(self, payload):
            body = json.dumps(payload).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            if self.path == "/health":
                self._send({"ok": True, "pid": __import__("os").getpid(),
                            "port": PORT, "launcher": "cli", "core_version": "9.9.9"})
                return
            self._send({"ok": True})

        def do_POST(self):
            if self.path.endswith("/runtime/shutdown") and OBEY_SHUTDOWN:
                self._send({"ok": True})
                open(MARKER, "w").write("cooperative")
                threading.Thread(target=srv.shutdown, daemon=True).start()
                return
            self._send({"ok": True})

        def log_message(self, *a):
            pass

    srv = ThreadingHTTPServer(("127.0.0.1", PORT), H)

    def _term(signum, frame):
        if OBEY_SIGTERM:
            open(MARKER, "w").write("sigterm")
            threading.Thread(target=srv.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, _term)
    print("READY", flush=True)
    srv.serve_forever()
    srv.server_close()
    """
)


@unittest.skipIf(IS_WINDOWS, "信号语义仅 Unix")
class CliCoreStopTest(unittest.TestCase):
    def setUp(self) -> None:
        self.port = free_port()
        self._tmp = tempfile.TemporaryDirectory(prefix="flops-cli-test-")
        self.marker = os.path.join(self._tmp.name, "marker")
        self.procs: list[subprocess.Popen] = []
        self._orig_base = flops_cli.RUNTIME_BASE_URL
        self._orig_lock = flops_cli.CORE_LOCK_FILE
        # 指向测试端口：默认 18300 上跑的是本机真 core，别把开发者的 core 停掉
        flops_cli.RUNTIME_BASE_URL = f"http://127.0.0.1:{self.port}"
        flops_cli.CORE_LOCK_FILE = Path(self._tmp.name) / "runtime.pid"

    def tearDown(self) -> None:
        flops_cli.RUNTIME_BASE_URL = self._orig_base
        flops_cli.CORE_LOCK_FILE = self._orig_lock
        for proc in self.procs:
            if proc.poll() is None:
                try:
                    proc.kill()
                    proc.wait(timeout=10)
                except Exception:
                    pass
        self._tmp.cleanup()

    def start_fake_core(self, *, obey_shutdown: bool, obey_sigterm: bool) -> subprocess.Popen:
        proc = subprocess.Popen(
            [
                sys.executable, "-c", FAKE_CORE, str(self.port),
                "1" if obey_shutdown else "0",
                "1" if obey_sigterm else "0",
                self.marker,
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            start_new_session=True,
        )
        self.procs.append(proc)
        deadline = time.time() + 20
        while time.time() < deadline:
            line = proc.stdout.readline()
            if line.strip() == "READY":
                return proc
            if not line:
                break
        self.fail("假 core 没起来")

    # ── 定位 ────────────────────────────────────────────────────────────
    def test_resolves_core_by_health_identity(self) -> None:
        proc = self.start_fake_core(obey_shutdown=True, obey_sigterm=True)
        targets = flops_cli._resolve_core_pids(self.port)
        self.assertTrue(targets, "应能定位到 core")
        self.assertEqual(targets[0]["pid"], proc.pid)
        self.assertEqual(targets[0]["source"], "health", "/health 自报应优先于端口扫")
        self.assertIn("命令行", flops_cli._describe_core(targets[0]))

    def test_resolves_core_by_port_when_health_has_no_pid(self) -> None:
        """旧版 core 只回 {"ok":true}：必须退化到按端口扫，而不是放弃。"""
        proc = self.start_fake_core(obey_shutdown=True, obey_sigterm=True)
        original = flops_cli._fetch_core_identity
        flops_cli._fetch_core_identity = lambda: {"ok": True}
        try:
            targets = flops_cli._resolve_core_pids(self.port)
        finally:
            flops_cli._fetch_core_identity = original
        self.assertTrue(targets)
        self.assertEqual(targets[0]["pid"], proc.pid)
        self.assertEqual(targets[0]["source"], "port_scan")

    def test_reads_lock_file(self) -> None:
        flops_cli.CORE_LOCK_FILE.parent.mkdir(parents=True, exist_ok=True)
        flops_cli.CORE_LOCK_FILE.write_text(
            json.dumps({"pid": os.getpid(), "launcher": "desktop-dev", "core_version": "1.2.3"}),
            encoding="utf-8",
        )
        info = flops_cli._read_core_lock_file()
        self.assertEqual(info["pid"], os.getpid())
        self.assertIn("开发模式", flops_cli._describe_core(info))

        flops_cli.CORE_LOCK_FILE.write_text("{ broken", encoding="utf-8")
        self.assertIsNone(flops_cli._read_core_lock_file())

    # ── 三段式 ──────────────────────────────────────────────────────────
    def test_stop_prefers_cooperative_shutdown(self) -> None:
        proc = self.start_fake_core(obey_shutdown=True, obey_sigterm=True)
        rc = flops_cli._stop_local_core("stop")
        self.assertEqual(rc, 0)
        proc.wait(timeout=20)
        self.assertEqual(
            Path(self.marker).read_text(encoding="utf-8"),
            "cooperative",
            "core 配合时必须走 shutdown API —— 只有它能清掉不在自身进程组里的后台任务/PTY",
        )

    def test_stop_falls_back_to_sigterm(self) -> None:
        """core 不认 shutdown API（旧版/卡住）时，降级到 SIGTERM 而不是放弃。"""
        proc = self.start_fake_core(obey_shutdown=False, obey_sigterm=True)
        rc = flops_cli._stop_local_core("stop")
        self.assertEqual(rc, 0)
        proc.wait(timeout=20)
        self.assertEqual(Path(self.marker).read_text(encoding="utf-8"), "sigterm")

    def test_stop_escalates_to_sigkill(self) -> None:
        """两条优雅路径都不通时必须强杀 —— 这正是旧实现放弃的那一步。

        断言不能用 ``proc.returncode``：被测代码里的 ``_reap_if_child`` 会把这个
        （恰好是本测试进程子进程的）假 core 回收掉，之后 ``Popen.wait()`` 撞
        ChildProcessError，CPython 会把 returncode 兜底成 0，看起来像"正常退出"。
        改用与被测代码无关的 ``ps`` 判据。
        """
        proc = self.start_fake_core(obey_shutdown=False, obey_sigterm=False)
        rc = flops_cli._stop_local_core("stop")
        self.assertEqual(rc, 0)
        self.assertFalse(
            process_visible(proc.pid),
            "赖着不走的 core 必须被强杀（ps 里不该还有这个 pid）",
        )
        self.assertFalse(Path(self.marker).exists(), "既没走 shutdown 也没走 SIGTERM")

    def test_zombie_is_not_mistaken_for_alive(self) -> None:
        """僵尸进程 os.kill(pid,0) 仍然成功 —— 不识别就会把已死的 core 判成没杀掉。

        交互模式下 CLI 亲手 spawn 过 core（Popen 从不 wait），随后 /core restart
        杀掉它就会走到这条路径。
        """
        proc = subprocess.Popen([sys.executable, "-c", "pass"])
        deadline = time.time() + 10
        while time.time() < deadline:
            if flops_cli._pid_is_zombie(proc.pid):
                break
            time.sleep(0.05)
        else:
            proc.wait(timeout=10)
            self.skipTest("没能稳定造出僵尸态（平台回收太快）")
        self.assertFalse(flops_cli._pid_exists(proc.pid), "僵尸必须算作已退出")
        proc.wait(timeout=10)

    def test_stop_is_noop_when_nothing_running(self) -> None:
        self.assertEqual(flops_cli._stop_local_core("stop"), 0, "本来就没在跑应视为成功")


@unittest.skipUnless(IS_WINDOWS, "覆盖 Windows 专属路径：tasklist / netstat / taskkill")
class CliCoreStopWindowsTest(unittest.TestCase):
    """Windows 停 core 路径，Mac/Linux 覆盖不到，且这里恰好踩过一个会崩的坑。

    ``_pid_exists`` 早期在所有平台无脑用 ``os.kill(pid, 0)``。Windows 上 sig=0 是
    ``CTRL_C_EVENT`` 而非"仅探测"：对不存在的 pid 抛 ``OSError``(WinError 87，
    **不是** ``ProcessLookupError``)。于是 taskkill 杀完 core 后的"确认已退出"循环里，
    ``_pid_exists(已死 pid)`` 未捕获抛出，把整条 stop/restart 带崩——正是本用例守的回归点。

    Windows 没有 SIGTERM，三段式在这里退化为：协作式(HTTP shutdown) → taskkill /F /T。
    用真子进程端到端验，端口/锁文件全指向临时目录，不碰 18300 上的真核。
    """

    def setUp(self) -> None:
        self.port = free_port()
        self._tmp = tempfile.TemporaryDirectory(prefix="flops-cli-wintest-")
        self.marker = os.path.join(self._tmp.name, "marker")
        self.procs: list[subprocess.Popen] = []
        self._orig_base = flops_cli.RUNTIME_BASE_URL
        self._orig_lock = flops_cli.CORE_LOCK_FILE
        flops_cli.RUNTIME_BASE_URL = f"http://127.0.0.1:{self.port}"
        flops_cli.CORE_LOCK_FILE = Path(self._tmp.name) / "runtime.pid"

    def tearDown(self) -> None:
        flops_cli.RUNTIME_BASE_URL = self._orig_base
        flops_cli.CORE_LOCK_FILE = self._orig_lock
        for proc in self.procs:
            if proc.poll() is None:
                try:
                    proc.kill()
                    proc.wait(timeout=10)
                except Exception:
                    pass
        self._tmp.cleanup()

    def start_fake_core(self, *, obey_shutdown: bool) -> subprocess.Popen:
        # CREATE_NEW_PROCESS_GROUP：与 CLI 真起 core 时一致（flops_cli._spawn_runtime_subprocess），
        # 也正是让旧 os.kill(pid,0) 会朝其进程组投 Ctrl+C 的那种进程。obey_sigterm 传 0：
        # Windows 上 taskkill /F 触发不了 SIGTERM 处理器，给不给都一样。
        proc = subprocess.Popen(
            [
                sys.executable, "-c", FAKE_CORE, str(self.port),
                "1" if obey_shutdown else "0",
                "0",
                self.marker,
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            creationflags=subprocess.CREATE_NEW_PROCESS_GROUP,
        )
        self.procs.append(proc)
        deadline = time.time() + 20
        while time.time() < deadline:
            line = proc.stdout.readline()
            if line.strip() == "READY":
                return proc
            if not line:
                break
        self.fail("假 core 没起来")

    def test_pid_exists_uses_tasklist_not_os_kill(self) -> None:
        proc = self.start_fake_core(obey_shutdown=True)
        self.assertTrue(flops_cli._pid_exists(proc.pid), "活着的进程必须判为在")
        # 下面这些在旧实现里会抛 OSError(WinError 87)，而不是干净返回 False
        self.assertFalse(flops_cli._pid_exists(999999), "不存在的 pid 必须判为不在且不抛")
        self.assertFalse(flops_cli._pid_exists(0), "非法 pid 直接 False")

    def test_port_scan_finds_listener(self) -> None:
        proc = self.start_fake_core(obey_shutdown=True)
        self.assertIn(
            proc.pid,
            flops_cli._get_listener_pids_on_port(self.port),
            "netstat -ano 必须能从 LISTENING 行解析出监听 pid",
        )

    def test_stop_prefers_cooperative(self) -> None:
        proc = self.start_fake_core(obey_shutdown=True)
        rc = flops_cli._stop_local_core("stop")
        self.assertEqual(rc, 0)
        proc.wait(timeout=20)
        self.assertEqual(
            Path(self.marker).read_text(encoding="utf-8"),
            "cooperative",
            "core 配合时应走 HTTP shutdown，不该动 taskkill",
        )

    def test_stop_escalates_to_taskkill(self) -> None:
        """不理 shutdown 时必须 taskkill /F /T 收尾——且杀完的确认循环不得崩。"""
        proc = self.start_fake_core(obey_shutdown=False)
        rc = flops_cli._stop_local_core("stop")
        self.assertEqual(rc, 0)
        self.assertFalse(flops_cli._pid_exists(proc.pid), "赖着不走的 core 必须被强杀")
        self.assertFalse(Path(self.marker).exists(), "既没 shutdown 也没（Windows 收不到）SIGTERM")

    def test_stop_is_noop_when_nothing_running(self) -> None:
        self.assertEqual(flops_cli._stop_local_core("stop"), 0, "本来就没在跑应视为成功")


if __name__ == "__main__":
    unittest.main()

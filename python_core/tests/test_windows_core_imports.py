"""Cross-platform import isolation and POSIX PTY trampoline regression tests.

Ensures Windows kernel startup (runtime.py -> server.py -> runtime_service.py -> terminal.py)
never triggers POSIX-only stdlib imports (fcntl, termios, pty, tty, etc.), while preserving
full POSIX PTY trampoline behavior on Linux and macOS.
"""

from __future__ import annotations

import base64
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch

_CORE_PARENT = str(Path(__file__).resolve().parents[2])
if _CORE_PARENT not in sys.path:
    sys.path.insert(0, _CORE_PARENT)

_IS_POSIX = os.name == "posix"


class TestWindowsCoreImportIsolation(unittest.TestCase):
    """Verify core kernel startup and terminal module imports without POSIX-only stdlib."""

    def _run_with_posix_blocked(self, code: str) -> subprocess.CompletedProcess[str]:
        preamble = (
            "import importlib.abc, sys\n"
            "POSIX_ONLY = {\n"
            "    'fcntl', 'termios', 'pty', 'tty', 'resource', 'pwd', 'grp', 'posix',\n"
            "    'syslog', 'crypt', 'curses', 'spwd', 'nis', 'readline', 'pipes',\n"
            "}\n"
            "class _BlockPosix(importlib.abc.MetaPathFinder):\n"
            "    def find_spec(self, fullname, path, target=None):\n"
            "        if fullname.split('.')[0] in POSIX_ONLY:\n"
            "            raise ModuleNotFoundError(f\"No module named '{fullname}'\", name=fullname)\n"
            "        return None\n"
            f"sys.path.insert(0, {_CORE_PARENT!r})\n"
            "sys.meta_path.insert(0, _BlockPosix())\n"
        )
        return subprocess.run(
            [sys.executable, "-c", preamble + code],
            capture_output=True,
            text=True,
            timeout=30,
        )

    def test_kernel_startup_import_chain_succeeds_without_posix_stdlib(self):
        code = (
            "import sys\n"
            "import python_core.executor.terminal as term_mod\n"
            "assert 'python_core.executor.pty_exec' not in sys.modules, 'terminal must not eagerly import pty_exec'\n"
            "from python_core.client import srp_client\n"
            "from python_core.shared.service.server import run_server\n"
            "import python_core.shared.service.runtime_service\n"
            "import python_core.shared.service.server as srv_mod\n"
            "import python_core.runtime as rt_mod\n"
            "assert srp_client is not None and callable(run_server)\n"
            "assert callable(srv_mod.parse_args) and callable(srv_mod.run_server)\n"
            "assert callable(rt_mod.parse_args) and callable(rt_mod.run_server)\n"
            "assert 'python_core.executor.pty_exec' not in sys.modules\n"
            "print('IMPORT_CHAIN_OK')\n"
        )
        res = self._run_with_posix_blocked(code)
        self.assertEqual(res.returncode, 0, f"stdout={res.stdout}\nstderr={res.stderr}")
        self.assertIn("IMPORT_CHAIN_OK", res.stdout)

    def test_windows_terminal_reactivation_unverified_ps_requires_dir_selection_and_osc_restores(self):
        """Verify Windows reactivation semantics under POSIX-blocked imports:
        1) Stock PowerShell without OSC marks unverified_win_ps after command submission,
           preserves that status across exit/shutdown, blocks silent auto-reactivation with
           code='cwd_required' (cwd_status='unverified'), and succeeds once user picks a dir.
        2) PowerShell with local OSC 9;9 updates reliable cwd and auto-reactivates cleanly.
        """
        with tempfile.TemporaryDirectory(prefix="flops_win_react_test_") as td:
            root = Path(td).resolve()
            dir_a = root / "dir_a"
            dir_b = root / "dir_b"
            dir_a.mkdir()
            dir_b.mkdir()
            db_path = root / "terminal_cwd.db"
            code = (
                "import base64, sys, threading, time, types\n"
                "from pathlib import Path\n"
                "from unittest.mock import patch\n"
                "import python_core.executor.terminal as T\n"
                "class _FakeConPTY:\n"
                "    def __init__(self, cwd):\n"
                "        self.pid = 50001\n"
                "        self.cwd = cwd\n"
                "        self._closed = threading.Event()\n"
                "        self.exitstatus = 0\n"
                "    @classmethod\n"
                "    def spawn(cls, argv, cwd, env, cols, rows):\n"
                "        return cls(cwd)\n"
                "    def shell_pid(self):\n"
                "        return 50002\n"
                "    def read(self, n):\n"
                "        self._closed.wait(timeout=5)\n"
                "        raise EOFError()\n"
                "    def write(self, data):\n"
                "        pass\n"
                "    def resize(self, cols, rows):\n"
                "        pass\n"
                "    def interrupt(self):\n"
                "        pass\n"
                "    def close(self, force=False):\n"
                "        self._closed.set()\n"
                "fake_mod = types.ModuleType('python_core.executor.conpty')\n"
                "fake_mod.ConPTY = _FakeConPTY\n"
                "sys.modules['python_core.executor.conpty'] = fake_mod\n"
                "T._IS_WINDOWS = True\n"
                "T._IS_POSIX = False\n"
                f"ws = Path({str(root)!r})\n"
                f"dir_a = str(Path({str(dir_a)!r}))\n"
                f"dir_b = str(Path({str(dir_b)!r}))\n"
                f"db_path = Path({str(db_path)!r})\n"
                "with patch.object(T, '_default_windows_shell_argv', return_value=['powershell.exe', '-NoLogo']):\n"
                "    mgr1 = T.TerminalManager()\n"
                "    sent1 = []\n"
                "    mgr1.configure(default_cwd=str(ws), device_id='win-react-1', path_policy=lambda: (ws, False), state_db_path=db_path)\n"
                "    mgr1.bind_ws_sender(sent1.append)\n"
                "    tid_ps = 'winps1111222233334444'\n"
                "    try:\n"
                "        mgr1.handle_message({'type': 'term_open', 'term_id': tid_ps, 'cwd': dir_a, 'cols': 80, 'rows': 24})\n"
                "        sess = mgr1._get_live(tid_ps)\n"
                "        assert sess is not None and sess.is_windows_powershell\n"
                "        mgr1.handle_message({'type': 'term_input', 'term_id': tid_ps, 'data_b64': base64.b64encode(b'cd dir_b\\r').decode()})\n"
                "        assert sess.cwd_reliable is False and sess.cwd_source == 'unverified_win_ps'\n"
                "    finally:\n"
                "        mgr1.shutdown()\n"
                "        deadline = time.time() + 3.0\n"
                "        while time.time() < deadline and tid_ps in mgr1._sessions:\n"
                "            time.sleep(0.02)\n"
                "        if mgr1._cwd_store:\n"
                "            mgr1._cwd_store.close()\n"
                "    # Restarted Core inspects persisted record: must preserve unverified_win_ps and require explicit dir\n"
                "    mgr2 = T.TerminalManager()\n"
                "    sent2 = []\n"
                "    mgr2.configure(default_cwd=str(ws), device_id='win-react-1', path_policy=lambda: (ws, False), state_db_path=db_path)\n"
                "    mgr2.bind_ws_sender(sent2.append)\n"
                "    try:\n"
                "        rec = mgr2._cwd_store.get(device_id='win-react-1', term_id=tid_ps, owner_scope='owner')\n"
                "        assert rec is not None and rec['cwd_source'] == 'unverified_win_ps' and rec['cwd_reliable'] is False, rec\n"
                "        sent2.clear()\n"
                "        mgr2.handle_message({'type': 'term_open', 'term_id': tid_ps, 'attach_only': True})\n"
                "        assert sent2[-1]['code'] == 'session_gone' and sent2[-1]['cwd_status'] == 'unverified' and sent2[-1]['last_cwd'] == dir_a, sent2\n"
                "        # Reactivation without explicit cwd MUST fail closed with cwd_required (never silently reopen dir_a)\n"
                "        sent2.clear()\n"
                "        tid_re1 = 'winre1111222233334444'\n"
                "        mgr2.handle_message({'type': 'term_open', 'term_id': tid_re1, 'reopen_from': tid_ps, 'require_cwd': True, 'cols': 80, 'rows': 24})\n"
                "        assert sent2[-1]['code'] == 'cwd_required' and sent2[-1]['cwd_status'] == 'unverified' and sent2[-1]['last_cwd'] == dir_a, sent2\n"
                "        assert tid_re1 not in mgr2._sessions\n"
                "        # Reactivation WITH user-selected dir_b succeeds\n"
                "        sent2.clear()\n"
                "        tid_re2 = 'winre2222333344445555'\n"
                "        mgr2.handle_message({'type': 'term_open', 'term_id': tid_re2, 'reopen_from': tid_ps, 'require_cwd': True, 'cwd': dir_b, 'cols': 80, 'rows': 24})\n"
                "        ready = [m for m in sent2 if m.get('type') == 'term_ready' and m.get('term_id') == tid_re2]\n"
                "        assert len(ready) == 1 and ready[0]['cwd'] == dir_b, sent2\n"
                "        # OSC 9;9 on Windows PowerShell updates cwd reliably when not in ssh\n"
                "        sess2 = mgr2._get_live(tid_re2)\n"
                "        with patch.object(T, 'has_ssh_descendant', return_value=False), patch.object(T.os.path, 'isdir', return_value=True):\n"
                "            mgr2._observe_osc_cwd(sess2, b'\\x1b]9;9;\"C:\\\\Work\\\\osc_dir\"\\x07')\n"
                "        assert sess2.cwd == r'C:\\Work\\osc_dir' and sess2.cwd_source == 'osc' and sess2.cwd_reliable is True\n"
                "        assert 'python_core.executor.pty_exec' not in sys.modules\n"
                "    finally:\n"
                "        mgr2.shutdown()\n"
                "        if mgr2._cwd_store:\n"
                "            mgr2._cwd_store.close()\n"
                "print('WINDOWS_REACTIVATION_OK')\n"
            )
            res = self._run_with_posix_blocked(code)
            self.assertEqual(res.returncode, 0, f"stdout={res.stdout}\nstderr={res.stderr}")
            self.assertIn("WINDOWS_REACTIVATION_OK", res.stdout)

    def test_pty_exec_module_importable_without_posix_stdlib_and_main_guards_non_posix(self):
        code = (
            "import os\n"
            "from unittest.mock import patch\n"
            "import python_core.executor.pty_exec as pty_exec\n"
            "env = {'LD_LIBRARY_PATH': '/opt/_internal:/usr/lib', 'LD_LIBRARY_PATH_ORIG': '/usr/lib', '_MEIPASS': '/opt/_internal'}\n"
            "pty_exec.sanitize_frozen_env(env, meipass='/opt/_internal', frozen=True)\n"
            "assert env == {'LD_LIBRARY_PATH': '/usr/lib'}, env\n"
            "with patch.object(pty_exec.os, 'name', 'nt'):\n"
            "    try:\n"
            "        pty_exec.main(['/dev/pts/0', '3', '--', '/bin/sh'])\n"
            "        raise AssertionError('expected RuntimeError on non-POSIX')\n"
            "    except RuntimeError as exc:\n"
            "        assert 'POSIX' in str(exc)\n"
            "print('PTY_EXEC_ISOLATION_OK')\n"
        )
        res = self._run_with_posix_blocked(code)
        self.assertEqual(res.returncode, 0, f"stdout={res.stdout}\nstderr={res.stderr}")
        self.assertIn("PTY_EXEC_ISOLATION_OK", res.stdout)

    def test_runtime_entry_help_and_win32_pty_exec_guard_without_posix_stdlib(self):
        runtime_py = str(Path(_CORE_PARENT) / "python_core" / "runtime.py")
        # 1) Normal kernel entry (__main__ -> server.parse_args() via --help) with POSIX stdlib blocked
        code_help = (
            "import runpy, sys\n"
            f"sys.argv = [{runtime_py!r}, '--help']\n"
            "try:\n"
            f"    runpy.run_path({runtime_py!r}, run_name='__main__')\n"
            "except SystemExit as exc:\n"
            "    assert exc.code == 0, exc.code\n"
            "print('RUNTIME_MAIN_HELP_OK')\n"
        )
        res_help = self._run_with_posix_blocked(code_help)
        self.assertEqual(res_help.returncode, 0, f"stdout={res_help.stdout}\nstderr={res_help.stderr}")
        self.assertIn("RUNTIME_MAIN_HELP_OK", res_help.stdout)

        # 2) --pty-exec on win32 exits cleanly with code 1 without importing fcntl
        code_pty_win = (
            "import runpy, sys\n"
            f"sys.argv = [{runtime_py!r}, '--pty-exec']\n"
            "sys.platform = 'win32'\n"
            "try:\n"
            f"    runpy.run_path({runtime_py!r}, run_name='__main__')\n"
            "    raise AssertionError('expected SystemExit(1)')\n"
            "except SystemExit as exc:\n"
            "    assert exc.code == 1, exc.code\n"
            "print('RUNTIME_WIN32_PTY_GUARD_OK')\n"
        )
        res_win = self._run_with_posix_blocked(code_pty_win)
        self.assertEqual(res_win.returncode, 0, f"stdout={res_win.stdout}\nstderr={res_win.stderr}")
        self.assertIn("RUNTIME_WIN32_PTY_GUARD_OK", res_win.stdout)

    def test_terminal_manager_windows_lifecycle_without_posix_stdlib(self):
        with tempfile.TemporaryDirectory(prefix="flops_win_term_test_") as td:
            ws = str(Path(td).resolve())
            db_path = str(Path(td) / "terminal_cwd.db")
            code = (
                "import base64, sys, threading, time, types\n"
                "from pathlib import Path\n"
                "import python_core.executor.terminal as T\n"
                "class _FakeConPTY:\n"
                "    def __init__(self):\n"
                "        self.pid = 43210\n"
                "        self.written = []\n"
                "        self.resized = []\n"
                "        self.interrupted = 0\n"
                "        self._closed = threading.Event()\n"
                "        self._emitted = False\n"
                "        self.exitstatus = 0\n"
                "    @classmethod\n"
                "    def spawn(cls, argv, cwd, env, cols, rows):\n"
                "        return cls()\n"
                "    def shell_pid(self):\n"
                "        return 43211\n"
                "    def read(self, n):\n"
                "        if not self._emitted:\n"
                "            self._emitted = True\n"
                "            return b'PS C:\\\\> '\n"
                "        self._closed.wait(timeout=5)\n"
                "        raise EOFError()\n"
                "    def write(self, data):\n"
                "        self.written.append(data)\n"
                "    def resize(self, cols, rows):\n"
                "        self.resized.append((cols, rows))\n"
                "    def interrupt(self):\n"
                "        self.interrupted += 1\n"
                "    def close(self, force=False):\n"
                "        self._closed.set()\n"
                "fake_mod = types.ModuleType('python_core.executor.conpty')\n"
                "fake_mod.ConPTY = _FakeConPTY\n"
                "sys.modules['python_core.executor.conpty'] = fake_mod\n"
                "T._IS_WINDOWS = True\n"
                "T._IS_POSIX = False\n"
                "mgr = T.TerminalManager()\n"
                "sent = []\n"
                f"mgr.configure(default_cwd={ws!r}, device_id='win-dev-1', path_policy=lambda: (Path({ws!r}), True), state_db_path=Path({db_path!r}))\n"
                "mgr.bind_ws_sender(sent.append)\n"
                "tid = 'win1111222233334444'\n"
                "try:\n"
                f"    mgr.handle_message({{'type': 'term_open', 'term_id': tid, 'cwd': {ws!r}, 'cols': 90, 'rows': 30}})\n"
                "    assert any(m.get('type') == 'term_ready' and m.get('term_id') == tid for m in sent), sent\n"
                "    sess = mgr._get_live(tid)\n"
                "    assert sess is not None and isinstance(sess.conpty, _FakeConPTY)\n"
                "    mgr.handle_message({'type': 'term_input', 'term_id': tid, 'data_b64': base64.b64encode(b'echo hi\\n').decode()})\n"
                "    assert sess.conpty.written[-1] == b'echo hi\\r', sess.conpty.written\n"
                "    mgr.handle_message({'type': 'term_input', 'term_id': tid, 'data_b64': base64.b64encode(b'\\x03').decode()})\n"
                "    assert sess.conpty.interrupted == 1\n"
                "    mgr.handle_message({'type': 'term_resize', 'term_id': tid, 'cols': 120, 'rows': 40})\n"
                "    assert (120, 40) in sess.conpty.resized\n"
                "    mgr.handle_message({'type': 'term_kill', 'term_id': tid})\n"
                "    deadline = time.time() + 3.0\n"
                "    while time.time() < deadline and tid in mgr._sessions:\n"
                "        time.sleep(0.02)\n"
                "    assert tid not in mgr._sessions\n"
                "    assert 'python_core.executor.pty_exec' not in sys.modules\n"
                "finally:\n"
                "    mgr.shutdown()\n"
                "    if mgr._cwd_store:\n"
                "        mgr._cwd_store.close()\n"
                "print('WINDOWS_TERMINAL_LIFECYCLE_OK')\n"
            )
            res = self._run_with_posix_blocked(code)
            self.assertEqual(res.returncode, 0, f"stdout={res.stdout}\nstderr={res.stderr}")
            self.assertIn("WINDOWS_TERMINAL_LIFECYCLE_OK", res.stdout)


@unittest.skipUnless(_IS_POSIX, "POSIX PTY trampoline regression")
class TestPosixPtyTrampolineCrossPlatform(unittest.TestCase):
    """Run real PTY trampoline verification on both macOS and Linux (no /proc dependency)."""

    def test_pty_exec_standalone_and_runtime_dispatch_acquire_ctty(self):
        import pty
        import select
        from python_core.executor import terminal as T

        probe_code = (
            "import json, os, sys; "
            "fd = os.open('/dev/tty', os.O_RDWR); os.close(fd); "
            "print('POSIX_PROBE=' + json.dumps({"
            "'pid': os.getpid(), 'pgrp': os.getpgrp(), 'sid': os.getsid(0), "
            "'isatty0': os.isatty(0), 'tcgetpgrp0': os.tcgetpgrp(0), "
            "'argv': sys.argv, 'sentinel': os.environ.get('FLOPS_TRAMP_TEST')}), flush=True)"
        )
        trampoline_py = Path(T.__file__).resolve().with_name("pty_exec.py")
        runtime_py = Path(T.__file__).resolve().parents[1] / "runtime.py"

        with tempfile.TemporaryDirectory(prefix="flops_posix_tramp_") as td:
            for mode, prefix in (
                ("standalone", [sys.executable, "-I", str(trampoline_py)]),
                ("runtime_dispatch", [sys.executable, str(runtime_py), "--pty-exec"]),
            ):
                master_fd, slave_fd = pty.openpty()
                slave_path = os.ttyname(slave_fd)
                ready_r, ready_w = os.pipe()
                env = {**os.environ, "FLOPS_TRAMP_TEST": f"ok-{mode}"}
                try:
                    proc = subprocess.Popen(
                        [*prefix, slave_path, str(ready_w), "--", sys.executable, "-c", probe_code, "x1", "x 2"],
                        stdin=subprocess.DEVNULL,
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                        cwd=td,
                        env=env,
                        start_new_session=True,
                        close_fds=True,
                        pass_fds=(ready_w,),
                    )
                    os.close(ready_w)
                    err = os.read(ready_r, 4096)
                    os.close(ready_r)
                    os.close(slave_fd)
                    self.assertEqual(err, b"", f"{mode} trampoline error: {err!r}")

                    buf = bytearray()
                    deadline = time.time() + 5.0
                    while time.time() < deadline:
                        r, _, _ = select.select([master_fd], [], [], 0.1)
                        if not r:
                            if proc.poll() is not None:
                                break
                            continue
                        try:
                            chunk = os.read(master_fd, 4096)
                        except OSError:
                            break
                        if not chunk:
                            break
                        buf.extend(chunk)
                        if b"POSIX_PROBE=" in buf and b"\n" in buf[buf.index(b"POSIX_PROBE=") :]:
                            break
                    proc.wait(timeout=5)
                finally:
                    try:
                        os.close(master_fd)
                    except OSError:
                        pass

                text = buf.decode("utf-8", errors="replace")
                matches = [ln for ln in text.splitlines() if "POSIX_PROBE=" in ln]
                self.assertTrue(matches, f"{mode} missing probe output: {text!r}")
                info = json.loads(matches[-1].split("POSIX_PROBE=", 1)[1].strip())
                self.assertEqual(info["pgrp"], info["pid"], mode)
                self.assertEqual(info["sid"], info["pid"], mode)
                self.assertTrue(info["isatty0"], mode)
                self.assertEqual(info["tcgetpgrp0"], info["pid"], mode)
                self.assertEqual(info["argv"], ["-c", "x1", "x 2"], mode)
                self.assertEqual(info["sentinel"], f"ok-{mode}", mode)

    def test_terminal_manager_spawn_posix_input_resize_and_frozen_env_sanitize(self):
        from python_core.executor import terminal as T

        with tempfile.TemporaryDirectory(prefix="flops_posix_mgr_") as td:
            ws = Path(td).resolve()
            db_path = ws / "terminal_cwd.db"
            mgr = T.TerminalManager()
            sent: list[dict] = []
            mgr.configure(
                default_cwd=str(ws),
                device_id="posix-dev-1",
                path_policy=lambda: (ws, False),
                state_db_path=db_path,
            )
            mgr.bind_ws_sender(sent.append)
            tid = "psx1111222233334444"
            probe_winch = ws / "winch_probe.py"
            probe_winch.write_text(
                "import os, signal, time\n"
                "got = []\n"
                "def _h(*_a):\n"
                "    sz = os.get_terminal_size(0)\n"
                "    got.append((sz.columns, sz.lines))\n"
                "signal.signal(signal.SIGWINCH, _h)\n"
                "fd = os.open('/dev/tty', os.O_RDWR); os.close(fd)\n"
                "print('WINCH_READY', flush=True)\n"
                "end = time.time() + 2.5\n"
                "while time.time() < end and not got:\n"
                "    time.sleep(0.05)\n"
                "sz = os.get_terminal_size(0)\n"
                "print(f'WINCH_RESULT={sz.columns}x{sz.lines}|N={len(got)}', flush=True)\n",
                encoding="utf-8",
            )
            try:
                with patch.object(T, "_default_shell_argv", return_value=["/bin/sh", "-i"]):
                    mgr.handle_message({"type": "term_open", "term_id": tid, "cwd": str(ws), "cols": 80, "rows": 24})
                self.assertTrue(any(m.get("type") == "term_ready" and m.get("term_id") == tid for m in sent), sent)

                cmd = f"{sys.executable} {probe_winch}\n".encode()
                mgr.handle_message({"type": "term_input", "term_id": tid, "data_b64": base64.b64encode(cmd).decode()})
                deadline = time.time() + 4.0
                out = ""
                while time.time() < deadline:
                    out = "\n".join(mgr.read_scrollback(tid, mode="tail", lines=100).get("lines") or [])
                    if "WINCH_READY" in out:
                        break
                    time.sleep(0.05)
                self.assertIn("WINCH_READY", out)

                mgr.handle_message({"type": "term_resize", "term_id": tid, "cols": 111, "rows": 33})
                deadline = time.time() + 4.0
                while time.time() < deadline:
                    out = "\n".join(mgr.read_scrollback(tid, mode="tail", lines=100).get("lines") or [])
                    if "WINCH_RESULT=" in out:
                        break
                    time.sleep(0.05)
                self.assertIn("WINCH_RESULT=111x33|N=1", out)
            finally:
                mgr.handle_message({"type": "term_kill", "term_id": tid})
                mgr.shutdown()
                if mgr._cwd_store:
                    mgr._cwd_store.close()


if __name__ == "__main__":
    unittest.main()

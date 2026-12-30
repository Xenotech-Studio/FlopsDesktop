"""Isolated unit tests for python_core.executor.system_terminal.

Never spawns any real OS terminal window/app: all OS launch calls are mocked.
"""

from __future__ import annotations

import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

_DESKTOP_ROOT = Path(__file__).resolve().parents[2]
if str(_DESKTOP_ROOT) not in sys.path:
    sys.path.insert(0, str(_DESKTOP_ROOT))

from python_core.executor import system_terminal as ST
from python_core.executor.terminal import TerminalManager, _TerminalSession
from python_core.executor.terminal_cwd import make_owner_scope


class TestSystemTerminalAvailability(unittest.TestCase):
    def test_linux_never_advertises_capability(self):
        self.assertFalse(ST._probe_system_terminal_available(platform_name="linux"))

    def test_macos_requires_open_app_and_aqua_session(self):
        with (
            mock.patch.object(ST.os.path, "isfile", return_value=True),
            mock.patch.object(ST.os, "access", return_value=True),
            mock.patch.object(ST, "_macos_terminal_app_exists", return_value=True),
            mock.patch.object(ST, "_macos_aqua_session_active", return_value=True),
        ):
            self.assertTrue(ST._probe_system_terminal_available(platform_name="darwin"))

        with (
            mock.patch.object(ST.os.path, "isfile", return_value=True),
            mock.patch.object(ST.os, "access", return_value=True),
            mock.patch.object(ST, "_macos_terminal_app_exists", return_value=True),
            mock.patch.object(ST, "_macos_aqua_session_active", return_value=False),
        ):
            self.assertFalse(ST._probe_system_terminal_available(platform_name="darwin"))

    def test_windows_requires_interactive_session_and_powershell(self):
        with (
            mock.patch.object(ST, "_windows_interactive_session_active", return_value=True),
            mock.patch.object(ST, "find_windows_powershell", return_value=r"C:\Program Files\PowerShell\7\pwsh.exe"),
        ):
            self.assertTrue(ST._probe_system_terminal_available(platform_name="win32"))

        with (
            mock.patch.object(ST, "_windows_interactive_session_active", return_value=False),
            mock.patch.object(ST, "find_windows_powershell", return_value=r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe"),
        ):
            self.assertFalse(ST._probe_system_terminal_available(platform_name="win32"))

        with (
            mock.patch.object(ST, "_windows_interactive_session_active", return_value=True),
            mock.patch.object(ST, "find_windows_powershell", return_value=None),
        ):
            self.assertFalse(ST._probe_system_terminal_available(platform_name="win32"))


class TestSystemTerminalLaunchers(unittest.TestCase):
    def test_macos_launches_terminal_via_open_bundle_id_no_osascript(self):
        captured = {}

        def fake_run(argv, **kwargs):
            captured["argv"] = argv
            captured["kwargs"] = kwargs
            return SimpleNamespace(returncode=0, stdout="", stderr="")

        res = ST.open_system_terminal("/Users/alice/my repo", platform_name="darwin", run_fn=fake_run)
        self.assertTrue(res["ok"])
        self.assertEqual(res["launcher"], "macos_terminal")
        self.assertTrue(res["new_terminal"])
        self.assertEqual(captured["argv"], ["/usr/bin/open", "-b", "com.apple.Terminal", "/Users/alice/my repo"])
        self.assertIs(captured["kwargs"].get("shell", False), False)

    def test_macos_rejects_unsafe_paths_and_surfaces_open_error(self):
        res_rel = ST.open_system_terminal("relative/dir", platform_name="darwin")
        self.assertFalse(res_rel["ok"])
        self.assertEqual(res_rel["code"], "invalid_cwd")

        res_unc = ST.open_system_terminal("//host/share", platform_name="darwin")
        self.assertFalse(res_unc["ok"])

        res_ctrl = ST.open_system_terminal("/tmp/a\nb", platform_name="darwin")
        self.assertFalse(res_ctrl["ok"])

        for bad_bundle in ("/tmp/evil.terminal", "/tmp/evil.command", "/tmp/EVIL.TERMINAL/"):
            res_bundle = ST.open_system_terminal(bad_bundle, platform_name="darwin")
            self.assertFalse(res_bundle["ok"])
            self.assertEqual(res_bundle["code"], "invalid_cwd")

        def fail_run(argv, **kwargs):
            return SimpleNamespace(returncode=1, stdout="", stderr="LSOpenURLsWithRole() failed")

        res_fail = ST.open_system_terminal("/tmp/ok", platform_name="darwin", run_fn=fail_run)
        self.assertFalse(res_fail["ok"])
        self.assertEqual(res_fail["code"], "launch_failed")
        self.assertIn("LSOpenURLsWithRole", res_fail["error"])

    def test_windows_prefers_windows_terminal_with_powershell(self):
        calls = []

        class FakeProc:
            def wait(self, timeout=None):
                return 0

        def fake_popen(argv, **kwargs):
            calls.append((argv, kwargs))
            return FakeProc()

        which_map = {
            "wt.exe": r"C:\Users\alice\AppData\Local\Microsoft\WindowsApps\wt.exe",
            "pwsh.exe": r"C:\Program Files\PowerShell\7\pwsh.exe",
        }
        res = ST.open_system_terminal(
            r"C:\Users\alice\My Project\\",
            platform_name="win32",
            popen_fn=fake_popen,
            which_fn=lambda name: which_map.get(name),
            exists_fn=lambda _p: False,
            isfile_fn=lambda _p: False,
            environ={"SystemRoot": r"C:\Windows"},
        )
        self.assertTrue(res["ok"])
        self.assertEqual(res["launcher"], "windows_terminal_powershell")
        self.assertEqual(len(calls), 1)
        argv, kwargs = calls[0]
        self.assertEqual(
            argv,
            [
                which_map["wt.exe"],
                "-w",
                "0",
                "new-tab",
                "-d",
                r"C:\Users\alice\My Project",
                "--",
                which_map["pwsh.exe"],
                "-NoLogo",
            ],
        )
        self.assertEqual(kwargs["cwd"], r"C:\Users\alice\My Project")
        self.assertEqual(kwargs["creationflags"] & 0x08000000, 0)  # must NOT set CREATE_NO_WINDOW

    def test_windows_falls_back_to_direct_powershell_when_wt_missing(self):
        calls = []

        def fake_popen(argv, **kwargs):
            calls.append((argv, kwargs))
            return SimpleNamespace()

        res = ST.open_system_terminal(
            r"C:\\",
            platform_name="win32",
            popen_fn=fake_popen,
            which_fn=lambda _name: None,
            exists_fn=lambda _p: False,
            isfile_fn=lambda p: p.lower().endswith("powershell.exe"),
            environ={"SystemRoot": r"C:\Windows", "LOCALAPPDATA": r"C:\Users\alice\AppData\Local"},
        )
        self.assertTrue(res["ok"])
        self.assertEqual(res["launcher"], "windows_powershell")
        self.assertEqual(len(calls), 1)
        argv, kwargs = calls[0]
        self.assertEqual(argv, [r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe", "-NoLogo"])
        self.assertEqual(kwargs["cwd"], "C:\\")
        # Direct PowerShell MUST allocate a new console and leave stdio unbound so it does not EOF-exit.
        self.assertTrue(kwargs["creationflags"] & getattr(subprocess, "CREATE_NEW_CONSOLE", 0x10))
        self.assertIsNone(kwargs["stdin"])
        self.assertIsNone(kwargs["stdout"])
        self.assertIsNone(kwargs["stderr"])

    def test_windows_falls_back_when_wt_alias_fails_or_path_contains_semicolon(self):
        calls = []

        def fake_popen_wt_fail(argv, **kwargs):
            calls.append((argv, kwargs))
            if "wt.exe" in argv[0]:
                raise OSError("App execution alias disabled")
            return SimpleNamespace()

        res = ST.open_system_terminal(
            r"C:\work\proj",
            platform_name="win32",
            popen_fn=fake_popen_wt_fail,
            which_fn=lambda name: r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe" if name == "powershell.exe" else None,
            exists_fn=lambda p: p.endswith("wt.exe"),
            isfile_fn=lambda _p: False,
            environ={"LOCALAPPDATA": r"C:\Users\alice\AppData\Local"},
        )
        self.assertTrue(res["ok"])
        self.assertEqual(res["launcher"], "windows_powershell_fallback")
        self.assertIn("wt_oserror", res["fallback_reason"])
        self.assertEqual(len(calls), 2)

        calls.clear()
        res_semi = ST.open_system_terminal(
            r"C:\work\a;b",
            platform_name="win32",
            popen_fn=lambda argv, **kwargs: calls.append((argv, kwargs)) or SimpleNamespace(),
            which_fn=lambda name: {
                "wt.exe": r"C:\Users\alice\AppData\Local\Microsoft\WindowsApps\wt.exe",
                "pwsh.exe": r"C:\Program Files\PowerShell\7\pwsh.exe",
            }.get(name),
            exists_fn=lambda _p: False,
            isfile_fn=lambda _p: False,
            environ={},
        )
        self.assertTrue(res_semi["ok"])
        self.assertEqual(res_semi["launcher"], "windows_powershell_fallback")
        self.assertEqual(res_semi["fallback_reason"], "semicolon_in_path")
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0][0], [r"C:\Program Files\PowerShell\7\pwsh.exe", "-NoLogo"])
        self.assertEqual(calls[0][1]["cwd"], r"C:\work\a;b")

    def test_windows_rejects_unc_and_device_paths(self):
        for bad in (r"\\server\share\dir", r"\\?\C:\dir", r"\\.\pipe\x", "relative\\dir", "C:\nfoo"):
            res = ST.open_system_terminal(bad, platform_name="win32")
            self.assertFalse(res["ok"], f"expected reject for {bad!r}")
            self.assertEqual(res["code"], "invalid_cwd")


class TestSystemTerminalCwdTrustAndScope(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name).resolve()
        self.ws = self.root / "workspace"
        self.sub = self.ws / "proj"
        self.outside = self.root / "outside"
        self.sub.mkdir(parents=True)
        self.outside.mkdir(parents=True)
        self.db_path = self.root / "terminal_cwd.db"
        self.mgr = TerminalManager()
        self.allow_outside = True
        self.mgr.configure(
            default_cwd=str(self.ws),
            device_id="dev-1",
            path_policy=lambda: (self.ws, self.allow_outside),
            state_db_path=self.db_path,
        )

    def tearDown(self):
        if self.mgr._cwd_store is not None:
            self.mgr._cwd_store.close()
        self._tmp.cleanup()

    def _add_fake_live_session(
        self,
        term_id: str,
        cwd: str,
        *,
        owner_scope: str = "owner",
        cwd_source: str = "proc",
        cwd_reliable: bool = True,
        initial_cwd: str = "",
        submit_seq: int = 0,
        sampled_seq: int = 0,
    ) -> _TerminalSession:
        sess = _TerminalSession(
            term_id=term_id,
            pid=999999,
            master_fd=-1,
            cols=80,
            rows=24,
            cwd=cwd,
            owner_scope=owner_scope,
        )
        sess.initial_cwd = initial_cwd or cwd
        sess.cwd_source = cwd_source
        sess.cwd_reliable = cwd_reliable
        sess.input_submit_seq = submit_seq
        sess.sampled_after_submit_seq = sampled_seq
        self.mgr._sessions[term_id] = sess
        return sess

    def test_live_trusted_session_launches_directly_without_touching_pty(self):
        self._add_fake_live_session("term_live_1111", str(self.sub))
        launched = []
        with (
            mock.patch.object(self.mgr, "_sample_session_cwd", return_value=True),
            mock.patch.object(self.mgr, "_write_bytes", side_effect=AssertionError("must never write to PTY")),
        ):
            res = ST.open_terminal_in_system_app(
                self.mgr,
                term_id="term_live_1111",
                available_fn=lambda: True,
                launch_fn=lambda cwd: launched.append(cwd) or {"ok": True, "launched": True, "cwd": cwd, "new_terminal": True},
                has_ssh_fn=lambda _pid: False,
                has_children_fn=lambda _pid: False,
            )
        self.assertTrue(res["ok"])
        self.assertEqual(launched, [str(self.sub)])
        self.assertEqual(list(self.mgr._sessions.keys()), ["term_live_1111"])

    def test_unverified_win_ps_ssh_deleted_and_foreground_busy_never_silently_fallback(self):
        # 1) Unverified Windows PowerShell without OSC -> cwd_required with initial_cwd hint only
        self._add_fake_live_session(
            "term_winps_1111",
            str(self.sub),
            initial_cwd=str(self.sub),
            cwd_source="unverified_win_ps",
            cwd_reliable=False,
        )
        with mock.patch.object(self.mgr, "_sample_session_cwd", return_value=False):
            r_ps = ST.open_terminal_in_system_app(
                self.mgr,
                term_id="term_winps_1111",
                available_fn=lambda: True,
                launch_fn=lambda _cwd: (_ for _ in ()).throw(AssertionError("must not auto-launch")),
                has_ssh_fn=lambda _pid: False,
                has_children_fn=lambda _pid: False,
            )
        self.assertFalse(r_ps["ok"])
        self.assertEqual(r_ps["code"], "cwd_required")
        self.assertEqual(r_ps["cwd_status"], "unverified")
        self.assertEqual(r_ps["last_cwd"], str(self.sub))

        # 2) Active SSH descendant -> cwd_required (remote_or_nested_session)
        self._add_fake_live_session("term_ssh_1111", str(self.sub))
        with mock.patch.object(self.mgr, "_sample_session_cwd", return_value=True):
            r_ssh = ST.open_terminal_in_system_app(
                self.mgr,
                term_id="term_ssh_1111",
                available_fn=lambda: True,
                launch_fn=lambda _cwd: (_ for _ in ()).throw(AssertionError("must not auto-launch")),
                has_ssh_fn=lambda _pid: True,
                has_children_fn=lambda _pid: False,
            )
        self.assertFalse(r_ssh["ok"])
        self.assertEqual(r_ssh["code"], "cwd_required")
        self.assertEqual(r_ssh["reason"], "remote_or_nested_session")

        # 3) Deleted dir -> cwd_required (invalid)
        self._add_fake_live_session("term_del_1111", str(self.sub / "gone"), cwd_source="deleted")
        with mock.patch.object(self.mgr, "_sample_session_cwd", return_value=True):
            r_del = ST.open_terminal_in_system_app(
                self.mgr,
                term_id="term_del_1111",
                available_fn=lambda: True,
                launch_fn=lambda _cwd: (_ for _ in ()).throw(AssertionError("must not auto-launch")),
                has_ssh_fn=lambda _pid: False,
                has_children_fn=lambda _pid: False,
            )
        self.assertFalse(r_del["ok"])
        self.assertEqual(r_del["code"], "cwd_required")
        self.assertEqual(r_del["cwd_status"], "invalid")

        # 4) Foreground command still executing -> cwd_required (foreground_command_running)
        self._add_fake_live_session("term_busy_1111", str(self.sub), submit_seq=3, sampled_seq=2)
        with mock.patch.object(self.mgr, "_sample_session_cwd", return_value=True):
            r_busy = ST.open_terminal_in_system_app(
                self.mgr,
                term_id="term_busy_1111",
                available_fn=lambda: True,
                launch_fn=lambda _cwd: (_ for _ in ()).throw(AssertionError("must not auto-launch")),
                has_ssh_fn=lambda _pid: False,
                has_children_fn=lambda _pid: True,
            )
        self.assertFalse(r_busy["ok"])
        self.assertEqual(r_busy["code"], "cwd_required")
        self.assertEqual(r_busy["reason"], "foreground_command_running")

    def test_exited_terminal_prefills_valid_history_but_requires_confirmation(self):
        assert self.mgr._cwd_store is not None
        self.mgr._cwd_store.upsert(
            device_id="dev-1",
            term_id="term_exited_ok",
            owner_scope="owner",
            initial_cwd=str(self.ws),
            last_cwd=str(self.sub),
            cwd_source="proc",
            cwd_reliable=True,
        )
        launched = []
        r1 = ST.open_terminal_in_system_app(
            self.mgr,
            term_id="term_exited_ok",
            available_fn=lambda: True,
            launch_fn=lambda cwd: launched.append(cwd) or {"ok": True, "launched": True, "cwd": cwd},
        )
        self.assertFalse(r1["ok"])
        self.assertEqual(r1["code"], "cwd_confirm_required")
        self.assertFalse(r1["alive"])
        self.assertEqual(r1["cwd_status"], "valid")
        self.assertEqual(r1["last_cwd"], str(self.sub))
        self.assertEqual(launched, [])
        self.assertEqual(self.mgr._sessions, {})

        # After explicit user confirmation -> launches new system terminal, still never creates PTY
        r2 = ST.open_terminal_in_system_app(
            self.mgr,
            term_id="term_exited_ok",
            explicit_cwd=str(self.sub),
            available_fn=lambda: True,
            launch_fn=lambda cwd: launched.append(cwd) or {"ok": True, "launched": True, "cwd": cwd},
        )
        self.assertTrue(r2["ok"])
        self.assertEqual(launched, [str(self.sub)])
        self.assertEqual(self.mgr._sessions, {})

    def test_shared_scope_isolation_and_workspace_containment(self):
        # Owner's live session is NOT accessible to shared grantee u2.
        self._add_fake_live_session("term_owner_only", str(self.outside), owner_scope="owner")
        r_denied = ST.open_terminal_in_system_app(
            self.mgr,
            term_id="term_owner_only",
            shared_dispatch=True,
            actor_user_id="u2",
            available_fn=lambda: True,
            launch_fn=lambda _cwd: (_ for _ in ()).throw(AssertionError("must not launch")),
        )
        self.assertFalse(r_denied["ok"])
        self.assertEqual(r_denied["code"], "access_denied")
        self.assertEqual(r_denied.get("last_cwd", ""), "")

        # Grantee u2's own session inside workspace launches cleanly.
        self._add_fake_live_session(
            "term_shared_u2",
            str(self.sub),
            owner_scope=make_owner_scope(shared_dispatch=True, actor_user_id="u2"),
        )
        launched = []
        with mock.patch.object(self.mgr, "_sample_session_cwd", return_value=True):
            r_ok = ST.open_terminal_in_system_app(
                self.mgr,
                term_id="term_shared_u2",
                shared_dispatch=True,
                actor_user_id="u2",
                available_fn=lambda: True,
                launch_fn=lambda cwd: launched.append(cwd) or {"ok": True, "launched": True, "cwd": cwd},
                has_ssh_fn=lambda _pid: False,
                has_children_fn=lambda _pid: False,
            )
        self.assertTrue(r_ok["ok"])
        self.assertEqual(launched, [str(self.sub)])

        # Grantee u2 cannot open outside workspace (even via symlink or explicit_cwd), no oracle!
        escape_link = self.ws / "escape"
        os.symlink(str(self.outside), str(escape_link))
        for bad_cwd in (str(self.outside), str(escape_link), str(self.root / "nonexistent_outside")):
            r_bad = ST.open_terminal_in_system_app(
                self.mgr,
                term_id="term_shared_u2",
                explicit_cwd=bad_cwd,
                shared_dispatch=True,
                actor_user_id="u2",
                available_fn=lambda: True,
                launch_fn=lambda _cwd: (_ for _ in ()).throw(AssertionError("must not launch outside")),
            )
            self.assertFalse(r_bad["ok"])
            self.assertEqual(r_bad["code"], "cwd_required")
            self.assertEqual(r_bad["cwd_status"], "unauthorized")
            self.assertEqual(r_bad["last_cwd"], "")

        # Empty actor_user_id on shared_dispatch must fail closed (never fall into shared:anonymous).
        r_anon = ST.open_terminal_in_system_app(
            self.mgr,
            term_id="term_shared_u2",
            shared_dispatch=True,
            actor_user_id="",
            available_fn=lambda: True,
            launch_fn=lambda _cwd: (_ for _ in ()).throw(AssertionError("must not launch")),
        )
        self.assertFalse(r_anon["ok"])
        self.assertEqual(r_anon["code"], "access_denied")

        # Deleted dir outside workspace under shared_dispatch returns unauthorized (zero existence oracle).
        self._add_fake_live_session(
            "term_shared_del_out",
            str(self.outside / "deleted_dir"),
            owner_scope=make_owner_scope(shared_dispatch=True, actor_user_id="u2"),
            cwd_source="deleted",
        )
        with mock.patch.object(self.mgr, "_sample_session_cwd", return_value=True):
            r_del_out = ST.open_terminal_in_system_app(
                self.mgr,
                term_id="term_shared_del_out",
                shared_dispatch=True,
                actor_user_id="u2",
                available_fn=lambda: True,
                launch_fn=lambda _cwd: (_ for _ in ()).throw(AssertionError("must not launch")),
                has_ssh_fn=lambda _pid: False,
                has_children_fn=lambda _pid: False,
            )
        self.assertFalse(r_del_out["ok"])
        self.assertEqual(r_del_out["code"], "cwd_required")
        self.assertEqual(r_del_out["cwd_status"], "unauthorized")
        self.assertEqual(r_del_out["last_cwd"], "")


if __name__ == "__main__":
    unittest.main()

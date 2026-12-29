"""Unit and real-PTY tests for terminal local cwd tracking, persistence, cross-platform probing, and reactivation."""

from __future__ import annotations

import base64
import os
import socket
import stat
import sys
import tempfile
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

_CORE_PARENT = str(Path(__file__).resolve().parents[2])
if _CORE_PARENT not in sys.path:
    sys.path.insert(0, _CORE_PARENT)

from python_core.executor import terminal as T
from python_core.executor import terminal_cwd as TC

_IS_POSIX = os.name == "posix"
_IS_LINUX = sys.platform.startswith("linux")


class TestOscAndValidators(unittest.TestCase):
    def test_osc7_accepts_local_host_and_rejects_remote_ssh_host(self):
        local_host = socket.gethostname()
        ok_chunk = f"\x1b]7;file://{local_host}/tmp/proj%20a\x07".encode()
        self.assertEqual(TC.extract_osc_cwds(ok_chunk, is_windows=False), ["/tmp/proj a"])

        empty_host = b"\x1b]7;file:///tmp/localdir\x1b\\"
        self.assertEqual(TC.extract_osc_cwds(empty_host, is_windows=False), ["/tmp/localdir"])

        remote_chunk = b"\x1b]7;file://prod-remote-host.internal/var/www\x07"
        self.assertEqual(TC.extract_osc_cwds(remote_chunk, is_windows=False), [])

    def test_osc99_and_osc7_windows_accept_local_drive_and_reject_unc(self):
        c1 = b'\x1b]9;9;"C:\\Users\\dev\\repo"\x07'
        self.assertEqual(TC.extract_osc_cwds(c1, is_windows=True), [r"C:\Users\dev\repo"])

        c2 = b"\x1b]7;file://localhost/D:/Work/app\x07"
        self.assertEqual(TC.extract_osc_cwds(c2, is_windows=True), [r"D:\Work\app"])

        unc1 = b'\x1b]9;9;"\\\\evil-server\\share"\x07'
        self.assertEqual(TC.extract_osc_cwds(unc1, is_windows=True), [])

        unc2 = b"\x1b]7;file://localhost//evil-server/share\x07"
        self.assertEqual(TC.extract_osc_cwds(unc2, is_windows=True), [])

    def test_validate_terminal_cwd_blocks_symlink_escape_and_shared_outside(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            ws = root / "ws"
            outside = root / "outside"
            ws.mkdir()
            outside.mkdir()
            inside = ws / "sub"
            inside.mkdir()
            escape_link = ws / "escape_link"
            os.symlink(str(outside), str(escape_link))

            # Inside workspace: valid for both owner and shared grantee
            self.assertEqual(
                TC.validate_terminal_cwd(str(inside), workspace_root=ws, allow_outside=False, shared_dispatch=False),
                ("valid", str(inside.resolve())),
            )
            self.assertEqual(
                TC.validate_terminal_cwd(str(inside), workspace_root=ws, allow_outside=False, shared_dispatch=True),
                ("valid", str(inside.resolve())),
            )

            # Symlink pointing outside workspace: unauthorized when restricted or shared
            self.assertEqual(
                TC.validate_terminal_cwd(str(escape_link), workspace_root=ws, allow_outside=False, shared_dispatch=False),
                ("unauthorized", ""),
            )
            self.assertEqual(
                TC.validate_terminal_cwd(str(escape_link), workspace_root=ws, allow_outside=True, shared_dispatch=True),
                ("unauthorized", ""),
            )
            # Owner with allow_outside=True may follow into outside
            self.assertEqual(
                TC.validate_terminal_cwd(str(escape_link), workspace_root=ws, allow_outside=True, shared_dispatch=False),
                ("valid", str(outside.resolve())),
            )
            # Non-existent / deleted / UNC -> invalid
            self.assertEqual(
                TC.validate_terminal_cwd(str(ws / "missing"), workspace_root=ws, allow_outside=True),
                ("invalid", ""),
            )
            self.assertEqual(
                TC.validate_terminal_cwd(r"\\evil\share", workspace_root=ws, allow_outside=True),
                ("invalid", ""),
            )
            self.assertEqual(
                TC.validate_terminal_cwd("/tmp/foo (deleted)", workspace_root=ws, allow_outside=True),
                ("invalid", ""),
            )

    def test_validate_terminal_cwd_fail_closed_and_no_existence_oracle(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td).resolve()
            ws = root / "ws"
            outside_existing = root / "outside_secret_exists"
            outside_missing = root / "outside_secret_missing"
            ws.mkdir()
            outside_existing.mkdir()
            link_to_existing = ws / "link_existing"
            link_to_missing = ws / "link_missing"
            os.symlink(str(outside_existing), str(link_to_existing))
            os.symlink(str(outside_missing), str(link_to_missing))

            # workspace_root=None MUST fail closed for restricted owner and for shared_dispatch
            self.assertEqual(
                TC.validate_terminal_cwd(str(outside_existing), workspace_root=None, allow_outside=False, shared_dispatch=False),
                ("unauthorized", ""),
            )
            self.assertEqual(
                TC.validate_terminal_cwd(str(outside_existing), workspace_root=None, allow_outside=True, shared_dispatch=True),
                ("unauthorized", ""),
            )

            # Outside existence oracle check: existing vs non-existing paths and symlinks
            # MUST return identical ("unauthorized", "") with zero leakage!
            for candidate in (outside_existing, outside_missing, link_to_existing, link_to_missing):
                self.assertEqual(
                    TC.validate_terminal_cwd(str(candidate), workspace_root=ws, allow_outside=False, shared_dispatch=False),
                    ("unauthorized", ""),
                    f"Restricted owner oracle leak on {candidate}",
                )
                self.assertEqual(
                    TC.validate_terminal_cwd(str(candidate), workspace_root=ws, allow_outside=True, shared_dispatch=True),
                    ("unauthorized", ""),
                    f"Shared grantee oracle leak on {candidate}",
                )


class TestCrossPlatformProbes(unittest.TestCase):
    def test_linux_probe_marks_deleted(self):
        self.assertEqual(
            TC.probe_process_cwd(123, platform_name="linux", readlink_fn=lambda _p: "/tmp/proj"),
            ("/tmp/proj", "proc"),
        )
        self.assertEqual(
            TC.probe_process_cwd(123, platform_name="linux", readlink_fn=lambda _p: "/tmp/proj (deleted)"),
            ("/tmp/proj", "deleted"),
        )

    def test_macos_probe_uses_psutil(self):
        fake_ps = SimpleNamespace(Process=lambda _pid: SimpleNamespace(cwd=lambda: "/Users/dev/work"))
        self.assertEqual(
            TC.probe_process_cwd(456, platform_name="darwin", psutil_mod=fake_ps),
            ("/Users/dev/work", "proc"),
        )

    def test_windows_probe_distinguishes_cmd_and_powershell(self):
        fake_conpty = SimpleNamespace(shell_pid=lambda: 9001)
        fake_ps_cmd = SimpleNamespace(
            Process=lambda pid: SimpleNamespace(name=lambda: "cmd.exe", cwd=lambda: r"C:\Work\cmd_dir")
        )
        self.assertEqual(
            TC.probe_process_cwd(100, conpty=fake_conpty, platform_name="nt", psutil_mod=fake_ps_cmd),
            (r"C:\Work\cmd_dir", "proc"),
        )

        fake_ps_pwsh = SimpleNamespace(
            Process=lambda pid: SimpleNamespace(name=lambda: "pwsh.exe", cwd=lambda: r"C:\Work\init_dir")
        )
        self.assertEqual(
            TC.probe_process_cwd(100, conpty=fake_conpty, platform_name="nt", psutil_mod=fake_ps_pwsh),
            (r"C:\Work\init_dir", "win_ps_peb"),
        )


class TestTerminalCwdStore(unittest.TestCase):
    def test_persistence_isolation_and_private_permissions(self):
        with tempfile.TemporaryDirectory() as td:
            db_path = Path(td) / "state" / "terminal_cwd.db"
            store = TC.TerminalCwdStore(db_path)
            store.upsert(
                device_id="dev-a",
                term_id="aaaa1111bbbb2222",
                owner_scope="owner",
                initial_cwd="/tmp/a",
                last_cwd="/tmp/b",
                cwd_source="proc",
                cwd_reliable=True,
            )
            store.upsert(
                device_id="dev-a",
                term_id="cccc3333dddd4444",
                owner_scope="shared:user2",
                initial_cwd="/tmp/ws",
                last_cwd="/tmp/ws/sub",
                cwd_source="proc",
                cwd_reliable=True,
            )
            store.close()

            if _IS_POSIX:
                mode = stat.S_IMODE(db_path.stat().st_mode)
                self.assertEqual(mode, 0o600)

            reopened = TC.TerminalCwdStore(db_path)
            try:
                rec = reopened.get(device_id="dev-a", term_id="aaaa1111bbbb2222", owner_scope="owner")
                self.assertIsNotNone(rec)
                self.assertEqual(rec["last_cwd"], "/tmp/b")
                # Cross-device and cross-scope isolation
                self.assertIsNone(reopened.get(device_id="dev-b", term_id="aaaa1111bbbb2222", owner_scope="owner"))
                self.assertIsNone(reopened.get(device_id="dev-a", term_id="aaaa1111bbbb2222", owner_scope="shared:user2"))
                self.assertIsNone(reopened.get(device_id="dev-a", term_id="cccc3333dddd4444", owner_scope="owner"))

                # Composite PK (device_id, owner_scope, term_id): same term_id in different scopes
                # MUST NOT overwrite or delete each other
                reopened.upsert(
                    device_id="dev-a",
                    term_id="aaaa1111bbbb2222",
                    owner_scope="shared:user2",
                    initial_cwd="/tmp/ws",
                    last_cwd="/tmp/ws/g",
                    cwd_source="proc",
                    cwd_reliable=True,
                )
                self.assertEqual(
                    reopened.get(device_id="dev-a", term_id="aaaa1111bbbb2222", owner_scope="owner")["last_cwd"],
                    "/tmp/b",
                )
                reopened.delete(device_id="dev-a", term_id="aaaa1111bbbb2222", owner_scope="shared:user2")
                self.assertIsNone(reopened.get(device_id="dev-a", term_id="aaaa1111bbbb2222", owner_scope="shared:user2"))
                self.assertEqual(
                    reopened.get(device_id="dev-a", term_id="aaaa1111bbbb2222", owner_scope="owner")["last_cwd"],
                    "/tmp/b",
                )
            finally:
                reopened.close()

    def test_store_legacy_migration_and_corrupt_db_quarantine_preserves_files(self):
        import sqlite3

        with tempfile.TemporaryDirectory() as td:
            # 1) Legacy v1 table with PK (device_id, term_id) migrates cleanly without data loss
            legacy_db = Path(td) / "legacy.db"
            conn = sqlite3.connect(str(legacy_db))
            conn.execute(
                """
                CREATE TABLE terminal_cwd (
                    device_id TEXT NOT NULL,
                    term_id TEXT NOT NULL,
                    owner_scope TEXT NOT NULL,
                    initial_cwd TEXT NOT NULL DEFAULT '',
                    last_cwd TEXT NOT NULL DEFAULT '',
                    cwd_source TEXT NOT NULL DEFAULT '',
                    cwd_reliable INTEGER NOT NULL DEFAULT 0,
                    updated_at REAL NOT NULL DEFAULT 0,
                    PRIMARY KEY (device_id, term_id)
                )
                """
            )
            conn.execute(
                "INSERT INTO terminal_cwd VALUES ('d1', 't1', 'owner', '/tmp/init', '/tmp/last', 'proc', 1, ?)",
                (time.time(),),
            )
            conn.commit()
            conn.close()

            migrated = TC.TerminalCwdStore(legacy_db)
            try:
                rec = migrated.get(device_id="d1", term_id="t1", owner_scope="owner")
                self.assertIsNotNone(rec)
                self.assertEqual(rec["last_cwd"], "/tmp/last")
                migrated.upsert(
                    device_id="d1",
                    term_id="t1",
                    owner_scope="shared:u2",
                    initial_cwd="/tmp/ws",
                    last_cwd="/tmp/ws/s",
                    cwd_source="proc",
                    cwd_reliable=True,
                )
                self.assertEqual(migrated.get(device_id="d1", term_id="t1", owner_scope="owner")["last_cwd"], "/tmp/last")
            finally:
                migrated.close()

            # 2) Corrupt DB + sidecars MUST be quarantined (renamed, NEVER deleted) and replaced cleanly
            corrupt_dir = Path(td) / "corrupt_case"
            corrupt_dir.mkdir()
            corrupt_db = corrupt_dir / "terminal_cwd.db"
            corrupt_wal = corrupt_dir / "terminal_cwd.db-wal"
            corrupt_bytes = b"NOT-A-VALID-SQLITE-HEADER-" + os.urandom(64)
            corrupt_wal_bytes = b"CORRUPT-WAL-PAYLOAD"
            corrupt_db.write_bytes(corrupt_bytes)
            corrupt_wal.write_bytes(corrupt_wal_bytes)

            store = TC.TerminalCwdStore(corrupt_db)
            try:
                quarantined = list(corrupt_dir.glob("terminal_cwd.db.corrupt.*"))
                quarantined_wal = list(corrupt_dir.glob("terminal_cwd.db-wal.corrupt.*"))
                self.assertEqual(len(quarantined), 1, "Corrupt DB must be preserved via rename, never deleted")
                self.assertEqual(quarantined[0].read_bytes(), corrupt_bytes)
                self.assertEqual(len(quarantined_wal), 1)
                self.assertEqual(quarantined_wal[0].read_bytes(), corrupt_wal_bytes)

                # New DB works cleanly
                store.upsert(
                    device_id="d1",
                    term_id="fresh111122223333",
                    owner_scope="owner",
                    initial_cwd="/tmp",
                    last_cwd="/tmp",
                    cwd_source="proc",
                    cwd_reliable=True,
                )
                self.assertEqual(
                    store.get(device_id="d1", term_id="fresh111122223333", owner_scope="owner")["last_cwd"],
                    "/tmp",
                )
            finally:
                store.close()


@unittest.skipUnless(_IS_LINUX, "Real Linux PTY cwd integration test")
class TestTerminalManagerRealPtyCwdAndReactivation(unittest.TestCase):
    def setUp(self):
        self.td = tempfile.TemporaryDirectory(prefix="flops_term_cwd_test_")
        self.root = Path(self.td.name).resolve()
        self.ws = self.root / "ws"
        self.dir_a = self.ws / "dir_a"
        self.dir_b = self.ws / "dir_b"
        self.outside = self.root / "outside"
        self.ws.mkdir()
        self.dir_a.mkdir()
        self.dir_b.mkdir()
        self.outside.mkdir()
        self.db_path = self.root / "terminal_cwd.db"
        self.allow_outside = False

    def tearDown(self):
        self.td.cleanup()

    def _new_manager(self) -> tuple[T.TerminalManager, list[dict]]:
        mgr = T.TerminalManager()
        sent: list[dict] = []
        mgr.configure(
            default_cwd=str(self.ws),
            device_id="dev-test-1",
            path_policy=lambda: (self.ws, self.allow_outside),
            state_db_path=self.db_path,
        )
        mgr.bind_ws_sender(sent.append)
        return mgr, sent

    def test_cd_persists_survives_core_restart_and_reactivates_without_restoring_env(self):
        mgr1, sent1 = self._new_manager()
        tid1 = "111122223333444455556666"
        try:
            # First set_sender emits empty term_snapshot
            self.assertEqual(sent1[0], {"type": "term_snapshot", "live_term_ids": []})
            sent1.clear()

            mgr1.handle_message({"type": "term_open", "term_id": tid1, "cwd": str(self.dir_a), "cols": 80, "rows": 24})
            self.assertTrue(any(m.get("type") == "term_ready" and m.get("cwd") == str(self.dir_a) for m in sent1))

            # Set a shell env var and cd to dir_b
            cmd = f"export FLOPS_TEST_EPHEMERAL=old_val; cd {self.dir_b}\n".encode()
            mgr1.handle_message({"type": "term_input", "term_id": tid1, "data_b64": base64.b64encode(cmd).decode()})

            # Wait up to 2.5s for debounced real-time cwd persistence
            deadline = time.time() + 2.5
            while time.time() < deadline:
                rec = mgr1._cwd_store.get(device_id="dev-test-1", term_id=tid1, owner_scope="owner")
                if rec and rec["last_cwd"] == str(self.dir_b):
                    break
                time.sleep(0.05)
            rec = mgr1._cwd_store.get(device_id="dev-test-1", term_id=tid1, owner_scope="owner")
            self.assertIsNotNone(rec)
            self.assertEqual(rec["last_cwd"], str(self.dir_b))
            self.assertEqual(rec["cwd_source"], "proc")

            # Brief disconnect & reconnect (same manager, PTY alive) -> term_snapshot reports tid1 alive
            mgr1.bind_ws_sender(None)
            sent1.clear()
            mgr1.bind_ws_sender(sent1.append)
            self.assertEqual(sent1[0], {"type": "term_snapshot", "live_term_ids": [tid1]})
        finally:
            # Simulate Core crash/restart: shutdown kills PTYs WITHOUT explicit_close deletion
            mgr1.bind_ws_sender(None)
            mgr1.shutdown()
            time.sleep(0.15)
            if mgr1._cwd_store:
                mgr1._cwd_store.close()

        # Brand-new TerminalManager simulating restarted Core
        mgr2, sent2 = self._new_manager()
        tid2 = "aaaa22223333444455556666"
        try:
            self.assertEqual(sent2[0], {"type": "term_snapshot", "live_term_ids": []})
            sent2.clear()

            # Stale attach_only returns session_gone with validated last_cwd == dir_b
            mgr2.handle_message({"type": "term_open", "term_id": tid1, "attach_only": True})
            self.assertEqual(len(sent2), 1)
            self.assertEqual(sent2[0]["code"], "session_gone")
            self.assertEqual(sent2[0]["cwd_status"], "valid")
            self.assertEqual(sent2[0]["last_cwd"], str(self.dir_b))
            sent2.clear()

            # Stale term_input also emits session_gone (not codeless red error)
            mgr2.handle_message({"type": "term_input", "term_id": tid1, "data_b64": base64.b64encode(b"ls\n").decode()})
            self.assertEqual(sent2[0]["code"], "session_gone")
            sent2.clear()

            # Shared grantee cannot read owner's persisted cwd
            mgr2.handle_message(
                {
                    "type": "term_open",
                    "term_id": tid1,
                    "attach_only": True,
                    "shared_dispatch": True,
                    "actor_user_id": "grantee-9",
                }
            )
            self.assertEqual(sent2[0]["code"], "session_gone")
            self.assertEqual(sent2[0]["cwd_status"], "missing")
            self.assertEqual(sent2[0]["last_cwd"], "")
            sent2.clear()

            # Owner reactivates using reopen_from=tid1 -> spawns new shell in dir_b
            mgr2.handle_message(
                {
                    "type": "term_open",
                    "term_id": tid2,
                    "reopen_from": tid1,
                    "require_cwd": True,
                    "cols": 80,
                    "rows": 24,
                }
            )
            ready = [m for m in sent2 if m.get("type") == "term_ready"]
            self.assertEqual(len(ready), 1)
            self.assertEqual(ready[0]["cwd"], str(self.dir_b))

            # Verify new shell's real pwd is dir_b and old env var is NOT restored
            probe_cmd = b"printf 'CHECK_PWD=%s|ENV=%s\\n' \"$PWD\" \"$FLOPS_TEST_EPHEMERAL\"\n"
            mgr2.handle_message({"type": "term_input", "term_id": tid2, "data_b64": base64.b64encode(probe_cmd).decode()})
            expected = f"CHECK_PWD={self.dir_b}|ENV="
            deadline = time.time() + 2.5
            found = False
            while time.time() < deadline:
                snap = mgr2.read_scrollback(tid2, mode="tail", lines=100)
                if any(expected in ln and "old_val" not in ln for ln in snap.get("lines") or []):
                    found = True
                    break
                time.sleep(0.05)
            self.assertTrue(found, f"Expected {expected!r} in new shell output")
        finally:
            mgr2.handle_message({"type": "term_kill", "term_id": tid2})
            time.sleep(0.15)
            # Explicit term_kill removes persisted cwd record
            self.assertIsNone(mgr2._cwd_store.get(device_id="dev-test-1", term_id=tid2, owner_scope="owner"))
            mgr2.shutdown()
            if mgr2._cwd_store:
                mgr2._cwd_store.close()

    def test_deleted_missing_and_unauthorized_cwd_require_explicit_selection_never_fallback(self):
        mgr, sent = self._new_manager()
        try:
            sent.clear()
            # 1) Missing history -> cwd_required(missing), no process spawned
            mgr.handle_message(
                {"type": "term_open", "term_id": "newterm_missing1", "reopen_from": "dead_no_record_1", "require_cwd": True}
            )
            self.assertEqual(sent[-1]["code"], "cwd_required")
            self.assertEqual(sent[-1]["cwd_status"], "missing")
            self.assertEqual(mgr._sessions, {})
            sent.clear()

            # 2) Deleted directory -> cwd_required(invalid), no silent fallback to ~
            ephemeral = self.ws / "ephemeral_gone"
            ephemeral.mkdir()
            mgr._cwd_store.upsert(
                device_id="dev-test-1",
                term_id="dead_deleted_dir1",
                owner_scope="owner",
                initial_cwd=str(ephemeral),
                last_cwd=str(ephemeral),
                cwd_source="proc",
                cwd_reliable=True,
            )
            ephemeral.rmdir()
            mgr.handle_message(
                {"type": "term_open", "term_id": "newterm_deleted1", "reopen_from": "dead_deleted_dir1", "require_cwd": True}
            )
            self.assertEqual(sent[-1]["code"], "cwd_required")
            self.assertEqual(sent[-1]["cwd_status"], "invalid")
            self.assertEqual(sent[-1]["last_cwd"], str(ephemeral))
            self.assertEqual(mgr._sessions, {})
            sent.clear()

            # 3) Unauthorized outside-workspace directory -> cwd_required(unauthorized), no path leak
            mgr._cwd_store.upsert(
                device_id="dev-test-1",
                term_id="dead_unauth_dir1",
                owner_scope="owner",
                initial_cwd=str(self.outside),
                last_cwd=str(self.outside),
                cwd_source="proc",
                cwd_reliable=True,
            )
            mgr.handle_message(
                {"type": "term_open", "term_id": "newterm_unauth1", "reopen_from": "dead_unauth_dir1", "require_cwd": True}
            )
            self.assertEqual(sent[-1]["code"], "cwd_required")
            self.assertEqual(sent[-1]["cwd_status"], "unauthorized")
            self.assertEqual(sent[-1]["last_cwd"], "")
            self.assertEqual(mgr._sessions, {})
            sent.clear()

            # 4) Windows PowerShell unverified record -> cwd_required(unverified)
            mgr._cwd_store.upsert(
                device_id="dev-test-1",
                term_id="dead_win_ps_0001",
                owner_scope="owner",
                initial_cwd=str(self.dir_a),
                last_cwd=str(self.dir_a),
                cwd_source="unverified_win_ps",
                cwd_reliable=False,
            )
            mgr.handle_message(
                {"type": "term_open", "term_id": "newterm_winps_01", "reopen_from": "dead_win_ps_0001", "require_cwd": True}
            )
            self.assertEqual(sent[-1]["code"], "cwd_required")
            self.assertEqual(sent[-1]["cwd_status"], "unverified")
            self.assertEqual(sent[-1]["last_cwd"], str(self.dir_a))
            self.assertEqual(mgr._sessions, {})
        finally:
            mgr.shutdown()
            if mgr._cwd_store:
                mgr._cwd_store.close()

    def test_posix_ignores_osc_and_windows_conpty_blocks_ssh_osc_spoofing(self):
        mgr, _sent = self._new_manager()
        try:
            # 1) POSIX (conpty=None): MUST ignore all stdout OSC to prevent terminal output spoofing
            posix_sess = T._TerminalSession(
                "term_osc_posix01",
                pid=os.getpid(),
                master_fd=-1,
                cols=80,
                rows=24,
                cwd=str(self.dir_a),
                owner_scope="owner",
            )
            local_host = socket.gethostname()
            osc_b = f"\x1b]7;file://{local_host}{self.dir_b}\x07".encode()
            mgr._observe_osc_cwd(posix_sess, osc_b)
            self.assertEqual(posix_sess.cwd, str(self.dir_a))

            # 2) Windows ConPTY (conpty != None): SSH descendant blocks spoofing, local split OSC works
            win_sess = T._TerminalSession(
                "term_osc_win0001",
                pid=os.getpid(),
                master_fd=-1,
                cols=80,
                rows=24,
                cwd=r"C:\Work\dir_a",
                conpty=SimpleNamespace(pid=os.getpid()),
                owner_scope="owner",
            )
            osc_win = b'\x1b]9;9;"C:\\Work\\dir_b"\x07'
            with patch.object(T, "has_ssh_descendant", return_value=True):
                mgr._observe_osc_cwd(win_sess, osc_win)
            self.assertEqual(win_sess.cwd, r"C:\Work\dir_a")

            with patch.object(T, "has_ssh_descendant", return_value=False), patch.object(
                T.os.path, "isdir", return_value=True
            ):
                mgr._observe_osc_cwd(win_sess, osc_win[:10])
                self.assertEqual(win_sess.cwd, r"C:\Work\dir_a")
                mgr._observe_osc_cwd(win_sess, osc_win[10:])
            self.assertEqual(win_sess.cwd, r"C:\Work\dir_b")
            self.assertEqual(win_sess.cwd_source, "osc")
        finally:
            if mgr._cwd_store:
                mgr._cwd_store.close()

    def test_real_pty_osc_injection_deleted_dir_fast_exit_and_cross_scope_blocks(self):
        mgr, sent = self._new_manager()
        tid_osc = "osc11112222333344445555"
        tid_del = "del11112222333344445555"
        tid_fast = "fst11112222333344445555"
        tid_clean = "cln11112222333344445555"
        tid_dup = "dup11112222333344445555"
        try:
            sent.clear()
            # A) Real PTY stdout OSC injection on Linux MUST NOT overwrite /proc cwd
            mgr.handle_message({"type": "term_open", "term_id": tid_osc, "cwd": str(self.dir_a), "cols": 80, "rows": 24})
            local_host = socket.gethostname()
            spoof_cmd = f"printf '\\033]7;file://{local_host}{self.dir_b}\\007\\033]9;9;{self.dir_b}\\007'\n".encode()
            mgr.handle_message({"type": "term_input", "term_id": tid_osc, "data_b64": base64.b64encode(spoof_cmd).decode()})
            time.sleep(0.5)
            rec_osc = mgr._cwd_store.get(device_id="dev-test-1", term_id=tid_osc, owner_scope="owner")
            self.assertEqual(rec_osc["last_cwd"], str(self.dir_a))

            # B) Cross-scope isolation on live session: grantee MUST NOT input/resize/detach/kill/read
            sent.clear()
            mgr.handle_message(
                {
                    "type": "term_input",
                    "term_id": tid_osc,
                    "data_b64": base64.b64encode(b"echo PWNED > pwn.txt\n").decode(),
                    "shared_dispatch": True,
                    "actor_user_id": "attacker-2",
                }
            )
            self.assertEqual(sent[-1]["code"], "access_denied")
            sent.clear()
            mgr.handle_message(
                {
                    "type": "term_kill",
                    "term_id": tid_osc,
                    "shared_dispatch": True,
                    "actor_user_id": "attacker-2",
                }
            )
            self.assertEqual(sent[-1]["code"], "access_denied")
            self.assertIn(tid_osc, mgr._sessions)
            # Agent tool cross-scope isolation
            self.assertFalse(mgr.write_input(tid_osc, "id\n", owner_scope="shared:attacker-2")["ok"])
            self.assertFalse(mgr.read_scrollback(tid_osc, owner_scope="shared:attacker-2")["ok"])
            self.assertFalse(mgr.close_session(tid_osc, owner_scope="shared:attacker-2")["ok"])
            self.assertEqual(len(mgr.list_sessions(owner_scope="shared:attacker-2")), 0)
            self.assertFalse((self.dir_a / "pwn.txt").exists())
            mgr.handle_message({"type": "term_kill", "term_id": tid_osc})
            time.sleep(0.1)

            # C) Deleted working dir: cd dir_b -> cd ephemeral && rmdir ephemeral -> MUST NOT fall back to dir_b
            ephemeral = self.ws / "ephemeral_live_rm"
            ephemeral.mkdir()
            mgr.handle_message({"type": "term_open", "term_id": tid_del, "cwd": str(self.dir_a), "cols": 80, "rows": 24})
            mgr.handle_message(
                {"type": "term_input", "term_id": tid_del, "data_b64": base64.b64encode(f"cd {self.dir_b}\n".encode()).decode()}
            )
            deadline = time.time() + 2.5
            while time.time() < deadline:
                rec = mgr._cwd_store.get(device_id="dev-test-1", term_id=tid_del, owner_scope="owner")
                if rec and rec["last_cwd"] == str(self.dir_b):
                    break
                time.sleep(0.05)
            self.assertEqual(mgr._cwd_store.get(device_id="dev-test-1", term_id=tid_del, owner_scope="owner")["last_cwd"], str(self.dir_b))

            mgr.handle_message(
                {
                    "type": "term_input",
                    "term_id": tid_del,
                    "data_b64": base64.b64encode(f"cd {ephemeral} && rmdir {ephemeral}\n".encode()).decode(),
                }
            )
            deadline = time.time() + 2.5
            while time.time() < deadline:
                rec = mgr._cwd_store.get(device_id="dev-test-1", term_id=tid_del, owner_scope="owner")
                if rec and rec["cwd_source"] == "deleted":
                    break
                time.sleep(0.05)
            rec_del = mgr._cwd_store.get(device_id="dev-test-1", term_id=tid_del, owner_scope="owner")
            self.assertEqual(rec_del["cwd_source"], "deleted")
            info_del = mgr._inspect_reactivation_cwd(tid_del, shared_dispatch=False, actor_user_id="")
            self.assertEqual(info_del["cwd_status"], "invalid")
            mgr.handle_message({"type": "term_kill", "term_id": tid_del})
            time.sleep(0.1)

            # D) Fast `cd dir_b && exit` before post-submit sample -> MUST be unverified, NOT stale dir_a
            mgr.handle_message({"type": "term_open", "term_id": tid_fast, "cwd": str(self.dir_a), "cols": 80, "rows": 24})
            # Delay sampling just enough to guarantee shell exits before post-submit sample runs
            with patch.object(mgr, "_schedule_cwd_sample", lambda _tid: None):
                mgr.handle_message(
                    {
                        "type": "term_input",
                        "term_id": tid_fast,
                        "data_b64": base64.b64encode(f"cd {self.dir_b} && exit\n".encode()).decode(),
                    }
                )
                deadline = time.time() + 2.5
                while time.time() < deadline and tid_fast in mgr._sessions:
                    time.sleep(0.05)
            rec_fast = mgr._cwd_store.get(device_id="dev-test-1", term_id=tid_fast, owner_scope="owner")
            self.assertIsNotNone(rec_fast)
            self.assertEqual(rec_fast["cwd_source"], "unverified_fast_exit")
            self.assertFalse(rec_fast["cwd_reliable"])
            info_fast = mgr._inspect_reactivation_cwd(tid_fast, shared_dispatch=False, actor_user_id="")
            self.assertEqual(info_fast["cwd_status"], "unverified")

            # E) Clean `cd dir_b` (sampled) followed by bare `exit` -> MUST stay valid at dir_b
            mgr.handle_message({"type": "term_open", "term_id": tid_clean, "cwd": str(self.dir_a), "cols": 80, "rows": 24})
            mgr.handle_message(
                {"type": "term_input", "term_id": tid_clean, "data_b64": base64.b64encode(f"cd {self.dir_b}\n".encode()).decode()}
            )
            deadline = time.time() + 2.5
            while time.time() < deadline:
                rec = mgr._cwd_store.get(device_id="dev-test-1", term_id=tid_clean, owner_scope="owner")
                if rec and rec["last_cwd"] == str(self.dir_b):
                    break
                time.sleep(0.05)
            mgr.handle_message(
                {"type": "term_input", "term_id": tid_clean, "data_b64": base64.b64encode(b"exit\n").decode()}
            )
            deadline = time.time() + 2.5
            while time.time() < deadline and tid_clean in mgr._sessions:
                time.sleep(0.05)
            info_clean = mgr._inspect_reactivation_cwd(tid_clean, shared_dispatch=False, actor_user_id="")
            self.assertEqual((info_clean["cwd_status"], info_clean["last_cwd"]), ("valid", str(self.dir_b)))

            # F) Concurrent duplicate term_open -> both callers get term_ready, only 1 PTY spawned
            import threading

            sent.clear()
            t1 = threading.Thread(
                target=mgr.handle_message,
                args=({"type": "term_open", "term_id": tid_dup, "cwd": str(self.dir_a), "cols": 80, "rows": 24},),
            )
            t2 = threading.Thread(
                target=mgr.handle_message,
                args=({"type": "term_open", "term_id": tid_dup, "cwd": str(self.dir_a), "cols": 80, "rows": 24},),
            )
            t1.start()
            t2.start()
            t1.join(timeout=5)
            t2.join(timeout=5)
            ready_dup = [m for m in sent if m.get("type") == "term_ready" and m.get("term_id") == tid_dup]
            self.assertEqual(len(ready_dup), 2, "Both concurrent opens must receive term_ready (no silent drop)")
            mgr.handle_message({"type": "term_kill", "term_id": tid_dup})
        finally:
            mgr.shutdown()
            if mgr._cwd_store:
                mgr._cwd_store.close()

    def test_regular_term_open_fails_closed_when_workspace_root_unconfigured(self):
        mgr = T.TerminalManager()
        sent: list[dict] = []
        mgr.configure(
            default_cwd=str(self.ws),
            device_id="dev-unconf-1",
            path_policy=lambda: (None, False),
            state_db_path=self.db_path,
        )
        mgr.bind_ws_sender(sent.append)
        try:
            sent.clear()
            mgr.handle_message({"type": "term_open", "term_id": "unconf111122223333", "cwd": str(self.ws), "cols": 80, "rows": 24})
            self.assertEqual(sent[-1]["code"], "cwd_required")
            self.assertEqual(sent[-1]["cwd_status"], "unauthorized")
            self.assertEqual(mgr._sessions, {})
        finally:
            mgr.shutdown()
            if mgr._cwd_store:
                mgr._cwd_store.close()

    @staticmethod
    def _read_proc_stat(pid: int) -> dict:
        raw = Path(f"/proc/{pid}/stat").read_text(encoding="utf-8", errors="replace")
        rest = raw[raw.rfind(")") + 2 :].split()
        return {
            "pid": pid,
            "pgrp": int(rest[2]),
            "session": int(rest[3]),
            "tty_nr": int(rest[4]),
            "tpgid": int(rest[5]),
        }

    def _wait_scrollback(self, mgr: T.TerminalManager, tid: str, needle: str, timeout: float = 3.5) -> str:
        deadline = time.time() + timeout
        last = ""
        while time.time() < deadline:
            snap = mgr.read_scrollback(tid, mode="tail", lines=200)
            last = "\n".join(snap.get("lines") or [])
            if needle in last:
                return last
            time.sleep(0.05)
        return last

    def test_posix_pty_trampoline_raw_ctty_and_frozen_dispatch_entry(self):
        """Verify pty_exec trampoline establishes a real ctty WITHOUT bash self-rescue,
        preserves argv/env cleanly, leaks zero FDs, and works via runtime.py --pty-exec."""
        import json
        import pty
        import select
        import subprocess

        probe_code = (
            "import json, os, sys; "
            "raw = open(f'/proc/{os.getpid()}/stat').read(); "
            "rest = raw[raw.rfind(')') + 2:].split(); "
            "fd = os.open('/dev/tty', os.O_RDWR); os.close(fd); "
            "fds = {};\n"
            "for n in sorted(os.listdir(f'/proc/{os.getpid()}/fd')):\n"
            "    try: fds[n] = os.readlink(f'/proc/{os.getpid()}/fd/{n}')\n"
            "    except OSError: pass\n"
            "print('RAW_PROBE=' + json.dumps({"
            "'pid': os.getpid(), 'pgrp': int(rest[2]), 'sid': int(rest[3]), "
            "'tty_nr': int(rest[4]), 'tpgid': int(rest[5]), "
            "'tcgetpgrp0': os.tcgetpgrp(0), 'dev_tty_ok': True, "
            "'argv': sys.argv, 'user_env': os.environ.get('FLOPS_USER_SENTINEL'), "
            "'fds': fds}), flush=True)"
        )
        trampoline_py = Path(T.__file__).resolve().with_name("pty_exec.py")
        runtime_py = Path(T.__file__).resolve().parents[1] / "runtime.py"

        for mode, prefix in (
            ("standalone", [sys.executable, "-I", str(trampoline_py)]),
            ("runtime_dispatch", [sys.executable, str(runtime_py), "--pty-exec"]),
        ):
            master_fd, slave_fd = pty.openpty()
            slave_path = os.ttyname(slave_fd)
            ready_r, ready_w = os.pipe()
            env = {**os.environ, "FLOPS_USER_SENTINEL": f"keep-{mode}"}
            try:
                proc = subprocess.Popen(
                    [*prefix, slave_path, str(ready_w), "--", sys.executable, "-c", probe_code, "argA", "arg B"],
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    cwd=str(self.ws),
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
                deadline = time.time() + 3.0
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
                    if b"RAW_PROBE=" in buf and b"\n" in buf[buf.index(b"RAW_PROBE=") :]:
                        break
                proc.wait(timeout=3)
            finally:
                try:
                    os.close(master_fd)
                except OSError:
                    pass

            text = buf.decode("utf-8", errors="replace")
            line = [ln for ln in text.splitlines() if "RAW_PROBE=" in ln][-1]
            info = json.loads(line.split("RAW_PROBE=", 1)[1].strip())
            self.assertEqual(info["pgrp"], info["pid"], mode)
            self.assertEqual(info["sid"], info["pid"], mode)
            self.assertNotEqual(info["tty_nr"], 0, mode)
            self.assertEqual(info["tpgid"], info["pid"], mode)
            self.assertEqual(info["tcgetpgrp0"], info["pid"], mode)
            self.assertTrue(info["dev_tty_ok"], mode)
            self.assertEqual(info["argv"], ["-c", "argA", "arg B"], mode)
            self.assertEqual(info["user_env"], f"keep-{mode}", mode)
            self.assertFalse(any("/dev/ptmx" in v or v.startswith("pipe:") for v in info["fds"].values()), info["fds"])

    def _assert_real_shell_pty_semantics(self, shell_argv: list[str], *, test_bg: bool) -> None:
        mgr, _sent = self._new_manager()
        tid = f"pty_{'bash' if test_bg else 'dash'}_11112222"
        probe_ctty = self.ws / f"probe_ctty_{tid}.py"
        probe_sigint = self.ws / f"probe_sigint_{tid}.py"
        probe_job = self.ws / f"probe_job_{tid}.py"
        probe_winch = self.ws / f"probe_winch_{tid}.py"

        probe_ctty.write_text(
            "import json, os\n"
            "fd = os.open('/dev/tty', os.O_RDWR); os.close(fd)\n"
            "print('CTTY_OK=' + json.dumps({'tcgetpgrp0': os.tcgetpgrp(0), 'isatty0': os.isatty(0)}), flush=True)\n",
            encoding="utf-8",
        )
        probe_sigint.write_text(
            "import signal, sys, time\n"
            "signal.signal(signal.SIGINT, lambda *a: (print('GOT_REAL_SIGINT', flush=True), sys.exit(130)))\n"
            "print('WAIT_SIGINT_NOW', flush=True)\n"
            "time.sleep(3.0)\n"
            "print('MISSED_SIGINT_TIMEOUT', flush=True)\n",
            encoding="utf-8",
        )
        probe_job.write_text(
            "import signal, time\n"
            "resumed = []\n"
            "signal.signal(signal.SIGCONT, lambda *a: (resumed.append(1), print('GOT_SIGCONT_RESUME', flush=True)))\n"
            "print('WAIT_SIGTSTP_NOW', flush=True)\n"
            "end = time.time() + 4.0\n"
            "while time.time() < end:\n"
            "    if resumed:\n"
            "        print('JOB_RESUMED_DONE', flush=True)\n"
            "        break\n"
            "    time.sleep(0.05)\n",
            encoding="utf-8",
        )
        probe_winch.write_text(
            "import os, signal, time\n"
            "got = []\n"
            "def _h(*_a):\n"
            "    sz = os.get_terminal_size(0)\n"
            "    got.append((sz.columns, sz.lines))\n"
            "    print(f'GOT_SIGWINCH={sz.columns}x{sz.lines}', flush=True)\n"
            "signal.signal(signal.SIGWINCH, _h)\n"
            "print('WAIT_WINCH_NOW', flush=True)\n"
            "time.sleep(1.2)\n"
            "sz = os.get_terminal_size(0)\n"
            "print(f'FINAL_SIZE={sz.columns}x{sz.lines}|WINCH_COUNT={len(got)}', flush=True)\n",
            encoding="utf-8",
        )

        try:
            with patch.object(T, "_default_shell_argv", return_value=shell_argv):
                mgr.handle_message({"type": "term_open", "term_id": tid, "cwd": str(self.ws), "cols": 80, "rows": 24})
            time.sleep(0.35)
            sess = mgr._get_live(tid)
            self.assertIsNotNone(sess)

            # 1) Kernel /proc/<pid>/stat & /proc/<pid>/fd verification
            pstat = self._read_proc_stat(sess.pid)
            self.assertEqual(pstat["session"], sess.pid)
            self.assertEqual(pstat["pgrp"], sess.pid)
            self.assertNotEqual(pstat["tty_nr"], 0)
            self.assertEqual(pstat["tpgid"], sess.pid)
            fds = {n: os.readlink(f"/proc/{sess.pid}/fd/{n}") for n in os.listdir(f"/proc/{sess.pid}/fd")}
            self.assertFalse(any("/dev/ptmx" in v or v.startswith("pipe:") for v in fds.values()), fds)

            startup = "\n".join(mgr.read_scrollback(tid, mode="tail", lines=100).get("lines") or [])
            self.assertNotIn("can't access tty", startup)
            self.assertNotIn("no job control", startup)

            # 2) /dev/tty, tcgetpgrp(0), and monitor mode $-
            cmd_ctty = f"echo SHELL_FLAGS=$-; {sys.executable} {probe_ctty}\n".encode()
            mgr.handle_message({"type": "term_input", "term_id": tid, "data_b64": base64.b64encode(cmd_ctty).decode()})
            out_ctty = self._wait_scrollback(mgr, tid, "CTTY_OK={", timeout=3.0)
            self.assertIn("CTTY_OK={", out_ctty)
            flag_lines = [ln for ln in out_ctty.splitlines() if "SHELL_FLAGS=" in ln and "echo " not in ln]
            self.assertTrue(flag_lines and "m" in flag_lines[-1].split("SHELL_FLAGS=", 1)[1], out_ctty)

            # 3) Real foreground Ctrl-C (\x03) -> SIGINT
            cmd_int = f"{sys.executable} {probe_sigint}\n".encode()
            mgr.handle_message({"type": "term_input", "term_id": tid, "data_b64": base64.b64encode(cmd_int).decode()})
            self._wait_scrollback(mgr, tid, "WAIT_SIGINT_NOW", timeout=3.0)
            time.sleep(0.15)
            mgr.handle_message({"type": "term_input", "term_id": tid, "data_b64": base64.b64encode(b"\x03").decode()})
            out_int = self._wait_scrollback(mgr, tid, "GOT_REAL_SIGINT", timeout=1.5)
            self.assertIn("GOT_REAL_SIGINT", out_int)
            self.assertNotIn("MISSED_SIGINT_TIMEOUT", out_int)

            # 4) Real foreground Ctrl-Z (\x1a) -> SIGTSTP + jobs + bg/fg resume
            cmd_job = f"{sys.executable} {probe_job}\n".encode()
            mgr.handle_message({"type": "term_input", "term_id": tid, "data_b64": base64.b64encode(cmd_job).decode()})
            self._wait_scrollback(mgr, tid, "WAIT_SIGTSTP_NOW", timeout=3.0)
            time.sleep(0.15)
            mgr.handle_message({"type": "term_input", "term_id": tid, "data_b64": base64.b64encode(b"\x1a").decode()})
            time.sleep(0.35)
            resume_cmd = b"jobs; bg; fg\n" if test_bg else b"jobs; fg\n"
            mgr.handle_message({"type": "term_input", "term_id": tid, "data_b64": base64.b64encode(resume_cmd).decode()})
            out_job = self._wait_scrollback(mgr, tid, "JOB_RESUMED_DONE", timeout=3.5)
            self.assertIn("GOT_SIGCONT_RESUME", out_job)
            self.assertIn("JOB_RESUMED_DONE", out_job)

            # 5) Real term_resize -> SIGWINCH + updated terminal size
            cmd_winch = f"{sys.executable} {probe_winch}\n".encode()
            mgr.handle_message({"type": "term_input", "term_id": tid, "data_b64": base64.b64encode(cmd_winch).decode()})
            self._wait_scrollback(mgr, tid, "WAIT_WINCH_NOW", timeout=3.0)
            time.sleep(0.15)
            mgr.handle_message({"type": "term_resize", "term_id": tid, "cols": 123, "rows": 45})
            out_winch = self._wait_scrollback(mgr, tid, "FINAL_SIZE=", timeout=3.0)
            self.assertIn("GOT_SIGWINCH=123x45", out_winch)
            self.assertIn("FINAL_SIZE=123x45|WINCH_COUNT=1", out_winch)
        finally:
            mgr.handle_message({"type": "term_kill", "term_id": tid})
            mgr.shutdown()
            if mgr._cwd_store:
                mgr._cwd_store.close()

    def test_posix_pty_real_dash_sh_and_bash_ctty_signals_fg_bg_sigwinch(self):
        """Real interactive /bin/sh (dash -i) and /bin/bash -il must BOTH get full kernel ctty,
        /dev/tty, job control, Ctrl-C, Ctrl-Z, bg/fg, and SIGWINCH via the exec trampoline."""
        self._assert_real_shell_pty_semantics(["/bin/sh", "-i"], test_bg=False)
        self._assert_real_shell_pty_semantics(["/bin/bash", "-il"], test_bg=True)

    def test_sanitize_frozen_env_preserves_unset_empty_custom_and_dyld(self):
        """Verify sanitize_frozen_env faithfully handles all loader env states:
        unset (no *_ORIG), explicit empty (*_ORIG=''), custom user value, macOS DYLD_*, and non-frozen no-op."""
        from python_core.executor.pty_exec import sanitize_frozen_env

        meipass = "/opt/flops-core/_internal"

        # Case A: original LD_LIBRARY_PATH was unset -> PyInstaller injected _internal without *_ORIG
        env_a = {"PATH": "/usr/bin", "LD_LIBRARY_PATH": meipass, "_MEIPASS": meipass, "_MEIPASS2": meipass}
        sanitize_frozen_env(env_a, meipass=meipass, frozen=True)
        self.assertNotIn("LD_LIBRARY_PATH", env_a)
        self.assertNotIn("LD_LIBRARY_PATH_ORIG", env_a)
        self.assertNotIn("_MEIPASS", env_a)
        self.assertNotIn("_MEIPASS2", env_a)

        # Case B: original LD_LIBRARY_PATH was explicit empty string "" (*_ORIG == "") -> preserve ""
        env_b = {"LD_LIBRARY_PATH": meipass, "LD_LIBRARY_PATH_ORIG": ""}
        sanitize_frozen_env(env_b, meipass=meipass, frozen=True)
        self.assertIn("LD_LIBRARY_PATH", env_b)
        self.assertEqual(env_b["LD_LIBRARY_PATH"], "")
        self.assertNotIn("LD_LIBRARY_PATH_ORIG", env_b)

        # Case C: original LD_LIBRARY_PATH had custom user value -> preserve exact user value, strip _internal
        env_c = {
            "LD_LIBRARY_PATH": f"{meipass}:/user/lib:/opt/cuda/lib64",
            "LD_LIBRARY_PATH_ORIG": "/user/lib:/opt/cuda/lib64",
            "DYLD_LIBRARY_PATH": f"{meipass}:/mac/user/lib",
            "DYLD_LIBRARY_PATH_ORIG": "/mac/user/lib",
            "DYLD_FRAMEWORK_PATH": f"{meipass}:/mac/fw",
        }
        sanitize_frozen_env(env_c, meipass=meipass, frozen=True)
        self.assertEqual(env_c["LD_LIBRARY_PATH"], "/user/lib:/opt/cuda/lib64")
        self.assertNotIn("LD_LIBRARY_PATH_ORIG", env_c)
        self.assertEqual(env_c["DYLD_LIBRARY_PATH"], "/mac/user/lib")
        self.assertNotIn("DYLD_LIBRARY_PATH_ORIG", env_c)
        self.assertEqual(env_c["DYLD_FRAMEWORK_PATH"], "/mac/fw")

        # Case D: user-set LD_LIBRARY_PATH with no _MEIPASS and no *_ORIG MUST NOT be deleted
        env_d = {"LD_LIBRARY_PATH": "/user/only/lib"}
        sanitize_frozen_env(env_d, meipass=meipass, frozen=True)
        self.assertEqual(env_d["LD_LIBRARY_PATH"], "/user/only/lib")

        # Non-frozen mode: completely untouched
        env_nf = {"LD_LIBRARY_PATH": meipass, "_MEIPASS": meipass}
        sanitize_frozen_env(env_nf, meipass=meipass, frozen=False)
        self.assertEqual(env_nf["LD_LIBRARY_PATH"], meipass)
        self.assertEqual(env_nf["_MEIPASS"], meipass)

    def test_slow_command_cd_and_exit_marks_unverified_never_stale_old_dir(self):
        """Real bash `sleep 1.2; cd dir_b; exit`: intermediate samples while `sleep` is running
        MUST NOT mark dir_a as verified post-command cwd; on exit it must honestly be `unverified`."""
        mgr, _sent = self._new_manager()
        tid_slow_exit = "slw11112222333344445555"
        tid_slow_stay = "slw22223333444455556666"
        try:
            # 1) Slow command + cd + immediate exit -> MUST return unverified (NEVER stale dir_a!)
            mgr.handle_message({"type": "term_open", "term_id": tid_slow_exit, "cwd": str(self.dir_a), "cols": 80, "rows": 24})
            time.sleep(0.25)
            cmd = f"sleep 1.2; cd {self.dir_b}; exit\n".encode()
            mgr.handle_message({"type": "term_input", "term_id": tid_slow_exit, "data_b64": base64.b64encode(cmd).decode()})
            deadline = time.time() + 4.0
            while time.time() < deadline and tid_slow_exit in mgr._sessions:
                time.sleep(0.05)
            self.assertNotIn(tid_slow_exit, mgr._sessions)
            info = mgr._inspect_reactivation_cwd(tid_slow_exit, shared_dispatch=False, actor_user_id="")
            self.assertEqual(info["cwd_status"], "unverified", f"Must not trust stale dir_a: {info}")
            self.assertEqual(info["last_cwd"], "")

            # 2) Slow command + cd WITHOUT exit -> once child finishes & shell is idle, samples dir_b;
            #    subsequent bare `exit` keeps valid dir_b!
            mgr.handle_message({"type": "term_open", "term_id": tid_slow_stay, "cwd": str(self.dir_a), "cols": 80, "rows": 24})
            time.sleep(0.25)
            cmd2 = f"sleep 0.5; cd {self.dir_b}\n".encode()
            mgr.handle_message({"type": "term_input", "term_id": tid_slow_stay, "data_b64": base64.b64encode(cmd2).decode()})
            deadline = time.time() + 4.0
            while time.time() < deadline:
                sess = mgr._get_live(tid_slow_stay)
                if sess is not None and sess.cwd == str(self.dir_b) and sess.sampled_after_submit_seq >= sess.input_submit_seq:
                    break
                time.sleep(0.05)
            mgr.handle_message({"type": "term_input", "term_id": tid_slow_stay, "data_b64": base64.b64encode(b"exit\n").decode()})
            deadline = time.time() + 3.0
            while time.time() < deadline and tid_slow_stay in mgr._sessions:
                time.sleep(0.05)
            info2 = mgr._inspect_reactivation_cwd(tid_slow_stay, shared_dispatch=False, actor_user_id="")
            self.assertEqual((info2["cwd_status"], info2["last_cwd"]), ("valid", str(self.dir_b)))
        finally:
            mgr.shutdown()
            if mgr._cwd_store:
                mgr._cwd_store.close()

    def test_dual_client_concurrent_reactivation_atomic_no_orphan_and_isolated(self):
        """Two concurrent reactivations of the same dead tab in the same owner_scope MUST spawn
        exactly ONE shell (loser gets already_reactivated + active_term_id), without blocking
        other dead tabs or other owner_scopes."""
        import threading

        mgr, sent = self._new_manager()
        dead_tid = "dead_race_111122223333"
        dead_other = "dead_othr_111122223333"
        try:
            mgr._cwd_store.upsert(
                device_id="dev-test-1",
                term_id=dead_tid,
                owner_scope="owner",
                initial_cwd=str(self.dir_a),
                last_cwd=str(self.dir_b),
                cwd_source="proc",
                cwd_reliable=True,
            )
            mgr._cwd_store.upsert(
                device_id="dev-test-1",
                term_id=dead_other,
                owner_scope="owner",
                initial_cwd=str(self.dir_a),
                last_cwd=str(self.dir_a),
                cwd_source="proc",
                cwd_reliable=True,
            )
            mgr._cwd_store.upsert(
                device_id="dev-test-1",
                term_id=dead_tid,
                owner_scope="shared:grantee2",
                initial_cwd=str(self.ws),
                last_cwd=str(self.dir_a),
                cwd_source="proc",
                cwd_reliable=True,
            )
            sent.clear()
            tid_a = "winA_1111222233334444"
            tid_b = "winB_1111222233334444"
            barrier = threading.Barrier(2)

            def _worker(tid: str) -> None:
                barrier.wait()
                mgr.handle_message(
                    {
                        "type": "term_open",
                        "term_id": tid,
                        "reopen_from": dead_tid,
                        "require_cwd": True,
                        "cols": 80,
                        "rows": 24,
                    }
                )

            t1 = threading.Thread(target=_worker, args=(tid_a,))
            t2 = threading.Thread(target=_worker, args=(tid_b,))
            t1.start()
            t2.start()
            t1.join(timeout=5)
            t2.join(timeout=5)

            readies = [m for m in sent if m.get("type") == "term_ready"]
            already = [m for m in sent if m.get("type") == "term_error" and m.get("code") == "already_reactivated"]
            self.assertEqual(len(readies), 1, f"Expected exactly 1 spawned shell: {sent}")
            self.assertEqual(len(already), 1, f"Expected 1 already_reactivated reply: {sent}")
            winner_tid = readies[0]["term_id"]
            self.assertEqual(already[0]["active_term_id"], winner_tid)
            self.assertEqual(list(mgr._sessions.keys()), [winner_tid], "No orphan shell allowed")

            # Different dead tab in same scope is NOT blocked
            sent.clear()
            tid_other = "othr_1111222233334444"
            mgr.handle_message(
                {"type": "term_open", "term_id": tid_other, "reopen_from": dead_other, "require_cwd": True, "cols": 80, "rows": 24}
            )
            self.assertTrue(any(m.get("type") == "term_ready" and m.get("term_id") == tid_other for m in sent))

            # Different owner_scope with same dead_tid is NOT blocked
            sent.clear()
            tid_grantee = "grnt_1111222233334444"
            mgr.handle_message(
                {
                    "type": "term_open",
                    "term_id": tid_grantee,
                    "reopen_from": dead_tid,
                    "require_cwd": True,
                    "shared_dispatch": True,
                    "actor_user_id": "grantee2",
                    "cols": 80,
                    "rows": 24,
                }
            )
            self.assertTrue(any(m.get("type") == "term_ready" and m.get("term_id") == tid_grantee for m in sent))
        finally:
            mgr.shutdown()
            if mgr._cwd_store:
                mgr._cwd_store.close()

    def test_silent_trampoline_crash_reports_spawn_error_no_false_ready(self):
        """If trampoline exits non-zero silently before writing ready_w, _spawn_posix MUST raise
        so client receives term_error(Failed to spawn shell) instead of fake term_ready."""
        mgr, sent = self._new_manager()
        tid = "crsh_1111222233334444"
        try:
            sent.clear()
            # Use a dummy command that exits code 2 immediately without error text on ready_w
            with patch.object(T, "_default_shell_argv", return_value=["/bin/sh", "-c", "exit 2"]):
                mgr.handle_message({"type": "term_open", "term_id": tid, "cwd": str(self.ws), "cols": 80, "rows": 24})
            # If the process exited immediately before proc.poll(), we get term_error instead of term_ready;
            # simulate direct trampoline silent crash via sys.executable exiting code 2 cleanly:
            sent.clear()
            tid2 = "crsh_2222333344445555"
            fake_tramp = self.ws / "silent_crash.py"
            fake_tramp.write_text("import sys; sys.exit(2)\n", encoding="utf-8")
            with patch.object(T, "Path", wraps=Path):
                import subprocess as _sub

                orig_popen = _sub.Popen

                def _crash_popen(argv, *a, **kw):
                    return orig_popen([sys.executable, str(fake_tramp)], *a, **kw)

                with patch.object(_sub, "Popen", side_effect=_crash_popen):
                    mgr.handle_message({"type": "term_open", "term_id": tid2, "cwd": str(self.ws), "cols": 80, "rows": 24})
            errs = [m for m in sent if m.get("type") == "term_error" and m.get("term_id") == tid2]
            readies = [m for m in sent if m.get("type") == "term_ready" and m.get("term_id") == tid2]
            self.assertEqual(len(readies), 0, f"Silent crash must not emit term_ready: {sent}")
            self.assertEqual(len(errs), 1)
            self.assertIn("exited immediately with code 2", errs[0]["error"])
            self.assertNotIn(tid2, mgr._sessions)
        finally:
            mgr.shutdown()
            if mgr._cwd_store:
                mgr._cwd_store.close()


if __name__ == "__main__":
    unittest.main()

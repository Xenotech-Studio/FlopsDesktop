"""Interactive terminal local shell cwd tracking, validation, and crash-safe persistence.

Design invariants:
- Never injects commands or prompt hooks into the user's shell.
- Linux: reads ``/proc/<shell_pid>/cwd`` (root login shell, unaffected by child ``chdir`` or ``ssh``);
  detects `` (deleted)`` explicitly so deleted dirs are persisted as invalid rather than silently
  falling back to an older directory.
- macOS: reads ``psutil.Process(shell_pid).cwd()`` (``libproc`` vnode path of root shell).
- Windows: locates the shell child of ``conhost.exe``; uses ``psutil.Process(shell_pid).cwd()`` for
  ``cmd.exe`` (whose ``cd`` updates Win32 PEB) and passively parses local OSC 9;9 / OSC 7 for
  PowerShell/other shells (never on Linux/macOS where kernel proc is authoritative). On stock
  Windows PowerShell without OSC after command submission, marks cwd as ``unverified``.
- Never accepts remote SSH paths (rejects OSC 7 with non-local hostnames or while any remote /
  container / multiplexer descendant is active) and rejects Windows UNC paths (``\\\\host\\share``).
- Fail-closed path authorization with zero existence oracle: when workspace containment is
  required, missing ``workspace_root`` returns ``unauthorized`` and any out-of-workspace path
  (whether existing, non-existent, or symlink-escaped) uniformly returns ``unauthorized`` before
  checking filesystem existence.
- Persists only locally on the executor (SQLite WAL, ``0o600`` on DB files without modifying
  parent dir permissions), keyed by ``(device_id, owner_scope, term_id)`` so distinct scopes
  cannot collide, overwrite, or delete each other's records.
- Corrupt DB recovery: preserves corrupt DB files (renaming to ``*.corrupt.<ts>``, never deleting)
  and opens a fresh DB (or degrades cleanly) so Core startup is never blocked.
"""

from __future__ import annotations

import os
import re
import socket
import sqlite3
import sys
import threading
import time
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple
from urllib.parse import unquote, urlparse

try:
    import psutil  # type: ignore[import-untyped]
except Exception:  # pragma: no cover - psutil is a core dependency, fallback defensively
    psutil = None  # type: ignore[assignment]

_IS_LINUX = sys.platform.startswith("linux")
_IS_DARWIN = sys.platform == "darwin"
_IS_WINDOWS = os.name == "nt"

_DEFAULT_RETENTION_SECONDS = 30 * 24 * 3600
_DEFAULT_MAX_ROWS = 256

# OSC 7: ESC ] 7 ; file://<host>/<path> (BEL | ESC \)
# OSC 9;9: ESC ] 9 ; 9 ; "<path>" (BEL | ESC \)  (quotes optional)
_OSC_RE = re.compile(r"\x1b\](7|9;9);([^\x07\x1b]*)(?:\x07|\x1b\\)")

_REMOTE_OR_NESTED_PROCESS_NAMES = frozenset(
    {
        "ssh",
        "ssh.exe",
        "slogin",
        "autossh",
        "mosh",
        "mosh-client",
        "telnet",
        "telnet.exe",
        "plink",
        "plink.exe",
        "tsh",
        "tsh.exe",
        "kubectl",
        "kubectl.exe",
        "docker",
        "docker.exe",
        "podman",
        "podman.exe",
        "tailscale",
        "tailscale.exe",
        "tmux",
        "screen",
        "wsl",
        "wsl.exe",
    }
)
_WINDOWS_POWERSHELL_NAMES = frozenset({"pwsh.exe", "powershell.exe", "pwsh", "powershell"})
_WINDOWS_CMD_NAMES = frozenset({"cmd.exe", "cmd"})

_SCHEMA = """
CREATE TABLE IF NOT EXISTS terminal_cwd (
    device_id TEXT NOT NULL,
    owner_scope TEXT NOT NULL,
    term_id TEXT NOT NULL,
    initial_cwd TEXT NOT NULL DEFAULT '',
    last_cwd TEXT NOT NULL DEFAULT '',
    cwd_source TEXT NOT NULL DEFAULT '',
    cwd_reliable INTEGER NOT NULL DEFAULT 1,
    updated_at REAL NOT NULL,
    PRIMARY KEY (device_id, owner_scope, term_id)
);
CREATE INDEX IF NOT EXISTS idx_terminal_cwd_updated ON terminal_cwd(updated_at);
"""


def make_owner_scope(*, shared_dispatch: bool = False, actor_user_id: str = "") -> str:
    """Return an isolation scope binding a terminal record to either the device owner or one grantee."""
    if shared_dispatch:
        actor = str(actor_user_id or "").strip()
        if not actor:
            return "shared:anonymous"
        return f"shared:{actor}"
    return "owner"


def _has_control_chars(value: str) -> bool:
    return any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in value)


def is_unc_path(value: str) -> bool:
    s = str(value or "")
    return s.startswith("\\\\") or s.startswith("//")


def is_deleted_proc_path(value: str) -> bool:
    return str(value or "").endswith(" (deleted)")


def strip_deleted_suffix(value: str) -> str:
    s = str(value or "")
    if s.endswith(" (deleted)"):
        return s[: -len(" (deleted)")]
    return s


def _local_hostnames() -> set[str]:
    names = {"", "localhost", "127.0.0.1", "::1"}
    try:
        hn = socket.gethostname().strip().lower()
        if hn:
            names.add(hn)
            names.add(hn.split(".", 1)[0])
    except Exception:
        pass
    try:
        fqdn = socket.getfqdn().strip().lower()
        if fqdn:
            names.add(fqdn)
            names.add(fqdn.split(".", 1)[0])
    except Exception:
        pass
    return names


def _parse_osc7_local_path(payload: str, *, is_windows: bool = _IS_WINDOWS) -> Optional[str]:
    """Parse OSC 7 ``file://<host>/<path>`` only if host is empty or matches the local host."""
    raw = str(payload or "").strip()
    if not raw or _has_control_chars(raw):
        return None
    try:
        parsed = urlparse(raw)
    except Exception:
        return None
    if parsed.scheme.lower() != "file":
        return None
    host = (parsed.hostname or "").strip().lower()
    if host not in _local_hostnames():
        return None
    path = unquote(parsed.path or "")
    if not path or _has_control_chars(path):
        return None
    if is_windows:
        if len(path) >= 3 and path[0] == "/" and path[1].isalpha() and path[2] == ":":
            path = path[1:]
        if not (len(path) >= 3 and path[0].isalpha() and path[1] == ":" and path[2] in ("/", "\\")):
            return None
        path = path.replace("/", "\\")
        if is_unc_path(path):
            return None
        return path
    if not path.startswith("/") or is_unc_path(path):
        return None
    return path


def _parse_osc99_local_path(payload: str, *, is_windows: bool = _IS_WINDOWS) -> Optional[str]:
    """Parse Windows Terminal OSC 9;9 ``"C:\\dir"`` (Windows local drive paths only)."""
    if not is_windows:
        # Never accept OSC 9;9 on POSIX (no hostname field; kernel proc is authoritative on Linux/macOS).
        return None
    raw = str(payload or "").strip()
    if len(raw) >= 2 and raw[0] == '"' and raw[-1] == '"':
        raw = raw[1:-1]
    if not raw or _has_control_chars(raw) or is_unc_path(raw):
        return None
    if not (len(raw) >= 3 and raw[0].isalpha() and raw[1] == ":" and raw[2] in ("/", "\\")):
        return None
    return raw.replace("/", "\\")


def extract_osc_cwds(chunk: bytes, *, is_windows: bool = _IS_WINDOWS) -> List[str]:
    """Passively extract verified local-only OSC 7 / OSC 9;9 directory notifications from PTY bytes."""
    if not chunk or b"\x1b]" not in chunk:
        return []
    text = chunk.decode("utf-8", errors="ignore")
    out: List[str] = []
    for kind, body in _OSC_RE.findall(text):
        path = (
            _parse_osc7_local_path(body, is_windows=is_windows)
            if kind == "7"
            else _parse_osc99_local_path(body, is_windows=is_windows)
        )
        if path:
            out.append(path)
    return out


def has_child_processes(
    root_pid: int,
    *,
    platform_name: Optional[str] = None,
    psutil_mod: Any = None,
) -> bool:
    """Return True if ``root_pid`` currently has any live child process.

    Used to avoid advancing ``sampled_after_submit_seq`` while a slow foreground
    command (e.g. ``sleep 1.2; cd dir_b; exit``) is still executing: a cwd sample
    taken while children are running reflects the pre-``cd`` directory, not the
    post-command directory.
    """
    if not root_pid or root_pid <= 0:
        return False
    plat = (platform_name or sys.platform).lower()
    if plat.startswith("linux"):
        task_dir = f"/proc/{root_pid}/task"
        try:
            tids = os.listdir(task_dir)
            checked_children_file = False
            for tid in tids:
                cpath = os.path.join(task_dir, tid, "children")
                try:
                    with open(cpath, "r", encoding="utf-8", errors="ignore") as fh:
                        content = fh.read().strip()
                    checked_children_file = True
                    if content:
                        return True
                except OSError:
                    continue
            if checked_children_file:
                return False
        except OSError:
            pass
        # Fallback when kernel lacks /proc/<pid>/task/*/children: scan /proc/<p>/stat ppid.
        try:
            for entry in os.listdir("/proc"):
                if not entry.isdigit():
                    continue
                p = int(entry)
                if p == root_pid:
                    continue
                try:
                    with open(f"/proc/{p}/stat", "r", encoding="utf-8", errors="ignore") as fh:
                        raw = fh.read()
                    rp = raw.rfind(")")
                    if rp < 0:
                        continue
                    fields = raw[rp + 2 :].split()
                    if len(fields) >= 2 and int(fields[1]) == root_pid:
                        return True
                except (OSError, ValueError):
                    continue
            return False
        except OSError:
            return False

    ps = psutil_mod
    if ps is None:
        try:
            import psutil as ps  # type: ignore[import-not-found]
        except Exception:
            return False
    try:
        return bool(ps.Process(int(root_pid)).children(recursive=False))
    except Exception:
        return False


def has_ssh_descendant(root_pid: int) -> bool:
    """Return True if ``root_pid`` currently has an ssh/container/multiplexer descendant process."""
    if root_pid <= 0:
        return False
    if psutil is not None:
        try:
            proc = psutil.Process(root_pid)
            for child in proc.children(recursive=True):
                try:
                    name = (child.name() or "").strip().lower()
                    if name in _REMOTE_OR_NESTED_PROCESS_NAMES:
                        return True
                except Exception:
                    continue
            return False
        except Exception:
            return False
    if _IS_LINUX:
        try:
            children_map: Dict[int, List[int]] = {}
            names: Dict[int, str] = {}
            for entry in os.listdir("/proc"):
                if not entry.isdigit():
                    continue
                pid = int(entry)
                try:
                    stat_text = Path(f"/proc/{pid}/stat").read_text(encoding="utf-8", errors="replace")
                    rparen = stat_text.rfind(")")
                    lparen = stat_text.find("(")
                    if lparen < 0 or rparen < 0:
                        continue
                    comm = stat_text[lparen + 1 : rparen].strip().lower()
                    rest = stat_text[rparen + 2 :].split()
                    if len(rest) >= 2:
                        ppid = int(rest[1])
                        children_map.setdefault(ppid, []).append(pid)
                        names[pid] = comm
                except Exception:
                    continue
            queue = list(children_map.get(root_pid, ()))
            seen = {root_pid}
            while queue:
                cur = queue.pop(0)
                if cur in seen:
                    continue
                seen.add(cur)
                if names.get(cur, "") in _REMOTE_OR_NESTED_PROCESS_NAMES:
                    return True
                queue.extend(children_map.get(cur, ()))
        except Exception:
            return False
    return False


def classify_windows_shell_name(name: str) -> str:
    """Classify a Windows shell executable into 'cmd', 'powershell', or 'other'."""
    low = os.path.basename(str(name or "").strip()).lower()
    if low in _WINDOWS_CMD_NAMES:
        return "cmd"
    if low in _WINDOWS_POWERSHELL_NAMES:
        return "powershell"
    return "other"


def probe_process_cwd(
    pid: int,
    *,
    conpty: Optional[Any] = None,
    platform_name: Optional[str] = None,
    psutil_mod: Any = None,
    readlink_fn: Callable[[str], str] = os.readlink,
) -> Tuple[Optional[str], str]:
    """Probe the local OS working directory for a terminal session.

    Returns ``(cwd_or_None, source_tag)`` where ``source_tag`` is one of:
    - ``"proc"``: reliable kernel cwd from Linux ``/proc``, macOS ``libproc``, or Windows ``cmd.exe`` PEB.
    - ``"deleted"``: kernel reported that the shell's current directory has been deleted.
    - ``"win_ps_peb"``: Windows PowerShell PEB (NOT reliable after ``Set-Location`` without OSC).
    - ``""``: probe unavailable (e.g. process already exited).
    """
    plat = platform_name or ("nt" if _IS_WINDOWS else ("darwin" if _IS_DARWIN else ("linux" if _IS_LINUX else sys.platform)))
    ps = psutil_mod if psutil_mod is not None else psutil

    if plat == "linux":
        if pid <= 0:
            return None, ""
        try:
            raw = readlink_fn(f"/proc/{pid}/cwd")
        except OSError:
            return None, ""
        if not raw or _has_control_chars(raw) or is_unc_path(raw):
            return None, ""
        if is_deleted_proc_path(raw):
            clean = strip_deleted_suffix(raw)
            return (clean, "deleted") if clean else (None, "deleted")
        return raw, "proc"

    if plat == "darwin":
        if pid <= 0 or ps is None:
            return None, ""
        try:
            raw = str(ps.Process(pid).cwd() or "")
        except Exception:
            return None, ""
        if not raw or _has_control_chars(raw) or is_unc_path(raw):
            return None, ""
        if platform_name is None and not os.path.isdir(raw):
            return raw, "deleted"
        return raw, "proc"

    if plat == "nt":
        target_pid = pid
        if conpty is not None and hasattr(conpty, "shell_pid"):
            try:
                spid = conpty.shell_pid()
                if spid:
                    target_pid = int(spid)
                else:
                    return None, ""
            except Exception:
                return None, ""
        if target_pid <= 0 or ps is None:
            return None, ""
        try:
            proc = ps.Process(target_pid)
            shell_kind = classify_windows_shell_name(proc.name() or "")
            raw = str(proc.cwd() or "")
        except Exception:
            return None, ""
        if not raw or _has_control_chars(raw) or is_unc_path(raw):
            return None, ""
        if shell_kind == "cmd":
            return raw, "proc"
        if shell_kind == "powershell":
            return raw, "win_ps_peb"
        return raw, "proc"

    return None, ""


def _is_within_root(path: Path, root: Path) -> bool:
    return path == root or root in path.parents


def validate_terminal_cwd(
    raw_cwd: str,
    *,
    workspace_root: Optional[Path] = None,
    allow_outside: bool = True,
    shared_dispatch: bool = False,
) -> Tuple[str, str]:
    """Validate and resolve a candidate terminal cwd without exposing an existence oracle.

    Returns ``(status, resolved_path_or_empty)`` where ``status`` is:
    - ``"valid"``: exists, is an accessible directory, and passes workspace/symlink authorization.
    - ``"missing"``: empty input.
    - ``"unauthorized"``: ``must_contain`` is active and ``workspace_root`` is unconfigured, OR
      the candidate (lexically or after symlink resolution) lies outside ``workspace_root`` —
      checked BEFORE filesystem existence so callers cannot probe whether out-of-workspace
      paths exist.
    - ``"invalid"``: malformed, UNC, deleted, non-existent (within allowed scope), not a dir,
      or unreadable.
    """
    text = str(raw_cwd or "").strip()
    if not text:
        return "missing", ""
    if _has_control_chars(text) or is_unc_path(text) or is_deleted_proc_path(text):
        return "invalid", ""

    must_contain = bool(shared_dispatch) or (not bool(allow_outside))
    ws_real: Optional[Path] = None
    ws_lex: Optional[Path] = None
    if must_contain:
        if workspace_root is None or not str(workspace_root).strip():
            # Fail closed when workspace containment is required but workspace_root is unconfigured.
            return "unauthorized", ""
        try:
            ws_lex = Path(os.path.abspath(os.path.expanduser(str(workspace_root))))
            ws_real = ws_lex.resolve(strict=False)
        except Exception:
            return "unauthorized", ""

    try:
        expanded = Path(os.path.expanduser(text))
        if not expanded.is_absolute():
            if ws_lex is not None:
                expanded = ws_lex / expanded
            elif workspace_root is not None:
                expanded = Path(workspace_root) / expanded
            else:
                return "invalid", ""
        lexical = Path(os.path.abspath(str(expanded)))
    except Exception:
        return "invalid", ""

    # 1) Lexical boundary check BEFORE touching filesystem existence (blocks outside existence oracle).
    if must_contain and ws_lex is not None and ws_real is not None:
        if not (_is_within_root(lexical, ws_lex) or _is_within_root(lexical, ws_real)):
            return "unauthorized", ""

    # 2) Non-strict symlink resolution + boundary check BEFORE checking exists()/is_dir()
    #    (blocks symlink existence oracle for dangling vs existing outside targets).
    try:
        resolved = lexical.resolve(strict=False)
    except Exception:
        return "unauthorized" if must_contain else "invalid", ""

    if must_contain and ws_real is not None:
        if not _is_within_root(resolved, ws_real):
            return "unauthorized", ""

    # 3) Only now verify existence, directory type, and accessibility within authorized scope.
    try:
        if not resolved.exists() or not resolved.is_dir():
            return "invalid", ""
        if not _IS_WINDOWS and not os.access(str(resolved), os.R_OK | os.X_OK):
            return "invalid", ""
    except OSError:
        return "invalid", ""

    return "valid", str(resolved)


def _chmod_private_file(path: Path) -> None:
    if _IS_WINDOWS:
        return
    try:
        if path.exists() and not path.is_symlink():
            os.chmod(str(path), 0o600)
    except OSError:
        pass


def _quarantine_corrupt_db_files(db_path: Path) -> Optional[Path]:
    """Preserve corrupt SQLite DB + WAL/SHM sidecars by renaming (NEVER deleting)."""
    ts = int(time.time())
    suffix = f".corrupt.{ts}"
    preserved_main: Optional[Path] = None
    for candidate in (
        db_path,
        Path(f"{db_path}-wal"),
        Path(f"{db_path}-shm"),
    ):
        if not candidate.exists():
            continue
        target = Path(f"{candidate}{suffix}")
        n = 1
        while target.exists():
            target = Path(f"{candidate}{suffix}.{n}")
            n += 1
        try:
            os.replace(str(candidate), str(target))
            _chmod_private_file(target)
            if candidate == db_path:
                preserved_main = target
        except OSError:
            pass
    return preserved_main


class TerminalCwdStore:
    """Crash-safe local SQLite WAL store for terminal working directories.

    - Keyed by ``(device_id, owner_scope, term_id)`` so scopes never collide or overwrite.
    - Preserves corrupt DB files by renaming on ``sqlite3.DatabaseError`` and recreates a clean
      DB so a damaged local file can never crash or block Executor startup.
    """

    def __init__(
        self,
        db_path: Path,
        *,
        retention_seconds: int = _DEFAULT_RETENTION_SECONDS,
        max_rows: int = _DEFAULT_MAX_ROWS,
    ) -> None:
        self.db_path = Path(db_path)
        self._retention_seconds = max(60, int(retention_seconds))
        self._max_rows = max(16, int(max_rows))
        self._lock = threading.Lock()
        self._closed = False
        self._conn: Optional[sqlite3.Connection] = None
        self.quarantined_corrupt_path: Optional[Path] = None
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._open_or_recover()

    def _open_and_init(self) -> sqlite3.Connection:
        # Check SQLite 16-byte magic header BEFORE sqlite3.connect() so SQLite never touches
        # or deletes corrupt -wal/-shm sidecar files on a non-SQLite main file.
        if self.db_path.exists():
            try:
                size = self.db_path.stat().st_size
                if size > 0:
                    with open(self.db_path, "rb") as fh:
                        header = fh.read(16)
                    if header != b"SQLite format 3\x00":
                        raise sqlite3.DatabaseError("file is not a database (invalid SQLite magic header)")
            except sqlite3.DatabaseError:
                raise
            except OSError:
                pass
        conn = sqlite3.connect(
            str(self.db_path),
            check_same_thread=False,
            isolation_level=None,
            timeout=10,
        )
        try:
            conn.execute("PRAGMA journal_mode=WAL;")
            conn.execute("PRAGMA synchronous=NORMAL;")
            check = conn.execute("PRAGMA quick_check(1);").fetchone()
            if not check or str(check[0]).lower() != "ok":
                raise sqlite3.DatabaseError(f"quick_check failed: {check!r}")
            self._ensure_schema_and_migrate(conn)
            self._prune_conn(conn, time.time())
        except Exception:
            try:
                conn.close()
            except Exception:
                pass
            raise
        _chmod_private_file(self.db_path)
        _chmod_private_file(Path(f"{self.db_path}-wal"))
        _chmod_private_file(Path(f"{self.db_path}-shm"))
        return conn

    def _open_or_recover(self) -> None:
        try:
            self._conn = self._open_and_init()
            return
        except sqlite3.DatabaseError as exc:
            preserved = _quarantine_corrupt_db_files(self.db_path)
            self.quarantined_corrupt_path = preserved
            print(
                f"[terminal_cwd] corrupt DB detected ({exc}); preserved as {preserved} and recreating clean DB",
                file=sys.stderr,
            )
        except Exception as exc:
            print(f"[terminal_cwd] failed to open DB ({exc}); disabling local cwd persistence", file=sys.stderr)
            self._conn = None
            return
        try:
            self._conn = self._open_and_init()
        except Exception as exc:
            print(f"[terminal_cwd] failed to recreate DB ({exc}); continuing without persistence", file=sys.stderr)
            self._conn = None

    def _ensure_schema_and_migrate(self, conn: sqlite3.Connection) -> None:
        cols = conn.execute("PRAGMA table_info(terminal_cwd)").fetchall()
        if cols:
            # Check whether owner_scope is part of PRIMARY KEY (pk > 0).
            pk_cols = {str(row[1]) for row in cols if int(row[5] or 0) > 0}
            if pk_cols != {"device_id", "owner_scope", "term_id"}:
                conn.execute("ALTER TABLE terminal_cwd RENAME TO terminal_cwd_legacy_v1;")
                for stmt in _SCHEMA.strip().split(";"):
                    s = stmt.strip()
                    if s:
                        conn.execute(s)
                conn.execute(
                    """
                    INSERT OR IGNORE INTO terminal_cwd
                      (device_id, owner_scope, term_id, initial_cwd, last_cwd, cwd_source, cwd_reliable, updated_at)
                    SELECT device_id, owner_scope, term_id, initial_cwd, last_cwd, cwd_source, cwd_reliable, updated_at
                    FROM terminal_cwd_legacy_v1;
                    """
                )
                conn.execute("DROP TABLE terminal_cwd_legacy_v1;")
                return
        for stmt in _SCHEMA.strip().split(";"):
            s = stmt.strip()
            if s:
                conn.execute(s)

    def _prune_conn(self, conn: sqlite3.Connection, now: float) -> None:
        cutoff = now - self._retention_seconds
        conn.execute("DELETE FROM terminal_cwd WHERE updated_at < ?", (cutoff,))
        conn.execute(
            """
            DELETE FROM terminal_cwd
            WHERE rowid NOT IN (
                SELECT rowid FROM terminal_cwd ORDER BY updated_at DESC LIMIT ?
            )
            """,
            (self._max_rows,),
        )

    def upsert(
        self,
        *,
        device_id: str,
        term_id: str,
        owner_scope: str,
        initial_cwd: str,
        last_cwd: str,
        cwd_source: str,
        cwd_reliable: bool,
    ) -> None:
        dev = str(device_id or "").strip() or "local"
        tid = str(term_id or "").strip()
        scope = str(owner_scope or "").strip() or "owner"
        if not tid:
            return
        now = time.time()
        with self._lock:
            if self._closed or self._conn is None:
                return
            try:
                self._conn.execute(
                    """
                    INSERT INTO terminal_cwd
                      (device_id, owner_scope, term_id, initial_cwd, last_cwd, cwd_source, cwd_reliable, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(device_id, owner_scope, term_id) DO UPDATE SET
                      initial_cwd = CASE WHEN terminal_cwd.initial_cwd = '' THEN excluded.initial_cwd ELSE terminal_cwd.initial_cwd END,
                      last_cwd = excluded.last_cwd,
                      cwd_source = excluded.cwd_source,
                      cwd_reliable = excluded.cwd_reliable,
                      updated_at = excluded.updated_at
                    """,
                    (
                        dev,
                        scope,
                        tid,
                        str(initial_cwd or ""),
                        str(last_cwd or ""),
                        str(cwd_source or ""),
                        1 if cwd_reliable else 0,
                        now,
                    ),
                )
                self._prune_conn(self._conn, now)
            except sqlite3.DatabaseError:
                pass

    def get(self, *, device_id: str, term_id: str, owner_scope: str) -> Optional[Dict[str, Any]]:
        dev = str(device_id or "").strip() or "local"
        tid = str(term_id or "").strip()
        scope = str(owner_scope or "").strip() or "owner"
        if not tid:
            return None
        with self._lock:
            if self._closed or self._conn is None:
                return None
            try:
                row = self._conn.execute(
                    """
                    SELECT device_id, term_id, owner_scope, initial_cwd, last_cwd, cwd_source, cwd_reliable, updated_at
                    FROM terminal_cwd
                    WHERE device_id = ? AND owner_scope = ? AND term_id = ?
                    """,
                    (dev, scope, tid),
                ).fetchone()
            except sqlite3.DatabaseError:
                return None
        if not row:
            return None
        return {
            "device_id": str(row[0]),
            "term_id": str(row[1]),
            "owner_scope": str(row[2]),
            "initial_cwd": str(row[3] or ""),
            "last_cwd": str(row[4] or ""),
            "cwd_source": str(row[5] or ""),
            "cwd_reliable": bool(row[6]),
            "updated_at": float(row[7] or 0.0),
        }

    def delete(self, *, device_id: str, term_id: str, owner_scope: str) -> None:
        dev = str(device_id or "").strip() or "local"
        tid = str(term_id or "").strip()
        scope = str(owner_scope or "").strip() or "owner"
        if not tid:
            return
        with self._lock:
            if self._closed or self._conn is None:
                return
            try:
                self._conn.execute(
                    "DELETE FROM terminal_cwd WHERE device_id = ? AND owner_scope = ? AND term_id = ?",
                    (dev, scope, tid),
                )
            except sqlite3.DatabaseError:
                pass

    def close(self) -> None:
        with self._lock:
            if self._closed:
                return
            self._closed = True
            if self._conn is not None:
                try:
                    self._conn.close()
                except Exception:
                    pass
                self._conn = None


__all__ = [
    "TerminalCwdStore",
    "classify_windows_shell_name",
    "extract_osc_cwds",
    "has_ssh_descendant",
    "is_deleted_proc_path",
    "is_unc_path",
    "make_owner_scope",
    "probe_process_cwd",
    "strip_deleted_suffix",
    "validate_terminal_cwd",
]

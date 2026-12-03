"""``flops ports …``：经 Core 的本机私有控制通道操作端口转发（不走 18300 HTTP API）。

    flops ports export <port> [--name NAME]          导出本机一个回环开发服务端口
    flops ports import <export_id> [--local-port N]  把同账号另一台设备导出的端口导入到本机 127.0.0.1
    flops ports ls [--remote]                        本机导出 / 导入；--remote 列出同账号可导入的导出
    flops ports revoke <id>                          撤销导出（export_id / 端口）或导入（import_id / 本地端口）

控制通道的名字与权限说明见 python_core/portfwd/control.py；这里的推导必须与之一致。
连上后先核对「管道那头的进程属于当前用户」，再发请求（防管道名被别的用户抢注后冒充 Core）。
不自动拉起 Core：Core 没在跑就没有任何转发，直接报错。
"""
from __future__ import annotations

import hashlib
import json
import os
import socket
import stat
import struct
import sys
import time
from pathlib import Path
from urllib.request import ProxyHandler, build_opener
from typing import Any, Dict, List, Optional

MAX_MESSAGE = 64 * 1024
TIMEOUT_S = 30.0


class ControlError(Exception):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


class ControlRequestNotSent(ControlError):
    """The transport failed before attempting to send the request."""


class ControlDeliveryUnknown(ControlError):
    """Sending began, but no valid reply established the outcome."""


class ControlEndpointMissing(ControlRequestNotSent):
    """The named pipe was absent before any request bytes could be sent."""


class ControlConnectRefused(ControlRequestNotSent):
    """The Unix connect failed before any request bytes could be sent."""


def install_runtime_pid() -> int:
    """Select the same local Core that handles CLI login and logout."""
    base = os.environ.get("FLOPS_RUNTIME_URL", "http://127.0.0.1:18300").rstrip("/")
    try:
        with build_opener(ProxyHandler({})).open(base + "/health", timeout=2) as reply:
            identity = json.load(reply)
        pid = identity.get("pid") if isinstance(identity, dict) else None
        if type(pid) is int and pid > 0:
            return pid
    except (OSError, ValueError):
        pass
    raise ControlError("control_unavailable", "Could not identify the running Core. The install request was not sent.")


def session_dir() -> Path:
    return Path.home() / ".flops-desktop"


# ---------------------------------------------------------------------- Windows 客户端（ctypes）

if sys.platform == "win32":
    import ctypes
    from ctypes import wintypes

    _k32 = ctypes.WinDLL("kernel32", use_last_error=True)
    _adv = ctypes.WinDLL("advapi32", use_last_error=True)
    _k32.CreateFileW.restype = wintypes.HANDLE
    _k32.CreateFileW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, wintypes.LPVOID,
                                 wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE]
    _k32.CloseHandle.argtypes = [wintypes.HANDLE]
    _k32.GetCurrentProcess.restype = wintypes.HANDLE
    _k32.OpenProcess.restype = wintypes.HANDLE
    _k32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    _k32.GetNamedPipeServerProcessId.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.ULONG)]
    _k32.WaitNamedPipeW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD]
    _k32.WriteFile.argtypes = [wintypes.HANDLE, wintypes.LPCVOID, wintypes.DWORD, ctypes.POINTER(wintypes.DWORD),
                               wintypes.LPVOID]
    _k32.LocalFree.argtypes = [wintypes.HLOCAL]
    _adv.OpenProcessToken.argtypes = [wintypes.HANDLE, wintypes.DWORD, ctypes.POINTER(wintypes.HANDLE)]
    _adv.GetTokenInformation.argtypes = [wintypes.HANDLE, ctypes.c_int, wintypes.LPVOID, wintypes.DWORD,
                                         ctypes.POINTER(wintypes.DWORD)]
    _adv.ConvertSidToStringSidW.argtypes = [wintypes.LPVOID, ctypes.POINTER(wintypes.LPWSTR)]

    def _process_sid(process: Any) -> Optional[str]:
        token = wintypes.HANDLE()
        if not _adv.OpenProcessToken(process, 0x0008, ctypes.byref(token)):
            return None
        try:
            size = wintypes.DWORD(0)
            _adv.GetTokenInformation(token, 1, None, 0, ctypes.byref(size))
            buf = ctypes.create_string_buffer(size.value or 256)
            if not _adv.GetTokenInformation(token, 1, buf, len(buf), ctypes.byref(size)):
                return None
            sid_ptr = ctypes.cast(buf, ctypes.POINTER(wintypes.LPVOID))[0]
            out = wintypes.LPWSTR()
            if not _adv.ConvertSidToStringSidW(sid_ptr, ctypes.byref(out)):
                return None
            try:
                return str(out.value)
            finally:
                _k32.LocalFree(ctypes.cast(out, wintypes.HLOCAL))
        finally:
            _k32.CloseHandle(token)

    def current_user_sid() -> str:
        sid = _process_sid(_k32.GetCurrentProcess())
        if not sid:
            raise ControlError("internal_error", "cannot read current user SID")
        return sid

    def _pid_sid(pid: int) -> Optional[str]:
        proc = _k32.OpenProcess(0x1000, False, pid)
        if not proc:
            return None
        try:
            return _process_sid(proc)
        finally:
            _k32.CloseHandle(proc)

    def _win_roundtrip(name: str, payload: bytes, expected_pid: Optional[int]) -> bytes:
        invalid = wintypes.HANDLE(-1).value
        deadline = time.monotonic() + 5.0
        while True:
            # SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION：对端最多只能识别我们，不能冒用我们的令牌。
            handle = _k32.CreateFileW(name, 0x80000000 | 0x40000000, 0, None, 3, 0x00100000 | 0x00010000, None)
            if handle and handle != invalid:
                break
            code = ctypes.get_last_error()
            if code == 231 and time.monotonic() < deadline:  # ERROR_PIPE_BUSY
                _k32.WaitNamedPipeW(name, 200)
                continue
            if code == 2:
                raise ControlEndpointMissing("core_not_running", "Core control pipe does not exist for this user")
            raise ControlRequestNotSent("control_unavailable", f"cannot open Core control pipe: {ctypes.FormatError(code).strip()}")
        try:
            pid = wintypes.ULONG(0)
            if not _k32.GetNamedPipeServerProcessId(handle, ctypes.byref(pid)) or _pid_sid(pid.value) != current_user_sid():
                raise ControlRequestNotSent("control_untrusted", "control pipe is not owned by a process of the current user")
            _verify_install_peer(pid.value, expected_pid)
            try:
                written = wintypes.DWORD(0)
                if not _k32.WriteFile(handle, payload, len(payload), ctypes.byref(written), None) or written.value != len(payload):
                    raise ControlDeliveryUnknown("control_unavailable", "write to Core control pipe failed")
                from python_core.portfwd.winsec import read_exact

                deadline = time.monotonic() + TIMEOUT_S
                size = struct.unpack(">I", read_exact(handle, 4, deadline))[0]
                if size > MAX_MESSAGE:
                    raise ControlDeliveryUnknown("control_unavailable", "oversized reply")
                return read_exact(handle, size, deadline)
            except OSError as exc:
                raise ControlDeliveryUnknown("control_unavailable", "Core control pipe response unavailable") from exc
        finally:
            _k32.CloseHandle(handle)


def control_endpoint(base: Optional[Path] = None, *, namespace: str = "portfwd") -> str:
    resolved = os.path.normcase(str((base or session_dir()).expanduser().resolve()))
    if sys.platform == "win32":
        digest = hashlib.sha256(f"{current_user_sid()}|{resolved}".encode("utf-8")).hexdigest()[:24]
        return rf"\\.\pipe\flops-{namespace}-{digest}"
    return str(Path(resolved) / namespace / "control.sock")


def _verify_install_peer(peer_pid: int, expected_pid: Optional[int]) -> None:
    if expected_pid is not None and peer_pid != expected_pid:
        raise ControlRequestNotSent("control_core_mismatch", "Core HTTP and installer control belong to different processes.")


def _unix_peer_pid(sock: socket.socket) -> int:
    try:
        if sys.platform == "darwin":
            return sock.getsockopt(0, 0x002)  # SOL_LOCAL, LOCAL_PEERPID
        raw = sock.getsockopt(socket.SOL_SOCKET, getattr(socket, "SO_PEERCRED", 17), struct.calcsize("3i"))
        return struct.unpack("3i", raw)[0]
    except (OSError, struct.error) as exc:
        raise ControlRequestNotSent("control_untrusted", "Cannot identify the installer control process.") from exc


def _unix_roundtrip(path: str, payload: bytes, expected_pid: Optional[int]) -> bytes:
    try:
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)  # pyright: ignore[reportAttributeAccessIssue]
    except OSError as exc:
        raise ControlRequestNotSent("control_unavailable", "Cannot create the Core control socket") from exc
    try:
        sock.settimeout(TIMEOUT_S)
        try:
            sock.connect(path)
        except FileNotFoundError as exc:
            raise ControlEndpointMissing("core_not_running", "Flops Core is not running for this user") from exc
        except ConnectionRefusedError as exc:
            raise ControlConnectRefused("control_unavailable", f"cannot open Core control socket: {exc}") from exc
        except OSError as exc:
            raise ControlRequestNotSent("control_unavailable", f"cannot open Core control socket: {exc}") from exc
        try:
            st = os.stat(path)
        except OSError as exc:
            raise ControlRequestNotSent("control_unavailable", "Cannot check ownership of the Core control socket") from exc
        if st.st_uid != os.getuid():  # pyright: ignore[reportAttributeAccessIssue]
            raise ControlRequestNotSent("control_untrusted", "control socket is not owned by the current user")
        if expected_pid is not None:
            _verify_install_peer(_unix_peer_pid(sock), expected_pid)
        try:
            sock.sendall(payload)
            head = b""
            while len(head) < 4:
                chunk = sock.recv(4 - len(head))
                if not chunk:
                    raise ControlDeliveryUnknown("control_unavailable", "Core closed the control socket")
                head += chunk
            (size,) = struct.unpack(">I", head)
            if size > MAX_MESSAGE:
                raise ControlDeliveryUnknown("control_unavailable", "oversized reply")
            body = b""
            while len(body) < size:
                chunk = sock.recv(size - len(body))
                if not chunk:
                    raise ControlDeliveryUnknown("control_unavailable", "Core closed the control socket")
                body += chunk
            return body
        except OSError as exc:
            raise ControlDeliveryUnknown("control_unavailable", "Core control socket response unavailable") from exc
    finally:
        sock.close()


def call(op: str, *, control_namespace: str = "portfwd", expected_pid: Optional[int] = None, **params: Any) -> Any:
    body = json.dumps({"v": 1, "op": op, **params}).encode("utf-8")
    if len(body) > MAX_MESSAGE:
        raise ControlError("bad_request", "oversized control request")
    payload = struct.pack(">I", len(body)) + body
    endpoint = control_endpoint(namespace=control_namespace)
    if sys.platform != "win32" and control_namespace == "coding-agents":
        path = Path(endpoint)
        try:
            directory, socket_info = path.parent.lstat(), path.lstat()
        except FileNotFoundError:
            raise ControlEndpointMissing("core_not_running", "Coding control socket does not exist") from None
        except OSError as exc:
            raise ControlRequestNotSent("control_unavailable", "Cannot check the Core control socket") from exc
        if (not stat.S_ISDIR(directory.st_mode) or not stat.S_ISSOCK(socket_info.st_mode)
                or any(info.st_uid != os.getuid() or info.st_mode & 0o077 for info in (directory, socket_info))):
            raise ControlRequestNotSent("control_untrusted", "Coding control socket is not private")
    roundtrip = _win_roundtrip if sys.platform == "win32" else _unix_roundtrip
    raw = roundtrip(endpoint, payload, expected_pid)
    try:
        reply: Any = json.loads(raw.decode("utf-8"))
    except ValueError as exc:
        raise ControlDeliveryUnknown("control_unavailable", "malformed reply") from exc
    if not isinstance(reply, dict) or type(reply.get("ok")) is not bool:
        raise ControlDeliveryUnknown("control_unavailable", "malformed reply")
    if not reply.get("ok"):
        raise ControlError(str(reply.get("error") or "error"), str(reply.get("message") or reply.get("error")))
    return reply.get("result")


# ---------------------------------------------------------------------- 命令

def _print_table(rows: List[List[str]], header: List[str]) -> None:
    widths = [max(len(str(r[i])) for r in [header, *rows]) for i in range(len(header))]
    for row in [header, *rows]:
        print("  ".join(str(c).ljust(w) for c, w in zip(row, widths)).rstrip())


def run_ports(args: Any) -> int:
    action = getattr(args, "ports_action", None)
    as_json = bool(getattr(args, "json", False))
    try:
        if action == "export":
            result = call("export", port=args.port, name=args.name or "")
            if as_json:
                print(json.dumps(result, ensure_ascii=False))
            else:
                print(f"exported 127.0.0.1:{result['port']} as {result['export']}")
                print(f"on another device of this account: flops ports import {result['export']}")
            return 0
        if action == "import":
            result = call("import", export=args.export_id, local_port=args.local_port)
            if as_json:
                print(json.dumps(result, ensure_ascii=False))
            else:
                print(f"imported {result['export']} (device {result['remote_device']}, port {result['remote_port']})"
                      f" -> http://127.0.0.1:{result['local_port']}  [{result['import']}]")
            return 0
        if action == "revoke":
            result = call("revoke", id=args.id)
            if as_json:
                print(json.dumps(result, ensure_ascii=False))
            else:
                print(f"revoked {result['revoked']} {result.get('export', '')}")
            return 0
        if action == "ls":
            if getattr(args, "remote", False):
                items = call("remote_ls")
                if as_json:
                    print(json.dumps(items, ensure_ascii=False))
                elif not items:
                    print("no exports on this account")
                else:
                    _print_table([[i["export"], i["device_id"] + (" (this device)" if i.get("own") else ""),
                                   str(i["port"]), i.get("name") or ""] for i in items],
                                 ["EXPORT", "DEVICE", "PORT", "NAME"])
                return 0
            status = call("status")
            if as_json:
                print(json.dumps(status, ensure_ascii=False))
                return 0
            print(f"relay: {'connected ' + status['relay'] if status['connected'] else 'not connected'}"
                  + (f"  (last error: {status['last_error']})" if status.get("last_error") else ""))
            if status["exports"]:
                print("exports:")
                _print_table([[e["export"], str(e["port"]), e.get("name") or "", str(e["streams"])]
                              for e in status["exports"]], ["  EXPORT", "PORT", "NAME", "STREAMS"])
            if status["imports"]:
                print("imports:")
                _print_table([[i["import"], f"127.0.0.1:{i['local_port']}", i["export"], i["remote_device"],
                               str(i["remote_port"]), str(i["streams"])] for i in status["imports"]],
                             ["  IMPORT", "LOCAL", "EXPORT", "REMOTE DEVICE", "REMOTE PORT", "STREAMS"])
            if not status["exports"] and not status["imports"]:
                print("no exports or imports")
            return 0
    except ControlError as exc:
        if as_json:
            print(json.dumps({"ok": False, "error": exc.code, "message": exc.message}, ensure_ascii=False))
        else:
            print(f"[ports] {exc.code}: {exc.message}", file=sys.stderr)
        return 2 if exc.code in ("core_not_running", "control_unavailable", "control_untrusted") else 1
    print("usage: flops ports {export,import,ls,revoke} ...", file=sys.stderr)
    return 2


def add_ports_parser(sub: Any) -> None:
    ports = sub.add_parser(
        "ports",
        help="Private port forwarding between your own registered devices (does not auto-start Core)",
        description=(
            "把本机一个回环开发服务端口导出给同账号的其它已注册设备，或把它们的导出导入到本机 127.0.0.1。\n"
            "只经 Core 的本机私有控制通道操作（仅当前 OS 用户可用），不走 Core HTTP API。"
        ),
    )
    psub = ports.add_subparsers(dest="ports_action", required=True, metavar="<action>")
    p_exp = psub.add_parser("export", help="Export one loopback dev-server port of this machine")
    p_exp.add_argument("port", type=int)
    p_exp.add_argument("--name", default="")
    p_exp.add_argument("--json", action="store_true")
    p_imp = psub.add_parser("import", help="Import another device's export onto 127.0.0.1 here")
    p_imp.add_argument("export_id")
    p_imp.add_argument("--local-port", type=int, default=None, help="default: same port number as the export")
    p_imp.add_argument("--json", action="store_true")
    p_ls = psub.add_parser("ls", help="List this Core's exports and imports")
    p_ls.add_argument("--remote", action="store_true", help="list exports available on this account")
    p_ls.add_argument("--json", action="store_true")
    p_rev = psub.add_parser("revoke", help="Revoke an export (id or port) or an import (id or local port)")
    p_rev.add_argument("id")
    p_rev.add_argument("--json", action="store_true")

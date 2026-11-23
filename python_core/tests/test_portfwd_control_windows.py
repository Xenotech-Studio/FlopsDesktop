"""端口转发控制管道的 Windows 实测：真实 DACL 与内核访问检查，不是 chmod。

不新建系统账号：用三种「不是当前用户」的令牌在线程上模拟，让内核对真实管道对象做访问检查——
  - 受限令牌：当前用户 SID 改成 deny-only（等价于「另一个账号」去匹配只授当前用户的 DACL）；
  - 匿名令牌（NT AUTHORITY\\ANONYMOUS LOGON）；
  - 低完整性令牌（同用户，但沙箱级别；管道默认 Medium + No-Write-Up）。
另测远程路径（\\\\localhost\\pipe\\…，经 SMB 即「远程客户端」）与管道名抢注。
"""
from __future__ import annotations

import ctypes
import sys
import threading
import uuid
from ctypes import wintypes
from pathlib import Path
from typing import Any, Callable, Dict, Optional

import pytest

pytestmark = pytest.mark.skipif(sys.platform != "win32", reason="Windows ACL behaviour")

if sys.platform == "win32":
    from python_core.portfwd import winsec
    from python_core.portfwd.control import ControlServer, control_endpoint

    k32 = ctypes.WinDLL("kernel32", use_last_error=True)
    adv = ctypes.WinDLL("advapi32", use_last_error=True)
    k32.GetCurrentThread.restype = wintypes.HANDLE
    adv.OpenProcessToken.argtypes = [wintypes.HANDLE, wintypes.DWORD, ctypes.POINTER(wintypes.HANDLE)]
    adv.DuplicateTokenEx.argtypes = [wintypes.HANDLE, wintypes.DWORD, wintypes.LPVOID, ctypes.c_int, ctypes.c_int,
                                     ctypes.POINTER(wintypes.HANDLE)]
    adv.CreateRestrictedToken.argtypes = [wintypes.HANDLE, wintypes.DWORD, wintypes.DWORD, wintypes.LPVOID,
                                          wintypes.DWORD, wintypes.LPVOID, wintypes.DWORD, wintypes.LPVOID,
                                          ctypes.POINTER(wintypes.HANDLE)]
    adv.SetThreadToken.argtypes = [wintypes.LPVOID, wintypes.HANDLE]
    adv.ImpersonateAnonymousToken.argtypes = [wintypes.HANDLE]
    adv.SetTokenInformation.argtypes = [wintypes.HANDLE, ctypes.c_int, wintypes.LPVOID, wintypes.DWORD]
    adv.ConvertStringSidToSidW.argtypes = [wintypes.LPCWSTR, ctypes.POINTER(wintypes.LPVOID)]
    adv.GetTokenInformation.argtypes = [wintypes.HANDLE, ctypes.c_int, wintypes.LPVOID, wintypes.DWORD,
                                        ctypes.POINTER(wintypes.DWORD)]

TOKEN_ALL = 0xF01FF
SECURITY_IMPERSONATION = 2
TOKEN_IMPERSONATION = 2
TOKEN_PRIMARY = 1
TOKEN_INTEGRITY_LEVEL = 25
SE_GROUP_INTEGRITY = 0x20


class _SidAndAttr(ctypes.Structure):
    _fields_ = [("Sid", wintypes.LPVOID), ("Attributes", wintypes.DWORD)]


def _process_token() -> int:
    tok = wintypes.HANDLE()
    assert adv.OpenProcessToken(k32.GetCurrentProcess(), TOKEN_ALL, ctypes.byref(tok)), ctypes.get_last_error()
    return int(tok.value or 0)


def _to_impersonation(primary: int) -> int:
    out = wintypes.HANDLE()
    assert adv.DuplicateTokenEx(primary, TOKEN_ALL, None, SECURITY_IMPERSONATION, TOKEN_IMPERSONATION,
                                ctypes.byref(out)), ctypes.get_last_error()
    return int(out.value or 0)


def restricted_user_token() -> int:
    """当前用户 SID 置为 deny-only：DACL 里只授当前用户的那条允许 ACE 对它不再生效。"""
    base = _process_token()
    size = wintypes.DWORD(0)
    adv.GetTokenInformation(base, 1, None, 0, ctypes.byref(size))
    buf = ctypes.create_string_buffer(size.value)
    assert adv.GetTokenInformation(base, 1, buf, size, ctypes.byref(size))
    user = _SidAndAttr.from_buffer(buf)
    disable = (_SidAndAttr * 1)(_SidAndAttr(user.Sid, 0))
    restricted = wintypes.HANDLE()
    assert adv.CreateRestrictedToken(base, 0, 1, disable, 0, None, 0, None, ctypes.byref(restricted)), \
        ctypes.get_last_error()
    return _to_impersonation(int(restricted.value or 0))


def low_integrity_token() -> int:
    dup = wintypes.HANDLE()
    assert adv.DuplicateTokenEx(_process_token(), TOKEN_ALL, None, SECURITY_IMPERSONATION, TOKEN_PRIMARY,
                                ctypes.byref(dup))
    sid = wintypes.LPVOID()
    assert adv.ConvertStringSidToSidW("S-1-16-4096", ctypes.byref(sid))
    label = _SidAndAttr(sid, SE_GROUP_INTEGRITY)
    assert adv.SetTokenInformation(dup, TOKEN_INTEGRITY_LEVEL, ctypes.byref(label),
                                   ctypes.sizeof(label) + 64), ctypes.get_last_error()
    return _to_impersonation(int(dup.value or 0))


def on_thread(fn: Callable[[], Any], token: Optional[int] = None, anonymous: bool = False) -> Dict[str, Any]:
    """在独立线程上（可选）换上模拟令牌执行 fn，结束即 RevertToSelf；返回值或 OSError。"""
    out: Dict[str, Any] = {}

    def run() -> None:
        try:
            if anonymous:
                assert adv.ImpersonateAnonymousToken(k32.GetCurrentThread()), ctypes.get_last_error()
            elif token is not None:
                assert adv.SetThreadToken(None, token), ctypes.get_last_error()
            out["value"] = fn()
        except OSError as exc:
            out["error"] = exc
        finally:
            adv.RevertToSelf()

    t = threading.Thread(target=run)
    t.start()
    t.join(10)
    return out


class _StubManager:
    def status(self) -> Dict[str, Any]:
        return {"connected": False, "exports": [], "imports": []}

    def __getattr__(self, name: str) -> Any:
        raise AssertionError(f"unexpected manager call {name}")


@pytest.fixture
def control(tmp_path: Path):
    server = ControlServer(_StubManager(), tmp_path / ".flops-desktop")  # type: ignore[arg-type]
    assert server.start(), server.error
    yield server
    server.stop()


def _roundtrip(endpoint: str) -> Dict[str, Any]:
    import json
    import struct

    handle = winsec.open_pipe_client(endpoint, timeout_s=2)
    try:
        body = json.dumps({"v": 1, "op": "status"}).encode()
        winsec.write_all(handle, struct.pack(">I", len(body)) + body)
        import time
        (n,) = struct.unpack(">I", winsec.read_exact(handle, 4, time.monotonic() + 5))
        return json.loads(winsec.read_exact(handle, n, time.monotonic() + 5))
    finally:
        winsec.close_handle(handle)


def test_pipe_dacl_is_owner_only_and_denies_network():
    sid = winsec.current_user_sid()
    name = rf"\\.\pipe\flops-portfwd-test-{uuid.uuid4().hex}"
    handle = winsec.create_pipe(name, first=True)
    try:
        sddl = winsec.object_sddl(handle)
    finally:
        winsec.close_handle(handle)
    # 实际生效的安全描述符：受保护 DACL，只有当前用户的允许 ACE + 对 NETWORK 的拒绝；无 Everyone / SYSTEM / Admins。
    assert sddl == f"O:{sid}D:P(A;;FA;;;{sid})(D;;FA;;;NU)"


def test_same_user_can_use_control_channel(control: ControlServer):
    reply = _roundtrip(control.endpoint)
    assert reply == {"ok": True, "result": {"connected": False, "exports": [], "imports": []}}


def test_other_principal_restricted_token_is_denied(control: ControlServer):
    res = on_thread(lambda: winsec.open_pipe_client(control.endpoint, timeout_s=1), token=restricted_user_token())
    assert "error" in res and res["error"].winerror == winsec.ERROR_ACCESS_DENIED, res


def test_anonymous_is_denied(control: ControlServer):
    res = on_thread(lambda: winsec.open_pipe_client(control.endpoint, timeout_s=1), anonymous=True)
    assert "error" in res and res["error"].winerror == winsec.ERROR_ACCESS_DENIED, res


def test_low_integrity_same_user_is_denied(control: ControlServer):
    res = on_thread(lambda: winsec.open_pipe_client(control.endpoint, timeout_s=1), token=low_integrity_token())
    assert "error" in res and res["error"].winerror == winsec.ERROR_ACCESS_DENIED, res


def test_remote_path_is_rejected(control: ControlServer):
    remote = control.endpoint.replace(r"\\.\pipe", r"\\localhost\pipe", 1)
    try:
        handle = winsec.open_pipe_client(remote, timeout_s=1)
    except OSError as exc:
        if exc.winerror in (53, 67, 1231):  # 本机没开 SMB Server：这条路径本身就不可达
            pytest.skip(f"SMB loopback unavailable: {exc}")
        # 5 = NETWORK 显式拒绝 ACE；233/231 = PIPE_REJECT_REMOTE_CLIENTS
        assert exc.winerror in (winsec.ERROR_ACCESS_DENIED, 233, 231), exc
        return
    winsec.close_handle(handle)
    pytest.fail("remote client reached the control pipe")


def test_squatted_pipe_name_disables_control_instead_of_sharing(tmp_path: Path):
    base = tmp_path / ".flops-desktop"
    squatter = winsec.create_pipe(control_endpoint(base), first=True)
    try:
        server = ControlServer(_StubManager(), base)  # type: ignore[arg-type]
        assert server.start() is False
        assert "unavailable" in server.error
    finally:
        winsec.close_handle(squatter)


def test_cli_derives_same_endpoint_as_core(tmp_path: Path):
    sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "python_cli"))
    import ports_cli

    base = tmp_path / ".flops-desktop"
    assert ports_cli.control_endpoint(base) == control_endpoint(base)
    assert ports_cli.current_user_sid() == winsec.current_user_sid()


def test_control_unrestricted_impersonation_still_allowed(control: ControlServer):
    """对照组：同一套线程模拟机制，换成未受限的本人令牌就能连上——上面的拒绝来自令牌差异本身。"""
    res = on_thread(lambda: _roundtrip(control.endpoint), token=_to_impersonation(_process_token()))
    assert res.get("value", {}).get("ok") is True, res

"""Port-forward-only Ed25519 device credential.

The credential is separate from executor authentication.  It is created only
by the explicit ``flops ports pair`` operation and proves possession for each
relay connection.  On Windows the private bytes are protected with DPAPI for
the current OS user; on Unix the containing directory/file are owner-only.
"""
from __future__ import annotations

import base64
import ctypes
import json
import os
import stat
import sys
from ctypes import wintypes
from pathlib import Path
from typing import Any

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

MAX_CHALLENGE_BYTES = 512


class DeviceKeyError(Exception):
    pass


def _b64(raw: bytes) -> str:
    return base64.b64encode(raw).decode("ascii")


def _unb64(value: Any) -> bytes:
    if not isinstance(value, str) or len(value) > 4096:
        raise DeviceKeyError("invalid device key")
    try:
        return base64.b64decode(value.encode("ascii"), validate=True)
    except (ValueError, UnicodeEncodeError):
        raise DeviceKeyError("invalid device key") from None


if sys.platform == "win32":
    class _Blob(ctypes.Structure):
        _fields_ = [("size", wintypes.DWORD), ("data", ctypes.POINTER(ctypes.c_ubyte))]

    _crypt32 = ctypes.WinDLL("crypt32", use_last_error=True)
    _kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    _crypt32.CryptProtectData.argtypes = [ctypes.POINTER(_Blob), wintypes.LPCWSTR,
                                          ctypes.POINTER(_Blob), wintypes.LPVOID,
                                          wintypes.LPVOID, wintypes.DWORD, ctypes.POINTER(_Blob)]
    _crypt32.CryptProtectData.restype = wintypes.BOOL
    _crypt32.CryptUnprotectData.argtypes = [ctypes.POINTER(_Blob), ctypes.POINTER(wintypes.LPWSTR),
                                            ctypes.POINTER(_Blob), wintypes.LPVOID,
                                            wintypes.LPVOID, wintypes.DWORD, ctypes.POINTER(_Blob)]
    _crypt32.CryptUnprotectData.restype = wintypes.BOOL
    _kernel32.LocalFree.argtypes = [wintypes.HLOCAL]

    def _blob(raw: bytes) -> tuple[_Blob, Any]:
        buf = (ctypes.c_ubyte * len(raw)).from_buffer_copy(raw)
        return _Blob(len(raw), ctypes.cast(buf, ctypes.POINTER(ctypes.c_ubyte))), buf

    def _protect(raw: bytes) -> bytes:
        source, _keep = _blob(raw)
        entropy, _keep_entropy = _blob(b"flops-portfwd-device-key-v1")
        out = _Blob()
        if not _crypt32.CryptProtectData(ctypes.byref(source), "Flops port-forward device key",
                                         ctypes.byref(entropy), None, None, 0x1,
                                         ctypes.byref(out)):
            raise DeviceKeyError(f"DPAPI protect failed: {ctypes.get_last_error()}")
        try:
            return ctypes.string_at(out.data, out.size)
        finally:
            _kernel32.LocalFree(ctypes.cast(out.data, wintypes.HLOCAL))

    def _unprotect(raw: bytes) -> bytes:
        source, _keep = _blob(raw)
        entropy, _keep_entropy = _blob(b"flops-portfwd-device-key-v1")
        out = _Blob()
        if not _crypt32.CryptUnprotectData(ctypes.byref(source), None, ctypes.byref(entropy),
                                           None, None, 0x1, ctypes.byref(out)):
            raise DeviceKeyError(f"DPAPI unprotect failed: {ctypes.get_last_error()}")
        try:
            return ctypes.string_at(out.data, out.size)
        finally:
            _kernel32.LocalFree(ctypes.cast(out.data, wintypes.HLOCAL))
else:
    def _protect(raw: bytes) -> bytes:
        return raw

    def _unprotect(raw: bytes) -> bytes:
        return raw


class DeviceCredential:
    def __init__(self, device_id: str, private: Ed25519PrivateKey) -> None:
        self.device_id = device_id
        self._private = private

    @property
    def public_key(self) -> str:
        raw = self._private.public_key().public_bytes(
            serialization.Encoding.Raw, serialization.PublicFormat.Raw)
        return _b64(raw)

    def sign_challenge(self, challenge: Any) -> str:
        raw = _unb64(challenge)
        if not raw or len(raw) > MAX_CHALLENGE_BYTES:
            raise DeviceKeyError("invalid relay challenge")
        return _b64(self._private.sign(raw))

    def private_bytes(self) -> bytes:
        return self._private.private_bytes(serialization.Encoding.Raw,
                                           serialization.PrivateFormat.Raw,
                                           serialization.NoEncryption())


class DeviceKeyStore:
    def __init__(self, config_file: str) -> None:
        self.path = Path(config_file).expanduser().resolve().parent / "portfwd" / "device-key-v1.json"

    def load(self, device_id: str) -> DeviceCredential:
        try:
            if sys.platform != "win32":
                st = os.lstat(self.path)
                if st.st_uid != os.getuid() or stat.S_IMODE(st.st_mode) & 0o077 or not stat.S_ISREG(st.st_mode):
                    raise DeviceKeyError("device key file is not private to this user")
            value: Any = json.loads(self.path.read_text(encoding="utf-8"))
            if not isinstance(value, dict) or value.get("v") != 1 or value.get("device_id") != device_id:
                raise DeviceKeyError("device key does not belong to the current device")
            private = Ed25519PrivateKey.from_private_bytes(_unprotect(_unb64(value.get("private"))))
            credential = DeviceCredential(device_id, private)
            if value.get("public_key") != credential.public_key:
                raise DeviceKeyError("device key record is inconsistent")
            return credential
        except FileNotFoundError:
            raise DeviceKeyError("device is not paired; run 'flops ports pair'") from None
        except (OSError, ValueError, TypeError, json.JSONDecodeError) as exc:
            raise DeviceKeyError(f"cannot load device key: {type(exc).__name__}") from exc

    def load_or_create(self, device_id: str) -> DeviceCredential:
        try:
            return self.load(device_id)
        except DeviceKeyError:
            if self.path.exists():
                raise
        credential = DeviceCredential(device_id, Ed25519PrivateKey.generate())
        self.path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        if sys.platform != "win32":
            os.chmod(self.path.parent, 0o700)
        body = json.dumps({"v": 1, "device_id": device_id,
                           "public_key": credential.public_key,
                           "private": _b64(_protect(credential.private_bytes()))},
                          separators=(",", ":"))
        try:
            fd = os.open(self.path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        except FileExistsError:
            return self.load(device_id)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                fh.write(body)
                fh.flush()
                os.fsync(fh.fileno())
            if sys.platform != "win32":
                os.chmod(self.path, 0o600)
        except Exception:
            try:
                self.path.unlink()
            except OSError:
                pass
            raise
        return credential

    def delete(self, device_id: str) -> None:
        # Refuse to remove a credential for a different claimed identity.
        self.load(device_id)
        self.path.unlink()


__all__ = ["DeviceCredential", "DeviceKeyError", "DeviceKeyStore"]

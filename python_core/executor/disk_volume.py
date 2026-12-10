"""Identify the volume containing a path, independently of its capacity."""

from __future__ import annotations

import ctypes
import os
import re
import stat
import struct
import sys
from typing import Optional, Tuple

VolumeIdentity = Tuple[Optional[str], Optional[str]]  # label, mount point


class _DarwinAttrList(ctypes.Structure):
    _fields_ = [
        ("bitmapcount", ctypes.c_uint16),
        ("reserved", ctypes.c_uint16),
        ("commonattr", ctypes.c_uint32),
        ("volattr", ctypes.c_uint32),
        ("dirattr", ctypes.c_uint32),
        ("fileattr", ctypes.c_uint32),
        ("forkattr", ctypes.c_uint32),
    ]


def _darwin_volume(path: str) -> VolumeIdentity:
    # <sys/attr.h>: ATTR_VOL_INFO | ATTR_VOL_MOUNTPOINT | ATTR_VOL_NAME.
    attrs = _DarwinAttrList(bitmapcount=5, volattr=0x80003000)
    buffer = ctypes.create_string_buffer(8192)
    getattrlist = ctypes.CDLL(None).getattrlist
    getattrlist.argtypes = (
        ctypes.c_char_p, ctypes.POINTER(_DarwinAttrList), ctypes.c_void_p,
        ctypes.c_size_t, ctypes.c_ulong,
    )
    if getattrlist(os.fsencode(path), ctypes.byref(attrs), buffer, len(buffer), 0) != 0:
        return None, None

    raw = buffer.raw
    length = min(struct.unpack_from("=I", raw)[0], len(raw))

    def text_at(reference: int) -> Optional[str]:
        offset, size = struct.unpack_from("=iI", raw, reference)
        start = reference + offset
        if start < 20 or size < 2 or start + size > length:
            return None
        return _utf8_text(raw[start:start + size].split(b"\0", 1)[0])

    # The kernel packs both attrreference_t entries after the 32-bit output size.
    return text_at(12), text_at(4)


def _utf8_text(value: bytes) -> Optional[str]:
    try:
        return value.decode("utf-8") or None
    except UnicodeDecodeError:
        return None


def _linux_label(source: bytes, device_number: bytes) -> Optional[str]:
    if not source.startswith(b"/dev/"):
        return None
    try:
        device = os.stat(source)
        if not stat.S_ISBLK(device.st_mode) or device_number != (
            f"{os.major(device.st_rdev)}:{os.minor(device.st_rdev)}".encode("ascii")
        ):
            return None
        names = []
        with os.scandir(b"/dev/disk/by-label") as entries:
            for entry in entries:
                try:
                    target = entry.stat()
                except OSError:
                    continue
                if stat.S_ISBLK(target.st_mode) and target.st_rdev == device.st_rdev:
                    names.append(re.sub(rb"\\x([0-9a-fA-F]{2})", lambda m: bytes([int(m[1], 16)]), entry.name))
        return _utf8_text(names[0]) if len(names) == 1 else None
    except OSError:
        return None


def _mountinfo_unescape(value: bytes) -> bytes:
    return re.sub(rb"\\(040|011|012|134)", lambda m: bytes([int(m[1], 8)]), value)


def _linux_volume(path: str) -> VolumeIdentity:
    # O_PATH avoids a directory read. Its mount ID distinguishes bind mounts,
    # which can share st_dev and even the same mount point with older mounts.
    fd = os.open(path, os.O_PATH | os.O_DIRECTORY)
    try:
        with open(f"/proc/self/fdinfo/{fd}", "rb") as info:
            mount_id = next((line.split()[1] for line in info if line.startswith(b"mnt_id:")), None)
        if mount_id is not None:
            with open("/proc/self/mountinfo", "rb") as mounts:
                for line in mounts:
                    before, _, after = line.partition(b" - ")
                    fields = before.split()
                    if fields and fields[0] == mount_id and len(fields) >= 5:
                        fs = after.split()
                        label = _linux_label(_mountinfo_unescape(fs[1]), fields[2]) if len(fs) >= 2 else None
                        return label, _utf8_text(_mountinfo_unescape(fields[4]))
    finally:
        os.close(fd)
    return None, None


def _windows_volume(path: str) -> VolumeIdentity:
    from ctypes import wintypes

    kernel32 = getattr(ctypes, "WinDLL")("kernel32")
    get_path = kernel32.GetVolumePathNameW
    get_path.argtypes = (wintypes.LPCWSTR, wintypes.LPWSTR, wintypes.DWORD)
    get_path.restype = wintypes.BOOL
    get_info = kernel32.GetVolumeInformationW
    get_info.argtypes = (
        wintypes.LPCWSTR, wintypes.LPWSTR, wintypes.DWORD, wintypes.LPDWORD,
        wintypes.LPDWORD, wintypes.LPDWORD, wintypes.LPWSTR, wintypes.DWORD,
    )
    get_info.restype = wintypes.BOOL
    mount = ctypes.create_unicode_buffer(32768)
    # This API follows junctions and preserves Windows mounted-folder paths.
    if not get_path(os.path.abspath(path), mount, len(mount)):
        return None, None
    label = ctypes.create_unicode_buffer(261)
    named = get_info(mount.value, label, len(label), None, None, None, None, 0)
    return (label.value or None) if named else None, mount.value or None


def volume_identity(path: str) -> VolumeIdentity:
    """Return a native label and mount point when the operating system exposes them."""
    try:
        if sys.platform == "darwin":
            return _darwin_volume(path)
        if sys.platform.startswith("linux"):
            return _linux_volume(path)
        if sys.platform == "win32":
            return _windows_volume(path)
    except (AttributeError, OSError, ValueError):
        # Procfs can be unavailable, and any mounted path may vanish mid-query.
        pass
    return None, None

"""Cross-platform local mounted volume discovery and non-blocking usage sampling.

Design goals:
- Discover actual local mounted volumes (system volume + local/attached data
  volumes) using OS mount metadata rather than fragile path heuristics.
- Exclude virtual/kernel/package/optical/network/cloud-provider global shared
  mounts and container single-file or subpath bind mounts.
- Deduplicate by backing OS device identity (never by total_bytes alone, so two
  identical-size physical disks stay distinct).
- Bound every usage probe with a timeout and hung-mount cooldown so stale mounts
  can never hang the 3-second performance sampler or leak unbounded threads.
- Report unavailable usage honestly as None (never fabricate 0%).
"""

from __future__ import annotations

import ctypes
from dataclasses import dataclass
import os
import platform
import re
import shutil
import stat
import threading
import time
from typing import Any, Callable, Optional, Sequence

from .disk_volume import volume_identity

MAX_VOLUMES = 64
DEFAULT_PROBE_TIMEOUT_S = 1.5
HUNG_MOUNT_COOLDOWN_S = 60.0

# Linux filesystems that represent real local block/volume storage.
_LINUX_LOCAL_FS_TYPES = frozenset({
    "ext2", "ext3", "ext4", "xfs", "btrfs", "zfs", "f2fs", "jfs", "reiserfs",
    "vfat", "msdos", "fat", "fat32", "exfat", "ntfs", "ntfs3", "fuseblk",
    "nilfs2", "bcachefs", "ufs",
})

# Explicitly excluded pseudo, kernel, package-image, and remote/provider-global FS types.
_LINUX_EXCLUDED_FS_TYPES = frozenset({
    "proc", "sysfs", "devtmpfs", "devpts", "tmpfs", "ramfs", "cgroup", "cgroup2",
    "pstore", "bpf", "securityfs", "debugfs", "tracefs", "configfs", "fusectl",
    "hugetlbfs", "mqueue", "autofs", "binfmt_misc", "nsfs", "rpc_pipefs", "nfsd",
    "efivarfs", "selinuxfs", "lxcfs", "fuse.lxcfs", "fuse.portal", "fuse.gvfsd-fuse",
    "fuse.doc", "fuse.snapfuse", "squashfs", "iso9660", "udf", "erofs", "cramfs",
    "romfs", "nfs", "nfs4", "cifs", "smb", "smb2", "smb3", "smbfs", "ceph",
    "fuse.ceph", "glusterfs", "fuse.glusterfs", "lustre", "gpfs", "beegfs",
    "juicefs", "fuse.juicefs", "fuse.sshfs", "fuse.s3fs", "fuse.ossfs",
    "fuse.cosfs", "fuse.gcsfuse", "fuse.rclone", "9p", "virtiofs", "afs",
    "ncpfs", "ocfs2", "gfs2", "davfs", "webdav", "panfs",
})

# Non-user OS runtime/firmware mount trees on Linux (never skips "/").
_LINUX_INTERNAL_MOUNT_PREFIXES = (
    "/boot", "/proc", "/sys", "/dev", "/run", "/snap",
    "/var/lib/docker", "/var/lib/containerd", "/var/lib/kubelet", "/var/snap",
)

# Virtual/non-disk block device prefixes under /dev/ on Linux.
_LINUX_IGNORED_DEV_PREFIXES = (
    "/dev/loop", "/dev/ram", "/dev/zram", "/dev/sr", "/dev/fd",
)

# macOS local filesystem types (when browsable and local).
_DARWIN_LOCAL_FS_TYPES = frozenset({
    "apfs", "hfs", "hfs+", "hfsplus", "exfat", "msdos", "ntfs", "lifs", "ufs", "zfs",
})

_DARWIN_EXCLUDED_FS_TYPES = frozenset({
    "smbfs", "afpfs", "nfs", "webdav", "autofs", "devfs", "nullfs", "fdesc",
    "volfs", "mtmfs", "cd9660", "udf", "osxfuse", "macfuse",
})

# Apple internal APFS helper, Cryptex, Recovery, Time Machine, and Simulator
# runtime image mount namespaces (never user data disks; "/" represents the
# system APFS container).
_DARWIN_INTERNAL_MOUNT_PREFIXES = (
    "/System/Volumes",
    "/System/Cryptexes",
    "/Library/Developer/CoreSimulator",
    "/Volumes/Recovery",
    "/Volumes/.timemachine",
    "/private/preboot",
    "/private/var/vm",
    "/dev",
    "/net",
    "/home",
)

# Win32 GetDriveTypeW constants.
_DRIVE_REMOVABLE = 2
_DRIVE_FIXED = 3


@dataclass(frozen=True)
class VolumeCandidate:
    id: str
    mountpoint: str
    name: str
    fs_type: Optional[str]
    is_system: bool
    removable: bool = False


def _mountinfo_unescape(value: str) -> str:
    return re.sub(r"\\(040|011|012|134)", lambda m: chr(int(m.group(1), 8)), value)


def _is_under_prefix(mountpoint: str, prefixes: Sequence[str]) -> bool:
    for prefix in prefixes:
        if mountpoint == prefix or mountpoint.startswith(prefix + "/"):
            return True
    return False


def _scan_dev_disk_links(directory: str) -> dict[str, str]:
    """Map Linux 'major:minor' strings to unique /dev/disk/by-{uuid,label} names."""
    by_rdev: dict[str, list[str]] = {}
    try:
        with os.scandir(directory) as entries:
            for entry in entries:
                try:
                    target = entry.stat()
                except OSError:
                    continue
                if not stat.S_ISBLK(target.st_mode):
                    continue
                key = f"{os.major(target.st_rdev)}:{os.minor(target.st_rdev)}"
                decoded = re.sub(
                    r"\\x([0-9a-fA-F]{2})",
                    lambda m: bytes([int(m.group(1), 16)]).decode("utf-8", errors="replace"),
                    entry.name,
                )
                by_rdev.setdefault(key, []).append(decoded)
    except OSError:
        return {}
    return {k: v[0] for k, v in by_rdev.items() if len(v) == 1}


def _linux_mount_priority(mountpoint: str) -> tuple[int, int, str]:
    return (0 if mountpoint == "/" else 1, len(mountpoint), mountpoint)


def _parse_linux_mountinfo(
    lines: Sequence[str],
    *,
    is_dir: Callable[[str], bool] = os.path.isdir,
    realpath: Callable[[str], str] = os.path.realpath,
    uuid_by_rdev: Optional[dict[str, str]] = None,
    label_by_rdev: Optional[dict[str, str]] = None,
) -> list[VolumeCandidate]:
    """Filter /proc/self/mountinfo into canonical local mounted volumes."""
    if uuid_by_rdev is None:
        uuid_by_rdev = _scan_dev_disk_links("/dev/disk/by-uuid")
    if label_by_rdev is None:
        label_by_rdev = _scan_dev_disk_links("/dev/disk/by-label")

    # Map dedup_key -> (priority, VolumeCandidate)
    chosen: dict[str, tuple[tuple[int, int, str], VolumeCandidate]] = {}

    for raw_line in lines:
        line = raw_line.strip()
        if not line or " - " not in line:
            continue
        before, _, after = line.partition(" - ")
        before_fields = before.split()
        after_fields = after.split()
        if len(before_fields) < 5 or len(after_fields) < 2:
            continue

        major_minor = before_fields[2]
        mount_root = _mountinfo_unescape(before_fields[3])
        mountpoint = _mountinfo_unescape(before_fields[4])
        fs_type = after_fields[0].lower()
        source = _mountinfo_unescape(after_fields[1])

        is_root_mount = mountpoint == "/"

        if fs_type in _LINUX_EXCLUDED_FS_TYPES:
            continue
        if fs_type in ("overlay", "overlayfs"):
            if not is_root_mount:
                continue
        elif fs_type not in _LINUX_LOCAL_FS_TYPES:
            continue

        if not is_root_mount:
            if _is_under_prefix(mountpoint, _LINUX_INTERNAL_MOUNT_PREFIXES):
                continue
            # Require a real local block device (or ZFS dataset) for non-root mounts.
            if fs_type != "zfs":
                if not source.startswith("/dev/"):
                    continue
                if any(source.startswith(p) for p in _LINUX_IGNORED_DEV_PREFIXES):
                    continue
            # Exclude single-file bind mounts and host-disk subpath bind mounts
            # (e.g. Docker /etc/hosts or cloud-provider tenant subdir binds).
            # Btrfs mounts real subvolumes with mount_root like "/@" or "/@home".
            if mount_root != "/" and not (fs_type == "btrfs" and mount_root.startswith("/")):
                continue
            try:
                if not is_dir(mountpoint):
                    continue
            except OSError:
                continue

        canonical_source = source
        if source.startswith("/dev/"):
            try:
                canonical_source = realpath(source)
            except OSError:
                canonical_source = source
            if not is_root_mount and any(
                canonical_source.startswith(p) for p in _LINUX_IGNORED_DEV_PREFIXES
            ):
                continue

        # Deduplicate by kernel backing device identity (major:minor for block
        # mounts; canonical source or mountpoint for overlay/zfs).
        if fs_type in ("overlay", "overlayfs"):
            dedup_key = f"mount:{mountpoint}"
        elif fs_type == "zfs":
            dedup_key = f"zfs:{source}"
        elif major_minor and not major_minor.startswith("0:"):
            dedup_key = f"dev:{major_minor}"
        else:
            dedup_key = f"src:{canonical_source}"

        vol_uuid = uuid_by_rdev.get(major_minor)
        if vol_uuid:
            vol_id = f"uuid:{vol_uuid}"[:128]
        elif major_minor and not major_minor.startswith("0:") and fs_type not in ("overlay", "overlayfs"):
            vol_id = f"dev:{major_minor}"[:128]
        else:
            vol_id = f"mount:{mountpoint}"[:128]

        label = label_by_rdev.get(major_minor)
        name = (label or mountpoint)[:256]

        candidate = VolumeCandidate(
            id=vol_id,
            mountpoint=mountpoint[:512],
            name=name,
            fs_type=fs_type[:64],
            is_system=is_root_mount,
        )
        prio = _linux_mount_priority(mountpoint)
        existing = chosen.get(dedup_key)
        if existing is None or prio < existing[0]:
            chosen[dedup_key] = (prio, candidate)

    volumes = [entry[1] for entry in chosen.values()]
    # Fallback: ensure root "/" is present on exotic container filesystems.
    if not any(v.mountpoint == "/" for v in volumes):
        try:
            if is_dir("/"):
                volumes.append(VolumeCandidate(
                    id="mount:/",
                    mountpoint="/",
                    name="/",
                    fs_type=None,
                    is_system=True,
                ))
        except OSError:
            pass
    return volumes


def _discover_linux_volumes() -> list[VolumeCandidate]:
    try:
        with open("/proc/self/mountinfo", encoding="utf-8", errors="replace") as handle:
            lines = handle.readlines()
    except OSError:
        lines = []
    return _parse_linux_mountinfo(lines)


def _filter_darwin_partitions(
    partitions: Sequence[Any],
    *,
    identity_fn: Callable[[str], tuple[Optional[str], Optional[str]]] = volume_identity,
    stat_fn: Callable[[str], Any] = os.stat,
) -> list[VolumeCandidate]:
    """Filter macOS mounted partitions using kernel nobrowse/local flags."""
    chosen: dict[str, tuple[tuple[int, int, str], VolumeCandidate]] = {}

    for part in partitions:
        mountpoint = str(getattr(part, "mountpoint", "") or "")
        if not mountpoint:
            continue
        fs_type = str(getattr(part, "fstype", "") or "").lower()
        opts = {opt.strip().lower() for opt in str(getattr(part, "opts", "") or "").split(",") if opt.strip()}
        device = str(getattr(part, "device", "") or "")
        is_root = mountpoint == "/"

        if not is_root:
            # macOS kernel sets MNT_DONTBROWSE on internal APFS helpers (Preboot,
            # Update, VM, Hardware, iSCPreboot, xarts, Data), Recovery, Cryptex,
            # Time Machine, and Simulator volumes. Note: psutil emits "dontbrowse"
            # (whereas mount(8) prints "nobrowse"), so check both.
            if "dontbrowse" in opts or "nobrowse" in opts:
                continue
            # Require MNT_LOCAL when mount options are present to exclude remote
            # or virtual non-local mounts regardless of filesystem name.
            if opts and "local" not in opts:
                continue
            if _is_under_prefix(mountpoint, _DARWIN_INTERNAL_MOUNT_PREFIXES):
                continue
            if mountpoint.startswith("/Volumes/"):
                vol_seg = mountpoint[len("/Volumes/"):].split("/", 1)[0]
                if vol_seg.startswith(".") or vol_seg.startswith("com.apple.TimeMachine"):
                    continue
            if fs_type in _DARWIN_EXCLUDED_FS_TYPES or fs_type.startswith("fuse"):
                continue
            if fs_type and fs_type not in _DARWIN_LOCAL_FS_TYPES:
                continue

        dedup_key = f"mount:{mountpoint}"
        try:
            st = stat_fn(mountpoint)
            if not is_root and not stat.S_ISDIR(st.st_mode):
                continue
            if getattr(st, "st_dev", None) is not None:
                dedup_key = f"dev:{st.st_dev}"
        except OSError:
            if not is_root:
                continue
        if device and dedup_key.startswith("mount:") and not is_root:
            dedup_key = f"src:{device}"

        label = None
        try:
            label, _ = identity_fn(mountpoint)
        except Exception:
            label = None
        fallback_name = "/" if is_root else (os.path.basename(mountpoint.rstrip("/")) or mountpoint)
        name = (label or fallback_name)[:256]

        candidate = VolumeCandidate(
            id=f"mount:{mountpoint}"[:128],
            mountpoint=mountpoint[:512],
            name=name,
            fs_type=(fs_type or None) and fs_type[:64],
            is_system=is_root,
        )
        prio = (0 if is_root else 1, len(mountpoint), mountpoint)
        existing = chosen.get(dedup_key)
        if existing is None or prio < existing[0]:
            chosen[dedup_key] = (prio, candidate)

    volumes = [entry[1] for entry in chosen.values()]
    if not any(v.mountpoint == "/" for v in volumes):
        label = None
        try:
            label, _ = identity_fn("/")
        except Exception:
            label = None
        volumes.append(VolumeCandidate(
            id="mount:/",
            mountpoint="/",
            name=(label or "/")[:256],
            fs_type="apfs",
            is_system=True,
        ))
    return volumes


def _discover_darwin_volumes() -> list[VolumeCandidate]:
    import psutil

    try:
        parts = psutil.disk_partitions(all=False)
    except OSError:
        parts = []
    return _filter_darwin_partitions(parts)


def _filter_windows_drives(
    drives: Sequence[str],
    *,
    get_drive_type: Callable[[str], int],
    get_volume_guid: Callable[[str], Optional[str]],
    get_volume_info: Callable[[str], tuple[Optional[str], Optional[str]]],
    system_drive: str = "C:",
) -> list[VolumeCandidate]:
    """Filter Windows logical drives to fixed and ready removable local volumes."""
    norm_sys = system_drive.rstrip("\\/").upper()
    seen: set[str] = set()
    volumes: list[VolumeCandidate] = []

    for raw in drives:
        mountpoint = raw.strip()
        if not mountpoint:
            continue
        if not mountpoint.endswith("\\"):
            mountpoint += "\\"
        drive_type = get_drive_type(mountpoint)
        if drive_type not in (_DRIVE_FIXED, _DRIVE_REMOVABLE):
            continue

        guid = get_volume_guid(mountpoint)
        vol_id = (guid or f"mount:{mountpoint.upper()}")[:128]
        dedup_key = vol_id.lower()
        if dedup_key in seen:
            continue
        seen.add(dedup_key)

        label, fs_type = get_volume_info(mountpoint)
        drive_letter = mountpoint.rstrip("\\")
        display_name = f"{label} ({drive_letter})" if label else drive_letter
        is_sys = drive_letter.upper() == norm_sys

        volumes.append(VolumeCandidate(
            id=vol_id,
            mountpoint=mountpoint[:512],
            name=display_name[:256],
            fs_type=fs_type[:64] if fs_type else None,
            is_system=is_sys,
            removable=(drive_type == _DRIVE_REMOVABLE),
        ))
    return volumes


def _discover_windows_volumes() -> list[VolumeCandidate]:
    from ctypes import wintypes

    kernel32 = getattr(ctypes, "WinDLL")("kernel32")

    get_drives = kernel32.GetLogicalDriveStringsW
    get_drives.argtypes = (wintypes.DWORD, wintypes.LPWSTR)
    get_drives.restype = wintypes.DWORD

    get_type = kernel32.GetDriveTypeW
    get_type.argtypes = (wintypes.LPCWSTR,)
    get_type.restype = wintypes.UINT

    get_guid = kernel32.GetVolumeNameForVolumeMountPointW
    get_guid.argtypes = (wintypes.LPCWSTR, wintypes.LPWSTR, wintypes.DWORD)
    get_guid.restype = wintypes.BOOL

    get_info = kernel32.GetVolumeInformationW
    get_info.argtypes = (
        wintypes.LPCWSTR, wintypes.LPWSTR, wintypes.DWORD, wintypes.LPDWORD,
        wintypes.LPDWORD, wintypes.LPDWORD, wintypes.LPWSTR, wintypes.DWORD,
    )
    get_info.restype = wintypes.BOOL

    buf = ctypes.create_unicode_buffer(1024)
    length = get_drives(len(buf), buf)
    raw = buf[:length] if length else ""
    drives = [d for d in raw.split("\x00") if d]

    def _guid(root: str) -> Optional[str]:
        out = ctypes.create_unicode_buffer(128)
        return out.value if get_guid(root, out, len(out)) and out.value else None

    def _info(root: str) -> tuple[Optional[str], Optional[str]]:
        label = ctypes.create_unicode_buffer(261)
        fs_name = ctypes.create_unicode_buffer(261)
        if not get_info(root, label, len(label), None, None, None, fs_name, len(fs_name)):
            return None, None
        return (label.value or None), (fs_name.value or None)

    return _filter_windows_drives(
        drives,
        get_drive_type=lambda r: int(get_type(r)),
        get_volume_guid=_guid,
        get_volume_info=_info,
        system_drive=os.environ.get("SystemDrive", "C:"),
    )


def discover_volumes(system_name: Optional[str] = None) -> list[VolumeCandidate]:
    """Discover effective local mounted volumes for the current platform."""
    sys_name = system_name or platform.system()
    try:
        if sys_name == "Linux":
            return _discover_linux_volumes()
        if sys_name == "Darwin":
            return _discover_darwin_volumes()
        if sys_name == "Windows":
            return _discover_windows_volumes()
    except Exception:
        return []
    return []


def _usage_tuple(usage_obj: Any) -> tuple[Optional[int], Optional[int], Optional[int], Optional[float]]:
    try:
        total = int(usage_obj.total)
        used = int(usage_obj.used)
        free = int(usage_obj.free)
    except (AttributeError, TypeError, ValueError):
        return None, None, None, None
    if total <= 0 or used < 0 or free < 0:
        return None, None, None, None
    clamped_used = min(used, total)
    pct = round(max(0.0, min(100.0, 100.0 * clamped_used / total)), 1)
    return total, clamped_used, min(free, total), pct


class VolumeSampler:
    """Non-blocking volume usage sampler with bounded probe timeout & cooldown."""

    def __init__(
        self,
        *,
        discover_fn: Callable[[], list[VolumeCandidate]] = discover_volumes,
        usage_fn: Callable[[str], Any] = shutil.disk_usage,
        probe_timeout_s: float = DEFAULT_PROBE_TIMEOUT_S,
        hung_cooldown_s: float = HUNG_MOUNT_COOLDOWN_S,
        clock_fn: Callable[[], float] = time.monotonic,
    ) -> None:
        self._discover_fn = discover_fn
        self._usage_fn = usage_fn
        self._probe_timeout_s = max(0.05, float(probe_timeout_s))
        self._hung_cooldown_s = max(1.0, float(hung_cooldown_s))
        self._clock_fn = clock_fn
        self._hung: dict[str, tuple[float, threading.Thread]] = {}

    def _probe_usage(self, mountpoint: str) -> tuple[Optional[int], Optional[int], Optional[int], Optional[float]]:
        now = self._clock_fn()
        hung_entry = self._hung.get(mountpoint)
        if hung_entry is not None:
            until, stuck_thread = hung_entry
            if stuck_thread.is_alive() or now < until:
                return None, None, None, None
            del self._hung[mountpoint]

        result: dict[str, Any] = {}
        done = threading.Event()

        def _worker() -> None:
            try:
                result["usage"] = self._usage_fn(mountpoint)
            except BaseException as exc:
                result["error"] = exc
            finally:
                done.set()

        thread = threading.Thread(
            target=_worker,
            name=f"disk-probe:{mountpoint[:32]}",
            daemon=True,
        )
        thread.start()
        if not done.wait(self._probe_timeout_s):
            self._hung[mountpoint] = (now + self._hung_cooldown_s, thread)
            return None, None, None, None
        if "usage" not in result:
            return None, None, None, None
        return _usage_tuple(result["usage"])

    def sample(self) -> list[dict[str, Any]]:
        try:
            candidates = self._discover_fn()
        except Exception:
            return []

        candidates.sort(key=lambda c: (not c.is_system, c.mountpoint.lower()))
        rows: list[dict[str, Any]] = []
        seen_ids: set[str] = set()

        for candidate in candidates:
            if candidate.id in seen_ids:
                continue
            total, used, avail, pct = self._probe_usage(candidate.mountpoint)
            # Empty removable media slots (e.g. empty SD reader) are skipped.
            if candidate.removable and total is None:
                continue
            seen_ids.add(candidate.id)
            rows.append({
                "id": candidate.id,
                "mountpoint": candidate.mountpoint,
                "name": candidate.name,
                "fs_type": candidate.fs_type,
                "total_bytes": total,
                "used_bytes": used,
                "available_bytes": avail,
                "used_percent": pct,
                "is_system": candidate.is_system,
            })
            if len(rows) >= MAX_VOLUMES:
                break
        return rows

from collections import namedtuple
import os
import stat
import threading
import time

from python_core.executor.performance import PerformanceSampler
from python_core.executor.performance_volumes import (
    VolumeCandidate,
    VolumeSampler,
    _filter_darwin_partitions,
    _filter_windows_drives,
    _parse_linux_mountinfo,
    discover_volumes,
)

_Usage = namedtuple("usage", ["total", "used", "free"])
_Part = namedtuple("sdiskpart", ["device", "mountpoint", "fstype", "opts"])
_Stat = namedtuple("stat_result", ["st_mode", "st_dev"])


def test_linux_mountinfo_filters_virtual_provider_global_and_bind_mounts_while_keeping_real_volumes():
    lines = [
        # Real root volume
        "31 1 252:2 / / rw,relatime shared:1 - ext4 /dev/vda2 rw",
        # Two distinct physical NVMe disks of identical size -> MUST BOTH be kept
        "40 31 259:1 / /data1 rw,relatime - xfs /dev/nvme0n1p1 rw",
        "41 31 259:2 / /data2 rw,relatime - xfs /dev/nvme1n1p1 rw",
        # Duplicate mount of /dev/vda2 -> deduplicated in favor of "/"
        "42 31 252:2 / /mnt/root-dup rw,relatime - ext4 /dev/vda2 rw",
        # Virtual / pseudo / snap / boot / firmware
        "25 31 0:23 / /sys rw - sysfs sysfs rw",
        "29 31 0:26 / /run rw - tmpfs tmpfs rw",
        "90 31 7:0 / /snap/core22/3129 ro - squashfs /dev/loop0 ro",
        "91 31 252:1 / /boot/efi rw - vfat /dev/vda1 rw",
        "92 31 11:0 / /media/cdrom ro - iso9660 /dev/sr0 ro",
        # Docker single-file bind mounts & provider global host-pool subpath bind mount (root != "/")
        "93 31 8:1 /var/lib/docker/containers/abc/hosts /etc/hosts rw - ext4 /dev/sda1 rw",
        "94 31 8:1 /host-pool/tenant-123 /workspace rw - ext4 /dev/sda1 rw",
        # Cloud provider global / network distributed filesystems -> MUST be excluded
        "95 31 0:60 / /mnt/nfs-shared rw - nfs4 10.0.0.5:/export/global rw",
        "96 31 0:61 / /mnt/ceph-global rw - ceph 10.0.0.6:6789:/ rw",
        "97 31 0:62 / /mnt/oss rw - fuse.ossfs ossfs rw",
        "98 31 0:63 / /mnt/juice rw - fuse.juicefs JuiceFS:global rw",
        "99 31 0:64 / /mnt/virtio rw - virtiofs hostshare rw",
        # Non-root Docker overlay -> excluded
        "100 31 0:65 / /var/lib/docker/overlay2/xyz/merged rw - overlay overlay rw",
    ]
    dirs = {"/", "/data1", "/data2", "/mnt/root-dup", "/workspace", "/mnt/nfs-shared", "/mnt/ceph-global"}
    vols = _parse_linux_mountinfo(
        lines,
        is_dir=lambda p: p in dirs,
        realpath=lambda p: p,
        uuid_by_rdev={"252:2": "root-uuid", "259:1": "nvme-1", "259:2": "nvme-2"},
        label_by_rdev={"259:1": "DatasetA"},
    )
    by_mount = {v.mountpoint: v for v in vols}
    assert set(by_mount.keys()) == {"/", "/data1", "/data2"}
    assert by_mount["/"].id == "uuid:root-uuid"
    assert by_mount["/"].is_system is True
    assert by_mount["/data1"].id == "uuid:nvme-1"
    assert by_mount["/data1"].name == "DatasetA"
    assert by_mount["/data2"].id == "uuid:nvme-2"
    assert by_mount["/data2"].name == "/data2"


def test_linux_container_overlay_root_kept_without_leaking_host_file_binds():
    lines = [
        "10 1 0:50 / / rw - overlay overlay rw,lowerdir=/l,upperdir=/u",
        "11 10 8:1 /var/lib/docker/containers/1/resolv.conf /etc/resolv.conf rw - ext4 /dev/sda1 rw",
        "12 10 259:5 / /autodl-tmp rw - ext4 /dev/nvme2n1 rw",
    ]
    vols = _parse_linux_mountinfo(
        lines,
        is_dir=lambda p: p in {"/", "/autodl-tmp"},
        realpath=lambda p: p,
        uuid_by_rdev={"259:5": "tmp-nvme-uuid"},
        label_by_rdev={},
    )
    assert [(v.mountpoint, v.id, v.fs_type, v.is_system) for v in sorted(vols, key=lambda x: x.mountpoint)] == [
        ("/", "mount:/", "overlay", True),
        ("/autodl-tmp", "uuid:tmp-nvme-uuid", "ext4", False),
    ]


def test_darwin_filter_excludes_dontbrowse_apfs_helpers_simulators_recovery_and_network_shares():
    # Match real psutil.disk_partitions() opts on macOS: psutil emits "dontbrowse"
    # (NOT "nobrowse") for MNT_DONTBROWSE, and "local" for MNT_LOCAL.
    parts = [
        _Part("/dev/disk3s1s1", "/", "apfs", "ro,local,rootfs,dovolfs,journaled,multilabel"),
        _Part("/dev/disk3s5", "/System/Volumes/Data", "apfs", "rw,local,dovolfs,dontbrowse,journaled"),
        _Part("/dev/disk3s6", "/System/Volumes/VM", "apfs", "rw,local,dontbrowse,noexec,nosuid"),
        _Part("/dev/disk3s2", "/System/Volumes/Preboot", "apfs", "rw,local,dontbrowse,journaled"),
        _Part("/dev/disk3s4", "/System/Volumes/Update", "apfs", "rw,local,dontbrowse,journaled"),
        _Part("/dev/disk1s2", "/System/Volumes/xarts", "apfs", "rw,local,dontbrowse"),
        _Part("/dev/disk1s1", "/System/Volumes/iSCPreboot", "apfs", "rw,local,dontbrowse"),
        _Part("/dev/disk1s3", "/System/Volumes/Hardware", "apfs", "rw,local,dontbrowse"),
        _Part("/dev/disk3s3", "/Volumes/Recovery", "apfs", "rw,local,dontbrowse"),
        # Simulator runtime disk images (even if dontbrowse were absent)
        _Part("/dev/disk8s1", "/Library/Developer/CoreSimulator/Volumes/iOS_22A3351", "apfs", "ro,local,nodev,nosuid"),
        _Part("/dev/disk9s1", "/Library/Developer/CoreSimulator/Cryptex/images/bundle/SimRuntime", "apfs", "ro,local,dontbrowse"),
        _Part("/dev/disk10s1", "/System/Cryptexes/OS", "apfs", "ro,local,dontbrowse"),
        _Part("/dev/disk11s1", "/Volumes/.timemachine/2026-12-12", "apfs", "ro,local,dontbrowse"),
        _Part("devfs", "/dev", "devfs", "rw,local,dontbrowse"),
        # Network / remote mounts (no "local" flag + excluded fstype)
        _Part("//nas/share", "/Volumes/NAS", "smbfs", "rw,nodev,nosuid"),
        _Part("10.0.0.1:/export", "/Volumes/RemoteNFS", "nfs", "rw"),
        _Part("cloud:bucket", "/Volumes/CloudMount", "apfs", "rw,nodev,nosuid"),
        # Real user local/external volumes (including read-only external NTFS)
        _Part("/dev/disk5s1", "/Volumes/WorkSSD", "apfs", "rw,local,nodev,nosuid,journaled"),
        _Part("/dev/disk6s1", "/Volumes/USBExFAT", "lifs", "rw,local,nodev,nosuid"),
        _Part("/dev/disk7s1", "/Volumes/WinNTFS", "ntfs", "ro,local,nodev,nosuid"),
    ]
    st_map = {
        "/": _Stat(stat.S_IFDIR | 0o755, 100),
        "/Volumes/WorkSSD": _Stat(stat.S_IFDIR | 0o755, 200),
        "/Volumes/USBExFAT": _Stat(stat.S_IFDIR | 0o755, 300),
        "/Volumes/WinNTFS": _Stat(stat.S_IFDIR | 0o755, 400),
        "/Library/Developer/CoreSimulator/Volumes/iOS_22A3351": _Stat(stat.S_IFDIR | 0o755, 500),
        "/Volumes/Recovery": _Stat(stat.S_IFDIR | 0o755, 600),
        "/Volumes/CloudMount": _Stat(stat.S_IFDIR | 0o755, 700),
    }
    labels = {
        "/": ("Macintosh HD", "/"),
        "/Volumes/WorkSSD": ("WorkSSD", "/Volumes/WorkSSD"),
        "/Volumes/USBExFAT": ("USBExFAT", "/Volumes/USBExFAT"),
        "/Volumes/WinNTFS": ("WinNTFS", "/Volumes/WinNTFS"),
    }
    vols = _filter_darwin_partitions(
        parts,
        identity_fn=lambda p: labels.get(p, (None, None)),
        stat_fn=lambda p: st_map[p],
    )
    by_mount = {v.mountpoint: v for v in vols}
    assert set(by_mount.keys()) == {"/", "/Volumes/WorkSSD", "/Volumes/USBExFAT", "/Volumes/WinNTFS"}
    assert by_mount["/"].name == "Macintosh HD"
    assert by_mount["/"].is_system is True
    assert by_mount["/Volumes/WorkSSD"].id == "mount:/Volumes/WorkSSD"
    assert by_mount["/Volumes/WinNTFS"].fs_type == "ntfs"


def test_windows_filter_keeps_fixed_and_ready_removable_and_excludes_remote_and_cdrom():
    drive_types = {"C:\\": 3, "D:\\": 3, "E:\\": 2, "F:\\": 5, "Z:\\": 4}
    guids = {"C:\\": "\\\\?\\Volume{aaa}\\", "D:\\": "\\\\?\\Volume{bbb}\\", "E:\\": "\\\\?\\Volume{eee}\\"}
    infos = {"C:\\": ("Windows", "NTFS"), "D:\\": ("Data", "NTFS"), "E:\\": ("USB", "exFAT")}
    candidates = _filter_windows_drives(
        ["C:\\", "D:\\", "E:\\", "F:\\", "Z:\\"],
        get_drive_type=lambda r: drive_types[r],
        get_volume_guid=lambda r: guids.get(r),
        get_volume_info=lambda r: infos.get(r, (None, None)),
        system_drive="C:",
    )
    assert [c.mountpoint for c in candidates] == ["C:\\", "D:\\", "E:\\"]
    assert candidates[0].is_system is True
    assert candidates[0].name == "Windows (C:)"
    assert candidates[0].id == "\\\\?\\Volume{aaa}\\"

    # Empty removable E:\ is skipped, while fixed D:\ with OSError stays with honest None metrics
    def fake_usage(path):
        if path == "C:\\":
            return _Usage(500 * 1024**3, 250 * 1024**3, 250 * 1024**3)
        raise PermissionError("access denied")

    sampler = VolumeSampler(discover_fn=lambda: candidates, usage_fn=fake_usage)
    rows = sampler.sample()
    assert [r["mountpoint"] for r in rows] == ["C:\\", "D:\\"]
    assert rows[0]["used_percent"] == 50.0
    assert rows[1]["total_bytes"] is None
    assert rows[1]["used_bytes"] is None
    assert rows[1]["used_percent"] is None


def test_hung_mount_times_out_honestly_and_enters_cooldown_without_blocking_sampler():
    release = threading.Event()
    calls = {"hung": 0, "ok": 0}
    candidates = [
        VolumeCandidate(id="uuid:root", mountpoint="/", name="/", fs_type="ext4", is_system=True),
        VolumeCandidate(id="uuid:hung", mountpoint="/mnt/slow", name="/mnt/slow", fs_type="ext4", is_system=False),
    ]

    def fake_usage(path):
        if path == "/mnt/slow":
            calls["hung"] += 1
            release.wait(timeout=5.0)
            return _Usage(100, 50, 50)
        calls["ok"] += 1
        return _Usage(1000, 400, 600)

    sampler = VolumeSampler(
        discover_fn=lambda: candidates,
        usage_fn=fake_usage,
        probe_timeout_s=0.1,
        hung_cooldown_s=30.0,
    )
    try:
        t0 = time.monotonic()
        first = sampler.sample()
        elapsed1 = time.monotonic() - t0
        assert elapsed1 < 0.8
        assert first[0]["mountpoint"] == "/" and first[0]["used_percent"] == 40.0
        assert first[1]["mountpoint"] == "/mnt/slow"
        assert first[1]["total_bytes"] is None and first[1]["used_percent"] is None

        # Second call immediately skips stuck mount (cooldown active) and never spawns a 2nd stuck thread
        t1 = time.monotonic()
        second = sampler.sample()
        elapsed2 = time.monotonic() - t1
        assert elapsed2 < 0.1
        assert calls["hung"] == 1
        assert calls["ok"] == 2
        assert second[1]["used_percent"] is None
    finally:
        release.set()


def test_real_linux_host_discovery_and_performance_sampler_includes_volumes():
    if os.name != "posix" or not os.path.exists("/proc/self/mountinfo"):
        return
    vols = discover_volumes("Linux")
    assert any(v.mountpoint == "/" and v.is_system for v in vols)
    assert all(not v.mountpoint.startswith("/snap") for v in vols)
    assert all(v.fs_type not in {"tmpfs", "squashfs", "proc", "sysfs"} for v in vols)

    sampler = PerformanceSampler()
    sampler.start()
    try:
        deadline = time.monotonic() + 5.0
        latest = None
        while time.monotonic() < deadline:
            now_ms = time.time_ns() // 1_000_000
            win = sampler.read_window({"from_utc_ms": now_ms - 10_000, "to_utc_ms": now_ms})
            if win.get("ok") and win["samples"] and win["samples"][-1].get("disks"):
                latest = win["samples"][-1]
                break
            time.sleep(0.1)
        assert latest is not None, "PerformanceSampler should populate disks on real Linux host"
        assert isinstance(latest["disks_sampled_utc_ms"], int)
        root_disk = next((d for d in latest["disks"] if d["mountpoint"] == "/"), None)
        assert root_disk is not None
        assert root_disk["total_bytes"] > 0
        assert 0.0 <= root_disk["used_percent"] <= 100.0
        assert root_disk["is_system"] is True
    finally:
        sampler.stop()

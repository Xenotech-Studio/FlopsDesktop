"""Volume capacity in the same snapshots that drive Disk Lens navigation."""

import os
import shutil
import time
from collections import namedtuple

from python_core.executor import disk_scan, disk_volume
from python_core.executor.disk_scan import DiskScanRegistry

DiskUsage = namedtuple("DiskUsage", "total used free")


def _completed_scan(registry, path):
    started = registry.start(str(path), {"stayOnDevice": False})
    assert started["ok"], started
    scan_id = started["scan_id"]
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        snapshot = registry.snapshot(scan_id)
        if snapshot["status"] != "scanning":
            assert snapshot["status"] == "done", snapshot
            return scan_id, snapshot
        time.sleep(0.01)
    raise AssertionError("Disk Lens scan did not finish")


def test_snapshot_reports_real_volume_capacity_for_nested_directory(tmp_path):
    nested = tmp_path / "nested"
    nested.mkdir()
    (nested / "small-file").write_bytes(b"disk lens")
    registry = DiskScanRegistry()
    scan_id, _ = _completed_scan(registry, tmp_path)
    try:
        before = shutil.disk_usage(nested)
        snapshot = registry.snapshot(scan_id, view_path=str(nested))
        after = shutil.disk_usage(nested)
        usage = snapshot["volume_usage"]
        assert usage["total_bytes"] == before.total == after.total
        # Other activity on the real volume can change the used space during the test.
        tolerance = 64 * 1024 * 1024
        assert min(before.used, after.used) - tolerance <= usage["used_bytes"]
        assert usage["used_bytes"] <= max(before.used, after.used) + tolerance
        assert usage["total_bytes"] > snapshot["root"]["size"]
        root_usage = registry.snapshot(scan_id)["volume_usage"]
        if "mount_point" in usage:
            assert usage["mount_point"] == root_usage["mount_point"]
            assert not os.path.samefile(usage["mount_point"], nested)
    finally:
        registry.stop(scan_id)


def test_snapshot_queries_selected_volume_and_handles_capacity_failure(tmp_path, monkeypatch):
    mount = tmp_path / "mount"
    mount.mkdir()
    registry = DiskScanRegistry()
    scan_id, _ = _completed_scan(registry, tmp_path)

    def disk_usage(path):
        if path == os.fspath(mount):
            return DiskUsage(2000, 1500, 500)
        assert path == os.fspath(tmp_path)
        return DiskUsage(1000, 200, 800)

    monkeypatch.setattr(shutil, "disk_usage", disk_usage)
    monkeypatch.setattr(disk_scan, "volume_identity", lambda path: (
        ("External volume", str(mount)) if path == str(mount) else (None, None)
    ))
    try:
        assert registry.snapshot(scan_id)["volume_usage"] == {"used_bytes": 200, "total_bytes": 1000}
        assert registry.snapshot(scan_id, view_path=str(mount))["volume_usage"] == {
            "used_bytes": 1500, "total_bytes": 2000, "label": "External volume", "mount_point": str(mount),
        }
        missing = registry.snapshot(scan_id, view_path=str(mount / "missing"))
        assert missing["view_path_missing"]
        assert "volume_usage" not in missing

        def unavailable(path):
            raise PermissionError(path)

        monkeypatch.setattr(shutil, "disk_usage", unavailable)
        snapshot = registry.snapshot(scan_id, view_path=str(mount))
        assert snapshot["ok"]
        assert snapshot["root"]["path"] == str(mount)
        assert "volume_usage" not in snapshot
    finally:
        registry.stop(scan_id)


def test_windows_preserves_mounted_folder_if_its_label_is_unavailable(monkeypatch):
    import ntpath
    from types import SimpleNamespace

    mount = "C:\\Volumes\\External\\"
    nested = mount + "workspace"
    label_available = False

    def get_mount(path, buffer, size):
        assert path == nested
        assert size > len(mount)
        buffer.value = mount
        return 1

    def get_info(path, label, *_):
        assert path == mount
        if not label_available:
            return 0
        label.value = "归档"
        return 1

    kernel = SimpleNamespace(GetVolumePathNameW=get_mount, GetVolumeInformationW=get_info)
    monkeypatch.setattr(disk_volume.ctypes, "WinDLL", lambda name: kernel, raising=False)
    monkeypatch.setattr(disk_volume, "os", SimpleNamespace(path=ntpath))
    assert disk_volume._windows_volume(nested) == (None, mount)
    label_available = True
    assert disk_volume._windows_volume(nested) == ("归档", mount)


def test_linux_mount_escapes_are_decoded_once():
    assert disk_volume._mountinfo_unescape(rb"/media/disk\040name\134040") == b"/media/disk name\\040"

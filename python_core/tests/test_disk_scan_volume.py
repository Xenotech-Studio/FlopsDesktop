"""Volume capacity in the same snapshots that drive Disk Lens navigation."""

import os
import shutil
import time
from collections import namedtuple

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
    try:
        assert registry.snapshot(scan_id)["volume_usage"] == {"used_bytes": 200, "total_bytes": 1000}
        assert registry.snapshot(scan_id, view_path=str(mount))["volume_usage"] == {
            "used_bytes": 1500, "total_bytes": 2000,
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

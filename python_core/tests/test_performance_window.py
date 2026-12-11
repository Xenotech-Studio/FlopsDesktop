import time

from python_core.executor import performance
from python_core.executor.performance import PerformanceSampler, _cpu_info


def test_cpu_metadata_keeps_missing_counts_optional(monkeypatch):
    import psutil

    def unavailable(logical=True):
        if logical:
            return 20
        raise OSError("unavailable")

    monkeypatch.setattr(psutil, "cpu_count", unavailable)
    info = _cpu_info()
    assert info["physical_cores"] is None
    assert info["logical_processors"] == 20


def test_macos_metadata_reports_only_detected_counts(monkeypatch):
    import psutil

    monkeypatch.setattr(performance.platform, "system", lambda: "Darwin")
    monkeypatch.setattr(performance.subprocess, "check_output", lambda *args, **kwargs: "Apple M2\n")
    monkeypatch.setattr(psutil, "cpu_count", lambda logical=True: 8)
    assert _cpu_info() == {"name": "Apple M2", "physical_cores": 8, "logical_processors": 8}


def test_window_uses_sequence_and_never_returns_expired_samples():
    sampler = PerformanceSampler()
    now = time.monotonic()
    sampler._samples.extend([
        (now - 31, {"seq": 1, "cpu_percent": 0}),
        (now - 20, {"seq": 2, "cpu_percent": 0}),
        (now - 2, {"seq": 3, "cpu_percent": None}),
    ])
    request = {"from_utc_ms": 1000, "to_utc_ms": 6000}
    assert [row["seq"] for row in sampler.read_window(request)["samples"]] == [3]
    request["after"] = {"boot_id": sampler.boot_id, "seq": 1}
    assert [row["seq"] for row in sampler.read_window(request)["samples"]] == [2, 3]
    request["after"] = {"boot_id": "previous", "seq": 100}
    assert sampler.read_window(request)["oldest_seq"] == 2
    assert [row["seq"] for row in sampler.read_window(request)["samples"]] == [2, 3]
    request["to_utc_ms"] = 32000
    assert sampler.read_window(request)["ok"] is False

"""Bounded machine-wide telemetry sampled independently of RPC traffic."""
from collections import deque
import csv
import math
import platform
import shutil
import subprocess
import threading
import time
import uuid

from .performance_volumes import VolumeSampler

INTERVAL = 3
RETENTION = 30
DISK_INTERVAL = 15


def _cpu_info():
    """Read stable machine metadata once; missing information stays missing."""
    import psutil

    name = None
    try:
        if platform.system() == "Windows":
            import winreg
            with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE,
                                r"HARDWARE\DESCRIPTION\System\CentralProcessor\0") as key:
                name = winreg.QueryValueEx(key, "ProcessorNameString")[0]
        elif platform.system() == "Darwin":
            name = subprocess.check_output(["sysctl", "-n", "machdep.cpu.brand_string"],
                                           text=True, timeout=2).strip()
        elif platform.system() == "Linux":
            with open("/proc/cpuinfo", encoding="utf-8") as source:
                for line in source:
                    key, sep, value = line.partition(":")
                    if sep and key.strip().lower() == "model name":
                        name = value.strip()
                        break
    except (OSError, UnicodeError, subprocess.SubprocessError):
        pass
    def count(logical):
        try:
            value = psutil.cpu_count(logical=logical)
            return value if isinstance(value, int) and value > 0 else None
        except (OSError, RuntimeError, ValueError):
            return None

    return {"name": str(name).strip()[:256] if name else None,
            "physical_cores": count(False), "logical_processors": count(True)}


def _utc_ms():
    return time.time_ns() // 1_000_000


def _number(value):
    try:
        number = float(value)
        return number if math.isfinite(number) and number >= 0 else None
    except ValueError:
        return None


def _gpus():
    command = shutil.which("nvidia-smi")
    if not command:
        return []
    try:
        result = subprocess.run(
            [command, "--query-gpu=uuid,name,utilization.gpu,memory.used,memory.total",
             "--format=csv,noheader,nounits"],
            capture_output=True, text=True, timeout=2, check=True,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    except (OSError, UnicodeError, subprocess.SubprocessError):
        return []
    cards = []
    for row in csv.reader(result.stdout.splitlines(), skipinitialspace=True):
        if len(row) != 5:
            continue
        gpu_id, name, utilization, used, total = row
        used_mib, total_mib = _number(used), _number(total)
        cards.append({
            "id": gpu_id, "name": name, "util_percent": _number(utilization),
            "used_bytes": None if used_mib is None else int(used_mib * 1048576),
            "total_bytes": None if total_mib is None else int(total_mib * 1048576),
        })
    return cards[:32]


class PerformanceSampler:
    def __init__(self, volume_sampler=None):
        self.boot_id = uuid.uuid4().hex
        self._lock = threading.Lock()
        self._stop = threading.Event()
        self._samples = deque(maxlen=10)
        self._gpu = (None, [])
        self._disks = (None, [])
        self._volume_sampler = volume_sampler or VolumeSampler()
        self._threads = []

    def start(self):
        with self._lock:
            if self._threads:
                return
            self._stop.clear()
            for target in (self._sample, self._sample_gpu, self._sample_disks):
                thread = threading.Thread(target=target, name=target.__name__, daemon=True)
                self._threads.append(thread)
                thread.start()

    def stop(self):
        self._stop.set()

    def _sample_gpu(self):
        while not self._stop.is_set():
            cards = _gpus()
            with self._lock:
                self._gpu = (_utc_ms(), cards)
            self._stop.wait(9 if cards else 30)

    def _sample_disks(self):
        while not self._stop.is_set():
            volumes = self._volume_sampler.sample()
            with self._lock:
                self._disks = (_utc_ms(), volumes)
            self._stop.wait(DISK_INTERVAL)

    def _sample(self):
        import psutil

        cpu_info = _cpu_info()
        psutil.cpu_percent()
        deadline = time.monotonic()
        seq = 0
        while not self._stop.wait(max(0, deadline - time.monotonic())):
            now = time.monotonic()
            skipped = max(0, int((now - deadline) // INTERVAL))
            seq += skipped + 1
            deadline += (skipped + 1) * INTERVAL
            try:
                cpu = psutil.cpu_percent()
                memory = psutil.virtual_memory()
            except (OSError, RuntimeError):
                continue
            with self._lock:
                gpu_at, cards = self._gpu
                disks_at, disks = self._disks
                self._samples.append((now, {
                    "seq": seq, "sampled_utc_ms": _utc_ms(),
                    "cpu_percent": cpu if seq > 1 else None,
                    "cpu_info": cpu_info,
                    "memory_total_bytes": memory.total,
                    "memory_available_bytes": memory.available,
                    "gpu_sampled_utc_ms": gpu_at, "gpus": cards,
                    "disks_sampled_utc_ms": disks_at, "disks": disks,
                }))

    def read_window(self, arguments):
        received = _utc_ms()
        start = arguments.get("from_utc_ms")
        end = arguments.get("to_utc_ms")
        after = arguments.get("after")
        if type(start) is not int or type(end) is not int or not 0 < end - start <= 30000:
            return {"ok": False, "error": "invalid performance window"}
        with self._lock:
            now = time.monotonic()
            rows = [(t, s) for t, s in self._samples if now - t < RETENTION]
        offset = arguments.get("device_offset_ms")
        if isinstance(after, dict) and after.get("boot_id") == self.boot_id and type(after.get("seq")) is int:
            # The cursor recovers retained samples across clock steps and RPC transit.
            # The next pull excludes overlap by sequence.
            samples = [s for _, s in rows if s["seq"] > after["seq"]]
        elif not after and type(offset) is int:
            samples = [s for _, s in rows if start + offset < s["sampled_utc_ms"] <= end + offset]
        else:
            # During initial clock estimation use the requested duration against
            # the device's monotonic clock. An old boot cursor requests recovery.
            duration = RETENTION if after else (end - start) / 1000
            samples = [s for t, s in rows if now - t < duration]
        return {
            "ok": True, "boot_id": self.boot_id,
            "executor_recv_utc_ms": received, "executor_send_utc_ms": _utc_ms(),
            "oldest_seq": rows[0][1]["seq"] if rows else None,
            "latest_seq": rows[-1][1]["seq"] if rows else None,
            "samples": samples,
        }

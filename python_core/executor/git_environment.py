"""Single-flight, persistent Git/PATH discovery. Only discovery runs a login shell."""
from __future__ import annotations

import concurrent.futures
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import threading
import tempfile
import time
from typing import Any

from .shell_runner import default_user_shell, wsl_executable
from ..shared.subprocess_stream import windows_subprocess_kwargs


class GitEnvironmentError(RuntimeError):
    pass


def stop_process(proc: subprocess.Popen) -> None:
    """Only terminate the process group created for this particular request."""
    if proc.poll() is not None:
        return
    if os.name == 'posix':
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
    else:
        # /T includes children (Git helpers / PowerShell profile children).
        subprocess.run(['taskkill', '/PID', str(proc.pid), '/T', '/F'],
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                       timeout=5, **windows_subprocess_kwargs())
    proc.wait(timeout=5)


def process_options() -> dict[str, Any]:
    return {'start_new_session': True} if os.name == 'posix' else windows_subprocess_kwargs()


class GitEnvironment:
    def __init__(self, cache_path: Path, mode: str | None = None, timeout: float = 15):
        self.path = cache_path
        self.mode = mode or ('windows' if sys.platform == 'win32' else 'posix')
        self.timeout = timeout
        self._lock = threading.Lock()
        self._pool = concurrent.futures.ThreadPoolExecutor(max_workers=1, thread_name_prefix='git-environment')
        self._flight: concurrent.futures.Future | None = None
        self._cached: dict | None = None
        self._failures = 0
        self._retry_at = 0.0
        self._error = ''
        self._generation = 0
        try:
            value = json.loads(self.path.read_text(encoding='utf-8'))
            if self._valid(value):
                self._cached = value
        except (OSError, ValueError, TypeError):
            pass

    def _valid(self, value: Any) -> bool:
        if not isinstance(value, dict) or value.get('mode') != self.mode or value.get('version') != 1:
            return False
        git, path = value.get('git'), value.get('PATH')
        if not isinstance(git, str) or not isinstance(path, str) or not path or '\0' in path:
            return False
        if self.mode == 'wsl':
            return git.startswith('/') and '\0' not in git
        return os.path.isabs(git) and os.path.isfile(git) and os.access(git, os.X_OK)

    def invalidate(self) -> None:
        with self._lock:
            self._cached = None
            self._generation += 1
            try:
                self.path.unlink(missing_ok=True)
            except OSError:
                pass

    def get(self, refresh: bool = False) -> dict:
        with self._lock:
            if refresh and self._flight is None:
                self._cached = None
                self._retry_at = 0
                self._generation += 1
                try:
                    self.path.unlink(missing_ok=True)
                except OSError:
                    pass
            if self._cached is not None and self._valid(self._cached):
                return dict(self._cached)
            self._cached = None
            if self._flight is None:
                if time.monotonic() < self._retry_at:
                    raise GitEnvironmentError(self._error + '（稍后重试）')
                self._flight = self._pool.submit(self._discover_and_store, self._generation)
            flight = self._flight
        try:
            return dict(flight.result(timeout=self.timeout + 7))
        except concurrent.futures.TimeoutError as exc:
            raise GitEnvironmentError('Git 环境探测超时，请重试') from exc
        finally:
            with self._lock:
                if self._flight is flight and flight.done():
                    self._flight = None

    def warmup(self, delay: float = 3) -> threading.Timer:
        def run():
            try:
                self.get()
            except GitEnvironmentError:
                pass
        timer = threading.Timer(delay, run)
        timer.daemon = True
        timer.start()
        return timer

    def _discover_and_store(self, generation: int) -> dict:
        try:
            value = self._probe()
            if not self._valid(value):
                raise GitEnvironmentError('此设备未检测到 git，请安装后重试')
            with self._lock:
                if generation != self._generation:
                    raise GitEnvironmentError('Git 环境已失效，请重试')
                self.path.parent.mkdir(parents=True, exist_ok=True)
                fd, temporary = tempfile.mkstemp(prefix=self.path.name, dir=self.path.parent)
                with os.fdopen(fd, 'w', encoding='utf-8') as stream:
                    json.dump(value, stream)
                os.replace(temporary, self.path)
                self._cached = value
                self._failures = 0
                self._retry_at = 0
            return value
        except Exception as exc:
            error = str(exc) if isinstance(exc, GitEnvironmentError) else 'Git 环境探测失败：' + str(exc)
            with self._lock:
                self._failures += 1
                self._retry_at = time.monotonic() + min(60, 2 ** min(self._failures, 6))
                self._error = error
            raise GitEnvironmentError(error) from exc

    def _probe(self) -> dict:
        marker = 'FLOPS_GIT_ENV_' + os.urandom(12).hex()
        if self.mode == 'windows':
            shell = shutil.which('pwsh') or shutil.which('powershell')
            if not shell:
                raise GitEnvironmentError('Git 环境探测失败：未找到 PowerShell')
            script = ("[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $g = (Get-Command git -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source; "
                      f"Write-Output ('{marker}' + (@{{git=$g; PATH=$env:PATH}} | ConvertTo-Json -Compress))")
            argv = [shell, '-NoLogo', *(['-Login'] if Path(shell).stem.lower() == 'pwsh' else []), '-Command', script]
        else:
            script = f"g=$(command -v git) || exit 127; printf '{marker}\\0%s\\0%s\\0' \"$g\" \"$PATH\""
            argv = ([wsl_executable(), '--', 'bash', '-lic', script] if self.mode == 'wsl'
                    else [default_user_shell(), '-ilc', script])
        proc = subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                stderr=subprocess.PIPE, **process_options())
        try:
            stdout, _stderr = proc.communicate(timeout=self.timeout)
        except subprocess.TimeoutExpired as exc:
            stop_process(proc)
            proc.communicate(timeout=5)
            raise GitEnvironmentError('Git 环境探测超时，请重试') from exc
        if proc.returncode != 0 or marker.encode() not in stdout:
            raise GitEnvironmentError('此设备未检测到 git，请安装后重试')
        data = stdout.split(marker.encode(), 1)[1]
        if self.mode == 'windows':
            value = json.loads(data.decode('utf-8-sig').splitlines()[0])
        else:
            fields = data.split(b'\0')
            value = {'git': fields[1].decode('utf-8'), 'PATH': fields[2].decode('utf-8')}
        return {**value, 'version': 1, 'mode': self.mode}

    def close(self) -> None:
        self._pool.shutdown(wait=False, cancel_futures=True)

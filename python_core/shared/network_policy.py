"""Core-owned network preference. Saving never changes this process's routing."""
from __future__ import annotations

import json
import os
import tempfile
import threading
import urllib.request
from pathlib import Path

_direct = urllib.request.build_opener(urllib.request.ProxyHandler({}))
_effective = False
_error: str | None = None


def require_ready():
    if _error:
        raise RuntimeError(_error)


def open_business(request, *, timeout=90):
    if _error:
        raise RuntimeError(_error)
    if _effective:
        return _direct.open(request, timeout=timeout)
    return urllib.request.urlopen(request, timeout=timeout)


def websocket_options() -> dict:
    if _error:
        raise RuntimeError(_error)
    return {"http_no_proxy": ["*"]} if _effective else {}


class NetworkPreferences:
    def __init__(self, path: Path):
        global _effective, _error
        self.path = path
        self.lock = threading.Lock()
        self.error = None
        try:
            self.effective = self._read()
        except Exception as exc:
            self.effective = None
            self.error = f"Cannot read network preferences: {exc}"
        _effective = self.effective is True
        _error = self.error

    def _read(self) -> bool:
        if not self.path.exists():
            return False
        data = json.loads(self.path.read_text(encoding="utf-8"))
        value = data.get("force_direct", False)
        if type(value) is not bool:
            raise ValueError("force_direct must be a boolean")
        return value

    def status(self) -> dict:
        with self.lock:
            try:
                saved = self._read()
                error = self.error
            except Exception as exc:
                saved, error = None, str(exc)
            return {"version": 1, "saved": saved, "core_effective": self.effective,
                    "restart_required": saved != self.effective, "error": error}

    def save(self, value: bool) -> dict:
        if type(value) is not bool:
            raise ValueError("force_direct must be a boolean")
        with self.lock:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            fd, name = tempfile.mkstemp(prefix=".network-", dir=self.path.parent)
            try:
                with os.fdopen(fd, "w", encoding="utf-8") as output:
                    json.dump({"version": 1, "force_direct": value}, output)
                    output.flush()
                    os.fsync(output.fileno())
                os.replace(name, self.path)
            finally:
                if os.path.exists(name):
                    os.unlink(name)
        return self.status()

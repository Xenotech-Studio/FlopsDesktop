"""Credit-controlled file transport. No summaries, line scanning or unbounded queues."""
from __future__ import annotations

import base64
import hashlib
import os
from pathlib import Path
import queue
import stat
import tempfile
import threading
import time
import uuid

CAPABILITY = "executor.files.read_stream.v1"
CHUNK = 256 * 1024
WINDOW = 4
EDIT_LIMIT = 64 * 1024 * 1024


class FileError(Exception):
    def __init__(self, status, message, **details):
        super().__init__(message)
        self.status, self.details = status, details


def stamp(st):
    return (st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns, st.st_ctime_ns)


def fstat_path(path):
    """Stat `path` via an open descriptor so it uses the same `os.fstat` semantics as `source`.

    On Windows (CPython 3.12+), `os.fstat(fd)` populates `st_ctime_ns` from NTFS
    `ChangeTime` whereas `os.stat(path)` / `Path.stat()` preserves legacy
    `CreationTime`. Comparing `stamp(path.stat())` against `stamp(os.fstat(fd))`
    falsely flags any file modified after creation as changed during read/save.
    """
    flags = os.O_RDONLY | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_BINARY", 0)
    fd = os.open(path, flags)
    try:
        return os.fstat(fd)
    finally:
        os.close(fd)


def select_range(value, size):
    if not value:
        return 0, size, 200
    import re
    m = re.fullmatch(r"bytes=(\d*)-(\d*)", value)
    if not m or not any(m.groups()):
        raise FileError(400, "Only one byte range is supported")
    first, last = m.groups()
    if not first:
        n = int(last)
        start, end = max(0, size - n), size
    else:
        start = int(first)
        end = min(size, int(last) + 1) if last else size
    if start >= size or end <= start:
        raise FileError(416, "Range not satisfiable", size_bytes=size)
    return start, end, 206


class Transfer:
    def __init__(self):
        self.cancel = threading.Event()
        self.credits = threading.Semaphore(WINDOW)
        self.inbox = queue.Queue(maxsize=1)
        self.last_sequence = -1
        self.sent_sequence = -1

    def check(self):
        if self.cancel.is_set():
            raise FileError(499, "Cancelled")

    def credit(self):
        deadline = time.monotonic() + 30
        while not self.credits.acquire(timeout=.05):
            self.check()
            if time.monotonic() > deadline:
                raise FileError(408, "Consumer stalled")
        self.check()

    def receive(self):
        deadline = time.monotonic() + 30
        while True:
            self.check()
            try:
                return self.inbox.get(timeout=.05)
            except queue.Empty:
                if time.monotonic() > deadline:
                    raise FileError(408, "Upload stalled")


class FileStreams:
    def __init__(self, resolve, send):
        self.resolve, self.send = resolve, send
        self.session = uuid.uuid4().hex
        self.active = {}
        self.lock = threading.Lock()
        self.write_lock = threading.Lock()

    def close(self):
        with self.lock:
            for transfer in self.active.values():
                transfer.cancel.set()

    def handle(self, msg):
        rid = str(msg.get("request_id", ""))
        if not rid or len(rid) > 128:
            return
        kind = msg.get("type")
        with self.lock:
            transfer = self.active.get(rid)
            if kind == "file_open":
                if transfer or len(self.active) >= 4:
                    self.send({"type": "file_error", "request_id": rid, "status": 429, "error": "Too many file transfers"})
                    return
                transfer = Transfer()
                self.active[rid] = transfer
                threading.Thread(target=self.run, args=(rid, msg, transfer), daemon=True).start()
            elif transfer:
                if kind == "file_cancel":
                    transfer.cancel.set()
                elif kind == "file_credit":
                    seq = msg.get("sequence")
                    if isinstance(seq, int) and seq == transfer.last_sequence + 1 and seq <= transfer.sent_sequence:
                        transfer.last_sequence = seq
                        transfer.credits.release()
                elif kind in ("file_write_chunk", "file_write_end"):
                    try:
                        if len(msg.get("data", "")) > (CHUNK * 4 // 3 + 8):
                            raise queue.Full
                        transfer.inbox.put_nowait(msg)
                    except queue.Full:
                        transfer.cancel.set()

    def metadata(self, path, st):
        revision = hashlib.sha256((self.session + repr(stamp(st))).encode()).hexdigest()
        return {"executor_session_id": self.session,
                "file_id": f"{self.session}:{st.st_dev}:{st.st_ino}",
                "canonical_path": str(path), "version": revision,
                "size_bytes": st.st_size, "mtime_ns": str(st.st_mtime_ns),
                "max_edit_bytes": EDIT_LIMIT,
                "change_kind": "unknown", "previous_version": None, "verified_prefix_bytes": None}

    def run(self, rid, msg, transfer):
        def emit(kind, **values):
            transfer.check()
            self.send({"type": kind, "request_id": rid, **values})
        try:
            path = Path(self.resolve(str(msg.get("path") or ""))).resolve(strict=True)
            if not stat.S_ISREG(path.stat().st_mode):
                raise FileError(400, "Not a regular file")
            with path.open("rb") as source:
                st = os.fstat(source.fileno())
                if not stat.S_ISREG(st.st_mode):
                    raise FileError(400, "Not a regular file")
                meta = self.metadata(path, st)
                if msg.get("version") and msg["version"] != meta["version"]:
                    raise FileError(412, "File version changed")
                if msg.get("op") == "write":
                    self.write(path, source, st, msg, transfer, emit)
                    return
                start, end, status = select_range(msg.get("range"), st.st_size)
                emit("file_meta", **meta, start=start, end_exclusive=end, status=status)
                if msg.get("op") == "stat":
                    emit("file_end", bytes_sent=0, version=meta["version"], complete=True)
                    return
                source.seek(start)
                pos, seq = start, 0
                digest = hashlib.sha256()
                while pos < end:
                    transfer.credit()
                    data = source.read(min(CHUNK, end - pos))
                    if not data:
                        raise FileError(412, "File truncated during read")
                    digest.update(data)
                    transfer.sent_sequence = seq
                    emit("file_chunk", sequence=seq, absolute_offset=pos,
                         data=base64.b64encode(data).decode("ascii"))
                    pos += len(data)
                    seq += 1
                try:
                    path_st = fstat_path(path)
                except OSError as exc:
                    raise FileError(412, "File changed during read") from exc
                if stamp(os.fstat(source.fileno())) != stamp(st) or stamp(path_st) != stamp(st):
                    raise FileError(412, "File changed during read")
                emit("file_end", bytes_sent=end-start, version=meta["version"],
                     sha256=digest.hexdigest(), complete=True)
        except Exception as exc:
            status = exc.status if isinstance(exc, FileError) else getattr(exc, "status_code", (404 if isinstance(exc, FileNotFoundError) else 403 if isinstance(exc, PermissionError) else 500))
            try:
                self.send({"type": "file_error", "request_id": rid, "status": status,
                           "error": str(exc), **(exc.details if isinstance(exc, FileError) else {})})
            except Exception:
                pass
        finally:
            with self.lock:
                self.active.pop(rid, None)

    def write(self, path, source, st, msg, transfer, emit):
        if not msg.get("version") or not msg.get("sha256"):
            raise FileError(428, "Version and original content digest required")
        if st.st_size > EDIT_LIMIT:
            raise FileError(413, "Full editing limit is 64 MiB")
        fd, name = tempfile.mkstemp(prefix=".flops-write-", dir=path.parent)
        try:
            total, seq = 0, 0
            digest = hashlib.sha256()
            with os.fdopen(fd, "wb") as dest:
                emit("file_meta", **self.metadata(path, st))
                while True:
                    frame = transfer.receive()
                    if frame["type"] == "file_write_end":
                        if frame.get("bytes_sent") != total:
                            raise FileError(400, "Upload length mismatch")
                        break
                    data = base64.b64decode(frame.get("data", ""), validate=True)
                    if frame.get("sequence") != seq or len(data) > CHUNK or total + len(data) > EDIT_LIMIT:
                        raise FileError(413, "Invalid upload sequence or size")
                    dest.write(data)
                    digest.update(data)
                    total += len(data)
                    emit("file_ack", sequence=seq)
                    seq += 1
                dest.flush()
                os.fsync(dest.fileno())
            # Serialize our own writers. External non-cooperating processes are detected,
            # but no filesystem transaction is claimed for the final check/replace race.
            while not self.write_lock.acquire(timeout=.05):
                transfer.check()
            try:
                transfer.check()
                current = hashlib.sha256()
                source.seek(0)
                while True:
                    transfer.check()
                    chunk = source.read(CHUNK)
                    if not chunk:
                        break
                    current.update(chunk)
                    if stamp(os.fstat(source.fileno())) != stamp(st):
                        raise FileError(412, "File changed during save check")
                try:
                    path_st = fstat_path(path)
                except OSError as exc:
                    raise FileError(412, "External modification: save refused") from exc
                if (current.hexdigest() != msg["sha256"] or stamp(source_stat := os.fstat(source.fileno())) != stamp(st)
                        or stamp(path_st) != stamp(source_stat)):
                    raise FileError(412, "External modification: save refused")
                final_st = source_stat
                if current.hexdigest() != digest.hexdigest():
                    os.chmod(name, stat.S_IMODE(st.st_mode))
                    source.close()  # Windows does not allow replacing an open destination
                    os.replace(name, path)
                    final_st = fstat_path(path)
                emit("file_end", **self.metadata(path, final_st), sha256=digest.hexdigest(), complete=True)
            finally:
                self.write_lock.release()
        finally:
            if os.path.exists(name):
                os.unlink(name)

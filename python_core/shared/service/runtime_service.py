"""Runtime service: session, chat, executor, Cursor agent, flowdoc."""

from __future__ import annotations

from ..device_attribution import bind_origin_device_id, current_origin_device_id, origin_environment, origin_headers

from ...executor.session_metadata import titled_run, titled_read, apply_payload_title, read_explicit_title

import base64
import difflib
import io
import json
import math
import mimetypes
import os
import re
import uuid
import shlex
import shutil
import sys
import subprocess
import socket
import threading
import time
import zipfile
import zlib
import http.client
from datetime import datetime, timezone
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import quote, unquote, urlencode, urlparse, urljoin
from urllib.request import ProxyHandler, Request, build_opener
from ..network_policy import direct_http_connection, open_business
from typing import Any, Callable, Dict, Generator, Iterable, List, Optional, Set, Tuple

import sys; print("CORE_LOADED_RUNTIME_SERVICE", file=sys.stderr, flush=True)

from ..core_version import read_core_version_string
from ..config import (
    DEFAULT_REMOTE_BASE_URL,
    RuntimeErrorResponse,
    normalize_allowed_commands,
)
from ..storage import AppConfigStore, Session, SessionStore
from ..flops_skill_source import sanitize_skill_source_record
from ..workspace_skills_paths import (
    FLOPS_SKILL_SOURCE_FILENAME,
    default_skill_directory_candidates,
    is_allowed_skill_directory_relative,
)
from ...client.remote import ClientRemote
from ..exec_stream_sanitize import ExecStreamSanitizeState, strip_leading_pager_tui_full
from ...executor import cursor_cli
from ...executor import claude_cli
from ...executor import codex_cli
from ...executor import agy_cli
from ...executor import run_summary
from ...executor import tree_grep
from ...executor.document_parse import parse_document
from ...executor.remote import ExecutorRemote
from ...executor.shell_runner import run_via_user_shell, wsl_executable
from ...executor.bg_task_registry import get_registry as get_bg_task_registry, default_task_log_dir
from ...executor.git_query import GitQueryService
from ...executor.terminal import get_terminal_manager
from ...executor.disk_scan import DiskScanRegistry
from ...executor.performance import PerformanceSampler
from ..subprocess_stream import windows_subprocess_kwargs
from ..skill_invoke_prepare import (
    build_flops_skill_invoke_visibility_preamble,
    normalize_skill_tool_package_paths,
    parse_skill_md_frontmatter,
)
from ..powershell_help_reference import build_local_powershell_help_result
from .browser_bridge import bridge_health_ok, browser_bridge_available, call_browser, update_bridge
from .computer_use_bridge import (
    abort_active_computer_use_call,
    call_computer_use,
    cancel_computer_use,
    clear_computer_use_visual,
    computer_use_bridge_available,
    computer_use_bridge_health_info,
    computer_use_bridge_health_ok,
    normalize_computer_use_run_id,
    normalize_computer_use_visual_id,
    update_computer_use_bridge,
)
from ..chat_payload import (
    normalize_outbound_message,
    outbound_message_is_nonempty,
    scalar_str_from_payload,
)

# 与 Flops server.py 本地工具超时策略一致：不在此使用 120/300 等短 fallback；缺省按一天，硬上限一天。
_TOOL_TIMEOUT_CAP_SEC = 86400

# 在途 local_search_files 的取消事件表（task_id → stop_event）。cancel_tool 到达时置位，
# tree_grep 在检查点收束——否则被 abort 的僵尸搜索线程继续跑满 10s 抢 GIL，拖垮后续搜索。
# cancel 先于搜索开跑到达时（任务还在线程池排队，恰是积压场景）暂存到 pending，
# 开跑注册 stop_event 时消费。pending 有界：搜索刚结束才到的 cancel 永远不会被消费。
_search_cancel_lock = threading.Lock()
_search_cancel_events: Dict[str, threading.Event] = {}
_search_cancel_pending: Dict[str, None] = {}  # 插入序 dict 当有界 FIFO 用
_SEARCH_CANCEL_PENDING_MAX = 64

# local_search_files 的默认排除目录（按目录名精确剪枝，任意层级生效）。
# tree_grep 引擎本身不带排除规则；调用方不传 exclude_dirs/exclude_patterns 时
# 用 DEFAULT_SEARCH_EXCLUDE_DIRS + DEFAULT_SEARCH_EXCLUDE_PATTERNS 合并的默认。
# 只收「几乎不可能是手写源码」的依赖/产物/缓存目录；bin、lib、deps 这类
# 常放真实源码的名字刻意不收，宁可慢也不能漏检。
# 内容改动须与前端 cocoderRootMeta.DEFAULT_SEARCH_EXCLUDE_PATTERNS 同步（两处）。
DEFAULT_SEARCH_EXCLUDE_DIRS: Set[str] = {
    # 版本控制
    ".git", ".hg", ".svn",
    # JS / 前端依赖与框架产物
    "node_modules", "bower_components", ".next", ".nuxt", ".output",
    ".svelte-kit", ".astro", ".docusaurus", ".angular", ".expo",
    ".turbo", ".parcel-cache", ".yarn", ".npm", ".pnpm-store", ".nyc_output",
    # Python 虚拟环境 / 缓存
    "__pycache__", ".venv", "venv", "env", "site-packages",
    ".tox", ".nox", ".mypy_cache", ".pytest_cache", ".ruff_cache",
    ".eggs", ".ipynb_checkpoints", "htmlcov",
    # 通用构建产物（release/debug 兼 Rust target 子目录与 MSVC/CMake 输出）
    "dist", "build", "out", "target", "release", "debug", "obj",
    "_build", "zig-cache", "zig-out", "cmake-build-debug", "cmake-build-release",
    # vendoring / 移动端 / JVM
    "vendor", "Pods", "Carthage", "DerivedData", ".build", ".gradle", ".dart_tool",
    # 其他缓存 / 基础设施
    ".cache", "coverage", ".terraform", ".serverless", ".vercel", ".stack-work", "logs",
}

# 文件级默认排除（gitignore 子集语法，见 tree_grep.compile_exclude_rules）：
# lockfile 与压缩产物几乎全是机器生成的超长行噪音。不排 *.log——logs/ 目录已排，
# 文件级再排会误伤散落在源码目录里的手写日志样例。
# 内容改动须与前端 cocoderRootMeta.DEFAULT_SEARCH_EXCLUDE_PATTERNS 同步（两处）。
DEFAULT_SEARCH_EXCLUDE_PATTERNS: List[str] = [
    "package-lock.json", "yarn.lock", "pnpm-lock.yaml", "Cargo.lock", "poetry.lock",
    "*.min.js", "*.min.css",
]

# 缺省规则编译一次复用（编译便宜但没必要每次搜索重来）。
_DEFAULT_EXCLUDE_RULES = tree_grep.compile_exclude_rules(
    sorted(DEFAULT_SEARCH_EXCLUDE_DIRS) + DEFAULT_SEARCH_EXCLUDE_PATTERNS
)
_SKILL_ZIP_MAX_BYTES = 50 * 1024 * 1024

# local_read_file 命中这些扩展名时走视觉路径(上传 COS + 注入 isMeta user),不再当文本读。
# SVG 故意不在内:模型可直接看 XML 源码,无需走视觉通道。
_AGENT_VISION_IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".gif", ".webp"}
# 长边或字节数任一超阈值触发 Pillow 缩放;低于阈值的小图直接原图上传,保细节。
_AGENT_VISION_RESIZE_LONG_EDGE = 2048
_AGENT_VISION_RESIZE_BYTES = 4 * 1024 * 1024
_AGENT_VISION_RESIZE_JPEG_QUALITY = 82

# local_file_to_preview_url 的扩展名白名单（Cocoder 内联预览专用）。
# 这条通道会把执行端本地文件推到公网可读的 COS URL，白名单就是它的安全边界:
# 只放确定要在浏览器里内联渲染的媒体类型,源码/配置/密钥类一律走文本读取路径。
# 与前端 cocoderFileKind.js 的分类表同步（两处）。
_COCODER_PREVIEW_EXTS = {
    # 图片
    ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".svg", ".avif",
    # 视频
    ".mp4", ".webm", ".mov", ".m4v", ".ogv",
    # 文档
    ".pdf",
}


def _basename_for_upload(name: str) -> str:
    b = (name or "file.bin").replace("\\", "/").split("/")[-1].strip()
    if not b or b in (".", ".."):
        b = "file.bin"
    return b


def _is_allowed_tencent_cos_https_url(url: str) -> bool:
    """仅允许腾讯云 COS 公网 HTTPS 直链，降低 open redirect / SSRF 面。"""
    try:
        p = urlparse(url)
    except Exception:
        return False
    if (p.scheme or "").lower() != "https":
        return False
    host = (p.hostname or "").lower()
    if not host:
        return False
    return host.endswith(".myqcloud.com")


def _build_multipart_file_to_url(
    *,
    file_bytes: bytes,
    filename: str,
    content_type: Optional[str],
    folder: str,
    conversation_id: str = "",
) -> Tuple[str, bytes]:
    """整段在内存里构造 multipart 包；保留给小载荷或内存可承受的退化路径。流式上传走 _multipart_envelope_for_file。"""
    boundary = f"----FlopsForm{uuid.uuid4().hex}"
    crlf = b"\r\n"
    parts: List[bytes] = []
    if folder.strip():
        parts.append(f"--{boundary}\r\n".encode("utf-8", errors="replace"))
        parts.append(b'Content-Disposition: form-data; name="folder"\r\n\r\n')
        parts.append(folder.strip().encode("utf-8", errors="replace"))
        parts.append(crlf)
    if conversation_id.strip():
        parts.append(f"--{boundary}\r\n".encode("utf-8", errors="replace"))
        parts.append(b'Content-Disposition: form-data; name="conversation_id"\r\n\r\n')
        parts.append(conversation_id.strip().encode("utf-8", errors="replace"))
        parts.append(crlf)
    parts.append(f"--{boundary}\r\n".encode("utf-8", errors="replace"))
    fn = _basename_for_upload(filename)
    disp = (
        f'Content-Disposition: form-data; name="file"; filename="{fn.replace(chr(34), "_")}"\r\n'
    )
    parts.append(disp.encode("utf-8", errors="replace"))
    ct = (content_type or "application/octet-stream").strip() or "application/octet-stream"
    parts.append(f"Content-Type: {ct}\r\n\r\n".encode("utf-8", errors="replace"))
    parts.append(file_bytes)
    parts.append(crlf + f"--{boundary}--\r\n".encode("ascii"))
    return boundary, b"".join(parts)


def _multipart_envelope_for_file(
    *,
    filename: str,
    content_type: Optional[str],
    folder: str,
    file_size: int,
    conversation_id: str = "",
) -> Tuple[str, bytes, bytes, int]:
    """
    返回 (boundary, prologue, epilogue, total_body_len)，不读取文件本体。
    上传时按 prologue → 边读边发文件 → epilogue 拼装，避免把整个文件先读入内存。
    顺序与 _build_multipart_file_to_url 一致：folder → conversation_id → file（服务端流式解析依赖该顺序）。
    """
    boundary = f"----FlopsForm{uuid.uuid4().hex}"
    crlf = b"\r\n"
    pro: List[bytes] = []
    if folder.strip():
        pro.append(f"--{boundary}\r\n".encode("utf-8", errors="replace"))
        pro.append(b'Content-Disposition: form-data; name="folder"\r\n\r\n')
        pro.append(folder.strip().encode("utf-8", errors="replace"))
        pro.append(crlf)
    if conversation_id.strip():
        pro.append(f"--{boundary}\r\n".encode("utf-8", errors="replace"))
        pro.append(b'Content-Disposition: form-data; name="conversation_id"\r\n\r\n')
        pro.append(conversation_id.strip().encode("utf-8", errors="replace"))
        pro.append(crlf)
    pro.append(f"--{boundary}\r\n".encode("utf-8", errors="replace"))
    fn = _basename_for_upload(filename)
    disp = (
        f'Content-Disposition: form-data; name="file"; filename="{fn.replace(chr(34), "_")}"\r\n'
    )
    pro.append(disp.encode("utf-8", errors="replace"))
    ct = (content_type or "application/octet-stream").strip() or "application/octet-stream"
    pro.append(f"Content-Type: {ct}\r\n\r\n".encode("utf-8", errors="replace"))
    prologue = b"".join(pro)
    epilogue = crlf + f"--{boundary}--\r\n".encode("ascii")
    total = len(prologue) + int(max(0, file_size)) + len(epilogue)
    return boundary, prologue, epilogue, total


def _filename_from_content_disposition(header: str) -> str:
    h = header or ""
    m = re.search(r"filename\*=(?:UTF-8''|utf-8'')([^;]+)", h, re.I)
    if m:
        return _basename_for_upload(unquote(m.group(1).strip().strip('"')))
    m2 = re.search(r'filename="([^"]+)"', h)
    if m2:
        return _basename_for_upload(m2.group(1))
    m3 = re.search(r"filename=([^;\s]+)", h)
    if m3:
        return _basename_for_upload(m3.group(1).strip('"'))
    return ""


def _resolved_path_is_under_dir(file_path: Path, directory: Path) -> bool:
    try:
        f = file_path.resolve()
        d = directory.resolve()
    except OSError:
        return False
    return f == d or d in f.parents


def _skill_invoke_max_body_chars() -> int:
    """
    去 frontmatter 后的 SKILL 正文单段长度上限。默认 120000；可用环境变量
    FLOPS_SKILL_INVOKE_MAX_BODY_CHARS 覆盖（建议 4096～2000000）。
    """
    raw = (os.environ.get("FLOPS_SKILL_INVOKE_MAX_BODY_CHARS") or "").strip()
    if raw:
        try:
            n = int(raw, 10)
            if 4096 <= n <= 2_000_000:
                return n
        except ValueError:
            pass
    return 120_000

# Windows：执行端把整段命令写入 .ps1 后用 PowerShell -File 执行；嵌套 `cmd /c` 极易引号错位导致灾难性路径解析。
_CMD_EXE_SWITCH_RE = re.compile(r"(?i)\bcmd(?:\.exe)?\s+/[ck]\b")
# local_delete 预检：避免单次统计拖太久。
_DELETE_PREFLIGHT_MAX_FILES = 300_000
# 预检遍历大目录时，每隔若干文件推送一次 meta，便于桌面端显示进度。
_DELETE_PREFLIGHT_META_EVERY_FILES = 5000


def _safe_local_tool_meta_send(meta_sender: Optional[Any], payload: Dict[str, Any]) -> None:
    """经 Executor WS stream_meta 上传到 Flops，再进入聊天 SSE tool_result_chunk.set。"""
    if not meta_sender or not isinstance(payload, dict) or not payload:
        return
    try:
        meta_sender(dict(payload))
    except Exception:
        pass



def _mark_shared_device_names(payload: Any) -> Any:
    """别的账号共享给我的执行端（服务端 shared=True）：显示名加 " · shared" 后缀。

    桌面端各处设备列表（后台任务胶囊、技能页等）都经本代理取数，在这里统一打标，
    不必逐个组件改；原始 shared / owner_user_id 字段照旧透传。
    """
    if not isinstance(payload, dict):
        return payload
    devices = payload.get("devices")
    if not isinstance(devices, list):
        return payload
    out = []
    for d in devices:
        if isinstance(d, dict) and d.get("shared") is True:
            base = str(d.get("device_name") or d.get("raw_device_id") or d.get("device_id") or "")
            if not base.endswith(" · shared"):
                d = {**d, "device_name": f"{base} · shared"}
        out.append(d)
    return {**payload, "devices": out}

class _AttachmentTransferProgressEmitter:
    """节流推送 attachment_transfer，经 stream_meta → SSE tool_result_chunk.set。"""

    def __init__(
        self,
        meta_sender: Optional[Any],
        *,
        direction: str,
        min_interval_s: float = 0.12,
        min_step_bytes: int = 256 * 1024,
    ) -> None:
        self._meta_sender = meta_sender
        self._direction = direction
        self._min_interval_s = min_interval_s
        self._min_step_bytes = min_step_bytes
        self._last_mono = 0.0
        self._last_done = -1
        self._last_phase = ""
        # (文件字节数, multipart body 总字节)；uploading 时附带 server_receive，与 Redis/SSE 标尺一致
        self._f2u_multipart_to_file: Optional[Tuple[int, int]] = None

    def set_f2u_multipart_to_file(self, file_total: int, multipart_body_total: int) -> None:
        if file_total > 0 and multipart_body_total > 0:
            self._f2u_multipart_to_file = (int(file_total), int(multipart_body_total))

    def emit(
        self,
        *,
        phase: str,
        bytes_done: int,
        bytes_total: Optional[int],
        force: bool = False,
    ) -> None:
        if not self._meta_sender:
            return
        now = time.monotonic()
        done = max(0, int(bytes_done))
        tot = int(bytes_total) if bytes_total is not None else None
        phase_changed = phase != self._last_phase
        self._last_phase = phase
        if not force and not phase_changed:
            if self._last_done >= 0 and (done - self._last_done) < self._min_step_bytes:
                if (now - self._last_mono) < self._min_interval_s:
                    return
        self._last_mono = now
        self._last_done = done
        att: Dict[str, Any] = {
            "direction": self._direction,
            "phase": phase,
            "bytes_done": done,
            "bytes_total": tot,
        }
        if (
            phase == "uploading"
            and self._f2u_multipart_to_file is not None
            and tot is not None
            and int(tot) > 0
        ):
            ft, btot = self._f2u_multipart_to_file
            if ft > 0 and btot > 0:
                file_done = min(ft, int(round(done * ft / btot)))
                att["server_receive"] = {
                    "bytes_done": file_done,
                    "bytes_total": ft,
                    "done": False,
                }
        _safe_local_tool_meta_send(self._meta_sender, {"attachment_transfer": att})


def _http_post_bytes_streaming(
    url: str,
    body: bytes,
    headers: Dict[str, str],
    timeout: float,
    progress: Optional[_AttachmentTransferProgressEmitter],
    *,
    upload_phase: str = "uploading",
) -> Tuple[int, bytes]:
    """分块写入请求体以便上报上传进度；返回 (status_code, response_body)。"""
    parsed = urlparse(url)
    host = parsed.hostname or ""
    if not host:
        raise ValueError("URL missing host")
    path = parsed.path or "/"
    if parsed.query:
        path = f"{path}?{parsed.query}"
    body_len = len(body)
    h_lower = {str(k).lower(): str(v) for k, v in headers.items()}
    if "content-length" not in h_lower:
        h_lower["content-length"] = str(body_len)

    conn = direct_http_connection(url, timeout=timeout)
    try:
        conn.putrequest("POST", path)
        for hk, hv in h_lower.items():
            conn.putheader(hk.replace("_", "-") if "_" in hk else hk, hv)
        conn.endheaders()
        sent = 0
        block = 256 * 1024
        while sent < body_len:
            piece = body[sent : sent + block]
            conn.send(piece)
            sent += len(piece)
            if progress:
                progress.emit(
                    phase=upload_phase,
                    bytes_done=sent,
                    bytes_total=body_len,
                    force=(sent >= body_len),
                )
        resp = conn.getresponse()
        try:
            raw = resp.read()
        finally:
            resp.close()
        return int(resp.status), raw
    finally:
        conn.close()


class _UploadCancelled(Exception):
    """should_stop 触发的内部信号，由 local_file_to_attachment_url 转换成 Cancelled 返回。"""


def _http_post_chunks_streaming(
    url: str,
    chunks: Iterable[bytes],
    content_length: int,
    headers: Dict[str, str],
    timeout: float,
    progress: Optional[_AttachmentTransferProgressEmitter],
    *,
    upload_phase: str = "uploading",
    should_stop: Optional[Callable[[], bool]] = None,
) -> Tuple[int, bytes]:
    """
    以已知 Content-Length 的分块流上传请求体（不缓存到内存）；进度按真实已发送字节驱动。
    chunks：任意 bytes 迭代器（外部按需 open/read 文件即可）。should_stop：定期回调，True 则中止并抛 _UploadCancelled。
    """
    parsed = urlparse(url)
    host = parsed.hostname or ""
    if not host:
        raise ValueError("URL missing host")
    path = parsed.path or "/"
    if parsed.query:
        path = f"{path}?{parsed.query}"
    h_lower = {str(k).lower(): str(v) for k, v in headers.items()}
    h_lower["content-length"] = str(int(content_length))

    conn = direct_http_connection(url, timeout=timeout)
    done_ev = threading.Event()
    abort_reason: List[str] = []
    deadline = time.monotonic() + max(0.5, float(timeout))
    watcher: Optional[threading.Thread] = None

    def _force_abort_conn() -> None:
        try:
            sock = getattr(conn, "sock", None)
            if sock is not None:
                try:
                    sock.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass
                try:
                    sock.close()
                except OSError:
                    pass
        except Exception:  # noqa: BLE001
            pass
        try:
            conn.close()
        except Exception:  # noqa: BLE001
            pass

    if should_stop is not None or float(timeout) <= 120.0:
        def _watch_abort() -> None:
            while not done_ev.wait(0.1):
                if should_stop is not None:
                    try:
                        if should_stop():
                            abort_reason.append("cancelled")
                            _force_abort_conn()
                            return
                    except Exception:  # noqa: BLE001
                        pass
                if time.monotonic() >= deadline:
                    abort_reason.append("timeout")
                    _force_abort_conn()
                    return

        watcher = threading.Thread(target=_watch_abort, daemon=True)
        watcher.start()

    try:
        conn.putrequest("POST", path)
        for hk, hv in h_lower.items():
            conn.putheader(hk.replace("_", "-") if "_" in hk else hk, hv)
        conn.endheaders()
        sent = 0
        for chunk in chunks:
            if not chunk:
                continue
            if should_stop is not None and should_stop():
                raise _UploadCancelled()
            conn.send(chunk)
            sent += len(chunk)
            if progress:
                progress.emit(
                    phase=upload_phase,
                    bytes_done=sent,
                    bytes_total=int(content_length),
                    force=(sent >= int(content_length)),
                )
        resp = conn.getresponse()
        try:
            raw = resp.read()
        finally:
            resp.close()
        return int(resp.status), raw
    except _UploadCancelled:
        raise
    except Exception as exc:
        if abort_reason:
            if abort_reason[0] == "cancelled":
                raise _UploadCancelled() from exc
            if abort_reason[0] == "timeout":
                raise TimeoutError(f"upload timed out after {float(timeout):.1f}s") from exc
        raise
    finally:
        done_ev.set()
        if watcher is not None:
            watcher.join(timeout=1.0)
        _force_abort_conn()


def _forward_f2u_cos_progress_sse(
    base_url: str,
    progress_id: str,
    access_token: str,
    meta_sender: Any,
    should_stop: Callable[[], bool],
    progress_route: str = "api/file_to_url/progress",
) -> None:
    """订阅 GET …/{progress_route}：转发 cos_upload；遇 404 等重试；should_stop 含用户取消。

    progress_route 随上传路由走（附件走 api/file_to_url/progress，Cocoder 预览走
    api/cocoder_preview_upload/progress）；两条路由在服务端是各自独立的 Redis 进度命名空间。
    """
    conn: Optional[http.client.HTTPConnection] = None
    try:
        root = (base_url or "").strip().rstrip("/") + "/"
        route = (progress_route or "api/file_to_url/progress").strip().lstrip("/")
        full = urljoin(root, f"{route}?progress_id={quote(progress_id, safe='')}")
        pu = urlparse(full)
        host = (pu.hostname or "").strip()
        if not host:
            return
        path_q = (pu.path or "/") + (("?" + pu.query) if pu.query else "")
        headers = {
            "Authorization": f"Bearer {access_token}",
            "Accept": "text/event-stream",
            "User-Agent": "FlopsExecutor/1.0",
            "Connection": "close",
        }
        deadline = time.monotonic() + 25.0
        resp: Optional[http.client.HTTPResponse] = None
        while time.monotonic() < deadline and not should_stop():
            try:
                if conn is not None:
                    try:
                        conn.close()
                    except Exception:
                        pass
                    conn = None
                resp = None
                conn = direct_http_connection(full, timeout=300)
                conn.request("GET", path_q, headers=headers)
                resp = conn.getresponse()
                status = int(resp.status)
                if status == 200:
                    break
                try:
                    resp.read()
                except Exception:
                    pass
                try:
                    conn.close()
                except Exception:
                    pass
                conn = None
                resp = None
                if status not in (404, 408, 429, 502, 503, 504):
                    return
            except Exception:
                if conn is not None:
                    try:
                        conn.close()
                    except Exception:
                        pass
                conn = None
                resp = None
            time.sleep(0.1)
        if conn is None or resp is None or int(resp.status) != 200:
            return
        # 勿对 SSE 设短读超时：服务端可能数秒内 JSON 未变（极少见），2s 超时只会徒增空转读重试。
        # 服务端每帧带 _sse_tick 以穿透代理缓冲；此处按 sr/cu/done 去重再发 WS，避免同值刷屏。
        last_prog_sig: Optional[str] = None
        while not should_stop():
            try:
                line = resp.fp.readline()
            except (socket.timeout, OSError):
                if should_stop():
                    break
                continue
            if not line:
                break
            try:
                s = line.decode("utf-8", errors="replace").strip()
            except Exception:
                continue
            if not s.startswith("data:"):
                continue
            raw_j = s[5:].strip()
            if not raw_j:
                continue
            try:
                payload = json.loads(raw_j)
            except json.JSONDecodeError:
                continue
            sr = payload.get("server_receive")
            cu = payload.get("cos_upload")
            if isinstance(sr, dict) or isinstance(cu, dict):
                sig = json.dumps(
                    {"sr": sr, "cu": cu, "done": bool(payload.get("done"))},
                    ensure_ascii=False,
                    sort_keys=True,
                )
                if sig == last_prog_sig:
                    if payload.get("done") is True:
                        break
                    continue
                last_prog_sig = sig
                att: Dict[str, Any] = {
                    "direction": "upload",
                    "progress_mode": "dual",
                    "phase": "done" if payload.get("done") is True else "uploading",
                }
                if isinstance(sr, dict):
                    att["server_receive"] = sr
                if isinstance(cu, dict):
                    att["cos_upload"] = cu
                _safe_local_tool_meta_send(meta_sender, {"attachment_transfer": att})
            else:
                phase_raw = payload.get("phase")
                phase = str(phase_raw).strip() if phase_raw is not None else ""
                if phase == "cos_upload":
                    done = int(payload.get("bytes_done") or 0)
                    bt = payload.get("bytes_total")
                    tot: Optional[int] = None
                    if isinstance(bt, (int, float)) and not isinstance(bt, bool):
                        tot = int(bt)
                    _safe_local_tool_meta_send(
                        meta_sender,
                        {
                            "attachment_transfer": {
                                "direction": "upload",
                                "phase": phase,
                                "bytes_done": done,
                                "bytes_total": tot,
                            }
                        },
                    )
            if payload.get("done") is True:
                break
    except Exception:
        pass
    finally:
        try:
            if conn is not None:
                conn.close()
        except Exception:
            pass


def _windows_command_line_invokes_cmd_exe(command: str) -> bool:
    if sys.platform != "win32":
        return False
    return bool(_CMD_EXE_SWITCH_RE.search(command or ""))


def _powershell_single_quoted_literal(s: str) -> str:
    """PowerShell 单引号字符串字面量（' 转义为 ''）。"""
    return "'" + (s or "").replace("'", "''") + "'"


# ── local_exec_command env profile（conda / venv）──────────────────────────
# 与 Flops server.py 的 schema 一致：`conda_env` / `conda_prefix` / `venv` 三者互斥、可选。
# 新客户端声明 capability `executor.command.env_profile` 后，Flops 服务端会把这三个字段
# **透传**到执行端；此处由执行端自己按 sys.platform 进行 shell 包装（比服务端基于 device_name 前缀更可靠）。
# 旧版 Flops 服务端永远不会发来这些字段（服务端剥离），因此旧版与新版执行端的行为都稳定。
_ENV_PROFILE_FIELDS: Tuple[str, ...] = ("conda_env", "conda_prefix", "venv")
_ENV_PROFILE_CONDA_NAME_RE = re.compile(r"^[A-Za-z0-9._\-]+$")
# 路径字段不能带引号/反引号/美元符/换行，避免拼接进包装字符串时被 shell 解释或越界
_ENV_PROFILE_PATH_FORBIDDEN_RE = re.compile(r'[`$"\n\r\x00]')

# —— conda 可用性探测 ——
# 仅当本机能找到 conda 可执行文件时，runtime_info / _get_executor_capabilities_list 才会声明
# capability `executor.command.conda`；Flops 服务端据此决定是否把 conda_env / conda_prefix 暴露给
# LLM 工具 schema。探测包含两层：
#   1) `shutil.which("conda")`：利用 python_core 进程的 PATH；
#   2) 一组常见安装路径：部分用户只在 shell rc 里 `conda init`，python_core 进程里 PATH 拿不到，
#      但实际登录 shell（zsh -il / bash -il / pwsh -Login）能找到 conda。用路径兜底避免漏报。
# **不做进程内缓存**：每次构建能力列表（runtime_info / _get_executor_capabilities_list，含 WS
# update_capabilities）都会重新探测，用户新装 conda 后下一轮能力上报即生效。local_exec 包装
# 路径用同一函数，每次执行命令也会重新探测，与能力展示一致。
def _candidate_conda_install_paths() -> List[Path]:
    home = Path.home()
    if sys.platform == "win32":
        return [
            home / "miniconda3" / "Scripts" / "conda.exe",
            home / "anaconda3" / "Scripts" / "conda.exe",
            home / "miniforge3" / "Scripts" / "conda.exe",
            home / "mambaforge" / "Scripts" / "conda.exe",
            Path("C:/ProgramData/miniconda3/Scripts/conda.exe"),
            Path("C:/ProgramData/Anaconda3/Scripts/conda.exe"),
        ]
    return [
        home / "miniconda3" / "bin" / "conda",
        home / "anaconda3" / "bin" / "conda",
        home / "miniforge3" / "bin" / "conda",
        home / "mambaforge" / "bin" / "conda",
        Path("/opt/conda/bin/conda"),
        Path("/opt/miniconda3/bin/conda"),
        Path("/opt/anaconda3/bin/conda"),
        Path("/opt/homebrew/Caskroom/miniconda/base/bin/conda"),  # Apple Silicon Homebrew
        Path("/usr/local/Caskroom/miniconda/base/bin/conda"),      # Intel macOS Homebrew
        Path("/usr/local/miniconda3/bin/conda"),
        Path("/usr/local/anaconda3/bin/conda"),
    ]


def _detect_conda_available() -> bool:
    """每次调用都重新探测。True 表示本机能定位到 conda，可声明 `executor.command.conda` 并在包装时使用 conda run。"""
    try:
        if shutil.which("conda"):
            return True
        for p in _candidate_conda_install_paths():
            try:
                if p.exists():
                    return True
            except OSError:
                # 网络驱动器 / 权限问题 → 跳过该候选
                continue
    except Exception:
        pass
    return False


def _detect_wsl_available() -> bool:
    """Windows only。True 表示本机能定位到 wsl.exe 且至少装了一个真实发行版（排除 docker-desktop*）。

    与 _detect_conda_available 一致：每次构建能力列表时重新探测、不缓存，用户装好 WSL 后下一轮上报即生效。
    `wsl -l -q` 只列发行版、不会启动 VM，开销极小，也不会触发 ~3s 冷启动。
    """
    if sys.platform != "win32":
        return False
    try:
        wsl = wsl_executable()
        if not os.path.isfile(wsl):
            return False
        out = subprocess.run(  # noqa: S603
            [wsl, "-l", "-q"],
            capture_output=True,
            timeout=5,
            **windows_subprocess_kwargs(),
        )
        raw = out.stdout or b""
        # wsl.exe 输出惯用 UTF-16LE；失败再退 UTF-8
        try:
            text = raw.decode("utf-16-le")
        except Exception:
            text = raw.decode("utf-8", errors="replace")
        names = [ln.strip().strip("\x00") for ln in text.splitlines()]
        real = [n for n in names if n and not n.lower().startswith("docker-desktop")]
        return len(real) > 0
    except Exception:
        return False


def _validate_local_exec_env_profile(payload: Dict[str, Any]) -> Optional[str]:
    """返回错误描述；无错误返回 None。校验 conda_env/conda_prefix/venv 三字段互斥 + 值合法。"""
    selected: List[Tuple[str, str]] = []
    for key in _ENV_PROFILE_FIELDS:
        v = str(payload.get(key) or "").strip()
        if v:
            selected.append((key, v))
    if not selected:
        return None
    if len(selected) > 1:
        names = ", ".join(k for k, _ in selected)
        return (
            f"local_exec_command env profile 参数互斥，只能在 conda_env / conda_prefix / venv 三者中择一；"
            f"当前同时提供了: {names}。"
        )
    key, val = selected[0]
    if key == "conda_env":
        if not _ENV_PROFILE_CONDA_NAME_RE.match(val):
            return (
                "conda_env 必须仅包含字母、数字、点、下划线、连字符（匹配 ^[A-Za-z0-9._-]+$）；"
                "其它字符可能被 shell 解释导致注入风险。"
            )
    else:
        if _ENV_PROFILE_PATH_FORBIDDEN_RE.search(val):
            return (
                f"{key} 路径包含禁止字符（反引号、$、双引号、换行、NUL）；"
                "请改用普通文件路径或不要包含可被 shell 解释的特殊字符。"
            )
    return None


def _apply_local_exec_env_profile_wrap(command: str, payload: Dict[str, Any], use_wsl: bool = False) -> str:
    """按 payload 中声明的环境把 command 包装一层。调用方应先通过 `_validate_local_exec_env_profile`。

    - conda_env → bash 语义（Unix 或 use_wsl）：`conda run -n ... --no-capture-output bash -c '…LD_LIBRARY_PATH…; <cmd>'`；
      原生 Windows：`conda run -n ... --no-capture-output <cmd>`（PowerShell 承载）
    - conda_prefix → 同上，`-p` 模式
    - venv（原生 Windows）→ `& "<venv>\\Scripts\\Activate.ps1"; if ($?) { <cmd> }`
    - venv（Unix 或 use_wsl）→ `. '<venv>/bin/activate' && <cmd>`
    - 三字段都未提供 → 原样返回
    - **兜底**：若本机未检测到 conda 但 payload 里带了 conda_env/conda_prefix，
      说明上游（老版 Flops 服务端或未根据 cap 裁剪 schema 的客户端）发来了本机跑不动的参数。
      此时静默退回到原命令，按「当前默认环境」运行；这与能力协商层约定一致 —— schema 侧没有 `conda` cap
      时就不应该把这两个参数暴露给 agent，执行端这里做的是最后一道防御。

    use_wsl：命令将在 WSL2 内由 bash 执行，因此一律走 bash 包装分支（而非 PowerShell）。
    且**跳过宿主 conda 探测**：宿主 conda ≠ distro 内 conda，conda 解析交给 WSL 内的 login shell / `conda run`。
    """
    conda_env = str(payload.get("conda_env") or "").strip()
    conda_prefix = str(payload.get("conda_prefix") or "").strip()
    venv = str(payload.get("venv") or "").strip()
    # use_wsl 时命令在 distro 内跑，用 bash 语法；原生 Windows 用 PowerShell 语法
    bash_like = (sys.platform != "win32") or use_wsl
    if (conda_env or conda_prefix) and not use_wsl:
        if not _detect_conda_available():
            return command
    if conda_env:
        if not bash_like:
            return f'conda run -n "{conda_env}" --no-capture-output {command}'
        inner = (command or "").strip()
        return f'conda run -n "{conda_env}" --no-capture-output bash -c {shlex.quote(inner)}'
    if conda_prefix:
        if not bash_like:
            return f'conda run -p {shlex.quote(conda_prefix)} --no-capture-output {command}'
        inner = (command or "").strip()
        return f"conda run -p {shlex.quote(conda_prefix)} --no-capture-output bash -c {shlex.quote(inner)}"
    if venv:
        trimmed = venv.rstrip("/\\")
        if not bash_like:
            activate = trimmed + "\\Scripts\\Activate.ps1"
            return f'& "{activate}"; if ($?) {{ {command} }}'
        activate = trimmed + "/bin/activate"
        # 校验已挡掉单引号之外的危险字符；单引号本身用 POSIX 经典转义兼容
        quoted = "'" + activate.replace("'", "'\"'\"'") + "'"
        return f". {quoted} && {command}"
    return command


def _build_cursor_agent_shell_command(
    *,
    exe: str,
    sub: List[str],
    model: str,
    resume_session_id: Optional[str],
    prompt: str,
) -> str:
    """
    与 exec_workspace_command 一致：交给 run_via_user_shell（Windows: pwsh -Login / Unix: 登录 shell PTY）。

    Windows 用 PowerShell 脚本 + Base64 传 prompt，避免引号/换行转义问题。
    Unix 用 shlex.join 单行命令。
    """
    if sys.platform == "win32":
        elems: List[str] = []
        for p in sub:
            elems.append(_powershell_single_quoted_literal(p))
        elems.extend(
            [
                _powershell_single_quoted_literal("--trust"),
                # --force：无条件放行命令执行（除非显式 deny），对齐 claude 的
                # --permission-mode bypassPermissions。只 --trust 仅信任工作区、命令仍走
                # 审批，headless 下没人批 → shell 被静默拦。用正式名 --force（非别名 --yolo）。
                _powershell_single_quoted_literal("--force"),
                _powershell_single_quoted_literal("--model"),
                _powershell_single_quoted_literal(model),
                _powershell_single_quoted_literal("-p"),
                _powershell_single_quoted_literal("--output-format"),
                _powershell_single_quoted_literal("stream-json"),
                _powershell_single_quoted_literal("--stream-partial-output"),
            ]
        )
        if resume_session_id:
            elems.extend(
                [
                    _powershell_single_quoted_literal("--resume"),
                    _powershell_single_quoted_literal(resume_session_id),
                ]
            )
        b64 = base64.b64encode((prompt or "").encode("utf-8")).decode("ascii")
        lines = [
            f"$exe = {_powershell_single_quoted_literal(exe)}",
            "$promptText = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String("
            + _powershell_single_quoted_literal(b64)
            + "))",
            "$arguments = @(",
            ",\n".join(f"  {e}" for e in elems),
            ")",
            "$arguments += $promptText",
            "& $exe @arguments",
            "exit $LASTEXITCODE",
        ]
        return "\n".join(lines)
    argv: List[str] = [
        exe,
        *sub,
        "--trust",
        # --force：对齐 claude 的 bypassPermissions —— 只 --trust 命令仍走审批、headless 拦死。
        "--force",
        "--model",
        model,
        "-p",
        "--output-format",
        "stream-json",
        "--stream-partial-output",
    ]
    if resume_session_id:
        argv.extend(["--resume", resume_session_id])
    argv.append(prompt)
    return shlex.join(argv)


def _build_claude_agent_shell_command(
    *,
    exe: str,
    model: str,
    resume_session_id: Optional[str],
    prompt: str,
    title: Optional[str] = None,
) -> str:
    """
    与 _build_cursor_agent_shell_command 同构：交给 run_via_user_shell（Windows: pwsh / Unix: 登录 shell PTY）。

    headless 调用：``claude -p --output-format stream-json --verbose --permission-mode bypassPermissions``。
    bypassPermissions 对标 Cursor 的 ``--trust``（执行端为用户自有可信环境，赋予全权以便自动完成任务）。
    工作目录由 run_via_user_shell 的 cwd 决定（claude 无 --cwd，读进程 cwd）。
    model 为空 / auto / default 时不传 --model（用执行端 claude 的默认模型）。
    """
    pass_model = model and model.strip().lower() not in ("", "auto", "default")
    if sys.platform == "win32":
        elems: List[str] = [
            _powershell_single_quoted_literal("-p"),
            _powershell_single_quoted_literal("--output-format"),
            _powershell_single_quoted_literal("stream-json"),
            _powershell_single_quoted_literal("--verbose"),
            _powershell_single_quoted_literal("--permission-mode"),
            _powershell_single_quoted_literal("bypassPermissions"),
        ]
        if title is not None:
            elems.extend([_powershell_single_quoted_literal("--name"), _powershell_single_quoted_literal(title)])
        if pass_model:
            elems.extend(
                [
                    _powershell_single_quoted_literal("--model"),
                    _powershell_single_quoted_literal(model),
                ]
            )
        if resume_session_id:
            elems.extend(
                [
                    _powershell_single_quoted_literal("--resume"),
                    _powershell_single_quoted_literal(resume_session_id),
                ]
            )
        b64 = base64.b64encode((prompt or "").encode("utf-8")).decode("ascii")
        lines = [
            f"$exe = {_powershell_single_quoted_literal(exe)}",
            "$promptText = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String("
            + _powershell_single_quoted_literal(b64)
            + "))",
            "$arguments = @(",
            ",\n".join(f"  {e}" for e in elems),
            ")",
            "$arguments += $promptText",
            "& $exe @arguments",
            "exit $LASTEXITCODE",
        ]
        return "\n".join(lines)
    argv: List[str] = [
        exe,
        "-p",
        "--output-format",
        "stream-json",
        "--verbose",
        "--permission-mode",
        "bypassPermissions",
    ]
    if pass_model:
        argv.extend(["--model", model])
    if resume_session_id:
        argv.extend(["--resume", resume_session_id])
    if title is not None:
        argv.extend(["--name", title])
    argv.append(prompt)
    return shlex.join(argv)


def _build_agy_agent_argv(*, exe: str, model: str, resume_session_id: Optional[str], prompt: str) -> List[str]:
    """Build Flops' documented full-access AGY headless invocation.

    This is process-scoped: it does not write AGY settings and matches the
    high-privilege launch policy already used for Codex and Claude.
    """
    # AGY's -p consumes the following token as its prompt.  Keep the prompt in
    # its own argv item attached to the flag, after every other option.  This
    # is deliberately a vector, not manually-concatenated shell text, so
    # whitespace, quotes, leading dashes and newlines survive unchanged.
    argv: List[str] = [exe, "--dangerously-skip-permissions", "--output-format", "stream-json"]
    if model and model.lower() not in ("auto", "default"):
        argv.extend(["--model", model])
    if resume_session_id:
        argv.extend(["--conversation", resume_session_id])
    argv.append(f"-p={prompt}")
    return argv


def _build_agy_agent_shell_command(*, exe: str, model: str, resume_session_id: Optional[str], prompt: str) -> str:
    """Serialize AGY argv only at the login-shell boundary."""
    argv = _build_agy_agent_argv(
        exe=exe, model=model, resume_session_id=resume_session_id, prompt=prompt,
    )
    if sys.platform == "win32":
        return "& " + " ".join(_powershell_single_quoted_literal(x) for x in argv)
    return shlex.join(argv)


def _agy_redacted_shell_command(*, exe: str, model: str, resume_session_id: Optional[str]) -> str:
    """Safe debug-log representation; never include the user prompt."""
    return _build_agy_agent_shell_command(
        exe=exe, model=model, resume_session_id=resume_session_id, prompt="[redacted]",
    )


def _agy_agent_env(payload: Dict[str, Any], member_proxy=None) -> Dict[str, str]:
    """Per-turn environment from the target device's Flops-owned proxy file."""
    from ...executor.agy_proxy import AgyProxyConfigError, child_env
    _ = payload  # server-supplied proxy fields are deliberately ignored.
    try:
        return child_env(dict(os.environ), member_proxy=member_proxy)
    except AgyProxyConfigError as exc:
        # Never include a configuration value in an error/result/log.
        raise RuntimeErrorResponse(400, str(exc)) from exc


def _prepare_agy_new_session_queue_setting(resume_session_id: Optional[str]) -> bool:
    """Persist the queue choice only before a new AGY session is launched."""
    if resume_session_id:
        return False
    from ...executor.agy_settings import ensure_new_session_send_immediately
    return ensure_new_session_send_immediately()


def _agy_acp_steer_enabled() -> bool:
    """Whether AGY's single-writer ACP append controller is available.

    ACP is the default for new AGY sessions.  ``accepted`` remains only a
    local transport acknowledgement; Antigravity itself decides whether an
    in-flight prompt queues or is handled at a safe boundary.  Operators can
    still set the environment variable to an explicit false value for a
    conservative headless fallback while rolling out an executor update.
    """
    configured = os.environ.get("FLOPS_ENABLE_AGY_ACP_STEER")
    if configured is None or not str(configured).strip():
        return True
    return str(configured).strip().lower() in {"1", "true", "yes", "on"}


def _build_codex_agent_shell_command(
    *,
    exe: str,
    sub: List[str],
    model: str,
    resume_session_id: Optional[str],
    prompt: str,
    cwd: str,
) -> str:
    """
    与 _build_cursor_agent_shell_command / _build_claude_agent_shell_command 同构：交给
    run_via_user_shell（Windows: pwsh -Login / Unix: 登录 shell PTY）。

    headless 调用：``codex -C <cwd> exec --json --skip-git-repo-check
    --dangerously-bypass-approvals-and-sandbox [-m <model>] <prompt>``。
    ``--dangerously-bypass-approvals-and-sandbox`` 对标 Cursor 的 ``--trust``/Claude 的
    ``bypassPermissions`` —— 执行端为用户自有可信环境，赋予全权以便自动完成任务。
    续接是**子命令**而非旗标：``codex -C <cwd> exec resume <thread_id> ...``，resume 紧跟 ``exec``。
    ``-C <cwd>`` 是**顶层** codex 旗标（exec resume 子命令不接受 -C，会报 unexpected argument），
    故置于 exe 与子命令之间；codex 无隐式读进程 cwd 的约定，须显式传。
    model 为空 / auto / default 时不传 ``-m``（用执行端 codex 的默认模型）。
    """
    pass_model = bool(model) and model.strip().lower() not in ("", "auto", "default")
    if sys.platform == "win32":
        # -C/--cd 是顶层 codex 旗标，须置于子命令(exec)之前——exec resume 下不接受 -C。
        elems: List[str] = [
            _powershell_single_quoted_literal("-C"),
            _powershell_single_quoted_literal(cwd),
            *[_powershell_single_quoted_literal(p) for p in sub],
        ]
        if resume_session_id:
            elems.extend(
                [
                    _powershell_single_quoted_literal("resume"),
                    _powershell_single_quoted_literal(resume_session_id),
                ]
            )
        elems.extend(
            [
                _powershell_single_quoted_literal("--json"),
                _powershell_single_quoted_literal("--skip-git-repo-check"),
                _powershell_single_quoted_literal("--dangerously-bypass-approvals-and-sandbox"),
            ]
        )
        if pass_model:
            elems.extend(
                [
                    _powershell_single_quoted_literal("-m"),
                    _powershell_single_quoted_literal(model),
                ]
            )
        b64 = base64.b64encode((prompt or "").encode("utf-8")).decode("ascii")
        lines = [
            f"$exe = {_powershell_single_quoted_literal(exe)}",
            "$promptText = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String("
            + _powershell_single_quoted_literal(b64)
            + "))",
            "$arguments = @(",
            ",\n".join(f"  {e}" for e in elems),
            ")",
            "$arguments += $promptText",
            "& $exe @arguments",
            "exit $LASTEXITCODE",
        ]
        return "\n".join(lines)
    # -C/--cd 是顶层 codex 旗标（`codex -C <dir> exec ...`），exec resume 子命令下不接受它
    # （会报 unexpected argument '-C'）。置于 exe 与子命令之间，对 exec / exec resume 都生效。
    argv: List[str] = [exe, "-C", cwd, *sub]
    if resume_session_id:
        argv.extend(["resume", resume_session_id])
    argv.extend(
        [
            "--json",
            "--skip-git-repo-check",
            "--dangerously-bypass-approvals-and-sandbox",
        ]
    )
    if pass_model:
        argv.extend(["-m", model])
    argv.append(prompt)
    return shlex.join(argv)


def _safe_unzip_bytes_to_dir(zip_bytes: bytes, dest_dir: Path) -> int:
    """将 zip 字节安全解压到 dest_dir（拒绝 zip slip / ..）。"""
    dest_dir = dest_dir.resolve()
    dest_dir.mkdir(parents=True, exist_ok=True)
    written = 0
    with zipfile.ZipFile(io.BytesIO(zip_bytes), "r") as zf:
        for info in zf.infolist():
            name = info.filename.replace("\\", "/")
            if info.is_dir() or name.endswith("/"):
                continue
            parts = Path(name).parts
            if ".." in parts or Path(name).is_absolute():
                raise RuntimeErrorResponse(400, f"Unsafe path in zip: {info.filename!r}")
            target = (dest_dir / name).resolve()
            if target != dest_dir and dest_dir not in target.parents:
                raise RuntimeErrorResponse(400, f"Zip slip refused: {info.filename!r}")
            target.parent.mkdir(parents=True, exist_ok=True)
            with zf.open(info, "r") as src, open(target, "wb") as out:
                shutil.copyfileobj(src, out)
            written += 1
    return written


def _is_skill_zip_noise_path(path: Path) -> bool:
    """解压后根目录里常见的无关项：不参与「是否只有一个顶层文件夹」的判断。"""
    name = path.name
    if name == "__MACOSX" or name == ".DS_Store":
        return True
    if name.startswith("._"):
        return True
    return False


def _executor_timeout_seconds(raw: Any) -> int:
    """payload 未提供或非法或非正时，按「一天」处理（与 server 端缺省一致）。"""
    if raw is None or (isinstance(raw, str) and not str(raw).strip()):
        return _TOOL_TIMEOUT_CAP_SEC
    try:
        v = int(raw)
    except (TypeError, ValueError):
        return _TOOL_TIMEOUT_CAP_SEC
    if v <= 0:
        return _TOOL_TIMEOUT_CAP_SEC
    return max(1, min(v, _TOOL_TIMEOUT_CAP_SEC))


def _cursor_agent_total_cap_seconds(raw: Any) -> int:
    """0 表示不按总时长截断；否则限制在 1～86400 秒。"""
    if raw is None or (isinstance(raw, str) and not str(raw).strip()):
        return 0
    try:
        v = int(raw)
    except (TypeError, ValueError):
        return 0
    return max(0, min(v, _TOOL_TIMEOUT_CAP_SEC))


def _subagent_session_id_wait_seconds(raw: Any, default: float) -> float:
    """后台 spawn 时为拿 session_id 的有界等待秒数；非法/缺省用 default，上限 60s。

    0（或负）表示完全不等——纯 task_id 模式，session_id 全靠事后补挂。
    """
    if raw is None or (isinstance(raw, str) and not str(raw).strip()):
        return float(default)
    try:
        v = float(raw)
    except (TypeError, ValueError):
        return float(default)
    return max(0.0, min(v, 60.0))


def _claude_agent_env() -> Dict[str, str]:
    """跑 claude CLI 用的环境变量。

    claude 在 root 下拒绝 --dangerously-skip-permissions(=bypassPermissions)，除非声明受控沙箱。
    专用算力执行端（如 Kiri4090）常以 root 跑，本就要全权自动 → 注入 IS_SANDBOX=1 放行。
    """
    env = dict(os.environ)
    if hasattr(os, "geteuid") and os.geteuid() == 0:
        env.setdefault("IS_SANDBOX", "1")
    return env


class RuntimeService:
    def __init__(self, store: SessionStore, config_store: AppConfigStore):
        from ..network_policy import NetworkPreferences
        self.network_preferences = NetworkPreferences(store._file.parent / "network-settings.json")
        self.store = store
        self._member_proxy_lock = threading.Lock()
        self._member_proxy = None
        from ...executor.coding_agents import CodingAgents
        self.coding_agents = CodingAgents(self._base_executor_capabilities, lambda: self.store.load(),
                                          self._ensure_member_proxy,
                                          diagnostics_dir=store._file.parent / "coding-agent-diagnostics",
                                          session_snapshot=lambda: self.store.locked_snapshot())
        self.config_store = config_store
        self.client_remote = ClientRemote()
        from .oauth_loopback import OAuthLoopback
        self._oauth = OAuthLoopback(self._load_session_or_raise, self.client_remote.oauth_request)
        self.executor_remote = ExecutorRemote()
        self._git_queries = GitQueryService(getattr(store, "_file", Path.home() / ".flops-desktop" / "session.json").parent)
        self._executor_state: Dict[str, Any] = {
            "registered": False,
            "connection_state": "starting",
            "retry_attempt": 0,
            "retry_in_seconds": 0,
            "last_success_at": None,
            "last_attempt_at": None,
            "last_error": None,
        }
        self._codex_sessions = None
        self._codex_sessions_lock = threading.Lock()
        self._agy_sessions = None
        self._agy_sessions_lock = threading.Lock()
        self._claude_sessions = None
        self._claude_sessions_lock = threading.RLock()
        self._executor_lock = threading.Lock()
        self._status_capabilities_lock = threading.Lock()
        self._status_capabilities_pending = False
        self._status_capabilities_snapshot: Dict[str, Any] = {}
        self._status_capabilities_refresh_after = 0.0
        self._stop_event = threading.Event()
        self._executor_thread: Optional[threading.Thread] = None
        self._workspace_skills_sync_lock = threading.Lock()
        self._workspace_skills_sync_fn: Optional[Callable[[], None]] = None
        self._active_process_lock = threading.Lock()
        self._active_processes: Dict[str, Any] = {}
        # 正在运行的 subagent 会话：agent_type -> {session_id, ...}（供 find 的 running 过滤）
        self._running_agent_sessions: Dict[str, Set[str]] = {}
        # 取消唯一路径：服务端按 conversation 找出所有在跑的 task，逐个经 WS 下发 cancel_tool(task_id)，
        # 执行端标记该 task 并在执行循环内 terminate 对应子进程（per-task 隔离，不影响同设备其他对话）。
        self._cancelled_tool_task_ids: Set[str] = set()
        self._active_computer_use_task_ids: Set[str] = set()
        self._active_computer_use_task_owners: Dict[str, Tuple[str, str]] = {}
        # WSL2 保活：避免 distro 因空闲被 vmIdleTimeout 下电，导致零散命令反复吃 ~3s 冷启动。
        self._wsl_keepalive_thread: Optional[threading.Thread] = None
        self._wsl_keepalive_stop = threading.Event()
        # 每对话一把锁：合并对同一份 conv-meta 的并发拉取。一次 subscribe 会背靠背 resolve
        # K_conv + K_agent，多个重叠 subscribe（boot + inbox + StrictMode 重挂）又各发一组；
        # 缺锁时它们都在缓存写好前各自发一次 get_conversation GET（trace 里 0.03s/0.41s 两连发）。
        self._conv_crypto_locks_guard = threading.Lock()
        self._conv_crypto_locks: Dict[str, threading.Lock] = {}
        # 磁盘透镜（Disk Lens）扫描生命周期：scan_id -> 扫描状态，本执行端进程内存维护，
        # 重启即丢——与 bg_task_registry 同一套"看不见即不在"的取舍，见 disk_scan.py 顶部注释。
        self._disk_scans = DiskScanRegistry()
        self._performance_sampler = PerformanceSampler()
        self._portfwd_manager: Optional[Any] = None

    def set_portfwd_manager(self, manager: Any) -> None:
        self._portfwd_manager = manager

    def _handle_portfwd_control(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        manager = self._portfwd_manager
        if manager is None:
            return {"ok": False, "error": "portfwd_unavailable"}
        op = str(payload.get("op") or "")
        try:
            if op == "status":
                result = manager.status()
            elif op == "export":
                result = manager.export(payload.get("port"), payload.get("name"))
            elif op == "revoke":
                result = manager.revoke(payload.get("id"))
            else:
                return {"ok": False, "error": "unknown_op"}
            return {"ok": True, "result": result}
        except Exception as exc:
            return {"ok": False, "error": str(getattr(exc, "code", "internal_error")),
                    "message": str(getattr(exc, "message", ""))}

    def cancel_executor_tool_task(self, task_id: str) -> None:
        """由执行端 WebSocket 收到 cancel_tool 时调用：终止该 task 对应子进程 / 搜索线程。"""
        tid = str(task_id or "").strip()
        if not tid:
            return
        with self._active_process_lock:
            self._cancelled_tool_task_ids.add(tid)
            proc = self._active_processes.get(tid)
            is_computer_use_task = tid in self._active_computer_use_task_ids
            cu_owner = self._active_computer_use_task_owners.get(tid)
        if proc is not None:
            try:
                proc.terminate()
            except Exception:
                pass
        if self._codex_sessions is not None:
            self._codex_sessions.cancel(tid)
        if self._claude_sessions is not None:
            # Interrupts only the turn carrying this task; the writer keeps
            # running for other queued messages.
            self._claude_sessions.cancel(tid)
        # ACP has no documented cancel/interrupt method.  In particular, do not
        # terminate its process: it may own other safely-queued messages.
        self.cancel_search(tid)
        if is_computer_use_task:
            _abort_fn = globals().get("abort_active_computer_use_call")
            if callable(_abort_fn):
                try:
                    _abort_fn(tid)
                except Exception:  # noqa: BLE001
                    pass
        if is_computer_use_task and computer_use_bridge_available():
            owner_uid, owner_cid = cu_owner if isinstance(cu_owner, tuple) else ("", "")
            threading.Thread(
                target=cancel_computer_use,
                args=(tid, "cancel_tool"),
                kwargs={"conversation_id": owner_cid, "user_id": owner_uid},
                daemon=True,
            ).start()

    def cancel_search(self, task_id: str) -> None:
        """置位在途 local_search_files 的 stop_event，tree_grep 在下一检查点收束。

        搜索还没开跑（线程池排队）时记入 pending，开跑注册时消费。
        """
        tid = str(task_id or "").strip()
        if not tid:
            return
        with _search_cancel_lock:
            ev = _search_cancel_events.get(tid)
            if ev is None:
                _search_cancel_pending[tid] = None
                while len(_search_cancel_pending) > _SEARCH_CANCEL_PENDING_MAX:
                    _search_cancel_pending.pop(next(iter(_search_cancel_pending)))
        if ev is not None:
            ev.set()

    def _f2u_tool_cancelled(self, task_id: Optional[str]) -> bool:
        """服务端经 WS 下发 cancel_tool(task_id) 后视为取消（per-task 隔离）。"""
        tid = str(task_id or "").strip()
        return bool(tid) and tid in self._cancelled_tool_task_ids

    def _discard_f2u_task_id(self, task_id: Optional[str]) -> None:
        tid = str(task_id or "").strip()
        if not tid:
            return
        with self._active_process_lock:
            self._cancelled_tool_task_ids.discard(tid)

    def _load_session_or_raise(self) -> Session:
        session = self.store.load()
        if not session:
            raise RuntimeErrorResponse(401, "Not logged in")
        config = self.config_store.load()
        if session.device_id != config["device_id"]:
            # config.json 是权威源，session.json 只是登录时的派生副本：不等就以 config 为准。
            # 判据不能只看「空」——非空但过期的副本（config 被重建/手改后）否则永不纠正，
            # 会让 executor 注册表与 presence 把同一台机器记成两台。
            session.device_id = config["device_id"]
            self.store.save(session)
        return session

    def _base_executor_capabilities(self) -> List[str]:
        """runtime_info 和 _get_executor_capabilities_list 共享的基础能力。

        两处各自追加快照特有的扩展（background / task.* / skills.invoke），
        但平台检测（terminal / agent / conda / wsl）集中在一处，杜绝岔开。"""
        caps: List[str] = [
            "executor.command.exec",
            "executor.subagent.models.v1",
            "executor.subagent.metadata.v1",
            "executor.git.query.v1",
            "executor.command.env_profile",
            "executor.files.list",
            "executor.files.search",
            "executor.files.read",
            "executor.document.parse",
            "executor.files.read_stream.v1",
            "executor.files.write",
            "executor.files.delete",
            # Cocoder 非文本文件内联预览（local_file_to_preview_url）。单列一位而非复用
            # executor.files.read：老执行端有 read 却没有这个工具，复用旧位会让前端以为能预览、
            # 调过去才撞 "Unknown local tool"。新位一出，UI 能提前显示「升级执行端以启用预览」。
            "executor.files.preview_url",
            "executor.project.run_summary",
            "executor.skills.install",
            # 磁盘透镜（local_disk_scan_start/_snapshot/_stop）单列一位，不复用 executor.files.list：
            # 老执行端有列目录/读文件却没有扫描线程注册表，复用旧位会让 UI 以为能开磁盘透镜，
            # 点开就撞 "Unknown local tool"。
            "executor.files.disk_scan",
            "executor.performance.window.v1",
        ]
        # terminal.py 在所有平台上都有（含 read_scrollback/list_sessions），总是可用的。
        caps.append("executor.terminal")
        # 写输入（local_terminal_send）单列一位能力，**不复用 executor.terminal**：
        # 老执行端只有读实现，沿用旧能力位会让后端把写工具也暴露给它们，模型调了才撞
        # "unknown tool" 的空。新位一出，后端按能力过滤，老端自然看不到这个工具。
        caps.append("executor.terminal.input")
        caps.append("executor.subagent.title.v1")
        caps.append("executor.subagent.native_list.v1")
        # 共享执行端：被授权账号的加密对话在本机跑后台命令时，服务端随 run_tool 下发**该对话**的
        # K_conv（k_conv_escrow），本机只在内存里随任务记录暂存，完成时包成 k_conv_wire 回传唤醒。
        caps.extend(["executor.keys.conv_escrow.v1", "executor.keys.subagent_escrow.v1"])
        # agent 自建/关闭终端（local_terminal_open / local_terminal_close）再单列一位：
        # 同上，只有带 open_session 的执行端才该被后端暴露这两个工具。
        caps.append("executor.terminal.open")
        from ...executor.system_terminal import (
            SYSTEM_TERMINAL_CAPABILITY,
            system_terminal_available,
        )
        if system_terminal_available():
            caps.append(SYSTEM_TERMINAL_CAPABILITY)
        caps.append("executor.portfwd.control.v1")
        if cursor_cli.cursor_cli_available():
            caps.append("executor.cursor.agent")
        if claude_cli.claude_cli_available():
            caps.append("executor.claude.agent")
            _claude_exe = claude_cli.resolve_claude_cli()
            if _claude_exe and claude_cli.supports_stream_steering(_claude_exe):
                caps.append("executor.claude.steer.v1")
        if codex_cli.codex_cli_available():
            caps.append("executor.codex.agent")
            caps.append("executor.codex.steer.v1")
            caps.append("executor.codex.quota.v1")
        if agy_cli.agy_cli_available():
            caps.append("executor.agy.agent")
            if _agy_acp_steer_enabled():
                caps.append("executor.agy.steer_at_safe_boundary.v1")
        if _detect_conda_available():
            caps.append("executor.command.conda")
        if _detect_wsl_available():
            caps.append("executor.command.wsl")
        # 内建浏览器（browser use）：仅当反向通道**此刻真的通**才上报，从而后端只对桌面执行端
        # 暴露 local_browser_* 工具包。
        #
        # 判据刻意不是 browser_bridge_available()（那只说明"env/覆盖里有地址"）：只重启 Electron
        # 而不关 core 时，地址会陈旧但依然非空，能力照报 → 路由照选这台机器 → 每条命令都要走完
        # 整条链才在最后一跳失败。改成 GET /health 真实探活后，这种情况会如实降级成"没有浏览器
        # 能力"，UI 走"当前环境不支持内建浏览器"的分支，而不是次次撞墙。
        # 探活带 8s 结果缓存 + 0.5s 超时，能力是随心跳反复上报的，不会因此变慢。
        if bridge_health_ok():
            caps.append("executor.browser")
            # Coordinate wheel and drag are a separate protocol generation.
            # The server gates them so older browser bridges keep receiving only
            # the direction/amount scroll contract they understand.
            caps.append("executor.browser.pointer.v1")
            # Separate from executor.browser: older Desktop builds can use the
            # classic bridge but must never be chosen for shared-tab v2.
            caps.append("executor.browser.shared_tabs.v2")
            # Host-side, bounded, read-only page console buffer. Keep a separate
            # capability so servers never route the tool to older Desktop builds.
            caps.append("executor.browser.console.v1")
            # v2 adds explicit clear plus document-generation filters. Keep v1
            # advertised for server compatibility, but gate the expanded tool
            # schema on v2 so an older executor cannot misread clear as query.
            caps.append("executor.browser.console.v2")
            # 「等待画面变化」（local_browser_wait_change / _cancel）单列一位，**不复用
            # executor.browser**：老桌面端一样上报 executor.browser，但 browserView 的
            # runCommand 里没有 wait.change / wait.cancel 分支，core 也没有
            # /core/browser/wait_event 路由。复用旧位的话，阻塞式会以 "unknown browser
            # command" 收场，而**后台式更糟——它是静默的**：agent 收到"已在后台等待，稍后
            # 通知你"，回报却因为 404 被 fire-and-forget 吞掉，那条通知永远不会来。
            caps.append("executor.browser.wait")
        # 桌面控制（Computer Use，macOS / Windows）：仅当 Electron 主进程回环桥真实可达且平台受支持时上报。
        cu_health = computer_use_bridge_health_info()
        if cu_health.get("ok"):
            caps.append("executor.computer_use")
            caps.append("executor.computer_use.v1")
            caps.append("executor.computer_use.v2")
            if cu_health.get("window_direct_ui_supported"):
                caps.append("executor.computer_use.window_direct_ui.v1")
        return caps

    def _device_info(self) -> Dict[str, str]:
        cfg = self.config_store.load()
        return {
            "device_id": cfg["device_id"],
            "device_name": cfg["device_name"],
            "workspace_root": cfg["workspace_root"],
        }

    def _set_executor_state(self, registered: bool, last_error: Optional[str]) -> None:
        with self._executor_lock:
            self._executor_state["registered"] = registered
            self._executor_state["last_error"] = last_error
            self._executor_state["connection_state"] = "connected" if registered else "reconnecting"
            if registered:
                self._executor_state["last_success_at"] = time.time()

    def _on_executor_disconnected(self, err: Optional[str]) -> None:
        self._set_executor_state(False, err or "disconnected")
        _abort_fn = globals().get("abort_active_computer_use_call")
        if callable(_abort_fn):
            try:
                _abort_fn("")
            except Exception:  # noqa: BLE001
                pass
        # Immediately abort any in-flight desktop drag/type and release held keys when WS drops
        if computer_use_bridge_available():
            threading.Thread(
                target=cancel_computer_use,
                args=("", "ws_disconnected"),
                daemon=True,
            ).start()

    def _update_executor_connection_state(self, state: Dict[str, Any]) -> None:
        with self._executor_lock:
            self._executor_state.update(state)
            self._executor_state["registered"] = state.get("connection_state") == "connected"
            self._executor_state["last_attempt_at"] = time.time()

    def _executor_connection_config(self) -> Dict[str, Any]:
        session = self.store.load()
        if not session:
            raise RuntimeError("no session; waiting for login")
        device = self._device_info()
        return {"base_url": session.server_base_url, "access_token": session.access_token,
                "user_id": session.user_id,
                "device_id": device["device_id"], "device_name": device["device_name"], "workspace_root": device["workspace_root"]}

    def login(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        user_id = (payload.get("user_id") or "").strip()
        password = (payload.get("password") or "").strip()
        server_base_url = (payload.get("server_base_url") or DEFAULT_REMOTE_BASE_URL).strip()
        config = self.config_store.load()
        device_name = str(payload.get("device_name") or config["device_name"]).strip()
        device_id = config["device_id"]

        from ..login_diagnostics import tag_login_stage

        if not user_id or not password:
            raise tag_login_stage(
                RuntimeErrorResponse(400, "user_id and password are required"),
                "core_input_validation",
                protocol_code="missing_credentials",
            )

        result = self.client_remote.login(
            base_url=server_base_url,
            user_id=user_id,
            password=password,
            device_name=device_name,
            device_id=device_id,
        )
        access_token = result.get("access_token")
        if not access_token:
            raise tag_login_stage(
                RuntimeErrorResponse(502, "Remote login response missing access_token"),
                "core_session_validate",
                protocol_code="missing_access_token",
            )

        # K_user 由 srp_client 在 srp_login 里 materialize 完后塞在 result["k_user_base64"]
        k_user_b64 = result.get("k_user_base64") if isinstance(result, dict) else None
        session = Session(
            user_id=user_id,
            access_token=access_token,
            server_base_url=server_base_url,
            device_id=device_id,
            k_user_base64=str(k_user_b64 or ""),
        )
        self._oauth.cancel_active()
        try:
            self.store.save(session)
        except Exception as exc:
            tag_login_stage(exc, "core_session_save")
            raise
        # 执行端上线由 WebSocket 长连接负责，start_executor_presence_loop 会建连并 auth

        user_info = result.get("user", {})
        if isinstance(user_info, dict):
            user_info.pop("password", None)

        # K_user 由 srp_client.srp_login materialize 后塞在 result["k_user_base64"]；
        # renderer 拿到后写入 localStorage 'flowuser_kUser' 让小锁亮起。
        # 不存在 = 本机暂无 K_user（renderer 端不报错，UI 上小锁不亮）。
        k_user_b64 = result.get("k_user_base64") if isinstance(result, dict) else None

        return {
            "ok": True,
            "message": "Login successful",
            "session": session.to_dict(),
            "user": user_info,
            "device": {"device_id": device_id, "device_name": device_name},
            "k_user_base64": k_user_b64,
        }

    def logout(self) -> Dict[str, Any]:
        self._oauth.cancel_active()
        self.store.clear()
        self._bump_auth_epoch(clear_caches=True)
        try:
            from ...client.srp_client import reset_transport_pubkey_cache
            reset_transport_pubkey_cache()
        except Exception:
            pass
        return {"ok": True, "message": "Local session cleared"}

    # ---------- 改密 / 资料 / 会话管理（替代 Desktop GUI 原来用 JS SDK 走的那一套） ----------

    def change_password(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        old_pw = (payload.get("old_password") or "").strip()
        new_pw = (payload.get("new_password") or "").strip()
        if not old_pw or not new_pw:
            raise RuntimeErrorResponse(400, "old_password and new_password are required")
        # renderer 把本机当前 K_user（如有）传上来；fallback 到 python_core session 里
        # 持有的 k_user_base64（同一把，写存两处便于 chat 路径不用每次走 IPC）
        current_k_user = payload.get("current_k_user_base64") or session.k_user_base64 or None
        result = self.client_remote.change_password(
            base_url=session.server_base_url,
            access_token=session.access_token,
            user_id=session.user_id,
            old_password=old_pw,
            new_password=new_pw,
            device_id=session.device_id,
            current_k_user_base64=current_k_user,
        )
        # 改密后 K_user 明文不变；session 里的 base64 保持同值，但显式覆盖一下以防 server 返回更新
        new_k_user_b64 = result.get("k_user_base64") if isinstance(result, dict) else None
        if new_k_user_b64:
            session.k_user_base64 = new_k_user_b64
            try:
                self.store.save(session)
            except Exception:
                pass
            self._bump_auth_epoch(clear_caches=True)
        return {
            "ok": True,
            "message": result.get("message", "Password changed successfully"),
            "k_user_base64": new_k_user_b64,
        }

    def get_user_info(self, user_id: str) -> Dict[str, Any]:
        session = self.store.load()
        base_url = session.server_base_url if session else DEFAULT_REMOTE_BASE_URL
        token = session.access_token if session else None
        device_id = session.device_id if session and session.device_id else self.config_store.load()["device_id"]
        user = self.client_remote.get_user(
            base_url=base_url, user_id=user_id, access_token=token, device_id=device_id,
        )
        if isinstance(user, dict):
            for k in ("password", "srp_verifier", "password_envelope"):
                user.pop(k, None)
        return {"ok": True, "user": user}

    def update_user_profile(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        # 强制 user_id = 当前 session，防止 GUI 误传/恶意改别人
        data = {k: v for k, v in (payload or {}).items() if k not in ("password", "srp_verifier", "password_envelope", "srp_salt")}
        data["id"] = session.user_id
        result = self.client_remote.update_user(
            base_url=session.server_base_url, user_data=data, device_id=session.device_id,
        )
        user = result.get("user", {}) if isinstance(result, dict) else {}
        if isinstance(user, dict):
            for k in ("password", "srp_verifier", "password_envelope"):
                user.pop(k, None)
        return {"ok": True, "message": result.get("message", "User updated"), "user": user}

    def upload_user_avatar(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        file_b64 = payload.get("file_base64") or ""
        filename = payload.get("filename") or "avatar.png"
        content_type = payload.get("content_type") or "image/png"
        if not file_b64:
            raise RuntimeErrorResponse(400, "file_base64 is required")
        import base64 as _b64
        try:
            file_bytes = _b64.b64decode(file_b64)
        except Exception as e:
            raise RuntimeErrorResponse(400, f"invalid file_base64: {e}")
        result = self.client_remote.upload_avatar(
            base_url=session.server_base_url, file_bytes=file_bytes,
            filename=filename, content_type=content_type,
            access_token=session.access_token, device_id=session.device_id,
        )
        return {"ok": True, **(result if isinstance(result, dict) else {})}

    def list_my_sessions(self) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        result = self.client_remote.list_sessions(
            base_url=session.server_base_url,
            access_token=session.access_token,
            device_id=session.device_id,
        )
        return {"ok": True, **(result if isinstance(result, dict) else {})}

    def revoke_session(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        target = (payload.get("target_access_token") or "").strip()
        if not target:
            raise RuntimeErrorResponse(400, "target_access_token is required")
        result = self.client_remote.revoke_session(
            base_url=session.server_base_url, user_id=session.user_id,
            target_access_token=target, device_id=session.device_id,
        )
        # 如果作废的就是当前 session，本地也清掉
        if target == session.access_token:
            self._oauth.cancel_active()
            self.store.clear()
        return {"ok": True, **(result if isinstance(result, dict) else {})}

    def logout_all_devices(self) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        result = self.client_remote.logout_all_devices(
            base_url=session.server_base_url, user_id=session.user_id,
            current_access_token=session.access_token, device_id=session.device_id,
        )
        # 本地 session 也作废（自己的 token 也被 server 干掉了）
        self._oauth.cancel_active()
        self.store.clear()
        self._bump_auth_epoch(clear_caches=True)
        return {"ok": True, **(result if isinstance(result, dict) else {})}

    def create_manual_token(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        device_name = (payload.get("device_name") or "").strip()
        if not device_name:
            raise RuntimeErrorResponse(400, "device_name is required")
        ttl_raw = payload.get("ttl_seconds")
        ttl_seconds: Optional[int]
        if ttl_raw is None or (isinstance(ttl_raw, (int, float)) and ttl_raw <= 0):
            ttl_seconds = None
        else:
            try:
                ttl_seconds = int(ttl_raw)
            except (TypeError, ValueError):
                raise RuntimeErrorResponse(400, "ttl_seconds must be an integer")
        return self.client_remote.create_manual_token(
            base_url=session.server_base_url, access_token=session.access_token,
            device_name=device_name, ttl_seconds=ttl_seconds, device_id=session.device_id,
        )

    def session(self) -> Dict[str, Any]:
        session = self.store.load()
        if not session:
            return {"ok": False, "session": None}
        cfg = self.config_store.load()
        if session.device_id != cfg["device_id"]:
            # 同 _load_session_or_raise：以 config.json 的权威值单向覆盖 session 副本。
            session.device_id = cfg["device_id"]
            self.store.save(session)
        return {"ok": True, "session": session.to_dict()}

    def validate(self) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        result = self.client_remote.validate(
            base_url=session.server_base_url,
            user_id=session.user_id,
            access_token=session.access_token,
        )
        user_info = result.get("user", {})
        if isinstance(user_info, dict):
            user_info.pop("password", None)
        return {"ok": True, "message": result.get("message", "Validated"), "user": user_info}

    def start_conversation(self, payload: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        payload = payload or {}
        bound = str(payload.get("bound_agent_id") or "").strip()
        # 加密对话：现场生成 K_conv，用 session.k_user_base64 派出的 K_user 包成
        # k_conv_blob，跟创建一起 POST；创建成功后缓存 K_conv 让后续 chat_v2 自动附 k_conv_wire
        encrypted = bool(payload.get("encrypted"))
        k_conv_blob: Optional[str] = None
        kconv_bytes: Optional[bytes] = None
        if encrypted:
            if not session.k_user_base64:
                raise RuntimeErrorResponse(400, "本机无 K_user（未登录或未 materialize），无法创建加密对话")
            try:
                import base64 as _b64, secrets as _secrets
                from ...client.srp_client import _aes_gcm_encrypt
                k_user_bytes = _b64.b64decode(session.k_user_base64)
                kconv_bytes = _secrets.token_bytes(32)
                k_conv_blob = _b64.b64encode(_aes_gcm_encrypt(kconv_bytes, k_user_bytes)).decode("ascii")
            except RuntimeErrorResponse:
                raise
            except Exception as e:
                raise RuntimeErrorResponse(500, f"加密对话密钥生成失败: {e}")
        created = self.client_remote.create_conversation(
            base_url=session.server_base_url,
            access_token=session.access_token,
            device_id=session.device_id,
            bound_agent_id=bound if bound else None,
            encrypted=encrypted,
            k_conv_blob=k_conv_blob,
        )
        # 创建成功后注册 K_conv 到缓存
        if encrypted and kconv_bytes is not None and isinstance(created, dict):
            conv_id = str(created.get("id") or "").strip()
            if conv_id:
                try:
                    from ...client.srp_client import set_cached_kconv
                    set_cached_kconv(conv_id, kconv_bytes)
                except Exception:
                    pass
        return {"ok": True, "conversation": created}

    def continue_conversation(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        """从已存在对话整段 fork 出新对话（续聊）。加密路径全在本机做密钥派生/包装（明文与密钥不出本机）：
        K_parent（缓存或从源 conv 的 k_conv_blob 派生）+ 现场生成 K_child；server 解 wire 后把消息密文
        从 K_parent 重加密到 K_child 落库。明文会话也独立携带人设密钥，以估算实际 system 开销。"""
        session = self._load_session_or_raise()
        payload = payload or {}
        src_id = str(payload.get("conversation_id") or "").strip()
        if not src_id:
            raise RuntimeErrorResponse(400, "conversation_id is required")
        src_title = (str(payload.get("src_title") or "").strip()) or "新对话"
        new_title = f"{src_title}（续）"

        # 取源对话以判定是否加密 + 拿 k_conv_blob（K_parent 兜底派生用）
        src_conv = self.client_remote.get_conversation(
            base_url=session.server_base_url,
            access_token=session.access_token,
            device_id=session.device_id,
            conversation_id=src_id,
            messages_limit=1,
        )
        encrypted = bool(isinstance(src_conv, dict) and src_conv.get("encrypted"))

        body: Dict[str, Any] = {}
        k_child_bytes: Optional[bytes] = None
        if encrypted:
            if not session.k_user_base64:
                raise RuntimeErrorResponse(400, "本机无 K_user（未登录或未 materialize），无法续聊加密对话")
            try:
                import base64 as _b64, json as _json, secrets as _secrets
                from ...client.srp_client import (
                    _aes_gcm_encrypt,
                    derive_kconv_from_blob,
                    get_cached_kconv,
                    set_cached_kconv,
                    fetch_transport_pubkey,
                    wrap_kconv_for_wire,
                )
                k_user_bytes = _b64.b64decode(session.k_user_base64)
                # K_parent：缓存优先，否则从源 conv 的 k_conv_blob 派生
                k_parent = get_cached_kconv(src_id)
                if not k_parent:
                    blob = src_conv.get("k_conv_blob") if isinstance(src_conv, dict) else None
                    if not blob:
                        raise RuntimeErrorResponse(400, "加密对话续聊失败：本机缺 K_conv 且源对话无 k_conv_blob")
                    k_parent = derive_kconv_from_blob(blob, k_user_bytes)
                    set_cached_kconv(src_id, k_parent)
                # 现场生成 K_child + 其 blob
                k_child_bytes = _secrets.token_bytes(32)
                k_child_blob = _b64.b64encode(_aes_gcm_encrypt(k_child_bytes, k_user_bytes)).decode("ascii")
                pem = fetch_transport_pubkey(session.server_base_url, session.device_id)
                body["k_parent_wire"] = wrap_kconv_for_wire(k_parent, pem)
                body["k_child_wire"] = wrap_kconv_for_wire(k_child_bytes, pem)
                body["k_child_blob"] = k_child_blob
                # wrapParentKConv = b64(AES-GCM(K_parent, K_child))；title = b64(AES-GCM(utf8(json.dumps(title)), K_child))
                body["wrapped_parent_kconv"] = _b64.b64encode(_aes_gcm_encrypt(k_parent, k_child_bytes)).decode("ascii")
                body["new_title_ciphertext"] = _b64.b64encode(
                    _aes_gcm_encrypt(_json.dumps(new_title).encode("utf-8"), k_child_bytes)
                ).decode("ascii")
                try:
                    body["source_title_ciphertext"] = _b64.b64encode(
                        _aes_gcm_encrypt(_json.dumps(src_title).encode("utf-8"), k_child_bytes)
                    ).decode("ascii")
                except Exception:
                    pass  # 缺这个字段 UI 退化为占位，不影响 fork
            except RuntimeErrorResponse:
                raise
            except Exception as e:
                raise RuntimeErrorResponse(500, f"加密对话续聊密钥处理失败: {e}")
        else:
            body["new_title"] = new_title

        # Identity encryption is independent of conversation encryption. Even a
        # plaintext fork needs K_agent to estimate its actual system prompt.
        try:
            self._prime_conv_crypto_caches(session, src_id, src_conv)
            k_agent = self._resolve_kagent_for_conv(session, src_id)
            if k_agent is not None:
                from ...client.srp_client import fetch_transport_pubkey, wrap_kagent_for_wire
                body["k_agent_wire"] = wrap_kagent_for_wire(
                    k_agent, fetch_transport_pubkey(session.server_base_url, session.device_id))
        except Exception:
            pass  # Fork still succeeds; a missing key means an unknown estimate.
        created = self.client_remote.continue_conversation(
            base_url=session.server_base_url,
            access_token=session.access_token,
            device_id=session.device_id,
            conversation_id=src_id,
            body=body,
        )
        # 加密 child：K_child 立刻缓存，跳转后无需重派
        if encrypted and k_child_bytes is not None and isinstance(created, dict):
            new_id = str(created.get("id") or "").strip()
            if new_id:
                try:
                    from ...client.srp_client import set_cached_kconv
                    set_cached_kconv(new_id, k_child_bytes)
                except Exception:
                    pass
        return {"ok": True, "conversation": created}

    def list_conversations(self) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        conversations = self.client_remote.get_conversations(
            base_url=session.server_base_url,
            access_token=session.access_token,
            device_id=session.device_id,
        )
        # 加密 conv title / preview / smart summary 本地解：列表里每条 encrypted conv 都带
        # (*_ciphertext, k_conv_blob)，用 K_user 派 K_conv 后本地解出明文写回。
        # 单条解失败保留原 sentinel，不抛错；K_user 缺失整段跳过。
        try:
            if isinstance(conversations, list) and session.k_user_base64:
                from ...client.srp_client import (
                    derive_kconv_from_blob,
                    get_cached_kconv,
                    set_cached_kconv,
                    is_parent_meta_child_conv,
                    _aes_gcm_decrypt,
                )
                import base64 as _b64
                import json as _json
                k_user_bytes = _b64.b64decode(session.k_user_base64)
                for c in conversations:
                    if not isinstance(c, dict) or not c.get("encrypted"):
                        continue
                    if not (
                        c.get("title_ciphertext")
                        or c.get("preview_ciphertext")
                        or c.get("summary_overall_ciphertext")
                        or c.get("summary_latest_ciphertext")
                    ):
                        continue
                    try:
                        kconv = get_cached_kconv(c.get("id", ""))
                        if kconv is None and c.get("k_conv_blob"):
                            kconv = derive_kconv_from_blob(c["k_conv_blob"], k_user_bytes)
                            set_cached_kconv(c.get("id", ""), kconv)
                        if not kconv:
                            # S9 加密子对话：K_conv 存在**父对话 meta 的加密字段**里，
                            # 父对话本次会话没打开过就没这把钥匙。标出来让侧栏渲染成
                            # 「待解锁 + 先打开发起它的对话」，别只丢一行 [encrypted title]。
                            if is_parent_meta_child_conv(c):
                                c["locked_reason"] = "need_parent"
                            continue
                        for field in ("title", "preview", "summary_overall", "summary_latest"):
                            ct = c.get(f"{field}_ciphertext")
                            if not ct:
                                continue
                            try:
                                pt = _aes_gcm_decrypt(_b64.b64decode(ct), kconv)
                                c[field] = _json.loads(pt.decode("utf-8"))
                            except Exception:
                                pass  # 单字段失败保留原哨兵/空值，不影响另一字段
                        c["locked_reason"] = None  # 父对话刚被打开、本轮重解走这条
                    except Exception:
                        pass
        except Exception:
            pass
        return {"ok": True, "conversations": conversations}

    def list_agents(self) -> Dict[str, Any]:
        """当前用户在远端已绑定的逻辑 agent 列表及显示名（供 CLI 提示符等）。"""
        session = self._load_session_or_raise()
        ids = self.client_remote.get_agent_ids(
            base_url=session.server_base_url,
            access_token=session.access_token,
            device_id=session.device_id,
        )
        agents: List[Dict[str, str]] = []
        for aid in ids:
            dn = aid
            try:
                prof = self.client_remote.get_agent_profile_remote(
                    base_url=session.server_base_url,
                    access_token=session.access_token,
                    device_id=session.device_id,
                    agent_id=aid,
                )
                if isinstance(prof, dict):
                    dn = (prof.get("display_name") or "").strip() or aid
            except RuntimeErrorResponse:
                # 单个 profile 失败不应导致整表为空（否则 CLI 会误以为没有 agent）。
                pass
            agents.append({"agent_id": aid, "display_name": dn})
        return {"ok": True, "agents": agents}

    def _refresh_fork_context_usage(self, session: Session, conversation_id: str, conversation: Dict[str, Any]) -> None:
        """Key-bearing read-only recovery for forks created before usage was available."""
        usage = conversation.get("context_usage") or {}
        if (conversation.get("forked_from") and not conversation.get("active_chat_v2_run_id")
                and (not isinstance(usage, dict) or usage.get("current_tokens") is None)):
            try:
                preview = self.client_remote.preview_fork_context_usage(
                    base_url=session.server_base_url, access_token=session.access_token,
                    device_id=session.device_id, conversation_id=conversation_id,
                    k_conv_bytes=self._resolve_kconv_for_conv(session, conversation_id),
                    k_agent_bytes=self._resolve_kagent_for_conv(session, conversation_id),
                ).get("context_usage")
                boundary = (preview.get("history_boundary") or {}) if isinstance(preview, dict) else {}
                previous_boundary = usage.get("history_boundary") if isinstance(usage, dict) else None
                if (isinstance(preview, dict) and preview.get("conversation_id") == conversation_id
                        and boundary.get("message_count") == conversation.get("message_count")
                        and (boundary.get("summary_id") or "") == (conversation.get("active_context_summary_id") or "")
                        and (boundary.get("history_revision") or 0) == (conversation.get("history_revision") or 0)
                        and (not previous_boundary or boundary == previous_boundary)
                        and (not isinstance(usage, dict) or not usage.get("model_id")
                             or preview.get("model_id") == (usage.get("selected_model_id") or usage.get("model_id")))):
                    conversation["context_usage"] = preview
            except Exception:
                pass  # Older/offline servers or missing keys preserve unknown.

    def _current_auth_epoch(self) -> int:
        return int(getattr(self, "_auth_epoch", 0))

    def _bump_auth_epoch(self, *, clear_caches: bool = True, conv_id: Optional[str] = None) -> int:
        lock = getattr(self, "_auth_epoch_lock", None)
        if lock is None:
            lock = threading.Lock()
            setattr(self, "_auth_epoch_lock", lock)
        with lock:
            nxt = int(getattr(self, "_auth_epoch", 0)) + 1
            setattr(self, "_auth_epoch", nxt)
        if clear_caches:
            try:
                from ...client.srp_client import (
                    clear_cached_conv_crypto_meta,
                    clear_cached_kagent,
                    clear_cached_kconv,
                )
                clear_cached_conv_crypto_meta(conv_id)
                if conv_id is None:
                    clear_cached_kconv()
                clear_cached_kagent()
            except Exception:
                pass
        return nxt

    def _session_matches(self, session: Session) -> bool:
        try:
            latest = self.store.load()
        except Exception:
            return False
        if latest is None:
            return False
        return (
            getattr(latest, "user_id", None),
            getattr(latest, "server_base_url", None),
            getattr(latest, "access_token", None),
            getattr(latest, "k_user_base64", None),
        ) == (
            getattr(session, "user_id", None),
            getattr(session, "server_base_url", None),
            getattr(session, "access_token", None),
            getattr(session, "k_user_base64", None),
        )

    def _agent_run_credentials(
        self, session: Session, conversation_id: str, meta: Dict[str, Any],
    ) -> Optional[tuple[tuple[str, str, str], bytes]]:
        from ...client.srp_client import derive_kagent_from_blob

        profile = meta.get("agent_profile")
        aid = meta.get("bound_agent_id")
        if (not session.k_user_base64 or meta.get("id") != conversation_id or meta.get("encrypted")
                or meta.get("locked_reason") or not isinstance(aid, str) or not isinstance(profile, dict)
                or profile.get("agent_id") != aid or profile.get("encrypted") is not True):
            return None
        revision = meta.get("agent_binding_revision") or "initial"
        key_revision = profile.get("key_revision")
        blob = profile.get("k_agent_blob")
        if not all(isinstance(value, str) and value for value in (revision, key_revision, blob)):
            return None
        # The fresh wrapper is part of authorization. Cached keys can outlive rotation.
        agent_key = derive_kagent_from_blob(blob, base64.b64decode(session.k_user_base64))
        return (aid, revision, key_revision), agent_key

    def _project_wait_messages_local(
        self,
        session: Session,
        conversation_id: str,
        messages: List[Any],
        *,
        meta: Optional[Dict[str, Any]] = None,
        kconv: Optional[bytes] = None,
        locked: bool = False,
        start_epoch: Optional[int] = None,
    ) -> List[Any]:
        """Unseal protected external_wait task_event cards inside Core for history & catch-up."""
        if not isinstance(messages, list):
            return messages
        needs_agent = False
        needs_any = False
        for msg in messages:
            if not isinstance(msg, dict):
                continue
            ev = msg.get("task_event")
            if isinstance(ev, dict) and ev.get("kind") == "external_wait":
                has_sealed = (
                    isinstance(ev.get("notification_sealed"), dict)
                    and isinstance(ev.get("notification_key_ciphertext"), str)
                    and bool(ev.get("notification_key_ciphertext"))
                )
                if (isinstance(ev.get("notification_agent_ciphertext"), str) and ev.get("notification_agent_ciphertext")) or (
                    has_sealed and isinstance(ev.get("notification_agent_id"), str) and ev.get("notification_agent_id")
                ):
                    needs_agent = True
                    needs_any = True
                elif (isinstance(ev.get("notification_ciphertext"), str) and ev.get("notification_ciphertext")) or has_sealed:
                    needs_any = True
        if not needs_any:
            return messages
        from ...client.srp_client import project_wait_task_event_local

        valid_auth = self._session_matches(session) and (
            start_epoch is None or self._current_auth_epoch() == start_epoch
        )
        has_user_key = bool(valid_auth and getattr(session, "k_user_base64", ""))
        effective_locked = bool(locked or not valid_auth)
        agent_creds: Optional[tuple[tuple[str, str, str], bytes]] = None
        if needs_agent and has_user_key and not effective_locked:
            try:
                resolved_meta = meta
                if resolved_meta is None:
                    resolved_meta = self.client_remote.get_conversation_meta(
                        base_url=session.server_base_url,
                        access_token=session.access_token,
                        device_id=session.device_id,
                        conversation_id=conversation_id,
                    )
                if isinstance(resolved_meta, dict):
                    if resolved_meta.get("locked_reason"):
                        effective_locked = True
                    else:
                        agent_creds = self._agent_run_credentials(session, conversation_id, resolved_meta)
            except Exception:
                agent_creds = None

        # Final auth check before attaching any plaintext projection.
        if not self._session_matches(session) or (start_epoch is not None and self._current_auth_epoch() != start_epoch):
            effective_locked = True
            has_user_key = False
            kconv = None
            agent_creds = None

        projected: List[Any] = []
        for msg in messages:
            if isinstance(msg, dict) and isinstance(msg.get("task_event"), dict) and msg["task_event"].get("kind") == "external_wait":
                projected_ev = project_wait_task_event_local(
                    msg["task_event"],
                    conversation_id=conversation_id,
                    user_id=str(getattr(session, "user_id", "") or ""),
                    k_conv=kconv if not effective_locked else None,
                    agent_credentials=agent_creds if not effective_locked else None,
                    locked=effective_locked,
                    has_user_key=has_user_key,
                )
                projected.append({**msg, "task_event": projected_ev})
            else:
                projected.append(msg)
        return projected

    def _schedule_pending_keyed_wake(
        self,
        session: Session,
        conversation_id: str,
        *,
        meta: Optional[Dict[str, Any]] = None,
    ) -> None:
        """Single-flight background wake for keyless pending external_wait events via standard chat_v2."""
        if not conversation_id or not getattr(session, "k_user_base64", "") or not self._session_matches(session):
            return
        lock = getattr(self, "_pending_wake_lock", None)
        if lock is None:
            lock = threading.Lock()
            setattr(self, "_pending_wake_lock", lock)
        inflight = getattr(self, "_pending_wake_inflight", None)
        if inflight is None:
            inflight = set()
            setattr(self, "_pending_wake_inflight", inflight)
        key = (getattr(session, "user_id", ""), conversation_id)
        with lock:
            if key in inflight:
                return
            inflight.add(key)
        start_epoch = self._current_auth_epoch()

        def _worker() -> None:
            try:
                if not self._session_matches(session) or self._current_auth_epoch() != start_epoch:
                    return
                resolved_meta = meta
                if resolved_meta is None:
                    resolved_meta = self.client_remote.get_conversation_meta(
                        base_url=session.server_base_url,
                        access_token=session.access_token,
                        device_id=session.device_id,
                        conversation_id=conversation_id,
                    )
                if not isinstance(resolved_meta, dict) or resolved_meta.get("locked_reason"):
                    return
                k_conv: Optional[bytes] = None
                k_agent: Optional[bytes] = None
                if resolved_meta.get("encrypted"):
                    k_conv = self._resolve_kconv_for_conv(session, conversation_id)
                    if k_conv is None:
                        return
                profile = resolved_meta.get("agent_profile")
                if isinstance(profile, dict) and profile.get("encrypted") is True:
                    blob = profile.get("k_agent_blob")
                    if not isinstance(blob, str) or not blob:
                        return
                    from ...client.srp_client import derive_kagent_from_blob
                    k_agent = derive_kagent_from_blob(blob, base64.b64decode(session.k_user_base64))
                if k_conv is None and k_agent is None:
                    return
                if not self._session_matches(session) or self._current_auth_epoch() != start_epoch:
                    return
                self.client_remote.trigger_background_wake(
                    base_url=session.server_base_url,
                    access_token=session.access_token,
                    device_id=session.device_id,
                    conversation_id=conversation_id,
                    k_conv_bytes=k_conv,
                    k_agent_bytes=k_agent,
                )
            except Exception:
                pass
            finally:
                with lock:
                    inflight.discard(key)

        threading.Thread(target=_worker, daemon=True).start()

    def _open_agent_run_history(
        self, session: Session, conversation_id: str, payload: Dict[str, Any],
        *, meta: Optional[Dict[str, Any]] = None, start_epoch: Optional[int] = None,
    ) -> None:
        messages = payload.get("messages")
        if not session.k_user_base64 or not isinstance(messages, list) or not any(
            isinstance(message, dict) and isinstance(message.get("metadata"), dict)
            and isinstance(message["metadata"].get("protected_agent_run"), dict)
            for message in messages
        ):
            return
        from ...client.srp_client import decrypt_agent_run_message_local

        try:
            if meta is None:
                meta = self.client_remote.get_conversation_meta(
                    base_url=session.server_base_url, access_token=session.access_token,
                    device_id=session.device_id, conversation_id=conversation_id,
                )
            credentials = self._agent_run_credentials(session, conversation_id, meta)
            if credentials is None:
                return
            binding, agent_key = credentials
            opened = [
                decrypt_agent_run_message_local(
                    message, user_id=session.user_id, conversation_id=conversation_id,
                    binding=binding, agent_key=agent_key,
                ) if isinstance(message, dict) else message
                for message in messages
            ]
            if self._session_matches(session) and (start_epoch is None or self._current_auth_epoch() == start_epoch):
                payload["messages"] = opened
                pending = payload.pop("protected_pending_interaction", None)
                if isinstance(pending, dict):
                    from ...client.srp_client import decrypt_agent_run_interaction_local

                    details = decrypt_agent_run_interaction_local(
                        pending["record"], pending["purpose"], user_id=session.user_id,
                        conversation_id=conversation_id, binding=binding, agent_key=agent_key,
                    )
                    if details is not None:
                        target = {"tool_call_id": pending.get("tool_call_id"), "tool_name": pending.get("tool_name")}
                        if pending.get("kind") == "ask_user_question":
                            payload["pending_ask_user_question"] = {**target, "questions": details.get("questions")}
                        elif pending.get("kind") == "sensitive_review":
                            payload["pending_safety_review"] = {**target,
                                "review_id": pending["record"].get("review_id"),
                                "command": details.get("command"), "cwd": details.get("cwd"),
                                "review": {name: details.get(name) for name in ("decision", "reason", "advice", "matched_rules")},
                            }
        except Exception:
            return

    def _open_agent_run_events(
        self, session: Session, conversation_id: str, upstream: Generator[Dict[str, Any], None, None],
    ) -> Generator[Dict[str, Any], None, None]:
        from ...client.srp_client import decrypt_agent_run_event_local, project_wait_task_event_local

        start_epoch = self._current_auth_epoch()
        credentials: Optional[tuple[tuple[str, str, str], bytes]] = None
        meta_loaded = False
        conv_locked = False
        kconv_loaded = False
        kconv_bytes: Optional[bytes] = None

        def _ensure_agent_creds() -> Optional[tuple[tuple[str, str, str], bytes]]:
            nonlocal credentials, meta_loaded, conv_locked
            if meta_loaded:
                return credentials
            if not getattr(session, "k_user_base64", ""):
                return None
            try:
                meta = self.client_remote.get_conversation_meta(
                    base_url=session.server_base_url, access_token=session.access_token,
                    device_id=session.device_id, conversation_id=conversation_id,
                )
                if isinstance(meta, dict):
                    meta_loaded = True
                    conv_locked = bool(meta.get("locked_reason"))
                    if not conv_locked:
                        credentials = self._agent_run_credentials(session, conversation_id, meta)
            except Exception:
                credentials = None
            return credentials

        def _ensure_kconv() -> Optional[bytes]:
            nonlocal kconv_loaded, kconv_bytes
            if kconv_loaded:
                return kconv_bytes
            kconv_loaded = True
            try:
                kconv_bytes = self._resolve_kconv_for_conv(session, conversation_id)
            except Exception:
                kconv_bytes = None
            return kconv_bytes

        try:
            for event in upstream:
                if not isinstance(event, dict):
                    yield event
                    continue
                if "protected_agent_run" in event:
                    if not self._session_matches(session) or self._current_auth_epoch() != start_epoch:
                        return
                    creds = _ensure_agent_creds()
                    if creds is None:
                        return
                    binding, agent_key = creds
                    opened = decrypt_agent_run_event_local(
                        event, user_id=session.user_id, conversation_id=conversation_id,
                        binding=binding, agent_key=agent_key,
                    )
                    if opened is None or not self._session_matches(session) or self._current_auth_epoch() != start_epoch:
                        return
                    event = opened
                if (event.get("type") == "task_event"
                        and isinstance(event.get("task_event"), dict)
                        and event["task_event"].get("kind") == "external_wait"):
                    te = event["task_event"]
                    auth_ok = self._session_matches(session) and self._current_auth_epoch() == start_epoch
                    has_uk = bool(auth_ok and getattr(session, "k_user_base64", ""))
                    creds_for_te = None
                    kconv_for_te = None
                    if auth_ok and has_uk:
                        has_sealed_te = (
                            isinstance(te.get("notification_sealed"), dict)
                            and isinstance(te.get("notification_key_ciphertext"), str)
                            and bool(te.get("notification_key_ciphertext"))
                        )
                        if (isinstance(te.get("notification_agent_ciphertext"), str) and te.get("notification_agent_ciphertext")) or (
                            has_sealed_te and isinstance(te.get("notification_agent_id"), str) and te.get("notification_agent_id")
                        ):
                            creds_for_te = _ensure_agent_creds()
                        elif (isinstance(te.get("notification_ciphertext"), str) and te.get("notification_ciphertext")) or has_sealed_te:
                            kconv_for_te = _ensure_kconv()
                    still_ok = self._session_matches(session) and self._current_auth_epoch() == start_epoch
                    projected_te = project_wait_task_event_local(
                        te,
                        conversation_id=conversation_id,
                        user_id=str(getattr(session, "user_id", "") or ""),
                        k_conv=kconv_for_te if still_ok else None,
                        agent_credentials=creds_for_te if still_ok else None,
                        locked=(conv_locked or not still_ok),
                        has_user_key=(has_uk and still_ok),
                    )
                    event = {**event, "task_event": projected_te}
                yield event
        finally:
            close = getattr(upstream, "close", None)
            if close is not None:
                close()

    def get_conversation(
        self,
        conversation_id: str,
        messages_limit: Optional[int] = None,
        mark_read: bool = True,
        timeout: Optional[float] = None,
    ) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        start_epoch = self._current_auth_epoch()
        # [getconv-perf] 临时埋点：拆 Core-side 往返为 (a) 远端 flops HTTP 往返 与 (b) 本机逐条解密，定位
        # 644ms 大头是网络还是 Core 内部处理。配合 `touch /tmp/flops-http-timing` 可把 (a) 再拆 connect/
        # send/ttfb/body 四段。诊断完即删，勿 commit。
        _perf_http0 = time.perf_counter()
        conversation = self.client_remote.get_conversation(
            base_url=session.server_base_url,
            access_token=session.access_token,
            device_id=session.device_id,
            conversation_id=conversation_id,
            messages_limit=messages_limit,
            mark_read=mark_read,
            timeout=timeout,
        )
        _perf_http_ms = (time.perf_counter() - _perf_http0) * 1000.0
        _child_keys = 0  # 本次顺带解出的子对话 K_conv 数（见函数末尾返回值）
        _perf_dec0 = time.perf_counter()
        _perf_msgs = (
            len(conversation.get("messages"))
            if isinstance(conversation, dict) and isinstance(conversation.get("messages"), list)
            else 0
        )
        # boot/首拉即把 K_conv / K_agent / crypto-meta 三缓存写齐：此后 resume/subscribe 路径的
        # _resolve_kconv / _resolve_kagent 全部内存命中，不再为同一份 conv-meta 二次 GET。
        # （过去本方法只就地派 K_conv 解密、从不写 meta/kagent 缓存 → 每次 subscribe 的 kagent
        #  resolve 都落空再 GET，正是 trace 里重复拉取的结构性来源。）
        if isinstance(conversation, dict):
            try:
                self._prime_conv_crypto_caches(session, conversation_id, conversation)
            except Exception:
                pass
            self._refresh_fork_context_usage(session, conversation_id, conversation)
        # 加密对话：本机派 K_conv 解 messages，让 renderer 拿到的是明文
        if isinstance(conversation, dict) and conversation.get("encrypted"):
            try:
                from ...client.srp_client import (
                    get_cached_kconv, set_cached_kconv,
                    derive_kconv_from_blob, decrypt_message_local,
                    decrypt_subagent_children_into_cache,
                )
                kconv = get_cached_kconv(conversation_id)
                if kconv is None and conversation.get("k_conv_blob") and session.k_user_base64:
                    import base64 as _b64
                    k_user_bytes = _b64.b64decode(session.k_user_base64)
                    kconv = derive_kconv_from_blob(conversation["k_conv_blob"], k_user_bytes)
                    set_cached_kconv(conversation_id, kconv)
                if kconv is None:
                    # S9 加密子对话：自己没有 k_conv_blob，K_conv 在父对话 meta 里。
                    # 用户可能从通知直接点进子对话（父对话这次压根没打开过）→ 去捞一次父 meta。
                    kconv = self._resolve_child_kconv_via_parent(session, conversation)
                if kconv is not None:
                    # 本对话若是父对话 → 顺带把名下子对话的 K_conv 全预缓存，
                    # 这样侧栏那些「待解锁」的子会话下次刷新就有标题了。
                    try:
                        _child_keys = decrypt_subagent_children_into_cache(conversation, kconv)
                    except Exception:
                        _child_keys = 0
                    if isinstance(conversation.get("messages"), list):
                        conversation["messages"] = [
                            decrypt_message_local(m, kconv) if isinstance(m, dict) else m
                            for m in conversation["messages"]
                        ]
                    # conv 自身的 title 也是密文 + sentinel；renderer 顶栏读
                    # conversation.title，得就地替换。
                    ct = conversation.get("title_ciphertext")
                    if isinstance(ct, str) and ct:
                        try:
                            from ...client.srp_client import _aes_gcm_decrypt
                            import base64 as _b64
                            import json as _json
                            pt = _aes_gcm_decrypt(_b64.b64decode(ct), kconv)
                            conversation["title"] = _json.loads(pt.decode("utf-8"))
                        except Exception:
                            pass
            except Exception:
                # 解密失败：messages 保留 sentinel，UI 起码不崩
                pass
        if isinstance(conversation, dict) and conversation.get("encrypted"):
            from ...client.srp_client import get_cached_kconv
            conversation["locked_reason"] = None if get_cached_kconv(conversation_id) is not None else "missing_key"
        # 缺钥/派生失败也给 Ref 独立错误状态；保留密文，renderer/CLI 不能误认成无引用。
        if isinstance(conversation, dict) and isinstance(conversation.get("messages"), list):
            from ...client.srp_client import decrypt_message_local
            conversation["messages"] = [
                decrypt_message_local(m, None) if isinstance(m, dict) else m
                for m in conversation["messages"]
            ]
        if isinstance(conversation, dict) and not conversation.get("encrypted"):
            self._open_agent_run_history(
                session, conversation_id, conversation, meta=conversation, start_epoch=start_epoch,
            )
        if isinstance(conversation, dict) and isinstance(conversation.get("messages"), list):
            kconv_for_wait = None
            if conversation.get("encrypted"):
                try:
                    from ...client.srp_client import get_cached_kconv
                    kconv_for_wait = get_cached_kconv(conversation_id)
                except Exception:
                    kconv_for_wait = None
            conversation["messages"] = self._project_wait_messages_local(
                session,
                conversation_id,
                conversation["messages"],
                meta=conversation,
                kconv=kconv_for_wait,
                locked=bool(conversation.get("locked_reason")),
                start_epoch=start_epoch,
            )
            if (conversation.get("pending_wake_needs_key") is True
                    and not conversation.get("locked_reason")
                    and getattr(session, "k_user_base64", "")
                    and self._session_matches(session)
                    and self._current_auth_epoch() == start_epoch):
                self._schedule_pending_keyed_wake(session, conversation_id, meta=conversation)
        # [getconv-perf] 临时埋点：decrypt 段含 _prime_conv_crypto_caches + 逐条 decrypt_message_local + title。
        # http=远端往返(含远端 GET handler 自报的 ~0.1s)，decrypt=Core 本机解密。诊断完即删，勿 commit。
        _perf_dec_ms = (time.perf_counter() - _perf_dec0) * 1000.0
        _perf_line = (
            f"[getconv-perf] http={_perf_http_ms:.1f}ms "
            f"decrypt+prime={_perf_dec_ms:.1f}ms msgs={_perf_msgs}"
        )
        # dev 模式下 Core stderr 不保证可靠 pipe 到 yarn dev 终端，故把这行落到固定 /tmp/getconv-perf.log。
        # （原先用 _workspace_root() 指向用户配置的 workspace，不一定是 FlopsDesktop 目录，文件没出现就是这个原因。）
        # 沿用 http.py 那套零依赖埋点风格：直接 append 文本、失败静默。诊断完即删，勿 commit。
        try:
            _perf_log = Path("/tmp/getconv-perf.log")
            _perf_log.parent.mkdir(parents=True, exist_ok=True)
            with open(_perf_log, "a", encoding="utf-8") as _perf_f:
                _perf_f.write(f"{datetime.now(timezone.utc).isoformat()} {_perf_line}\n")
        except Exception:
            pass
        print(_perf_line, file=sys.stderr, flush=True)
        # child_keys_cached>0 = 刚打开的是父对话、名下子对话此刻已可解 →
        # renderer 据此刷新侧栏，把那些「待解锁」的子会话标题当场换成明文。
        return {"ok": True, "conversation": conversation, "child_keys_cached": _child_keys}

    def get_conversation_meta(self, conversation_id: str) -> Dict[str, Any]:
        """只读 conv 顶层 meta（不含 messages）。给 resume 轮询读 active_chat_v2_run_id 用：
        每 600ms 一拍若走 get_conversation 全量拉取 + 逐条解密纯属浪费——meta 端点不带 messages。
        顺手 prime 三缓存（meta 端点返回的 crypto 字段同样齐全），让后续 resolve 内存命中。
        返回 {ok, conversation} 与 get_conversation 同形，渲染端 res?.conversation 读法不变。"""
        session = self._load_session_or_raise()
        conversation = self.client_remote.get_conversation_meta(
            base_url=session.server_base_url,
            access_token=session.access_token,
            device_id=session.device_id,
            conversation_id=conversation_id,
        )
        if isinstance(conversation, dict):
            try:
                self._prime_conv_crypto_caches(session, conversation_id, conversation)
            except Exception:
                pass
            self._refresh_fork_context_usage(session, conversation_id, conversation)
            if conversation.get("encrypted"):
                # Same unlock contract as get_conversation: prime resolves the local
                # blob or parent-held child key; metadata alone is not proof of a key.
                from ...client.srp_client import get_cached_kconv
                key = get_cached_kconv(conversation_id)
                conversation["locked_reason"] = None if key is not None else "missing_key"
                if key is not None and conversation.get("title_ciphertext"):
                    try:
                        import base64
                        from ...client.srp_client import _aes_gcm_decrypt
                        title = json.loads(_aes_gcm_decrypt(base64.b64decode(conversation["title_ciphertext"]), key).decode("utf-8"))
                        if isinstance(title, str):
                            conversation["title"] = title
                    except Exception:
                        conversation["locked_reason"] = "title_decryption_failed"
        return {"ok": True, "conversation": conversation}

    def get_subagent_view(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        """查看 flops 型子对话内容（工具卡「点开查看子对话」用）：复用 get_conversation 的
        读取 + 本机派 K_conv 解密路径，把子对话最近若干条消息 reshape 成扁平 {role, content}
        列表返给 renderer。子对话密钥在父对话 meta 里，get_conversation 内部的
        _resolve_child_kconv_via_parent 会自动绕父对话解出——这里无需额外处理。

        解不开 / 拿不到（父对话被删、不在当前账号下、无 K_user）返回 {success: False, error}，
        不抛栈——renderer 那边显示锁定态。"""
        if not isinstance(payload, dict):
            payload = {}
        cid = str(payload.get("conversation_id") or "").strip()
        if not cid:
            return {"success": False, "error": "conversation_id is required"}
        if payload.get("agent_type") == "grok":
            session = self._load_session_or_raise()
            parent_id = str(payload.get("parent_conversation_id") or "").strip()
            if not parent_id:
                raise RuntimeErrorResponse(400, "parent_conversation_id is required")
            from ...client.srp_client import get_cached_kconv
            # Read parent metadata to prime existing authorized keys on a cold cache;
            # never load the specialist child through the ordinary chat endpoint.
            if get_cached_kconv(parent_id) is None:
                self.get_conversation_meta(parent_id)
            return self.client_remote.cloud_subagent_view(
                session=session, parent_id=parent_id, target=cid,
                limit_rounds=payload.get("limit_rounds", 1),
                before_round_index=payload.get("before_round_index"),
                k_conv_bytes=get_cached_kconv(parent_id))
        # 轮次分页（对齐 claude：默认只看最近一轮 + 「加载更早」向前翻）。一轮 = 一条 role=user(非 meta)
        # 消息 + 其后到下一条 user 之前的所有消息。limit_rounds=N 取最近 N 轮；before_round_index=K
        # 取 K 之前的 N 轮（客户端把当前最旧轮下标回传实现向前翻）。为正确切分轮次取全量消息
        # （子对话规模有限；与 server.py 端同口径全量扫描）。
        try:
            limit_rounds = max(1, min(int(payload.get("limit_rounds") or 1), 50))
        except (TypeError, ValueError):
            limit_rounds = 1
        before_round_index = None
        _bri = payload.get("before_round_index")
        if _bri is not None:
            try:
                before_round_index = int(_bri)
            except (TypeError, ValueError):
                before_round_index = None
        try:
            # 取全量消息以正确切分轮次；不清子对话未读（mark_read=False）。
            res = self.get_conversation(cid, messages_limit=None, mark_read=False)
        except Exception as exc:
            return {"success": False, "error": str(exc) or "read_failed"}
        conv = res.get("conversation") if isinstance(res, dict) else None
        if not isinstance(conv, dict):
            return {"success": False, "error": "conversation_not_available"}
        # 加密子对话未解开：messages 还是 sentinel 密文形态。以 encrypted 且首条像密文/
        # 缺 title 为不可用信号——但更稳妥的判据是能否读出明文，逐条 reshape 时若全空则视为锁定。
        raw_messages = conv.get("messages")
        if not isinstance(raw_messages, list):
            raw_messages = []

        # 轮次切分（role/isMeta 在此处的消息上已明文可读）：先过滤 meta 得展示序列，再按 user 边界切。
        disp = [
            m for m in raw_messages
            if isinstance(m, dict) and not (m.get("isMeta") or m.get("is_meta"))
        ]
        starts = [j for j, m in enumerate(disp) if str(m.get("role") or "") == "user"]
        if not starts or starts[0] != 0:
            starts = [0] + [s for s in starts if s != 0]
        total_rounds = len(starts)
        if before_round_index is not None:
            end_round = max(0, min(before_round_index, total_rounds))
        else:
            end_round = total_rounds
        start_round = max(0, end_round - limit_rounds)
        msg_start = starts[start_round] if start_round < total_rounds else len(disp)
        msg_end = starts[end_round] if end_round < total_rounds else len(disp)
        window = disp[msg_start:msg_end]

        def _coerce_text(content: Any) -> str:
            if content is None:
                return ""
            if isinstance(content, str):
                return content
            if isinstance(content, list):
                parts = []
                for part in content:
                    if isinstance(part, str):
                        parts.append(part)
                    elif isinstance(part, dict):
                        t = part.get("text") if isinstance(part.get("text"), str) else None
                        if t:
                            parts.append(t)
                return "\n".join(p for p in parts if p)
            return str(content)

        # 单条 string content 封顶，防超大工具参数/结果撑爆 IPC / 渲染。
        _MAX_CONTENT_CHARS = 20000

        def _cap_content(content: Any) -> Any:
            if isinstance(content, str) and len(content) > _MAX_CONTENT_CHARS:
                return content[:_MAX_CONTENT_CHARS]
            return content

        shaped = []
        # messages_full：保留 tool_calls / tool_call_id / metadata 的原始解密消息，供 renderer
        # 用普通对话消息渲染器（rawMessagesToLocal → ChatMessageList）重建工具卡；不做 text 扁平化。
        shaped_full = []
        for m in window:
            if not isinstance(m, dict):
                continue
            if m.get("isMeta") or m.get("is_meta"):
                continue
            role = str(m.get("role") or "").strip() or "assistant"
            text = _coerce_text(m.get("content"))
            shaped.append({"role": role, "content": text})

            full: Dict[str, Any] = {"role": role, "content": _cap_content(m.get("content"))}
            tool_calls = m.get("tool_calls")
            if isinstance(tool_calls, list) and tool_calls:
                full["tool_calls"] = tool_calls
            tool_call_id = m.get("tool_call_id")
            if tool_call_id is not None:
                full["tool_call_id"] = tool_call_id
            metadata = m.get("metadata")
            if metadata is not None:
                full["metadata"] = metadata
            # 思考块 / run 分组 / 内联事件所需的原始字段（rawMessagesToLocal 用它们重建思考块与分组）：
            for _pk in ("run_id", "reasoning_seconds", "kind", "arrival"):
                if m.get(_pk) is not None:
                    full[_pk] = m.get(_pk)
            for _rk in ("reasoning_content", "thinking", "reasoning"):
                if m.get(_rk) is not None:
                    full[_rk] = _cap_content(m.get(_rk))
            shaped_full.append(full)

        title = ""
        t = conv.get("title")
        if isinstance(t, str):
            title = t
        elif t is not None:
            title = str(t)

        # 是否仍在跑：子对话若带活跃 run 标记即视为运行中，否则 False。
        is_running = bool(
            conv.get("active_chat_v2_run_id")
            or conv.get("is_running")
            or (isinstance(conv.get("subagent_status"), str)
                and conv.get("subagent_status") in ("running", "in_progress"))
        )
        subagent_status = conv.get("subagent_status")
        if not isinstance(subagent_status, str):
            subagent_status = None

        return {
            "success": True,
            "title": title,
            "messages": shaped,
            "messages_full": shaped_full,
            "message_count": len(shaped),
            "total_rounds": total_rounds,
            "round_start_index": start_round,          # 本次返回的最旧一轮下标（0=最早）
            "round_end_index": max(start_round, end_round - 1),
            "has_more": start_round > 0,               # 还有更早的轮次可翻
            "is_running": is_running,
            "subagent_status": subagent_status,
        }

    def get_executor_subagent_view(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        """查看 claude / cursor / codex 型 CLI 子对话内容：与 flops 子对话（Core 本机解密）不同，这些
        CLI 的 session 活在执行端设备上，只能走远端 server 派发到执行端拉取。经 Core 的鉴权远端
        客户端 POST /api/conversations/{convId}/executor_subagent_view，透传
        {session_id, agent_type, device_id, cwd}，把 server 返回的 {ok, agent_blocks, ...} 原样上抛。
        conversation_id 只作路径归属校验用（任一本账号对话皆可），renderer 传当前活跃对话即可。"""
        if not isinstance(payload, dict):
            payload = {}
        cid = str(payload.get("conversation_id") or "").strip()
        session_id = str(payload.get("session_id") or "").strip()
        agent_type = str(payload.get("agent_type") or "").strip()
        if not cid:
            return {"ok": False, "error": "conversation_id is required"}
        if not session_id:
            return {"ok": False, "error": "session_id is required"}
        if agent_type not in ("claude", "cursor", "codex", "agy"):
            return {"ok": False, "error": "unsupported agent_type"}
        raw_device = payload.get("device_id")
        target_device_id = str(raw_device).strip() if raw_device is not None else ""
        raw_cwd = payload.get("cwd")
        cwd = str(raw_cwd).strip() if raw_cwd is not None else ""
        session = self._load_session_or_raise()
        try:
            result = self.client_remote.executor_subagent_view(
                base_url=session.server_base_url,
                access_token=session.access_token,
                device_id=session.device_id,
                conversation_id=cid,
                session_id=session_id,
                agent_type=agent_type,
                target_device_id=target_device_id or None,
                cwd=cwd or None,
                metadata_only=payload.get("metadata_only") is True,
            )
        except RuntimeErrorResponse as exc:
            if payload.get("metadata_only") is True:
                return {
                    "ok": False, "title": None,
                    "title_status": "metadata_endpoint_not_found" if exc.status_code == 404 else "metadata_request_failed",
                    "title_source": "server.executor_subagent_metadata",
                    "http_status": exc.status_code,
                    "error": str(exc.detail or exc) or "read_failed",
                }
            return {"ok": False, "error": str(getattr(exc, "detail", "") or exc) or "read_failed"}
        except Exception as exc:
            return {"ok": False, "error": str(exc) or "read_failed"}
        return result if isinstance(result, dict) else {"ok": False, "error": "read_failed"}

    def get_conversation_messages_before(
        self, conversation_id: str, before_index: int, limit: int
    ) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        start_epoch = self._current_auth_epoch()
        result = self.client_remote.get_conversation_messages_before(
            base_url=session.server_base_url,
            access_token=session.access_token,
            device_id=session.device_id,
            conversation_id=conversation_id,
            before_index=before_index,
            limit=limit,
        )
        # 加密对话：older messages 也要本地解
        try:
            kconv = self._resolve_kconv_for_conv(self._load_session_or_raise(), conversation_id)
        except Exception:
            kconv = None
        if isinstance(result, dict) and isinstance(result.get("messages"), list):
            try:
                from ...client.srp_client import decrypt_message_local
                result["messages"] = [
                    decrypt_message_local(m, kconv) if isinstance(m, dict) else m
                    for m in result["messages"]
                ]
                if kconv is None:
                    self._open_agent_run_history(session, conversation_id, result, start_epoch=start_epoch)
                result["messages"] = self._project_wait_messages_local(
                    session,
                    conversation_id,
                    result["messages"],
                    kconv=kconv,
                    locked=not bool(getattr(session, "k_user_base64", "")),
                    start_epoch=start_epoch,
                )
            except Exception:
                pass
        return result

    def delete_conversation(self, conversation_id: str) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        self.client_remote.delete_conversation(
            base_url=session.server_base_url,
            access_token=session.access_token,
            device_id=session.device_id,
            conversation_id=conversation_id,
        )
        return {"ok": True}

    def set_conversation_agent(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        cid = str(payload.get("conversation_id") or "").strip()
        aid = str(payload.get("bound_agent_id") or "").strip()
        if not cid or not aid:
            raise RuntimeErrorResponse(400, "conversation_id and bound_agent_id are required")
        result = self.client_remote.set_conversation_agent(
            base_url=session.server_base_url, access_token=session.access_token,
            device_id=session.device_id, conversation_id=cid, bound_agent_id=aid,
        )
        # 绑定已落库；同步撤除旧绑定缓存并换掉按 conversation 缓存的 agent 身份与加密状态。
        self._bump_auth_epoch(clear_caches=True, conv_id=cid)
        conv = result.get("conversation")
        if isinstance(conv, dict):
            self._prime_conv_crypto_caches(session, cid, conv)
        return result

    def set_conversation_title(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        """用户手动改对话标题：POST /api/conversations/{id}/title（后端置 title_user_set，
        自动起名 agent 不再覆盖）。与 Web 同契约。"""
        session = self._load_session_or_raise()
        cid = str(payload.get("conversation_id") or "").strip()
        if not cid:
            raise RuntimeErrorResponse(400, "conversation_id is required")
        title = str(payload.get("title") or "").strip()
        if not title:
            raise RuntimeErrorResponse(400, "title is required")
        result = self.client_remote.set_conversation_title(
            base_url=session.server_base_url,
            access_token=session.access_token,
            device_id=session.device_id,
            conversation_id=cid,
            title=title,
            k_conv_bytes=self._resolve_kconv_for_conv(session, cid),
        )
        return {"ok": True, **(result if isinstance(result, dict) else {})}

    def set_conversation_unread(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        """显式设置会话未读标记：POST /api/conversations/{id}/unread。"""
        session = self._load_session_or_raise()
        cid = str(payload.get("conversation_id") or "").strip()
        if not cid:
            raise RuntimeErrorResponse(400, "conversation_id is required")
        unread = payload.get("unread")
        if not isinstance(unread, bool):
            raise RuntimeErrorResponse(400, "unread must be boolean")
        result = self.client_remote.set_conversation_unread(
            base_url=session.server_base_url,
            access_token=session.access_token,
            device_id=session.device_id,
            conversation_id=cid,
            unread=unread,
        )
        return {"ok": True, **(result if isinstance(result, dict) else {})}

    def compact_conversation(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        """手动立即触发当前对话上下文压缩：POST /api/conversations/{id}/compact。
        加密密钥由 Core 现场解包后用 transport.pub 包装，不向 renderer 暴露 K_conv/K_agent。
        """
        session = self._load_session_or_raise()
        cid = str(payload.get("conversation_id") or "").strip()
        if not cid:
            raise RuntimeErrorResponse(400, "conversation_id is required")
        k_conv = self._resolve_kconv_for_conv(session, cid)
        k_agent = self._resolve_kagent_for_conv(session, cid)
        mode = str(payload.get("mode") or "").strip()
        client_request_id = str(payload.get("client_request_id") or "").strip()
        try:
            result = self.client_remote.compact_conversation(
                base_url=session.server_base_url,
                access_token=session.access_token,
                device_id=session.device_id,
                conversation_id=cid,
                k_conv_bytes=k_conv,
                k_agent_bytes=k_agent,
                mode=mode,
                client_request_id=client_request_id,
            )
            return dict(result) if isinstance(result, dict) else {
                "ok": False,
                "compacted": False,
                "status": "unknown",
                "code": "unrecognized_response",
                "message": "服务端响应格式无法识别，正在查询压缩终态。",
            }
        except RuntimeErrorResponse as exc:
            # 结构化冲突/预算拒绝（409/422/502）直接以业务对象返回，避免 IPC auto-start 误判为 Core 掉线重发第二次压缩。
            if isinstance(exc.detail_obj, dict) and "compacted" in exc.detail_obj:
                out = {k: v for k, v in exc.detail_obj.items() if k != "error"}
                out["http_status"] = exc.status_code
                return out
            if exc.status_code == 404 and exc.detail in ("Not Found", "404 Not Found"):
                return {
                    "ok": False,
                    "compacted": False,
                    "status": "failed",
                    "http_status": 404,
                    "code": "unsupported_endpoint",
                    "message": "当前服务端尚未更新支持手动压缩接口，或对话不存在。",
                }
            raise

    def get_compaction_status(self, conversation_id: str, request_id: str = "") -> Dict[str, Any]:
        """Read manual-compaction state; no conversation keys or bodies are needed."""
        session = self._load_session_or_raise()
        cid = str(conversation_id or "").strip()
        if not cid:
            raise RuntimeErrorResponse(400, "conversation_id is required")
        try:
            result = self.client_remote.get_compaction_status(
                base_url=session.server_base_url,
                access_token=session.access_token,
                device_id=session.device_id,
                conversation_id=cid,
                request_id=str(request_id or "").strip(),
            )
            return dict(result) if isinstance(result, dict) else {
                "ok": False,
                "status": "unknown",
                "message": "暂时无法确认压缩状态，请稍后刷新。",
            }
        except RuntimeErrorResponse as exc:
            if exc.status_code == 404 and exc.detail in ("Not Found", "404 Not Found"):
                return {
                    "ok": False,
                    "status": "unknown",
                    "code": "unsupported_endpoint",
                    "message": "当前服务端尚未更新压缩状态查询接口，或对话不存在。",
                }
            raise

    # ---- P2 待发队列（agent 在跑时用户发消息排队 / 立刻穿插）。渲染端只传明文，
    #      加密对话的 k_conv_wire 由 core 现场算（同 chat_v2 自动附 wire 的范式）。----
    def _resolve_flops_ref_keys(self, session: Session, current_id: str, refs: Any) -> Dict[str, bytes]:
        """请求级旁路：取钥和包装留在 Core，renderer 与 Ref 中均不放密钥。"""
        targets = {
            str(ref.get("source", {}).get("conversation_id") or "").strip()
            for ref in (refs if isinstance(refs, list) else [])
            if isinstance(ref, dict) and ref.get("kind") in ("conversation_full", "conversation_message")
            and isinstance(ref.get("source"), dict)
        }
        if not targets:
            return {}
        def meta(cid: str) -> Dict[str, Any]:
            return self.client_remote.get_conversation_meta(
                base_url=session.server_base_url, access_token=session.access_token,
                device_id=session.device_id, conversation_id=cid,
            )
        current = meta(current_id)
        keys: Dict[str, bytes] = {}
        for cid in targets:
            if not cid:
                raise RuntimeErrorResponse(400, "引用缺少对话 ID")
            target = current if cid == current_id else meta(cid)
            if not target.get("encrypted"):
                continue
            if not current.get("encrypted"):
                raise RuntimeErrorResponse(400, "加密对话只能引用到加密对话，请新建或切换到加密对话")
            key = self._resolve_kconv_for_conversation(session, cid, meta=target)
            if key is None or len(key) != 32:
                raise RuntimeErrorResponse(400, "被引用对话已锁定，请解锁后重新引用")
            keys[cid] = key
        if keys and self._resolve_kconv_for_conversation(session, current_id, meta=current) is None:
            raise RuntimeErrorResponse(400, "当前对话已锁定，请解锁后重试")
        return keys

    def resolve_conversation_ref(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        cid = str(payload.get("conversation_id") or "").strip()
        ref = payload.get("ref")
        if not cid or not isinstance(ref, dict):
            raise RuntimeErrorResponse(400, "conversation_id and ref are required")
        key = self._resolve_kconv_for_conversation(session, cid)
        if key is None:
            meta = self.client_remote.get_conversation_meta(
                base_url=session.server_base_url, access_token=session.access_token,
                device_id=session.device_id, conversation_id=cid,
            )
            if meta.get("encrypted"):
                return {"success": False, "status": "credential_required", "error": "引用已锁定，请解锁后重试"}
        result = self.client_remote.resolve_conversation_ref(
            base_url=session.server_base_url, access_token=session.access_token,
            device_id=session.device_id, conversation_id=cid, ref=ref,
            k_conv_bytes=key,
        )
        if result.get("success") and result.get("encrypted") and key is not None:
            import base64
            from ...client.srp_client import _aes_gcm_decrypt, set_cached_kconv

            target = str(ref.get("source", {}).get("conversation_id") or "")
            meta = self.client_remote.get_conversation_meta(
                base_url=session.server_base_url, access_token=session.access_token,
                device_id=session.device_id, conversation_id=cid,
            )
            navigation_key = key if target == cid else None
            for field in ("authorized_conversations_ciphertext", "subagent_children_ciphertext"):
                scopes = meta.get("authorized_conversation_scopes")
                scope = scopes.get(target) if isinstance(scopes, dict) else None
                if field == "authorized_conversations_ciphertext" and scope is not None and (not isinstance(scope, list) or "read" not in scope):
                    continue
                try:
                    values = json.loads(_aes_gcm_decrypt(base64.b64decode(meta[field]), key))
                    candidate = base64.b64decode(values[target], validate=True)
                    if len(candidate) == 32:
                        navigation_key = candidate
                        break
                except Exception:
                    continue
            if navigation_key is not None:
                set_cached_kconv(target, navigation_key)
            elif self._resolve_kconv_for_conversation(session, target) is None:
                return {"success": False, "status": "credential_required", "error": "引用已锁定，请重新引用"}
        return result

    def _input_storage_key(self, session: Session, cid: str) -> Optional[bytes]:
        """Local persistence must not treat an unknown/missing encryption key as plaintext."""
        key = self._resolve_kconv_for_conv(session, cid)
        if key is not None:
            return key
        from ...client.srp_client import get_cached_conv_crypto_meta
        cached = get_cached_conv_crypto_meta(cid)
        if cached is not None and cached.get("conv_encrypted") is False:
            return None
        meta = self.client_remote.get_conversation_meta(base_url=session.server_base_url,
            access_token=session.access_token, device_id=session.device_id, conversation_id=cid)
        if isinstance(meta, dict) and meta.get("encrypted") is False:
            return None
        raise RuntimeErrorResponse(423, "待发内容需要会话密钥，请先解锁；输入框内容已保留")

    def enqueue_send_queue(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        cid = str(payload.get("conversation_id") or "").strip()
        if not cid:
            raise RuntimeErrorResponse(400, "conversation_id is required")
        from ...client.input_outbox import InputOutbox
        import uuid
        key = self._input_storage_key(session, cid)
        mid = str(payload.get("client_msg_id") or uuid.uuid4().hex)
        scope = f"{session.server_base_url}:{session.user_id}:{cid}"
        outbox = InputOutbox()
        raw_speed = payload.get("speed_preference")
        speed_preference = raw_speed if raw_speed in ("fast", "ultrafast") else None
        direct_subagent = payload.get("direct_subagent")
        if not isinstance(direct_subagent, dict):
            direct_subagent = None
        slash_skill = payload.get("slash_skill")
        if not isinstance(slash_skill, dict):
            slash_skill = None
        if not payload.get("drain_only"):
            meta_outbox: Dict[str, Any] = {"flops_refs": payload.get("flops_refs") or []}
            if direct_subagent is not None:
                meta_outbox["direct_subagent"] = direct_subagent
            if slash_skill is not None:
                meta_outbox["slash_skill"] = slash_skill
            outbox_payload = {
                "content": payload.get("message"),
                "metadata": meta_outbox,
                "direct_input": bool(payload.get("direct_input")),
            }
            if speed_preference:
                outbox_payload["speed_preference"] = speed_preference
            outbox.put(scope, mid, outbox_payload, key)
            protocol = self.client_remote.get_send_queue(base_url=session.server_base_url,
                access_token=session.access_token, device_id=session.device_id, conversation_id=cid)
            if protocol.get("protocol") != 2:
                raise RuntimeErrorResponse(409, "服务端尚未支持可靠投递；消息已保留，请升级后重试")
        original = next((entry for entry in outbox.list(scope,key) if entry['id'] == mid), {})
        orig_speed = original.get("speed_preference")
        effective_speed = orig_speed if orig_speed in ("fast", "ultrafast") else speed_preference
        message = original.get("content", payload.get("message"))
        flops_refs = original.get("metadata", {}).get("flops_refs", payload.get("flops_refs"))
        stored_direct = original.get("metadata", {}).get("direct_subagent", direct_subagent)
        stored_slash_skill = original.get("metadata", {}).get("slash_skill", slash_skill)
        ref_keys = self._resolve_flops_ref_keys(session, cid, flops_refs)
        result = self.client_remote.enqueue_send_queue(
            base_url=session.server_base_url,
            access_token=session.access_token,
            device_id=session.device_id,
            conversation_id=cid,
            message=message,
            client_msg_id=mid,
            thinking_strength=original.get("thinking_strength"),
            **({"speed_preference": effective_speed} if effective_speed and not payload.get("drain_only") else {}),
            direct_input=bool(original.get("direct_input")),
            k_agent_bytes=self._resolve_kagent_for_conv(session, cid),
            **({"drain_only": True} if payload.get("drain_only") else {}),
            flops_refs=flops_refs if isinstance(flops_refs, list) else None,
            **({"flops_ref_keys": ref_keys} if ref_keys else {}),
            **({"direct_subagent": stored_direct} if isinstance(stored_direct, dict) else {}),
            **({"slash_skill": stored_slash_skill} if isinstance(stored_slash_skill, dict) else {}),
            k_conv_bytes=self._resolve_kconv_for_conv(session, cid),
        )
        if not payload.get("drain_only"):
            outbox.acknowledge(scope, mid, result)
        return result

    def get_send_queue(self, conversation_id: str) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        cid = str(conversation_id or "").strip()
        if not cid:
            raise RuntimeErrorResponse(400, "conversation_id is required")
        try:
            result = self.client_remote.get_send_queue(
                base_url=session.server_base_url,
                access_token=session.access_token,
                device_id=session.device_id,
                conversation_id=cid,
            )
        except Exception:
            result = {"items": [], "offline": True}
        result = dict(result)
        # 加密对话：item 的 content_ciphertext 本机解成明文，让 renderer 直接显示
        try:
            kconv = self._resolve_kconv_for_conv(session, cid)
        except Exception:
            kconv = None
        if isinstance(result, dict) and isinstance(result.get("items"), list):
            try:
                from ...client.srp_client import decrypt_message_local
                result["items"] = [
                    decrypt_message_local(it, kconv) if isinstance(it, dict) else it
                    for it in result["items"]
                ]
            except Exception:
                pass
        from ...client.input_outbox import InputOutbox
        scope = f"{session.server_base_url}:{session.user_id}:{cid}"
        local = InputOutbox().list(scope, kconv)
        remote_items = result.get("items", [])
        by_id = {it.get("id"): it for it in remote_items}
        unconfirmed = []
        for item in local:
            receipt = by_id.get(item["id"])
            response = {"protocol": result.get("protocol"), "receipt": receipt}
            if receipt is None and result.get("protocol") == 2:
                try:
                    response = self.client_remote.get_input_receipt(
                        base_url=session.server_base_url, access_token=session.access_token,
                        device_id=session.device_id, conversation_id=cid, item_id=item["id"])
                except Exception:
                    response = {}  # Unknown/offline is not acknowledgment; retain the draft.
            if isinstance(response, dict) and response.get("protocol") == 2 and isinstance(response.get("receipt"), dict) and response["receipt"].get("client_msg_id") == item["id"]:
                InputOutbox().acknowledge(scope, item["id"], response)
            elif item["id"] not in by_id:
                unconfirmed.append(item)
        result["items"] = [it for it in remote_items if not it.get("message_id")
            and not it.get("delivered_at") and it.get("state") not in
            ("delivered", "completed", "failed", "cancelled")] + unconfirmed
        return result

    def delete_send_queue_item(self, conversation_id: str, item_id: str) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        cid = str(conversation_id or "").strip()
        iid = str(item_id or "").strip()
        if not cid or not iid:
            raise RuntimeErrorResponse(400, "conversation_id and item_id are required")
        result = self.client_remote.delete_send_queue_item(
            base_url=session.server_base_url,
            access_token=session.access_token,
            device_id=session.device_id,
            conversation_id=cid,
            item_id=iid,
        )
        from ...client.input_outbox import InputOutbox
        scope = f"{session.server_base_url}:{session.user_id}:{cid}"
        receipt = result.get("receipt")
        if result.get("protocol") != 2 or (receipt is not None and
                (not isinstance(receipt, dict) or receipt.get("client_msg_id") != iid)):
            raise RuntimeErrorResponse(502, "服务端未返回匹配的取消回执，消息已保留，请刷新或升级后重试")
        if receipt is not None:
            # Even a cancellation refusal proves durable acceptance. Do not keep a
            # second local draft that hydration would resurrect after completion.
            InputOutbox().acknowledge(scope, iid, result)
        else:
            InputOutbox().discard(scope, iid)  # Explicitly cancel a local-only draft.
        # processing/delivered/already-cancelled are ordinary protocol outcomes,
        # not transport errors. The renderer refreshes and explains their state.
        return result

    def inject_send_queue_item(self, conversation_id: str, item_id: str) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        cid = str(conversation_id or "").strip()
        iid = str(item_id or "").strip()
        if not cid or not iid:
            raise RuntimeErrorResponse(400, "conversation_id and item_id are required")
        return self.client_remote.inject_send_queue_item(
            base_url=session.server_base_url,
            access_token=session.access_token,
            device_id=session.device_id,
            conversation_id=cid,
            item_id=iid,
        )

    def uninject_send_queue_item(self, conversation_id: str, item_id: str) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        cid = str(conversation_id or "").strip()
        iid = str(item_id or "").strip()
        if not cid or not iid:
            raise RuntimeErrorResponse(400, "conversation_id and item_id are required")
        try:
            result = self.client_remote.uninject_send_queue_item(
                base_url=session.server_base_url,
                access_token=session.access_token,
                device_id=session.device_id,
                conversation_id=cid,
                item_id=iid,
            )
            status_code = 200
        except RuntimeErrorResponse as exc:
            if exc.status_code == 409 and isinstance(exc.detail_obj, dict):
                result = dict(exc.detail_obj)
                status_code = 409
            else:
                raise
        result = dict(result)
        result["status"] = status_code
        if isinstance(result.get("item"), dict):
            try:
                kconv = self._resolve_kconv_for_conv(session, cid)
                from ...client.srp_client import decrypt_message_local
                result["item"] = decrypt_message_local(result["item"], kconv)
            except Exception:
                pass
        return result

    def patch_cowriter_layout(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        cid = str(payload.get("conversation_id") or "").strip()
        if not cid:
            raise RuntimeErrorResponse(400, "conversation_id is required")
        body = {k: v for k, v in payload.items() if k != "conversation_id"}
        result = self.client_remote.patch_cowriter_layout(
            base_url=session.server_base_url,
            access_token=session.access_token,
            device_id=session.device_id,
            conversation_id=cid,
            body=body,
        )
        return result if isinstance(result, dict) else {"ok": True}

    def set_conversation_flowtask_project(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        """Coplanner 项目选择器改绑 / 解绑：POST /api/conversations/{id}/flowtask_project。
        renderer 传 flowtask_project_id（null / 空串 = 解绑）；后端只 patch 根 meta + 维护反向索引。"""
        session = self._load_session_or_raise()
        cid = str(payload.get("conversation_id") or "").strip()
        if not cid:
            raise RuntimeErrorResponse(400, "conversation_id is required")
        raw = payload.get("flowtask_project_id")
        pid = str(raw).strip() if raw is not None else ""
        result = self.client_remote.set_conversation_flowtask_project(
            base_url=session.server_base_url,
            access_token=session.access_token,
            device_id=session.device_id,
            conversation_id=cid,
            flowtask_project_id=pid or None,
        )
        return result if isinstance(result, dict) else {"ok": True}

    def oauth_action(self, action, payload):
        if action == "start":
            return self._oauth.start(str(payload.get("provider", "")),
                                    open_browser=payload.get("open_browser") is True,
                                    manual=payload.get("manual") is True)
        if action == "status":
            return self._oauth.status(str(payload.get("attempt_id", "")))
        if action == "cancel":
            return self._oauth.cancel(str(payload.get("attempt_id", "")))
        if action == "complete":
            return self._oauth.complete(str(payload.get("attempt_id", "")), str(payload.get("callback_url", "")))
        if action == "manage":
            return self._oauth.manage(str(payload.get("provider", "")), str(payload.get("operation", "")))
        raise RuntimeErrorResponse(400, "unsupported_oauth_action")

    def get_model_config(self) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        payload = self.client_remote.get_model_config(
            base_url=session.server_base_url,
            access_token=session.access_token,
            device_id=session.device_id,
        )
        return {"ok": True, **payload}

    def set_model_config(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        model = str(payload.get("model") or "").strip()
        if not model:
            raise RuntimeErrorResponse(400, "model is required")
        # 带 conversation_id → 设该对话级模型；不带 → 设用户默认（与 Web 同契约）
        conversation_id = str(payload.get("conversation_id") or "").strip()
        result = self.client_remote.set_model_config(
            base_url=session.server_base_url,
            access_token=session.access_token,
            device_id=session.device_id,
            model=model,
            conversation_id=conversation_id or None,
        )
        return {"ok": True, **result}

    def set_model_allowlist(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        model_ids = payload.get("model_ids")
        if not isinstance(model_ids, list):
            raise RuntimeErrorResponse(400, "model_ids must be a list")
        model_ids = [str(x).strip() for x in model_ids if str(x).strip()]
        if not model_ids:
            raise RuntimeErrorResponse(400, "model_ids must contain at least one model id")
        result = self.client_remote.set_model_allowlist(
            base_url=session.server_base_url,
            access_token=session.access_token,
            device_id=session.device_id,
            model_ids=model_ids,
        )
        return {"ok": True, **result}

    def set_provider_allowlist(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        providers = payload.get("providers")
        if not isinstance(providers, list):
            raise RuntimeErrorResponse(400, "providers must be a list")
        providers = [str(x).strip() for x in providers if str(x).strip()]
        if not providers:
            raise RuntimeErrorResponse(400, "providers must contain at least one label")
        result = self.client_remote.set_provider_allowlist(
            base_url=session.server_base_url,
            access_token=session.access_token,
            device_id=session.device_id,
            providers=providers,
        )
        return {"ok": True, **result}

    def set_provider_key(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        provider = str(payload.get("provider") or "").strip()
        if not provider:
            raise RuntimeErrorResponse(400, "provider is required")
        api_key = payload.get("api_key")
        if not isinstance(api_key, str):
            raise RuntimeErrorResponse(400, "api_key must be a string")
        result = self.client_remote.set_provider_key(
            base_url=session.server_base_url,
            access_token=session.access_token,
            device_id=session.device_id,
            provider=provider,
            api_key=api_key,
            purpose=payload.get("purpose"),
        )
        return {"ok": True, **result}

    def test_provider_key(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        provider = str(payload.get("provider") or "").strip()
        if not provider:
            raise RuntimeErrorResponse(400, "provider is required")
        api_key = payload.get("api_key")
        if not isinstance(api_key, str):
            api_key = ""
        return self.client_remote.test_provider_key(
            base_url=session.server_base_url,
            access_token=session.access_token,
            device_id=session.device_id,
            provider=provider,
            api_key=api_key,
            mode=payload.get("mode"),
        )

    def refresh_provider_models(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        provider = str(payload.get("provider") or "").strip()
        if not provider:
            raise RuntimeErrorResponse(400, "provider is required")
        result = self.client_remote.refresh_provider_models(
            base_url=session.server_base_url,
            access_token=session.access_token,
            device_id=session.device_id,
            provider=provider,
        )
        return {"ok": True, **result}

    def set_specialist_config(self, payload):
        return self.client_remote.set_specialist_config(session=self._load_session_or_raise(), payload=payload)

    def get_user_usage_summary(self, days: int) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        try:
            d = int(days)
        except (TypeError, ValueError):
            d = 90
        d = max(1, min(366, d))
        payload = self.client_remote.get_usage_summary(
            base_url=session.server_base_url,
            access_token=session.access_token,
            device_id=session.device_id,
            days=d,
        )
        if not isinstance(payload, dict):
            return {"ok": True}
        return {"ok": True, **payload}

    def get_layout_preferences(self) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        prefs = self.client_remote.get_layout_preferences(
            base_url=session.server_base_url,
            access_token=session.access_token,
            device_id=session.device_id,
        )
        if not isinstance(prefs, dict):
            prefs = {}
        return {"ok": True, "preferences": prefs}

    def update_browser_bridge(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        """接收 Electron 主进程推送的新浏览器反向通道地址（POST /core/browser-bridge/update）。

        为什么需要：bridge 是每次 Electron 启动新建的（临时端口 + 随机 token），而地址只在
        spawn 那一刻通过环境变量传给 core；core 又是 detached 起的、故意能活过 Electron。
        「只重启 Electron、不关 core」于是会让 core 永远拿着死地址。新 Electron 启动时经
        core 的固定端口（18300）推这一下，就把这个缺口补上了。

        不做鉴权：core 的整个 HTTP API 都只绑 127.0.0.1 且无鉴权（同一台机器上的进程本就能
        POST /core/runtime/shutdown）。这里不额外造一套只保护单个端点的机制。
        """
        data = payload if isinstance(payload, dict) else {}
        result = update_bridge(str(data.get("url") or ""), str(data.get("token") or ""))
        # 推完立刻真探一次（force 绕过缓存），让本次回执就能告诉主进程"通没通"，
        # 而不是回一个"我记下了"然后能力上报还要等下一拍才知道对不对。
        result["healthy"] = bridge_health_ok(force=True)
        return result

    def update_computer_use_bridge(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        """接收 Electron 主进程推送的新桌面控制反向通道地址（POST /core/computer-use-bridge/update）。"""
        data = payload if isinstance(payload, dict) else {}
        result = update_computer_use_bridge(str(data.get("url") or ""), str(data.get("token") or ""))
        result["healthy"] = computer_use_bridge_health_ok(force=True)
        return result

    def set_layout_preferences(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        result = self.client_remote.set_layout_preferences(
            base_url=session.server_base_url,
            access_token=session.access_token,
            device_id=session.device_id,
            prefs=payload if isinstance(payload, dict) else {},
        )
        if not isinstance(result, dict):
            return {"ok": True}
        return {"ok": True, **result}

    def get_agentf(self, file: str) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        f = (file or "").strip() or "default/SOUL.md"
        k_agent_wire = self._build_agentf_kagent_wire(session, f)
        data = self.client_remote.get_agentf(
            base_url=session.server_base_url,
            access_token=session.access_token,
            device_id=session.device_id,
            file=f,
            k_agent_wire=k_agent_wire,
        )
        if not isinstance(data, dict):
            return {"ok": True, "content": "", "file": f, "max_chars": 32000}
        return {"ok": True, **data}

    def set_agentf(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        file = "default/SOUL.md"
        content = ""
        if isinstance(payload, dict):
            if payload.get("file"):
                file = str(payload.get("file") or "").strip() or "default/SOUL.md"
            c = payload.get("content")
            if c is not None and not isinstance(c, str):
                raise RuntimeErrorResponse(400, "content must be a string")
            content = c if isinstance(c, str) else ""
        k_agent_wire = self._build_agentf_kagent_wire(session, file)
        result = self.client_remote.set_agentf(
            base_url=session.server_base_url,
            access_token=session.access_token,
            device_id=session.device_id,
            file=file,
            content=content,
            k_agent_wire=k_agent_wire,
        )
        if not isinstance(result, dict):
            return {"ok": True}
        return {"ok": True, **result}

    def _build_agentf_kagent_wire(self, session: Session, file: str) -> Optional[str]:
        """为加密 agent 的 agentf 读写构造请求 header；明文 agent 保持无 wire。"""
        agent_id = (file or "").strip().split("/", 1)[0]
        if not agent_id:
            raise RuntimeErrorResponse(400, "agentf file must include an agent_id")
        try:
            profile = self.client_remote.get_agent_profile(
                base_url=session.server_base_url,
                access_token=session.access_token,
                device_id=session.device_id,
                agent_id=agent_id,
            )
            if not isinstance(profile, dict):
                raise RuntimeError("agent profile response is invalid")
            if not profile.get("encrypted"):
                return None
            if not session.k_user_base64:
                raise RuntimeError("本机没有 K_user")
            k_agent_blob = str(profile.get("k_agent_blob") or "").strip()
            if not k_agent_blob:
                raise RuntimeError("agent profile 缺少 k_agent_blob")

            from ...client.srp_client import (
                derive_kagent_from_blob,
                fetch_transport_pubkey,
                wrap_kagent_for_wire,
            )

            k_user = base64.b64decode(session.k_user_base64)
            k_agent = derive_kagent_from_blob(k_agent_blob, k_user)
            transport_pubkey = fetch_transport_pubkey(session.server_base_url, session.device_id)
            return wrap_kagent_for_wire(k_agent, transport_pubkey)
        except Exception as exc:
            message = f"加密 agent {agent_id} 的 K_agent wire 构造失败：{exc}"
            print(f"[agentf] {message}", file=sys.stderr)
            if isinstance(exc, RuntimeErrorResponse):
                raise RuntimeErrorResponse(exc.status_code, message)
            raise RuntimeErrorResponse(502, message)

    def get_agent_ids(self) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        data = self.client_remote.get_agent_ids(
            base_url=session.server_base_url,
            access_token=session.access_token,
            device_id=session.device_id,
        )
        if not isinstance(data, dict):
            return {"ok": True, "agent_ids": []}
        return {"ok": True, **data}

    def set_agent_id_order(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        raw = payload.get("agent_ids")
        if not isinstance(raw, list):
            raise RuntimeErrorResponse(400, "agent_ids must be a list")
        agent_ids: List[str] = [str(x).strip() for x in raw if str(x).strip()]
        data = self.client_remote.set_agent_id_order(
            base_url=session.server_base_url,
            access_token=session.access_token,
            device_id=session.device_id,
            agent_ids=agent_ids,
        )
        if not isinstance(data, dict):
            return {"ok": True, "agent_ids": agent_ids}
        return {"ok": True, **data}

    def get_agent_profile(self, agent_id: str) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        aid = (agent_id or "").strip()
        if not aid:
            raise RuntimeErrorResponse(400, "agent_id is required")
        data = self.client_remote.get_agent_profile(
            base_url=session.server_base_url,
            access_token=session.access_token,
            device_id=session.device_id,
            agent_id=aid,
        )
        if not isinstance(data, dict):
            return {"ok": True, "agent_id": aid, "display_name": "", "call_name": ""}
        return {"ok": True, **data}

    def set_agent_profile(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        aid = str(payload.get("agent_id") or "").strip()
        if not aid:
            raise RuntimeErrorResponse(400, "agent_id is required")
        display_name = str(payload.get("display_name") or "")
        call_name = str(payload.get("call_name") or "")
        data = self.client_remote.set_agent_profile(
            base_url=session.server_base_url,
            access_token=session.access_token,
            device_id=session.device_id,
            agent_id=aid,
            display_name=display_name,
            call_name=call_name,
        )
        if not isinstance(data, dict):
            return {"ok": True, "agent_id": aid, "display_name": display_name, "call_name": call_name}
        return {"ok": True, **data}

    def send_chat(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        message = normalize_outbound_message(payload)
        conversation_id = scalar_str_from_payload(payload.get("conversation_id"))
        bound_agent_id = scalar_str_from_payload(payload.get("bound_agent_id"))
        if not outbound_message_is_nonempty(message):
            raise RuntimeErrorResponse(400, "message is required")

        if not conversation_id:
            bound_agent = scalar_str_from_payload(payload.get("bound_agent_id"))
            created = self.client_remote.create_conversation(
                base_url=session.server_base_url,
                access_token=session.access_token,
                device_id=session.device_id,
                bound_agent_id=bound_agent if bound_agent else None,
            )
            conversation_id = created.get("id", "")
            if not conversation_id:
                raise RuntimeErrorResponse(502, "Failed to create conversation")

        chat_result = self.client_remote.send_chat(
            base_url=session.server_base_url,
            access_token=session.access_token,
            conversation_id=conversation_id,
            message=message,
            device_id=session.device_id,
        )
        return {"ok": True, **chat_result}

    def cancel_chat(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        conversation_id = str(payload.get("conversation_id") or "").strip()
        if not conversation_id:
            raise RuntimeErrorResponse(400, "conversation_id is required")

        # 精确取消：不再本地全局大锤（会误杀同设备其他对话的并行 run_tool）。
        # 转由服务端按 conversation 找出该对话所有在跑的 task，逐个经 WS 下发 cancel_tool(task_id)，
        # 执行端在 cancel_executor_tool_task 里标记并 terminate 对应子进程（per-task 隔离）。
        try:
            cloud_result = self.client_remote.cancel_conversation(
                base_url=session.server_base_url,
                access_token=session.access_token,
                conversation_id=conversation_id,
                device_id=session.device_id,
            )
        except RuntimeErrorResponse as exc:
            return {
                "ok": True,
                "message": "Cloud cancel endpoint unavailable; cancel may not have propagated",
                "local_stopped": False,
                "cloud_cancelled": False,
                "cloud_error": f"{exc.status_code}: {exc.detail}",
            }

        return {"ok": True, "message": "Cancel signal sent", "cloud": cloud_result}

    def warm_macos_filesystem_privacy_probe(self) -> Dict[str, Any]:
        """桌面端向导：在 Python Core 进程中对用户目录做试探访问，触发与主进程分离的 TCC 提示。"""
        from ..macos_fs_privacy_probe import run_python_probe

        return run_python_probe()

    def _refresh_status_capabilities(self) -> None:
        try:
            capabilities = self._base_executor_capabilities()
            with self._status_capabilities_lock:
                self._status_capabilities_snapshot = {
                    "executor_capabilities": capabilities,
                    "executor_capabilities_checked_at": time.time(),
                }
        except Exception:
            pass
        finally:
            with self._status_capabilities_lock:
                self._status_capabilities_refresh_after = time.monotonic() + 8
                self._status_capabilities_pending = False

    def _status_capabilities(self) -> Dict[str, Any]:
        with self._status_capabilities_lock:
            if not self._status_capabilities_pending and time.monotonic() >= self._status_capabilities_refresh_after:
                self._status_capabilities_pending = True
                try:
                    threading.Thread(target=self._refresh_status_capabilities, daemon=True).start()
                except RuntimeError:
                    self._status_capabilities_pending = False
            return dict(self._status_capabilities_snapshot)

    def runtime_info(self, *, background_capabilities: bool = False) -> Dict[str, Any]:
        device = self._device_info()
        with self._executor_lock:
            state = dict(self._executor_state)
        session = self.store.load()
        # Capability detection may start subprocesses (WSL or Claude) and probe Electron.
        # Desktop polling needs a fresh connection snapshot even while one of these probes is slow.
        capabilities = (
            self._status_capabilities() if background_capabilities
            else {"executor_capabilities": self._base_executor_capabilities()}
        )
        # 给 CLI 自动 restart core 用:本机正在跑的 executor 后台任务数。
        # CLI 检测到 cli 自带 expected_core_version != 当前 core_version 时,只在这个
        # 数为 0 才自动 restart;否则警告等用户先停任务,避免误杀长跑进程。
        try:
            executor_running_tasks_count = len(
                get_bg_task_registry().list_tasks(include_running_only=True)
            )
        except Exception:
            executor_running_tasks_count = 0
        out = {
            "ok": True,
            "runtime_up": True,
            "network": self.network_preferences.status(),
            "device": device,
            "has_session": session is not None,
            "executor": state,
            **capabilities,
            "executor_running_tasks_count": executor_running_tasks_count,
        }
        # 仅读 python_core/version.txt（忽略启动方注入的环境变量）
        core_version = read_core_version_string().strip() or None
        if core_version:
            out["core_version"] = core_version
        return out

    def flowdrive_ls(self, parent_id: Optional[str] = None) -> Dict[str, Any]:
        """列网盘目录：Core → Flops /api/drive/ls（parent 可先解析路径/id，与网页一致）。"""
        from ..flowdrive_paths import folder_id_to_display_path, resolve_drive_folder_ref
        from ..http import request_json

        session = self._load_session_or_raise()
        resolved = resolve_drive_folder_ref(session, parent_id)
        raw = request_json(
            method="GET",
            base_url=session.server_base_url,
            path="/api/drive/ls",
            token=session.access_token,
            query={"parent_id": resolved},
        )
        if not isinstance(raw, dict):
            raise RuntimeErrorResponse(502, "unexpected drive ls response")
        files = raw.get("files")
        if not isinstance(files, list):
            raise RuntimeErrorResponse(502, "unexpected drive ls files")
        parent_id_val = raw.get("parent_id")
        parent_path: Optional[str] = None
        if parent_id_val is not None:
            parent_path = folder_id_to_display_path(session, str(parent_id_val))
        return {
            "ok": True,
            "parent_id": parent_id_val,
            "parent_path": parent_path,
            "files": files,
        }

    def flowdrive_upload(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        """本机文件上传网盘：直连 flowdriveserver（与本地工具将共用的 flowdrive_api）。"""
        from ..flowdrive_api import flowdrive_upload_file
        from ..flowdrive_paths import resolve_drive_folder_ref

        session = self._load_session_or_raise()
        paths = payload.get("paths")
        if not isinstance(paths, list) or not paths:
            raise RuntimeErrorResponse(400, "paths (non-empty list) is required")
        raw_parent = payload.get("parent_id")
        if raw_parent is not None and isinstance(raw_parent, str) and not raw_parent.strip():
            raw_parent = None
        parent_folder_id = resolve_drive_folder_ref(session, raw_parent)
        raw_ps = payload.get("public_share")
        if raw_ps is None:
            raw_ps = payload.get("share")

        def _coerce_public_share(raw: Any) -> bool:
            if isinstance(raw, bool):
                return raw
            if raw is None:
                return False
            return str(raw).strip().lower() in ("1", "true", "yes", "on")

        public_share = _coerce_public_share(raw_ps)
        results: List[Dict[str, Any]] = []
        for p in paths:
            results.append(
                flowdrive_upload_file(
                    session, str(p), parent_folder_id, public_share=public_share
                )
            )
        return {"ok": True, "results": results}

    def flowdrive_set_share(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        """已上传文件/文件夹：开启或关闭公开分享（PUT /files/{id}）。"""
        from ..flowdrive_api import flowdrive_set_public_share
        from ..flowdrive_paths import resolve_file_ref

        session = self._load_session_or_raise()
        ref = str(payload.get("ref") or payload.get("file_id") or "").strip()
        if not ref:
            raise RuntimeErrorResponse(
                400, "ref is required (path or id=<UUID> / 裸 UUID，同 ls --parent)"
            )
        ps = payload.get("public_share")
        if ps is None:
            ps = payload.get("publicShare")
        if not isinstance(ps, bool):
            raise RuntimeErrorResponse(400, "public_share must be a boolean")
        fid = resolve_file_ref(session, ref)
        return flowdrive_set_public_share(session, fid, ps)

    def flowdrive_download(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        """网盘文件下载到本机：按 ref 形态分流（id / 自身路径 / 跨用户公开路径 / COS 直链）。

        - `id=<UUID>` / 自身路径：必须登录，走已认证 API。
        - 显式跨用户路径（`drive://<user>/<path>` 或 `https://drive.../...`）：
            若与当前登录用户匹配则走已认证；否则走 `/api/public/drive/resolve-path`。
        - `https://*.myqcloud.com/...` COS 直链：直接 GET，不需要登录态。
        """
        from ..flowdrive_api import (
            flowdrive_download_to_path,
            flowdrive_public_resolve_path,
            flowdrive_stream_url_to_path,
        )
        from ..flowdrive_paths import parse_drive_ref, resolve_path_to_file_id

        ref_raw = payload.get("ref")
        if ref_raw is None or not str(ref_raw).strip():
            ref_raw = payload.get("file_id")  # 兼容老 CLI / 调用方
        ref = str(ref_raw or "").strip()
        if not ref:
            raise RuntimeErrorResponse(
                400,
                "ref is required (id=<UUID> | path/to/file | drive://user/path | https://...)",
            )
        parsed = parse_drive_ref(ref)

        output_path = payload.get("output_path")
        if output_path is not None:
            o = str(output_path).strip()
            output_path = o or None

        kind = parsed.get("kind")

        if kind == "id":
            session = self._load_session_or_raise()
            return flowdrive_download_to_path(session, str(parsed["id"]), output_path)

        if kind == "self_path":
            session = self._load_session_or_raise()
            file_id = resolve_path_to_file_id(session, "/".join(parsed["segments"]))
            return flowdrive_download_to_path(session, file_id, output_path)

        if kind == "user_path":
            target_user = str(parsed["user_id"])
            segments = list(parsed["segments"])
            session = self.store.load()
            # 显式 user_id 与当前登录态相同：走已认证（即便没设公开分享也能下）。
            if session and target_user == session.user_id:
                file_id = resolve_path_to_file_id(session, "/".join(segments))
                return flowdrive_download_to_path(session, file_id, output_path)
            # 跨用户：走匿名公开 API（须命中 publicShare 链）。
            rel = "/".join(segments)
            resolved = flowdrive_public_resolve_path(target_user, rel)
            r_kind = resolved.get("kind")
            item = resolved.get("item") or {}
            if r_kind != "file":
                raise RuntimeErrorResponse(
                    400, f"reference does not point to a file (resolved kind={r_kind!r})"
                )
            url = item.get("url")
            if not url:
                raise RuntimeErrorResponse(400, "file has no url (not on COS)")
            name = str(item.get("name") or "").strip()
            out = flowdrive_stream_url_to_path(
                str(url), output_path, suggested_name=name or None
            )
            out["meta"] = item
            return out

        if kind == "cos_url":
            return flowdrive_stream_url_to_path(str(parsed["url"]), output_path)

        raise RuntimeErrorResponse(500, f"unhandled drive ref kind: {kind!r}")

    def set_executor_offline(self) -> Dict[str, Any]:
        session = self.store.load()
        if not session:
            with self._executor_lock:
                self._executor_state["registered"] = False
            return {"ok": True, "reported": False, "reason": "no_session"}

        device = self._device_info()
        now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        try:
            self.executor_remote.offline_executor(
                base_url=session.server_base_url,
                access_token=session.access_token,
                user_id=session.user_id,
                device_id=device["device_id"],
            )
            with self._executor_lock:
                self._executor_state["registered"] = False
                self._executor_state["last_success_at"] = now
                self._executor_state["last_error"] = None
            return {"ok": True, "reported": True, "device_id": device["device_id"]}
        except RuntimeErrorResponse as exc:
            with self._executor_lock:
                self._executor_state["last_error"] = f"{exc.status_code}: {exc.detail}"
            return {"ok": False, "reported": False, "error": f"{exc.status_code}: {exc.detail}"}

    def submit_sensitive_review_decision(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        conversation_id = str(payload.get("conversation_id") or "").strip()
        review_id = str(payload.get("review_id") or "").strip()
        decision = str(payload.get("decision") or "").strip().lower()
        if not conversation_id:
            raise RuntimeErrorResponse(400, "conversation_id is required")
        if not review_id:
            raise RuntimeErrorResponse(400, "review_id is required")
        if decision not in ["approve", "reject"]:
            raise RuntimeErrorResponse(400, "decision must be approve or reject")

        # 挂起/恢复：确认后续起是个新 run，加密对话需 k_conv_wire / 加密 agent 需 k_agent_wire，
        # 否则 server 解不出本轮上下文。与 submit_ask_answer 同款（先前缺失，加密对话确认即断）。
        k_conv_bytes = None
        try:
            from ...client.srp_client import get_cached_kconv
            k_conv_bytes = get_cached_kconv(conversation_id)
        except Exception:
            k_conv_bytes = None
        k_agent_bytes = self._resolve_kagent_for_conv(session, conversation_id)
        result = self.client_remote.submit_sensitive_review_decision(
            base_url=session.server_base_url,
            access_token=session.access_token,
            conversation_id=conversation_id,
            device_id=session.device_id,
            review_id=review_id,
            decision=decision,
            k_conv_bytes=k_conv_bytes,
            k_agent_bytes=k_agent_bytes,
        )
        return result

    def submit_ask_answer(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        """ask_user_question 答案回传：写后端解阻塞当前挂起等待的本轮 run。加密对话续起需 k_conv_wire——
        本机取该对话缓存的 K_conv，由 remote 用 transport.pub 现场包成 wire（与 safety/decision 同款）；
        明文对话取不到 K_conv 则不带 wire，行为不变。"""
        session = self._load_session_or_raise()
        conversation_id = str(payload.get("conversation_id") or "").strip()
        if not conversation_id:
            raise RuntimeErrorResponse(400, "conversation_id is required")
        answers = payload.get("answers")
        if not isinstance(answers, list) or not answers:
            raise RuntimeErrorResponse(400, "answers must be a non-empty list")
        k_conv_bytes = None
        try:
            from ...client.srp_client import get_cached_kconv
            k_conv_bytes = get_cached_kconv(conversation_id)
        except Exception:
            k_conv_bytes = None
        k_agent_bytes = self._resolve_kagent_for_conv(session, conversation_id)
        result = self.client_remote.submit_ask_answer(
            base_url=session.server_base_url,
            access_token=session.access_token,
            conversation_id=conversation_id,
            device_id=session.device_id,
            answers=answers,
            k_conv_bytes=k_conv_bytes,
            k_agent_bytes=k_agent_bytes,
        )
        # 续起落地提速（方案 C：轮询下放到 Core）。POST 解阻塞后，服务端在后台把本轮续起为「新 run」
        # （conversation.active_chat_v2_run_id）。原先由 renderer 用 rAF/setTimeout 轮询 /meta 等它出现——
        # 但该回调跑在被上一题 SSE 流式渲染压满的主线程上，实测被推迟 ~2.2s（run 其实 ~312ms 就就绪）。
        # 这里把轮询挪进 Core 的 HTTP handler 线程（ThreadingHTTPServer，每请求独立线程，不受前端渲染影响），
        # 命中后把 run_id 塞进响应；renderer 拿到即单次 adopt 订阅，彻底删掉前端轮询循环。
        prev_run_id = str(payload.get("prev_run_id") or "").strip()
        resume_run_id = ""
        poll_deadline = time.perf_counter() + 12.0
        while time.perf_counter() < poll_deadline:
            arid = ""
            try:
                meta = self.client_remote.get_conversation_meta(
                    base_url=session.server_base_url,
                    access_token=session.access_token,
                    device_id=session.device_id,
                    conversation_id=conversation_id,
                )
                if isinstance(meta, dict):
                    raw = meta.get("active_chat_v2_run_id")
                    arid = raw.strip() if isinstance(raw, str) else ""
            except Exception:
                pass  # 网络抖动忽略，继续轮询
            # 仅接受「新」run：非空且不等于答前已知的 active run（prev_run_id 由 renderer 带上）。
            if arid and arid != prev_run_id:
                resume_run_id = arid
                break
            time.sleep(0.08)
        if isinstance(result, dict):
            result["resume_run_id"] = resume_run_id
        return result

    def submit_computer_use_collaboration_decision(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        """Forward a direct window-border paused-bar collaboration choice to the server.

        Uses the active desktop session's K_user to resolve K_conv / K_agent even if
        the conversation was started on Web or Mobile and never opened in Desktop UI.
        """
        session = self._load_session_or_raise()
        p = payload if isinstance(payload, dict) else {}
        conversation_id = str(p.get("conversation_id") or p.get("conversationId") or "").strip()
        binding_id = str(p.get("binding_id") or p.get("bindingId") or "").strip()
        decision = str(p.get("decision") or "").strip()
        account_id = str(p.get("account_id") or p.get("accountId") or "").strip()
        raw_interrupted = (
            p.get("interrupted_dispatched")
            if "interrupted_dispatched" in p
            else p.get("interruptedDispatched")
        )
        interrupted_dispatched = bool(raw_interrupted)
        source = str(p.get("source") or "window_overlay").strip() or "window_overlay"

        if not conversation_id or not binding_id:
            raise RuntimeErrorResponse(400, "conversation_id and binding_id are required")
        if decision not in ("allow_for_binding", "keep_paused", "stop_unbind"):
            raise RuntimeErrorResponse(400, "invalid collaboration decision")
        if account_id and session.user_id and str(session.user_id).strip() != account_id:
            return {
                "ok": False,
                "error_code": "account_mismatch",
                "error": "当前登录账号与该窗口绑定的会话账号不一致，已拒绝同步。",
            }

        k_conv_bytes = self._resolve_kconv_for_conv(session, conversation_id)
        k_agent_bytes = self._resolve_kagent_for_conv(session, conversation_id)
        return self.client_remote.submit_computer_use_collaboration_decision(
            base_url=session.server_base_url,
            access_token=session.access_token,
            device_id=session.device_id,
            conversation_id=conversation_id,
            binding_id=binding_id,
            decision=decision,
            interrupted_dispatched=interrupted_dispatched,
            source=source,
            k_conv_bytes=k_conv_bytes,
            k_agent_bytes=k_agent_bytes,
        )

    def get_conversation_kconv(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        """「复制诊断资料」导出用：返回某对话 K_conv 的原始字节（base64）。桌面端 K_conv 只在
        Core 缓存，renderer 的 localStorage 里没有——此方法让 renderer 能取到用于生成诊断 blob。
        走 _resolve_kconv_for_conv：命中缓存直接返回，未缓存但已知加密则单次拉 blob 现场派生
        （所以无需先在本对话发/收一次消息）。非加密 / 缺 K_user / 取不到都返回 k_conv_b64=None，
        前端据此走明文诊断路径。"""
        session = self._load_session_or_raise()
        conversation_id = str((payload or {}).get("conversation_id") or "").strip()
        if not conversation_id:
            raise RuntimeErrorResponse(400, "conversation_id is required")
        k_conv_bytes = self._resolve_kconv_for_conv(session, conversation_id)
        k_conv_b64 = (
            base64.b64encode(k_conv_bytes).decode("ascii") if k_conv_bytes else None
        )
        return {
            "ok": True,
            "conversation_id": conversation_id,
            "k_conv_b64": k_conv_b64,
        }

    def request_capture_records(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        """Open Agent-scoped diagnostic records in Core, using a fresh binding."""
        import urllib.parse
        from ..http import request_json
        from cryptography.exceptions import InvalidTag
        from cryptography.hazmat.primitives.ciphers.aead import AESGCM
        from ...client.srp_client import derive_agent_run_key

        cid = payload.get("conversation_id")
        after = payload.get("after", 0)
        if not isinstance(cid, str) or not cid or type(after) is not int or after < 0:
            return {"records": [], "next_after": 0}
        session = self._load_session_or_raise()

        def current():
            meta = self.client_remote.get_conversation_meta(
                base_url=session.server_base_url, access_token=session.access_token,
                device_id=session.device_id, conversation_id=cid,
            )
            return self._agent_run_credentials(session, cid, meta) if isinstance(meta, dict) else None

        def export():
            return request_json(
                method="GET", base_url=session.server_base_url,
                path=f"/api/conversations/{urllib.parse.quote(cid, safe='')}/request-capture/records",
                query={"after": str(after), "limit": "1"}, token=session.access_token,
                extra_headers={"X-Flops-Device-Id": session.device_id},
            )

        page = export()
        records = page.get("records")
        if not isinstance(records, list):
            return {"records": [], "next_after": after}
        encoding = "aes256gcm-agent-run-v1"
        credentials = current() if any(row.get("encoding") == encoding for row in records) else None
        ordinary = [row for row in records if row.get("encoding") != encoding]
        if self.store.load() != session:
            return {"records": [], "next_after": after}
        if credentials is None:
            return {**page, "records": ordinary}
        binding, agent_key = credentials
        opened = []
        for row in records:
            if row.get("encoding") != encoding:
                opened.append(row)
                continue
            try:
                scope = json.loads(row["agent_scope"])
                run_id = row["run_id"]
                if (row["user_id"], row["conversation_id"]) != (session.user_id, cid) or not isinstance(run_id, str):
                    continue
                if (scope.get("v") != 1 or scope.get("run_id") != run_id
                    or (scope.get("agent_id"), scope.get("binding_revision"), scope.get("agent_key_revision")) != binding):
                    continue
                key = derive_agent_run_key(agent_key, user_id=session.user_id, conversation_id=cid,
                                           binding=binding, run_id=run_id, purpose="request-capture")
                fields = {}
                for part, field in (("body", "payload"), ("context", "context")):
                    aad = json.dumps(
                        ["flops-request-capture", encoding, session.user_id, cid, row["capture_id"],
                         row["attempt_id"], row["agent_scope"], part],
                        ensure_ascii=False, separators=(",", ":"),
                    ).encode()
                    blob = base64.b64decode(row[f"{field}_ciphertext"], validate=True)
                    raw = AESGCM(key).decrypt(blob[:12], blob[12:], aad)
                    fields[f"{field}_opened"] = base64.b64encode(raw).decode("ascii")
                opened.append({**row, **fields})
            except (ValueError, TypeError, KeyError, AttributeError, InvalidTag):
                continue
        if self.store.load() != session:
            return {"records": [], "next_after": after}
        if current() != credentials:
            return {**page, "records": ordinary}

        def capture_identity(row):
            return tuple(row.get(field) for field in
                         ("attempt_id", "agent_scope", "payload_ciphertext", "context_ciphertext"))

        visible = {capture_identity(row) for row in export().get("records", [])}
        if self.store.load() != session:
            return {"records": [], "next_after": after}
        return {**page, "records": [row for row in opened if row.get("encoding") != encoding
                                    or capture_identity(row) in visible]}

    def protected_reply(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        """Open or submit a protected reply using the current Core-owned Agent key."""
        import hmac
        import urllib.parse

        from ..http import request_json
        from ...client.srp_client import (
            _aes_gcm_decrypt, _aes_gcm_encrypt, derive_kagent_from_blob,
            fetch_transport_pubkey, wrap_kagent_for_wire,
        )

        cid, operation = payload.get("conversation_id"), payload.get("operation")
        if not isinstance(cid, str) or not cid or operation not in ("snapshot", "options", "history", "submit"):
            return {}
        session = self._load_session_or_raise()
        if not session.k_user_base64:
            return {}
        request_args = {
            "base_url": session.server_base_url,
            "token": session.access_token,
            "extra_headers": {"X-Flops-Device-Id": session.device_id},
        }
        route = "/api/conversations/" + urllib.parse.quote(cid, safe="") + "/protected-replies"

        def current():
            return self.client_remote.get_conversation_meta(
                base_url=session.server_base_url, access_token=session.access_token,
                device_id=session.device_id, conversation_id=cid,
            )

        def canonical(value):
            return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":"), sort_keys=True).encode()

        def scope_key(scope, purpose, meta):
            profile = meta.get("agent_profile") or {}
            if (
                not isinstance(scope, dict) or scope.get("account_id") != session.user_id
                or scope.get("conversation_id") != cid or meta.get("id") != cid
                or meta.get("encrypted") or meta.get("locked_reason")
                or not profile.get("encrypted") or profile.get("agent_id") != scope.get("agent_id")
                or meta.get("bound_agent_id") != scope.get("agent_id")
                or str(meta.get("agent_binding_revision") or "initial") != scope.get("binding_revision")
                or (profile.get("key_revision") is not None and profile["key_revision"] != scope.get("agent_key_revision"))
                or not profile.get("k_agent_blob")
            ):
                return None
            key = derive_kagent_from_blob(profile["k_agent_blob"], base64.b64decode(session.k_user_base64))
            derived = hmac.digest(key, b"flops:protected-reply:v1\0" + canonical([scope, purpose]), "sha256")
            return key, derived

        def opened(entry, purpose, identifier, meta):
            scope = entry.get("scope")
            keys = scope_key(scope, purpose, meta)
            if keys is None:
                return None
            result = json.loads(_aes_gcm_decrypt(base64.b64decode(entry["ciphertext"], validate=True), keys[1]))
            if result.get("scope") != scope or result.get("purpose") != purpose or result.get("turn_id") != identifier:
                return None
            return result.get("payload")

        try:
            include_history = operation in ("snapshot", "history")
            legacy = False
            try:
                snapshot = request_json(method="GET", path=route + "/snapshot",
                                        query={"include_history": "true" if include_history else "false"},
                                        **request_args)
            except RuntimeErrorResponse as exc:
                if exc.status_code != 404:
                    raise
                legacy = True
                meta = current()
                profile = meta.get("agent_profile") or {}
                if not profile.get("encrypted") or meta.get("encrypted") or meta.get("locked_reason"):
                    return {"legacy": True, "eligible": False} if operation == "snapshot" else {}
                offer = request_json(method="GET", path="/api/chat/v2/reply-recommendations",
                                     query={"conversation_id": cid}, **request_args)
                entries = request_json(method="GET", path=route, **request_args) if include_history else []
                if current() != meta:
                    return {"legacy": True} if operation == "snapshot" else {"state": "revoked"}
                snapshot = {"binding": meta, "offer": offer, "history": entries}
            latest = self._load_session_or_raise()
            if (latest.user_id, latest.server_base_url, latest.access_token, latest.k_user_base64) != (
                session.user_id, session.server_base_url, session.access_token, session.k_user_base64,
            ):
                return {"state": "revoked"}
            meta = snapshot.get("binding")
            if not isinstance(meta, dict):
                return {"legacy": legacy, "eligible": False} if operation == "snapshot" else {"state": "revoked"}
            offer = snapshot.get("offer")
            if include_history:
                entries = snapshot.get("history")
                messages = []
                for entry in entries if isinstance(entries, list) else []:
                    purpose = entry.get("purpose")
                    if purpose not in ("edited-input", "assistant-result"):
                        continue
                    item = opened(entry, purpose, entry["turn_id"], meta)
                    if isinstance(item, dict) and isinstance(item.get("text"), str):
                        messages.append({"turn_id": entry["turn_id"], "role": "user" if purpose == "edited-input" else "assistant",
                                         "text": item["text"]})
                if operation == "history":
                    return {"messages": messages}
                options = opened(offer, "options", offer["options_id"], meta) if isinstance(offer, dict) and offer.get("scope") else None
                generating = snapshot.get("generating") is True and options is None
                return {"legacy": legacy, "messages": messages,
                        "offer": {"scope": offer["scope"], "options_id": offer["options_id"],
                                  "expires_at": offer.get("expires_at"),
                                  **({"persistent": True} if offer.get("persistent") is True else {}),
                                  "options": options} if options else None,
                        **({"generating": True} if generating else {})}
            if operation == "options":
                if not isinstance(offer, dict) or not offer.get("scope"):
                    return {}
                options = opened(offer, "options", offer["options_id"], meta)
                return {"scope": offer["scope"], "options_id": offer["options_id"], "options": options} if options else {}
            scope = payload.get("scope")
            options_id = payload.get("options_id")
            if (not isinstance(scope, dict) or not isinstance(options_id, str)
                    or not options_id or options_id != scope.get("source_run_id")):
                return {"state": "revoked"}
            if isinstance(offer, dict) and (scope != offer.get("scope") or options_id != offer.get("options_id")):
                return {"state": "revoked"}
            # An active protected run temporarily suppresses the offer. The submit
            # endpoint still enforces the source tail and returns busy or revoked.
            text, turn_id = payload.get("text"), payload.get("turn_id")
            if not isinstance(text, str) or not text.strip() or len(text) > 4096 or not isinstance(turn_id, str) or not turn_id:
                return {}
            keys = scope_key(scope, "edited-input", meta)
            if keys is None:
                return {"state": "revoked"}
            body = {"scope": scope, "purpose": "edited-input", "turn_id": turn_id,
                    "payload": {"text": text, "options_id": options_id}}
            ciphertext = base64.b64encode(_aes_gcm_encrypt(canonical(body), keys[1])).decode("ascii")
            return request_json(method="POST", path=route, payload={
                "scope": scope, "options_id": options_id, "turn_id": turn_id, "ciphertext": ciphertext,
                "key_wire": wrap_kagent_for_wire(keys[0], fetch_transport_pubkey(session.server_base_url, session.device_id)),
            }, timeout=15, **request_args)
        except Exception:
            return {"retry": True} if operation == "snapshot" else {}

    def reply_continuation(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        """On-demand composer draft continuation via Core (wraps K_conv/K_agent wires & decrypts locally)."""
        import hmac
        import urllib.parse

        from ..http import request_json
        from ...client.srp_client import (
            _aes_gcm_decrypt,
            derive_kagent_from_blob,
            derive_kconv_from_blob,
            fetch_transport_pubkey,
            wrap_kagent_for_wire,
            wrap_kconv_for_wire,
        )

        if not isinstance(payload, dict):
            return {"options": []}
        cid = payload.get("conversationId") or payload.get("conversation_id")
        draft_text = payload.get("draftText") if "draftText" in payload else payload.get("draft_text")
        if not isinstance(cid, str) or not cid.strip() or not isinstance(draft_text, str) or not draft_text.strip():
            return {"options": []}
        cid = cid.strip()
        if len(draft_text) > 4000:
            return {"options": []}
        raw_max = payload.get("maxOptions") if "maxOptions" in payload else payload.get("max_options", 1)
        max_options = int(raw_max) if isinstance(raw_max, int) and not isinstance(raw_max, bool) and raw_max >= 1 else 1
        max_options = min(max_options, 3)

        session = self._load_session_or_raise()
        if not self._session_matches(session):
            return {"options": []}
        start_epoch = self._current_auth_epoch()

        def canonical(value: Any) -> bytes:
            return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":"), sort_keys=True).encode()

        try:
            meta = self.client_remote.get_conversation_meta(
                base_url=session.server_base_url,
                access_token=session.access_token,
                device_id=session.device_id,
                conversation_id=cid,
            )
            if not isinstance(meta, dict) or meta.get("id") != cid or meta.get("locked_reason"):
                return {"options": []}
            if meta.get("active_chat_v2_run_id") or meta.get("pending_user_interaction"):
                return {"options": [], "busy": True}

            conv_encrypted = meta.get("encrypted") is True
            profile = meta.get("agent_profile")
            bound = meta.get("bound_agent_id")
            agent_encrypted = bool(
                isinstance(bound, str) and bound and isinstance(profile, dict)
                and profile.get("agent_id") == bound and profile.get("encrypted") is True
            )

            k_conv: Optional[bytes] = None
            k_agent: Optional[bytes] = None
            req_body: Dict[str, Any] = {
                "draft_text": draft_text,
                "max_options": max_options,
            }
            if isinstance(payload.get("draftRefs") or payload.get("draft_refs"), list):
                req_body["draft_refs"] = payload.get("draftRefs") or payload.get("draft_refs")
            if isinstance(payload.get("draftAttachments") or payload.get("draft_attachments"), list):
                req_body["draft_attachments"] = payload.get("draftAttachments") or payload.get("draft_attachments")

            if conv_encrypted or agent_encrypted:
                if not session.k_user_base64:
                    return {"options": []}
                k_user = base64.b64decode(session.k_user_base64)
                if conv_encrypted:
                    kconv_blob = meta.get("k_conv_blob")
                    if isinstance(kconv_blob, str) and kconv_blob:
                        k_conv = derive_kconv_from_blob(kconv_blob, k_user)
                    else:
                        k_conv = self._resolve_kconv_for_conv(session, cid)
                    if k_conv is None:
                        return {"options": []}
                if agent_encrypted:
                    blob = profile.get("k_agent_blob") if isinstance(profile, dict) else None
                    if not isinstance(blob, str) or not blob:
                        return {"options": []}
                    k_agent = derive_kagent_from_blob(blob, k_user)
                if not self._session_matches(session) or self._current_auth_epoch() != start_epoch:
                    return {"options": []}
                pem = fetch_transport_pubkey(session.server_base_url, session.device_id)
                if k_conv is not None:
                    req_body["k_conv_wire"] = wrap_kconv_for_wire(k_conv, pem)
                if k_agent is not None:
                    req_body["k_agent_wire"] = wrap_kagent_for_wire(k_agent, pem)

            route = "/api/conversations/" + urllib.parse.quote(cid, safe="") + "/reply-continuation"
            resp = request_json(
                method="POST",
                path=route,
                payload=req_body,
                base_url=session.server_base_url,
                token=session.access_token,
                extra_headers={"X-Flops-Device-Id": session.device_id},
                timeout=20,
            )
            if not self._session_matches(session) or self._current_auth_epoch() != start_epoch:
                return {"options": []}
            if not isinstance(resp, dict) or resp.get("conversation_id") != cid:
                return {"options": []}

            tail_id = str(resp.get("tail_id") or "")
            is_enc = resp.get("encrypted") is True
            is_prot = resp.get("protected") is True
            options: Optional[List[str]] = None

            if is_enc:
                if not conv_encrypted or k_conv is None or not isinstance(resp.get("ciphertext"), str):
                    return {"options": []}
                opened = json.loads(_aes_gcm_decrypt(base64.b64decode(resp["ciphertext"], validate=True), k_conv))
                if (
                    isinstance(opened, dict)
                    and opened.get("conversation_id") == cid
                    and str(opened.get("tail_id") or "") == tail_id
                    and isinstance(opened.get("options"), list)
                ):
                    options = [x for x in opened["options"] if isinstance(x, str) and x.strip()]
            elif is_prot:
                if not agent_encrypted or conv_encrypted or k_agent is None:
                    return {"options": []}
                scope = resp.get("scope")
                req_id = str(resp.get("request_id") or "")
                ct = resp.get("ciphertext")
                if (
                    not isinstance(scope, dict)
                    or not req_id
                    or not isinstance(ct, str)
                    or scope.get("account_id") != session.user_id
                    or scope.get("conversation_id") != cid
                    or scope.get("agent_id") != bound
                    or str(meta.get("agent_binding_revision") or "initial") != scope.get("binding_revision")
                    or (isinstance(profile, dict) and profile.get("key_revision") is not None
                        and profile.get("key_revision") != scope.get("agent_key_revision"))
                ):
                    return {"options": []}
                derived = hmac.digest(
                    k_agent,
                    b"flops:draft-continuation:v1\0" + canonical([scope, tail_id, req_id]),
                    "sha256",
                )
                opened = json.loads(_aes_gcm_decrypt(base64.b64decode(ct, validate=True), derived))
                if (
                    isinstance(opened, dict)
                    and opened.get("scope") == scope
                    and str(opened.get("tail_id") or "") == tail_id
                    and str(opened.get("request_id") or "") == req_id
                    and isinstance(opened.get("options"), list)
                ):
                    options = [x for x in opened["options"] if isinstance(x, str) and x.strip()]
            else:
                if conv_encrypted or agent_encrypted:
                    return {"options": []}
                raw_opts = resp.get("options")
                if isinstance(raw_opts, list):
                    options = [x for x in raw_opts if isinstance(x, str) and x.strip()]

            if not options:
                return {"conversation_id": cid, "tail_id": tail_id, "encrypted": is_enc, "protected": is_prot, "options": []}
            return {
                "conversation_id": cid,
                "tail_id": tail_id,
                "encrypted": is_enc,
                "protected": is_prot,
                "options": options,
            }
        except RuntimeErrorResponse as exc:
            if exc.status_code == 409:
                return {"options": [], "busy": True}
            import logging as _logging
            _raw_code = str(getattr(exc, "code", "") or "")
            _safe_code = _raw_code if re.fullmatch(r"[A-Za-z0-9_.:-]{1,64}", _raw_code) else "none"
            _logging.getLogger(__name__).warning(
                "[draft-continuation] upstream_error status=%s code=%s",
                exc.status_code,
                _safe_code,
            )
            return {"options": []}
        except Exception as exc:
            import logging as _logging
            _logging.getLogger(__name__).warning(
                "[draft-continuation] unexpected_error type=%s",
                type(exc).__name__,
            )
            return {"options": []}

    def wait_notification_wake_wires(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        """Compute one-shot transport-wrapped wake wires for frontend external waits inside Core."""
        cid = payload.get("conversationId") if isinstance(payload, dict) else None
        if not isinstance(cid, str) or not cid:
            return {}
        session = self._load_session_or_raise()
        if not session.k_user_base64 or not self._session_matches(session):
            return {}
        start_epoch = self._current_auth_epoch()
        try:
            meta = self.client_remote.get_conversation_meta(
                base_url=session.server_base_url,
                access_token=session.access_token,
                device_id=session.device_id,
                conversation_id=cid,
            )
            if not isinstance(meta, dict) or meta.get("id") != cid or meta.get("locked_reason"):
                return {}
            from ...client.srp_client import (
                derive_kagent_from_blob,
                derive_kconv_from_blob,
                fetch_transport_pubkey,
                wrap_kagent_for_wire,
                wrap_kconv_for_wire,
            )
            k_user = base64.b64decode(session.k_user_base64)
            k_conv: Optional[bytes] = None
            k_agent: Optional[bytes] = None
            if meta.get("encrypted") is True:
                kconv_blob = meta.get("k_conv_blob")
                if isinstance(kconv_blob, str) and kconv_blob:
                    k_conv = derive_kconv_from_blob(kconv_blob, k_user)
                else:
                    k_conv = self._resolve_kconv_for_conv(session, cid)
            profile = meta.get("agent_profile")
            bound = meta.get("bound_agent_id")
            if (isinstance(bound, str) and bound and isinstance(profile, dict)
                    and profile.get("agent_id") == bound and profile.get("encrypted") is True):
                blob = profile.get("k_agent_blob")
                if isinstance(blob, str) and blob:
                    k_agent = derive_kagent_from_blob(blob, k_user)
            if k_conv is None and k_agent is None:
                return {}
            if not self._session_matches(session) or self._current_auth_epoch() != start_epoch:
                return {}
            pem = fetch_transport_pubkey(session.server_base_url, session.device_id)
            out: Dict[str, str] = {}
            if k_conv is not None:
                out["k_conv_wire"] = wrap_kconv_for_wire(k_conv, pem)
            if k_agent is not None:
                out["k_agent_wire"] = wrap_kagent_for_wire(k_agent, pem)
            return out if self._session_matches(session) and self._current_auth_epoch() == start_epoch else {}
        except Exception:
            return {}

    def create_wait_completion_key(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        """Generate a per-wait X25519 keypair and wrap skR under K_conv or K_agent inside Core."""
        if not isinstance(payload, dict):
            return {}
        cid = payload.get("conversationId")
        origin = payload.get("origin")
        request_id = payload.get("requestId")
        aid = payload.get("agentId")
        if not all(isinstance(v, str) and v for v in (cid, origin, request_id)):
            return {}
        if aid is not None and (not isinstance(aid, str) or not aid):
            return {}
        session = self._load_session_or_raise()
        uid = str(getattr(session, "user_id", "") or "")
        if not uid or not session.k_user_base64 or not self._session_matches(session):
            return {}
        start_epoch = self._current_auth_epoch()
        try:
            meta = self.client_remote.get_conversation_meta(
                base_url=session.server_base_url,
                access_token=session.access_token,
                device_id=session.device_id,
                conversation_id=cid,
            )
            if not isinstance(meta, dict) or meta.get("id") != cid or meta.get("locked_reason"):
                return {}
            from ...client.srp_client import derive_kagent_from_blob, derive_kconv_from_blob
            from ...client.wait_notification_hpke import create_wrapped_completion_key

            k_user = base64.b64decode(session.k_user_base64)
            if aid is not None:
                profile = meta.get("agent_profile")
                if (meta.get("encrypted") is not False
                        or meta.get("bound_agent_id") != aid
                        or not isinstance(profile, dict)
                        or profile.get("agent_id") != aid
                        or profile.get("encrypted") is not True):
                    return {}
                blob = profile.get("k_agent_blob")
                key_rev = profile.get("key_revision")
                if not isinstance(blob, str) or not blob or not isinstance(key_rev, str) or not key_rev:
                    return {}
                agent_key = derive_kagent_from_blob(blob, k_user)
                bind_rev = str(meta.get("agent_binding_revision") or "initial")
                pubkey, key_ct = create_wrapped_completion_key(
                    key=agent_key,
                    user_id=uid,
                    conversation_id=cid,
                    origin=origin,
                    request_id=request_id,
                    agent_binding=(aid, bind_rev, key_rev),
                )
            else:
                if meta.get("encrypted") is not True:
                    return {}
                kconv_blob = meta.get("k_conv_blob")
                if isinstance(kconv_blob, str) and kconv_blob:
                    k_conv = derive_kconv_from_blob(kconv_blob, k_user)
                else:
                    k_conv = self._resolve_kconv_for_conv(session, cid)
                if not isinstance(k_conv, bytes) or len(k_conv) != 32:
                    return {}
                pubkey, key_ct = create_wrapped_completion_key(
                    key=k_conv,
                    user_id=uid,
                    conversation_id=cid,
                    origin=origin,
                    request_id=request_id,
                    agent_binding=None,
                )
            if not self._session_matches(session) or self._current_auth_epoch() != start_epoch:
                return {}
            return {"pubkey": pubkey, "key_ciphertext": key_ct}
        except Exception:
            return {}

    def protected_wait_notification(self, payload: Dict[str, Any], *, seal: bool) -> Dict[str, Any]:
        """Seal or open a receipt using the current bound Agent key inside Core."""
        import hashlib
        import hmac

        from ...client.srp_client import _aes_gcm_decrypt, _aes_gcm_encrypt, derive_kagent_from_blob

        cid = payload.get("conversationId")
        aid = payload.get("agentId")
        origin = payload.get("origin")
        phase = payload.get("phase")
        binding_id = payload.get("id")
        if not all(isinstance(value, str) and value for value in (cid, aid, origin, binding_id)):
            return {}
        if phase not in ("registered", "terminal"):
            return {}
        session = self._load_session_or_raise()
        if not session.k_user_base64:
            return {} if seal else {"summaryPending": True, "runState": "needs_unlock"}
        try:
            meta = self.client_remote.get_conversation_meta(
                base_url=session.server_base_url, access_token=session.access_token,
                device_id=session.device_id, conversation_id=cid,
            )
            profile = meta.get("agent_profile")
            if (meta.get("id") != cid or meta.get("encrypted") is not False or meta.get("locked_reason")
                    or meta.get("bound_agent_id") != aid or not isinstance(profile, dict)
                    or profile.get("agent_id") != aid or profile.get("encrypted") is not True):
                return {}
            blob = profile.get("k_agent_blob")
            if not isinstance(blob, str) or not blob:
                return {}
            agent_key = derive_kagent_from_blob(blob, base64.b64decode(session.k_user_base64))
            legacy_key = hmac.digest(agent_key, b"flops:external-wait:agent-notification:v1", "sha256")
            binding = {"conversationId": cid, "agentId": aid, "origin": origin, "phase": phase, "id": binding_id}
            scope = json.dumps(list(binding.values()), ensure_ascii=False, separators=(",", ":")).encode("utf-8")
            key = hmac.digest(legacy_key, scope, "sha256")
            if seal:
                notification = payload.get("notification")
                if not isinstance(notification, dict):
                    return {}
                raw = json.dumps({**binding, "notification": notification,
                    "agentBindingRevision": meta.get("agent_binding_revision") or "initial",
                    "agentKeyRevision": profile.get("key_revision"),
                }, ensure_ascii=False).encode("utf-8")
                return {"ciphertext": base64.b64encode(_aes_gcm_encrypt(raw, key)).decode("ascii")}
            ciphertext = payload.get("ciphertext")
            if not isinstance(ciphertext, str) or len(ciphertext) > 14_000:
                return {}
            raw_ciphertext = base64.b64decode(ciphertext, validate=True)
            scoped = True
            try:
                envelope = json.loads(_aes_gcm_decrypt(raw_ciphertext, key))
            except RuntimeErrorResponse:
                scoped = False
                try:
                    envelope = json.loads(_aes_gcm_decrypt(raw_ciphertext, legacy_key))
                except RuntimeErrorResponse:
                    return {"runState": "authorization_failed"} if self.store.load() == session else {}
            if not isinstance(envelope, dict) or any(envelope.get(field) != value for field, value in binding.items()):
                return {}
            env_binding_rev = envelope.get("agentBindingRevision")
            env_key_rev = envelope.get("agentKeyRevision")
            if env_binding_rev is not None or env_key_rev is not None:
                current_binding_rev = meta.get("agent_binding_revision") or "initial"
                current_key_rev = profile.get("key_revision")
                if (env_binding_rev, env_key_rev) != (current_binding_rev, current_key_rev):
                    return {"runState": "authorization_failed"} if self._session_matches(session) else {}
            notification = envelope.get("notification")
            if not isinstance(notification, dict):
                return {}
            result: Dict[str, Any] = {
                "notification": {field: notification[field] for field in ("title", "subtitle", "url")
                                 if isinstance(notification.get(field), str)}
            }
            wait_id = payload.get("waitId")
            if not isinstance(wait_id, str) or not wait_id.startswith("xw_"):
                return {}
            if phase == "terminal" and wait_id != binding_id:
                return {}
            notification_only = payload.get("notificationOnly") is True
            try:
                response = self.client_remote.advance_protected_wait(
                    base_url=session.server_base_url, access_token=session.access_token, device_id=session.device_id,
                    conversation_id=cid, wait_id=wait_id, phase=phase, agent_id=aid, origin=origin,
                    binding_id=binding_id, receipt_key=key if scoped and not notification_only else None,
                    notification_digest=hashlib.sha256(ciphertext.encode("ascii")).hexdigest() if notification_only else None,
                    agent_key=agent_key if scoped and not notification_only else None,
                )
                if notification_only:
                    return result if response.get("state") == "available" and self.store.load() == session else {}
                sealed = response.get("ciphertext")
                if response.get("state") == "ready" and isinstance(sealed, str) and len(sealed) <= 14_000:
                    opened = json.loads(_aes_gcm_decrypt(base64.b64decode(sealed, validate=True), key))
                    if isinstance(opened, dict) and all(opened.get(field) == value for field, value in binding.items()):
                        if opened.get("purpose") == "protected-wait-reply/v1" and isinstance(opened.get("reply"), str):
                            result["assistantReply"] = opened["reply"][:4096]
                        elif opened.get("purpose") == "protected-wait-result/v1" and isinstance(opened.get("summary"), str):
                            result["summary"] = opened["summary"][:1500]
                elif scoped and response.get("state") in ("waiting_for_key", "pending"):
                    result["summaryPending"] = True
                    if response.get("state") == "waiting_for_key":
                        result["runState"] = "needs_unlock"
                elif response.get("state") in ("execution_failed", "stopped"):
                    result["runState"] = response["state"]
                elif response.get("state") == "accepted" and response.get("run_status") == "running":
                    result["runState"] = "running"
            except RuntimeErrorResponse as exc:
                if notification_only:
                    return {}
                if exc.status_code in (403, 404):
                    return {"runState": "authorization_failed"} if self.store.load() == session else {}
                if exc.status_code != 409 and not (scoped and (exc.status_code == 429 or exc.status_code >= 500)):
                    return {}
                result["summaryPending"] = scoped
            return result if self.store.load() == session else {}
        except Exception:
            return {}

    def get_executor_config(self) -> Dict[str, Any]:
        config = self.config_store.load()
        return {"ok": True, "config": config}

    def get_device_bg_tasks(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        """某台执行端设备的后台任务（server 中转）。供 composer 执行端图标 hover 面板用，
        可查本对话涉及的任意设备（含本机），与 FlopsWeb 多设备一致。"""
        session = self._load_session_or_raise()
        target = str((payload or {}).get("device_id") or "").strip()
        if not target:
            raise RuntimeErrorResponse(400, "device_id is required")
        running_only = bool((payload or {}).get("running_only"))
        return self.client_remote.get_device_bg_tasks(
            base_url=session.server_base_url,
            access_token=session.access_token,
            device_id=session.device_id,
            target_device_id=target,
            running_only=running_only,
        )

    def report_browser_download_event(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        """内建浏览器的下载事件（Electron 主进程 will-download → 本机 HTTP → 这里 → WS → server）。

        **复用 task_finished 那条通道**：服务端收到后按 task_id 幂等去重 → 入 pending_task_events →
        有活跃 run 就在 tool-loop 边界 drain 成 isMeta 穿插，会话空闲就自主起一轮 run。整条链路
        既有，这里只是把一条"非子进程型"事件塞进去，服务端唯一需要认的新东西是 kind 字段
        （据它换一套渲染文案，见 backend/conversation_system/task_events.py）。

        两个阶段各发一条、**task_id 相同**（started / done 共用同一 id）：前端「运行中后台任务」
        圆点按 task_id 配对（running 点亮、终态按同一 id 熄灭），两阶段必须同 id 才能配上。
        服务端 SETNX 去重已改为按 (task_id, phase) 复合键，同 id 两阶段都能处理、done 不会被丢。

        主进程侧是 fire-and-forget：这里返回什么它都不看。未登录/WS 未连时静默丢弃——
        下载本身照常完成，只是 agent 收不到通知，不该因此让下载失败。
        """
        a = payload if isinstance(payload, dict) else {}
        task_id = str(a.get("taskId") or "").strip()
        conversation_id = str(a.get("conversationId") or "").strip()
        phase = str(a.get("phase") or "").strip()
        if not task_id or not conversation_id or phase not in ("started", "done"):
            return {"ok": False, "error": "taskId / conversationId / phase 必填"}
        # 用 store.load() 而不是 _load_session_or_raise()：未登录时这里该静默返回，
        # 不该抛 401 —— 主进程是 fire-and-forget，抛了也没人接，反而在 core 日志里刷噪音。
        try:
            session = self.store.load()
        except Exception:
            session = None
        if not session or not getattr(session, "user_id", ""):
            return {"ok": False, "error": "not logged in"}
        device_id = getattr(session, "device_id", "") or ""
        if not device_id:
            try:
                device_id = self.config_store.load()["device_id"]
            except Exception:
                device_id = ""
        event = {
            "type": "task_finished",
            "kind": "browser_download",
            "phase": phase,
            "task_id": task_id,
            "conversation_id": conversation_id,
            "user_id": session.user_id,
            "device_id": device_id,
            "status": "running" if phase == "started" else (str(a.get("state") or "") or "completed"),
            "download_url": str(a.get("url") or ""),
            "download_filename": str(a.get("filename") or ""),
            "download_save_path": str(a.get("savePath") or ""),
            "download_total_bytes": int(a.get("totalBytes") or 0),
            "download_received_bytes": int(a.get("receivedBytes") or 0),
            "ended_at": datetime.now().isoformat() if phase == "done" else "",
        }
        # 加密对话：带上 k_conv_wire / k_agent_wire，否则服务端在会话**空闲**时拿不到 K_conv、
        # 起不了 run，这条通知就只能压在队列里等下一轮 —— 而"下载完了"恰恰常常发生在用户
        # 已经不说话的时候。做法与后台命令完全一致（同一个 wire_provider），只是 blob 的来源
        # 从"任务记录"换成了"按对话缓存的那一份"（见 _run_local_browser_tool 里的缓存）。
        try:
            blobs = (getattr(self, "_browser_key_blobs", None) or {}).get(conversation_id) or {}
            wires = get_bg_task_registry().compute_wires(
                blobs.get("k_conv_blob") or "", blobs.get("k_agent_blob") or ""
            )
            for k in ("k_conv_wire", "k_agent_wire"):
                if wires.get(k):
                    event[k] = wires[k]
        except Exception:
            pass
        sent = get_bg_task_registry().emit_async_event(event)
        return {"ok": bool(sent)}

    def report_browser_wait_event(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        """内建浏览器「等待画面变化」的后台模式结果（主进程 watcher → 本机 HTTP → WS → server）。

        与 report_browser_download_event 同形、同通道：打成 task_finished + kind 判别位，
        服务端的去重/入队/drain/唤起对话全部复用，只多认一个 kind。加密对话的 wire 也照搬
        （blob 由浏览器工具调用时按对话缓存下来，见 _run_local_browser_tool）。
        """
        a = payload if isinstance(payload, dict) else {}
        wait_id = str(a.get("waitId") or "").strip()
        conversation_id = str(a.get("conversationId") or "").strip()
        if not wait_id or not conversation_id:
            return {"ok": False, "error": "waitId / conversationId 必填"}
        try:
            session = self.store.load()
        except Exception:
            session = None
        if not session or not getattr(session, "user_id", ""):
            return {"ok": False, "error": "not logged in"}
        device_id = getattr(session, "device_id", "") or ""
        if not device_id:
            try:
                device_id = self.config_store.load()["device_id"]
            except Exception:
                device_id = ""
        changed = bool(a.get("changed"))
        event = {
            "type": "task_finished",
            "kind": "browser_wait",
            "task_id": wait_id,
            "conversation_id": conversation_id,
            "user_id": session.user_id,
            "device_id": device_id,
            "status": "completed" if changed else ("timed_out" if a.get("timed_out") else "error"),
            "wait_changed": changed,
            "wait_reason": str(a.get("reason") or ""),
            "wait_url": str(a.get("url") or ""),
            "wait_title": str(a.get("title") or ""),
            "wait_window_id": str(a.get("window_id") or ""),
            "wait_elapsed_seconds": int(a.get("elapsed_seconds") or 0),
            "wait_timeout_seconds": int(a.get("timeout_seconds") or 0),
            "ended_at": datetime.now().isoformat(),
        }
        try:
            blobs = (getattr(self, "_browser_key_blobs", None) or {}).get(conversation_id) or {}
            wires = get_bg_task_registry().compute_wires(
                blobs.get("k_conv_blob") or "", blobs.get("k_agent_blob") or ""
            )
            for k in ("k_conv_wire", "k_agent_wire"):
                if wires.get(k):
                    event[k] = wires[k]
        except Exception:
            pass
        return {"ok": bool(get_bg_task_registry().emit_async_event(event))}

    def set_executor_config(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        current = self.config_store.load()
        next_config: Dict[str, Any] = dict(current)

        if "workspace_root" in payload:
            workspace_root = str(payload.get("workspace_root") or "").strip()
            if not workspace_root:
                raise RuntimeErrorResponse(400, "workspace_root cannot be empty")
            next_config["workspace_root"] = str(Path(os.path.expanduser(workspace_root)).resolve())

        if "allowed_commands" in payload:
            next_config["allowed_commands"] = normalize_allowed_commands(payload.get("allowed_commands"))

        if "allow_paths_outside_workspace" in payload:
            next_config["allow_paths_outside_workspace"] = bool(payload.get("allow_paths_outside_workspace"))

        if "device_name" in payload:
            dn = str(payload.get("device_name") or "").strip()
            if not dn:
                raise RuntimeErrorResponse(400, "device_name cannot be empty")
            if len(dn) > 128:
                raise RuntimeErrorResponse(400, "device_name too long (max 128)")
            next_config["device_name"] = dn

        saved = self.config_store.save(next_config)
        # 执行端信息由 WebSocket 建连时上报，配置变更后下次重连会带新 workspace_root / device_name
        return {"ok": True, "config": saved}

    def _handle_ws_set_device_name(self, new_name: str) -> str:
        """server 通过 WS 下发改名指令时的 handler：复用 set_executor_config 的校验与持久化，返回保存后的 device_name。"""
        res = self.set_executor_config({"device_name": new_name})
        return str((res.get("config") or {}).get("device_name") or "")

    def _workspace_root(self) -> Path:
        config = self.config_store.load()
        workspace_root = Path(os.path.expanduser(config["workspace_root"])).resolve()
        workspace_root.mkdir(parents=True, exist_ok=True)
        return workspace_root

    def _resolve_workspace_path(self, raw_path: str) -> Path:
        workspace_root = self._workspace_root()
        if not raw_path.strip():
            resolved = workspace_root
        else:
            candidate = Path(os.path.expanduser(raw_path))
            if not candidate.is_absolute():
                candidate = workspace_root / candidate
            resolved = candidate.resolve()
        config = self.config_store.load()
        allow_outside = bool(config.get("allow_paths_outside_workspace", False))
        if not allow_outside and resolved != workspace_root and workspace_root not in resolved.parents:
            raise RuntimeErrorResponse(403, "Path is outside workspace root")
        return resolved

    def _resolve_subagent_cwd(self, raw_path: str, *, restrict_to_workspace: bool = False) -> Path:
        """subagent(claude/cursor，全权执行端)的 cwd 解析：机主本人宽松——支持任意绝对路径，
        相对路径仍按 workspace_root 拼接；当 ``restrict_to_workspace=True``（共享执行端派发）时，
        按 ``Path.resolve()`` 严格校验解析后的真实路径位于 ``workspace_root`` 内（防词法越界与软链接逃逸）。
        """
        ws_root = self._workspace_root().resolve()
        s = (raw_path or "").strip()
        if not s:
            return ws_root
        candidate = Path(os.path.expanduser(s))
        if not candidate.is_absolute():
            candidate = ws_root / candidate
        resolved = candidate.resolve()
        if restrict_to_workspace and resolved != ws_root and ws_root not in resolved.parents:
            raise RuntimeErrorResponse(403, "Shared dispatch working directory is outside workspace root")
        return resolved

    def _resolve_subagent_cwd_for_payload(self, raw_path: str, payload: Dict[str, Any]) -> Path:
        """Resolve subagent cwd while preserving 1-arg `_resolve_subagent_cwd` monkeypatch compatibility.

        For shared dispatches (`_shared_dispatch=True`), strictly enforces symlink-resolved containment
        inside `self._workspace_root().resolve()` (403 on lexical or symlink escape).
        """
        cwd_path = self._resolve_subagent_cwd(raw_path)
        if bool(payload.get("_shared_dispatch")):
            ws_root = self._workspace_root().resolve()
            resolved = cwd_path.resolve()
            if resolved != ws_root and ws_root not in resolved.parents:
                raise RuntimeErrorResponse(403, "Shared dispatch working directory is outside workspace root")
            return resolved
        return cwd_path

    def _lookup_agy_persisted_cwd(self, sid: str) -> str:
        """Resolve real persisted cwd for an AGY session from live owners, ACP ledger, or .flops index."""
        if not sid:
            return ""
        manager = self._agy_sessions
        owner = manager.owners.get(sid) if manager is not None else None
        if owner is not None:
            c = str(getattr(owner, "cwd", "") or "").strip()
            if c:
                return c
        if manager is None:
            try:
                manager = self._agy_controller("", recover_only=True)
            except Exception:
                manager = None
        if manager is not None and getattr(manager, "ledger", None) is not None:
            try:
                row = manager.ledger.get("session:" + sid)
                if isinstance(row, dict):
                    c = str(row.get("cwd") or "").strip()
                    if c:
                        return c
            except Exception:
                pass
        try:
            flops_path = self._workspace_root() / ".flops" / "agy_sessions.jsonl"
            if flops_path.is_file():
                found = ""
                for line in flops_path.read_text(encoding="utf-8", errors="replace").splitlines()[-1000:]:
                    s = line.strip()
                    if not s:
                        continue
                    try:
                        entry = json.loads(s)
                    except (ValueError, TypeError):
                        continue
                    if isinstance(entry, dict) and str(entry.get("session_id") or "") == sid:
                        c = str(entry.get("cwd") or "").strip()
                        if c:
                            found = c
                if found:
                    return found
        except OSError:
            pass
        return ""

    def _workspace_skill_root_paths(self) -> List[Path]:
        root = self._workspace_root()
        return [
            (root / ".flops" / "skills").resolve(),
            (root / "skills").resolve(),
        ]

    def _is_path_under_any_workspace_skill_root(self, path: Path) -> bool:
        path = path.resolve()
        for sr in self._workspace_skill_root_paths():
            if path == sr or sr in path.parents:
                return True
        return False

    def exec_workspace_command(
        self,
        payload: Dict[str, Any],
        stream_sender: Optional[Any] = None,
        task_id: Optional[str] = None,
        meta_sender: Optional[Any] = None,
    ) -> Dict[str, Any]:
        command = str(payload.get("command") or "").strip()
        if not command:
            raise RuntimeErrorResponse(400, "command is required")
        cwd_input = str(payload.get("cwd") or "").strip()
        timeout_seconds = _executor_timeout_seconds(payload.get("timeout_seconds"))

        # use_wsl：仅 Windows 生效（Unix 本就原生）。新版 Flops 服务端经 `executor.command.wsl`
        # 能力协商后才会透传此字段；老版/无 WSL 的机器永远收不到或本地置 False。
        use_wsl = bool(payload.get("use_wsl") or payload.get("wsl")) and sys.platform == "win32"

        # env profile（conda_env / conda_prefix / venv）：仅在新版 Flops 服务端经过能力协商后才会透传；
        # 旧版服务端永远不会发来这些字段。校验失败直接结构化返回，便于聊天 UI 显示。
        env_profile_err = _validate_local_exec_env_profile(payload)
        if env_profile_err:
            return {
                "ok": False,
                "success": False,
                "error": env_profile_err,
                "blocked_reason": "invalid_env_profile",
                "command": command,
                "cwd": cwd_input.strip() or str(self._workspace_root()),
            }
        command = _apply_local_exec_env_profile_wrap(command, payload, use_wsl=use_wsl)

        # ── 后台模式：脱离父子关系跑，立刻返回，避免聊天卡死 ─────────────────
        if bool(payload.get("background")):
            cwd_path_bg = self._resolve_workspace_path(cwd_input)
            session_bg = self.store.load()
            user_id_bg = session_bg.user_id if session_bg else ""
            device_info_bg = self._device_info()
            # conversation_id / description 通过 _run_local_tool_task 注入到 payload 私字段
            conversation_id_bg = str(payload.get("_conversation_id") or "").strip()
            description_bg = str(payload.get("description") or "").strip()
            # 加密对话：server 随 run_tool 下发的 K_user-包裹密钥 blob（remote.py 注入私字段）。
            # 存进任务记录，task_finished 时由 registry 的 wire_provider 算 k_conv_wire 回传。
            k_conv_blob_bg = str(payload.get("_k_conv_blob") or "").strip()
            k_agent_blob_bg = str(payload.get("_k_agent_blob") or "").strip()
            # 共享执行端：别的账号的对话密钥（base64 K_conv），只进内存任务记录，见 bg_task_registry。
            via_user_shell_bg = False
            try:
                # 统一 launcher（Windows 原生 PowerShell / WSL / Unix 三平台同构）：与前台完全同一条
                # run_via_user_shell，只靠“不 wait”区分前后台。
                #   - Windows 原生: `pwsh -Login -File`（加载 profile → conda/PATH 可用）
                #   - WSL: `bash -lic` 跑在 Linux 侧 pty（script）里（~/.bashrc 完整加载 → conda/nvm/alias 可用）
                #   - Unix: `$SHELL -il` + PTY
                # 三者均叠加 CREATE_NO_WINDOW|CREATE_NEW_PROCESS_GROUP（Win）/ setsid（Unix）做进程组隔离，
                # 保住 0.1.9「core 不随窗口/信号被杀」语义，且 executor 全程持有 proc（不 DETACHED）。
                # 原 Windows+WSL 的独立 detached spawn 已退役（裸文件句柄丢 wsl.exe 输出、bash -lc 吃不到 hook）。
                # 唯一区别是“不 wait”：reader 线程边读边写日志（retain_output=False 不在内存攒输出、
                # join_timeout=None 读到进程真正退出），把 proc adopt 进 registry，由 watcher 收尾 + 发
                # task_finished。生命周期（stop 走 taskkill /F /T（Win）/ 进程组（Unix）/ GC / atexit）不变。
                tid_bg = (task_id or uuid.uuid4().hex).strip() or uuid.uuid4().hex
                log_path_bg = default_task_log_dir() / f"{tid_bg}.log"
                log_fp_bg = open(log_path_bg, "ab", buffering=0)

                def _bg_log_sink(text: str, _fp=log_fp_bg) -> None:
                    try:
                        _fp.write(text.encode("utf-8", "replace"))
                    except Exception:
                        pass

                proc_bg, reader_bg, _ = run_via_user_shell(
                    command,
                    str(cwd_path_bg),
                    env=origin_environment(dict(os.environ)),
                    stream_sender=_bg_log_sink,
                    stop_event=None,
                    retain_output=False,
                    use_wsl=use_wsl,
                    background=True,
                )
                reader_bg.start()
                via_user_shell_bg = True
                spawn_info = get_bg_task_registry().register(
                    task_id=tid_bg,
                    proc=proc_bg,
                    log_path=log_path_bg,
                    reader_thread=reader_bg,
                    log_fp=log_fp_bg,
                    command=command,
                    cwd=str(cwd_path_bg),
                    description=description_bg,
                    conversation_id=conversation_id_bg,
                    user_id=user_id_bg,
                    device_id=device_info_bg.get("device_id", ""),
                    k_conv_blob=k_conv_blob_bg,
                    k_agent_blob=k_agent_blob_bg,
                )
            except Exception as e:
                return {
                    "ok": False,
                    "success": False,
                    "error": f"spawn background task failed: {e}",
                    "command": command,
                    "cwd": str(cwd_path_bg),
                }
            return {
                "ok": True,
                "background": True,
                "task_id": spawn_info["task_id"],
                "pid": spawn_info["pid"],
                "log_path": spawn_info["log_path"],
                "description": spawn_info.get("description") or "",
                "command": command,
                "cwd": str(cwd_path_bg),
                "started_at": spawn_info["started_at"],
                "executor_via_user_shell": via_user_shell_bg,
            }

        # cmd.exe 拦截是 PowerShell 承载路径专用守卫；WSL 路径由 bash 执行，不适用，跳过。
        if not use_wsl and _windows_command_line_invokes_cmd_exe(command):
            return {
                "ok": False,
                "success": False,
                "error": (
                    "Windows 执行端禁止通过 cmd.exe（如 cmd /c、cmd /k）执行命令："
                    "本机实际由 PowerShell 脚本承载，cmd 式引号/转义与 PowerShell 规则冲突，曾导致路径解析错误等严重事故。"
                    "请改写为纯 PowerShell 语句（勿再包一层 cmd）；删除文件或目录请优先使用 local_delete 工具。"
                ),
                "blocked_reason": "windows_cmd_invocation_not_allowed",
                "policy_hint": (
                    "示例：用 `Remove-Item -LiteralPath 'D:\\path\\dir' -Recurse -Force` 代替 `cmd /c rmdir /s /q ...`；"
                    "路径用单引号 LiteralPath，避免在双引号里使用 `\\\"`。"
                ),
                "command": command,
                "cwd": cwd_input.strip() or str(self._workspace_root()),
            }

        try:
            argv = shlex.split(command)
        except ValueError as exc:
            raise RuntimeErrorResponse(400, f"Invalid command format: {exc}") from exc
        if not argv:
            raise RuntimeErrorResponse(400, "command is empty")
        executable = Path(argv[0]).name
        cwd_path = self._resolve_workspace_path(cwd_input)
        proc: Optional[subprocess.Popen] = None
        result_holder: Dict[str, str] = {}
        start_time = time.time()
        stop_reader = threading.Event()
        meta_stop = threading.Event()
        meta_thread: Optional[threading.Thread] = None

        def _emit_elapsed_meta() -> None:
            if not meta_sender:
                return
            try:
                meta_sender({"executor_elapsed_seconds": max(0, int(time.time() - start_time))})
            except Exception:
                pass

        def _meta_tick_loop() -> None:
            while not meta_stop.wait(1.0):
                _emit_elapsed_meta()

        sanitize_state: Optional[ExecStreamSanitizeState] = None
        stream_for_shell = stream_sender
        if stream_sender is not None:
            sanitize_state = ExecStreamSanitizeState()
            _raw_stream = stream_sender

            def _stream_for_shell(text: str) -> None:
                piece = sanitize_state.feed(text)
                if piece:
                    _raw_stream(piece)

            stream_for_shell = _stream_for_shell

        try:
            proc, reader_thread, result_holder = run_via_user_shell(
                command,
                str(cwd_path),
                env=origin_environment(dict(os.environ)),
                stream_sender=stream_for_shell,
                stop_event=stop_reader,
                use_wsl=use_wsl,
            )
            with self._active_process_lock:
                if task_id:
                    self._active_processes[task_id] = proc

            reader_thread.start()

            if meta_sender:
                meta_thread = threading.Thread(target=_meta_tick_loop, name="exec-elapsed-meta", daemon=True)
                meta_thread.start()

            while True:
                if task_id and task_id in self._cancelled_tool_task_ids:
                    stop_reader.set()
                    try:
                        proc.terminate()
                    except Exception:
                        pass
                    raise RuntimeErrorResponse(499, "Command cancelled by user")

                if (time.time() - start_time) > timeout_seconds:
                    stop_reader.set()
                    try:
                        proc.terminate()
                    except Exception:
                        pass
                    raise RuntimeErrorResponse(504, f"Command timed out after {timeout_seconds}s")

                if proc.poll() is not None:
                    break
                time.sleep(0.1)

            reader_thread.join(timeout=15)
            if sanitize_state is not None and stream_sender is not None:
                tail = sanitize_state.flush()
                if tail:
                    stream_sender(tail)
            stdout_str = strip_leading_pager_tui_full(result_holder.get("stdout", "") or "")
            stderr_str = strip_leading_pager_tui_full(result_holder.get("stderr", "") or "")
        except FileNotFoundError as exc:
            raise RuntimeErrorResponse(500, f"Command not found: {executable}") from exc
        except subprocess.TimeoutExpired as exc:
            raise RuntimeErrorResponse(504, f"Command timed out after {timeout_seconds}s") from exc
        finally:
            _emit_elapsed_meta()
            meta_stop.set()
            if meta_thread is not None:
                meta_thread.join(timeout=2.0)
            with self._active_process_lock:
                if task_id and task_id in self._active_processes:
                    del self._active_processes[task_id]
                if task_id:
                    self._cancelled_tool_task_ids.discard(task_id)

        elapsed_final = max(0, int(time.time() - start_time))
        return {
            "ok": True,
            "command": command,
            "argv": argv,
            "cwd": str(cwd_path),
            "executor_via_user_shell": True,
            "exit_code": int(proc.returncode if proc is not None and proc.returncode is not None else 1),
            "stdout": (stdout_str or "")[-12000:],
            "stderr": (stderr_str or "")[-12000:],
            "executor_timeout_seconds": int(timeout_seconds),
            "executor_elapsed_seconds": elapsed_final,
        }

    def _preflight_delete_stats(
        self, target: Path, meta_sender: Optional[Any] = None
    ) -> Dict[str, Any]:
        """删除前统计：体积、文件数等；超大目录在文件数上限处截断并标记 truncated。"""
        try:
            resolved = target.resolve()
        except OSError:
            resolved = target
        if resolved.is_file() or (resolved.is_symlink() and not resolved.is_dir()):
            try:
                sz = int(resolved.stat().st_size)
            except OSError:
                sz = 0
            return {
                "kind": "file",
                "path": str(resolved),
                "file_count": 1,
                "dir_count": 0,
                "total_bytes": sz,
                "truncated": False,
            }
        if not resolved.is_dir():
            return {
                "kind": "other",
                "path": str(resolved),
                "file_count": 0,
                "dir_count": 0,
                "total_bytes": 0,
                "truncated": False,
            }
        fc = 0
        dc = 0
        total = 0
        truncated = False
        for root, dirs, files in os.walk(resolved, topdown=True, followlinks=False):
            dc += len(dirs)
            for name in files:
                fp = Path(root) / name
                try:
                    total += int(fp.stat().st_size)
                except OSError:
                    pass
                fc += 1
                if meta_sender and fc % _DELETE_PREFLIGHT_META_EVERY_FILES == 0:
                    _safe_local_tool_meta_send(
                        meta_sender,
                        {
                            "executor_delete_phase": "preflight",
                            "executor_delete_status_zh": "信息收集中…",
                            "executor_delete_preflight_files_scanned": fc,
                        },
                    )
                if fc >= _DELETE_PREFLIGHT_MAX_FILES:
                    truncated = True
                    dirs[:] = []
                    break
            if truncated:
                break
        return {
            "kind": "directory",
            "path": str(resolved),
            "file_count": fc,
            "dir_count": dc,
            "total_bytes": total,
            "truncated": truncated,
            "max_files_scanned": _DELETE_PREFLIGHT_MAX_FILES,
        }

    def delete_workspace_path(
        self,
        payload: Dict[str, Any],
        stream_sender: Optional[Any] = None,
        task_id: Optional[str] = None,
        meta_sender: Optional[Any] = None,
    ) -> Dict[str, Any]:
        """删除工作区内文件或目录；首次调用仅做预检并触发云端复核，复核通过后带 __double_check_approved 再执行。"""
        _ = stream_sender, task_id
        path_input = str(payload.get("path") or payload.get("file_path") or "").strip()
        description = str(payload.get("description") or "").strip()
        double_check_approved = bool(payload.get("__double_check_approved"))

        if not path_input:
            raise RuntimeErrorResponse(400, "path or file_path is required")

        workspace_root = self._workspace_root()
        target = self._resolve_workspace_path(path_input).resolve()

        if not target.exists():
            return {
                "ok": False,
                "success": False,
                "error": "Path does not exist",
                "path": str(target),
            }

        wsr = workspace_root.resolve()
        if wsr == target:
            return {
                "ok": False,
                "success": False,
                "error": "Refusing to delete workspace root directory",
                "path": str(target),
            }

        if meta_sender and not double_check_approved:
            _safe_local_tool_meta_send(
                meta_sender,
                {
                    "executor_delete_phase": "preflight",
                    "executor_delete_status_zh": "信息收集中…",
                },
            )

        preflight = self._preflight_delete_stats(
            target, meta_sender=meta_sender if not double_check_approved else None
        )

        if not double_check_approved:
            return {
                "ok": False,
                "requires_double_check": True,
                "decision": "need_confirm_after_warning",
                "reason": (
                    "Deleting files or directories is irreversible; "
                    "a cloud safety review is required before execution."
                ),
                "advice": (
                    "Use local_delete for workspace removals instead of shell delete commands. "
                    "Review preflight_stats (size/file_count) against the user request."
                ),
                "command": f"local_delete: {target}",
                "delete_target": str(target),
                "description": description,
                "preflight_stats": preflight,
                "cwd": str(wsr),
                "matched_rules": [
                    {
                        "id": "local_delete_tool",
                        "label": "Workspace delete (local_delete)",
                        "pattern": "",
                        "risk": "high",
                    }
                ],
            }

        if meta_sender:
            _safe_local_tool_meta_send(
                meta_sender,
                {
                    "executor_delete_phase": "deleting",
                    "executor_delete_status_zh": "正在删除…",
                },
            )

        try:
            if target.is_dir():
                shutil.rmtree(target)
            else:
                target.unlink()
        except OSError as exc:
            return {"ok": False, "success": False, "error": str(exc), "path": str(target)}

        return {
            "ok": True,
            "success": True,
            "deleted": str(target),
            "preflight_stats": preflight,
            "message": "Deleted.",
        }

    def list_workspace_files(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        path_input = str(payload.get("path") or payload.get("file_path") or "").strip()
        max_depth = int(payload.get("max_depth") or 2)
        max_depth = max(0, min(max_depth, 6))

        base_path = self._resolve_workspace_path(path_input)
        if not base_path.exists():
            raise RuntimeErrorResponse(404, "Path does not exist")
        if not base_path.is_dir():
            raise RuntimeErrorResponse(400, "Path is not a directory")

        entries: List[Dict[str, Any]] = []
        base_depth = len(base_path.parts)
        for root, dirs, files in os.walk(base_path):
            current = Path(root)
            depth = len(current.parts) - base_depth
            if depth > max_depth:
                dirs[:] = []
                continue

            dirs[:] = [d for d in dirs if not d.startswith(".git")]
            for d in dirs:
                p = current / d
                entries.append(
                    {"path": str(p.relative_to(base_path)), "type": "dir", "depth": depth + 1}
                )
            for f in files:
                p = current / f
                entries.append(
                    {"path": str(p.relative_to(base_path)), "type": "file", "depth": depth + 1}
                )
            if len(entries) >= 1200:
                break

        return {"ok": True, "base_path": str(base_path), "entries": entries[:1200]}

    def search_workspace_files(
        self, payload: Dict[str, Any], task_id: Optional[str] = None
    ) -> Dict[str, Any]:
        """local_search_files：目录树全文检索，引擎与上限见 executor/tree_grep.py。

        payload.exclude_patterns（可选 list[str]）：gitignore 子集排除规则
        （精确目录名 / 名称 glob / 尾 / 目录限定 / 含 / 根锚定路径，语法见
        tree_grep.compile_exclude_rules）；缺省用 DEFAULT_SEARCH_EXCLUDE_DIRS +
        DEFAULT_SEARCH_EXCLUDE_PATTERNS 合并，显式传值（含空列表 = 全不排除）按传入的算。
        payload.exclude_dirs（legacy list[str]）：目录名精确剪枝；显式传了优先于 patterns。
        payload.include_patterns（可选 list[str]）：files to include，语法同
        exclude_patterns，语义对偶（命中 include 的文件才参与搜索，见
        tree_grep._include_matches）；缺省/空列表/全是不支持语法 = 不做 include 过滤。
        task_id 用于取消传播：注册 stop_event 到 _search_cancel_events，
        cancel_tool 到达时 cancel_search 置位，tree_grep 在检查点收束。
        """
        query = payload.get("query") or payload.get("pattern")
        if not isinstance(query, str) or not query.strip():
            raise RuntimeErrorResponse(400, "query is required")

        path_input = str(payload.get("path") or payload.get("file_path") or "").strip()
        base_path = self._resolve_workspace_path(path_input)
        if not base_path.exists():
            raise RuntimeErrorResponse(404, "Path does not exist")
        if not base_path.is_dir():
            raise RuntimeErrorResponse(400, "Path is not a directory")

        def _coerce_bool(raw: Any) -> bool:
            if isinstance(raw, bool):
                return raw
            if raw is None:
                return False
            return str(raw).strip().lower() in ("1", "true", "yes", "on")

        try:
            max_results = int(payload.get("max_results") or tree_grep.MAX_RESULTS_CAP)
        except (TypeError, ValueError):
            max_results = tree_grep.MAX_RESULTS_CAP

        # 排除规则：调用者显式传列表（含空列表）就按传入的算，缺省/非法类型用默认。
        # legacy exclude_dirs 显式传了优先于 exclude_patterns（旧调用方语义不变：纯目录名剪枝）。
        raw_exclude = payload.get("exclude_dirs")
        raw_patterns = payload.get("exclude_patterns")
        if isinstance(raw_exclude, list):
            exclude_rules = tree_grep.ExcludeRules(
                exact_dirs={str(d).strip() for d in raw_exclude if str(d).strip()}
            )
        elif isinstance(raw_patterns, list):
            exclude_rules = tree_grep.compile_exclude_rules(
                [str(p) for p in raw_patterns if str(p).strip()]
            )
        else:
            exclude_rules = _DEFAULT_EXCLUDE_RULES

        # include：空 ExcludeRules 会匹配不到任何文件，所以空列表/规则全被编译跳过
        # （** / ! 等不支持语法）时必须退成 None（不过滤），否则静默零结果。
        include_rules: Optional[tree_grep.ExcludeRules] = None
        raw_include = payload.get("include_patterns")
        if isinstance(raw_include, list):
            cleaned_include = [str(p) for p in raw_include if str(p).strip()]
            if cleaned_include:
                compiled = tree_grep.compile_exclude_rules(cleaned_include)
                if (
                    compiled.exact_dirs
                    or compiled.exact_files
                    or compiled.dir_glob_re is not None
                    or compiled.file_glob_re is not None
                    or compiled.path_rules
                ):
                    include_rules = compiled

        tid = str(task_id or "").strip()
        stop_event = threading.Event()
        if tid:
            with _search_cancel_lock:
                # cancel 先于开跑到达（线程池排队期被取消）：消费 pending，立即收束
                if _search_cancel_pending.pop(tid, "") is None:
                    stop_event.set()
                _search_cancel_events[tid] = stop_event
        try:
            # 非法正则等工具级失败由 grep_tree 返回 {"ok": False, "error"}，原样透传
            return tree_grep.grep_tree(
                base_path,
                query,
                is_regex=_coerce_bool(payload.get("is_regex")),
                case_sensitive=_coerce_bool(payload.get("case_sensitive")),
                max_results=max_results,
                exclude_rules=exclude_rules,
                include_rules=include_rules,
                stop_event=stop_event,
            )
        finally:
            if tid:
                with _search_cancel_lock:
                    _search_cancel_events.pop(tid, None)
                self._discard_f2u_task_id(tid)  # cancel_executor_tool_task 无差别 add，防累积

    def write_workspace_text(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        path_input = str(payload.get("path") or payload.get("file_path") or "").strip()
        if not path_input:
            raise RuntimeErrorResponse(400, "path or file_path is required")
        content = payload.get("content")
        if content is None:
            raise RuntimeErrorResponse(400, "content is required")
        if not isinstance(content, str):
            content = str(content)

        target_path = self._resolve_workspace_path(path_input)
        try:
            target_path.parent.mkdir(parents=True, exist_ok=True)
            target_path.write_text(content, encoding="utf-8")
        except Exception as exc:
            raise RuntimeErrorResponse(500, f"Failed to write file: {exc}") from exc

        return {"ok": True, "path": str(target_path), "message": "File written."}

    def edit_workspace_text(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        path_input = str(payload.get("path") or payload.get("file_path") or "").strip()
        if not path_input:
            raise RuntimeErrorResponse(400, "path or file_path is required")
        old_text = payload.get("old_string") or payload.get("oldText")
        if old_text is None:
            raise RuntimeErrorResponse(400, "old_string or oldText is required")
        if not isinstance(old_text, str):
            old_text = str(old_text)
        if "new_string" in payload:
            new_text = payload["new_string"]
        elif "newText" in payload:
            new_text = payload["newText"]
        else:
            raise RuntimeErrorResponse(400, "new_string or newText is required")
        if not isinstance(new_text, str):
            new_text = str(new_text)
        if new_text == old_text:
            raise RuntimeErrorResponse(
                400, "new_string is identical to old_string — nothing to change"
            )

        def _coerce_bool(raw: Any) -> bool:
            if isinstance(raw, bool):
                return raw
            if raw is None:
                return False
            return str(raw).strip().lower() in ("1", "true", "yes", "on")

        replace_all = _coerce_bool(payload.get("replace_all"))

        target_path = self._resolve_workspace_path(path_input)
        if not target_path.exists():
            raise RuntimeErrorResponse(404, "File does not exist")
        if not target_path.is_file():
            raise RuntimeErrorResponse(400, "Path is not a file")

        try:
            content = target_path.read_text(encoding="utf-8")
        except Exception as exc:
            raise RuntimeErrorResponse(500, f"Failed to read file: {exc}") from exc

        occurrences = content.count(old_text)
        if occurrences == 0:
            raise RuntimeErrorResponse(400, "old_string not found in file (exact match required)")
        # 唯一性守卫：非唯一且未显式 replace_all → 拒绝，避免静默替换错位置
        if occurrences > 1 and not replace_all:
            raise RuntimeErrorResponse(
                400,
                f"Found {occurrences} matches of old_string in the file, but replace_all is false. "
                f"To replace every occurrence set replace_all=true; to replace just one, add more "
                f"surrounding context so old_string uniquely identifies the target.",
            )

        if replace_all:
            new_content = content.replace(old_text, new_text)
            replaced_count = occurrences
        else:
            new_content = content.replace(old_text, new_text, 1)
            replaced_count = 1

        # 命中行号（1-based），给模型自验落点用
        match_lines: List[int] = []
        search_from = 0
        while True:
            idx = content.find(old_text, search_from)
            if idx < 0:
                break
            match_lines.append(content.count("\n", 0, idx) + 1)
            search_from = idx + max(len(old_text), 1)
            if not replace_all or len(match_lines) >= 50:
                break

        try:
            target_path.write_text(new_content, encoding="utf-8")
        except Exception as exc:
            raise RuntimeErrorResponse(500, f"Failed to write file: {exc}") from exc

        # 富返回：unified diff（截断）+ 命中行号 + 替换计数，给模型确切的成功反馈
        diff_lines = list(
            difflib.unified_diff(
                content.splitlines(),
                new_content.splitlines(),
                fromfile="before",
                tofile="after",
                lineterm="",
                n=3,
            )
        )
        diff_truncated = False
        if len(diff_lines) > 200:
            diff_lines = diff_lines[:200]
            diff_truncated = True
        diff_text = "\n".join(diff_lines)
        if len(diff_text) > 8000:
            diff_text = diff_text[:8000]
            diff_truncated = True

        plural = "s" if replaced_count != 1 else ""
        return {
            "ok": True,
            "path": str(target_path),
            "message": f"Edit applied ({replaced_count} replacement{plural}).",
            "replaced_count": replaced_count,
            "match_lines": match_lines,
            "diff": diff_text,
            "diff_truncated": diff_truncated,
        }

    def stat_workspace_file(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        """极轻的文件变更探测：只 stat + 读前 512 字节算 hash，不回传内容。
        供前端（如 Cocoder 编辑器）高频轮询「文件是否被外部改动」，比整读 local_read_file 省得多。
        返回 { ok, path, mtime, size_bytes, head_hash }。"""
        path_input = str(payload.get("path") or payload.get("file_path") or "").strip()
        if not path_input:
            raise RuntimeErrorResponse(400, "path or file_path is required")
        target_path = self._resolve_workspace_path(path_input)
        if not target_path.exists():
            raise RuntimeErrorResponse(404, "File does not exist")
        if not target_path.is_file():
            raise RuntimeErrorResponse(400, "Path is not a file")
        try:
            st = target_path.stat()
            with open(target_path, "rb") as fh:
                head = fh.read(512)
        except Exception as exc:
            raise RuntimeErrorResponse(500, f"Failed to stat file: {exc}") from exc
        # crc32：确定性、跨进程稳定（不受 PYTHONHASHSEED 影响），足够做「变没变」的启发式比对。
        head_hash = zlib.crc32(head) & 0xFFFFFFFF
        return {
            "ok": True,
            "path": str(target_path),
            "mtime": st.st_mtime,
            "size_bytes": st.st_size,
            "head_hash": head_hash,
        }

    def read_workspace_text(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        path_input = str(payload.get("path") or payload.get("file_path") or "").strip()
        if not path_input:
            raise RuntimeErrorResponse(400, "path or file_path is required")
        max_bytes = int(payload.get("max_bytes") or 200000)
        max_bytes = max(1000, min(max_bytes, 500000))
        offset_line = payload.get("offset")
        limit_line = payload.get("limit")
        if offset_line is not None:
            offset_line = int(offset_line) if isinstance(offset_line, (int, float)) else 1
            offset_line = max(1, offset_line)
        if limit_line is not None:
            limit_line = int(limit_line) if isinstance(limit_line, (int, float)) else 0
            limit_line = max(0, min(limit_line, 10000))

        target_path = self._resolve_workspace_path(path_input)
        if not target_path.exists():
            raise RuntimeErrorResponse(404, "File does not exist")
        if not target_path.is_file():
            raise RuntimeErrorResponse(400, "Path is not a file")

        # 图片扩展名:走 COS 上传 + isMeta user 注入路径,模型直接获得视觉输入。
        # 退化:Pillow 不可用时不做缩放,大图依赖 server 端 FILE_TO_URL_MAX_BYTES 兜底。
        #
        # for_agent_vision=False:UI 读路径(/api/cocoder/* 恒传 False)。人类在 Cocoder 里点一个
        # png 不该静默产生一个 COS 对象——那是给模型看图用的通道,不是给文件浏览用的。
        # 缺省 True 保持模型侧行为不变(老服务端不带这个字段)。
        for_agent_vision = payload.get("for_agent_vision")
        for_agent_vision = True if for_agent_vision is None else bool(for_agent_vision)
        if for_agent_vision and target_path.suffix.lower() in _AGENT_VISION_IMAGE_EXTS:
            return self._read_image_for_agent_vision(target_path)

        has_range = offset_line is not None or (limit_line is not None and limit_line > 0)
        try:
            total_bytes = target_path.stat().st_size
            if has_range:
                # 显式行区间：仍按 max_bytes 读头部再切行（区间读取不做头尾保留）
                head_text = run_summary.safe_read_text(target_path, max_bytes=max_bytes)
                lines = head_text.splitlines()
                # total_lines：文件能整段装进 max_bytes 时直接用；否则流式数全文
                total_lines = (
                    len(lines)
                    if total_bytes <= max_bytes
                    else run_summary.count_text_lines(target_path)
                )
                start = (offset_line - 1) if offset_line is not None else 0
                end = (start + limit_line) if limit_line and limit_line > 0 else len(lines)
                sliced = lines[start:end]
                content = "\n".join(sliced)
                start_line = start + 1
                returned_lines = len(sliced)
                truncated = total_bytes > max_bytes
                if end < len(lines):
                    content += (
                        f"\n\n[本次到第 {start + returned_lines} 行；全文共 {total_lines} 行，"
                        f"用 offset={end + 1} 继续读。]"
                    )
            else:
                # 整文件读取：超长时头尾各留一段、中间省略，避免只留开头误导（如日志进度）
                content, truncated, total_lines = run_summary.safe_read_text_head_tail(
                    target_path, max_bytes=max_bytes
                )
                start_line = 1
                returned_lines = (content.count("\n") + 1) if content else 0
        except Exception as exc:
            raise RuntimeErrorResponse(500, f"Failed to read file: {exc}") from exc

        return {
            "ok": True,
            "path": str(target_path),
            "content": content,
            "truncated": truncated,
            "total_lines": total_lines,
            "total_bytes": total_bytes,
            "start_line": start_line,
            "returned_lines": returned_lines,
        }

    def _maybe_resize_image_for_vision(
        self, src: Path
    ) -> Tuple[Path, Dict[str, Any], Optional[Path], Optional[str]]:
        """长边或字节超阈值时用 Pillow 缩到 2048 边、JPEG q=82,写工作区临时文件。

        返回 (用于上传的路径, 元数据, 需要 caller 删除的临时文件路径 or None, 坏图错误信息 or None)。
        · Pillow 不可用(ImportError)：返回原图路径 + error=None——不阻断,与历史行为一致；
        · 图片能解码但缩放/存盘出别的岔子：返回原图路径 + error=None——宽松回退传原图；
        · 图片**根本解不开**(UnidentifiedImageError / 截断 / 结构损坏)：返回 error=清晰可行动的报错,
          由 caller 直接 ok=False 报出——不再把坏字节静默上传、拖到视觉模型那头才炸出晦涩报错。
        """
        meta: Dict[str, Any] = {"resized": False}
        try:
            from PIL import Image  # type: ignore
            from PIL import UnidentifiedImageError  # type: ignore
        except ImportError:
            return src, meta, None, None

        # 前置校验:确认这确实是一张能被解码的图片。坏图(典型:PowerShell `>` 重定向把
        # adb screencap -p 的二进制当文本写坏)在这里快速失败,避免坏字节被静默上传、
        # 拖到视觉模型那头才炸出晦涩的「图片输入格式/解析错误」。.load() 触发真正解码,
        # 截断/结构损坏才会暴露(Image.open 是惰性的,只读文件头)。
        try:
            with Image.open(src) as _probe:
                _probe.load()
        except (UnidentifiedImageError, SyntaxError, OSError) as exc:
            return src, meta, None, self._diagnose_corrupt_image(src, exc)
        except Exception:
            # 超大图 DecompressionBomb 等非「坏图」异常:不判死,交给下面原有宽松路径处理。
            pass

        try:
            with Image.open(src) as img:
                orig_w, orig_h = img.size
                file_size = src.stat().st_size
                meta["original_width"] = orig_w
                meta["original_height"] = orig_h
                need_resize = (
                    max(orig_w, orig_h) > _AGENT_VISION_RESIZE_LONG_EDGE
                    or file_size > _AGENT_VISION_RESIZE_BYTES
                )
                if not need_resize:
                    meta["width"] = orig_w
                    meta["height"] = orig_h
                    return src, meta, None, None
                img2 = img.copy()

            img2.thumbnail(
                (_AGENT_VISION_RESIZE_LONG_EDGE, _AGENT_VISION_RESIZE_LONG_EDGE),
                Image.Resampling.LANCZOS,
            )
            # JPEG 不支持 alpha,带透明的统一展平到白底再存
            if img2.mode in ("RGBA", "LA"):
                bg = Image.new("RGB", img2.size, (255, 255, 255))
                bg.paste(img2, mask=img2.split()[-1])
                img2 = bg
            elif img2.mode == "P":
                img2 = img2.convert("RGBA")
                bg = Image.new("RGB", img2.size, (255, 255, 255))
                bg.paste(img2, mask=img2.split()[-1])
                img2 = bg
            elif img2.mode != "RGB":
                img2 = img2.convert("RGB")

            tmp_dir = self._workspace_root() / ".flops_tmp" / "vision"
            tmp_dir.mkdir(parents=True, exist_ok=True)
            tmp_path = tmp_dir / f"{uuid.uuid4().hex}.jpg"
            img2.save(
                tmp_path,
                "JPEG",
                quality=_AGENT_VISION_RESIZE_JPEG_QUALITY,
                optimize=True,
            )
            meta["resized"] = True
            meta["width"] = img2.size[0]
            meta["height"] = img2.size[1]
            return tmp_path, meta, tmp_path, None
        except Exception:
            # 图片本身能解码(已过上面的前置校验),只是缩放/存盘阶段出岔子:宽松回退传原图。
            return src, meta, None, None

    def _diagnose_corrupt_image(self, src: Path, exc: Exception) -> str:
        """给坏图拼一句清晰、可行动的报错:文件路径 + 实际字节头 hex + 识别出的损坏类型。

        重点识别 Windows PowerShell `>` 重定向毁二进制这一常见坑(UTF-16 BOM + CRLF 翻译 +
        控制台 DBCS 解码,三重不可逆损坏):字节头是 UTF-16 BOM 且解码后能看到图像格式特征
        (PNG/JPEG/GIF chunk 名)→ 点名成因与正确姿势;否则退回通用「不是有效图像文件」。
        """
        head = b""
        try:
            with open(src, "rb") as f:
                head = f.read(64)
        except OSError:
            pass
        head_hex = head[:12].hex(" ") if head else "(读不到)"
        base = (
            f"'{src}' 不是有效的图像文件,无法解码({type(exc).__name__})。"
            f"字节头: {head_hex}。"
        )
        # UTF-16 BOM(ff fe = LE / fe ff = BE):强烈提示文件被当文本处理过。
        if head[:2] in (b"\xff\xfe", b"\xfe\xff"):
            looks_like_image = False
            try:
                text = head.decode("utf-16", errors="ignore")
                looks_like_image = any(
                    sig in text for sig in ("PNG", "IHDR", "JFIF", "Exif", "GIF8")
                )
            except Exception:
                looks_like_image = False
            if looks_like_image:
                return (
                    base
                    + " 字节头是 UTF-16 BOM(ff fe)且内部残留 PNG/JPEG 特征——这是一张真图被"
                    "**当文本重新编码**毁掉了,典型成因是 Windows PowerShell 的 `>` 重定向"
                    "(如 `adb screencap -p > x.png`)会给二进制加 UTF-16 编码+CRLF 换行翻译,"
                    "破坏不可逆。正确姿势:在 cmd(非 PowerShell)下用 `adb exec-out screencap -p > x.png`,"
                    "或 `adb shell screencap -p /sdcard/x.png && adb pull /sdcard/x.png`,"
                    "或任何把输出按二进制写盘的方式。请重新生成这张图后再读。"
                )
            return (
                base
                + " 字节头是 UTF-16 BOM(ff fe),疑似二进制文件被当文本(UTF-16)重写过而损坏——"
                "常见于 Windows PowerShell `>` 重定向二进制输出。请用按二进制写盘的方式重新生成。"
            )
        return base + " 请确认它是完好的图片,或重新生成后再读。"

    def _read_image_for_agent_vision(
        self,
        target_path: Path,
        *,
        task_id: Optional[str] = None,
        upload_timeout_seconds: Optional[float] = None,
    ) -> Dict[str, Any]:
        """local_read_file 命中图片扩展时:Pillow 量尺寸+按需缩放→走 local_file_to_attachment_url 上传 COS。

        返回结构里 kind="image" 是服务端注入 isMeta user image_url 的判别 key。
        """
        eff_tid = str(task_id or "").strip() or None
        if eff_tid and hasattr(self, "_f2u_tool_cancelled") and self._f2u_tool_cancelled(eff_tid):
            return {
                "ok": False,
                "success": False,
                "cancelled": True,
                "error_code": "cancelled",
                "error": "Cancelled",
                "path": str(target_path),
            }
        try:
            original_bytes = int(target_path.stat().st_size)
        except OSError as exc:
            return {
                "ok": False,
                "success": False,
                "error": f"stat failed: {exc}",
                "path": str(target_path),
            }

        upload_path, meta, tmp_to_clean, corrupt_err = self._maybe_resize_image_for_vision(
            target_path
        )
        if corrupt_err:
            return {
                "ok": False,
                "success": False,
                "error": corrupt_err,
                "path": str(target_path),
            }
        try:
            upload_payload: Dict[str, Any] = {"path": str(upload_path), "folder": "agent-vision"}
            if upload_timeout_seconds is not None:
                upload_payload["timeout_seconds"] = float(upload_timeout_seconds)
            upload_result = self.local_file_to_attachment_url(
                upload_payload,
                task_id=eff_tid,
            )
        finally:
            if tmp_to_clean is not None:
                try:
                    tmp_to_clean.unlink(missing_ok=True)
                except OSError:
                    pass

        if not upload_result.get("ok"):
            err_msg = str(upload_result.get("error") or "image upload failed")
            is_cancelled = bool(upload_result.get("cancelled") or err_msg == "Cancelled")
            is_timeout = "timed out" in err_msg.lower() or "timeout" in err_msg.lower()
            out_err: Dict[str, Any] = {
                "ok": False,
                "success": False,
                "error": err_msg,
                "path": str(target_path),
            }
            if is_cancelled:
                out_err["cancelled"] = True
                out_err["error_code"] = "cancelled"
            elif is_timeout:
                out_err["error_code"] = "upload_timeout"
            return out_err

        return {
            "ok": True,
            "success": True,
            "kind": "image",
            "path": str(target_path),
            "filename": target_path.name,
            "url": upload_result.get("url"),
            "mime_type": upload_result.get("mime_type"),
            "original_bytes": original_bytes,
            "displayed_bytes": upload_result.get("size_bytes"),
            "width": meta.get("width"),
            "height": meta.get("height"),
            "resized": bool(meta.get("resized")),
            "original_width": meta.get("original_width"),
            "original_height": meta.get("original_height"),
            "hint": "图片已转 COS URL,服务端会在本轮工具结果后追加 isMeta user 的 image_url,下一轮你即可直接观察图像内容。",
        }

    def _upload_local_file(
        self,
        payload: Dict[str, Any],
        meta_sender: Optional[Any] = None,
        task_id: Optional[str] = None,
        conversation_id: Optional[str] = None,
        *,
        upload_route: str = "api/file_to_url",
        progress_route: str = "api/file_to_url/progress",
    ) -> Dict[str, Any]:
        """读取执行端本地文件，经 Flops 的某条上传路由送 COS，返回公网 HTTPS URL。

        目的地由 upload_route / progress_route 决定，其余（multipart 信封、256KB 分块流式发送、
        SSE 双通道进度、取消检测）与目的地无关，两个公开工具共用本实现：
          · local_file_to_attachment_url → api/file_to_url            （聊天附件桶 CHAT_FILES/）
          · local_file_to_preview_url    → api/cocoder_preview_upload （Cocoder 预览桶，7 天过期）
        单文件大小由服务端各自的 max_bytes 限制，执行端不做预检。
        """
        session = self.store.load()
        if not session:
            return {"ok": False, "success": False, "error": "Not logged in"}
        eff_task_id = str(task_id or "").strip() or None
        path_input = str(payload.get("path") or payload.get("file_path") or "").strip()
        if not path_input:
            return {"ok": False, "success": False, "error": "path or file_path is required"}
        folder = str(payload.get("folder") or "").strip()
        cid = str(conversation_id or payload.get("conversation_id") or "").strip()

        try:
            target_path = self._resolve_workspace_path(path_input)
        except RuntimeErrorResponse as exc:
            return {"ok": False, "success": False, "error": str(exc.detail)}
        if not target_path.exists():
            return {"ok": False, "success": False, "error": "File does not exist"}
        if not target_path.is_file():
            return {"ok": False, "success": False, "error": "Path is not a file"}

        tok = (session.access_token or "").strip()
        use_cos_progress_sse = bool(meta_sender and tok)
        progress = (
            _AttachmentTransferProgressEmitter(meta_sender, direction="upload")
            if meta_sender
            else None
        )
        try:
            total_sz = int(target_path.stat().st_size)
        except OSError as exc:
            return {"ok": False, "success": False, "error": f"stat failed: {exc}"}

        # 与后续 progress_id+SSE 双通道一致：进入流式上传前先声明 progress_mode，
        # 否则仅扁平 phase 时 dualUpload=false。流式后没有独立 reading 阶段，read/upload 合并到 uploading。
        if use_cos_progress_sse:
            _safe_local_tool_meta_send(
                meta_sender,
                {
                    "attachment_transfer": {
                        "direction": "upload",
                        "progress_mode": "dual",
                    }
                },
            )

        safe_name = _basename_for_upload(target_path.name)
        mime_guess, _enc = mimetypes.guess_type(safe_name)
        content_type = mime_guess or "application/octet-stream"

        boundary, prologue, epilogue, total_body_len = _multipart_envelope_for_file(
            filename=safe_name,
            content_type=content_type,
            folder=folder,
            file_size=total_sz,
            conversation_id=cid,
        )
        base = (session.server_base_url or "").strip().rstrip("/")
        if not base:
            return {"ok": False, "success": False, "error": "server_base_url is not configured"}
        url_api_base = urljoin(base + "/", (upload_route or "api/file_to_url").strip().lstrip("/"))
        # 仅非 SSE 路径下用「客户端 send 字节」按 multipart→file 比例合成 server_receive；
        # SSE 路径（use_cos_progress_sse）由服务端 Redis 写入的真实字节做权威源——若两条都在写
        # attachment_transfer.server_receive，TCP 缓冲态 vs 服务端实收会互相覆盖，进度条来回跳。
        if progress and total_body_len > 0 and not use_cos_progress_sse:
            progress.set_f2u_multipart_to_file(total_sz, total_body_len)
        headers = {
            "Content-Type": f"multipart/form-data; boundary={boundary}",
            "User-Agent": "FlopsExecutor/1.0",
        }
        if tok:
            headers["Authorization"] = f"Bearer {tok}"
        headers = origin_headers(headers)
        raw_upload_timeout = payload.get("timeout_seconds")
        if raw_upload_timeout is not None:
            try:
                upload_timeout = float(raw_upload_timeout)
            except (TypeError, ValueError):
                upload_timeout = 7200.0
            upload_timeout = max(0.5, min(upload_timeout, float(_TOOL_TIMEOUT_CAP_SEC)))
        else:
            upload_timeout = max(60.0, min(7200.0, float(_TOOL_TIMEOUT_CAP_SEC)))

        read_block = 256 * 1024

        def _build_chunks_iter(should_stop: Callable[[], bool]) -> Generator[bytes, None, None]:
            """边读边发：prologue → 文件分块（每 256KB） → epilogue。should_stop True 时直接 return（外层 helper 抛 _UploadCancelled）。"""
            yield prologue
            try:
                with target_path.open("rb") as f:
                    while True:
                        if should_stop():
                            return
                        chunk = f.read(read_block)
                        if not chunk:
                            break
                        yield chunk
            except OSError as exc:  # 内层 IO 异常向上传播，由 helper 关闭连接
                raise RuntimeError(f"Failed to read file: {exc}") from exc
            yield epilogue

        if use_cos_progress_sse:
            progress_id = str(uuid.uuid4())
            stop_event = threading.Event()
            post_result: Dict[str, Any] = {}
            post_exc: List[BaseException] = []

            def _do_post() -> None:
                try:
                    qparams = {"progress_id": progress_id}
                    # 「文件」字节数，与服务端 server_receive 一致；非整段 multipart body
                    if total_sz > 0:
                        qparams["expected_bytes"] = str(total_sz)
                    url_api = f"{url_api_base}?{urlencode(qparams)}"
                    # progress=None：见上方注释——SSE 路径下顶层 bytes_* 会被 chat card 当兜底,
                    # 与 SSE sr 抢标尺导致「先涨后掉」。
                    st, rb = _http_post_chunks_streaming(
                        url_api,
                        _build_chunks_iter(lambda: stop_event.is_set() or self._f2u_tool_cancelled(eff_task_id)),
                        total_body_len,
                        headers,
                        upload_timeout,
                        None,
                        upload_phase="uploading",
                        should_stop=lambda: stop_event.is_set() or self._f2u_tool_cancelled(eff_task_id),
                    )
                    post_result["status"] = int(st)
                    post_result["raw"] = rb
                except BaseException as e:
                    post_exc.append(e)
                finally:
                    stop_event.set()

            def _should_stop_f2u() -> bool:
                if stop_event.is_set():
                    return True
                return self._f2u_tool_cancelled(eff_task_id)

            # SSE 路径下不在本地 emitter 推 phase=uploading 的 bytes_done/bytes_total：
            # chat card pickSegServerRow 会在 SSE 首帧到达前把顶层 bytes_* 当成 server_receive 的兜底，
            # 表现为「客户端已发字节」按 multipart body 标尺先增长 → SSE 首帧 sr.bytes_total 出现后瞬间切到 sr 的 0/低值 →「先涨后掉」。
            # 进度全部交由 SSE（sr/cu）权威驱动；这里仅靠之前发送的 progress_mode=dual 已让 UI 进入双轨布局。
            t_sse = threading.Thread(
                target=_forward_f2u_cos_progress_sse,
                args=(base, progress_id, tok, meta_sender, _should_stop_f2u, progress_route),
                daemon=True,
            )
            t_post = threading.Thread(target=_do_post, daemon=True)
            t_sse.start()
            t_post.start()
            while t_post.is_alive():
                if self._f2u_tool_cancelled(eff_task_id):
                    stop_event.set()
                t_post.join(timeout=0.25)
            stop_event.set()
            t_sse.join(timeout=30.0)
            if self._f2u_tool_cancelled(eff_task_id):
                self._discard_f2u_task_id(eff_task_id)
                return {"ok": False, "success": False, "error": "Cancelled"}
            if post_exc:
                exc0 = post_exc[0]
                if isinstance(exc0, _UploadCancelled):
                    self._discard_f2u_task_id(eff_task_id)
                    return {"ok": False, "success": False, "error": "Cancelled"}
                return {"ok": False, "success": False, "error": f"Upload failed: {exc0}"}
            status = int(post_result.get("status") or 0)
            raw_b = post_result.get("raw") or b""
            raw = raw_b.decode("utf-8", errors="replace") if isinstance(raw_b, (bytes, bytearray)) else str(raw_b)
        else:
            if progress:
                progress.emit(phase="uploading", bytes_done=0, bytes_total=total_body_len, force=True)
            try:
                status, raw_b = _http_post_chunks_streaming(
                    url_api_base,
                    _build_chunks_iter(lambda: self._f2u_tool_cancelled(eff_task_id)),
                    total_body_len,
                    headers,
                    upload_timeout,
                    progress,
                    upload_phase="uploading",
                    should_stop=lambda: self._f2u_tool_cancelled(eff_task_id),
                )
                raw = raw_b.decode("utf-8", errors="replace")
            except _UploadCancelled:
                self._discard_f2u_task_id(eff_task_id)
                return {"ok": False, "success": False, "error": "Cancelled"}
            except Exception as exc:
                return {"ok": False, "success": False, "error": f"Upload failed: {exc}"}

        if status != 200:
            return {
                "ok": False,
                "success": False,
                "error": f"Upload failed HTTP {status}: {raw[:2000] if raw else ''}",
            }
        if progress:
            progress.emit(phase="done", bytes_done=total_body_len, bytes_total=total_body_len, force=True)

        try:
            parsed = json.loads(raw) if raw.strip() else {}
        except json.JSONDecodeError:
            return {"ok": False, "success": False, "error": "Invalid JSON from file_to_url"}
        out_url = str(parsed.get("url") or "").strip()
        if not out_url:
            return {"ok": False, "success": False, "error": "file_to_url returned no url"}

        self._discard_f2u_task_id(eff_task_id)
        fb = int(total_sz)
        # 最终 tool_result / 会话落库仅有执行端 return 体；stream_meta 的进度在 chunk 里，不合并进 persist 的 content。
        # 此处写入与 SSE 结束时一致的双通道快照，便于排查与展示「完整上传」态。
        return {
            "ok": True,
            "success": True,
            "url": out_url,
            "filename": safe_name,
            "mime_type": content_type,
            "size_bytes": fb,
            "path": str(target_path),
            "attachment_transfer": {
                "direction": "upload",
                "progress_mode": "dual",
                "server_receive": {
                    "bytes_done": fb,
                    "bytes_total": fb,
                    "done": True,
                },
                "cos_upload": {
                    "bytes_done": fb,
                    "bytes_total": fb,
                    "done": True,
                },
            },
        }

    def local_file_to_attachment_url(
        self,
        payload: Dict[str, Any],
        meta_sender: Optional[Any] = None,
        task_id: Optional[str] = None,
        conversation_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        """本地文件 → 聊天附件 COS URL（CHAT_FILES/，永久保留）。模型侧附件通道，行为不变。"""
        return self._upload_local_file(
            payload,
            meta_sender=meta_sender,
            task_id=task_id,
            conversation_id=conversation_id,
            upload_route="api/file_to_url",
            progress_route="api/file_to_url/progress",
        )

    def local_file_to_preview_url(
        self,
        payload: Dict[str, Any],
        meta_sender: Optional[Any] = None,
        task_id: Optional[str] = None,
        conversation_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        """本地文件 → Cocoder 预览 COS URL（独立桶 COCODER_PREVIEW/，7 天生命周期）。

        与附件通道刻意分家：人类在 Cocoder 里浏览一个本地文件，产物不该混进聊天附件体系
        （那里没有任何清理，对象永久保留）。

        扩展名白名单是这条通道的安全边界——它是「按路径把执行端本地文件推到公网可读 URL」的
        能力，只有确定要在浏览器里内联渲染的媒体类型才允许。.env / .pem / 源码等一律不在表内，
        走文本读取路径，永远不会被上传。
        """
        path_input = str(payload.get("path") or payload.get("file_path") or "").strip()
        if not path_input:
            return {"ok": False, "success": False, "error": "path or file_path is required"}
        ext = Path(path_input).suffix.lower()
        if ext not in _COCODER_PREVIEW_EXTS:
            return {
                "ok": False,
                "success": False,
                "error": (
                    f"扩展名 {ext or '(无)'} 不在预览白名单内，不允许上传预览。"
                    f"支持：{', '.join(sorted(_COCODER_PREVIEW_EXTS))}"
                ),
            }
        merged = dict(payload)
        merged.setdefault("folder", "cocoder")
        return self._upload_local_file(
            merged,
            meta_sender=meta_sender,
            task_id=task_id,
            conversation_id=conversation_id,
            upload_route="api/cocoder_preview_upload",
            progress_route="api/cocoder_preview_upload/progress",
        )

    def local_url_to_workspace_file(
        self, payload: Dict[str, Any], meta_sender: Optional[Any] = None
    ) -> Dict[str, Any]:
        """从腾讯云 COS HTTPS URL 下载文件，写入工作区（或允许时工作区外）目标目录。"""
        raw_url = str(payload.get("url") or "").strip()
        if not raw_url:
            return {"ok": False, "success": False, "error": "url is required"}
        if not _is_allowed_tencent_cos_https_url(raw_url):
            return {
                "ok": False,
                "success": False,
                "error": "Only https URLs on *.myqcloud.com (Tencent COS) are allowed",
            }

        dest_input = str(payload.get("directory") or payload.get("dest_dir") or "").strip()
        if not dest_input:
            return {"ok": False, "success": False, "error": "directory or dest_dir is required"}
        filename_opt = str(payload.get("filename") or "").strip()

        try:
            dest_dir = self._resolve_workspace_path(dest_input)
        except RuntimeErrorResponse as exc:
            return {"ok": False, "success": False, "error": str(exc.detail)}

        timeout_sec = int(payload.get("timeout_seconds") or 120)
        timeout_sec = max(10, min(timeout_sec, _TOOL_TIMEOUT_CAP_SEC))
        progress = _AttachmentTransferProgressEmitter(meta_sender, direction="download") if meta_sender else None

        req0 = Request(raw_url, headers={"User-Agent": "FlopsExecutor/1.0"}, method="GET")
        # COS 下载显式直连，与 shared.http 的网络策略一致。macOS 的 urllib 即使没有
        # *_proxy 环境变量也会读取系统代理，代理主机解析失败会伪装成下载 URL 的 DNS 错误。
        from ..tls import build_https_handler

        opener = build_opener(ProxyHandler({}), build_https_handler())
        try:
            with opener.open(req0, timeout=timeout_sec) as resp:
                final_url = (resp.geturl() or "").strip() or raw_url
                if not _is_allowed_tencent_cos_https_url(final_url):
                    return {
                        "ok": False,
                        "success": False,
                        "error": "Redirect led to a non-allowed URL",
                    }
                cl_raw = resp.headers.get("Content-Length")
                bytes_total: Optional[int] = None
                if cl_raw:
                    try:
                        bytes_total = int(cl_raw)
                    except ValueError:
                        bytes_total = None
                if progress:
                    progress.emit(phase="downloading", bytes_done=0, bytes_total=bytes_total, force=True)
                out_name = filename_opt
                if not out_name:
                    out_name = _filename_from_content_disposition(
                        str(resp.headers.get("Content-Disposition") or "")
                    )
                if not out_name:
                    path_seg = (urlparse(final_url).path or "").rstrip("/").split("/")[-1]
                    out_name = _basename_for_upload(path_seg) if path_seg else "download.bin"
                out_name = _basename_for_upload(out_name)

                dest_dir.mkdir(parents=True, exist_ok=True)
                out_path = dest_dir / out_name
                if not _resolved_path_is_under_dir(out_path, dest_dir):
                    return {"ok": False, "success": False, "error": "Refusing to write outside target directory"}

                block = 256 * 1024
                total = 0
                try:
                    with out_path.open("wb") as f:
                        while True:
                            chunk = resp.read(block)
                            if not chunk:
                                break
                            f.write(chunk)
                            total += len(chunk)
                            if progress:
                                progress.emit(
                                    phase="downloading",
                                    bytes_done=total,
                                    bytes_total=bytes_total,
                                )
                except OSError as exc:
                    try:
                        if out_path.exists():
                            out_path.unlink()
                    except OSError:
                        pass
                    return {"ok": False, "success": False, "error": f"Failed to write file: {exc}"}
                if progress:
                    progress.emit(
                        phase="done",
                        bytes_done=total,
                        bytes_total=bytes_total if bytes_total is not None else total,
                        force=True,
                    )
        except HTTPError as exc:
            detail = exc.read().decode("utf-8", errors="replace") if exc.fp else ""
            return {
                "ok": False,
                "success": False,
                "error": f"Download failed HTTP {exc.code}: {detail or exc.reason}",
            }
        except URLError as exc:
            return {"ok": False, "success": False, "error": f"Download failed: {exc.reason}"}
        except Exception as exc:
            return {"ok": False, "success": False, "error": f"Download failed: {exc}"}

        return {
            "ok": True,
            "success": True,
            "path": str(out_path),
            "url": final_url,
            "size_bytes": total,
        }

    def install_skill_from_flops_artifact(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        """Flops 内部：从服务端临时 URL 下载技能 zip，解压到 .flops/skills/ 或兼容路径 skills/（特化能力）。"""
        url = str(payload.get("download_url") or "").strip()
        if not url:
            raise RuntimeErrorResponse(400, "download_url is required")
        extract_rel = str(payload.get("extract_to_relative") or "").strip()
        if not extract_rel:
            raise RuntimeErrorResponse(400, "extract_to_relative is required")
        overwrite = bool(payload.get("overwrite"))
        slug = str(payload.get("slug") or "").strip()
        installed_version = str(payload.get("installed_version") or "").strip()
        timeout_sec = _executor_timeout_seconds(payload.get("timeout_seconds"))

        dest_dir = self._resolve_workspace_path(extract_rel)
        if not self._is_path_under_any_workspace_skill_root(dest_dir):
            raise RuntimeErrorResponse(
                400,
                "Skill install target must be under workspace .flops/skills/ or skills/ (specialized skill install only).",
            )

        if dest_dir.exists():
            if not overwrite:
                return {
                    "ok": False,
                    "error": f"Target directory already exists: {extract_rel}. Pass overwrite=true to replace.",
                    "path": str(dest_dir),
                }
            try:
                shutil.rmtree(dest_dir)
            except Exception as exc:
                raise RuntimeErrorResponse(500, f"Failed to remove existing directory: {exc}") from exc

        req = Request(url, headers={"User-Agent": "FlopsExecutor/1.0"})
        try:
            with open_business(req, timeout=timeout_sec) as resp:
                data = resp.read()
        except HTTPError as exc:
            return {"ok": False, "error": f"Download failed HTTP {exc.code}: {exc.reason}"}
        except URLError as exc:
            return {"ok": False, "error": f"Download failed: {exc.reason}"}
        except Exception as exc:
            return {"ok": False, "error": f"Download failed: {exc}"}

        if len(data) > _SKILL_ZIP_MAX_BYTES:
            return {"ok": False, "error": f"Downloaded payload exceeds max allowed size ({_SKILL_ZIP_MAX_BYTES} bytes)"}

        try:
            n = _safe_unzip_bytes_to_dir(data, dest_dir)
        except RuntimeErrorResponse:
            raise
        except Exception as exc:
            return {"ok": False, "error": f"Failed to extract zip: {exc}"}

        # 缺省剥离一层（与 GitHub archive、多数 registry zip 一致）；显式 false 可关闭
        _raw_strip = payload.get("strip_single_archive_root")
        _do_strip = True if _raw_strip is None else bool(_raw_strip)
        if _do_strip:
            self._hoist_github_archive_single_root(dest_dir)
            self._remove_skill_zip_noise_entries(dest_dir)
            if not (dest_dir / "SKILL.md").is_file():
                return {
                    "ok": False,
                    "error": "No SKILL.md at skill root after GitHub extract. Ensure the repository has SKILL.md at its root (standard Agent Skills layout).",
                }

        written_src: Optional[Dict[str, Any]] = None
        base_rec = payload.get("skill_source_record")
        if isinstance(base_rec, dict):
            merged_rec = dict(base_rec)
            if installed_version:
                merged_rec["installed_version"] = installed_version
            san = sanitize_skill_source_record(merged_rec)
            if san:
                san = dict(san)
                san["installed_at"] = datetime.now(timezone.utc).isoformat()
                if installed_version:
                    san["installed_version"] = installed_version
                try:
                    (dest_dir / FLOPS_SKILL_SOURCE_FILENAME).write_text(
                        json.dumps(san, ensure_ascii=False, indent=2) + "\n",
                        encoding="utf-8",
                    )
                    written_src = san
                except OSError:
                    written_src = None

        out: Dict[str, Any] = {
            "ok": True,
            "extract_to_relative": extract_rel,
            "extract_to": str(dest_dir),
            "files_written": n,
            "slug": slug,
            "installed_version": installed_version,
        }
        if written_src:
            out["skill_source"] = written_src
        return out

    def _remove_skill_zip_noise_entries(self, dest: Path) -> None:
        """删除 __MACOSX、.DS_Store 等，避免占用目录列表或干扰浏览。"""
        dest = dest.resolve()
        for p in list(dest.iterdir()):
            if not _is_skill_zip_noise_path(p):
                continue
            try:
                if p.is_dir():
                    shutil.rmtree(p, ignore_errors=True)
                else:
                    p.unlink(missing_ok=True)
            except OSError:
                pass

    def _hoist_github_archive_single_root(self, dest: Path, *, max_steps: int = 8) -> None:
        """
        将 zip 内单层根目录（如 `repo-main/`）提升到 dest 根下；若仍缺 SKILL.md 且仅有一个子目录则继续提升（多层嵌套）。
        忽略 __MACOSX、.DS_Store 等，避免「两个顶层项」导致无法 hoist。
        """
        dest = dest.resolve()
        for _ in range(max_steps):
            if (dest / "SKILL.md").is_file():
                return
            subs = [p for p in dest.iterdir() if not _is_skill_zip_noise_path(p)]
            if len(subs) != 1 or not subs[0].is_dir():
                return
            sub = subs[0]
            for item in sub.iterdir():
                shutil.move(str(item), str(dest / item.name))
            try:
                sub.rmdir()
            except OSError:
                pass

    def _set_workspace_skills_sync_trigger(self, fn: Optional[Callable[[], None]]) -> None:
        lock = getattr(self, "_workspace_skills_sync_lock", None)
        if lock is None:
            self._workspace_skills_sync_fn = fn
            return
        with lock:
            self._workspace_skills_sync_fn = fn

    def sync_workspace_skills_now(self) -> Dict[str, Any]:
        """主动触发一次 WS update_workspace_skills 上报，消除本机删改后最长 60s 的列表滞后。"""
        lock = getattr(self, "_workspace_skills_sync_lock", None)
        if lock is not None:
            with lock:
                fn = getattr(self, "_workspace_skills_sync_fn", None)
        else:
            fn = getattr(self, "_workspace_skills_sync_fn", None)
        if not callable(fn):
            return {"ok": True, "synced": False}
        try:
            fn()
            return {"ok": True, "synced": True}
        except Exception as exc:
            return {"ok": True, "synced": False, "warning": str(exc)}

    def _resolve_skill_package_dir_for_uninstall(
        self, skill_slug: str, skill_md_relative: str
    ) -> Tuple[Optional[Path], Optional[str]]:
        """定位要删除的一级技能包目录（.flops/skills/<slug> 或 skills/<slug>，含 SKILL.md），并做严格路径与软链校验。

        安全边界：
        - 绝不接受绝对路径、`~`、盘符、空字节、`..` 或多级子目录；
        - 仅允许 `.flops/skills/<slug>` 或 `skills/<slug>` 下的直接一级目录，禁止删除技能根目录本身；
        - 在 `resolve()` 之前先检查 `os.path.islink()`，严禁跟随软链接删除目标目录；
        - 校验目标目录存在且包含一级 `SKILL.md` 文件；
        - 若同时传入 `skill_slug` 与 `skill_md_relative`，要求两者指向同一 slug。
        """
        slug_raw = str(skill_slug or "").strip()
        rel_raw = str(skill_md_relative or "").strip()
        if "\x00" in slug_raw or "\x00" in rel_raw:
            return None, "Invalid null byte in skill identifier"

        def _is_valid_slug_segment(seg: str) -> bool:
            if not seg or seg in (".", "..") or seg.startswith("."):
                return False
            if "/" in seg or "\\" in seg or "\x00" in seg or ":" in seg:
                return False
            return True

        wr = self._workspace_root().resolve()
        roots = self._workspace_skill_root_paths()

        def _validate_root_and_entry(root_rel: str, target_slug: str) -> Tuple[Optional[Path], Optional[str]]:
            if not _is_valid_slug_segment(target_slug):
                return None, f"Invalid skill slug: {target_slug!r}"
            # 校验技能根目录本身不是软链接（禁止跟随链接跨目录误删）
            root_parts = root_rel.split("/")
            cur = wr
            for rp in root_parts:
                cur = cur / rp
                if os.path.islink(cur):
                    return None, "Refusing to remove skill through symlinked skill root directory"
            skill_root_raw = wr.joinpath(*root_parts)
            skill_root_resolved = skill_root_raw.resolve()
            if skill_root_resolved != wr and wr not in skill_root_resolved.parents:
                return None, "Skill root is outside workspace"
            if skill_root_resolved not in roots:
                return None, "Skill root is not an allowed workspace skill root"

            raw_skill_dir = skill_root_raw / target_slug
            if os.path.islink(raw_skill_dir):
                return None, "Refusing to remove symlinked skill directory; please remove the symlink manually"
            if not raw_skill_dir.exists():
                return None, "Skill directory does not exist"
            if not raw_skill_dir.is_dir():
                return None, "Skill path is not a directory"

            skill_md = raw_skill_dir / "SKILL.md"
            if not skill_md.is_file():
                return None, "Refusing to remove directory without SKILL.md"

            skill_resolved = raw_skill_dir.resolve()
            if skill_resolved == wr or skill_resolved in roots:
                return None, "Refusing to remove skill root directory itself"
            if skill_resolved.parent != skill_root_resolved:
                return None, "Skill directory must be a direct child of .flops/skills/ or skills/"
            try:
                rel_skill = str(skill_resolved.relative_to(wr)).replace("\\", "/")
            except ValueError:
                return None, "Skill path is outside workspace"
            if not is_allowed_skill_directory_relative(rel_skill):
                return None, "Skill path is not under .flops/skills/ or skills/"
            try:
                rel_to_root = skill_resolved.relative_to(skill_root_resolved)
            except ValueError:
                return None, "Skill directory is not under workspace skill roots"
            if len(rel_to_root.parts) != 1:
                return None, "Skill directory must be a direct 1-level child under skill root"
            return skill_resolved, None

        if rel_raw:
            rel_norm = rel_raw.replace("\\", "/")
            if rel_norm.startswith("/") or rel_norm.startswith("~") or re.match(r"^[A-Za-z]:", rel_norm):
                return None, "Absolute or home-relative skill path is not allowed"
            parts = [p for p in rel_norm.split("/") if p != ""]
            if not parts or any(p in (".", "..") for p in parts):
                return None, "Invalid relative skill path"
            if parts[-1].lower() == "skill.md":
                dir_parts = parts[:-1]
            else:
                dir_parts = parts
            if len(dir_parts) == 3 and dir_parts[0] == ".flops" and dir_parts[1] == "skills":
                root_rel = ".flops/skills"
                target_slug = dir_parts[2]
            elif len(dir_parts) == 2 and dir_parts[0] == "skills":
                root_rel = "skills"
                target_slug = dir_parts[1]
            else:
                return None, "Skill path must be a 1-level directory under .flops/skills/<slug> or skills/<slug>"
            if slug_raw and slug_raw != target_slug:
                return None, "skill_slug does not match skill_md_relative"
            return _validate_root_and_entry(root_rel, target_slug)

        if slug_raw:
            if not _is_valid_slug_segment(slug_raw):
                return None, f"Invalid skill slug: {slug_raw!r}"
            first_err: Optional[str] = None
            for root_rel in (".flops/skills", "skills"):
                cand_raw = wr.joinpath(*root_rel.split("/")) / slug_raw
                if os.path.lexists(cand_raw):
                    return _validate_root_and_entry(root_rel, slug_raw)
            c0, c1 = default_skill_directory_candidates(slug_raw)
            return (
                None,
                first_err or f"No SKILL.md found for skill_slug {slug_raw!r} (tried {c0}/ and {c1}/).",
            )

        return None, "skill_slug or skill_md_relative is required"

    def resolve_skill_for_local_uninstall(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        """校验并解析本机待删除技能目录（只校验不删除，供 Electron 主进程安全移入系统废纸篓）。"""
        skill_dir, err = self._resolve_skill_package_dir_for_uninstall(
            str(payload.get("skill_slug") or payload.get("slug") or ""),
            str(payload.get("skill_md_relative") or ""),
        )
        if err or skill_dir is None:
            return {"ok": False, "error": err or "Invalid skill target"}
        root = self._workspace_root().resolve()
        try:
            rel_removed = str(skill_dir.relative_to(root)).replace("\\", "/")
        except ValueError:
            return {"ok": False, "error": "Skill path is outside workspace"}
        slug_out = str(payload.get("skill_slug") or payload.get("slug") or "").strip() or skill_dir.name
        return {
            "ok": True,
            "skill_dir_abs": str(skill_dir),
            "skill_root_abs": str(skill_dir.parent),
            "workspace_root": str(root),
            "removed_relative": rel_removed,
            "skill_slug": slug_out,
        }

    def uninstall_skill_from_flops_workspace(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        """删除工作区内一级技能包目录（.flops/skills/<slug> 或 skills/<slug>）。"""
        skill_dir, err = self._resolve_skill_package_dir_for_uninstall(
            str(payload.get("skill_slug") or payload.get("slug") or ""),
            str(payload.get("skill_md_relative") or ""),
        )
        if err or skill_dir is None:
            return {"ok": False, "error": err or "Invalid skill target"}
        if os.path.islink(skill_dir):
            return {"ok": False, "error": "Refusing to remove symlinked skill directory; please remove the symlink manually"}
        if not skill_dir.is_dir():
            return {"ok": False, "error": "Skill directory does not exist or is not a folder"}
        root = self._workspace_root().resolve()
        try:
            rel_removed = str(skill_dir.relative_to(root)).replace("\\", "/")
        except ValueError:
            rel_removed = ""
        slug_out = str(payload.get("skill_slug") or payload.get("slug") or "").strip() or skill_dir.name
        try:
            shutil.rmtree(skill_dir)
        except OSError as exc:
            return {"ok": False, "error": f"Failed to remove skill directory: {exc}"}
        sync_res = self.sync_workspace_skills_now()
        return {
            "ok": True,
            "removed_relative": rel_removed,
            "skill_slug": slug_out,
            "synced": bool(sync_res.get("synced")),
        }

    def prepare_skill_invoke_for_flops(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        """
        Flops 内部：读取已安装技能的 SKILL.md，解析 frontmatter 中的 flops_open_tool_packages，
        返回正文供服务端注入；路径须在 .flops/skills/ 或兼容路径 skills/ 下。未指定路径时优先 .flops/skills/{slug}。
        """
        raw_slug = None
        for _k in ("skill_slug", "slug", "package_slug", "skill_name", "skill"):
            _v = payload.get(_k)
            if _v is None or isinstance(_v, (list, dict)):
                continue
            if isinstance(_v, str) and not _v.strip():
                continue
            raw_slug = _v
            break
        slug = str(raw_slug or "").strip()
        if not slug or len(slug) > 160:
            return {"ok": False, "error": "skill_slug is required"}
        if any(ch in slug for ch in ["/", "\\"]) or ".." in slug:
            return {"ok": False, "error": "Invalid skill_slug"}
        if not re.fullmatch(r"[A-Za-z0-9._-]+", slug):
            return {"ok": False, "error": "Invalid skill_slug characters"}

        rel_raw = str(payload.get("skills_relative_path") or "").strip()
        skill_dir: Optional[Path] = None
        if rel_raw:
            extract_rel = rel_raw.replace("\\", "/").strip("/")
            if not is_allowed_skill_directory_relative(extract_rel):
                return {
                    "ok": False,
                    "error": "skills_relative_path must be under .flops/skills/ or skills/ and must not contain '..'",
                }
            skill_dir = self._resolve_workspace_path(extract_rel)
        else:
            extract_rel = ""
            for cand in default_skill_directory_candidates(slug):
                d = self._resolve_workspace_path(cand)
                if (d / "SKILL.md").is_file():
                    extract_rel = cand
                    skill_dir = d
                    break
            if not extract_rel or skill_dir is None:
                c0, c1 = default_skill_directory_candidates(slug)
                return {
                    "ok": False,
                    "error": f"SKILL.md not found at {c0}/SKILL.md or {c1}/SKILL.md",
                }

        if not self._is_path_under_any_workspace_skill_root(skill_dir):
            return {"ok": False, "error": "Skill path must be under workspace .flops/skills/ or skills/"}

        skill_md = skill_dir / "SKILL.md"
        if not skill_md.is_file():
            return {"ok": False, "error": f"SKILL.md not found at {extract_rel}/SKILL.md"}

        try:
            raw = skill_md.read_text(encoding="utf-8", errors="replace")
        except OSError as exc:
            return {"ok": False, "error": f"Failed to read SKILL.md: {exc}"}

        meta, body = parse_skill_md_frontmatter(raw)
        packages = normalize_skill_tool_package_paths(meta.get("flops_open_tool_packages") or [])
        _max_body = _skill_invoke_max_body_chars()
        if len(body) > _max_body:
            return {
                "ok": False,
                "error": f"SKILL.md body too large (max {_max_body} chars)",
            }

        skill_dir_str = str(skill_dir)
        if os.name == "nt":
            skill_dir_str = skill_dir_str.replace("\\", "/")
        try:
            top_level = sorted(os.listdir(skill_dir))
        except OSError:
            top_level = []
        ws_root = str(self._workspace_root() or "")
        if os.name == "nt":
            ws_root = ws_root.replace("\\", "/")
        skill_root_rel = str(extract_rel).replace("\\", "/").strip("/")
        visibility = build_flops_skill_invoke_visibility_preamble(
            skill_root_abs=skill_dir_str,
            skill_root_rel=skill_root_rel,
            workspace_root=ws_root,
            open_tool_packages=packages,
            top_level_entries=top_level,
        )
        full_body = visibility + body

        return {
            "ok": True,
            "skill_slug": slug,
            "skill_md_relative": f"{extract_rel}/SKILL.md",
            "extract_to_relative": extract_rel,
            "open_tool_packages": packages,
            "body": full_body,
            "body_char_count": len(full_body),
        }

    def detect_project_run_summary(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        project_path_input = str(payload.get("project_path") or "").strip()
        if not project_path_input:
            raise RuntimeErrorResponse(400, "project_path is required")
        project_path = self._resolve_workspace_path(project_path_input)
        if not project_path.exists() or not project_path.is_dir():
            raise RuntimeErrorResponse(404, "project_path does not exist or is not directory")

        summary = run_summary.build_run_summary(project_path)
        return {"ok": True, "project_path": str(project_path), "run_summary": summary}

    # ── CLI 子 agent 异步（后台）spawn ────────────────────────────────────────
    # track=notify/none 时服务端下发 background=true：CLI 进程交给 bg_task_registry 托管，
    # 脱离本轮对话独立跑，工具**立刻返回 task_id**（尽量连 session_id 一起）。完成时由 registry
    # 发 task_finished（带 conversation_id=spawner / session_id / 结论摘要 / 可选 k_conv_wire）回收。
    #
    # session_id 时序（实测 claude 2.1.239，Windows）：stream-json 首行 system/init 就带 session_id，
    # spawn 后约 2.15s 到达；~/.claude/projects/<enc-cwd>/<sid>.jsonl 落盘约 2.26s（晚 0.11s）。
    # 故取 stdout 为最早、最可靠来源；下面按此做**有界等待**，超时则只回 task_id，
    # session_id 稍后经 update_task_fields + 重发 task_started 补齐（服务端 SADD 幂等）。
    _SUBAGENT_SESSION_ID_WAIT_SEC = 20.0

    def list_subagent_models(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        """Only catalog queries, in the same login shell/cwd/account as start."""
        from ...executor import cli_models
        kind = str(payload.get("agent_type") or "")
        cwd_path = self._resolve_subagent_cwd(str(payload.get("cwd") or ""))
        base: Dict[str, Any] = {"agent_type": kind, "device_id": self._device_info().get("device_id"),
            "cwd": str(cwd_path), "models": [], "status": "error"}
        if kind not in ("claude", "cursor", "codex", "agy"):
            return {**base, "discovery_error": "unsupported_agent_type"}
        if not cwd_path.is_dir():
            return {**base, "discovery_error": "cwd_not_found"}
        executable = (agy_cli.resolve_agy_cli() if kind == "agy" else codex_cli.resolve_codex_cli()[0] if kind == "codex" else
                      cursor_cli.resolve_cursor_agent_cli()[0] if kind == "cursor" else claude_cli.resolve_claude_cli())
        if not executable:
            return {**base, "discovery_error": "cli_not_installed"}
        argv = cli_models.helper_argv(kind, str(cwd_path), executable)
        if payload.get("refresh"):
            argv.append("--refresh")
        command = ("& " + " ".join(_powershell_single_quoted_literal(x) for x in argv)
                   if sys.platform == "win32" else "exec " + shlex.join(argv))
        output: List[str] = []
        output_size = 0
        stop = threading.Event()

        def sink(value: str) -> None:
            nonlocal output_size
            if output_size + len(value) <= 131072:
                output.append(value)
            output_size += len(value)

        proc = None
        reader = None
        try:
            policy, managed_command = self._coding_command(kind, str(cwd_path), command, verify=kind == "cursor")
            env = _claude_agent_env() if kind == "claude" else dict(os.environ)
            if policy and policy.windows_no_profile:
                managed_command += " '--windows-member-proxy'"
            if kind == "agy" and policy is None:
                try:
                    env = _agy_agent_env({}, lambda required: self._ensure_member_proxy(required, verify=False))
                except RuntimeErrorResponse:
                    return {**base, "discovery_error": "agy_proxy_unavailable"}
            proc, reader, _holder = run_via_user_shell(
                managed_command, str(cwd_path), env=env,
                log_command=command,
                stream_sender=sink, stop_event=stop, retain_output=False, pipe_encoding="utf-8",
                **(policy.shell_options() if policy else {}),
            )
            reader.start()
            deadline = time.monotonic() + 10.0
            while proc.poll() is None and time.monotonic() < deadline and output_size <= 131072:
                time.sleep(0.03)
            if proc.poll() is None:
                return {**base, "discovery_error": "output_limit" if output_size > 131072 else "timeout"}
            reader.join(timeout=0.3)
            for line in reversed("".join(output).splitlines()):
                if cli_models.SENTINEL in line:
                    result = json.loads(line.split(cli_models.SENTINEL, 1)[1])
                    return {**result, "device_id": base["device_id"], "cwd": str(cwd_path)}
            return {**base, "discovery_error": "catalog_helper_failed"}
        except Exception:
            return {**base, "discovery_error": "catalog_helper_failed"}
        finally:
            stop.set()
            if proc is not None and proc.poll() is None:
                proc.terminate()  # Only this query's own shell; the helper bounds its child too.
            if reader is not None and reader.is_alive():
                reader.join(timeout=0.3)

    def _run_agent_background(
        self,
        *,
        agent_kind: str,
        cli_mod: Any,
        payload: Dict[str, Any],
        shell_cmd: str,
        cwd_path: Path,
        cwd_input: str,
        prompt: str,
        env: Dict[str, str],
        resume_session_id: Optional[str],
        log_command: Optional[str] = None,
        windows_no_profile: bool = False,
        task_context: Optional[Dict[str, Any]] = None,
        task_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        """把 claude / cursor CLI 子 agent 起成后台任务，立即返回句柄。

        与前台路径共用同一条 launcher（run_via_user_shell）与同一套 stream-json 解析，唯一区别是
        「不 wait」：reader 线程边读边把原始 stream-json 落到 ~/.flops/tasks/<task_id>.log，同时喂
        增量解析器攒 session_id / agent blocks / 模型 / AskUserQuestion 状态；进程退出后由 registry
        的 finalize_hook 定稿这些字段，随 task_finished 一起上报。
        """
        blocks_init = getattr(cli_mod, f"{agent_kind}_agent_blocks_init")
        feed_blocks = getattr(cli_mod, f"{agent_kind}_feed_agent_blocks")
        finalize_blocks = getattr(cli_mod, f"{agent_kind}_finalize_agent_blocks")
        extract_session_id = getattr(cli_mod, f"extract_{agent_kind}_session_id")
        persist_session = getattr(cli_mod, f"persist_{agent_kind}_session")

        stream_idle_timeout_seconds = _executor_timeout_seconds(payload.get("stream_idle_timeout_seconds"))
        max_total_seconds = _cursor_agent_total_cap_seconds(payload.get("timeout_seconds"))
        sid_wait_seconds = _subagent_session_id_wait_seconds(
            payload.get("session_id_wait_seconds"), self._SUBAGENT_SESSION_ID_WAIT_SEC
        )

        from ...executor.running_agent_sessions import StartupInterrupted, current_launch, startup_checkpoint

        launch = current_launch()
        startup_checkpoint(launch)
        tid = (task_id or uuid.uuid4().hex).strip() or uuid.uuid4().hex
        log_path = default_task_log_dir() / f"{tid}.log"
        try:
            log_fp = open(log_path, "ab", buffering=0)
        except Exception as e:
            return {
                "ok": False,
                "background": True,
                "agent_type": agent_kind,
                "error": f"open background log failed: {e}",
                "cwd": str(cwd_path),
            }

        start_time = time.time()
        blocks_state = blocks_init()
        line_buf: List[str] = [""]
        session_ready = threading.Event()
        state: Dict[str, Any] = {
            "session_id": None,
            "session_attached": False,
            "model": None,
            "model_source": None,
            "last_chunk_time": start_time,
            "ask_uq_seen": False,
            "ask_uq_tid": None,
            "ask_uq_seen_at": 0.0,
            "ask_uq_resolved": False,
            "ask_uq_interrupted": False,
            "stopped_reason": "",
        }
        registry = get_bg_task_registry()

        def _attach_session_id(sid: str) -> None:
            """把 session_id 回填进任务记录并重发 task_started（服务端幂等），只成功一次。

            sink 线程可能在 register() 之前就拿到 sid（理论窗口极小），那次 update 会因记录不存在
            而失败——主线程 register 之后与 finalize 时各补一次，三处任一成功即可。
            """
            if not sid or state.get("session_attached"):
                return
            if "title_fields" not in state:
                state["title_fields"] = apply_payload_title(agent_kind, payload, sid)
            if registry.update_task_fields(tid, {"session_id": sid, **state["title_fields"]}, reemit_started=True):
                state["session_attached"] = True

        from ...executor.agent_errors import error_from_event, successful_terminal_event, terminal_error
        _error_tail: List[str] = [""]
        agy_transcript_offset = (
            agy_cli.agy_transcript_size(resume_session_id)
            if agent_kind == "agy" and resume_session_id
            else 0
        )

        def _consume_bg_line(line: str) -> None:
            if agent_kind == "agy":
                obj = agy_cli.parse_agy_ndjson_line(line)
            else:
                stripped = line.strip()
                if not stripped:
                    return
                try:
                    obj = json.loads(stripped)
                except (json.JSONDecodeError, TypeError):
                    return
            if not isinstance(obj, dict):
                return
            if agent_kind == "agy":
                _agy_m = agy_cli.extract_agy_stream_model(obj)
                if _agy_m and not state["model"]:
                    state["model"] = _agy_m
                    state["model_source"] = f"agy.stream_json.{obj.get('event')}.model"
                    registry.update_task_fields(tid, {
                        "model": _agy_m, "actual_model": _agy_m,
                        "actual_model_source": state["model_source"], "actual_model_status": "confirmed",
                    }, reemit_started=True)
                agy_sid = agy_cli.extract_agy_session_id(line)
                if agy_sid and not state["session_id"]:
                    state["session_id"] = agy_sid
                    self._mark_agent_session_running(agent_kind, agy_sid)
                    try:
                        persist_session(cwd_path, cwd_input or ".", agy_sid, prompt, model=state.get("model"))
                    except Exception:
                        pass
                    _attach_session_id(agy_sid)
                    session_ready.set()
                if obj.get("event") == "result" and isinstance(obj.get("result"), dict):
                    state["agy_result"] = obj["result"]
            _terminal = error_from_event(obj)
            if _terminal:
                state["terminal_error"] = _terminal
            elif successful_terminal_event(obj):
                state.pop("terminal_error", None)
            if not state["session_id"]:
                sid = obj.get("session_id")
                if not sid and obj.get("type") == "thread.started":
                    # codex 没有 session_id 字段，会话标识是 thread.started 事件的 thread_id。
                    sid = obj.get("thread_id")
                if isinstance(sid, str) and sid:
                    state["session_id"] = sid
                    self._mark_agent_session_running(agent_kind, sid)
                    # 后台档在**开跑时**就落会话索引（不等收尾）：subagent_find_sessions 立刻可见。
                    try:
                        persist_session(cwd_path, cwd_input or ".", sid, prompt)
                    except Exception:
                        pass
                    _attach_session_id(sid)
                    session_ready.set()
            if not state["model"]:
                _m = obj.get("model") if obj.get("type") == "system" else None
                if not _m:
                    _msg = obj.get("message")
                    _m = _msg.get("model") if isinstance(_msg, dict) else None
                if isinstance(_m, str) and _m:
                    state["model"] = _m
            try:
                feed_blocks(obj, blocks_state)
            except Exception:
                pass
            # AskUserQuestion（claude 专有）：headless 下会被当场取消，与前台同策——落定即打断，
            # 不让它继续「看起来被取消了…」地说下去；待答问题随 task_finished 结构化上报。
            if agent_kind == "claude":
                if not state["ask_uq_seen"]:
                    _uq = claude_cli.claude_obj_askuq_tool_id(obj)
                    if _uq:
                        state["ask_uq_seen"] = True
                        state["ask_uq_tid"] = _uq
                        state["ask_uq_seen_at"] = time.time()
                elif not state["ask_uq_resolved"]:
                    _blk = (blocks_state.get("tool_index") or {}).get(state.get("ask_uq_tid"))
                    if _blk is not None and _blk.get("status") == "completed":
                        state["ask_uq_resolved"] = True

        def _bg_sink(text: str) -> None:
            try:
                log_fp.write(text.encode("utf-8", "replace"))
            except Exception:
                pass
            _error_tail[0] = (_error_tail[0] + text)[-65536:]
            state["last_chunk_time"] = time.time()
            line_buf[0] += text
            while "\n" in line_buf[0]:
                line, line_buf[0] = line_buf[0].split("\n", 1)
                _consume_bg_line(line)

        stop_reader = threading.Event()
        try:
            startup_checkpoint(launch, creating_process=True)
            proc, reader_thread, _ = run_via_user_shell(
                shell_cmd,
                str(cwd_path),
                env=origin_environment(env),
                stream_sender=_bg_sink,
                stop_event=stop_reader,
                retain_output=False,
                pipe_encoding="utf-8",
                background=True,
                log_command=log_command,
                **({"windows_no_profile": True} if windows_no_profile else {}),
            )
            reader_thread.start()
        except StartupInterrupted:
            log_fp.close()
            self._unmark_agent_session_running(agent_kind, resume_session_id)
            raise
        except Exception as e:
            try:
                log_fp.close()
            except Exception:
                pass
            self._unmark_agent_session_running(agent_kind, resume_session_id)
            return {
                "ok": False,
                "background": True,
                "agent_type": agent_kind,
                "error": f"spawn background {agent_kind} agent failed: {e}",
                "cwd": str(cwd_path),
            }

        def _terminate(reason: str) -> None:
            state["stopped_reason"] = reason
            stop_reader.set()
            try:
                proc.terminate()
            except Exception:
                pass

        def _bg_watchdog() -> None:
            """前台 while 循环的后台等价物：空闲/总时长超时与 AskUserQuestion 打断。"""
            while True:
                if proc.poll() is not None:
                    return
                now = time.time()
                if state["ask_uq_resolved"] or (
                    state["ask_uq_seen"] and (now - state["ask_uq_seen_at"]) > 3.0
                ):
                    state["ask_uq_interrupted"] = True
                    _terminate("ask_user_question")
                    return
                if (now - state["last_chunk_time"]) >= stream_idle_timeout_seconds:
                    _terminate("idle_timeout")
                    return
                if max_total_seconds > 0 and (now - start_time) >= max_total_seconds:
                    _terminate("total_timeout")
                    return
                time.sleep(0.5)

        def _bg_finalize() -> Dict[str, Any]:
            """进程退出后、task_finished 发出前定稿：session_id / 结论摘要 / 待答问题 / 模型。"""
            if line_buf[0].strip():
                _rem = line_buf[0]
                line_buf[0] = ""
                _consume_bg_line(_rem)
            try:
                blocks = finalize_blocks(blocks_state)
            except Exception:
                blocks = list(blocks_state.get("blocks") or [])
            sid = str(state.get("session_id") or "")
            if not sid or (agent_kind == "agy" and state.get("agy_result") is None):
                # 兜底：整份 stream-json 都在日志里，从落盘内容回捞一次
                try:
                    with open(log_path, "rb") as f:
                        f.seek(0, os.SEEK_END)
                        size = f.tell()
                        cap = 1048576 if agent_kind == "agy" else 262144
                        f.seek(max(0, size - cap))
                        raw = f.read().decode("utf-8", errors="replace")
                    if not sid:
                        sid = extract_session_id(raw) or ""
                        if sid:
                            try:
                                persist_session(cwd_path, cwd_input or ".", sid, prompt)
                            except Exception:
                                pass
                    if agent_kind == "agy" and state.get("agy_result") is None:
                        _recovered_res = agy_cli.agy_result_event(raw)
                        if isinstance(_recovered_res, dict):
                            state["agy_result"] = _recovered_res
                except Exception:
                    if not sid:
                        sid = ""
            if agent_kind == "agy" and isinstance(state.get("agy_result"), dict):
                _res_sid = state["agy_result"].get("conversation_id")
                if isinstance(_res_sid, str) and _res_sid.strip() and not sid:
                    sid = _res_sid.strip()
            _attach_session_id(sid)
            self._unmark_agent_session_running(agent_kind, sid or None)
            self._unmark_agent_session_running(agent_kind, resume_session_id)

            rec = registry.get_task(tid) or {}
            exit_code = rec.get("exit_code")
            ask_uq_interrupted = bool(state.get("ask_uq_interrupted"))
            agy_res = state.get("agy_result") if (agent_kind == "agy" and isinstance(state.get("agy_result"), dict)) else None
            agy_outcome = agy_cli.agy_result_outcome(agy_res) if agent_kind == "agy" else "completed"
            agy_success = agent_kind != "agy" or agy_outcome != "failed"
            out: Dict[str, Any] = {
                "agent_ok": bool((exit_code == 0 and agy_outcome == "completed") or ask_uq_interrupted),
                "stopped_reason": state.get("stopped_reason") or "",
            }
            if not ask_uq_interrupted:
                _terminal = state.get("terminal_error") or terminal_error(_error_tail[0], _error_tail[0], exit_code)
                if agent_kind == "agy":
                    if not agy_success:
                        denied_actions = agy_cli.agy_result_denied_actions(agy_res)
                        if agy_res is not None:
                            agy_err: Dict[str, Any] = {
                                "code": str(agy_res.get("status") or "agy_result_missing").lower(),
                                "message": str(
                                    agy_res.get("error")
                                    or (_terminal.get("message") if isinstance(_terminal, dict) else "")
                                    or "Antigravity headless run did not report SUCCESS"
                                ),
                                "source": "agy.result",
                            }
                            if denied_actions:
                                agy_err["denied_actions"] = denied_actions
                                out["denied_actions"] = denied_actions
                            out["terminal_error"] = agy_err
                        elif _terminal:
                            out["terminal_error"] = _terminal
                        else:
                            out["terminal_error"] = {
                                "code": "agy_result_missing",
                                "message": "Antigravity headless run did not report SUCCESS",
                                "source": "agy.result",
                            }
                        out["agent_ok"] = False
                    elif _terminal and exit_code not in (0, None):
                        out["terminal_error"] = _terminal
                        out["agent_ok"] = False
                elif _terminal:
                    out["terminal_error"] = _terminal
                    out["agent_ok"] = False
            if agent_kind == "agy" and agy_outcome == "partial":
                denied_actions = agy_cli.agy_result_denied_actions(agy_res)
                out.update(
                    partial=True,
                    denied_actions=denied_actions,
                    terminal_error={
                        "code": "permission_denied_partial",
                        "message": str((agy_res or {}).get("error") or "Antigravity completed with denied action(s)"),
                        "source": "agy.result",
                        "denied_actions": denied_actions,
                    },
                )
            if sid:
                out["session_id"] = sid
            if agent_kind == "agy":
                try:
                    _tm = agy_cli.agy_read_session_model(
                        sid or str(resume_session_id or ""), min_offset=agy_transcript_offset
                    )
                    if _tm:
                        state["model"] = _tm
                        state["model_source"] = "agy.transcript.PLANNER_RESPONSE.model"
                        if sid:
                            persist_session(cwd_path, cwd_input or ".", sid, prompt, model=_tm)
                except Exception:
                    pass
            if state.get("model"):
                out["model"] = state["model"]
                if agent_kind == "agy":
                    out.update(actual_model=state["model"], actual_model_source=state.get("model_source") or "agy.transcript.PLANNER_RESPONSE.model", actual_model_status="confirmed")
            elif agent_kind == "agy":
                out["actual_model_status"] = "unavailable"
            if agent_kind == "claude":
                try:
                    pq = claude_cli.claude_extract_pending_question(blocks)
                except Exception:
                    pq = None
                if pq:
                    out["pending_question"] = pq
                    out["interrupted_for_question"] = True
                    try:
                        blocks = claude_cli.claude_truncate_blocks_at_askuq(blocks)
                    except Exception:
                        pass
            if agent_kind == "agy":
                # AGY 只以结构化 result.response 作为最终答复，绝不回落到 reasoning/工具事件/流式中间文本或原始日志。
                bounded = agy_cli.agy_format_bounded_response(agy_cli.agy_result_response(agy_res))
                if bounded["text"]:
                    out["result_text"] = bounded["text"]
                    if bounded["truncated"]:
                        out["result_text_truncated"] = True
                        out["result_text_total_chars"] = bounded["total_chars"]
                    out["result_state"] = "truncated" if bounded["truncated"] else "ok"
                else:
                    out["result_state"] = "empty_response" if agy_res is not None else "missing_result"
            else:
                texts = [
                    str(b.get("content") or "")
                    for b in blocks
                    if isinstance(b, dict) and b.get("type") == "text"
                ]
                result_text = "\n".join(t for t in texts if t).strip()
                if result_text:
                    # 结论摘要给服务端渲染「子 agent 完成」卡用；正文全量仍在会话里可查，这里只带尾部。
                    out["result_text"] = result_text[-4000:]
            if agent_kind == "codex":
                from ...executor.codex_quota import unsupported_subscription_quota
                out["subscription_quota"] = unsupported_subscription_quota(
                    "legacy_exec",
                    "legacy_exec_unsupported",
                    "Legacy codex exec mode does not support app-server account/rateLimits/read",
                )
            out.update(state.get("title_fields") or {})
            return out

        session_bg = self.store.load()
        user_id_bg = session_bg.user_id if session_bg else ""
        device_info_bg = self._device_info()
        conversation_id_bg = str(
            payload.get("_conversation_id")
            or ((task_context or {}).get("conversation_id") if isinstance(task_context, dict) else "")
            or ""
        ).strip()
        prompt_preview = (prompt or "").strip()[:120]
        try:
            spawn_info = registry.register(
                task_id=tid,
                proc=proc,
                log_path=log_path,
                reader_thread=reader_thread,
                log_fp=log_fp,
                command=f"{agent_kind} agent (background)",
                cwd=str(cwd_path),
                description=f"{agent_kind} 子 agent：{prompt_preview[:60]}",
                conversation_id=conversation_id_bg,
                user_id=user_id_bg,
                device_id=device_info_bg.get("device_id", ""),
                k_conv_blob=str(payload.get("_k_conv_blob") or "").strip(),
                k_agent_blob=str(payload.get("_k_agent_blob") or "").strip(),
                kind="subagent",
                display_launch_id=launch.id if launch is not None else "",
                extra={
                    "subagent_kind": agent_kind,
                    "subagent_track": payload.get("_subagent_track"),
                    **({"subagent_wake_on_done": False} if payload.get("_subagent_wake_on_done") is False else {}),
                    "requested_model": payload.get("model"),
                    "agent_cwd": str(cwd_path),
                    "prompt_preview": prompt_preview,
                    "session_id": str(state.get("session_id") or resume_session_id or ""),
                },
                finalize_hook=_bg_finalize,
            )
        except Exception as e:
            _terminate("register_failed")
            return {
                "ok": False,
                "background": True,
                "agent_type": agent_kind,
                "error": f"register background {agent_kind} agent failed: {e}",
                "cwd": str(cwd_path),
            }

        if launch is not None:
            launch.publish_process(
                lambda authorized: registry.interrupt_agent_process(tid, launch.id, authorized),
                session_id=str(state.get("session_id") or resume_session_id or ""),
            )

        threading.Thread(
            target=_bg_watchdog, name=f"bg-subagent-watch-{tid[:8]}", daemon=True
        ).start()

        # register 之后补一次：覆盖 sink 抢在 register 之前拿到 sid 的窗口
        if state.get("session_id"):
            _attach_session_id(str(state["session_id"]))
        # 有界等待 session_id：实测 ~2.2s 到；等不到就先只回 task_id，稍后由 sink 补挂
        if not state.get("session_id") and sid_wait_seconds > 0:
            session_ready.wait(timeout=sid_wait_seconds)
            if state.get("session_id"):
                _attach_session_id(str(state["session_id"]))

        session_id_out = str(state.get("session_id") or resume_session_id or "")
        if agent_kind == "agy" and not state.get("model") and session_id_out:
            try:
                _tm_init = agy_cli.agy_read_session_model(session_id_out, min_offset=agy_transcript_offset)
                if _tm_init:
                    state["model"] = _tm_init
                    state["model_source"] = "agy.transcript.PLANNER_RESPONSE.model"
            except Exception:
                pass
        if state.get("model"):
            registry.update_task_fields(tid, {
                "model": state["model"], "actual_model": state["model"],
                "actual_model_source": state.get("model_source") or "agy.transcript.PLANNER_RESPONSE.model",
                "actual_model_status": "confirmed",
            }, reemit_started=True)
        elif agent_kind == "agy":
            registry.update_task_fields(tid, {"actual_model_status": "pending"})
        result: Dict[str, Any] = {
            "ok": True,
            "background": True,
            "agent_type": agent_kind,
            "task_id": spawn_info["task_id"],
            "pid": spawn_info["pid"],
            "log_path": spawn_info["log_path"],
            "cwd": str(cwd_path),
            "started_at": spawn_info["started_at"],
            "executor_via_user_shell": True,
        }
        if agent_kind == "agy":
            # Audit the explicit, per-process policy without exposing argv,
            # environment, proxy URL, or any prompt content.
            result.update(agent_permission_policy="full_access", agent_permission_source="agy.--dangerously-skip-permissions")
        if state.get("model"):
            result["model"] = state["model"]
            if agent_kind == "agy":
                result.update(actual_model=state["model"], actual_model_source=state.get("model_source") or "agy.transcript.PLANNER_RESPONSE.model", actual_model_status="confirmed")
        elif agent_kind == "agy":
            result["actual_model_status"] = "pending"
        if session_id_out:
            result["session_id"] = session_id_out
            result["note"] = (
                f"{agent_kind} 子 agent 已在后台独立运行（task_id={tid}），不占用本轮对话；"
                f"完成后经 task_finished 回收。期间可用 subagent_get_session 查 session_id={session_id_out}。"
            )
        else:
            result["session_id_pending"] = True
            result["note"] = (
                f"{agent_kind} 子 agent 已在后台独立运行（task_id={tid}），但 {sid_wait_seconds:.0f}s 内"
                f"还没拿到 session_id（CLI 启动偏慢）。稍后会随 task_started/task_finished 补上，"
                f"届时用 task_id 关联即可。"
            )
        result.update(state.get("title_fields") or {})
        return result

    @titled_run("cursor")
    def run_cursor_agent(
        self,
        payload: Dict[str, Any],
        task_context: Optional[Dict[str, Any]] = None,
        stream_sender: Optional[Any] = None,
        task_id: Optional[str] = None,
        meta_sender: Optional[Any] = None,
    ) -> Dict[str, Any]:
        """Run Cursor CLI agent in the workspace. When stream_sender is set, streams output via stream_sender(chunk).

        当 meta_sender 可用时周期性 send_meta({"agent_blocks": <快照>})，前端按主 agent 同款结构化渲染；
        定稿落 result["agent_blocks"]。（Cursor 工具输出字段形态待执行端实测，无输出时仅入参块。）
        """
        from ...executor.bg_task_registry import interrupt_agent_process
        from ...executor.running_agent_sessions import current_launch, startup_checkpoint

        launch = current_launch()
        exe, sub = cursor_cli.resolve_cursor_agent_cli()
        # sub 现在恒为空（裸命令，无子命令），只判 exe。
        if not exe:
            raise RuntimeErrorResponse(
                503,
                "Cursor Agent CLI is not available on this executor (`cursor-agent`/`agent` not on PATH; install via official CLI)",
            )
        prompt_value = payload.get("prompt")
        if not isinstance(prompt_value, str) or not prompt_value.strip():
            raise RuntimeErrorResponse(400, "prompt is required for local_cursor_agent")
        prompt = prompt_value
        cwd_input = str(payload.get("cwd") or "").strip()
        resume_session_id = str(payload.get("resume_session_id") or "").strip() or None
        if resume_session_id and not cwd_input:
            # Check .flops/cursor_sessions.jsonl for real recorded cwd before refusing unknown cwd.
            try:
                flops_cursor = self._workspace_root() / ".flops" / "cursor_sessions.jsonl"
                if flops_cursor.is_file():
                    for line in flops_cursor.read_text(encoding="utf-8", errors="replace").splitlines()[-1000:]:
                        s = line.strip()
                        if not s:
                            continue
                        try:
                            entry = json.loads(s)
                        except (ValueError, TypeError):
                            continue
                        if isinstance(entry, dict) and str(entry.get("session_id") or "") == resume_session_id:
                            c = str(entry.get("cwd") or "").strip()
                            if c:
                                cwd_input = c
            except OSError:
                pass
            if not cwd_input and payload.get("_require_known_cwd"):
                raise RuntimeErrorResponse(
                    400,
                    "该 Cursor 外部会话未记录原始工作目录（cwd_unknown），为避免在错误仓库执行，已拒绝静默回退默认工作区；请使用 @new 新建会话。",
                )
        stream_idle_timeout_seconds = _executor_timeout_seconds(payload.get("stream_idle_timeout_seconds"))
        max_total_seconds = _cursor_agent_total_cap_seconds(payload.get("timeout_seconds"))
        cwd_path = self._resolve_subagent_cwd_for_payload(cwd_input, payload)
        if not cwd_path.exists() or not cwd_path.is_dir():
            raise RuntimeErrorResponse(404, f"Workspace path does not exist or is not a directory: {cwd_path}")

        model = str(payload.get("model") or "auto").strip()
        shell_cmd = _build_cursor_agent_shell_command(
            exe=exe,
            sub=sub,
            model=model,
            resume_session_id=resume_session_id,
            prompt=prompt,
        )
        log_command = shell_cmd
        policy, shell_cmd = self._coding_command("cursor", str(cwd_path), shell_cmd)
        shell_options = policy.shell_options() if policy else {}
        if resume_session_id:
            self._mark_agent_session_running("cursor", resume_session_id)
        # 异步档（服务端 track=notify/none → background=true）：交给 bg_task_registry 托管，立即返回
        if bool(payload.get("background")):
            return self._run_agent_background(
                agent_kind="cursor",
                cli_mod=cursor_cli,
                payload=payload,
                shell_cmd=shell_cmd,
                log_command=log_command,
                cwd_path=cwd_path,
                cwd_input=cwd_input,
                prompt=prompt,
                env=origin_environment(dict(os.environ)),
                resume_session_id=resume_session_id,
                task_context=task_context,
                task_id=task_id,
                **shell_options,
            )
        proc: Optional[Any] = None
        result_holder: Dict[str, str] = {}
        start_time = time.time()
        stream_shared: Dict[str, Any] = {
            "last_chunk_time": start_time,
            "session_id": None,
            # 已向 stream_sender 发出的助手正文累计（累计快照 / 碎片拼接 合一）
            "assistant_emitted": "",
        }
        reader_thread: Optional[threading.Thread] = None
        use_stream = bool(stream_sender) or bool(
            task_context
            and isinstance(task_context, dict)
            and str(task_context.get("task_id") or "").strip()
            and str(task_context.get("user_id") or "").strip()
            and str(task_context.get("device_id") or "").strip()
        )
        batch_interval = 0.02
        batch_max_chars = 2048
        line_buf: List[str] = [""]
        batch: List[str] = []
        batch_at = [start_time]
        # 结构化子 agent block（与主 agent 同构）：直播经 meta_sender 推 set:{agent_blocks}，定稿落 result
        blocks_state = cursor_cli.cursor_agent_blocks_init()
        meta_at = [start_time]
        meta_interval = 0.25

        def _cursor_send_blocks_snapshot(force: bool = False) -> None:
            if not meta_sender:
                return
            now = time.time()
            if not force and (now - meta_at[0]) < meta_interval:
                return
            meta_at[0] = now
            try:
                meta_sender({"agent_blocks": list(blocks_state["blocks"])})
            except Exception:
                pass

        def _cursor_flush() -> None:
            if not batch:
                return
            try:
                combined = "".join(batch)
                batch.clear()
                stream_sender(combined)
                stream_shared["last_chunk_time"] = time.time()
            except Exception:
                pass
            batch_at[0] = time.time()  # 重置 batch 时间以便下一轮

        def _cursor_chunk_sender(chunk: str) -> None:
            line_buf[0] += chunk
            while "\n" in line_buf[0]:
                line, line_buf[0] = line_buf[0].split("\n", 1)
                stripped = line.strip()
                if not stripped:
                    continue
                try:
                    obj = json.loads(stripped)
                    if not stream_shared.get("session_id"):
                        sid = obj.get("session_id")
                        if isinstance(sid, str) and sid:
                            stream_shared["session_id"] = sid
                            self._mark_agent_session_running("cursor", sid)
                            if launch is not None:
                                launch.running(sid)
                    if cursor_cli.cursor_feed_agent_blocks(obj, blocks_state):
                        _cursor_send_blocks_snapshot()
                    to_send = cursor_cli.cursor_stream_line_to_chunk(obj, stream_shared)
                    if to_send:
                        batch.append(to_send)
                        now = time.time()
                        if (
                            now - batch_at[0] >= batch_interval
                            or sum(len(s) for s in batch) >= batch_max_chars
                        ):
                            _cursor_flush()
                except (json.JSONDecodeError, TypeError):
                    pass

        stop_reader = threading.Event()
        stream_for_shell: Optional[Any] = None
        if use_stream and stream_sender:
            stream_for_shell = _cursor_chunk_sender

        try:
            # 与 exec_workspace_command 一致：run_via_user_shell（登录 shell / PTY + merge_noninteractive_exec_env）
            startup_checkpoint(launch, creating_process=True)
            proc, reader_thread, result_holder = run_via_user_shell(
                shell_cmd,
                str(cwd_path),
                env=origin_environment(dict(os.environ)),
                stream_sender=stream_for_shell,
                log_command=log_command,
                stop_event=stop_reader,
                # Cursor stream-json 为 UTF-8；中文 Windows 上 preferred_pipe_decode_encoding 常为 GBK，会乱码
                pipe_encoding="utf-8",
                **shell_options,
            )
            if launch is not None:
                launch.publish_process(lambda authorized: interrupt_agent_process(proc, authorized),
                                       is_active=lambda: proc.poll() is None, session_id=resume_session_id or "")
            with self._active_process_lock:
                if task_id:
                    self._active_processes[task_id] = proc
            reader_thread.start()

            while True:
                if task_id and task_id in self._cancelled_tool_task_ids:
                    stop_reader.set()
                    try:
                        proc.terminate()
                    except Exception:
                        pass
                    raise RuntimeErrorResponse(499, "Cursor agent task cancelled by user")

                now = time.time()
                if (now - stream_shared["last_chunk_time"]) >= stream_idle_timeout_seconds:
                    stop_reader.set()
                    try:
                        proc.terminate()
                    except Exception:
                        pass
                    break
                if max_total_seconds > 0 and (now - start_time) >= max_total_seconds:
                    stop_reader.set()
                    try:
                        proc.terminate()
                    except Exception:
                        pass
                    break

                if proc.poll() is not None:
                    break
                time.sleep(0.2)

            if reader_thread is not None and reader_thread.is_alive():
                reader_thread.join(timeout=15)
            if use_stream and stream_sender:
                _cursor_flush()
            _cursor_send_blocks_snapshot(force=True)
            raw_stdout = result_holder.get("stdout", "")
            stderr_str = (result_holder.get("stderr", "") or "")[-24000:]
            exit_code = int(proc.returncode if proc is not None and proc.returncode is not None else -1)
        except FileNotFoundError:
            raise RuntimeErrorResponse(503, "`agent` executable not found on PATH") from None
        finally:
            self._unmark_agent_session_running("cursor", resume_session_id)
            self._unmark_agent_session_running("cursor", stream_shared.get("session_id"))
            with self._active_process_lock:
                if task_id and task_id in self._active_processes:
                    del self._active_processes[task_id]
                if task_id:
                    self._cancelled_tool_task_ids.discard(task_id)

        # raw_stdout / stderr_str / exit_code 已在 try 内由 result_holder 与 proc 得到
        # 从 stream-json 中提取 session_id（用于多轮 resume 与持久化）
        session_id = None
        if use_stream and stream_shared.get("session_id"):
            session_id = stream_shared.get("session_id")
        if not session_id:
            session_id = cursor_cli.extract_cursor_session_id(raw_stdout)
        if session_id and exit_code == 0:
            cursor_cli.persist_cursor_session(cwd_path, cwd_input or ".", session_id, prompt)
        # 从 stream-json 中提取助手正文（type==assistant 的 message.content[0].text 拼接），供模型/用户使用
        stdout_str = cursor_cli.extract_cursor_stream_json_text(raw_stdout)
        if not stdout_str:
            stdout_str = raw_stdout[-24000:]
        else:
            stdout_str = stdout_str[-24000:]
        result: Dict[str, Any] = {
            "ok": exit_code == 0,
            "stdout": stdout_str,
            "stderr": stderr_str,
            "exit_code": exit_code,
            "cwd": str(cwd_path),
            "executor_via_user_shell": True,
        }
        from ...executor.agent_errors import terminal_error
        _terminal = terminal_error(raw_stdout, stderr_str, exit_code)
        if _terminal:
            result["terminal_error"] = _terminal
            result["agent_ok"] = False
        agent_blocks = cursor_cli.cursor_stream_json_to_agent_blocks(raw_stdout)
        if agent_blocks:
            result["agent_blocks"] = agent_blocks
        if session_id:
            result["session_id"] = session_id
        return result

    @titled_read("cursor")
    def list_cursor_agent_sessions(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        """列出本执行端上的 Cursor 会话：优先扫描原生 ~/.cursor/projects，合并 .flops/cursor_sessions.jsonl。"""
        if not cursor_cli.cursor_cli_available():
            raise RuntimeErrorResponse(503, "Cursor Agent CLI is not available on this executor (`agent` not on PATH)")
        cwd_input = str(payload.get("cwd") or "").strip()
        limit = max(1, min(int(payload.get("limit") or 20), 100))
        keyword = str(payload.get("keyword") or "").strip()
        running_only = bool(payload.get("running"))
        ua = self._parse_ts_to_epoch(payload.get("updated_after"))
        ub = self._parse_ts_to_epoch(payload.get("updated_before"))
        abs_cwd: Optional[str] = None
        if cwd_input:
            cwd_path = self._resolve_subagent_cwd(cwd_input)
            if not cwd_path.exists() or not cwd_path.is_dir():
                raise RuntimeErrorResponse(404, f"Workspace path does not exist or is not a directory: {cwd_path}")
            abs_cwd = str(cwd_path)
        running_ids = self._running_agent_session_ids("cursor")
        native_sessions = cursor_cli.cursor_list_native_sessions(
            abs_cwd,
            keyword=keyword,
            updated_after=ua,
            updated_before=ub,
            running_ids=running_ids,
            limit=limit if not running_only else 100,
        )
        # Merge Flops index from cwd (or workspace_root) to recover real cwd for Flops-started sessions.
        flops_root = Path(abs_cwd) if abs_cwd else self._workspace_root()
        flops_index_path = flops_root / ".flops" / "cursor_sessions.jsonl"
        flops_by_sid: Dict[str, Dict[str, Any]] = {}
        if flops_index_path.is_file():
            try:
                for line in flops_index_path.read_text(encoding="utf-8", errors="replace").splitlines()[-1000:]:
                    s = line.strip()
                    if not s:
                        continue
                    try:
                        entry = json.loads(s)
                    except (ValueError, TypeError):
                        continue
                    if isinstance(entry, dict) and entry.get("session_id"):
                        flops_by_sid[str(entry["session_id"])] = entry
            except OSError:
                pass
        by_sid: Dict[str, Dict[str, Any]] = {}
        for item in native_sessions:
            sid = str(item.get("session_id") or "")
            if not sid:
                continue
            fl = flops_by_sid.get(sid)
            if fl and not item.get("cwd") and fl.get("cwd"):
                item["cwd"] = str(fl["cwd"])
            if fl and not item.get("prompt_preview") and fl.get("prompt_preview"):
                item["prompt_preview"] = str(fl["prompt_preview"])[:200]
            by_sid[sid] = item
        kw_low = keyword.lower()
        for sid, entry in flops_by_sid.items():
            if sid in by_sid:
                continue
            e = dict(entry)
            e.update(read_explicit_title("cursor", sid))
            e["running"] = sid in running_ids
            e.setdefault("source", "flops")
            if kw_low and kw_low not in (
                str(e.get("title") or "") + " " + sid + " " + str(e.get("prompt_preview") or e.get("prompt") or "")
            ).lower():
                continue
            by_sid[sid] = e
        sessions = list(by_sid.values())
        for s in sessions:
            s["cwd_unknown"] = not bool(str(s.get("cwd") or "").strip())
        if running_only:
            sessions = [s for s in sessions if s.get("running")]
        sessions.sort(key=lambda x: str(x.get("updated_at") or x.get("created_at") or ""), reverse=True)
        has_native_root = cursor_cli.cursor_projects_root().is_dir()
        return {
            "ok": True,
            "agent_type": "cursor",
            "cwd": cwd_input or ".",
            "native_discovery": "native" if has_native_root else "flops_only_fallback",
            "sessions": sessions[:limit],
            "note": "Cursor 原生转写目录不含可逆 cwd；外部会话标记 cwd_unknown 时直调续接不会静默回退默认工作区。",
        }

    def _coding_launch(self, agent, cwd, *, verify=True):
        from ...executor.coding_agent_proxy import AgentConfigError
        from ...executor.codex_app_server import ProtocolError
        try:
            policy = self.coding_agents.settings.launch(agent, cwd, self.coding_agents.bridge)
            if verify:
                self.coding_agents.verify_launch(agent, policy)
            return policy
        except AgentConfigError as exc:
            raise ProtocolError(exc.code, str(exc)) from None

    def _coding_owner_guard(self, agent, cwd, transport):
        from ...executor.codex_app_server import ProtocolError
        policy = self._coding_launch(agent, cwd, verify=False)
        if policy != getattr(transport, "launch_policy", None):
            raise ProtocolError("agent_proxy_restart_required",
                                "This session still uses its previous proxy settings. Wait for its process to exit.")

    def _coding_policy(self, agent, cwd, *, verify=True):
        from ...executor.codex_app_server import ProtocolError
        try:
            return self._coding_launch(agent, cwd, verify=verify)
        except ProtocolError as exc:
            raise RuntimeErrorResponse(409, str(exc), {"code": exc.code}) from None

    def _coding_command(self, agent, cwd, command, *, verify=True):
        policy = self._coding_policy(agent, cwd, verify=verify)
        return policy, policy.command(command) if policy else command

    def _codex_controller(self, executable, *, recover_only=False):
        from ...executor.codex_sessions import CodexSessions
        from ...executor.codex_app_server import AppServer
        import hashlib
        account_home = str(Path(os.environ.get("CODEX_HOME") or str(Path.home() / ".codex")).expanduser().resolve())
        namespace = hashlib.sha256(account_home.encode()).hexdigest()[:16]
        state_root = Path(os.environ.get("FLOPS_CODEX_STATE_DIR") or
                          str(Path.home() / ".flops" / "codex-control" / namespace))
        with self._codex_sessions_lock:
            if self._codex_sessions is None:
                if recover_only and not (state_root / "receipts.sqlite").exists():
                    return None
                session = self.store.load()
                def factory(exe, cwd, event):
                    return AppServer(exe, cwd, event, launch_policy=self._coding_launch("codex", cwd))

                self._codex_sessions = CodexSessions(executable, get_bg_task_registry(), state_root, factory=factory,
                    owner_guard=lambda owner: self._coding_owner_guard("codex", owner.cwd, owner.rpc),
                    recovery_user_id=session.user_id if session else "")
            self._codex_sessions.executable = executable
            return self._codex_sessions

    def _run_codex_control(self, payload, task_context=None, stream_sender=None, task_id=None, meta_sender=None):
        from ...executor.codex_sessions import failure
        from ...executor.codex_app_server import ProtocolError
        prompt_value = payload.get("prompt")
        if not isinstance(prompt_value, str) or not prompt_value.strip():
            return failure(ProtocolError("invalid_prompt", "prompt is required"))
        prompt = prompt_value
        executable, _ = codex_cli.resolve_codex_cli()
        if not executable:
            return failure(ProtocolError("codex_not_installed", "Codex is not installed on this executor"))
        try:
            manager = self._codex_controller(executable)
            sid = str(payload.get("resume_session_id") or "")
            cwd_input = str(payload.get("cwd") or "")
            if sid and not cwd_input:
                owner = manager.owners.get(sid)
                if owner:
                    cwd_input = owner.cwd
                else:
                    path = codex_cli._codex_rollout_file_for_thread_id(sid)
                    if path:
                        cwd_input = str((codex_cli.codex_session_file_summary(path) or {}).get("cwd") or "")
                if not cwd_input and payload.get("_require_known_cwd"):
                    return failure(ProtocolError("cwd_unknown", "Codex session working directory is unknown; refusing silent workspace fallback"))
            try:
                cwd_path = self._resolve_subagent_cwd_for_payload(cwd_input, payload)
            except RuntimeErrorResponse as exc:
                return failure(ProtocolError("shared_cwd_outside_workspace", str(exc)), str(payload.get("message_id") or task_id or ""))
            if not cwd_path.is_dir():
                return failure(ProtocolError("cwd_not_found", "Codex working directory does not exist"))
            request = {**payload, "prompt": prompt}
            with self._active_process_lock:
                if sid in self._running_agent_sessions.get("codex", set()):
                    request["_legacy_exec_busy"] = True
            context = dict(task_context or {})
            context["conversation_id"] = payload.get("_conversation_id") or context.get("conversation_id", "")
            session = self.store.load()
            context.setdefault("user_id", session.user_id if session else "")
            context.setdefault("device_id", self._device_info().get("device_id", ""))
            return manager.run(request, context, task_id=task_id or uuid.uuid4().hex, cwd=str(cwd_path),
                               stream=stream_sender, meta=meta_sender)
        except ProtocolError as exc:
            return failure(exc, str(payload.get("message_id") or task_id or ""))

    def _claude_controller(self, executable, *, recover_only=False):
        from ...executor.claude_sessions import ClaudeSessions, ClaudeStream
        import hashlib
        config_home = str(Path(os.environ.get("CLAUDE_CONFIG_DIR") or str(Path.home() / ".claude")).expanduser().resolve())
        namespace = hashlib.sha256(config_home.encode()).hexdigest()[:16]
        state_root = Path(os.environ.get("FLOPS_CLAUDE_STATE_DIR") or
                          str(Path.home() / ".flops" / "claude-control" / namespace))
        with self._claude_sessions_lock:
            if self._claude_sessions is None:
                if recover_only and not (state_root / "receipts.sqlite").exists():
                    return None
                session = self.store.load()

                def _env() -> Dict[str, str]:
                    env = origin_environment(_claude_agent_env())
                    env.pop("CLAUDECODE", None)
                    return env

                def factory(argv, cwd, event, *, env):
                    return ClaudeStream(argv, cwd, event, env=env, launch_policy=self._coding_launch("claude", cwd))

                def _legacy_running(sid: str) -> bool:
                    with self._active_process_lock:
                        return sid in self._running_agent_sessions.get("claude", set())

                self._claude_sessions = ClaudeSessions(
                    executable, get_bg_task_registry(), state_root, env_factory=_env, factory=factory,
                    owner_guard=lambda owner: self._coding_owner_guard("claude", owner.cwd, owner.stream),
                    legacy_running=_legacy_running, recovery_user_id=session.user_id if session else "")
            self._claude_sessions.executable = executable
            return self._claude_sessions

    def _run_claude_control(self, payload, task_context=None, stream_sender=None, task_id=None, meta_sender=None):
        from ...executor.claude_sessions import failure
        from ...executor.codex_app_server import ProtocolError
        mid = str(payload.get("message_id") or task_id or "")
        exe = claude_cli.resolve_claude_cli()
        if not exe:
            return failure(ProtocolError("claude_not_installed", "Claude Code CLI is not installed on this executor"), mid)
        if not claude_cli.supports_stream_steering(exe):
            return failure(ProtocolError("claude_protocol_unsupported",
                                         "Installed Claude Code lacks stream-json input with message replay; update it"), mid)
        try:
            manager = self._claude_controller(exe)
            sid = str(payload.get("resume_session_id") or "").strip()
            cwd_input = str(payload.get("cwd") or "").strip()
            restrict_ws = bool(payload.get("_shared_dispatch"))
            owner = manager.owners.get(sid) if sid else None
            if owner is not None and not owner.exited.is_set():
                cwd_path = Path(owner.cwd).resolve()  # the live writer's cwd is authoritative
            else:
                resolved_real_cwd = None
                if sid:
                    # claude --resume locates sessions by project directory.
                    real_cwd = claude_cli.claude_find_session_cwd(sid)
                    if real_cwd and Path(real_cwd).is_dir():
                        resolved_real_cwd = Path(real_cwd).resolve()
                if resolved_real_cwd is not None:
                    cwd_path = resolved_real_cwd
                elif sid and not cwd_input and bool(payload.get("_require_known_cwd")):
                    return failure(
                        ProtocolError(
                            "cwd_unknown",
                            "Claude session working directory is unknown; refusing to silently fall back to workspace root",
                        ),
                        mid,
                    )
                else:
                    try:
                        cwd_path = self._resolve_subagent_cwd_for_payload(cwd_input, payload)
                    except RuntimeErrorResponse as exc:
                        return failure(ProtocolError("shared_cwd_outside_workspace", str(exc)), mid)
            if restrict_ws:
                ws_root = self._workspace_root().resolve()
                if cwd_path != ws_root and ws_root not in cwd_path.parents:
                    return failure(ProtocolError("shared_cwd_outside_workspace", "Shared dispatch working directory is outside workspace root"), mid)
            if not cwd_path.is_dir():
                return failure(ProtocolError("cwd_not_found", "Claude working directory does not exist"), mid)
            context = dict(task_context or {})
            context["conversation_id"] = payload.get("_conversation_id") or context.get("conversation_id", "")
            session = self.store.load()
            context.setdefault("user_id", session.user_id if session else "")
            context.setdefault("device_id", self._device_info().get("device_id", ""))
            return manager.run(payload, context, task_id=task_id or uuid.uuid4().hex, cwd=str(cwd_path),
                               stream=stream_sender, meta=meta_sender)
        except ProtocolError as exc:
            return failure(exc, mid)

    def _ensure_member_proxy(self, required=False, *, verify=True):
        from ...executor.agy_proxy import AgyProxyConfigError
        from ...executor.member_proxy import MemberProxy, ProxyError, _session_key, member_status
        try:
            with self._member_proxy_lock:
                if self._stop_event.is_set():
                    raise ProxyError("Core is shutting down.")
                session = self.store.load()
                identity = _session_key(session)
                if identity is None:
                    raise ProxyError("member proxy requires login")

            eligible, configured = member_status(session)

            with self._member_proxy_lock:
                if self._stop_event.is_set():
                    raise ProxyError("Core is shutting down.")
                if _session_key(self.store.load()) != identity:
                    raise ProxyError("member proxy login changed")
                if not eligible:
                    if required:
                        raise ProxyError("membership required")
                    return ""
                if not configured:
                    raise ProxyError("member proxy service unavailable")
                if self._member_proxy is None:
                    diagnostics = getattr(getattr(self, "coding_agents", None), "diagnostics", None)
                    self._member_proxy = MemberProxy(self.store.load, status_loader=member_status,
                                                    diagnostics=diagnostics)
                listener = self._member_proxy
                if not listener.listening:
                    raise ProxyError("member proxy listener unavailable")
        except ProxyError as exc:
            raise AgyProxyConfigError(str(exc)) from exc
        if verify:
            status = listener.verify_egress("agy")
            if status["state"] != "available":
                raise AgyProxyConfigError(f"Member bridge check failed ({status['reason']}).")
        return "http://127.0.0.1:17890"

    def _agy_controller(self, executable, payload=None, *, recover_only: bool = False):
        from ...executor.agy_sessions import AgySessions
        from ...executor.agy_acp import Acp
        from ...executor.codex_app_server import ProtocolError
        import hashlib
        def factory(exe, cwd, event, *, env):
            policy = self._coding_launch("agy", cwd)
            if policy is None:
                try:
                    env = _agy_agent_env({}, self._ensure_member_proxy)
                except RuntimeErrorResponse as exc:
                    raise ProtocolError("agy_proxy_unavailable", exc.detail) from exc
            return Acp(exe, cwd, event, env=env, launch_policy=policy)
        # Scope receipts to this installation. The proxy is passed only to the
        # child process for this request; it is never persisted here.
        namespace = hashlib.sha256(str(Path.home()).encode()).hexdigest()[:16]
        state_root = Path(os.environ.get("FLOPS_AGY_ACP_STATE_DIR") or
                          str(Path.home() / ".flops" / "agy-acp-control" / namespace))
        with self._agy_sessions_lock:
            if self._stop_event.is_set() and not recover_only:
                raise ProtocolError("agy_controller_stopped", "Core is shutting down")
            if self._agy_sessions is None:
                if recover_only and not (state_root / "receipts.sqlite").exists():
                    return None
                self._agy_sessions = AgySessions(
                    executable or "",
                    get_bg_task_registry(),
                    state_root,
                    env_factory=lambda: dict(os.environ), factory=factory,
                    owner_guard=lambda owner: self._coding_owner_guard("agy", owner.cwd, owner.rpc),
                )
            if executable:
                self._agy_sessions.executable = executable
            # Per-call server policy is applied to the launched ACP process;
            # an existing owner intentionally keeps its original scoped env.
            return self._agy_sessions

    def _run_agy_control(self, payload, task_context=None, stream_sender=None, task_id=None, meta_sender=None):
        from ...executor.agy_sessions import failure
        from ...executor.codex_app_server import ProtocolError
        exe = agy_cli.resolve_agy_cli()
        if not exe:
            return failure(ProtocolError("agy_not_installed", "Antigravity CLI is not installed"))
        prompt = str(payload.get("prompt") or "")
        if not prompt.strip(): return failure(ProtocolError("invalid_prompt", "prompt is required"))
        try:
            sid = str(payload.get("resume_session_id") or "")
            cwd_input = str(payload.get("cwd") or "")
            if sid and not cwd_input:
                cwd_input = self._lookup_agy_persisted_cwd(sid)
                if not cwd_input and payload.get("_require_known_cwd"):
                    return failure(
                        ProtocolError(
                            "cwd_unknown",
                            "该 AGY 外部会话未记录原始工作目录（cwd_unknown），为避免在错误仓库执行，已拒绝静默回退默认工作区；请使用 @new 新建会话。",
                        ),
                        str(payload.get("message_id") or task_id or ""),
                    )
            try:
                cwd = self._resolve_subagent_cwd_for_payload(cwd_input, payload)
            except RuntimeErrorResponse as exc:
                return failure(ProtocolError("shared_cwd_outside_workspace", str(exc)), str(payload.get("message_id") or task_id or ""))
            if not cwd.is_dir(): return failure(ProtocolError("cwd_not_found", "Antigravity working directory does not exist"))
            context = dict(task_context or {}); context["conversation_id"] = payload.get("_conversation_id") or context.get("conversation_id", "")
            session = self.store.load(); context.setdefault("user_id", session.user_id if session else "")
            context.setdefault("device_id", self._device_info().get("device_id", ""))
            if sid:
                with self._active_process_lock:
                    if sid in self._running_agent_sessions.get("agy", set()): payload = {**payload, "_legacy_exec_busy": True}
            return self._agy_controller(exe, payload).run(payload, context, task_id=task_id or uuid.uuid4().hex,
                                                          cwd=str(cwd), stream=stream_sender, meta=meta_sender)
        except ProtocolError as exc:
            return failure(exc, str(payload.get("message_id") or task_id or ""))

    @titled_run("agy")
    def run_agy_agent(self, payload: Dict[str, Any], task_context: Optional[Dict[str, Any]] = None,
                      stream_sender: Optional[Any] = None, task_id: Optional[str] = None,
                      meta_sender: Optional[Any] = None) -> Dict[str, Any]:
        from ...executor.bg_task_registry import interrupt_agent_process
        from ...executor.running_agent_sessions import current_launch, startup_checkpoint

        launch = current_launch()
        """Run official Antigravity CLI headless mode with scoped config.py proxy env."""
        if payload.get("_agy_acp_control_v1"):
            return self._run_agy_control(payload, task_context, stream_sender, task_id, meta_sender)
        exe = agy_cli.resolve_agy_cli()
        if not exe:
            raise RuntimeErrorResponse(503, "Antigravity CLI is not available on this executor (`agy` not on PATH)")
        prompt_value = payload.get("prompt")
        if not isinstance(prompt_value, str) or not prompt_value.strip():
            raise RuntimeErrorResponse(400, "prompt is required for local_agy_agent")
        # Validation may trim, but the launched prompt must retain every byte.
        prompt = prompt_value
        sid = str(payload.get("resume_session_id") or "").strip() or None
        cwd_input = str(payload.get("cwd") or "").strip()
        if sid and not cwd_input:
            cwd_input = self._lookup_agy_persisted_cwd(sid)
            if not cwd_input and payload.get("_require_known_cwd"):
                raise RuntimeErrorResponse(
                    400,
                    "该 AGY 外部会话未记录原始工作目录（cwd_unknown），为避免在错误仓库执行，已拒绝静默回退默认工作区；请使用 @new 新建会话。",
                )
        cwd_path = self._resolve_subagent_cwd_for_payload(cwd_input, payload)
        if not cwd_path.is_dir():
            raise RuntimeErrorResponse(404, f"Workspace path does not exist or is not a directory: {cwd_path}")
        cmd = _build_agy_agent_shell_command(exe=exe, model=str(payload.get("model") or "").strip(), resume_session_id=sid, prompt=prompt)
        policy, cmd = self._coding_command("agy", str(cwd_path), cmd)
        env = dict(os.environ) if policy else _agy_agent_env(payload, self._ensure_member_proxy)
        if not sid:
            # This is the only headless path that creates a new AGY session.
            # Continue/resume intentionally leaves a user's later setting
            # untouched, even though it starts a fresh CLI process.
            from ...executor.agy_settings import AgySettingsError
            try:
                _prepare_agy_new_session_queue_setting(sid)
            except AgySettingsError as exc:
                raise RuntimeErrorResponse(400, str(exc)) from exc
        if sid:
            self._mark_agent_session_running("agy", sid)
        # The shared background runner persists session IDs and blocks, and does
        # not expose its child environment in task metadata/log labels.
        if payload.get("background"):
            return self._run_agent_background(agent_kind="agy", cli_mod=agy_cli, payload=payload, shell_cmd=cmd,
                cwd_path=cwd_path, cwd_input=cwd_input, prompt=prompt, env=env, resume_session_id=sid,
                log_command=_agy_redacted_shell_command(
                    exe=exe, model=str(payload.get("model") or "").strip(), resume_session_id=sid,
                ),
                task_context=task_context, task_id=task_id)
        transcript_offset = agy_cli.agy_transcript_size(sid) if sid else 0
        raw: List[str] = []; blocks = agy_cli.agy_agent_blocks_init(); linebuf = [""]
        stop = threading.Event(); start = time.time(); shared: Dict[str, Any] = {"last_chunk_time": start, "session_id": sid}
        meta_at = [start]; model_at = [0.0]; model_value: List[Optional[str]] = [None]; transcript_model_seen = [False]
        meta_lock = threading.Lock()

        def _agy_send_snapshot(force: bool = False, model_only: bool = False) -> None:
            if not meta_sender:
                return
            with meta_lock:
                now = time.time()
                model_changed = False
                active_sid = shared.get("session_id")
                if active_sid and (force or now - model_at[0] >= (1.0 if transcript_model_seen[0] else 0.25)):
                    model_at[0] = now
                    try:
                        used_model = agy_cli.agy_read_session_model(str(active_sid), min_offset=transcript_offset)
                        if used_model:
                            transcript_model_seen[0] = True
                            model_changed = used_model != model_value[0]
                            model_value[0] = used_model
                    except Exception:
                        pass
                if not force and not model_changed and (model_only or now - meta_at[0] < 0.25):
                    return
                meta_at[0] = now
                snapshot: Dict[str, Any] = {"agent_blocks": list(blocks["blocks"])}
                if model_value[0]:
                    snapshot["model"] = model_value[0]
                try:
                    meta_sender(snapshot)
                except Exception:
                    pass

        def _consume_sync_agy_line(line: str) -> None:
            event = agy_cli.parse_agy_ndjson_line(line)
            if not isinstance(event, dict):
                return
            first_sid = not shared.get("session_id")
            event_session_id = agy_cli.extract_agy_session_id(line)
            if event_session_id:
                shared["session_id"] = event_session_id
                self._mark_agent_session_running("agy", event_session_id)
                if launch is not None:
                    launch.running(event_session_id)
            stream_model = agy_cli.extract_agy_stream_model(event)
            model_seeded = False
            if stream_model and not model_value[0]:
                model_value[0] = stream_model
                model_seeded = True
            fed = agy_cli.agy_feed_agent_blocks(event, blocks)
            if fed or model_seeded or (first_sid and event_session_id):
                _agy_send_snapshot(force=True)
            text = agy_cli.agy_stream_line_to_chunk(event, shared)
            if text and stream_sender:
                try: stream_sender(text)
                except Exception: pass
            shared["last_chunk_time"] = time.time()

        def sink(chunk: str) -> None:
            raw.append(chunk); linebuf[0] += chunk
            while "\n" in linebuf[0]:
                line, linebuf[0] = linebuf[0].split("\n", 1)
                _consume_sync_agy_line(line)
        proc = reader = None; holder: Dict[str, str] = {}
        try:
            startup_checkpoint(launch, creating_process=True)
            proc, reader, holder = run_via_user_shell(
                cmd, str(cwd_path), env=origin_environment(env), stream_sender=sink,
                stop_event=stop, pipe_encoding="utf-8",
                log_command=_agy_redacted_shell_command(
                    exe=exe, model=str(payload.get("model") or "").strip(), resume_session_id=sid,
                ),
            )
            if launch is not None:
                launch.publish_process(lambda authorized: interrupt_agent_process(proc, authorized),
                                       is_active=lambda: proc.poll() is None, session_id=sid or "")
            reader.start()
            idle = _executor_timeout_seconds(payload.get("stream_idle_timeout_seconds")); total = _cursor_agent_total_cap_seconds(payload.get("timeout_seconds"))
            while proc.poll() is None:
                if task_id and task_id in self._cancelled_tool_task_ids:
                    stop.set(); proc.terminate(); raise RuntimeErrorResponse(499, "Antigravity agent task cancelled by user")
                now = time.time()
                if now - shared["last_chunk_time"] >= idle or (total > 0 and now - start >= total): stop.set(); proc.terminate(); break
                _agy_send_snapshot(model_only=True)
                time.sleep(.2)
            if reader.is_alive(): reader.join(timeout=15)
            if linebuf[0].strip():
                _rem = linebuf[0]; linebuf[0] = ""
                _consume_sync_agy_line(_rem)
            _agy_send_snapshot(force=True)
            raw_text = holder.get("stdout", "") or "".join(raw); stderr = (holder.get("stderr", "") or "")[-24000:]
            code = int(proc.returncode if proc.returncode is not None else -1)
        finally:
            self._unmark_agent_session_running("agy", sid); self._unmark_agent_session_running("agy", shared.get("session_id"))
        result_event = agy_cli.agy_result_event(raw_text)
        status = str((result_event or {}).get("status") or "").upper() if isinstance(result_event, dict) else ""
        outcome = agy_cli.agy_result_outcome(result_event)
        ok = code == 0 and outcome == "completed"
        result: Dict[str, Any] = {"ok": ok, "agent_ok": ok, "exit_code": code, "cwd": str(cwd_path), "stderr": stderr, "executor_via_user_shell": True,
            "agent_permission_policy": "full_access", "agent_permission_source": "agy.--dangerously-skip-permissions",
            "agent_blocks": agy_cli.agy_finalize_agent_blocks(blocks), "stdout": agy_cli.extract_agy_stream_json_text(raw_text)[-24000:]}
        if isinstance(result_event, dict):
            if result_event.get("conversation_id"): result["session_id"] = result_event["conversation_id"]
            if result_event.get("response") and not result["stdout"]: result["stdout"] = str(result_event["response"])[-24000:]
            bounded = agy_cli.agy_format_bounded_response(agy_cli.agy_result_response(result_event))
            if bounded["text"]:
                result["result_text"] = bounded["text"]
                if bounded["truncated"]:
                    result["result_text_truncated"] = True
                    result["result_text_total_chars"] = bounded["total_chars"]
                result["result_state"] = "truncated" if bounded["truncated"] else "ok"
            else:
                result["result_state"] = "empty_response"
            denied_actions = agy_cli.agy_result_denied_actions(result_event)
            if outcome == "partial":
                result.update(
                    partial=True,
                    denied_actions=denied_actions,
                    error_code="agy_permission_partially_denied",
                    terminal_error={"code": "permission_denied_partial", "message": str(result_event.get("error") or "Antigravity completed with denied action(s)"),
                                      "source": "agy.result", "denied_actions": denied_actions},
                )
            elif not ok:
                err_obj: Dict[str, Any] = {
                    "code": status.lower() or "agy_result_missing",
                    "message": str(result_event.get("error") or "Antigravity headless run did not report SUCCESS"),
                    "source": "agy.result",
                }
                if denied_actions:
                    err_obj["denied_actions"] = denied_actions
                    result["denied_actions"] = denied_actions
                result.update(error_code="agy_headless_rejected", terminal_error=err_obj)
        else:
            result["result_state"] = "missing_result"
            if not ok:
                result.update(error_code="agy_headless_rejected", terminal_error={"code": "agy_result_missing", "message": "Antigravity headless run did not report SUCCESS", "source": "agy.result"})
        if not result.get("session_id"):
            fallback_sid = str(shared.get("session_id") or "").strip() or agy_cli.extract_agy_session_id(raw_text)
            if fallback_sid:
                result["session_id"] = fallback_sid
        lookup_sid = str(result.get("session_id") or sid or "").strip()
        transcript_model = agy_cli.agy_read_session_model(lookup_sid, min_offset=transcript_offset) if lookup_sid else None
        stream_model = agy_cli.extract_agy_model(raw_text) or model_value[0]
        used_model = transcript_model or stream_model
        if used_model:
            result["model"] = used_model
            result.update(
                actual_model=used_model,
                actual_model_source=("agy.transcript.PLANNER_RESPONSE.model" if transcript_model else "agy.stream_json.init_or_result.model"),
                actual_model_status="confirmed",
            )
        else:
            # The documented headless result can omit model entirely.  Do not
            # substitute the caller's requested/default model for actual usage.
            result["actual_model_status"] = "unavailable"
        if result.get("session_id"):
            agy_cli.persist_agy_session(cwd_path, cwd_input or ".", str(result["session_id"]), prompt, model=result.get("model"))
        return result

    @titled_run("codex")
    def run_codex_agent(
        self,
        payload: Dict[str, Any],
        task_context: Optional[Dict[str, Any]] = None,
        stream_sender: Optional[Any] = None,
        task_id: Optional[str] = None,
        meta_sender: Optional[Any] = None,
    ) -> Dict[str, Any]:
        """Run Codex CLI agent in the workspace. When stream_sender is set, streams output via stream_sender(chunk).

        与 run_cursor_agent 近乎逐行同构，唯一实质差异：会话标识不是 stream-json 的 session_id，
        而是 NDJSON 首个 ``type=="thread.started"`` 事件里的 ``thread_id``——嗅探处单独判该事件类型。
        当 meta_sender 可用时周期性 send_meta({"agent_blocks": <快照>})，前端按主 agent 同款结构化渲染；
        定稿落 result["agent_blocks"]。
        """
        from ...executor.bg_task_registry import interrupt_agent_process
        from ...executor.running_agent_sessions import current_launch, startup_checkpoint

        launch = current_launch()
        if payload.get("_codex_control_v1"):
            return self._run_codex_control(payload, task_context, stream_sender, task_id, meta_sender)
        # An older/direct caller must not open an exec writer beside an owner
        # created through the negotiated subagent protocol (including idle owners).
        sid = str(payload.get("resume_session_id") or "")
        manager = self._codex_sessions
        if sid and manager and sid in manager.owners:
            from ...executor.codex_sessions import failure
            from ...executor.codex_app_server import ProtocolError
            return failure(ProtocolError("codex_native_protocol_required",
                "This session has a native controller; continue through subagent_continue on an upgraded server"),
                str(payload.get("message_id") or task_id or ""))
        exe, sub = codex_cli.resolve_codex_cli()
        if not exe:
            raise RuntimeErrorResponse(
                503,
                "Codex CLI is not available on this executor (`codex` not on PATH; install via official CLI)",
            )
        prompt_value = payload.get("prompt")
        if not isinstance(prompt_value, str) or not prompt_value.strip():
            raise RuntimeErrorResponse(400, "prompt is required for local_codex_agent")
        prompt = prompt_value
        cwd_input = str(payload.get("cwd") or "").strip()
        resume_session_id = str(payload.get("resume_session_id") or "").strip() or None
        if resume_session_id and not cwd_input:
            rollout_path = codex_cli._codex_rollout_file_for_thread_id(resume_session_id)
            if rollout_path:
                cwd_input = str((codex_cli.codex_session_file_summary(rollout_path) or {}).get("cwd") or "")
            if not cwd_input and payload.get("_require_known_cwd"):
                raise RuntimeErrorResponse(
                    400,
                    "该 Codex 会话未记录原始工作目录（cwd_unknown），为避免在错误仓库执行，已拒绝静默回退默认工作区。",
                )
        stream_idle_timeout_seconds = _executor_timeout_seconds(payload.get("stream_idle_timeout_seconds"))
        max_total_seconds = _cursor_agent_total_cap_seconds(payload.get("timeout_seconds"))
        cwd_path = self._resolve_subagent_cwd_for_payload(cwd_input, payload)
        if not cwd_path.exists() or not cwd_path.is_dir():
            raise RuntimeErrorResponse(404, f"Workspace path does not exist or is not a directory: {cwd_path}")

        model = str(payload.get("model") or "").strip()
        policy = self._coding_policy("codex", str(cwd_path))
        options = policy.codex_options if policy else ()
        shell_cmd = _build_codex_agent_shell_command(
            exe=exe,
            sub=[*options, *sub],
            model=model,
            resume_session_id=resume_session_id,
            prompt=prompt,
            cwd=str(cwd_path),
        )
        log_command = shell_cmd
        if policy:
            shell_cmd = policy.command(shell_cmd)
        if resume_session_id:
            self._mark_agent_session_running("codex", resume_session_id)
        # 异步档（服务端 track=notify/none → background=true）：交给 bg_task_registry 托管，立即返回
        if bool(payload.get("background")):
            return self._run_agent_background(
                agent_kind="codex",
                cli_mod=codex_cli,
                payload=payload,
                shell_cmd=shell_cmd,
                log_command=log_command,
                **(policy.shell_options() if policy else {}),
                cwd_path=cwd_path,
                cwd_input=cwd_input,
                prompt=prompt,
                env=origin_environment(dict(os.environ)),
                resume_session_id=resume_session_id,
                task_context=task_context,
                task_id=task_id,
            )
        proc: Optional[Any] = None
        result_holder: Dict[str, str] = {}
        start_time = time.time()
        stream_shared: Dict[str, Any] = {
            "last_chunk_time": start_time,
            "session_id": None,
        }
        reader_thread: Optional[threading.Thread] = None
        use_stream = bool(stream_sender) or bool(
            task_context
            and isinstance(task_context, dict)
            and str(task_context.get("task_id") or "").strip()
            and str(task_context.get("user_id") or "").strip()
            and str(task_context.get("device_id") or "").strip()
        )
        batch_interval = 0.02
        batch_max_chars = 2048
        line_buf: List[str] = [""]
        batch: List[str] = []
        batch_at = [start_time]
        # 结构化子 agent block（与主 agent 同构）：直播经 meta_sender 推 set:{agent_blocks}，定稿落 result
        blocks_state = codex_cli.codex_agent_blocks_init()
        meta_at = [start_time]
        meta_interval = 0.25
        model_at = [0.0]
        model_value: List[Optional[str]] = [None]
        meta_lock = threading.Lock()

        def _codex_send_blocks_snapshot(force: bool = False, model_only: bool = False) -> None:
            if not meta_sender:
                return
            with meta_lock:
                now = time.time()
                model_changed = False
                sid = stream_shared.get("session_id")
                # exec JSON 不带 model。thread.started 后立即读 rollout；空窗期继续轮询，
                # 不依赖正文事件（首 token 前也能显示），续接时也追踪新 turn_context 的模型。
                if sid and (force or now - model_at[0] >= (1.0 if model_value[0] else meta_interval)):
                    model_at[0] = now
                    try:
                        used_model = codex_cli.codex_read_session_model(sid)
                        if isinstance(used_model, str) and used_model.strip():
                            used_model = used_model.strip()
                            model_changed = used_model != model_value[0]
                            model_value[0] = used_model
                    except Exception:
                        pass
                if not force and not model_changed and (model_only or now - meta_at[0] < meta_interval):
                    return
                meta_at[0] = now
                snapshot: Dict[str, Any] = {"agent_blocks": list(blocks_state["blocks"])}
                if model_value[0]:
                    snapshot["model"] = model_value[0]
                try:
                    meta_sender(snapshot)
                except Exception:
                    pass

        def _codex_flush() -> None:
            if not batch:
                return
            try:
                combined = "".join(batch)
                batch.clear()
                stream_sender(combined)
                stream_shared["last_chunk_time"] = time.time()
            except Exception:
                pass
            batch_at[0] = time.time()  # 重置 batch 时间以便下一轮

        def _codex_chunk_sender(chunk: str) -> None:
            line_buf[0] += chunk
            while "\n" in line_buf[0]:
                line, line_buf[0] = line_buf[0].split("\n", 1)
                stripped = line.strip()
                if not stripped:
                    continue
                try:
                    obj = json.loads(stripped)
                    if not stream_shared.get("session_id") and obj.get("type") == "thread.started":
                        sid = obj.get("thread_id")
                        if isinstance(sid, str) and sid:
                            stream_shared["session_id"] = sid
                            self._mark_agent_session_running("codex", sid)
                            if launch is not None:
                                launch.running(sid)
                            _codex_send_blocks_snapshot(force=True)
                    if codex_cli.codex_feed_agent_blocks(obj, blocks_state):
                        _codex_send_blocks_snapshot()
                    to_send = codex_cli.codex_stream_line_to_chunk(obj, stream_shared)
                    if to_send:
                        batch.append(to_send)
                        now = time.time()
                        if (
                            now - batch_at[0] >= batch_interval
                            or sum(len(s) for s in batch) >= batch_max_chars
                        ):
                            _codex_flush()
                except (json.JSONDecodeError, TypeError):
                    pass

        stop_reader = threading.Event()
        stream_for_shell: Optional[Any] = None
        if use_stream and stream_sender:
            stream_for_shell = _codex_chunk_sender

        try:
            # 与 exec_workspace_command 一致：run_via_user_shell（登录 shell / PTY + merge_noninteractive_exec_env）
            startup_checkpoint(launch, creating_process=True)
            proc, reader_thread, result_holder = run_via_user_shell(
                shell_cmd,
                str(cwd_path),
                env=origin_environment(dict(os.environ)),
                stream_sender=stream_for_shell,
                log_command=log_command,
                stop_event=stop_reader,
                # Codex NDJSON 为 UTF-8；中文 Windows 上 preferred_pipe_decode_encoding 常为 GBK，会乱码
                pipe_encoding="utf-8",
                **(policy.shell_options() if policy else {}),
            )
            if launch is not None:
                launch.publish_process(lambda authorized: interrupt_agent_process(proc, authorized),
                                       is_active=lambda: proc.poll() is None, session_id=resume_session_id or "")
            with self._active_process_lock:
                if task_id:
                    self._active_processes[task_id] = proc
            reader_thread.start()

            while True:
                if task_id and task_id in self._cancelled_tool_task_ids:
                    stop_reader.set()
                    try:
                        proc.terminate()
                    except Exception:
                        pass
                    raise RuntimeErrorResponse(499, "Codex agent task cancelled by user")

                now = time.time()
                if (now - stream_shared["last_chunk_time"]) >= stream_idle_timeout_seconds:
                    stop_reader.set()
                    try:
                        proc.terminate()
                    except Exception:
                        pass
                    break
                if max_total_seconds > 0 and (now - start_time) >= max_total_seconds:
                    stop_reader.set()
                    try:
                        proc.terminate()
                    except Exception:
                        pass
                    break

                if proc.poll() is not None:
                    break
                _codex_send_blocks_snapshot(model_only=True)
                time.sleep(0.2)

            if reader_thread is not None and reader_thread.is_alive():
                reader_thread.join(timeout=15)
            if use_stream and stream_sender:
                _codex_flush()
            _codex_send_blocks_snapshot(force=True)
            raw_stdout = result_holder.get("stdout", "")
            stderr_str = (result_holder.get("stderr", "") or "")[-24000:]
            exit_code = int(proc.returncode if proc is not None and proc.returncode is not None else -1)
        except FileNotFoundError:
            raise RuntimeErrorResponse(503, "`codex` executable not found on PATH") from None
        finally:
            self._unmark_agent_session_running("codex", resume_session_id)
            self._unmark_agent_session_running("codex", stream_shared.get("session_id"))
            with self._active_process_lock:
                if task_id and task_id in self._active_processes:
                    del self._active_processes[task_id]
                if task_id:
                    self._cancelled_tool_task_ids.discard(task_id)

        # raw_stdout / stderr_str / exit_code 已在 try 内由 result_holder 与 proc 得到
        # 从 NDJSON 中提取 thread_id（用于多轮 resume 与持久化），命名仍叫 session_id 供上层通用处理
        session_id = None
        if use_stream and stream_shared.get("session_id"):
            session_id = stream_shared.get("session_id")
        if not session_id:
            session_id = codex_cli.extract_codex_session_id(raw_stdout)
        if session_id and exit_code == 0:
            codex_cli.persist_codex_session(cwd_path, cwd_input or ".", session_id, prompt)
        # 从 NDJSON 中提取助手正文（agent_message item 的 text），供模型/用户使用
        stdout_str = codex_cli.extract_codex_stream_json_text(raw_stdout)
        if not stdout_str:
            stdout_str = raw_stdout[-24000:]
        else:
            stdout_str = stdout_str[-24000:]
        from ...executor.codex_quota import unsupported_subscription_quota
        result: Dict[str, Any] = {
            "ok": exit_code == 0,
            "stdout": stdout_str,
            "stderr": stderr_str,
            "exit_code": exit_code,
            "cwd": str(cwd_path),
            "executor_via_user_shell": True,
            "subscription_quota": unsupported_subscription_quota(
                "legacy_exec",
                "legacy_exec_unsupported",
                "Legacy codex exec mode does not support app-server account/rateLimits/read",
            ),
        }
        from ...executor.agent_errors import terminal_error
        _terminal = terminal_error(raw_stdout, stderr_str, exit_code)
        if _terminal:
            result["terminal_error"] = _terminal
            result["agent_ok"] = False
        agent_blocks = codex_cli.codex_stream_json_to_agent_blocks(raw_stdout)
        if agent_blocks:
            result["agent_blocks"] = agent_blocks
        if session_id:
            result["session_id"] = session_id
        # exec JSON 流不带模型：从会话 rollout 取实际使用的模型（start/continue 共用此路径）。
        try:
            _used_model = None
            if session_id:
                _used_model = codex_cli.codex_read_session_model(session_id)
            elif resume_session_id:
                _used_model = codex_cli.codex_read_session_model(resume_session_id)
            if isinstance(_used_model, str) and _used_model.strip():
                result["model"] = _used_model.strip()
        except Exception:
            pass
        return result

    @titled_read("codex")
    def list_codex_agent_sessions(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        """列出本执行端上的 Codex 原生会话（~/.codex/sessions 权威源），合并 .flops/codex_sessions.jsonl。"""
        if not codex_cli.codex_cli_available():
            raise RuntimeErrorResponse(503, "Codex CLI is not available on this executor (`codex` not on PATH)")
        cwd_input = str(payload.get("cwd") or "").strip()
        limit = max(1, min(int(payload.get("limit") or 20), 100))
        keyword = str(payload.get("keyword") or "").strip()
        running_only = bool(payload.get("running"))
        ua = self._parse_ts_to_epoch(payload.get("updated_after"))
        ub = self._parse_ts_to_epoch(payload.get("updated_before"))
        abs_cwd: Optional[str] = None
        if cwd_input:
            cwd_path = self._resolve_subagent_cwd(cwd_input)
            if not cwd_path.exists() or not cwd_path.is_dir():
                raise RuntimeErrorResponse(404, f"Workspace path does not exist or is not a directory: {cwd_path}")
            abs_cwd = str(cwd_path)
        running_ids = self._running_agent_session_ids("codex")
        native_sessions = codex_cli.codex_list_native_sessions(
            abs_cwd,
            keyword=keyword,
            updated_after=ua,
            updated_before=ub,
            running_ids=running_ids,
            limit=limit if not running_only else 100,
        )
        by_sid: Dict[str, Dict[str, Any]] = {}
        for item in native_sessions:
            sid = str(item.get("session_id") or "")
            if sid:
                by_sid[sid] = item
        # Fallback / supplement with Flops local index when native rollout dir is empty or absent.
        flops_root = Path(abs_cwd) if abs_cwd else self._workspace_root()
        flops_path = flops_root / ".flops" / "codex_sessions.jsonl"
        kw_low = keyword.lower()
        if flops_path.is_file():
            try:
                for line in flops_path.read_text(encoding="utf-8", errors="replace").splitlines()[-1000:]:
                    s = line.strip()
                    if not s:
                        continue
                    try:
                        entry = json.loads(s)
                    except (ValueError, TypeError):
                        continue
                    sid = str(entry.get("session_id") or "") if isinstance(entry, dict) else ""
                    if not sid or sid in by_sid:
                        continue
                    entry.update(read_explicit_title("codex", sid))
                    entry["running"] = sid in running_ids
                    entry.setdefault("source", "flops")
                    if kw_low and kw_low not in (
                        str(entry.get("title") or "") + " " + sid + " " + str(entry.get("prompt_preview") or entry.get("prompt") or "")
                    ).lower():
                        continue
                    by_sid[sid] = entry
            except OSError:
                pass
        sessions = list(by_sid.values())
        if running_only:
            sessions = [s for s in sessions if s.get("running")]
        sessions.sort(key=lambda x: str(x.get("updated_at") or x.get("created_at") or ""), reverse=True)
        has_native_root = codex_cli.codex_sessions_root().is_dir()
        return {
            "ok": True,
            "agent_type": "codex",
            "cwd": cwd_input or ".",
            "native_discovery": "native" if has_native_root else "flops_only_fallback",
            "sessions": sessions[:limit],
        }

    @titled_run("claude")
    def run_claude_agent(
        self,
        payload: Dict[str, Any],
        task_context: Optional[Dict[str, Any]] = None,
        stream_sender: Optional[Any] = None,
        task_id: Optional[str] = None,
        meta_sender: Optional[Any] = None,
    ) -> Dict[str, Any]:
        """Run Claude Code CLI agent in the workspace. When stream_sender is set, streams output via stream_sender(chunk).

        当 meta_sender 可用时，会周期性 send_meta({"agent_blocks": <快照>})，让前端把子 agent 的
        工具调用按主 agent 同款的结构化 block 实时渲染；定稿时 result["agent_blocks"] 落最终数组。
        """
        from ...executor.bg_task_registry import interrupt_agent_process
        from ...executor.running_agent_sessions import current_launch, startup_checkpoint

        launch = current_launch()
        if payload.get("_claude_control_v1"):
            return self._run_claude_control(payload, task_context, stream_sender, task_id, meta_sender)
        exe = claude_cli.resolve_claude_cli()
        if not exe:
            raise RuntimeErrorResponse(
                503,
                "Claude Code CLI is not available on this executor (`claude` not on PATH)",
            )
        prompt_value = payload.get("prompt")
        if not isinstance(prompt_value, str) or not prompt_value.strip():
            raise RuntimeErrorResponse(400, "prompt is required for local_claude_agent")
        prompt = prompt_value
        cwd_input = str(payload.get("cwd") or "").strip()
        stream_idle_timeout_seconds = _executor_timeout_seconds(payload.get("stream_idle_timeout_seconds"))
        max_total_seconds = _cursor_agent_total_cap_seconds(payload.get("timeout_seconds"))
        resume_session_id = str(payload.get("resume_session_id") or "").strip() or None
        resolved_claude_cwd = None
        if resume_session_id:
            # claude --resume 按 cwd 定位会话：自动改到该 session 真正所在的 cwd，
            # 避免调用方漏传/传错 cwd 导致 "No conversation found"（续接必须在原 cwd 下跑）。
            real_cwd = claude_cli.claude_find_session_cwd(resume_session_id)
            if real_cwd:
                rp = Path(real_cwd).resolve()
                if rp.is_dir():
                    if bool(payload.get("_shared_dispatch")):
                        ws_root = self._workspace_root().resolve()
                        if rp != ws_root and ws_root not in rp.parents:
                            raise RuntimeErrorResponse(403, "Shared dispatch working directory is outside workspace root")
                    resolved_claude_cwd = rp
        if resolved_claude_cwd is not None:
            cwd_path = resolved_claude_cwd
        elif resume_session_id and not cwd_input and bool(payload.get("_require_known_cwd")):
            raise RuntimeErrorResponse(
                400,
                "cwd_unknown: Claude session working directory is unknown; refusing to silently fall back to workspace root",
            )
        else:
            cwd_path = self._resolve_subagent_cwd_for_payload(cwd_input, payload)
        if not cwd_path.exists() or not cwd_path.is_dir():
            raise RuntimeErrorResponse(404, f"Workspace path does not exist or is not a directory: {cwd_path}")
        model = str(payload.get("model") or "").strip()
        shell_cmd = _build_claude_agent_shell_command(
            exe=exe,
            model=model,
            resume_session_id=resume_session_id,
            prompt=prompt,
            title=(payload.get("update_title", payload.get("title"))
                   if ("title" in payload or "update_title" in payload) and claude_cli.supports_session_name(exe) else None),
        )
        log_command = shell_cmd
        policy, shell_cmd = self._coding_command("claude", str(cwd_path), shell_cmd)
        if resume_session_id:
            # Single writer per session file: a one-shot process must not start
            # beside a live stream controller or another one-shot process.
            with self._claude_sessions_lock:
                manager = self._claude_controller(exe, recover_only=True)
                if manager is None:
                    claimed = self._claim_agent_session_running("claude", resume_session_id)
                else:
                    with manager.submission:
                        claimed = (not manager.is_live(resume_session_id)
                                   and self._claim_agent_session_running("claude", resume_session_id))
            if not claimed:
                return {"ok": False, "success": False, "agent_type": "claude", "session_id": resume_session_id,
                        "error_code": "subagent_session_busy", "delivery": {"status": "not_delivered"},
                        "error": "该 Claude 会话已有一个进程在本执行端写入，消息未送达；为避免两个进程同写一个会话，"
                                 "请等它结束后再续接。"}
        # 异步档（服务端 track=notify/none → background=true）：交给 bg_task_registry 托管，立即返回
        if bool(payload.get("background")):
            return self._run_agent_background(
                agent_kind="claude",
                cli_mod=claude_cli,
                payload=payload,
                shell_cmd=shell_cmd,
                log_command=log_command,
                **(policy.shell_options() if policy else {}),
                cwd_path=cwd_path,
                cwd_input=cwd_input,
                prompt=prompt,
                env=origin_environment(_claude_agent_env()),
                resume_session_id=resume_session_id,
                task_context=task_context,
                task_id=task_id,
            )
        proc: Optional[Any] = None
        result_holder: Dict[str, str] = {}
        start_time = time.time()
        stream_shared: Dict[str, Any] = {
            "last_chunk_time": start_time,
            "session_id": None,
        }
        reader_thread: Optional[threading.Thread] = None
        use_stream = bool(stream_sender) or bool(
            task_context
            and isinstance(task_context, dict)
            and str(task_context.get("task_id") or "").strip()
            and str(task_context.get("user_id") or "").strip()
            and str(task_context.get("device_id") or "").strip()
        )
        batch_interval = 0.02
        batch_max_chars = 2048
        line_buf: List[str] = [""]
        batch: List[str] = []
        batch_at = [start_time]
        # 结构化子 agent block（与主 agent 同构）：直播经 meta_sender 推 set:{agent_blocks}，定稿落 result
        blocks_state = claude_cli.claude_agent_blocks_init()
        meta_at = [start_time]
        meta_interval = 0.25

        def _claude_send_blocks_snapshot(force: bool = False) -> None:
            if not meta_sender:
                return
            now = time.time()
            if not force and (now - meta_at[0]) < meta_interval:
                return
            meta_at[0] = now
            try:
                meta_sender({"agent_blocks": list(blocks_state["blocks"])})
            except Exception:
                pass

        def _claude_flush() -> None:
            if not batch:
                return
            try:
                combined = "".join(batch)
                batch.clear()
                stream_sender(combined)
                stream_shared["last_chunk_time"] = time.time()
            except Exception:
                pass
            batch_at[0] = time.time()

        def _claude_chunk_sender(chunk: str) -> None:
            line_buf[0] += chunk
            while "\n" in line_buf[0]:
                line, line_buf[0] = line_buf[0].split("\n", 1)
                stripped = line.strip()
                if not stripped:
                    continue
                try:
                    obj = json.loads(stripped)
                    if not stream_shared.get("session_id"):
                        sid = obj.get("session_id")
                        if isinstance(sid, str) and sid:
                            with self._active_process_lock:
                                stream_shared["session_id"] = sid
                                if not stream_shared.get("tracking_closed"):
                                    self._running_agent_sessions.setdefault("claude", set()).add(sid)
                                    if launch is not None:
                                        launch.running(sid)
                    # system/init 第一行就带 model：立即经 meta 旁路推给前端，徽章开跑即点亮（不等收尾）
                    if not stream_shared.get("model_sent") and meta_sender:
                        _m = obj.get("model") if obj.get("type") == "system" else None
                        if not _m:
                            _msg_m = obj.get("message")
                            _m = _msg_m.get("model") if isinstance(_msg_m, dict) else None
                        if isinstance(_m, str) and _m:
                            stream_shared["model_sent"] = True
                            try:
                                meta_sender({"model": _m})
                            except Exception:
                                pass
                    if claude_cli.claude_feed_agent_blocks(obj, blocks_state):
                        _claude_send_blocks_snapshot()
                    # 子 agent 调 AskUserQuestion：headless 下会被当场取消、claude 随后还会继续"看起来被取消了…"。
                    # 一旦其取消结果落定（session 完整、可 resume），就让主循环立刻打断进程，不让它继续说话。
                    if not stream_shared.get("ask_uq_seen"):
                        _uq_tid = claude_cli.claude_obj_askuq_tool_id(obj)
                        if _uq_tid:
                            stream_shared["ask_uq_seen"] = True
                            stream_shared["ask_uq_tid"] = _uq_tid
                            stream_shared["ask_uq_seen_at"] = time.time()
                    elif not stream_shared.get("ask_uq_resolved"):
                        _uq_tid = stream_shared.get("ask_uq_tid")
                        _blk = blocks_state["tool_index"].get(_uq_tid) if _uq_tid else None
                        if _blk is not None and _blk.get("status") == "completed":
                            stream_shared["ask_uq_resolved"] = True
                    to_send = claude_cli.claude_stream_line_to_chunk(obj, stream_shared)
                    if to_send:
                        batch.append(to_send)
                        now = time.time()
                        if (
                            now - batch_at[0] >= batch_interval
                            or sum(len(s) for s in batch) >= batch_max_chars
                        ):
                            _claude_flush()
                except (json.JSONDecodeError, TypeError):
                    pass

        stop_reader = threading.Event()
        stream_for_shell: Optional[Any] = None
        if use_stream and stream_sender:
            stream_for_shell = _claude_chunk_sender

        def stop_claude() -> None:
            stop_reader.set()
            if proc is None or proc.poll() is not None:
                return
            try:
                if sys.platform == "win32":
                    # The PowerShell launcher waits for Claude. Terminating just
                    # the launcher would detach the still-writing child.
                    subprocess.run(["taskkill", "/T", "/F", "/PID", str(proc.pid)],
                                   capture_output=True, timeout=5, **windows_subprocess_kwargs())
                else:
                    proc.terminate()
            except (OSError, subprocess.TimeoutExpired):
                pass

        def release_session_claims() -> None:
            # Serialize release with the reader's discovery of a session ID.
            with self._active_process_lock:
                stream_shared["tracking_closed"] = True
                running = self._running_agent_sessions.get("claude")
                if running is not None:
                    for sid in (resume_session_id, stream_shared.get("session_id")):
                        if sid:
                            running.discard(sid)

        def release_after_exit() -> None:
            while proc.poll() is None:
                time.sleep(0.1)
            release_session_claims()

        try:
            _claude_env = _claude_agent_env()
            startup_checkpoint(launch, creating_process=True)
            proc, reader_thread, result_holder = run_via_user_shell(
                shell_cmd if policy or sys.platform == "win32" else "exec " + shell_cmd,
                str(cwd_path),
                env=origin_environment(_claude_env),
                stream_sender=stream_for_shell,
                log_command=log_command,
                stop_event=stop_reader,
                pipe_encoding="utf-8",
                **(policy.shell_options() if policy else {}),
            )
            if launch is not None:
                launch.publish_process(lambda authorized: interrupt_agent_process(proc, authorized),
                                       is_active=lambda: proc.poll() is None, session_id=resume_session_id or "")
            # Generic cancellation sets the flag. This loop owns process-tree
            # termination so the launcher cannot be stopped independently.
            reader_thread.start()

            while True:
                if task_id and task_id in self._cancelled_tool_task_ids:
                    stop_claude()
                    raise RuntimeErrorResponse(499, "Claude agent task cancelled by user")

                now = time.time()
                # AskUserQuestion 已被取消（或出现后 >3s 仍未落定的兜底）→ 立刻打断，不让 claude 继续说话
                if stream_shared.get("ask_uq_resolved") or (
                    stream_shared.get("ask_uq_seen")
                    and (now - stream_shared.get("ask_uq_seen_at", now)) > 3.0
                ):
                    stop_claude()
                    stream_shared["ask_uq_interrupted"] = True
                    break
                if (now - stream_shared["last_chunk_time"]) >= stream_idle_timeout_seconds:
                    stop_claude()
                    break
                if max_total_seconds > 0 and (now - start_time) >= max_total_seconds:
                    stop_claude()
                    break

                if proc.poll() is not None:
                    break
                time.sleep(0.2)

            if reader_thread is not None and reader_thread.is_alive():
                reader_thread.join(timeout=15)
            if use_stream and stream_sender:
                _claude_flush()
            _claude_send_blocks_snapshot(force=True)
            raw_stdout = result_holder.get("stdout", "")
            stderr_str = (result_holder.get("stderr", "") or "")[-24000:]
            exit_code = int(proc.returncode if proc is not None and proc.returncode is not None else -1)
        except FileNotFoundError:
            raise RuntimeErrorResponse(503, "`claude` executable not found on PATH") from None
        finally:
            if proc is None or proc.poll() is not None:
                release_session_claims()
            else:
                threading.Thread(target=release_after_exit, daemon=True,
                                 name="legacy-claude-exit").start()
            with self._active_process_lock:
                if task_id:
                    self._cancelled_tool_task_ids.discard(task_id)

        # 因 AskUserQuestion 被我们主动打断：进程被 terminate（exit_code≠0），但这不是失败——
        # 视作成功收尾，且要正常持久化 session（claude 已把会话写盘，可 resume 续接）。
        ask_uq_interrupted = bool(stream_shared.get("ask_uq_interrupted"))

        session_id = None
        if use_stream and stream_shared.get("session_id"):
            session_id = stream_shared.get("session_id")
        if not session_id:
            session_id = claude_cli.extract_claude_session_id(raw_stdout)
        if session_id and (exit_code == 0 or ask_uq_interrupted):
            claude_cli.persist_claude_session(cwd_path, cwd_input or ".", session_id, prompt)
        stdout_str = claude_cli.extract_claude_stream_json_text(raw_stdout)
        if not stdout_str:
            stdout_str = raw_stdout[-24000:]
        else:
            stdout_str = stdout_str[-24000:]
        result: Dict[str, Any] = {
            "ok": exit_code == 0 or ask_uq_interrupted,
            "stdout": stdout_str,
            "stderr": stderr_str,
            "exit_code": exit_code,
            "cwd": str(cwd_path),
            "executor_via_user_shell": True,
        }
        from ...executor.agent_errors import terminal_error
        _terminal = terminal_error(raw_stdout, stderr_str, exit_code)
        if _terminal:
            result["terminal_error"] = _terminal
            result["agent_ok"] = False
        agent_blocks = claude_cli.claude_stream_json_to_agent_blocks(raw_stdout)
        if agent_blocks:
            # 子 agent 在用 AskUserQuestion 提问 → 结构化暴露，供主 agent 用 ask_user_question 桥接给用户
            pq = claude_cli.claude_extract_pending_question(agent_blocks)
            if pq:
                result["pending_question"] = pq
                # 截掉 AskUserQuestion 之后的"看起来被取消了…"废话，子 agent 卡只停在提问
                agent_blocks = claude_cli.claude_truncate_blocks_at_askuq(agent_blocks)
                result["interrupted_for_question"] = True
            result["agent_blocks"] = agent_blocks
        if session_id:
            result["session_id"] = session_id
        # 本次会话实际用的模型（system/init 或 assistant message.model），卡片头部显示
        _used_model = claude_cli.extract_claude_model(raw_stdout)
        if _used_model:
            result["model"] = _used_model
        # 续接未命中 session：给出结构化、准确的失败原因，避免上层瞎猜"连接断了"
        if exit_code != 0 and not ask_uq_interrupted and resume_session_id and claude_cli.claude_stdout_indicates_session_not_found(raw_stdout):
            located = claude_cli.claude_find_session_cwd(resume_session_id)
            result["error_code"] = "session_not_found"
            if located:
                result["session_real_cwd"] = located
                result["error"] = (
                    f"claude 未能 resume 该 session（{resume_session_id}）。该会话实际在 cwd={located}；"
                    f"已自动改到该 cwd 重试仍失败——可能 claude 版本/索引问题，建议用 subagent_start 新开。"
                )
            else:
                suggestions = claude_cli.claude_suggest_session_ids(resume_session_id)
                base = (
                    f"claude 未找到该 session（{resume_session_id}）：本执行端 ~/.claude 下不存在该会话文件，"
                    f"session_id 可能记错/已过期/属于其它执行端。注意：这是会话查找失败，**不是连接断开**。"
                )
                if suggestions:
                    result["suggested_session_ids"] = suggestions
                    result["error"] = (
                        base
                        + f" 近似匹配（很可能你记错了一两个字符）：{suggestions}。"
                        f"请用最接近的那个**重试 subagent_continue 以复用上下文**，不要直接改用 subagent_start 丢掉已有上下文。"
                    )
                else:
                    result["error"] = (
                        base + " 请先用 subagent_find_sessions 核对正确的 session_id，再 subagent_continue 续接（复用上下文）。"
                    )
        return result

    def _claim_agent_session_running(self, agent_type: str, session_id: str) -> bool:
        """Atomically mark a session running; False if a writer already holds it."""
        with self._active_process_lock:
            running = self._running_agent_sessions.setdefault(agent_type, set())
            if str(session_id) in running:
                return False
            running.add(str(session_id))
            return True

    def _mark_agent_session_running(self, agent_type: str, session_id: Optional[str]) -> None:
        if not session_id:
            return
        with self._active_process_lock:
            self._running_agent_sessions.setdefault(agent_type, set()).add(str(session_id))

    def _unmark_agent_session_running(self, agent_type: str, session_id: Optional[str]) -> None:
        if not session_id:
            return
        with self._active_process_lock:
            s = self._running_agent_sessions.get(agent_type)
            if s:
                s.discard(str(session_id))

    def _running_agent_session_ids(self, agent_type: str) -> Set[str]:
        with self._active_process_lock:
            result = set(self._running_agent_sessions.get(agent_type) or set())
        manager = self._codex_sessions
        if agent_type == "codex" and manager:
            result.update(sid for sid, owner in list(manager.owners.items()) if owner.active)
        claude_manager = self._claude_sessions
        if agent_type == "claude" and claude_manager:
            result.update(claude_manager.running_session_ids())
        agy_manager = self._agy_sessions
        if agent_type == "agy" and agy_manager:
            result.update(agy_manager.running_session_ids())
        return result

    @titled_read("agy")
    def list_agy_agent_sessions(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        """List AGY native brain transcripts merged with live ACP owners and Flops-started records."""
        cwd_input = str(payload.get("cwd") or "").strip()
        limit = max(1, min(int(payload.get("limit") or 20), 100))
        keyword = str(payload.get("keyword") or "").strip()
        running_only = bool(payload.get("running"))
        ua = self._parse_ts_to_epoch(payload.get("updated_after"))
        ub = self._parse_ts_to_epoch(payload.get("updated_before"))
        abs_cwd: Optional[str] = None
        if cwd_input:
            cwd_path = self._resolve_subagent_cwd(cwd_input)
            if not cwd_path.exists() or not cwd_path.is_dir():
                raise RuntimeErrorResponse(404, f"Workspace path does not exist or is not a directory: {cwd_path}")
            abs_cwd = str(cwd_path)
        running_ids = self._running_agent_session_ids("agy")
        native_sessions = agy_cli.agy_list_native_sessions(
            keyword=keyword,
            updated_after=ua,
            updated_before=ub,
            running_ids=running_ids,
            limit=limit if not running_only else 100,
        )
        # Merge known real cwd/model from live ACP owners and .flops/agy_sessions.jsonl.
        live_owners = getattr(self._agy_sessions, "owners", None) or {}
        flops_root = Path(abs_cwd) if abs_cwd else self._workspace_root()
        flops_path = flops_root / ".flops" / "agy_sessions.jsonl"
        flops_by_sid: Dict[str, Dict[str, Any]] = {}
        if flops_path.is_file():
            try:
                for line in flops_path.read_text(encoding="utf-8", errors="replace").splitlines()[-1000:]:
                    s = line.strip()
                    if not s:
                        continue
                    try:
                        row = json.loads(s)
                    except (ValueError, TypeError):
                        continue
                    sid = str(row.get("session_id") or "") if isinstance(row, dict) else ""
                    if sid:
                        flops_by_sid[sid] = row
            except OSError:
                pass
        by_sid: Dict[str, Dict[str, Any]] = {}
        # Also consult persisted ACP ledger for Flops-started AGY sessions (survives Core restarts).
        agy_ledger = getattr(self._agy_sessions, "ledger", None)
        if agy_ledger is None:
            try:
                recovered = self._agy_controller("", recover_only=True)
                agy_ledger = getattr(recovered, "ledger", None) if recovered is not None else None
            except Exception:
                agy_ledger = None
        for item in native_sessions:
            sid = str(item.get("session_id") or "")
            if not sid:
                continue
            owner = live_owners.get(sid)
            if owner is not None and getattr(owner, "cwd", ""):
                item["cwd"] = str(owner.cwd)
            elif agy_ledger is not None:
                try:
                    lrow = agy_ledger.get("session:" + sid)
                    if isinstance(lrow, dict) and lrow.get("cwd"):
                        item["cwd"] = str(lrow["cwd"])
                except Exception:
                    pass
            if not item.get("cwd") and sid in flops_by_sid and flops_by_sid[sid].get("cwd"):
                item["cwd"] = str(flops_by_sid[sid]["cwd"])
            if abs_cwd and item.get("cwd") and item["cwd"] != abs_cwd:
                continue
            by_sid[sid] = item
        kw_low = keyword.lower()
        for sid, row in flops_by_sid.items():
            if sid in by_sid:
                continue
            e = dict(row)
            e.update(read_explicit_title("agy", sid))
            e["running"] = sid in running_ids
            e.setdefault("source", "flops")
            if kw_low and kw_low not in (
                str(e.get("title") or "") + " " + sid + " " + str(e.get("prompt_preview") or "")
            ).lower():
                continue
            by_sid[sid] = e
        out = list(by_sid.values())
        for r in out:
            r["cwd_unknown"] = not bool(str(r.get("cwd") or "").strip())
        if running_only:
            out = [r for r in out if r.get("running")]
        out.sort(key=lambda r: str(r.get("updated_at") or r.get("created_at") or ""), reverse=True)
        has_brain = agy_cli.agy_brain_root().is_dir()
        return {
            "ok": True,
            "agent_type": "agy",
            "cwd": cwd_input or ".",
            "native_discovery": "native_transcript" if has_brain else "flops_only_fallback",
            "sessions": out[:limit],
            "note": "AGY 原生 transcript.jsonl 不记录标题与工作目录；外部会话标记 cwd_unknown 时直调续接不会静默回退默认工作区。",
        }

    @titled_read("agy")
    def get_agy_agent_session(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        """Read an AGY session's obtainable work blocks (live ACP stream, native transcript, or durable ACP snapshot)."""
        if payload.get("mode") == "metadata":
            from ...executor.session_metadata import read_session_metadata
            return read_session_metadata("agy", str(payload.get("session_id") or "").strip())
        session_id = str(payload.get("session_id") or "").strip()
        if not session_id:
            raise RuntimeErrorResponse(400, "session_id is required for subagent_get_session")
        rounds_mode = str(payload.get("rounds_mode") or "all").strip().lower()
        running = session_id in self._running_agent_session_ids("agy")

        # 1) Live ACP owner (streaming or recently completed) + durable ACP ledger snapshot
        acp_view: Optional[Dict[str, Any]] = None
        manager = self._agy_sessions
        if manager is None:
            try:
                manager = self._agy_controller("", recover_only=True)
            except Exception:
                manager = None
        if manager is not None:
            try:
                acp_view = manager.read_session_view(session_id, rounds_mode=rounds_mode)
            except Exception:
                acp_view = None

        # 2) Native on-disk AGY transcript.jsonl (survives restarts & covers headless/historical rounds)
        is_running = bool((acp_view and acp_view.get("running")) or running)
        transcript_view = agy_cli.agy_read_native_session(
            session_id, rounds_mode=rounds_mode, running=is_running,
        )

        data: Optional[Dict[str, Any]] = None
        if acp_view and acp_view.get("content_source") in ("agy.acp.live", "agy.acp.session"):
            live_blocks = acp_view.get("agent_blocks") or []
            if live_blocks:
                data = dict(acp_view)
                # Prefer authoritative executed model from transcript when available.
                if transcript_view and transcript_view.get("model"):
                    data["model"] = transcript_view["model"]
            elif transcript_view and (transcript_view.get("agent_blocks") or not is_running):
                data = dict(transcript_view)
                data["running"] = is_running
                if not data.get("model") and acp_view.get("model"):
                    data["model"] = acp_view["model"]
            else:
                data = dict(acp_view)
        elif transcript_view:
            data = dict(transcript_view)
            data["running"] = is_running
            if not data.get("model") and acp_view and acp_view.get("model"):
                data["model"] = acp_view["model"]
        elif acp_view:
            data = dict(acp_view)

        if not data:
            return {
                "ok": False,
                "agent_type": "agy",
                "session_id": session_id,
                "error_code": "agy_session_not_found",
                "error": f"AGY session not found: {session_id}",
                "agent_blocks": [],
            }

        all_blocks = data.pop("agent_blocks", []) or []

        def _int(v, d=0):
            try:
                return int(v)
            except (TypeError, ValueError):
                return d

        selection = claude_cli.claude_select_agent_blocks(
            all_blocks,
            mode=str(payload.get("mode") or "outline"),
            offset=_int(payload.get("offset")),
            limit=_int(payload.get("limit")),
            tail=_int(payload.get("tail")),
            keyword=str(payload.get("keyword") or ""),
            context=_int(payload.get("context")),
        )
        data.update({"ok": True, "agent_type": "agy", "running": is_running, **selection})
        return data

    @staticmethod
    def _parse_ts_to_epoch(raw: Any) -> float:
        """把 updated_after/before 解析为 epoch 秒：支持 epoch 数字 / ISO8601 / YYYY-MM-DD。"""
        if raw is None or (isinstance(raw, str) and not raw.strip()):
            return 0.0
        if isinstance(raw, (int, float)):
            return float(raw)
        s = str(raw).strip()
        try:
            return float(s)
        except ValueError:
            pass
        for fmt in ("%Y-%m-%dT%H:%M:%S", "%Y-%m-%dT%H:%M", "%Y-%m-%d %H:%M:%S", "%Y-%m-%d"):
            try:
                return time.mktime(time.strptime(s.replace("Z", "").split(".")[0], fmt))
            except ValueError:
                continue
        return 0.0

    @titled_read("claude")
    def list_claude_agent_sessions(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        """实时列出本执行端 claude 原生会话（~/.claude/projects 权威源），支持 keyword/时间/running 过滤。

        cwd 给定则限定该项目；不给则跨所有项目。回退：原生目录不存在时读 .flops 索引。
        """
        if not claude_cli.claude_cli_available():
            raise RuntimeErrorResponse(503, "Claude Code CLI is not available on this executor (`claude` not on PATH)")
        cwd_input = str(payload.get("cwd") or "").strip()
        limit = max(1, min(int(payload.get("limit") or 20), 100))
        keyword = str(payload.get("keyword") or "").strip()
        running_only = bool(payload.get("running"))
        ua = self._parse_ts_to_epoch(payload.get("updated_after"))
        ub = self._parse_ts_to_epoch(payload.get("updated_before"))
        abs_cwd: Optional[str] = None
        if cwd_input:
            cwd_path = self._resolve_subagent_cwd(cwd_input)
            if not cwd_path.exists() or not cwd_path.is_dir():
                raise RuntimeErrorResponse(404, f"Workspace path does not exist or is not a directory: {cwd_path}")
            abs_cwd = str(cwd_path)
        running_ids = self._running_agent_session_ids("claude")
        sessions = claude_cli.claude_list_native_sessions(
            abs_cwd,
            keyword=keyword,
            updated_after=ua,
            updated_before=ub,
            running_ids=running_ids,
            limit=limit if not running_only else 100,
        )
        if running_only:
            sessions = [s for s in sessions if s.get("running")][:limit]
        return {"ok": True, "cwd": cwd_input or ".", "agent_type": "claude", "native_discovery": "native", "sessions": sessions}

    @titled_read("claude")
    def get_claude_agent_session(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        """读取某 claude 会话 transcript，按 mode 取子集（outline/range/grep/full）避免长会话全量过线。"""
        if payload.get("mode") == "metadata":
            from ...executor.session_metadata import read_session_metadata
            return read_session_metadata("claude", str(payload.get("session_id") or "").strip())
        if not claude_cli.claude_cli_available():
            raise RuntimeErrorResponse(503, "Claude Code CLI is not available on this executor (`claude` not on PATH)")
        session_id = str(payload.get("session_id") or "").strip()
        if not session_id:
            raise RuntimeErrorResponse(400, "session_id is required for subagent_get_session")
        cwd_input = str(payload.get("cwd") or "").strip()
        abs_cwd: Optional[str] = None
        if cwd_input:
            cwd_path = self._resolve_subagent_cwd(cwd_input)
            if cwd_path.exists() and cwd_path.is_dir():
                abs_cwd = str(cwd_path)
        # rounds_mode：弹窗查看默认 'current'（只回当前轮，修"运行中显示的不是当前轮"+ 长会话过线）；
        # agent 自己的 subagent_get_session 不传 → 'all'（保持原行为不变）。'current'/'all' 见 claude_cli。
        _rounds_mode = str(payload.get("rounds_mode") or "all").strip().lower()
        data = claude_cli.claude_read_native_session(abs_cwd, session_id, rounds_mode=_rounds_mode)
        if not data:
            return {"ok": False, "error": f"Claude session not found: {session_id}", "session_id": session_id}
        all_blocks = data.pop("agent_blocks", []) or []

        def _int(v, d=0):
            try:
                return int(v)
            except (TypeError, ValueError):
                return d

        selection = claude_cli.claude_select_agent_blocks(
            all_blocks,
            mode=str(payload.get("mode") or "outline"),
            offset=_int(payload.get("offset")),
            limit=_int(payload.get("limit")),
            tail=_int(payload.get("tail")),
            keyword=str(payload.get("keyword") or ""),
            context=_int(payload.get("context")),
        )
        running = session_id in self._running_agent_session_ids("claude")
        data.update({"ok": True, "agent_type": "claude", "running": running, **selection})
        return data

    @titled_read("cursor")
    def get_cursor_agent_session(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        """读取某 cursor 会话转写（~/.cursor/projects/<slug>/agent-transcripts/<sid>/<sid>.jsonl），按 mode
        取子集。与 get_claude_agent_session 同形：block schema 对齐 → runtime/服务端/前端全部复用。"""
        if payload.get("mode") == "metadata":
            from ...executor.session_metadata import read_session_metadata
            return read_session_metadata("cursor", str(payload.get("session_id") or "").strip())
        session_id = str(payload.get("session_id") or "").strip()
        if not session_id:
            raise RuntimeErrorResponse(400, "session_id is required for subagent_get_session")
        cwd_input = str(payload.get("cwd") or "").strip()
        abs_cwd: Optional[str] = None
        if cwd_input:
            cwd_path = self._resolve_subagent_cwd(cwd_input)
            if cwd_path.exists() and cwd_path.is_dir():
                abs_cwd = str(cwd_path)
        # rounds_mode：弹窗默认 'current'（只回当前轮，最后一个真实 user 边界→末尾）；agent 自取不传→'all'。
        _rounds_mode = str(payload.get("rounds_mode") or "all").strip().lower()
        data = cursor_cli.cursor_read_native_session(abs_cwd, session_id, rounds_mode=_rounds_mode)
        if not data:
            return {
                "ok": False,
                "error": f"Cursor session not found: {session_id}",
                "session_id": session_id,
                "agent_type": "cursor",
            }
        all_blocks = data.pop("agent_blocks", []) or []

        def _int(v, d=0):
            try:
                return int(v)
            except (TypeError, ValueError):
                return d

        # 复用 claude 的 block 选择器（schema 通用：text/thinking/tool），mode=outline/range/grep/full
        selection = claude_cli.claude_select_agent_blocks(
            all_blocks,
            mode=str(payload.get("mode") or "outline"),
            offset=_int(payload.get("offset")),
            limit=_int(payload.get("limit")),
            tail=_int(payload.get("tail")),
            keyword=str(payload.get("keyword") or ""),
            context=_int(payload.get("context")),
        )
        running = session_id in self._running_agent_session_ids("cursor")
        data.update({"ok": True, "agent_type": "cursor", "running": running, **selection})
        return data

    @titled_read("codex")
    def get_codex_agent_session(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        """读取某 codex 会话 rollout（~/.codex/sessions/YYYY/MM/DD/rollout-<ISO>-<uuid>.jsonl），按 mode
        取子集。与 get_cursor_agent_session/get_claude_agent_session 同形：block schema 对齐 →
        runtime/服务端/前端全部复用。payload 的 session_id 即 thread_id（文件名尾段 uuid）。"""
        if payload.get("mode") == "metadata":
            from ...executor.session_metadata import read_session_metadata
            return read_session_metadata("codex", str(payload.get("session_id") or "").strip())
        session_id = str(payload.get("session_id") or "").strip()
        if not session_id:
            raise RuntimeErrorResponse(400, "session_id is required for subagent_get_session")
        cwd_input = str(payload.get("cwd") or "").strip()
        abs_cwd: Optional[str] = None
        if cwd_input:
            cwd_path = self._resolve_subagent_cwd(cwd_input)
            if cwd_path.exists() and cwd_path.is_dir():
                abs_cwd = str(cwd_path)
        # rounds_mode：弹窗默认 'current'（只回当前轮，最后一个真实 user 边界→末尾）；agent 自取不传→'all'。
        _rounds_mode = str(payload.get("rounds_mode") or "all").strip().lower()
        data = codex_cli.codex_read_native_session(abs_cwd, session_id, rounds_mode=_rounds_mode)
        if not data:
            return {
                "ok": False,
                "error": f"Codex session not found: {session_id}",
                "session_id": session_id,
                "agent_type": "codex",
            }
        all_blocks = data.pop("agent_blocks", []) or []

        def _int(v, d=0):
            try:
                return int(v)
            except (TypeError, ValueError):
                return d

        # 复用 claude 的 block 选择器（schema 通用：text/thinking/tool），mode=outline/range/grep/full
        selection = claude_cli.claude_select_agent_blocks(
            all_blocks,
            mode=str(payload.get("mode") or "outline"),
            offset=_int(payload.get("offset")),
            limit=_int(payload.get("limit")),
            tail=_int(payload.get("tail")),
            keyword=str(payload.get("keyword") or ""),
            context=_int(payload.get("context")),
        )
        running = session_id in self._running_agent_session_ids("codex")
        data.update({"ok": True, "agent_type": "codex", "running": running, **selection})
        return data

    def _conv_crypto_lock(self, conversation_id: str) -> threading.Lock:
        """取该对话的拉取锁（首用即建）。同一对话的并发 _fetch 串行化 → 合并成一次 GET。"""
        with self._conv_crypto_locks_guard:
            lk = self._conv_crypto_locks.get(conversation_id)
            if lk is None:
                lk = threading.Lock()
                self._conv_crypto_locks[conversation_id] = lk
            return lk

    def submit_conversation_access_decision(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        """档 B 授权解密桥（WP3）：renderer 弹的授权卡上用户点了允许/拒绝。

        允许时要现场解出目标对话 D 的 K_conv。D 可能是：普通加密对话（有自己的 k_conv_blob）、
        已 mint 的 direct 子对话（同上）、或尚未 mint 的加密子对话（钥匙在父对话 meta 里，
        走 _resolve_child_kconv_via_parent 绕行）。三条都不通就直接报错，绝不发一个没有
        wire 的 approve 让服务端 400 —— 那样用户以为授权成功了，实际 agent 永远读不到。
        """
        session = self._load_session_or_raise()
        request_id = str(payload.get("request_id") or "").strip()
        decision = str(payload.get("decision") or "").strip().lower()
        requester = str(payload.get("requester_conversation_id") or "").strip()
        target = str(payload.get("target_conversation_id") or "").strip()
        if not request_id:
            raise RuntimeErrorResponse(400, "request_id is required")
        if decision not in ("approve", "reject"):
            raise RuntimeErrorResponse(400, "decision must be approve or reject")
        if not requester:
            raise RuntimeErrorResponse(400, "requester_conversation_id is required")

        target_k = None
        requester_k = None
        # 本次要不要目标对话的 K_conv。use_agent 档（agent 想用另一个 agent 的身份新开子对话）
        # **压根没有目标对话** —— 只给 target_agent_id，此时不能再硬要 target_conversation_id，
        # 否则这类授权在 Core 这一层就被 400 掉了（服务端那边 need_conv_key=false 已表达此意）。
        need_conv_key = bool(payload.get("need_conv_key", True)) and bool(target)
        if decision == "approve":
            if not target and not bool(payload.get("need_agent_key")):
                raise RuntimeErrorResponse(400, "target_conversation_id is required for approve")
            if need_conv_key:
                target_k = self._resolve_kconv_for_conversation(session, target)
                if target_k is None:
                    raise RuntimeErrorResponse(
                        400, "拿不到目标对话的密钥（可能已被删除，或不在当前账号下）"
                    )
            try:
                from ...client.srp_client import get_cached_kconv
                requester_k = get_cached_kconv(requester)
            except Exception:
                requester_k = None
        # 发起方绑定加密 agent：续起 run 入口 unwrap_request_keys 要求 k_agent_wire，缺则 400 被吞、
        # 续起 run 永不执行（点允许后卡「提交中」、agent 不继续的根因）。一并解出发起方 K_agent 带上。
        requester_kagent = None
        if decision == "approve":
            try:
                requester_kagent = self._resolve_kagent_for_conv(session, requester)
            except Exception:
                requester_kagent = None
        # **目标**侧 K_agent：驱动目标对话的 run 要它（与 target K_conv 对称）。只在服务端授权卡说
        # need_agent_key 时才解 —— 同 agent 的常见情形服务端自己就能从 ambient/keystash 取到，不必打扰本机。
        # 两档取钥：有目标对话 → 按对话解它 bound agent 的钥；use_agent 档（只有 target_agent_id、
        # 还没有目标对话）→ 按 agent_id 直取。target_agent_id 是服务端给的权威值，优先用它。
        target_kagent = None
        if decision == "approve" and bool(payload.get("need_agent_key")):
            target_agent_id = str(payload.get("target_agent_id") or "").strip()
            try:
                if target_agent_id:
                    target_kagent = self._resolve_kagent_by_agent_id(session, target_agent_id)
                if target_kagent is None and target:
                    target_kagent = self._resolve_kagent_for_conv(session, target)
            except Exception:
                target_kagent = None
            if target_kagent is None:
                # 不拦授权：服务端已改成"受理 approve 但回包标 agent_key_missing"，让 agent 侧拿到
                # 结构化信号。这里只留一行日志便于定位（多为非加密 agent 或 K_user 缺失）。
                print(
                    f"[conv-access] need_agent_key 但拿不到目标 K_agent"
                    f" agent_id={target_agent_id!r} target={target!r}",
                    file=sys.stderr, flush=True,
                )
        return self.client_remote.submit_conversation_access_decision(
            base_url=session.server_base_url,
            access_token=session.access_token,
            device_id=session.device_id,
            requester_conversation_id=requester,
            request_id=request_id,
            decision=decision,
            target_conversation_id=target,
            target_kconv_bytes=target_k,
            target_kagent_bytes=target_kagent,
            requester_kconv_bytes=requester_k,
            requester_kagent_bytes=requester_kagent,
        )

    def submit_conversation_titles_decision(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        """批量标题解密授权（list_conversations 触发）：renderer 弹的批量授权卡上用户点了允许/拒绝。

        允许时用 K_user 逐个解出这些加密对话的标题明文打包上送。每条：取 meta → 解出该对话 K_conv
        （_resolve_kconv_for_conversation：缓存/自己 blob/父镜像绕行）→ 用它解 title_ciphertext。
        单条拿不到钥匙/解不开就静默跳过，不阻断整批。服务端没有 K_user、不解标题，只短驻留缓存客户端
        解好的明文（5min TTL）。明文钥匙不出本机。"""
        session = self._load_session_or_raise()
        request_id = str(payload.get("request_id") or "").strip()
        decision = str(payload.get("decision") or "").strip().lower()
        requester = str(payload.get("requester_conversation_id") or "").strip()
        target_ids = payload.get("target_ids") if isinstance(payload.get("target_ids"), list) else []
        if not request_id:
            raise RuntimeErrorResponse(400, "request_id is required")
        if decision not in ("approve", "reject"):
            raise RuntimeErrorResponse(400, "decision must be approve or reject")
        if not requester:
            raise RuntimeErrorResponse(400, "requester_conversation_id is required")

        titles = []
        requester_k = None
        if decision == "approve":
            import base64 as _b64
            import json as _json
            from ...client.srp_client import _aes_gcm_decrypt, get_cached_kconv
            # 批量下发：一次取回全部隐藏对话 {id,title_ciphertext,k_conv_blob}，本地批量解密，
            # 避免逐条 get_conversation_meta（50 条 = 50~100 次往返 → 1 次）。缺批量则回落逐条。
            _batch = None
            try:
                _r = self.client_remote.get_conversation_titles_request_targets(
                    base_url=session.server_base_url,
                    access_token=session.access_token,
                    device_id=session.device_id,
                    conversation_id=requester,
                    request_id=request_id,
                )
                if isinstance(_r, dict) and isinstance(_r.get("targets"), list):
                    _batch = _r["targets"]
            except Exception:
                _batch = None
            if _batch:
                for t in _batch:
                    if not isinstance(t, dict):
                        continue
                    cid = str(t.get("id") or "").strip()
                    ct = t.get("title_ciphertext")
                    if not cid or not ct:
                        continue
                    # 用请求里带的 blob 就地解 K_conv（不再 fetch meta）；无自带 blob 的子对话回落逐条。
                    _syn = {"k_conv_blob": t.get("k_conv_blob") or "", "k_conv_parent": t.get("k_conv_parent") or ""}
                    k = self._resolve_kconv_for_conversation(session, cid, meta=_syn if _syn.get("k_conv_blob") else None)
                    if k is None:
                        continue
                    try:
                        title = _json.loads(_aes_gcm_decrypt(_b64.b64decode(ct), k).decode("utf-8"))
                        if isinstance(title, str):
                            titles.append({"conversation_id": cid, "title": title})
                    except Exception:
                        continue
            else:
                # 回落：逐条 fetch meta + 解密（老路径，慢；无批量下发时兜底，保证不回归）。
                for raw in target_ids:
                    cid = str(raw or "").strip()
                    if not cid:
                        continue
                    try:
                        meta = self.client_remote.get_conversation_meta(
                            base_url=session.server_base_url,
                            access_token=session.access_token,
                            device_id=session.device_id,
                            conversation_id=cid,
                        )
                    except Exception:
                        continue
                    ct = meta.get("title_ciphertext") if isinstance(meta, dict) else None
                    if not ct:
                        continue
                    k = self._resolve_kconv_for_conversation(session, cid, meta=meta)
                    if k is None:
                        continue
                    try:
                        title = _json.loads(_aes_gcm_decrypt(_b64.b64decode(ct), k).decode("utf-8"))
                        if isinstance(title, str):
                            titles.append({"conversation_id": cid, "title": title})
                    except Exception:
                        continue
            try:
                requester_k = get_cached_kconv(requester)
            except Exception:
                requester_k = None
        # 发起方绑定加密 agent：续起 run 入口要 k_agent_wire，缺则 400 被吞、续起不执行（同 access）。
        requester_kagent = None
        if decision == "approve":
            try:
                requester_kagent = self._resolve_kagent_for_conv(session, requester)
            except Exception:
                requester_kagent = None
        return self.client_remote.submit_conversation_titles_decision(
            base_url=session.server_base_url,
            access_token=session.access_token,
            device_id=session.device_id,
            requester_conversation_id=requester,
            request_id=request_id,
            decision=decision,
            titles=titles,
            requester_kconv_bytes=requester_k,
            requester_kagent_bytes=requester_kagent,
        )

    def mint_child_kconv(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        """eager-mint（WP3）：服务端刚 spawn 一条加密子对话，趁本端此刻手里有父对话的
        K_conv，立刻把它 mint 成 direct（k_conv_blob = AES-GCM(child_K_conv, K_user)）。

        全程静默、失败不抛给用户：这只是把「用户真正打开该子对话时才会做的自愈」提前到
        spawn 瞬间，没做成也不影响正确性，只是少了那点提前量。所以各种拿不到的情况都
        返回 {ok: True, minted: False, reason}，让 renderer 安静地跳过。
        """
        session = self._load_session_or_raise()
        child_id = str(payload.get("child_conversation_id") or "").strip()
        if not child_id:
            raise RuntimeErrorResponse(400, "child_conversation_id is required")
        if not session.k_user_base64:
            return {"ok": True, "minted": False, "reason": "no_kuser"}
        try:
            meta = self.client_remote.get_conversation_meta(
                base_url=session.server_base_url,
                access_token=session.access_token,
                device_id=session.device_id,
                conversation_id=child_id,
            )
        except Exception:
            return {"ok": True, "minted": False, "reason": "meta_fetch_failed"}
        if not isinstance(meta, dict) or not meta.get("encrypted"):
            return {"ok": True, "minted": False, "reason": "not_encrypted"}
        # 已有自己的 blob = 已经 direct（端点本身幂等，但没必要白跑一趟网络）
        if meta.get("k_conv_blob"):
            return {"ok": True, "minted": False, "reason": "already_direct"}
        if not str(meta.get("k_conv_parent") or "").strip():
            return {"ok": True, "minted": False, "reason": "not_a_child"}
        child_k = self._resolve_kconv_for_conversation(session, child_id, meta=meta)
        if child_k is None:
            return {"ok": True, "minted": False, "reason": "no_parent_key"}
        try:
            import base64 as _b64
            from ...client.srp_client import wrap_kconv_blob_for_user

            blob = wrap_kconv_blob_for_user(child_k, _b64.b64decode(session.k_user_base64))
        except Exception:
            return {"ok": True, "minted": False, "reason": "wrap_failed"}
        try:
            self.client_remote.upgrade_encrypted_kconv(
                base_url=session.server_base_url,
                access_token=session.access_token,
                device_id=session.device_id,
                conversation_id=child_id,
                k_conv_blob=blob,
            )
        except Exception:
            return {"ok": True, "minted": False, "reason": "upgrade_failed"}
        return {"ok": True, "minted": True}

    def _resolve_kconv_for_conversation(
        self, session: Session, conversation_id: str, meta: Optional[Dict[str, Any]] = None
    ) -> Optional[bytes]:
        """解出任意一条自有加密对话的 K_conv。与 flops-chat-ui/crypto/access.js 的
        resolveKConvForConversation 同构：缓存 → 自己的 k_conv_blob → 父镜像绕行。
        三条都不通返回 None（不要假装拿到了）。"""
        cid = str(conversation_id or "").strip()
        if not cid:
            return None
        try:
            from ...client.srp_client import (
                derive_kconv_from_blob, get_cached_kconv, set_cached_kconv,
            )
        except Exception:
            return None
        cached = get_cached_kconv(cid)
        if cached is not None:
            return cached
        if meta is None:
            try:
                meta = self.client_remote.get_conversation_meta(
                    base_url=session.server_base_url,
                    access_token=session.access_token,
                    device_id=session.device_id,
                    conversation_id=cid,
                )
            except Exception:
                return None
        if not isinstance(meta, dict) or not session.k_user_base64:
            return None
        import base64 as _b64
        k_user_bytes = _b64.b64decode(session.k_user_base64)
        if meta.get("k_conv_blob"):
            try:
                k = derive_kconv_from_blob(meta["k_conv_blob"], k_user_bytes)
                set_cached_kconv(cid, k)
                return k
            except Exception:
                return None
        # 没有自己的 blob → 未 mint 的加密子对话，钥匙在父对话 meta 里
        return self._resolve_child_kconv_via_parent(session, meta)

    def _resolve_child_kconv_via_parent(
        self, session: Session, conv: Dict[str, Any]
    ) -> Optional[bytes]:
        """S9 加密子对话：K_conv 存在**父对话 meta 的加密字段** subagent_children 里
        （受父 K_conv 保护，服务器解不开）。这里去把父对话的 meta 捞回来，本地解出全部
        子 key 入缓存，返回本对话那把。

        走 /conversations/{parent}/meta 轻量端点：只要 k_conv_blob +
        subagent_children_ciphertext 两个字段，没必要为一把钥匙把父对话上百条消息
        拉下来再逐条解密。

        捞不到（父对话被删 / 不在当前账号下 / 无 K_user）返回 None —— 调用方保持密文
        形态，renderer 那边显示锁定态，不装作解开了。
        """
        if not isinstance(conv, dict) or not session.k_user_base64:
            return None
        if conv.get("k_conv_source") != "parent_meta":
            return None
        parent_id = str(conv.get("k_conv_parent") or "").strip()
        child_id = str(conv.get("id") or "").strip()
        if not parent_id or not child_id:
            return None
        try:
            import base64 as _b64
            from ...client.srp_client import get_cached_kconv, prime_child_keys_from_parent

            parent_meta = self.client_remote.get_conversation_meta(
                base_url=session.server_base_url,
                access_token=session.access_token,
                device_id=session.device_id,
                conversation_id=parent_id,
            )
            if not isinstance(parent_meta, dict):
                return None
            prime_child_keys_from_parent(parent_meta, _b64.b64decode(session.k_user_base64))
            return get_cached_kconv(child_id)
        except Exception:
            return None

    def _prime_conv_crypto_caches(
        self, session: Session, conversation_id: str, conv: Dict[str, Any]
    ) -> None:
        """用一份已取得的 conversation dict 一次性写齐 K_conv / K_agent / crypto-meta 三缓存。
        boot 的 get_conversation 与 _fetch_and_cache_conv_crypto 共用：任何拿过完整 conv 的路径
        都顺手把三缓存喂满，此后 resume/subscribe 的 resolve 全内存命中（稳态 0 次 conv-meta GET）。
        crypto-meta 的存在即「本对话已拉过一次」的标记——是 _fetch 双检与各 resolver 负缓存的依据。"""
        if not isinstance(conv, dict) or not conversation_id:
            return
        from ...client.srp_client import (
            set_cached_kconv, derive_kconv_from_blob, get_cached_kconv,
            set_cached_kagent, derive_kagent_from_blob, get_cached_kagent,
            set_cached_conv_crypto_meta,
        )
        import base64 as _b64
        k_user_bytes = _b64.b64decode(session.k_user_base64) if session.k_user_base64 else None

        conv_encrypted = bool(conv.get("encrypted"))
        if conv_encrypted and k_user_bytes is not None and get_cached_kconv(conversation_id) is None:
            k_conv_blob = conv.get("k_conv_blob")
            if k_conv_blob:
                try:
                    set_cached_kconv(conversation_id, derive_kconv_from_blob(k_conv_blob, k_user_bytes))
                except Exception:
                    pass
            else:
                # S9 加密子对话没有 k_conv_blob —— 钥匙在父对话 meta 里。resume/subscribe
                # 这些路径也得走通，否则子对话能打开却收不到实时流（SSE 解不开）。
                try:
                    self._resolve_child_kconv_via_parent(session, conv)
                except Exception:
                    pass

        agent_profile = conv.get("agent_profile") or {}
        agent_encrypted = bool(isinstance(agent_profile, dict) and agent_profile.get("encrypted"))
        agent_id = str(
            (agent_profile.get("agent_id") if isinstance(agent_profile, dict) else None)
            or conv.get("bound_agent_id")
            or ""
        ).strip() or None
        if (
            agent_encrypted
            and agent_id
            and k_user_bytes is not None
            and get_cached_kagent(agent_id) is None
        ):
            k_agent_blob = agent_profile.get("k_agent_blob") if isinstance(agent_profile, dict) else None
            if k_agent_blob:
                try:
                    set_cached_kagent(agent_id, derive_kagent_from_blob(k_agent_blob, k_user_bytes))
                except Exception:
                    pass

        set_cached_conv_crypto_meta(
            conversation_id,
            conv_encrypted=conv_encrypted,
            agent_encrypted=agent_encrypted,
            agent_id=agent_id,
        )

    def _fetch_and_cache_conv_crypto(self, session: Session, conversation_id: str) -> None:
        """一次 get_conversation GET 同时填充 K_conv / K_agent / crypto-meta 三个进程缓存。

        过去 _resolve_kconv_for_conv 与 _resolve_kagent_for_conv 各自独立 GET 同一份 conv
        meta（resume/subscribe 路径会背靠背连发两次），且 kagent 路径无缓存短路、每次都 GET。
        统一成单次拉取 + 写齐缓存，让后续 resolve 全部走内存命中（稳态 0 次 conv-meta GET）。
        失败时不写 meta 缓存（下次仍会重试），不抛栈。

        并发去重：拿对话锁后再双检 crypto-meta——等锁期间别的并发 resolver 可能已把三缓存写齐
        （boot/inbox/StrictMode 重挂会让多个 subscribe 几乎同时进来），命中即直接跳过 GET。"""
        from ...client.srp_client import get_cached_conv_crypto_meta
        with self._conv_crypto_lock(conversation_id):
            if get_cached_conv_crypto_meta(conversation_id) is not None:
                return  # 别的并发拉取已写齐：合并成一次 GET
            conv = self.client_remote.get_conversation_meta(
                base_url=session.server_base_url,
                access_token=session.access_token,
                conversation_id=conversation_id,
                device_id=session.device_id,
            )
            if not isinstance(conv, dict):
                return
            self._prime_conv_crypto_caches(session, conversation_id, conv)

    def _resolve_kconv_for_conv(self, session: Session, conversation_id: str) -> Optional[bytes]:
        """加密对话：返回缓存的 K_conv；非加密 / 缺 K_user / 失败 都返回 None（走明文路径）。
        稳态下不触发任何 conv-meta GET——靠 crypto-meta 负缓存短路。"""
        if not conversation_id:
            return None
        try:
            from ...client.srp_client import get_cached_kconv, get_cached_conv_crypto_meta
            cached = get_cached_kconv(conversation_id)
            if cached is not None:
                return cached
            meta = get_cached_conv_crypto_meta(conversation_id)
            if meta is not None and not meta.get("conv_encrypted"):
                return None  # 已知非加密：无需 GET
            # 未知或已知加密但 K_conv 尚未派出 → 单次拉取填齐三缓存
            self._fetch_and_cache_conv_crypto(session, conversation_id)
            return get_cached_kconv(conversation_id)
        except Exception:
            # 任何失败都退化为明文路径（server 端会自动 sentinel；不爆栈）
            return None

    def _resolve_kagent_by_agent_id(self, session: Session, agent_id: str) -> Optional[bytes]:
        """按 **agent_id** 直取 K_agent（不经对话）。

        用于 use_agent 档：agent 想用另一个 agent 的身份新开子对话，此刻**还没有目标对话**，
        服务端授权卡只给了 target_agent_id。_resolve_kagent_for_conv 是"按对话"的，覆盖不到。

        缓存命中即用；未命中则拉 /api/agent/profile 拿 k_agent_blob，用本机 K_user 现场派生并写缓存
        （与 _prime_conv_crypto_caches 里那段同款）。非加密 agent / 缺 K_user / 拉不到都返回 None。
        """
        aid = str(agent_id or "").strip()
        if not aid:
            return None
        try:
            from ...client.srp_client import (
                get_cached_kagent, set_cached_kagent, derive_kagent_from_blob,
            )
            cached = get_cached_kagent(aid)
            if cached is not None:
                return cached
            if not session.k_user_base64:
                return None
            prof = self.client_remote.get_agent_profile(
                base_url=session.server_base_url,
                access_token=session.access_token,
                device_id=session.device_id,
                agent_id=aid,
            )
            if not isinstance(prof, dict) or not prof.get("encrypted"):
                return None  # 非加密 agent：没有要保护的钥
            blob = str(prof.get("k_agent_blob") or "").strip()
            if not blob:
                return None
            import base64 as _b64k
            k = derive_kagent_from_blob(blob, _b64k.b64decode(session.k_user_base64))
            set_cached_kagent(aid, k)
            return k
        except Exception:
            return None

    def _resolve_kagent_for_conv(self, session: Session, conversation_id: str) -> Optional[bytes]:
        """加密 agent：返回缓存的 K_agent（per agent_id）；非加密 agent / 缺 K_user / 失败返回 None。
        稳态下不触发任何 conv-meta GET——靠 crypto-meta 缓存里的 agent_id + agent_encrypted 短路。"""
        if not conversation_id:
            return None
        try:
            from ...client.srp_client import get_cached_kagent, get_cached_conv_crypto_meta
            meta = get_cached_conv_crypto_meta(conversation_id)
            if meta is not None:
                if not meta.get("agent_encrypted"):
                    return None  # 已知非加密 agent：无需 GET
                aid = meta.get("agent_id")
                if aid:
                    cached = get_cached_kagent(aid)
                    if cached is not None:
                        return cached  # K_agent 已缓存：无需 GET
            # 未知 meta，或加密 agent 但 K_agent 尚未派出 → 单次拉取填齐三缓存
            self._fetch_and_cache_conv_crypto(session, conversation_id)
            meta = get_cached_conv_crypto_meta(conversation_id)
            if meta is None or not meta.get("agent_encrypted"):
                return None
            aid = meta.get("agent_id")
            return get_cached_kagent(aid) if aid else None
        except Exception:
            # 失败退化为不发 k_agent_wire（server 会 400，但比崩进程好定位）
            return None

    def prepare_inbox_stream(
        self,
        *,
        desktop_platform: Optional[str] = None,
    ) -> Generator[Dict[str, Any], None, None]:
        """常驻 inbox SSE：代理 flops /api/conversations/inbox/stream，供 UI 实时感知
        别端发消息 / 桌面版发布推送 / 后台任务起 run / 未读 / 结构变化（与 FlopsWeb 侧栏 inbox 同源）。"""
        session = self._load_session_or_raise()
        upstream = self.client_remote.iter_inbox_events(
            base_url=session.server_base_url,
            access_token=session.access_token,
            device_id=session.device_id,
            desktop_platform=desktop_platform,
        )

        def _events() -> Generator[Dict[str, Any], None, None]:
            for event in upstream:
                if event.get("type") == "conversation_summary":
                    summary = event.get("summary")
                    conversation_id = str(event.get("conversation_id") or "").strip()
                    if isinstance(summary, dict) and conversation_id and summary.get("encrypted"):
                        try:
                            from ...client.srp_client import (
                                derive_kconv_from_blob,
                                get_cached_kconv,
                                set_cached_kconv,
                                _aes_gcm_decrypt,
                            )
                            import base64 as _b64
                            import json as _json
                            kconv = get_cached_kconv(conversation_id)
                            if kconv is None and summary.get("k_conv_blob") and session.k_user_base64:
                                kconv = derive_kconv_from_blob(
                                    summary["k_conv_blob"], _b64.b64decode(session.k_user_base64),
                                )
                                set_cached_kconv(conversation_id, kconv)
                            if kconv is not None:
                                for field in ("summary_overall", "summary_latest"):
                                    ciphertext = summary.get(f"{field}_ciphertext")
                                    if ciphertext:
                                        summary[field] = _json.loads(_aes_gcm_decrypt(
                                            _b64.b64decode(ciphertext), kconv,
                                        ).decode("utf-8"))
                        except Exception:
                            pass  # 保留 cipher/sentinel；下一次完整列表拉取还能重试。
                if (event.get("type") == "sidebar_refresh"
                        and event.get("reason") in ("agent_keys", "conversation_agent")):
                    self._bump_auth_epoch(clear_caches=True)
                elif (event.get("type") == "reply_recommendations_changed"
                        and event.get("authorization_changed") is True):
                    self._bump_auth_epoch(clear_caches=True)
                elif (event.get("type") == "conversation_history_changed"
                        and event.get("pending_wake_needs_key") is True):
                    cid_wake = str(event.get("conversation_id") or "").strip()
                    if cid_wake and getattr(session, "k_user_base64", "") and self._session_matches(session):
                        self._schedule_pending_keyed_wake(session, cid_wake)
                yield event

        return _events()

    def prepare_chat_stream(
        self, payload: Dict[str, Any]
    ) -> Tuple[Session, str, Generator[Dict[str, Any], None, None]]:
        session = self._load_session_or_raise()
        message = normalize_outbound_message(payload)
        conversation_id = scalar_str_from_payload(payload.get("conversation_id"))
        bound_agent_id = scalar_str_from_payload(payload.get("bound_agent_id"))
        regenerate = payload.get("regenerate") is True
        continue_agent = payload.get("continue_agent") is True
        subscribe_only = payload.get("subscribe_only") is True
        run_id = str(payload.get("run_id") or "").strip()
        # regenerate 二次确认安全闸 + 全套稳定消息 ID 锚点 + 兼容旧 task_id/user 序号 + thinking_strength：
        # JS 端（ChatConversationPanel）在 initialPayload 里发了这些，Core 必须原样转发给
        # 服务器 chat_v2，否则稳定锚点被丢弃会退化为无锚 regenerate、误回退到更早的 user。
        confirm_non_latest_regenerate = (
            payload.get("confirm_non_latest_regenerate") is True
            or payload.get("force_truncate") is True
        )
        regenerate_user_message_id = str(payload.get("regenerate_user_message_id") or "").strip()
        regenerate_reply_message_id = str(payload.get("regenerate_reply_message_id") or "").strip()
        regenerate_after_message_id = str(payload.get("regenerate_after_message_id") or "").strip()
        regenerate_after_task_id = str(payload.get("regenerate_after_task_id") or "").strip()
        thinking_strength = payload.get("thinking_strength")
        raw_speed_preference = payload.get("speed_preference")
        speed_preference = raw_speed_preference if raw_speed_preference in ("fast", "ultrafast") else None
        flops_refs = None
        if isinstance(payload, dict):
            _raw_refs = payload.get("flops_refs")
            if isinstance(_raw_refs, list):
                flops_refs = _raw_refs

        if subscribe_only:
            if not conversation_id:
                raise RuntimeErrorResponse(400, "conversation_id is required")
            if not run_id:
                raise RuntimeErrorResponse(400, "run_id is required for subscribe_only")
            try:
                rf = int(payload.get("replay_from") or 0)
            except (TypeError, ValueError):
                rf = 0
            event_iter = self.client_remote.iter_chat_events(
                base_url=session.server_base_url,
                access_token=session.access_token,
                conversation_id=conversation_id,
                device_id=session.device_id,
                message="",
                subscribe_only=True,
                run_id=run_id,
                replay_from=max(0, rf),
                k_conv_bytes=self._resolve_kconv_for_conv(session, conversation_id),
                k_agent_bytes=self._resolve_kagent_for_conv(session, conversation_id),
            )
            return session, conversation_id, RuntimeService._open_agent_run_events(self, session, conversation_id, event_iter)

        direct_subagent = payload.get("direct_subagent") if isinstance(payload, dict) else None
        if not isinstance(direct_subagent, dict):
            direct_subagent = None
        slash_skill = payload.get("slash_skill") if isinstance(payload, dict) else None
        if not isinstance(slash_skill, dict):
            slash_skill = None

        if (
            not regenerate
            and not continue_agent
            and not outbound_message_is_nonempty(message)
            and not flops_refs
            and direct_subagent is None
            and slash_skill is None
        ):
            raise RuntimeErrorResponse(400, "message is required")
        if regenerate and not conversation_id:
            raise RuntimeErrorResponse(400, "conversation_id is required for regenerate")
        if continue_agent and not conversation_id:
            raise RuntimeErrorResponse(400, "conversation_id is required for continue_agent")

        if not conversation_id:
            bound_agent = scalar_str_from_payload(payload.get("bound_agent_id"))
            created = self.client_remote.create_conversation(
                base_url=session.server_base_url,
                access_token=session.access_token,
                device_id=session.device_id,
                bound_agent_id=bound_agent if bound_agent else None,
            )
            conversation_id = created.get("id", "")
            if not conversation_id:
                raise RuntimeErrorResponse(502, "Failed to create conversation")

        protected_adoption = payload.get("protected_recommendation_adoption")
        if not (isinstance(protected_adoption, dict) and protected_adoption):
            protected_adoption = None

        durable_outbox = None
        durable_id = ""
        durable_scope = ""
        if not regenerate and not continue_agent:
            from ...client.input_outbox import InputOutbox
            import uuid
            durable_id = str(payload.get("client_msg_id") or uuid.uuid4().hex)
            durable_scope = f"{session.server_base_url}:{session.user_id}:{conversation_id}"
            # Never persist unaccepted protected recommendation text into plaintext
            # local InputOutbox before server-side authorization succeeds.
            if protected_adoption is None:
                durable_outbox = InputOutbox()
                _outbox_meta: Dict[str, Any] = {"flops_refs": flops_refs or []}
                if direct_subagent is not None:
                    _outbox_meta["direct_subagent"] = direct_subagent
                if slash_skill is not None:
                    _outbox_meta["slash_skill"] = slash_skill
                durable_outbox.put(durable_scope, durable_id,
                    {"content": message, "metadata": _outbox_meta,
                     "thinking_strength": thinking_strength,
                     **({"speed_preference": speed_preference} if speed_preference else {}),
                     "direct_input": True},
                    RuntimeService._input_storage_key(self, session, conversation_id))
            protocol = self.client_remote.get_send_queue(base_url=session.server_base_url,
                access_token=session.access_token, device_id=session.device_id, conversation_id=conversation_id)
            if protocol.get("protocol") != 2:
                raise RuntimeErrorResponse(409, "服务端尚未支持可靠投递；消息已保留，请升级后重试")

        ref_keys = self._resolve_flops_ref_keys(session, conversation_id, flops_refs) if not continue_agent else {}
        after_user_index = payload.get("after_user_index")
        if after_user_index is not None:
            try:
                after_user_index = int(after_user_index)
            except (TypeError, ValueError):
                after_user_index = None
        event_iter = self.client_remote.iter_chat_events(
            base_url=session.server_base_url,
            access_token=session.access_token,
            conversation_id=conversation_id,
            message=message,
            client_msg_id=durable_id,
            device_id=session.device_id,
            regenerate=regenerate,
            regenerate_user_message_id=regenerate_user_message_id,
            regenerate_reply_message_id=regenerate_reply_message_id,
            regenerate_after_message_id=regenerate_after_message_id,
            regenerate_after_task_id=regenerate_after_task_id,
            confirm_non_latest_regenerate=confirm_non_latest_regenerate,
            continue_agent=continue_agent,
            after_user_index=after_user_index,
            flops_refs=flops_refs,
            **({"flops_ref_keys": ref_keys} if ref_keys else {}),
            thinking_strength=thinking_strength,
            **({"speed_preference": speed_preference} if speed_preference else {}),
            k_conv_bytes=self._resolve_kconv_for_conv(session, conversation_id),
            k_agent_bytes=self._resolve_kagent_for_conv(session, conversation_id),
            **({"direct_subagent": direct_subagent} if direct_subagent is not None else {}),
            **({"slash_skill": slash_skill} if slash_skill is not None else {}),
            **({"protected_recommendation_adoption": protected_adoption} if protected_adoption is not None else {}),
        )
        if durable_outbox is not None:
            upstream = event_iter
            def acknowledged_events():
                for event in upstream:
                    if event.get("type") == "input_accepted":
                        durable_outbox.acknowledge(durable_scope, durable_id, event)
                    yield event
            event_iter = acknowledged_events()
        return session, conversation_id, RuntimeService._open_agent_run_events(self, session, conversation_id, event_iter)

    def upload_flowdoc_snapshot(self, doc_id: str, snapshot_bytes: bytes) -> Dict[str, Any]:
        """上传 FlowDoc 文档快照到 Flops 服务器（经代理转发到 FlowDoc）。"""
        session = self._load_session_or_raise()
        return self.client_remote.upload_flowdoc_snapshot(
            base_url=session.server_base_url,
            access_token=session.access_token,
            doc_id=doc_id,
            snapshot_bytes=snapshot_bytes,
            device_id=session.device_id,
        )

    def get_flowdoc_tree_item_meta(self, doc_id: str, conversation_id: str = "") -> Dict[str, Any]:
        """供桌面端工具卡片解析文档标题；请求远端 Flops，再代理 FlowDoc。

        响应不使用顶层 ``error`` 键，避免 Electron ``requestRuntime`` 将 200 JSON 误判为异常。
        """
        session = self._load_session_or_raise()
        did = str(doc_id or "").strip()
        if not did:
            return {"success": False, "id": "", "reason": "missing doc_id"}
        cid = str(conversation_id or "").strip()
        try:
            r = self.client_remote.get_flowdoc_tree_item(
                base_url=session.server_base_url,
                access_token=session.access_token,
                device_id=session.device_id,
                doc_id=did,
                conversation_id=cid or None,
            )
        except RuntimeErrorResponse as e:
            return {"success": False, "id": did, "reason": str(e.detail)}
        if not isinstance(r, dict):
            return {"success": False, "id": did, "reason": "invalid response"}
        if r.get("success") is False:
            return {
                "success": False,
                "id": str(r.get("id") or did),
                "reason": str(r.get("error") or "request failed"),
            }
        raw_name = r.get("name")
        name = str(raw_name).strip() if raw_name is not None else ""
        return {"success": True, "id": str(r.get("id") or did), "name": name or None}

    def _run_local_browser_tool(
        self, tool_name: str, arguments: Dict[str, Any], conversation_id: str = ""
    ) -> Dict[str, Any]:
        """内建浏览器工具（browser use）：转发到 Electron 主进程回环反向通道执行。

        截图工具特殊：从主进程拿回 base64 PNG，落临时文件后复用 local_read_file 的
        视觉上传路径（_read_image_for_agent_vision），让下一轮 LLM 直接看到画面。

        conversation_id：Cobrowser 每会话独立标签组（Phase 3）；一路透传给 call_browser。
        """
        a = arguments if isinstance(arguments, dict) else {}
        cid = str(conversation_id or "")
        agent_run_id = str(a.get("_agent_run_id") or "").strip()
        # 加密对话的密钥 blob：server 随**每条** local_browser_* 的 run_tool 下发（见 server.py
        # 的 _needs_key_blobs），executor/remote.py 统一注入成 _k_conv_blob/_k_agent_blob 私字段。
        # 这里按对话缓存下来 —— 因为下载是**异步副作用**：点击这次 run_tool 早就返回了，
        # 下载完成事件才姗姗来迟，那时手上没有任何 run_tool 上下文可取 blob。
        # 只存 K_user-包裹的密文，本进程不解它（解不解由 wire_provider 用本机 K_user 现场做）。
        try:
            kcb = str(a.get("_k_conv_blob") or "").strip()
            kab = str(a.get("_k_agent_blob") or "").strip()
            if cid and (kcb or kab):
                cache = getattr(self, "_browser_key_blobs", None)
                if cache is None:
                    cache = {}
                    self._browser_key_blobs = cache
                cache[cid] = {"k_conv_blob": kcb, "k_agent_blob": kab}
                # 粗暴封顶：一台执行端不会同时活跃几十个加密对话，超了就丢最早的。
                if len(cache) > 64:
                    for k in list(cache.keys())[:-64]:
                        cache.pop(k, None)
        except Exception:
            pass
        if not browser_bridge_available():
            return {"ok": False, "error": "内建浏览器不可用：请在 FlopsDesktop 应用内运行执行端。"}
        visual_tools = {
            "local_browser_navigate", "local_browser_read", "local_browser_console",
            "local_browser_query", "local_browser_screenshot", "local_browser_wait_change",
            "local_browser_click", "local_browser_handle_dialog", "local_browser_hover",
            "local_browser_type", "local_browser_scroll", "local_browser_drag", "local_browser_press_key",
        }
        visual_tool = tool_name in visual_tools
        if tool_name == "local_browser_tabs" and str(a.get("op") or "list") != "list":
            visual_tool = True
        if agent_run_id and visual_tool:
            begin_args: Dict[str, Any] = {"run_id": agent_run_id}
            begin_target = a.get("window_id")
            if not begin_target and tool_name == "local_browser_screenshot":
                begin_target = a.get("tab_id")
            elif not begin_target and tool_name == "local_browser_tabs" and str(a.get("op") or "list").strip() == "select":
                begin_target = a.get("id")
            if begin_target:
                begin_args["window_id"] = begin_target
            call_browser("agent.visual.begin", begin_args, conversation_id=cid, origin="agent")

        def _with_run(payload: Dict[str, Any]) -> Dict[str, Any]:
            return {**payload, "agent_run_id": agent_run_id} if agent_run_id else payload

        if tool_name == "local_browser_screenshot":
            res = call_browser(
                "screenshot",
                _with_run({"id": a.get("tab_id"), "window_id": a.get("window_id")}),
                timeout=30.0,
                conversation_id=cid,
            )
            if not res.get("ok"):
                return res
            b64 = res.get("base64") or ""
            if not b64:
                return {"ok": False, "error": "screenshot returned empty image"}
            import tempfile

            tmp_path = None
            try:
                data = base64.b64decode(b64)
                fd, tmp_name = tempfile.mkstemp(suffix=".png", prefix="flops-browser-shot-")
                with os.fdopen(fd, "wb") as fh:
                    fh.write(data)
                tmp_path = Path(tmp_name)
                vision = self._read_image_for_agent_vision(tmp_path)
                if isinstance(vision, dict) and res.get("url"):
                    vision["page_url"] = res.get("url")
                return vision
            except Exception as e:  # noqa: BLE001 - 统一回一个稳定 dict
                return {"ok": False, "error": f"screenshot save/upload failed: {e}"}
            finally:
                if tmp_path is not None:
                    try:
                        tmp_path.unlink(missing_ok=True)
                    except OSError:
                        pass

        if tool_name == "local_browser_navigate":
            url_val = a.get("url")
            action_val = a.get("action")
            url_str = url_val.strip() if isinstance(url_val, str) else ""
            action_str = action_val.strip() if isinstance(action_val, str) else ""
            new_tab = bool(a.get("new_tab"))
            window_id_val = a.get("window_id")
            window_id_str = str(window_id_val).strip() if window_id_val is not None else ""
            if action_str and action_str not in ("back", "forward", "reload", "stop"):
                return {
                    "ok": False,
                    "error": f"invalid navigate action: {action_str} (expected one of: back, forward, reload, stop)",
                }
            if url_str and action_str:
                return {"ok": False, "error": "url 与 action 互斥：打开网页请只传 url，不要同时传 action"}
            if not url_str and not action_str:
                return {"ok": False, "error": "navigate 需要提供 url 或 action（二选一）"}
            if new_tab and action_str:
                return {"ok": False, "error": "new_tab 与 action 互斥：new_tab 仅用于配合 url 打开新标签页"}
            if new_tab and window_id_str:
                return {"ok": False, "error": "new_tab 与 window_id 互斥：要在指定窗口里导航就别传 new_tab"}
            return call_browser(
                "navigate",
                _with_run({
                    "url": url_str or None,
                    "action": action_str or None,
                    "new_tab": new_tab,
                    "window_id": window_id_val,
                }),
                conversation_id=cid,
            )
        if tool_name == "local_browser_read":
            return call_browser(
                "read",
                _with_run({"max_chars": a.get("max_chars"), "max_elements": a.get("max_elements"), "window_id": a.get("window_id")}),
                conversation_id=cid,
            )
        if tool_name == "local_browser_console":
            action = str(a.get("action") or "query")
            console_args: Dict[str, Any] = {
                "window_id": a.get("window_id"),
                "action": action,
            }
            # Responses/strict tool gateways may materialize every optional
            # property with null, [] or 0. Forward only fields meaningful to
            # this action/scope so gateway filler cannot turn clear/current
            # into an invalid request at the Desktop boundary.
            if action != "clear":
                if a.get("levels"):
                    console_args["levels"] = a.get("levels")
                if a.get("since_seq") is not None:
                    console_args["since_seq"] = a.get("since_seq")
                if a.get("limit") is not None:
                    console_args["limit"] = a.get("limit")
                document_scope = str(a.get("document_scope") or "all")
                console_args["document_scope"] = document_scope
                if document_scope == "specified":
                    console_args["document_seq"] = a.get("document_seq")
            return call_browser(
                "console",
                _with_run(console_args),
                conversation_id=cid,
            )
        if tool_name == "local_browser_click":
            # on_dialog：这一步若触发页面确认框怎么答（覆盖层同步应答，不产生原生框）
            return call_browser(
                "click",
                _with_run({"ref": a.get("ref"), "on_dialog": a.get("on_dialog"), "window_id": a.get("window_id")}),
                conversation_id=cid,
            )
        if tool_name == "local_browser_handle_dialog":
            # 应答页面弹出的 alert/confirm。accept 缺省视为「确定」。
            return call_browser(
                "dialog.handle",
                _with_run({"accept": a.get("accept", True), "promptText": a.get("prompt_text")}),
                conversation_id=cid,
            )
        if tool_name == "local_browser_query":
            # 按 selector / 文本查任意元素并当场分配 ref —— 把「寻址」从 read 的可交互判定里解耦。
            return call_browser(
                "query",
                _with_run({
                    "selector": a.get("selector"), "text": a.get("text"), "limit": a.get("limit"),
                    "visible_only": a.get("visible_only", False), "within": a.get("within"),
                    "window_id": a.get("window_id"),
                }),
                conversation_id=cid,
            )
        if tool_name == "local_browser_hover":
            # 只把鼠标移上去、不按下：用于触发「hover 才显形」的行内按钮 / 下拉菜单 / tooltip。
            return call_browser(
                "hover",
                _with_run({"ref": a.get("ref"), "window_id": a.get("window_id")}),
                conversation_id=cid,
            )
        if tool_name == "local_browser_type":
            action = a.get("action", "type")
            text = a.get("text")
            if action not in ("type", "clear"):
                return {"ok": False, "error": "invalid_input_action"}
            if "clear" in a and not isinstance(a["clear"], bool):
                return {"ok": False, "error": "invalid_clear"}
            if action == "type" and (not isinstance(text, str) or not text):
                return {"ok": False, "error": 'nonempty_text_required; use action="clear" only for intentional clearing'}
            if action == "clear" and (("text" in a and text != "") or a.get("clear") is False or a.get("submit")):
                return {"ok": False, "error": "invalid_explicit_clear"}
            args = {
                "ref": a.get("ref"),
                "action": action,
                "submit": bool(a.get("submit")),
                "clear": a.get("clear", True),
                "on_dialog": a.get("on_dialog"),
                "window_id": a.get("window_id"),
            }
            if "text" in a:
                args["text"] = text
            return call_browser("type", _with_run(args), conversation_id=cid)
        if tool_name == "local_browser_scroll":
            coordinate_keys = {"x", "y", "delta_x", "delta_y", "modifiers"}
            coordinate_mode = a.get("mode") == "coordinates" or any(key in a for key in coordinate_keys)
            if coordinate_mode:
                if a.get("mode") not in (None, "coordinates") or "direction" in a or "amount" in a:
                    return {"ok": False, "error": "coordinate wheel mode is mutually exclusive with direction/amount"}
                values = {key: a.get(key, 0) for key in ("x", "y", "delta_x", "delta_y")}
                if any(isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) for value in values.values()):
                    return {"ok": False, "error": "x/y/delta_x/delta_y must be finite numbers"}
                if values["x"] < 0 or values["y"] < 0 or (values["delta_x"] == 0 and values["delta_y"] == 0):
                    return {"ok": False, "error": "coordinate wheel requires non-negative x/y and a non-zero delta"}
                modifiers = a.get("modifiers", [])
                allowed_modifiers = {"Alt", "Control", "Meta", "Shift"}
                if not isinstance(modifiers, list) or any(value not in allowed_modifiers for value in modifiers):
                    return {"ok": False, "error": "modifiers must be an array containing only Alt/Control/Meta/Shift"}
                return call_browser(
                    "scroll",
                    _with_run({
                        "mode": "coordinates", **values, "modifiers": modifiers,
                        "on_dialog": a.get("on_dialog"), "window_id": a.get("window_id"),
                    }),
                    conversation_id=cid,
                )
            return call_browser(
                "scroll",
                _with_run({"direction": a.get("direction") or "down", "amount": a.get("amount"), "window_id": a.get("window_id")}),
                conversation_id=cid,
            )
        if tool_name == "local_browser_drag":
            path = a.get("path")
            if not isinstance(path, list) or not 2 <= len(path) <= 200:
                return {"ok": False, "error": "path must contain 2..200 viewport points"}
            normalized_path = []
            for point in path:
                if not isinstance(point, dict):
                    return {"ok": False, "error": "each path point must contain finite x/y numbers"}
                x, y = point.get("x"), point.get("y")
                if (isinstance(x, bool) or isinstance(y, bool) or not isinstance(x, (int, float))
                        or not isinstance(y, (int, float)) or not math.isfinite(x) or not math.isfinite(y)
                        or x < 0 or y < 0):
                    return {"ok": False, "error": "each path point must contain non-negative finite x/y numbers"}
                normalized_path.append({"x": x, "y": y})
            if all(point == normalized_path[0] for point in normalized_path[1:]):
                return {"ok": False, "error": "path must move between distinct points"}
            button = a.get("button", "left")
            if button not in ("left", "middle", "right"):
                return {"ok": False, "error": "button must be left, middle, or right"}
            modifiers = a.get("modifiers", [])
            allowed_modifiers = {"Alt", "Control", "Meta", "Shift"}
            if not isinstance(modifiers, list) or any(value not in allowed_modifiers for value in modifiers):
                return {"ok": False, "error": "modifiers must be an array containing only Alt/Control/Meta/Shift"}
            return call_browser(
                "drag",
                _with_run({
                    "path": normalized_path, "button": button, "modifiers": modifiers,
                    "on_dialog": a.get("on_dialog"), "window_id": a.get("window_id"),
                }),
                conversation_id=cid,
            )
        if tool_name == "local_browser_press_key":
            return call_browser(
                "press_key",
                _with_run({"key": a.get("key") or "Enter", "on_dialog": a.get("on_dialog"), "window_id": a.get("window_id")}),
                conversation_id=cid,
            )
        if tool_name == "local_browser_tabs":
            op = str(a.get("op") or "list").strip()
            cmd = {
                "list": "tab.list",
                "new": "tab.new",
                "select": "tab.activate",
                "close": "tab.close",
            }.get(op)
            if not cmd:
                return {"ok": False, "error": f"unknown tabs op: {op}"}
            tab_args: Dict[str, Any] = {"id": a.get("id"), "url": a.get("url")}
            return call_browser(cmd, _with_run(tab_args) if op != "list" else tab_args, conversation_id=cid)
        if tool_name == "local_browser_shared_tabs":
            op = str(a.get("op") or "list").strip()
            return call_browser(
                "sharedtab.manage",
                {"op": op, "url": a.get("url"), "sharedTabId": a.get("shared_tab_id"), "generation": a.get("generation")},
                conversation_id=cid,
            )
        # 窗口资源注册表（双向查 + 多对话共享）
        if tool_name == "local_browser_windows":
            return call_browser("windows.forConversation", {}, conversation_id=cid)
        if tool_name == "local_browser_window_conversations":
            return call_browser("conversations.forWindow", {"windowId": a.get("window_id")}, conversation_id=cid)
        if tool_name == "local_browser_share_window":
            return call_browser(
                "window.share",
                {"windowId": a.get("window_id"), "conversationId": a.get("target_conversation_id"), "active": bool(a.get("active"))},
                conversation_id=cid,
            )
        if tool_name == "local_browser_wait_change":
            bg = bool(a.get("background"))
            try:
                secs = int(a.get("timeout_seconds") or (600 if bg else 90))
            except (TypeError, ValueError):
                secs = 600 if bg else 90
            secs = max(1, min(1800, secs))
            until = a.get("until") if isinstance(a.get("until"), dict) else {}
            args = {
                "window_id": a.get("window_id"),
                "until": until,
                "timeout_seconds": secs,
                "poll_interval_ms": a.get("poll_interval_ms"),
                "background": bg,
            }
            # **阻塞式必须显式放大 bridge 超时**：call_browser 默认 60s、其余浏览器工具传 30s，
            # 不放大的话等待还没到点，这一跳就先断了。+15s 余量给最后一次采样与回包。
            # 后台式立刻返回，用短超时即可。
            return call_browser(
                "wait.change",
                _with_run(args),
                timeout=20.0 if bg else float(secs) + 15.0,
                conversation_id=cid,
            )
        if tool_name == "local_browser_wait_cancel":
            return call_browser("wait.cancel", {"wait_id": a.get("wait_id")}, timeout=15.0, conversation_id=cid)
        if tool_name == "local_browser_unshare_window":
            return call_browser(
                "window.unshare",
                {"windowId": a.get("window_id"), "conversationId": a.get("target_conversation_id")},
                conversation_id=cid,
            )

        return {"ok": False, "error": f"unknown browser tool: {tool_name}"}

    def _run_local_browser_relay(
        self, arguments: Dict[str, Any], conversation_id: str = ""
    ) -> Dict[str, Any]:
        """跨机中继：远端 UI 经 server 直连本机浏览器（非 LLM 路径）。

        arguments = { command: 'frame.grab'|'input.click'|'input.move'|'input.scroll'|'input.key'|'input.type'|
                                'get_state'|'tab.list'|'tab.activate'|'navigate'|'control.setFollow'|'control.get',
                      args: {...} }
        全部标 origin='user'（远端人在操作），主进程据此把这些命令当**人的手势**（视图跟随开关不管人）。
        帧以 base64 原样回传，不走视觉上传。
        """
        a = arguments if isinstance(arguments, dict) else {}
        if not browser_bridge_available():
            return {"ok": False, "error": "内建浏览器不可用：请在 FlopsDesktop 应用内运行执行端。"}
        command = str(a.get("command") or "").strip()
        if not command:
            return {"ok": False, "error": "relay: command is required"}
        # 白名单：只允许中继查询/显示/输入/视图偏好类命令，不放任意命令。
        allowed = {
            "frame.grab",
            # 推流式看画面（替代 frame.grab 轮询）：start 开 screencast、next 长轮询取最新一帧、
            # stop 收流。**新增 browser 中继命令必须同步这里**，否则远端一侧永远降级。
            "frame.start",
            "frame.next",
            "frame.stop",
            "input.click",
            "input.move",
            "input.scroll",
            "input.key",
            "input.type",
            "get_state",
            "tab.list",
            "tab.reorder",
            "tab.activate",
            "tab.new",
            "tab.close",
            # 实体回收：UI 关标签是「先写服务端 meta，再补一条 best-effort 的 window.reap」，
            # 这条就是那个补。它只销毁本机的 WebContentsView，不碰任何服务端记录。
            "window.reap",
            # Shared-tab v2 lifecycle. Server dispatches these only to the
            # explicitly selected device; they are never Agent routing hints.
            "sharedtab.open",
            "sharedtab.default",
            "sharedtab.reap",
            "sharedtab.reap_many",
            "sharedtab.adopt",
            "navigate",
            # 注：本机 ⋮ 菜单已迁到独立的 chrome view（本地视图管线、直连 IPC，不走中继），
            # 故此处不再有 menu.toggle。chrome view 是本机独有 UI，跨机保持外壳下拉降级。
            # **新增 browser 中继命令时务必回来加白名单。**
            # 视图是否跟随 agent（per-对话）。远端 UI 上那个开关点一下走这条。
            "control.setFollow",
            "control.get",
            "conversation.reapIfOrphan",
            # UI 把视图切到某台设备时发一次，让该对话在那台机器上的 object 重新拥有活 session。
            # 通路统一后**本机也走中继**，缺它会导致「切设备/打开面板不恢复窗口」在所有设备上失效。
            "conversation.activate",
            # 页内 JS 对话框（alert/confirm）的应答。UI 上那个确认条点「确定/取消」就走这条 ——
            # CDP 接管后原生弹窗不再出现，人只能从面板应答，因此这条必须放行。
            "dialog.handle",
            "bookmarks.list",
            "bookmarks.upsert",
            "bookmarks.delete",
            "bookmarks.open",
            # 网页 window.flops.showDocument（请求在 Cocoder 打开本地路径）的查看端两步：
            # resolve = 在目标执行端上 realpath/stat + 与 Cocoder 根做包含判定（纯文件系统，无窗口依赖）；
            # answer  = 把人的裁决（或已授权站点的自动执行结果）回给挂起的页面请求。
            "showdoc.resolve",
            "showdoc.answer",
        }
        if command not in allowed:
            return {"ok": False, "error": f"relay: command not allowed: {command}"}
        payload = a.get("args") if isinstance(a.get("args"), dict) else {}
        # frame.grab 单帧超时短一些，避免远端轮询被慢帧拖住。
        # frame.next 是长轮询：主进程最多挂 timeout_ms（上限 5s）再空手返回，给足余量即可。
        timeout = 20.0 if command in ("frame.grab", "frame.next", "frame.start") else 30.0
        return call_browser(command, payload, timeout=timeout, conversation_id=str(conversation_id or ""), origin="user")

    def _run_local_computer_tool(
        self,
        tool_name: str,
        arguments: Dict[str, Any],
        task_id: str = "",
        conversation_id: str = "",
        user_id: str = "",
        run_id: str = "",
        computer_use_visual_id: str = "",
    ) -> Dict[str, Any]:
        """桌面控制工具（Computer Use）：转发到 Electron 主进程回环桥执行。

        会话身份（user_id / conversation_id）与视觉生命周期标识（run_id / computer_use_visual_id）
        仅从已认证 task 信封透传为顶层元数据，绝不从模型传入的 arguments 读取或信任。
        """
        a = arguments if isinstance(arguments, dict) else {}
        tid = str(task_id or "").strip()
        cid = str(conversation_id or "").strip()
        uid = str(user_id or "").strip()
        rid_raw = run_id.strip() if isinstance(run_id, str) else ""
        rid = rid_raw if (rid_raw and len(rid_raw) <= 256 and "\r" not in rid_raw and "\n" not in rid_raw and "\x00" not in rid_raw) else ""
        vid = (
            computer_use_visual_id
            if (
                isinstance(computer_use_visual_id, str)
                and len(computer_use_visual_id) == 32
                and all(c in "0123456789abcdef" for c in computer_use_visual_id)
            )
            else ""
        )
        if tid:
            with self._active_process_lock:
                if tid in self._cancelled_tool_task_ids:
                    self._cancelled_tool_task_ids.discard(tid)
                    return {
                        "ok": False,
                        "cancelled": True,
                        "error_code": "cancelled",
                        "error": "Desktop control tool task was cancelled before execution.",
                    }
                self._active_computer_use_task_ids.add(tid)
                if uid or cid:
                    self._active_computer_use_task_owners[tid] = (uid, cid)
        if not computer_use_bridge_available():
            if tid:
                with self._active_process_lock:
                    self._active_computer_use_task_ids.discard(tid)
                    self._active_computer_use_task_owners.pop(tid, None)
            return {
                "ok": False,
                "error_code": "computer_use_bridge_unavailable",
                "error": "桌面控制不可用：请在 macOS 或 Windows 的 FlopsDesktop 应用内运行执行端。",
            }

        def _with_shared_guards(payload: Dict[str, Any]) -> Dict[str, Any]:
            if a.get("control_mode") is not None:
                payload["control_mode"] = a.get("control_mode")
            if a.get("shared_reason") is not None:
                payload["shared_reason"] = a.get("shared_reason")
            if a.get("expected_frame_generation") is not None:
                payload["expected_frame_generation"] = a.get("expected_frame_generation")
            if a.get("expected_foreground_pid") is not None:
                payload["expected_foreground_pid"] = a.get("expected_foreground_pid")
            if a.get("restore_cursor") is not None:
                payload["restore_cursor"] = bool(a.get("restore_cursor"))
            return payload

        def _invoke(command: str, payload: Dict[str, Any], timeout: float) -> Dict[str, Any]:
            extra_kwargs: Dict[str, Any] = {}
            if rid:
                extra_kwargs["run_id"] = rid
            if vid:
                extra_kwargs["computer_use_visual_id"] = vid
            return call_computer_use(
                command,
                payload,
                timeout=timeout,
                task_id=tid,
                conversation_id=cid,
                user_id=uid,
                **extra_kwargs,
            )

        try:
            if tool_name == "local_computer_screen_info":
                return _invoke("screen_info", {}, timeout=10.0)

            if tool_name == "local_computer_list_windows":
                return _invoke(
                    "list_windows",
                    {
                        **({"max_windows": a.get("max_windows")} if a.get("max_windows") is not None else {}),
                        **({"include_offscreen": bool(a.get("include_offscreen"))} if a.get("include_offscreen") is not None else {}),
                    },
                    timeout=10.0,
                )

            if tool_name == "local_computer_bind_window":
                return _invoke(
                    "bind_window",
                    {
                        "pid": a.get("pid"),
                        "window_id": a.get("window_id"),
                    },
                    timeout=10.0,
                )

            if tool_name == "local_computer_unbind_window":
                return _invoke(
                    "unbind_window",
                    {"binding_id": a.get("binding_id")},
                    timeout=10.0,
                )

            if tool_name == "local_computer_window_observe":
                obs_payload: Dict[str, Any] = {
                    "binding_id": a.get("binding_id"),
                    "include_screenshot": True if a.get("include_screenshot") is None else bool(a.get("include_screenshot")),
                    "include_ui_tree": True if a.get("include_ui_tree") is None else bool(a.get("include_ui_tree")),
                }
                if a.get("max_depth") is not None:
                    obs_payload["max_depth"] = a.get("max_depth")
                if a.get("max_nodes") is not None:
                    obs_payload["max_nodes"] = a.get("max_nodes")
                raw_collab = a.get("collaboration_decision")
                if raw_collab is not None:
                    if isinstance(raw_collab, str):
                        trimmed_collab = raw_collab.strip()
                        if trimmed_collab and trimmed_collab != "none":
                            obs_payload["collaboration_decision"] = trimmed_collab
                    else:
                        obs_payload["collaboration_decision"] = raw_collab
                wait_release_s = 0.0
                if a.get("wait_for_human_release") is not None:
                    wait_flag = bool(a.get("wait_for_human_release"))
                    obs_payload["wait_for_human_release"] = wait_flag
                    if wait_flag:
                        raw_wait_ms = a.get("wait_timeout_ms")
                        try:
                            clamped_wait_ms = max(50, min(15000, int(raw_wait_ms))) if raw_wait_ms is not None else 8000
                        except (TypeError, ValueError):
                            clamped_wait_ms = 8000
                        wait_release_s = clamped_wait_ms / 1000.0
                if a.get("wait_timeout_ms") is not None:
                    obs_payload["wait_timeout_ms"] = a.get("wait_timeout_ms")
                req_timeout_ms = 2500
                if a.get("timeout_ms") is not None:
                    obs_payload["timeout_ms"] = a.get("timeout_ms")
                    try:
                        req_timeout_ms = max(500, min(8000, int(a.get("timeout_ms"))))
                    except (TypeError, ValueError):
                        req_timeout_ms = 2500
                bridge_timeout_s = max(4.0, min(30.0, (req_timeout_ms / 1000.0) + wait_release_s + 4.0))
                res = _invoke("window_observe", obs_payload, timeout=bridge_timeout_s)
                if not res.get("ok"):
                    return res
                if tid and tid in self._cancelled_tool_task_ids:
                    return {
                        "ok": False,
                        "cancelled": True,
                        "error_code": "cancelled",
                        "error": "Window observation cancelled before screenshot upload.",
                    }
                shot = res.get("screenshot")
                if isinstance(shot, dict) and shot.get("ok") and shot.get("base64"):
                    import inspect
                    import tempfile

                    tmp_path = None
                    try:
                        data = base64.b64decode(shot["base64"])
                        fd, tmp_name = tempfile.mkstemp(suffix=".png", prefix="flops-window-shot-")
                        with os.fdopen(fd, "wb") as fh:
                            fh.write(data)
                        tmp_path = Path(tmp_name)
                        vision_fn = self._read_image_for_agent_vision
                        try:
                            sig = inspect.signature(vision_fn)
                            has_kw = ("task_id" in sig.parameters) or any(
                                p.kind == inspect.Parameter.VAR_KEYWORD for p in sig.parameters.values()
                            )
                        except (TypeError, ValueError):
                            has_kw = False
                        if has_kw:
                            vision = vision_fn(
                                tmp_path,
                                task_id=tid or None,
                                upload_timeout_seconds=15.0,
                            )
                        else:
                            vision = vision_fn(tmp_path)
                        if isinstance(vision, dict) and vision.get("ok"):
                            merged = dict(vision)
                            merged["mode"] = res.get("mode") or "independent_window"
                            merged["binding_id"] = res.get("binding_id")
                            merged["session_frame_generation"] = res.get("session_frame_generation")
                            merged["window"] = res.get("window")
                            merged["coordinate_space"] = shot.get("coordinate_space") or "window_logical"
                            merged["logical_width"] = shot.get("logical_width")
                            merged["logical_height"] = shot.get("logical_height")
                            merged["image_width"] = vision.get("width") or shot.get("image_width")
                            merged["image_height"] = vision.get("height") or shot.get("image_height")
                            merged["scale_factor"] = shot.get("scale_factor")
                            for collab_key in (
                                "human_control_state",
                                "collaboration_active",
                                "requires_user_choice",
                                "human_released",
                                "human_yield_remaining_ms",
                                "previous_interrupted_dispatched",
                            ):
                                if collab_key in res:
                                    merged[collab_key] = res.get(collab_key)
                            if "ui_tree" in res:
                                merged["ui_tree"] = res.get("ui_tree")
                            return merged
                        # If vision upload failed or cancelled, still return structured error/ui_tree without raw base64 bloat
                        safe_res = {k: v for k, v in res.items() if k != "screenshot"}
                        shot_err: Dict[str, Any] = {
                            "ok": False,
                            "error": (vision.get("error") if isinstance(vision, dict) else "vision upload failed"),
                        }
                        if isinstance(vision, dict) and vision.get("error_code"):
                            shot_err["error_code"] = vision.get("error_code")
                        if isinstance(vision, dict) and vision.get("cancelled"):
                            safe_res["ok"] = False
                            safe_res["cancelled"] = True
                            safe_res["error_code"] = "cancelled"
                            safe_res["error"] = shot_err["error"]
                        elif not obs_payload["include_ui_tree"]:
                            safe_res["ok"] = False
                            safe_res["error_code"] = shot_err.get("error_code") or "vision_upload_failed"
                            safe_res["error"] = shot_err["error"]
                        safe_res["screenshot"] = shot_err
                        return safe_res
                    except Exception as e:  # noqa: BLE001
                        safe_res = {k: v for k, v in res.items() if k != "screenshot"}
                        safe_res["screenshot"] = {"ok": False, "error": f"window screenshot save/upload failed: {e}"}
                        if not obs_payload["include_ui_tree"]:
                            safe_res["ok"] = False
                            safe_res["error_code"] = "vision_upload_failed"
                            safe_res["error"] = safe_res["screenshot"]["error"]
                        return safe_res
                    finally:
                        if tmp_path is not None:
                            try:
                                tmp_path.unlink(missing_ok=True)
                            except OSError:
                                pass
                return res

            if tool_name == "local_computer_window_action":
                act_payload: Dict[str, Any] = {
                    "binding_id": a.get("binding_id"),
                    "expected_session_frame_generation": a.get("expected_session_frame_generation"),
                    "action": a.get("action"),
                }
                for opt_key in (
                    "element_ref",
                    "target_checked",
                    "expected_checked",
                    "value",
                    "expected_value",
                    "x",
                    "y",
                    "click_delivery",
                    "from_x",
                    "from_y",
                    "to_x",
                    "to_y",
                    "duration_ms",
                    "steps",
                    "text",
                    "key",
                    "modifiers",
                    "timeout_ms",
                    "observe_after_ms",
                    "observe_include_screenshot",
                    "observe_include_ui_tree",
                ):
                    if a.get(opt_key) is not None:
                        act_payload[opt_key] = a.get(opt_key)
                try:
                    raw_act_timeout_ms = float(a.get("timeout_ms")) if a.get("timeout_ms") is not None else 6000.0
                except (TypeError, ValueError):
                    raw_act_timeout_ms = 6000.0
                try:
                    raw_obs_delay_ms = (
                        float(a.get("observe_after_ms"))
                        if a.get("observe_after_ms") is not None
                        else 500.0
                    )
                except (TypeError, ValueError):
                    raw_obs_delay_ms = 500.0
                raw_obs_delay_ms = max(0.0, min(5000.0, raw_obs_delay_ms))
                # Cover action execution + post-action delay + passive glance observe + headroom
                bridge_timeout_s = max(
                    15.0,
                    min(30.0, (max(1000.0, raw_act_timeout_ms) + raw_obs_delay_ms + 7000.0) / 1000.0),
                )
                res = _invoke("window_action", act_payload, timeout=bridge_timeout_s)
                if not isinstance(res, dict):
                    return res
                shot = res.get("screenshot")
                if isinstance(shot, dict) and shot.get("ok") and shot.get("base64"):
                    import inspect
                    import tempfile

                    tmp_path = None
                    try:
                        is_cancelled = False
                        if tid:
                            with self._active_process_lock:
                                is_cancelled = tid in self._cancelled_tool_task_ids
                        if is_cancelled:
                            safe_res = {k: v for k, v in res.items() if k != "screenshot"}
                            po = dict(safe_res.get("post_observe") or {}) if isinstance(safe_res.get("post_observe"), dict) else {}
                            po.update({
                                "ok": False,
                                "status": "interrupted",
                                "error_code": "cancelled",
                                "error": "Post-action observation cancelled before screenshot upload; action was already dispatched.",
                                "action_already_dispatched": bool(safe_res.get("dispatched")),
                            })
                            safe_res["post_observe"] = po
                            safe_res["screenshot"] = {"ok": False, "error_code": "cancelled", "error": po["error"]}
                            if safe_res.get("dispatched"):
                                safe_res["retry_safe"] = False
                            return safe_res
                        data = base64.b64decode(shot["base64"])
                        fd, tmp_name = tempfile.mkstemp(suffix=".png", prefix="flops-window-act-shot-")
                        with os.fdopen(fd, "wb") as fh:
                            fh.write(data)
                        tmp_path = Path(tmp_name)
                        vision_fn = self._read_image_for_agent_vision
                        try:
                            sig = inspect.signature(vision_fn)
                            has_kw = ("task_id" in sig.parameters) or any(
                                p.kind == inspect.Parameter.VAR_KEYWORD for p in sig.parameters.values()
                            )
                        except (TypeError, ValueError):
                            has_kw = False
                        if has_kw:
                            vision = vision_fn(
                                tmp_path,
                                task_id=tid or None,
                                upload_timeout_seconds=15.0,
                            )
                        else:
                            vision = vision_fn(tmp_path)
                        if isinstance(vision, dict) and vision.get("ok"):
                            uploaded_shot = dict(vision)
                            uploaded_shot["coordinate_space"] = shot.get("coordinate_space") or "window_logical"
                            uploaded_shot["logical_width"] = shot.get("logical_width")
                            uploaded_shot["logical_height"] = shot.get("logical_height")
                            uploaded_shot["image_width"] = vision.get("width") or shot.get("image_width")
                            uploaded_shot["image_height"] = vision.get("height") or shot.get("image_height")
                            uploaded_shot["scale_factor"] = shot.get("scale_factor")
                            out = dict(res)
                            out["screenshot"] = uploaded_shot
                            return out
                        # Action already succeeded/dispatched: NEVER flip ok=False or trigger retry; report upload error separately!
                        safe_res = {k: v for k, v in res.items() if k != "screenshot"}
                        err_msg = (
                            vision.get("error")
                            if isinstance(vision, dict) and vision.get("error")
                            else "post-action screenshot vision upload failed"
                        )
                        err_code = (
                            vision.get("error_code")
                            if isinstance(vision, dict) and vision.get("error_code")
                            else ("cancelled" if isinstance(vision, dict) and vision.get("cancelled") else "vision_upload_failed")
                        )
                        po = dict(safe_res.get("post_observe") or {}) if isinstance(safe_res.get("post_observe"), dict) else {}
                        po.update({
                            "ok": False,
                            "status": "interrupted" if err_code == "cancelled" else "upload_failed",
                            "error_code": err_code,
                            "error": err_msg,
                            "action_already_dispatched": bool(safe_res.get("dispatched")),
                        })
                        safe_res["post_observe"] = po
                        safe_res["screenshot"] = {"ok": False, "error_code": err_code, "error": err_msg}
                        if safe_res.get("dispatched"):
                            safe_res["retry_safe"] = False
                        return safe_res
                    except Exception as e:  # noqa: BLE001
                        safe_res = {k: v for k, v in res.items() if k != "screenshot"}
                        err_msg = f"post-action screenshot save/upload failed: {e}"
                        po = dict(safe_res.get("post_observe") or {}) if isinstance(safe_res.get("post_observe"), dict) else {}
                        po.update({
                            "ok": False,
                            "status": "upload_failed",
                            "error_code": "vision_upload_failed",
                            "error": err_msg,
                            "action_already_dispatched": bool(safe_res.get("dispatched")),
                        })
                        safe_res["post_observe"] = po
                        safe_res["screenshot"] = {"ok": False, "error_code": "vision_upload_failed", "error": err_msg}
                        if safe_res.get("dispatched"):
                            safe_res["retry_safe"] = False
                        return safe_res
                    finally:
                        if tmp_path is not None:
                            try:
                                tmp_path.unlink(missing_ok=True)
                            except OSError:
                                pass
                return res

            if tool_name == "local_computer_screenshot":
                res = _invoke("screenshot", {"display_id": a.get("display_id")}, timeout=30.0)
                if not res.get("ok"):
                    return res
                b64 = res.get("base64") or ""
                if not b64:
                    return {"ok": False, "error": "computer screenshot returned empty image"}
                import tempfile

                tmp_path = None
                try:
                    data = base64.b64decode(b64)
                    fd, tmp_name = tempfile.mkstemp(suffix=".png", prefix="flops-computer-shot-")
                    with os.fdopen(fd, "wb") as fh:
                        fh.write(data)
                    tmp_path = Path(tmp_name)
                    import inspect
                    vision_fn = self._read_image_for_agent_vision
                    try:
                        sig = inspect.signature(vision_fn)
                        has_kw = ("task_id" in sig.parameters) or any(
                            p.kind == inspect.Parameter.VAR_KEYWORD for p in sig.parameters.values()
                        )
                    except (TypeError, ValueError):
                        has_kw = False
                    if has_kw:
                        vision = vision_fn(
                            tmp_path,
                            task_id=tid or None,
                            upload_timeout_seconds=15.0,
                        )
                    else:
                        vision = vision_fn(tmp_path)
                    if isinstance(vision, dict) and vision.get("ok"):
                        logical_w = res.get("logical_width")
                        logical_h = res.get("logical_height")
                        img_w = vision.get("width") or res.get("image_width")
                        img_h = vision.get("height") or res.get("image_height")
                        vision["display_id"] = res.get("display_id")
                        vision["origin_x"] = res.get("origin_x")
                        vision["origin_y"] = res.get("origin_y")
                        vision["logical_width"] = logical_w
                        vision["logical_height"] = logical_h
                        vision["scale_factor"] = res.get("scale_factor")
                        vision["image_width"] = img_w
                        vision["image_height"] = img_h
                        vision["coordinate_space"] = res.get("coordinate_space") or "display_logical"
                        if res.get("frame_generation") is not None:
                            vision["frame_generation"] = res.get("frame_generation")
                        if res.get("display_topology_hash") is not None:
                            vision["display_topology_hash"] = res.get("display_topology_hash")
                        if res.get("foreground_window") is not None:
                            vision["foreground_window"] = res.get("foreground_window")
                        if logical_w and img_w:
                            vision["coord_scale_x"] = round(float(logical_w) / float(img_w), 6)
                        if logical_h and img_h:
                            vision["coord_scale_y"] = round(float(logical_h) / float(img_h), 6)
                    return vision
                except Exception as e:  # noqa: BLE001
                    return {"ok": False, "error": f"computer screenshot save/upload failed: {e}"}
                finally:
                    if tmp_path is not None:
                        try:
                            tmp_path.unlink(missing_ok=True)
                        except OSError:
                            pass

            if tool_name == "local_computer_mouse_move":
                return _invoke(
                    "mouse_move",
                    _with_shared_guards({"x": a.get("x"), "y": a.get("y"), "display_id": a.get("display_id")}),
                    timeout=15.0,
                )

            if tool_name == "local_computer_mouse_click":
                return _invoke(
                    "mouse_click",
                    _with_shared_guards({
                        "x": a.get("x"),
                        "y": a.get("y"),
                        "button": a.get("button"),
                        "click_count": a.get("click_count"),
                        "modifiers": a.get("modifiers"),
                        "display_id": a.get("display_id"),
                    }),
                    timeout=15.0,
                )

            if tool_name == "local_computer_mouse_drag":
                return _invoke(
                    "mouse_drag",
                    _with_shared_guards({
                        "from_x": a.get("from_x"),
                        "from_y": a.get("from_y"),
                        "to_x": a.get("to_x"),
                        "to_y": a.get("to_y"),
                        "button": a.get("button"),
                        "duration_ms": a.get("duration_ms"),
                        "modifiers": a.get("modifiers"),
                        "display_id": a.get("display_id"),
                    }),
                    timeout=20.0,
                )

            if tool_name == "local_computer_mouse_scroll":
                return _invoke(
                    "mouse_scroll",
                    _with_shared_guards({
                        "x": a.get("x"),
                        "y": a.get("y"),
                        "delta_x": a.get("delta_x"),
                        "delta_y": a.get("delta_y"),
                        "display_id": a.get("display_id"),
                    }),
                    timeout=15.0,
                )

            if tool_name == "local_computer_type":
                return _invoke(
                    "type",
                    _with_shared_guards({"text": a.get("text")}),
                    timeout=25.0,
                )

            if tool_name == "local_computer_press_key":
                return _invoke(
                    "press_key",
                    _with_shared_guards({"key": a.get("key"), "modifiers": a.get("modifiers")}),
                    timeout=15.0,
                )

            return {"ok": False, "error": f"Unknown computer-use tool: {tool_name}"}
        finally:
            if tid:
                with self._active_process_lock:
                    self._active_computer_use_task_ids.discard(tid)
                    self._active_computer_use_task_owners.pop(tid, None)
                    self._cancelled_tool_task_ids.discard(tid)

    def _run_local_tool_task(
        self,
        tool_name: str,
        arguments: Dict[str, Any],
        task: Optional[Dict[str, Any]] = None,
        stream_sender: Optional[Any] = None,
        meta_sender: Optional[Any] = None,
    ) -> Dict[str, Any]:
        if tool_name == "local_browser_relay":
            # 跨机中继：远端 UI（经 server）操作本机浏览器。command/args 由 server 透传；帧/输入不经 LLM。
            _rcid = ((task or {}).get("conversation_id") if isinstance(task, dict) else "") or ""
            return self._run_local_browser_relay(arguments, conversation_id=_rcid)
        if tool_name.startswith("local_browser_"):
            _bcid = ((task or {}).get("conversation_id") if isinstance(task, dict) else "") or ""
            return self._run_local_browser_tool(tool_name, arguments, conversation_id=_bcid)
        if tool_name.startswith("local_computer_"):
            _task = task if isinstance(task, dict) else {}
            _ctid = str(_task.get("task_id") or "").strip()
            _ccid = str(_task.get("conversation_id") or "").strip()
            _cuid = str(_task.get("user_id") or "").strip()
            _crid = normalize_computer_use_run_id(_task.get("run_id"))
            _cvid = normalize_computer_use_visual_id(_task.get("computer_use_visual_id"))
            return self._run_local_computer_tool(
                tool_name,
                arguments,
                task_id=_ctid,
                conversation_id=_ccid,
                user_id=_cuid,
                run_id=_crid,
                computer_use_visual_id=_cvid,
            )
        if tool_name == "local_git_query":
            tid = str((task or {}).get("task_id") or "")
            try:
                if arguments.get("_git_superseded") or tid in self._cancelled_tool_task_ids:
                    return {"ok": False, "cancelled": True, "error": "Git query superseded before execution"}
                return self._git_queries.query(arguments, self._resolve_workspace_path,
                    cancelled=lambda: tid in self._cancelled_tool_task_ids)
            finally:
                self._cancelled_tool_task_ids.discard(tid)
        if tool_name == "local_exec_command":
            tid = (task or {}).get("task_id") if isinstance(task, dict) else None
            # background 分支需要 conversation_id 以便服务端反查归属；通过 payload 私字段透传
            if isinstance(arguments, dict) and bool(arguments.get("background")):
                arguments = dict(arguments)
                arguments["_conversation_id"] = (
                    (task or {}).get("conversation_id") if isinstance(task, dict) else ""
                ) or ""
            return self.exec_workspace_command(
                arguments,
                stream_sender=stream_sender,
                task_id=tid,
                meta_sender=meta_sender,
            )
        if tool_name == "local_task_list":
            include_running_only = bool((arguments or {}).get("running_only")) if isinstance(arguments, dict) else False
            limit_raw = (arguments or {}).get("limit") if isinstance(arguments, dict) else None
            offset_raw = (arguments or {}).get("offset") if isinstance(arguments, dict) else 0
            limit_val: Optional[int] = None
            if limit_raw is not None:
                try:
                    limit_val = int(limit_raw)
                except (TypeError, ValueError):
                    limit_val = None
            try:
                offset_val = max(0, int(offset_raw or 0))
            except (TypeError, ValueError):
                offset_val = 0
            page = get_bg_task_registry().list_tasks_page(
                include_running_only=include_running_only,
                limit=limit_val,
                offset=offset_val,
            )
            title_cache: Dict[tuple, Dict[str, Any]] = {}
            for row in page.get("tasks") or []:
                if not isinstance(row, dict) or row.get("kind") != "subagent":
                    continue
                sa_kind = str(row.get("subagent_kind") or "").strip().lower()
                sa_sid = str(row.get("session_id") or "").strip()
                if not sa_kind or not sa_sid:
                    continue
                cache_key = (sa_kind, sa_sid)
                if cache_key not in title_cache:
                    title_cache[cache_key] = read_explicit_title(sa_kind, sa_sid)
                explicit = title_cache[cache_key]
                if explicit.get("title"):
                    row["title"] = explicit["title"]
                    row["title_source"] = explicit.get("title_source") or "flops.explicit_title"
                    row["title_status"] = explicit.get("title_status") or "available"
                    if sa_kind == "agy" and str(row.get("description") or "").strip().lower() in (
                        "antigravity acp",
                        "antigravity acp recovery",
                    ):
                        row["description"] = explicit["title"]
            return {"ok": True, **page}
        if tool_name == "local_task_stop":
            tid = (arguments or {}).get("task_id") if isinstance(arguments, dict) else None
            if not isinstance(tid, str) or not tid.strip():
                return {"ok": False, "error": "task_id is required"}
            grace_raw = (arguments or {}).get("grace_seconds") if isinstance(arguments, dict) else None
            try:
                grace = float(grace_raw) if grace_raw is not None else 3.0
            except (TypeError, ValueError):
                grace = 3.0
            return get_bg_task_registry().stop(tid.strip(), grace_seconds=max(0.0, grace))
        if tool_name == "local_task_wait":
            tid = (arguments or {}).get("task_id") if isinstance(arguments, dict) else None
            if not isinstance(tid, str) or not tid.strip():
                return {"ok": False, "error": "task_id is required"}
            t_raw = (arguments or {}).get("timeout_seconds") if isinstance(arguments, dict) else None
            try:
                t = float(t_raw) if t_raw is not None else 30.0
            except (TypeError, ValueError):
                t = 30.0
            return get_bg_task_registry().wait_task(tid.strip(), timeout_seconds=max(0.1, t))
        if tool_name == "local_task_detail":
            tid = (arguments or {}).get("task_id") if isinstance(arguments, dict) else None
            if not isinstance(tid, str) or not tid.strip():
                return {"ok": False, "error": "task_id is required"}
            tb_raw = (arguments or {}).get("tail_bytes") if isinstance(arguments, dict) else None
            try:
                tb = int(tb_raw) if tb_raw is not None else None
            except (TypeError, ValueError):
                tb = None
            detail = get_bg_task_registry().get_task_detail(tid.strip(), tail_bytes=tb)
            if detail is None:
                return {"ok": False, "error": f"task not found: {tid.strip()}"}
            return {"ok": True, "task": detail}
        if tool_name == "local_delete":
            tid = (task or {}).get("task_id") if isinstance(task, dict) else None
            return self.delete_workspace_path(
                arguments,
                stream_sender=stream_sender,
                task_id=tid,
                meta_sender=meta_sender,
            )
        if tool_name == "local_powershell_help":
            _ = stream_sender, meta_sender, task, arguments
            return build_local_powershell_help_result()
        if tool_name == "local_terminal_read":
            a = arguments if isinstance(arguments, dict) else {}
            tid = str(a.get("term_id") or "").strip()
            if not tid:
                return {"ok": False, "error": "term_id is required"}
            from ...executor.terminal_cwd import make_owner_scope as _term_scope
            _scope = _term_scope(
                shared_dispatch=bool(a.get("_shared_dispatch")),
                actor_user_id=str(a.get("_actor_user_id") or ""),
            )
            return get_terminal_manager().read_scrollback(
                tid,
                str(a.get("mode") or "tail"),
                lines=a.get("lines"),
                anchor_sha256=str(a.get("anchor_sha256") or ""),
                anchor_text=str(a.get("anchor_text") or ""),
                nth_from_end=a.get("nth_from_end") or 1,
                before=a.get("before"),
                after=a.get("after"),
                owner_scope=_scope,
            )
        if tool_name == "local_terminal_list":
            a = arguments if isinstance(arguments, dict) else {}
            from ...executor.terminal_cwd import make_owner_scope as _term_scope
            _scope = _term_scope(
                shared_dispatch=bool(a.get("_shared_dispatch")),
                actor_user_id=str(a.get("_actor_user_id") or ""),
            )
            terminals = get_terminal_manager().list_sessions(owner_scope=_scope)
            return {"ok": True, "count": len(terminals), "terminals": terminals}
        if tool_name == "local_terminal_send":
            a = arguments if isinstance(arguments, dict) else {}
            tid = str(a.get("term_id") or "").strip()
            if not tid:
                return {"ok": False, "error": "term_id is required"}
            data = a.get("data")
            if not isinstance(data, str):
                return {"ok": False, "error": "data is required (string)"}
            from ...executor.terminal_cwd import make_owner_scope as _term_scope
            _scope = _term_scope(
                shared_dispatch=bool(a.get("_shared_dispatch")),
                actor_user_id=str(a.get("_actor_user_id") or ""),
            )
            return get_terminal_manager().write_input(
                tid, data, read_after_ms=a.get("read_after_ms"), owner_scope=_scope
            )
        if tool_name == "local_terminal_open":
            a = arguments if isinstance(arguments, dict) else {}
            shared = bool(a.get("_shared_dispatch"))
            from ...executor.terminal_cwd import make_owner_scope as _term_scope
            _scope = _term_scope(
                shared_dispatch=shared,
                actor_user_id=str(a.get("_actor_user_id") or ""),
            )
            resolved_cwd = (
                self._resolve_subagent_cwd_for_payload(str(a.get("cwd") or ""), a)
                if shared
                else self._resolve_workspace_path(str(a.get("cwd") or ""))
            )
            return get_terminal_manager().open_session(
                cwd=str(resolved_cwd),
                cols=a.get("cols"),
                rows=a.get("rows"),
                owner_scope=_scope,
            )
        if tool_name == "local_terminal_close":
            a = arguments if isinstance(arguments, dict) else {}
            from ...executor.terminal_cwd import make_owner_scope as _term_scope
            _scope = _term_scope(
                shared_dispatch=bool(a.get("_shared_dispatch")),
                actor_user_id=str(a.get("_actor_user_id") or ""),
            )
            return get_terminal_manager().close_session(str(a.get("term_id") or ""), owner_scope=_scope)
        if tool_name == "local_terminal_open_in_system_app":
            a = arguments if isinstance(arguments, dict) else {}
            from ...executor.system_terminal import open_terminal_in_system_app
            return open_terminal_in_system_app(
                get_terminal_manager(),
                term_id=str(a.get("term_id") or ""),
                explicit_cwd=str(a.get("cwd") or ""),
                shared_dispatch=bool(a.get("_shared_dispatch")),
                actor_user_id=str(a.get("_actor_user_id") or ""),
            )
        if tool_name == "local_list_files":
            return self.list_workspace_files(arguments)
        if tool_name == "local_search_files":
            tid = (task or {}).get("task_id") if isinstance(task, dict) else None
            return self.search_workspace_files(arguments, task_id=tid)
        if tool_name == "local_document_parse":
            return parse_document(arguments, self._resolve_workspace_path)
        if tool_name == "local_read_file":
            return self.read_workspace_text(arguments)
        if tool_name == "local_stat_file":
            return self.stat_workspace_file(arguments)
        if tool_name == "local_performance_read_window":
            return self._performance_sampler.read_window(arguments)
        if tool_name == "local_disk_scan_start":
            _ = stream_sender, meta_sender, task
            a = arguments if isinstance(arguments, dict) else {}
            resolved = self._resolve_workspace_path(str(a.get("path") or ""))
            options = a.get("options") if isinstance(a.get("options"), dict) else {}
            return self._disk_scans.start(str(resolved), options)
        if tool_name == "local_disk_scan_snapshot":
            _ = stream_sender, meta_sender, task
            a = arguments if isinstance(arguments, dict) else {}
            return self._disk_scans.snapshot(
                str(a.get("scan_id") or ""),
                focus_path=a.get("focus_path"),
                top_n=a.get("top_n"),
                max_depth=a.get("max_depth"),
                view_path=a.get("view_path"),
            )
        if tool_name == "local_disk_scan_stop":
            _ = stream_sender, meta_sender, task
            a = arguments if isinstance(arguments, dict) else {}
            return self._disk_scans.stop(str(a.get("scan_id") or ""))
        if tool_name == "local_disk_scan_delete":
            # 用户在磁盘透镜里右键删除。path 直接按扫描树里的绝对路径匹配（**不过**
            # _resolve_workspace_path：扫描根可以在工作区之外，节点路径本来就是扫描时
            # 产出的绝对路径），越界防护由 delete_path 用扫描根做严格子树判定。
            _ = stream_sender, meta_sender, task
            a = arguments if isinstance(arguments, dict) else {}
            return self._disk_scans.delete_path(str(a.get("scan_id") or ""), str(a.get("path") or ""))
        if tool_name == "local_write_file":
            return self.write_workspace_text(arguments)
        if tool_name == "local_edit_file":
            return self.edit_workspace_text(arguments)
        if tool_name == "local_detect_run_summary":
            return self.detect_project_run_summary(arguments)
        if tool_name == "local_file_to_attachment_url":
            tid = (task or {}).get("task_id") if isinstance(task, dict) else None
            tc = (task or {}).get("conversation_id") if isinstance(task, dict) else None
            conv = str(tc).strip() if tc is not None else ""
            return self.local_file_to_attachment_url(
                arguments,
                meta_sender=meta_sender,
                task_id=tid,
                conversation_id=conv or None,
            )
        if tool_name == "local_file_to_preview_url":
            tid = (task or {}).get("task_id") if isinstance(task, dict) else None
            tc = (task or {}).get("conversation_id") if isinstance(task, dict) else None
            conv = str(tc).strip() if tc is not None else ""
            return self.local_file_to_preview_url(
                arguments,
                meta_sender=meta_sender,
                task_id=tid,
                conversation_id=conv or None,
            )
        if tool_name == "local_url_to_workspace_file":
            return self.local_url_to_workspace_file(arguments, meta_sender=meta_sender)
        if tool_name == "local_subagent_list_models":
            return self.list_subagent_models(arguments)
        if tool_name == "local_flowdrive_download":
            return self.flowdrive_download(arguments)
        agent = tool_name.removeprefix("local_").removesuffix("_agent")
        if tool_name == f"local_{agent}_agent" and agent in {"codex", "claude", "cursor", "agy"}:
            from ...executor.running_agent_sessions import account_scope, dispatch_scope

            context = task or {}
            tid = context.get("task_id")
            if isinstance(arguments, dict) and arguments.get("background"):
                arguments = {**arguments, "_conversation_id": context.get("conversation_id") or ""}
            run = getattr(self, f"run_{agent}_agent")

            def invoke():
                return run(arguments, task_context=task, stream_sender=stream_sender, task_id=tid, meta_sender=meta_sender)

            scope = dispatch_scope.get()
            if scope is None or scope != account_scope(self.store.load()) or not tid:
                return invoke()
            registry = get_bg_task_registry()
            background = isinstance(arguments, dict) and bool(arguments.get("background"))

            def complete_cancelled_start():
                result = {
                    "ok": False, "success": False, "agent_ok": False, "exit_code": 130,
                    "agent_type": agent, "task_id": tid, "background": background,
                    "execution_status": "interrupted",
                    "delivery": {"status": "not_delivered", "phase": "startup"},
                    "terminal_error": {"code": "user_interrupted", "message": "Subagent startup interrupted by user.",
                                       "source": "executor"},
                }
                if background:
                    registry.complete_unstarted_agent(tid, agent, context, arguments, result)
                return result

            return self.coding_agents.running_sessions.run(
                registry, scope, agent, tid, background, invoke, complete_cancelled_start,
            )
        if tool_name == "local_cursor_agent_list_sessions":
            return self.list_cursor_agent_sessions(arguments)
        if tool_name == "local_cursor_agent_get_session":
            return self.get_cursor_agent_session(arguments)
        if tool_name == "local_claude_agent_list_sessions":
            return self.list_claude_agent_sessions(arguments)
        if tool_name == "local_claude_agent_get_session":
            return self.get_claude_agent_session(arguments)
        if tool_name == "local_codex_agent_list_sessions":
            return self.list_codex_agent_sessions(arguments)
        if tool_name == "local_codex_agent_get_session":
            return self.get_codex_agent_session(arguments)
        if tool_name == "local_agy_agent_list_sessions":
            return self.list_agy_agent_sessions(arguments)
        if tool_name == "local_agy_agent_get_session":
            return self.get_agy_agent_session(arguments)
        if tool_name == "_flops_install_skill_extract":
            return self.install_skill_from_flops_artifact(arguments)
        if tool_name == "_flops_uninstall_skill":
            return self.uninstall_skill_from_flops_workspace(arguments)
        if tool_name == "_flops_invoke_skill_prepare":
            return self.prepare_skill_invoke_for_flops(arguments)
        raise RuntimeErrorResponse(400, f"Unknown local tool: {tool_name}")

    def _handle_ws_computer_use_visual_clear(
        self,
        *,
        conversation_id: str = "",
        account_id: str = "",
        run_id: Any = "",
        computer_use_visual_id: Any = "",
        reason: str = "",
    ) -> Dict[str, Any]:
        """转发 WS computer_use_visual_clear 到 Electron 主进程 POST /visual-clear。

        严格使用本条 WS 连接已认证账号 account_id，绝不读消息内用户或切换后的新登录会话。
        """
        return clear_computer_use_visual(
            conversation_id=conversation_id,
            user_id=account_id,
            run_id=run_id,
            computer_use_visual_id=computer_use_visual_id,
            reason=reason,
        )

    def _handle_ws_run_tool(
        self,
        send_chunk: Any,
        task_id: str,
        tool_name: str,
        arguments: Dict[str, Any],
        send_meta: Optional[Any] = None,
        conversation_id: str = "",
        origin_device_id: Optional[str] = None,
        *,
        run_id: str = "",
        computer_use_visual_id: str = "",
        authenticated_user_id: str = "",
    ) -> Dict[str, Any]:
        session = self.store.load()
        if not session:
            raise RuntimeErrorResponse(401, "Not logged in")
        # 防御性清理：极端情况下若某个 task_id 复用了历史已被标记取消的 id，
        # 一启动就 discard，避免新任务一进来就被判为 cancelled（正常路径由 finally 块清理）。
        tid = str(task_id or "").strip()
        if tid and tool_name != "local_git_query":
            with self._active_process_lock:
                self._cancelled_tool_task_ids.discard(tid)
        device = self._device_info()
        origin = current_origin_device_id() if origin_device_id is None else origin_device_id
        origin = origin.strip() if isinstance(origin, str) else ""
        is_computer_use = str(tool_name or "").startswith("local_computer_")
        pinned_uid = str(authenticated_user_id or "").strip()
        effective_uid = pinned_uid if (is_computer_use and pinned_uid) else session.user_id
        task: Dict[str, Any] = {
            "task_id": task_id,
            "origin_device_id": origin,
            "user_id": effective_uid,
            "device_id": device["device_id"],
            "conversation_id": str(conversation_id or "").strip(),
        }
        if is_computer_use:
            clean_rid = normalize_computer_use_run_id(run_id)
            clean_vid = normalize_computer_use_visual_id(computer_use_visual_id)
            if clean_rid:
                task["run_id"] = clean_rid
            if clean_vid:
                task["computer_use_visual_id"] = clean_vid
        with bind_origin_device_id(origin):
            return self._run_local_tool_task(
                tool_name,
                arguments,
                task=task,
                stream_sender=send_chunk,
                meta_sender=send_meta,
            )

    def _get_executor_capabilities_list(self) -> List[str]:
        """与 get_executor_config() / runtime_info 一致，用于 WS 建连与连接内 update_capabilities。

        在 _base_executor_capabilities 上追加 WS 路径独有的能力（后台/task/skills.invoke）。"""
        caps = self._base_executor_capabilities()
        caps.extend([
            "executor.command.background",
            # 子 agent 异步 spawn（S3A）：服务端据此才敢给 local_claude_agent / local_cursor_agent
            # 下发 background=true（track=notify/none）。老执行端无此能力 → 服务端退回同步档。
            "executor.subagent.background",
            "executor.skills.invoke",
            "executor.task.list",
            "executor.task.stop",
            "executor.task.wait",
            "executor.task.detail",
        ])
        return caps

    def _list_workspace_skills_for_redis(self) -> List[Dict[str, Any]]:
        from ..workspace_skills_scan import list_workspace_skills_manifest

        device = self._device_info()
        root = str(device.get("workspace_root") or "").strip()
        return list_workspace_skills_manifest(root)

    def get_executor_workspace_skills_show(self) -> Dict[str, Any]:
        """GET /core/executor/skills/show：按位置列出技能与合并后的有效列表（与 WS 上报一致）。"""
        from ..workspace_skills_scan import list_workspace_skills_manifest, list_workspace_skills_split_by_location

        device = self._device_info()
        root = str(device.get("workspace_root") or "").strip()
        by_loc = list_workspace_skills_split_by_location(root)
        merged = list_workspace_skills_manifest(root)
        return {
            "ok": True,
            "workspace_root": root,
            "by_location": by_loc,
            "effective_for_model": merged,
        }

    @staticmethod
    def _skill_registry_query_flat(raw: Dict[str, Any]) -> Dict[str, str]:
        out: Dict[str, str] = {}
        if not isinstance(raw, dict):
            return out
        for k, v in raw.items():
            ks = str(k).strip()
            if not ks or v is None:
                continue
            vs = str(v).strip()
            if not vs:
                continue
            out[ks] = vs
        return out

    def proxy_skill_registry_hot(self, query: Dict[str, Any]) -> Any:
        session = self._load_session_or_raise()
        return self.client_remote.skill_registry_hot(
            base_url=session.server_base_url,
            access_token=session.access_token,
            query=self._skill_registry_query_flat(query),
        )

    def proxy_skill_registry_search(self, query: Dict[str, Any]) -> Any:
        session = self._load_session_or_raise()
        return self.client_remote.skill_registry_search(
            base_url=session.server_base_url,
            access_token=session.access_token,
            query=self._skill_registry_query_flat(query),
        )

    def proxy_skill_registry_detail(self, query: Dict[str, Any]) -> Any:
        session = self._load_session_or_raise()
        return self.client_remote.skill_registry_detail(
            base_url=session.server_base_url,
            access_token=session.access_token,
            query=self._skill_registry_query_flat(query),
        )

    def proxy_local_executor_devices(self) -> Any:
        session = self._load_session_or_raise()
        payload = self.client_remote.local_executor_devices(
            base_url=session.server_base_url,
            access_token=session.access_token,
        )
        return _mark_shared_device_names(payload)

    def proxy_local_executor_coding_sessions(
        self,
        device_id: str,
        agent_type: str,
        *,
        cwd: str = "",
        query: str = "",
        limit: int = 30,
        conversation_id: str = "",
    ) -> Any:
        session = self._load_session_or_raise()
        return self.client_remote.local_executor_coding_sessions(
            base_url=session.server_base_url,
            access_token=session.access_token,
            device_id=device_id,
            agent_type=agent_type,
            cwd=cwd,
            query=query,
            limit=limit,
            conversation_id=conversation_id,
        )

    def proxy_local_executor_shares(self, device_id: str) -> Any:
        session = self._load_session_or_raise()
        return self.client_remote.local_executor_shares(
            base_url=session.server_base_url,
            access_token=session.access_token,
            device_id=device_id,
        )

    def proxy_local_executor_share_grant(self, device_id: str, payload: Dict[str, Any]) -> Any:
        grantee = str((payload or {}).get("user_id") or "").strip()
        if not grantee:
            raise RuntimeErrorResponse(400, "user_id is required")
        session = self._load_session_or_raise()
        return self.client_remote.local_executor_share_grant(
            base_url=session.server_base_url,
            access_token=session.access_token,
            device_id=device_id,
            grantee_user_id=grantee,
        )

    def proxy_local_executor_share_revoke(self, device_id: str, grantee_user_id: str) -> Any:
        session = self._load_session_or_raise()
        return self.client_remote.local_executor_share_revoke(
            base_url=session.server_base_url,
            access_token=session.access_token,
            device_id=device_id,
            grantee_user_id=grantee_user_id,
        )

    def proxy_local_executor_bg_tasks(self, device_id: str, running_only: bool = True) -> Any:
        session = self._load_session_or_raise()
        return self.client_remote.local_executor_bg_tasks(
            base_url=session.server_base_url,
            access_token=session.access_token,
            device_id=device_id,
            running_only=running_only,
        )

    def proxy_local_executor_bg_task_detail(
        self, device_id: str, task_id: str, tail_bytes: int = 16384
    ) -> Any:
        session = self._load_session_or_raise()
        return self.client_remote.local_executor_bg_task_detail(
            base_url=session.server_base_url,
            access_token=session.access_token,
            device_id=device_id,
            task_id=task_id,
            tail_bytes=tail_bytes,
        )

    def proxy_skill_registry_install(self, payload: Dict[str, Any]) -> Any:
        session = self._load_session_or_raise()
        body = payload if isinstance(payload, dict) else {}
        return self.client_remote.skill_registry_install_to_executor(
            base_url=session.server_base_url,
            access_token=session.access_token,
            payload=body,
            device_id=session.device_id,
        )

    def proxy_skill_registry_uninstall(self, payload: Dict[str, Any]) -> Any:
        session = self._load_session_or_raise()
        body = payload if isinstance(payload, dict) else {}
        return self.client_remote.skill_registry_uninstall_from_executor(
            base_url=session.server_base_url,
            access_token=session.access_token,
            payload=body,
            device_id=session.device_id,
        )

    def migrate_executor_workspace_skills_legacy(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        """
        POST /core/executor/skills/migrate：将 workspace/skills/<slug>/ 迁至 .flops/skills/<slug>/。
        仅处理含 SKILL.md 的子目录；目标已存在时默认跳过，可 overwrite=true 先删再迁。
        临时能力，未来可能移除。
        """
        dry_run = bool(payload.get("dry_run"))
        overwrite = bool(payload.get("overwrite"))
        root = self._workspace_root()
        legacy = (root / "skills").resolve()
        dest_root = (root / ".flops" / "skills").resolve()

        moved: List[Dict[str, Any]] = []
        would_move: List[Dict[str, Any]] = []
        skipped: List[Dict[str, Any]] = []
        errors: List[Dict[str, Any]] = []

        if not legacy.is_dir():
            return {
                "ok": True,
                "dry_run": dry_run,
                "overwrite": overwrite,
                "workspace_root": str(root),
                "moved": [],
                "would_move": [],
                "skipped": [],
                "errors": [],
                "message": "legacy skills/ 不存在，无需迁移",
                "deprecation": "This migrate API is temporary; may be removed in a future core version.",
            }

        dest_root.mkdir(parents=True, exist_ok=True)

        for entry in sorted(legacy.iterdir(), key=lambda p: p.name.lower()):
            if not entry.is_dir() or entry.name.startswith("."):
                continue
            skill_md = entry / "SKILL.md"
            if not skill_md.is_file():
                continue
            slug = entry.name.strip()
            if not slug:
                continue
            rel_from = f"skills/{slug}"
            rel_to = f".flops/skills/{slug}"
            dest = dest_root / slug

            if dest.exists():
                if overwrite:
                    rec = {"slug": slug, "from": rel_from, "to": rel_to}
                    if dry_run:
                        rec["action"] = "would_remove_target_then_move"
                        would_move.append(rec)
                    else:
                        try:
                            shutil.rmtree(dest)
                            shutil.move(str(entry), str(dest))
                            moved.append(rec)
                        except OSError as exc:
                            errors.append({"slug": slug, "error": str(exc)})
                else:
                    skipped.append(
                        {
                            "slug": slug,
                            "reason": "target_exists",
                            "detail": rel_to,
                            "hint": "使用 overwrite=true 可删除目标目录后迁移，或先手动处理冲突",
                        }
                    )
            elif dry_run:
                would_move.append({"slug": slug, "from": rel_from, "to": rel_to, "action": "would_move"})
            else:
                try:
                    shutil.move(str(entry), str(dest))
                    moved.append({"slug": slug, "from": rel_from, "to": rel_to})
                except OSError as exc:
                    errors.append({"slug": slug, "error": str(exc)})

        return {
            "ok": len(errors) == 0,
            "dry_run": dry_run,
            "overwrite": overwrite,
            "workspace_root": str(root),
            "moved": moved,
            "would_move": would_move,
            "skipped": skipped,
            "errors": errors,
            "deprecation": "This migrate API is temporary; may be removed in a future core version.",
        }

    def _start_wsl_keepalive(self) -> None:
        """WSL2 默认空闲后会下电整个 VM（vmIdleTimeout，默认约 60s），零散命令会反复吃 ~3s 冷启动。

        本机装了 WSL 才起一个低频常驻线程，每 50s `wsl -- true` 把默认 distro 焊住（< 60s 窗口）。
        把冷启动从「每条零散命令一次」降到「executor 生命周期至多一次」。daemon 线程，随进程退出。
        """
        if sys.platform != "win32":
            return
        if self._wsl_keepalive_thread and self._wsl_keepalive_thread.is_alive():
            return
        if not _detect_wsl_available():
            return
        wsl = wsl_executable()

        def _ka_loop() -> None:
            while not self._wsl_keepalive_stop.is_set():
                try:
                    subprocess.run(  # noqa: S603
                        [wsl, "--", "true"],
                        timeout=30,
                        stdin=subprocess.DEVNULL,
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                        **windows_subprocess_kwargs(),
                    )
                except Exception:
                    pass
                self._wsl_keepalive_stop.wait(50)

        self._wsl_keepalive_stop.clear()
        self._wsl_keepalive_thread = threading.Thread(
            target=_ka_loop, name="wsl-keepalive", daemon=True
        )
        self._wsl_keepalive_thread.start()

    def start_executor_presence_loop(self) -> None:
        # Stop is terminal for this RuntimeService, including its diagnostic journal.
        if self._stop_event.is_set():
            return
        if self._executor_thread and self._executor_thread.is_alive():
            return

        self._performance_sampler.start()

        # 装了 WSL 就起保活线程，让默认 distro 不因空闲下电（与 executor 在线同生命周期）
        try:
            self._start_wsl_keepalive()
        except Exception:
            pass

        def _loop() -> None:
            import sys
            from ...executor.remote import print
            print("[executor] Background thread started, checking session ...", file=sys.stderr)
            _no_session_log_ts: Optional[float] = None
            while not self._stop_event.is_set():
                session = self.store.load()
                if not session:
                    self._update_executor_connection_state({"connection_state": "waiting_for_login", "retry_in_seconds": 5})
                    import sys
                    import time as _time
                    now = _time.time()
                    # 首次立即打日志，之后每 20 秒打一次
                    if _no_session_log_ts is None or (now - _no_session_log_ts) >= 20:
                        print("[executor] No session (not logged in). WebSocket will not connect. Login via Desktop or POST /core/auth/login first.", file=sys.stderr)
                        _no_session_log_ts = now
                    self._stop_event.wait(5)
                    continue
                _no_session_log_ts = None
                device = self._device_info()
                capabilities = self._get_executor_capabilities_list()
                def _terminal_path_policy() -> Tuple[Optional[Path], bool]:
                    cfg = self.config_store.load()
                    return self._workspace_root(), bool(cfg.get("allow_paths_outside_workspace", False))

                _term_db_dir = getattr(self.config_store, "_file", None)
                _term_db_path = (
                    Path(_term_db_dir).parent / "terminal_cwd.db"
                    if _term_db_dir is not None
                    else SESSION_FILE.parent / "terminal_cwd.db"
                )
                get_terminal_manager().configure(
                    default_cwd=device.get("workspace_root") or "",
                    device_id=device.get("device_id") or "local",
                    path_policy=_terminal_path_policy,
                    state_db_path=_term_db_path,
                )

                # 加密对话后台任务：注册 blob→wire 转换器，task_finished 时把 K_user-包裹的
                # k_conv_blob / k_agent_blob 现场解出再用 server transport.pub 包成 wire 回传，
                # 让服务端为本对话自主起 run 拿到 K_conv（服务端零持有）。每次重连用当前 session 重设。
                def _bg_wire_provider(
                    k_conv_blob: str,
                    k_agent_blob: str,
                    _session: Any = session,
                    _device: Dict[str, Any] = device,
                ) -> Dict[str, str]:
                    out: Dict[str, str] = {}
                    ku_b64 = str(getattr(_session, "k_user_base64", "") or "").strip()
                    if not ku_b64:
                        return out
                    try:
                        from ...client.srp_client import (
                            derive_kconv_from_blob,
                            fetch_transport_pubkey,
                            wrap_kconv_for_wire,
                        )
                        k_user = base64.b64decode(ku_b64)
                        pub = fetch_transport_pubkey(_session.server_base_url, _device["device_id"])
                        if k_conv_blob:
                            out["k_conv_wire"] = wrap_kconv_for_wire(
                                derive_kconv_from_blob(k_conv_blob, k_user), pub
                            )
                        if k_agent_blob:
                            out["k_agent_wire"] = wrap_kconv_for_wire(
                                derive_kconv_from_blob(k_agent_blob, k_user), pub
                            )
                    except Exception as e:
                        print(f"[executor] bg wire provider error: {e}", file=sys.stderr)
                    return out

                # 共享执行端暂存的别人对话的 K_conv → 用 server transport.pub 包成 wire（不需要 K_user）。
                def _escrow_wrapper(kconv: bytes, _session: Any = session, _device: Dict[str, Any] = device) -> str:
                    from ...client.srp_client import fetch_transport_pubkey, wrap_kconv_for_wire
                    pub = fetch_transport_pubkey(_session.server_base_url, _device["device_id"])
                    return wrap_kconv_for_wire(kconv, pub)

                try:
                    get_bg_task_registry().set_wire_provider(_bg_wire_provider)
                    get_bg_task_registry().set_escrow_wrapper(_escrow_wrapper)
                    # Restore terminal receipts whose outbox commit was interrupted.
                    # This starts no Codex process and never resumes unfinished work.
                    try:
                        self._codex_controller(codex_cli.resolve_codex_cli()[0] or "codex", recover_only=True)
                    except Exception as exc:
                        print(f"[executor] Codex receipt recovery deferred: {exc}", file=sys.stderr)
                    # Same for Claude stream writers: settles receipts left by a
                    # previous run (transcript-checked), starts no process.
                    try:
                        self._claude_controller(claude_cli.resolve_claude_cli() or "claude", recover_only=True)
                    except Exception as exc:
                        print(f"[executor] Claude receipt recovery deferred: {exc}", file=sys.stderr)
                    # AGY ACP writers cannot be reattached safely after this
                    # Core process restarts. Reconcile only durable local
                    # receipts; this launches no AGY process and never resends.
                    try:
                        self._agy_controller("", recover_only=True)
                    except Exception as exc:
                        print(f"[executor] AGY receipt recovery deferred: {exc}", file=sys.stderr)
                except Exception:
                    pass
                try:
                    import sys
                    print(f"[executor] Connecting to server {session.server_base_url} (device_id={device['device_id']}) ...", file=sys.stderr)
                    self.executor_remote.run_ws_loop(
                        base_url=session.server_base_url,
                        access_token=session.access_token,
                        user_id=session.user_id,
                        device_id=device["device_id"],
                        device_name=device["device_name"],
                        workspace_root=device["workspace_root"],
                        capabilities=capabilities,
                        on_run_tool=self._handle_ws_run_tool,
                        on_cancel_tool=self.cancel_executor_tool_task,
                        on_set_device_name=self._handle_ws_set_device_name,
                        stop_event=self._stop_event,
                        on_connected=lambda: self._set_executor_state(True, None),
                        on_disconnected=self._on_executor_disconnected,
                        get_capabilities=self._get_executor_capabilities_list,
                        get_workspace_skills=self._list_workspace_skills_for_redis,
                        set_workspace_skills_sync_trigger=self._set_workspace_skills_sync_trigger,
                        set_async_event_sender=get_bg_task_registry().set_async_event_sender,
                        resolve_file_path=self._resolve_workspace_path,
                        on_terminal_message=get_terminal_manager().handle_message,
                        set_terminal_event_sender=get_terminal_manager().bind_ws_sender,
                        on_portfwd_control=self._handle_portfwd_control,
                        get_connection_config=self._executor_connection_config,
                        on_state=self._update_executor_connection_state,
                        on_browser_visual_clear=lambda conversation_id, run_id, _reason: call_browser(
                            "agent.visual.clear",
                            {"run_id": run_id, "reason": _reason},
                            timeout=15.0,
                            conversation_id=conversation_id,
                            origin="agent",
                        ),
                        on_computer_use_visual_clear=self._handle_ws_computer_use_visual_clear,
                    )
                except Exception as e:
                    import sys
                    self._set_executor_state(False, str(e))
                    print(f"[executor] Error in WS loop: {e}", file=sys.stderr)
                if self._stop_event.is_set():
                    return
                self._stop_event.wait(3)

        def _supervise() -> None:
            # Session/config IO and callbacks must not permanently kill presence.
            from ...executor.remote import print
            while not self._stop_event.is_set():
                try:
                    _loop()
                except Exception as exc:
                    self._set_executor_state(False, str(exc))
                    print(f"[executor] supervisor restarting after: {exc}", file=sys.stderr)
                    self._stop_event.wait(3)
            self._update_executor_connection_state({"connection_state": "stopped", "retry_in_seconds": 0})

        self._executor_thread = threading.Thread(target=_supervise, name="executor-ws", daemon=True)
        self._executor_thread.start()
        self._git_queries.warmup()

    def stop_executor_presence_loop(self) -> None:
        self._performance_sampler.stop()
        with self._member_proxy_lock:
            self._stop_event.set()
            member_proxy = self._member_proxy
            if member_proxy is not None:
                member_proxy.close()
                self._member_proxy = None
        bridges = self.coding_agents.close()
        if member_proxy is not None:
            bridges.append(member_proxy)
        self._oauth.cancel_active()
        self._git_queries.close()
        self._wsl_keepalive_stop.set()  # 停 WSL 保活线程
        # 关停时一并杀掉自己起的后台任务，避免泄露孤儿进程；atexit 也兜底但前置做更稳妥。
        with self._agy_sessions_lock:
            agy_sessions = self._agy_sessions
            self._agy_sessions = None
        if agy_sessions is not None:
            try:
                agy_sessions.close(close_idle_owners=True, timeout=3.0)
            except Exception:
                pass
        try:
            get_bg_task_registry().shutdown(grace_seconds=2.0)
        except Exception:
            pass
        try:
            get_terminal_manager().shutdown()
        except Exception:
            pass
        if self.coding_agents.diagnostics is not None:
            deadline = time.monotonic() + 0.25
            unfinished = sum(bridge.wait_for_shutdown(deadline) for bridge in bridges)
            if unfinished:
                print(f"[runtime] Coding diagnostics: {unfinished} bridge connection(s) still finishing at shutdown deadline.",
                      file=sys.stderr, flush=True)
            self.coding_agents.diagnostics.close()

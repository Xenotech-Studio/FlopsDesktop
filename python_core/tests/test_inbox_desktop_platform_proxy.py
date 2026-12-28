"""Tests for strict desktop_platform forwarding through local Core inbox SSE proxy."""

from __future__ import annotations

import json
import threading
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Dict, List, Optional, Tuple

import pytest

from python_core.client import remote as remote_mod
from python_core.client.remote import (
    VALID_DESKTOP_PLATFORMS,
    ClientRemote,
    normalize_desktop_platform,
)
from python_core.shared.service.server import (
    _extract_inbox_desktop_platform,
    _invoke_prepare_inbox_stream,
    build_handler,
)

_DIRECT_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def _start_mock_upstream_inbox(events: List[Dict[str, Any]]):
    recorded: List[Dict[str, Any]] = []

    class UpstreamHandler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            return

        def do_GET(self) -> None:  # noqa: N802
            parsed = urllib.parse.urlparse(self.path)
            recorded.append(
                {
                    "path": parsed.path,
                    "query": urllib.parse.parse_qs(parsed.query),
                    "header_platform": self.headers.get("X-Flops-Desktop-Platform"),
                    "auth": self.headers.get("Authorization"),
                    "device_id": self.headers.get("X-Flops-Device-Id"),
                }
            )
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.end_headers()
            for ev in events:
                self.wfile.write(f"data: {json.dumps(ev)}\n\n".encode("utf-8"))
                self.wfile.flush()

    server = ThreadingHTTPServer(("127.0.0.1", 0), UpstreamHandler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    host, port = server.server_address
    return server, f"http://{host}:{port}", recorded


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("win32", "win32"),
        ("darwin-arm64", "darwin-arm64"),
        ("darwin-x64", "darwin-x64"),
        (" darwin-arm64 ", "darwin-arm64"),
        (None, None),
        ("", None),
        ("darwin", None),
        ("linux", None),
        ("WIN32", None),
        ("darwin-arm64;drop", None),
    ],
)
def test_normalize_desktop_platform_strict(raw: Optional[str], expected: Optional[str]) -> None:
    assert VALID_DESKTOP_PLATFORMS == ("win32", "darwin-arm64", "darwin-x64")
    assert normalize_desktop_platform(raw) == expected


def test_iter_inbox_events_forwards_desktop_platform_and_streams_release_event(monkeypatch) -> None:
    monkeypatch.setattr(remote_mod, "open_business", lambda req, timeout=120: _DIRECT_OPENER.open(req, timeout=timeout))
    sample_events = [
        {"type": "inbox_snapshot", "running": {}, "unread": {}},
        {
            "type": "desktop_release_latest",
            "platform": "darwin-arm64",
            "version": "0.6.2",
            "channel": "stable",
            "release_date": "2026-12-28T02:00:00Z",
            "reason": "connect_snapshot",
        },
        {
            "type": "desktop_release_latest",
            "platform": "darwin-arm64",
            "version": "0.6.3",
            "channel": "stable",
            "release_date": "2026-12-28T03:00:00Z",
            "reason": "release_published",
        },
    ]
    upstream, base_url, recorded = _start_mock_upstream_inbox(sample_events)
    try:
        remote = ClientRemote()
        received = list(
            remote.iter_inbox_events(
                base_url=base_url,
                access_token="tok-1",
                device_id="dev-1",
                desktop_platform="darwin-arm64",
            )
        )
        assert received == sample_events
        assert len(recorded) == 1
        assert recorded[0]["path"] == "/api/conversations/inbox/stream"
        assert recorded[0]["query"] == {"desktop_platform": ["darwin-arm64"]}
        assert recorded[0]["header_platform"] == "darwin-arm64"
        assert recorded[0]["auth"] == "Bearer tok-1"
        assert recorded[0]["device_id"] == "dev-1"

        # Non-desktop caller omits desktop_platform -> backward compatible request
        received_web = list(
            remote.iter_inbox_events(
                base_url=base_url,
                access_token="tok-2",
                device_id="dev-2",
            )
        )
        assert received_web == sample_events
        assert len(recorded) == 2
        assert recorded[1]["query"] == {}
        assert recorded[1]["header_platform"] is None

        # Invalid/legacy platform value fails closed (omits query & header)
        list(
            remote.iter_inbox_events(
                base_url=base_url,
                access_token="tok-3",
                device_id="dev-3",
                desktop_platform="darwin",
            )
        )
        assert len(recorded) == 3
        assert recorded[2]["query"] == {}
        assert recorded[2]["header_platform"] is None
    finally:
        upstream.shutdown()
        upstream.server_close()


def test_core_server_forwards_desktop_platform_to_service_and_upstream(monkeypatch) -> None:
    monkeypatch.setattr(remote_mod, "open_business", lambda req, timeout=120: _DIRECT_OPENER.open(req, timeout=timeout))
    sample_events = [
        {
            "type": "desktop_release_latest",
            "platform": "win32",
            "version": "0.6.2",
            "channel": "stable",
            "release_date": "2026-12-28T02:00:00Z",
            "reason": "connect_snapshot",
        },
    ]
    upstream, upstream_url, recorded = _start_mock_upstream_inbox(sample_events)
    remote = ClientRemote()
    seen_platforms: List[Optional[str]] = []

    class ProxyService:
        def prepare_inbox_stream(self, *, desktop_platform: Optional[str] = None):
            seen_platforms.append(desktop_platform)
            return remote.iter_inbox_events(
                base_url=upstream_url,
                access_token="tok-core",
                device_id="dev-core",
                desktop_platform=desktop_platform,
            )

    core_server = ThreadingHTTPServer(("127.0.0.1", 0), build_handler(ProxyService()))
    core_thread = threading.Thread(target=core_server.serve_forever, daemon=True)
    core_thread.start()
    chost, cport = core_server.server_address
    core_base = f"http://{chost}:{cport}"

    try:
        # 1. Desktop client declares win32 via header + query + body
        req = urllib.request.Request(
            url=f"{core_base}/core/chat/inbox/stream?desktop_platform=win32",
            headers={
                "Content-Type": "application/json",
                "X-Flops-Desktop-Platform": "win32",
            },
            data=json.dumps({"desktop_platform": "win32"}).encode("utf-8"),
            method="POST",
        )
        with _DIRECT_OPENER.open(req, timeout=5) as resp:
            raw = resp.read().decode("utf-8")
        frames = [
            json.loads(line[5:].strip())
            for line in raw.splitlines()
            if line.startswith("data:")
        ]
        assert frames == sample_events
        assert seen_platforms[-1] == "win32"
        assert recorded[-1]["query"] == {"desktop_platform": ["win32"]}
        assert recorded[-1]["header_platform"] == "win32"

        # 2. Non-desktop client sends empty {} with no header/query
        req_plain = urllib.request.Request(
            url=f"{core_base}/core/chat/inbox/stream",
            headers={"Content-Type": "application/json"},
            data=b"{}",
            method="POST",
        )
        with _DIRECT_OPENER.open(req_plain, timeout=5) as resp:
            resp.read()
        assert seen_platforms[-1] is None
        assert recorded[-1]["query"] == {}
        assert recorded[-1]["header_platform"] is None
    finally:
        core_server.shutdown()
        core_server.server_close()
        upstream.shutdown()
        upstream.server_close()


def test_core_server_stays_compatible_with_legacy_no_arg_prepare_inbox_stream() -> None:
    called: List[str] = []

    class LegacyService:
        def prepare_inbox_stream(self):
            called.append("legacy")
            return iter([{"type": "inbox_snapshot"}])

    out = list(_invoke_prepare_inbox_stream(LegacyService(), "darwin-arm64"))
    assert called == ["legacy"]
    assert out == [{"type": "inbox_snapshot"}]

    parsed = urllib.parse.urlparse("/core/chat/inbox/stream?desktop_platform=darwin-x64")
    assert _extract_inbox_desktop_platform({}, parsed, {}) == "darwin-x64"
    assert _extract_inbox_desktop_platform({"X-Flops-Desktop-Platform": "darwin"}, urllib.parse.urlparse("/core/chat/inbox/stream"), {}) is None


def test_real_runtime_service_prepare_inbox_stream_forwards_desktop_platform(monkeypatch) -> None:
    """End-to-end Core test using real RuntimeService.prepare_inbox_stream + build_handler + ClientRemote."""
    from types import SimpleNamespace
    from python_core.shared.service.runtime_service import RuntimeService

    monkeypatch.setattr(
        remote_mod,
        "open_business",
        lambda req, timeout=120: _DIRECT_OPENER.open(req, timeout=timeout),
    )

    sample_events = [
        {"type": "inbox_snapshot", "running": {}, "unread": {}},
        {
            "type": "desktop_release_latest",
            "platform": "darwin-arm64",
            "version": "0.6.2",
            "channel": "stable",
            "release_date": "2026-12-28T02:00:00Z",
            "reason": "connect_snapshot",
        },
        {
            "type": "desktop_release_latest",
            "platform": "darwin-arm64",
            "version": "0.6.3",
            "channel": "stable",
            "release_date": "2026-12-28T03:00:00Z",
            "reason": "release_published",
        },
    ]
    upstream, upstream_url, recorded = _start_mock_upstream_inbox(sample_events)

    svc = RuntimeService.__new__(RuntimeService)
    session = SimpleNamespace(
        user_id="test-user",
        server_base_url=upstream_url,
        access_token="tok-real-svc",
        device_id="dev-real-svc",
    )
    svc._load_session_or_raise = lambda: session
    svc.client_remote = ClientRemote()

    core_server = ThreadingHTTPServer(("127.0.0.1", 0), build_handler(svc))
    core_thread = threading.Thread(target=core_server.serve_forever, daemon=True)
    core_thread.start()
    chost, cport = core_server.server_address
    core_base = f"http://{chost}:{cport}"

    try:
        req = urllib.request.Request(
            url=f"{core_base}/core/chat/inbox/stream?desktop_platform=darwin-arm64",
            headers={
                "Content-Type": "application/json",
                "X-Flops-Desktop-Platform": "darwin-arm64",
            },
            data=json.dumps({"desktop_platform": "darwin-arm64"}).encode("utf-8"),
            method="POST",
        )
        with _DIRECT_OPENER.open(req, timeout=5) as resp:
            raw = resp.read().decode("utf-8")
        frames = [
            json.loads(line[5:].strip())
            for line in raw.splitlines()
            if line.startswith("data:")
        ]
        assert frames == sample_events
        assert recorded[0]["path"] == "/api/conversations/inbox/stream"
        assert recorded[0]["query"] == {"desktop_platform": ["darwin-arm64"]}
        assert recorded[0]["header_platform"] == "darwin-arm64"

        # Non-desktop client calling real RuntimeService omits desktop_platform cleanly
        req_plain = urllib.request.Request(
            url=f"{core_base}/core/chat/inbox/stream",
            headers={"Content-Type": "application/json"},
            data=b"{}",
            method="POST",
        )
        with _DIRECT_OPENER.open(req_plain, timeout=5) as resp:
            resp.read()
        assert recorded[1]["query"] == {}
        assert recorded[1]["header_platform"] is None
    finally:
        core_server.shutdown()
        core_server.server_close()
        upstream.shutdown()
        upstream.server_close()

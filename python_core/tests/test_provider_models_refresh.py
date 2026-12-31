"""Unit and loopback HTTP handler tests for BYOK provider models refresh & 30s timeouts."""
from __future__ import annotations

from http.client import HTTPConnection
from http.server import ThreadingHTTPServer
import json
import threading
from types import SimpleNamespace

import pytest

from python_core.client import remote
from python_core.shared.service.runtime_service import RuntimeErrorResponse, RuntimeService
from python_core.shared.service.server import build_handler


def _make_service(monkeypatch, calls, upstream_result=None):
    payload = upstream_result if upstream_result is not None else {"models": ["gpt-5"], "provider": "xingchiapi"}
    monkeypatch.setattr(remote, "request_json", lambda **kw: calls.append(kw) or dict(payload))
    service = object.__new__(RuntimeService)
    session = SimpleNamespace(
        server_base_url="https://mock.invalid",
        access_token="fixture-token",
        device_id="fixture-device",
    )
    service._load_session_or_raise = lambda: session
    service.client_remote = remote.ClientRemote()
    return service


def test_provider_key_and_refresh_remote_calls_enforce_30s_timeout(monkeypatch):
    calls = []
    service = _make_service(monkeypatch, calls)

    res_set = service.set_provider_key({"provider": "xingchiapi", "api_key": "fixture-key"})
    assert res_set["ok"] is True
    assert calls[-1]["method"] == "POST"
    assert calls[-1]["path"] == "/api/models/provider_key"
    assert calls[-1]["timeout"] == 30.0
    assert calls[-1]["extra_headers"] == {"X-Flops-Device-Id": "fixture-device"}

    service.test_provider_key({"provider": "xingchiapi", "api_key": "fixture-key", "mode": "auth_only"})
    assert calls[-1]["method"] == "POST"
    assert calls[-1]["path"] == "/api/models/provider_key/test"
    assert calls[-1]["payload"] == {"provider": "xingchiapi", "api_key": "fixture-key", "mode": "auth_only"}
    assert calls[-1]["timeout"] == 30.0

    res_refresh = service.refresh_provider_models({"provider": "  xingchiapi  "})
    assert res_refresh == {"ok": True, "models": ["gpt-5"], "provider": "xingchiapi"}
    assert calls[-1] == {
        "method": "POST",
        "base_url": "https://mock.invalid",
        "path": "/api/models/provider_models/refresh",
        "token": "fixture-token",
        "payload": {"provider": "xingchiapi"},
        "extra_headers": {"X-Flops-Device-Id": "fixture-device"},
        "timeout": 30.0,
    }


def test_refresh_provider_models_rejects_blank_provider(monkeypatch):
    calls = []
    service = _make_service(monkeypatch, calls)

    for bad in ({}, {"provider": ""}, {"provider": "   "}, {"provider": None}):
        with pytest.raises(RuntimeErrorResponse) as exc_info:
            service.refresh_provider_models(bad)
        assert exc_info.value.status_code == 400
        assert "provider is required" in str(exc_info.value)
    assert calls == []


def test_http_server_routes_provider_models_refresh_end_to_end(monkeypatch):
    calls = []
    service = _make_service(
        monkeypatch,
        calls,
        upstream_result={"provider": "xingchiapi", "models": ["model-a", "model-b"], "refreshed": True},
    )
    handler_cls = build_handler(service)
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), handler_cls)
    port = httpd.server_address[1]
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    try:
        conn = HTTPConnection("127.0.0.1", port, timeout=5)
        try:
            body = json.dumps({"provider": " xingchiapi "}).encode("utf-8")
            conn.request(
                "POST",
                "/core/models/provider_models/refresh",
                body=body,
                headers={"Content-Type": "application/json", "Content-Length": str(len(body))},
            )
            resp = conn.getresponse()
            data = json.loads(resp.read().decode("utf-8"))
            assert resp.status == 200
            assert data == {
                "ok": True,
                "provider": "xingchiapi",
                "models": ["model-a", "model-b"],
                "refreshed": True,
            }
            assert len(calls) == 1
            assert calls[0]["path"] == "/api/models/provider_models/refresh"
            assert calls[0]["payload"] == {"provider": "xingchiapi"}
            assert calls[0]["timeout"] == 30.0
        finally:
            conn.close()

        conn = HTTPConnection("127.0.0.1", port, timeout=5)
        try:
            body = json.dumps({"provider": "   "}).encode("utf-8")
            conn.request(
                "POST",
                "/core/models/provider_models/refresh",
                body=body,
                headers={"Content-Type": "application/json", "Content-Length": str(len(body))},
            )
            resp = conn.getresponse()
            data = json.loads(resp.read().decode("utf-8"))
            assert resp.status == 400
            assert data.get("ok") is False
            assert "provider is required" in str(data.get("error") or "")
            assert len(calls) == 1
        finally:
            conn.close()
    finally:
        httpd.shutdown()
        httpd.server_close()
        thread.join(timeout=5)

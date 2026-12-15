"""Unit tests for Desktop python_core uninject_send_queue_item proxy (encryption + 409 conflict)."""
from __future__ import annotations

import base64
import json
import sys
from pathlib import Path
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from cryptography.hazmat.primitives.ciphers.aead import AESGCM  # noqa: E402
from python_core.shared.config.errors import RuntimeErrorResponse  # noqa: E402
from python_core.shared.service.runtime_service import RuntimeService  # noqa: E402


def _make_service(remote_fn, kconv: bytes | None = None):
    svc = object.__new__(RuntimeService)
    svc._load_session_or_raise = lambda: SimpleNamespace(  # type: ignore[method-assign]
        server_base_url="http://test.local",
        access_token="tok",
        device_id="dev-1",
        user_id="u-1",
    )
    svc._resolve_kconv_for_conv = lambda _session, _cid: kconv  # type: ignore[method-assign]
    svc.client_remote = SimpleNamespace(uninject_send_queue_item=remote_fn)
    return svc


def test_uninject_decrypts_returned_encrypted_item():
    key = b"z" * 32
    nonce = b"123456789012"
    plain_content = [
        {"type": "text", "text": "keep original"},
        {"type": "image_url", "image_url": {"url": "https://cdn.example.test/a.png"}},
    ]
    ct = nonce + AESGCM(key).encrypt(nonce, json.dumps(plain_content).encode("utf-8"), None)
    encrypted_item = {
        "id": "m1",
        "client_msg_id": "m1",
        "arrival": "trigger",
        "state": "pending",
        "content_ciphertext": base64.b64encode(ct).decode("ascii"),
        "metadata": {"flops_attachments": [{"url": "https://cdn.example.test/f.pdf", "filename": "f.pdf"}]},
    }

    called = {}

    def fake_remote(**kwargs):
        called.update(kwargs)
        return {
            "ok": True,
            "recalled": True,
            "already_pending": False,
            "protocol": 2,
            "receipt": {"client_msg_id": "m1", "state": "pending"},
            "item": encrypted_item,
        }

    svc = _make_service(fake_remote, kconv=key)
    out = svc.uninject_send_queue_item("conv-1", "m1")
    assert called["conversation_id"] == "conv-1"
    assert called["item_id"] == "m1"
    assert out["status"] == 200
    assert out["recalled"] is True
    assert out["item"]["arrival"] == "trigger"
    assert out["item"]["content"] == plain_content
    assert out["item"]["metadata"]["flops_attachments"][0]["filename"] == "f.pdf"


def test_uninject_returns_structured_409_when_already_consumed():
    def fake_remote(**_kwargs):
        raise RuntimeErrorResponse(
            409,
            "消息已被助手接收，无法收回待发",
            detail_obj={
                "ok": False,
                "recalled": False,
                "already_pending": False,
                "reason": "already_consumed",
                "detail": "消息已被助手接收，无法收回待发",
                "protocol": 2,
                "receipt": {"client_msg_id": "m2", "state": "delivered"},
                "item": None,
            },
        )

    svc = _make_service(fake_remote, kconv=None)
    out = svc.uninject_send_queue_item("conv-1", "m2")
    assert out["status"] == 409
    assert out["ok"] is False
    assert out["recalled"] is False
    assert out["reason"] == "already_consumed"
    assert out["receipt"]["state"] == "delivered"

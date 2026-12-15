import base64
import hashlib
import hmac
import json
from types import SimpleNamespace
from unittest.mock import Mock

from python_core.client import srp_client
from python_core.shared.config.errors import RuntimeErrorResponse
from python_core.shared.service.runtime_service import RuntimeService


def _make_service(session, meta, auth_epoch=1):
    service = RuntimeService.__new__(RuntimeService)
    service._load_session_or_raise = Mock(return_value=session)
    service._session_matches = Mock(return_value=True)
    service._current_auth_epoch = Mock(return_value=auth_epoch)
    service.client_remote = SimpleNamespace(get_conversation_meta=Mock(return_value=meta))
    return service


def _canonical(value):
    return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":"), sort_keys=True).encode()


def test_reply_continuation_ordinary_and_e2ee_and_protected(monkeypatch):
    session = SimpleNamespace(
        user_id="synthetic-user",
        device_id="synthetic-dev",
        server_base_url="http://127.0.0.1:1",
        access_token="synthetic-tok",
        k_user_base64=base64.b64encode(b"u" * 32).decode(),
    )
    k_conv = b"c" * 32
    k_agent = b"a" * 32
    monkeypatch.setattr(srp_client, "derive_kconv_from_blob", lambda *_: k_conv)
    monkeypatch.setattr(srp_client, "derive_kagent_from_blob", lambda *_: k_agent)
    monkeypatch.setattr(srp_client, "fetch_transport_pubkey", lambda *_: b"pub")
    monkeypatch.setattr(srp_client, "wrap_kconv_for_wire", lambda *_: "wrapped-kconv")
    monkeypatch.setattr(srp_client, "wrap_kagent_for_wire", lambda *_: "wrapped-kagent")

    # 1. Ordinary conversation
    ord_meta = {"id": "c-ord", "encrypted": False}
    svc = _make_service(session, ord_meta)
    req = Mock(return_value={
        "conversation_id": "c-ord",
        "tail_id": "m1:r1:0:2",
        "encrypted": False,
        "protected": False,
        "options": ["具体排查步骤"],
    })
    monkeypatch.setattr("python_core.shared.http.request_json", req)
    out = svc.reply_continuation({"conversationId": "c-ord", "draftText": "帮我看看"})
    assert out["options"] == ["具体排查步骤"]
    assert out["encrypted"] is False and out["protected"] is False
    assert "k_conv_wire" not in req.call_args.kwargs["payload"]
    assert "k_agent_wire" not in req.call_args.kwargs["payload"]

    # 2. E2EE encrypted conversation: wraps k_conv_wire & decrypts ciphertext locally
    e2ee_meta = {"id": "c-e2ee", "encrypted": True, "k_conv_blob": "blob-c"}
    svc_e2ee = _make_service(session, e2ee_meta)
    e2ee_ct = base64.b64encode(
        srp_client._aes_gcm_encrypt(
            json.dumps({"conversation_id": "c-e2ee", "tail_id": "m2:r2:0:2", "options": ["密文续写"]}).encode(),
            k_conv,
        )
    ).decode("ascii")
    req_e2ee = Mock(return_value={
        "conversation_id": "c-e2ee",
        "tail_id": "m2:r2:0:2",
        "encrypted": True,
        "protected": False,
        "ciphertext": e2ee_ct,
    })
    monkeypatch.setattr("python_core.shared.http.request_json", req_e2ee)
    out_e2ee = svc_e2ee.reply_continuation({"conversationId": "c-e2ee", "draftText": "请"})
    assert out_e2ee["options"] == ["密文续写"]
    assert out_e2ee["encrypted"] is True and out_e2ee["protected"] is False
    assert req_e2ee.call_args.kwargs["payload"]["k_conv_wire"] == "wrapped-kconv"

    # 3. Protected encrypted Agent: wraps k_agent_wire & verifies scope-bound HMAC+AES-GCM
    prot_scope = {
        "account_id": session.user_id,
        "conversation_id": "c-prot",
        "agent_id": "agent-1",
        "binding_revision": "bind-1",
        "agent_key_revision": "krev-1",
    }
    prot_meta = {
        "id": "c-prot",
        "encrypted": False,
        "bound_agent_id": "agent-1",
        "agent_binding_revision": "bind-1",
        "agent_profile": {
            "agent_id": "agent-1",
            "encrypted": True,
            "k_agent_blob": "blob-a",
            "key_revision": "krev-1",
        },
    }
    derived = hmac.digest(
        k_agent,
        b"flops:draft-continuation:v1\0" + _canonical([prot_scope, "m3:r3:0:2", "req-1"]),
        hashlib.sha256,
    )
    prot_ct = base64.b64encode(
        srp_client._aes_gcm_encrypt(
            _canonical({"scope": prot_scope, "tail_id": "m3:r3:0:2", "request_id": "req-1", "options": ["受保护续写"]}),
            derived,
        )
    ).decode("ascii")
    svc_prot = _make_service(session, prot_meta)
    req_prot = Mock(return_value={
        "conversation_id": "c-prot",
        "tail_id": "m3:r3:0:2",
        "request_id": "req-1",
        "encrypted": False,
        "protected": True,
        "scope": prot_scope,
        "ciphertext": prot_ct,
    })
    monkeypatch.setattr("python_core.shared.http.request_json", req_prot)
    out_prot = svc_prot.reply_continuation({"conversationId": "c-prot", "draftText": "先"})
    assert out_prot["options"] == ["受保护续写"]
    assert out_prot["protected"] is True
    assert req_prot.call_args.kwargs["payload"]["k_agent_wire"] == "wrapped-kagent"

    # 4. Tampered scope / key revision mismatch fails closed!
    bad_meta = {**prot_meta, "agent_binding_revision": "bind-rotated"}
    svc_bad = _make_service(session, bad_meta)
    assert svc_bad.reply_continuation({"conversationId": "c-prot", "draftText": "先"}) == {"options": []}

    # 5. 409 busy propagates cleanly
    svc_busy = _make_service(session, ord_meta)
    monkeypatch.setattr("python_core.shared.http.request_json", Mock(side_effect=RuntimeErrorResponse(409, "Conflict")))
    assert svc_busy.reply_continuation({"conversationId": "c-ord", "draftText": "帮我"}) == {"options": [], "busy": True}

    # 6. Non-409 HTTP error & unexpected exception emit sanitized warning (status/type only, ZERO plaintext!)
    import logging
    records = []

    class _CapHandler(logging.Handler):
        def emit(self, record):
            records.append(self.format(record))

    rs_logger = logging.getLogger("python_core.shared.service.runtime_service")
    handler = _CapHandler()
    rs_logger.addHandler(handler)
    try:
        svc_err = _make_service(session, ord_meta)
        monkeypatch.setattr(
            "python_core.shared.http.request_json",
            Mock(side_effect=RuntimeErrorResponse(404, "Not Found: SECRET_SERVER_BODY_XYZ")),
        )
        assert svc_err.reply_continuation({"conversationId": "c-ord", "draftText": "SECRET_DRAFT_404"}) == {"options": []}

        monkeypatch.setattr(
            "python_core.shared.http.request_json",
            Mock(side_effect=ValueError("SECRET_UNEXPECTED_TRACE_ABC")),
        )
        assert svc_err.reply_continuation({"conversationId": "c-ord", "draftText": "SECRET_DRAFT_VAL"}) == {"options": []}
    finally:
        rs_logger.removeHandler(handler)

    joined = "\n".join(records)
    assert "status=404" in joined
    assert "type=ValueError" in joined
    assert "SECRET_SERVER_BODY_XYZ" not in joined
    assert "SECRET_UNEXPECTED_TRACE_ABC" not in joined
    assert "SECRET_DRAFT_404" not in joined
    assert "SECRET_DRAFT_VAL" not in joined

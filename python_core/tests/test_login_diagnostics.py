"""Tests for Core allowlist-only login failure diagnostics."""
from __future__ import annotations

import errno
import io
import json
import socket
import ssl
import threading
import urllib.error
import urllib.request
from pathlib import Path

from python_core.shared.config import RuntimeErrorResponse
from python_core.shared.login_diagnostics import (
    SCHEMA_VERSION,
    build_login_diagnostic,
    normalize_service_origin,
    tag_login_stage,
)
from python_core.shared.network_policy import NetworkPreferences, PrimaryConnectError
from python_core.shared.service.server import FlopsRuntimeHTTPServer, build_handler


def _make_ssl_verify_error() -> ssl.SSLCertVerificationError:
    err = ssl.SSLCertVerificationError(1, "[SSL: CERTIFICATE_VERIFY_FAILED] certificate verify failed: unable to get local issuer certificate (CN=private-corp-ca.internal -----BEGIN CERTIFICATE-----SECRET)")
    err.verify_code = 20
    err.verify_message = "unable to get local issuer certificate for CN=private-corp-ca.internal"
    err.reason = "CERTIFICATE_VERIFY_FAILED"
    err.library = "SSL"
    return err


def test_tls_diagnostic_uses_allowlist_and_excludes_private_cert_and_credentials():
    canaries = [
        "alice@example.com",
        "SuperSecretPass!99",
        "tok_secret_bearer_xyz",
        "private-corp-ca.internal",
        "BEGIN CERTIFICATE",
        "Authorization",
        "srp_salt_deadbeef",
    ]
    ssl_err = _make_ssl_verify_error()
    url_err = urllib.error.URLError(ssl_err)
    wrapped = RuntimeErrorResponse(
        502,
        "Cannot connect: alice@example.com SuperSecretPass!99 tok_secret_bearer_xyz private-corp-ca.internal -----BEGIN CERTIFICATE----- srp_salt_deadbeef",
    )
    wrapped.__cause__ = url_err
    tag_login_stage(wrapped, "srp_challenge_request")

    diag = build_login_diagnostic(
        wrapped,
        service_url="https://alice@example.com:SuperSecretPass!99@flops.xenotech.studio:443/api/srp/login/challenge?token=tok_secret_bearer_xyz",
        relay_enabled_value=True,
    )

    assert diag["schema"] == SCHEMA_VERSION
    assert diag["service_origin"] == "https://flops.xenotech.studio"
    assert diag["stage"] == "srp_challenge_request"
    assert diag["error_category"] == "tls"
    assert diag["http_status"] == 502
    assert diag["cause_chain"] == ["RuntimeErrorResponse", "URLError", "SSLCertVerificationError"]
    assert diag["tls"] == {
        "verify_code": 20,
        "verify_code_name": "X509_V_ERR_UNABLE_TO_GET_LOCAL_ISSUER_CERT",
        "reason": "CERTIFICATE_VERIFY_FAILED",
        "library": "SSL",
    }
    assert diag["network_enhancement"]["relay_enabled"] is True

    serialized = json.dumps(diag, ensure_ascii=False)
    for canary in canaries:
        assert canary not in serialized, f"canary leaked: {canary}"


def test_tls_verify_code_19_self_signed_cert_in_chain():
    ssl_err = ssl.SSLCertVerificationError(
        1,
        "[SSL: CERTIFICATE_VERIFY_FAILED] certificate verify failed: self-signed certificate in certificate chain (_ssl.c:1000)",
    )
    ssl_err.verify_code = 19
    ssl_err.verify_message = "self-signed certificate in certificate chain"
    ssl_err.reason = "CERTIFICATE_VERIFY_FAILED"
    ssl_err.library = "SSL"

    wrapped = RuntimeErrorResponse(502, "Cannot connect: SuperSecretPass!99 alice@example.com")
    wrapped.__cause__ = urllib.error.URLError(ssl_err)
    tag_login_stage(wrapped, "srp_challenge_request")

    diag = build_login_diagnostic(wrapped, service_url="https://flops.xenotech.studio")
    assert diag["stage"] == "srp_challenge_request"
    assert diag["error_category"] == "tls"
    assert diag["http_status"] == 502
    assert diag["cause_chain"] == ["RuntimeErrorResponse", "URLError", "SSLCertVerificationError"]
    assert diag["tls"] == {
        "verify_code": 19,
        "verify_code_name": "X509_V_ERR_SELF_SIGNED_CERT_IN_CHAIN",
        "reason": "CERTIFICATE_VERIFY_FAILED",
        "library": "SSL",
    }
    serialized = json.dumps(diag, ensure_ascii=False)
    assert "SuperSecretPass!99" not in serialized
    assert "alice@example.com" not in serialized


def test_network_dns_timeout_and_primary_connect_diagnostics():
    dns_err = socket.gaierror(socket.EAI_AGAIN, "Temporary failure in name resolution for private.host")
    wrapped_dns = RuntimeErrorResponse(502, "Cannot connect")
    wrapped_dns.__cause__ = urllib.error.URLError(dns_err)
    tag_login_stage(wrapped_dns, "srp_challenge_request")
    d_dns = build_login_diagnostic(wrapped_dns, service_url="https://flops.xenotech.studio")
    assert d_dns["error_category"] == "dns"
    assert d_dns["errno"] == socket.EAI_AGAIN
    assert "private.host" not in json.dumps(d_dns)

    timeout_err = TimeoutError(errno.ETIMEDOUT, "timed out")
    wrapped_to = RuntimeErrorResponse(502, "Cannot connect")
    wrapped_to.__cause__ = urllib.error.URLError(timeout_err)
    tag_login_stage(wrapped_to, "srp_proof_request")
    d_to = build_login_diagnostic(wrapped_to, service_url="https://flops.xenotech.studio")
    assert d_to["stage"] == "srp_proof_request"
    assert d_to["error_category"] == "timeout"

    primary_err = PrimaryConnectError(10061, "Connection refused")
    wrapped_pc = RuntimeErrorResponse(502, "Cannot connect")
    wrapped_pc.__cause__ = urllib.error.URLError(primary_err)
    tag_login_stage(wrapped_pc, "srp_challenge_request")
    d_pc = build_login_diagnostic(wrapped_pc, service_url="https://flops.xenotech.studio")
    assert d_pc["error_category"] == "network"
    assert d_pc["protocol_code"] == "primary_connect_failed"
    assert d_pc["errno_name"] == "WSAECONNREFUSED"


def test_auth_protocol_and_empty_unknown_errors():
    http_err = urllib.error.HTTPError(
        "https://flops.xenotech.studio/api/srp/login/proof",
        401,
        "Unauthorized",
        hdrs={"Authorization": "Bearer secret_hdr"},
        fp=io.BytesIO(b'{"detail":"bad password for alice@example.com"}'),
    )
    wrapped_auth = RuntimeErrorResponse(401, "bad password for alice@example.com")
    wrapped_auth.__cause__ = http_err
    tag_login_stage(wrapped_auth, "srp_proof_request")
    d_auth = build_login_diagnostic(wrapped_auth, service_url="https://flops.xenotech.studio")
    assert d_auth["stage"] == "srp_proof_request"
    assert d_auth["error_category"] == "auth"
    assert d_auth["http_status"] == 401
    assert d_auth["protocol_code"] == "http_401"
    assert "alice@example.com" not in json.dumps(d_auth)
    assert "secret_hdr" not in json.dumps(d_auth)

    m2_err = tag_login_stage(
        RuntimeErrorResponse(502, "Server proof (M2) verification failed"),
        "srp_m2_verify",
        protocol_code="srp_m2_mismatch",
    )
    d_m2 = build_login_diagnostic(m2_err, service_url="https://flops.xenotech.studio")
    assert d_m2["stage"] == "srp_m2_verify"
    assert d_m2["error_category"] == "protocol"
    assert d_m2["protocol_code"] == "srp_m2_mismatch"

    SecretDynamicError = type("SecretClass_hunter2", (Exception,), {})
    empty_exc = SecretDynamicError("")
    d_empty = build_login_diagnostic(empty_exc, service_url="not-a-valid-url")
    assert d_empty["stage"] == "core_login_unknown"
    assert d_empty["error_category"] == "internal"
    assert d_empty["error_type"] == "OtherException"
    assert d_empty["service_origin"] is None
    assert "hunter2" not in json.dumps(d_empty)


def test_normalize_service_origin_strips_sensitive_parts():
    assert normalize_service_origin("https://flops.xenotech.studio/api/srp") == "https://flops.xenotech.studio"
    assert normalize_service_origin("https://user:pass@flops.xenotech.studio:8443/p?token=abc#frag") == "https://flops.xenotech.studio:8443"
    assert normalize_service_origin("javascript:alert(1)") is None
    assert normalize_service_origin("") is None
    assert normalize_service_origin(None) is None


def test_core_http_login_endpoint_returns_allowlisted_login_diagnostic(tmp_path: Path):
    prefs = NetworkPreferences(tmp_path / "network-settings.json")

    class _StubService:
        network_preferences = prefs

        def login(self, payload):
            ssl_err = _make_ssl_verify_error()
            url_err = urllib.error.URLError(ssl_err)
            try:
                raise url_err
            except urllib.error.URLError as inner:
                err = RuntimeErrorResponse(
                    502,
                    f"Cannot connect to remote server for {payload.get('user_id')} / {payload.get('password')}",
                )
                try:
                    raise err from inner
                except RuntimeErrorResponse as outer:
                    tag_login_stage(outer, "srp_challenge_request")
                    raise

    server = FlopsRuntimeHTTPServer(("127.0.0.1", 0), build_handler(_StubService()))
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        port = server.server_address[1]
        req = urllib.request.Request(
            f"http://127.0.0.1:{port}/core/auth/login",
            data=json.dumps({
                "user_id": "alice@example.com",
                "password": "MySecretPassword123",
                "server_base_url": "https://flops.xenotech.studio/login?secret=xyz",
            }).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        try:
            opener.open(req, timeout=5)
            raise AssertionError("expected HTTPError 502")
        except urllib.error.HTTPError as exc:
            assert exc.code == 502
            body = json.loads(exc.read().decode("utf-8"))
        diag = body["login_diagnostic"]
        assert diag["schema"] == SCHEMA_VERSION
        assert diag["stage"] == "srp_challenge_request"
        assert diag["error_category"] == "tls"
        assert diag["tls"]["verify_code"] == 20
        assert diag["service_origin"] == "https://flops.xenotech.studio"
        assert diag["network_enhancement"]["saved"] is False
        assert diag["network_enhancement"]["core_effective"] is False
        dumped = json.dumps(diag, ensure_ascii=False)
        for forbidden in ("alice@example.com", "MySecretPassword123", "secret=xyz", "private-corp-ca.internal", "BEGIN CERTIFICATE"):
            assert forbidden not in dumped
    finally:
        server.shutdown()
        server.server_close()

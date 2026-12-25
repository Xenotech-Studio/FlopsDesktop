"""Tests for unified Core/CLI TLS trust-store loading (platform + bundled certifi)."""
from __future__ import annotations

import base64
import hashlib
import http.client
import json
import socket
import ssl
import subprocess
import threading
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

import pytest

from python_cli import flops_cli
from python_core.shared import network_policy as policy
from python_core.shared import tls


def _make_ca_and_leaf(tmp_path: Path, *, ca_cn: str, leaf_cn: str, san: str, prefix: str = ""):
    """Generate a test CA certificate and a leaf certificate signed by that CA."""
    ca_key = tmp_path / f"{prefix}ca.key"
    ca_cert = tmp_path / f"{prefix}ca.pem"
    leaf_key = tmp_path / f"{prefix}leaf.key"
    leaf_csr = tmp_path / f"{prefix}leaf.csr"
    leaf_cert = tmp_path / f"{prefix}leaf.pem"
    ext_file = tmp_path / f"{prefix}leaf.ext"

    subprocess.run([
        "openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
        "-keyout", str(ca_key), "-out", str(ca_cert), "-days", "1",
        "-subj", f"/CN={ca_cn}",
        "-addext", "basicConstraints=critical,CA:TRUE",
        "-addext", "keyUsage=critical,keyCertSign,cRLSign",
    ], check=True, capture_output=True)

    subprocess.run([
        "openssl", "req", "-newkey", "rsa:2048", "-nodes",
        "-keyout", str(leaf_key), "-out", str(leaf_csr),
        "-subj", f"/CN={leaf_cn}",
    ], check=True, capture_output=True)

    ext_file.write_text(
        f"basicConstraints=CA:FALSE\n"
        f"keyUsage=critical,digitalSignature,keyEncipherment\n"
        f"extendedKeyUsage=serverAuth\n"
        f"subjectAltName={san}\n",
        encoding="utf-8",
    )
    subprocess.run([
        "openssl", "x509", "-req", "-in", str(leaf_csr),
        "-CA", str(ca_cert), "-CAkey", str(ca_key), "-CAcreateserial",
        "-out", str(leaf_cert), "-days", "1", "-extfile", str(ext_file),
    ], check=True, capture_output=True)
    return ca_cert, leaf_cert, leaf_key


def _start_tls_server(leaf_cert: Path, leaf_key: Path):
    hits = []

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            hits.append((self.headers.get("Host"), self.path))
            if self.path == "/ws":
                digest = hashlib.sha1(
                    (self.headers["Sec-WebSocket-Key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()
                ).digest()
                self.send_response(101)
                self.send_header("Upgrade", "websocket")
                self.send_header("Connection", "Upgrade")
                self.send_header("Sec-WebSocket-Accept", base64.b64encode(digest).decode())
                self.end_headers()
                return
            if self.path == "/api/cli/install":
                body = b"echo ok\n"
                self.send_response(200)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            body = json.dumps({"ok": True, "path": self.path}).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.load_cert_chain(str(leaf_cert), str(leaf_key))
    server.socket = ctx.wrap_socket(server.socket, server_side=True)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, hits


def _clear_ca_env(monkeypatch):
    for key in (
        "SSL_CERT_FILE", "SSL_CERT_DIR", "WEBSOCKET_CLIENT_CA_BUNDLE",
        "http_proxy", "HTTP_PROXY", "https_proxy", "HTTPS_PROXY",
        "all_proxy", "ALL_PROXY", "no_proxy", "NO_PROXY",
    ):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setattr(urllib.request, "_opener", None)


def test_certifi_bundle_loads_even_when_platform_store_is_empty(tmp_path, monkeypatch):
    """Simulates macOS bundled OpenSSL with missing OPENSSLDIR: certifi alone validates matching leaf."""
    _clear_ca_env(monkeypatch)
    ca_cert, leaf_cert, leaf_key = _make_ca_and_leaf(
        tmp_path, ca_cn="Bundled Public Test CA", leaf_cn="localhost", san="DNS:localhost,IP:127.0.0.1",
    )

    def empty_platform_ctx(purpose=ssl.Purpose.SERVER_AUTH):
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        ctx.verify_mode = ssl.CERT_REQUIRED
        ctx.check_hostname = True
        return ctx

    monkeypatch.setattr(ssl, "create_default_context", empty_platform_ctx)
    monkeypatch.setattr(tls, "resolve_certifi_cafile", lambda: (str(ca_cert), None))

    server, hits = _start_tls_server(leaf_cert, leaf_key)
    try:
        ctx = tls.create_ssl_context()
        assert ctx.verify_mode == ssl.CERT_REQUIRED
        assert ctx.check_hostname is True

        # 1) open_business direct HTTPS (login / API path)
        monkeypatch.setattr(policy, "_effective", False)
        monkeypatch.setattr(policy, "_error", None)
        url = f"https://localhost:{server.server_port}/ok"
        with policy.open_business(url, timeout=5, always_direct=True) as resp:
            assert json.load(resp)["ok"] is True

        # 2) open_business proxy-aware HTTPS path
        with policy.open_business(url, timeout=5, always_direct=False) as resp:
            assert json.load(resp)["ok"] is True

        # 3) direct_http_connection
        conn = policy.direct_http_connection(url, timeout=5)
        try:
            conn.request("GET", "/direct-conn")
            resp = conn.getresponse()
            assert resp.status == 200
            resp.read()
        finally:
            conn.close()

        # 4) WSS via connect_websocket (direct & non-direct paths)
        ws_url = f"wss://localhost:{server.server_port}/ws"
        ws1 = policy.connect_websocket(ws_url, timeout=5, always_direct=True)
        ws1.close()
        ws2 = policy.connect_websocket(ws_url, timeout=5, always_direct=False)
        ws2.close()

        # 5) CLI upgrade download path
        script = flops_cli._download_upgrade_script(f"https://localhost:{server.server_port}/api/cli/install")
        assert script == b"echo ok\n"
        assert len(hits) >= 6
    finally:
        server.shutdown()
        server.server_close()


def test_preserves_platform_ca_while_augmenting_with_certifi(tmp_path, monkeypatch):
    """Existing platform trust (e.g. Windows CryptoAPI / enterprise Linux CA) is never discarded."""
    _clear_ca_env(monkeypatch)
    plat_ca, leaf_cert, leaf_key = _make_ca_and_leaf(
        tmp_path, ca_cn="Platform Enterprise CA", leaf_cn="localhost", san="DNS:localhost", prefix="plat_",
    )
    other_ca, _, _ = _make_ca_and_leaf(
        tmp_path, ca_cn="Unrelated Certifi CA", leaf_cn="other.test", san="DNS:other.test", prefix="certifi_",
    )

    def platform_ctx(purpose=ssl.Purpose.SERVER_AUTH):
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        ctx.verify_mode = ssl.CERT_REQUIRED
        ctx.check_hostname = True
        ctx.load_verify_locations(cafile=str(plat_ca))
        return ctx

    monkeypatch.setattr(ssl, "create_default_context", platform_ctx)
    monkeypatch.setattr(tls, "resolve_certifi_cafile", lambda: (str(other_ca), None))

    server, _ = _start_tls_server(leaf_cert, leaf_key)
    try:
        with socket.create_connection(("127.0.0.1", server.server_port), timeout=5) as raw:
            with tls.create_ssl_context().wrap_socket(raw, server_hostname="localhost") as ss:
                assert ss.version() is not None
    finally:
        server.shutdown()
        server.server_close()


def test_rejects_untrusted_ca_and_wrong_hostname_without_relay_retry(tmp_path, monkeypatch):
    """Unknown CA and hostname mismatch must be rejected; TLS failures must never retry on relay."""
    _clear_ca_env(monkeypatch)
    trusted_ca, _, _ = _make_ca_and_leaf(
        tmp_path, ca_cn="Trusted Bundle CA", leaf_cn="localhost", san="DNS:localhost", prefix="trusted_",
    )
    untrusted_ca, untrusted_leaf, untrusted_key = _make_ca_and_leaf(
        tmp_path, ca_cn="Rogue Untrusted CA", leaf_cn=policy._PRIMARY,
        san=f"DNS:{policy._PRIMARY},DNS:{policy._RELAY}", prefix="rogue_",
    )
    _, wrong_host_leaf, wrong_host_key = _make_ca_and_leaf(
        tmp_path, ca_cn="Trusted Bundle CA", leaf_cn="wrong.example.test",
        san="DNS:wrong.example.test", prefix="wrong_",
    )
    # Re-sign wrong_host_leaf using trusted_ca so CA is trusted and ONLY hostname mismatches
    wrong_csr = tmp_path / "wrong_only.csr"
    wrong_key = tmp_path / "wrong_only.key"
    wrong_cert = tmp_path / "wrong_only.pem"
    wrong_ext = tmp_path / "wrong_only.ext"
    subprocess.run([
        "openssl", "req", "-newkey", "rsa:2048", "-nodes",
        "-keyout", str(wrong_key), "-out", str(wrong_csr), "-subj", "/CN=wrong.example.test",
    ], check=True, capture_output=True)
    wrong_ext.write_text("basicConstraints=CA:FALSE\nsubjectAltName=DNS:wrong.example.test\n", encoding="utf-8")
    subprocess.run([
        "openssl", "x509", "-req", "-in", str(wrong_csr),
        "-CA", str(trusted_ca), "-CAkey", str(tmp_path / "trusted_ca.key"), "-CAcreateserial",
        "-out", str(wrong_cert), "-days", "1", "-extfile", str(wrong_ext),
    ], check=True, capture_output=True)

    def empty_platform_ctx(purpose=ssl.Purpose.SERVER_AUTH):
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        ctx.verify_mode = ssl.CERT_REQUIRED
        ctx.check_hostname = True
        return ctx

    monkeypatch.setattr(ssl, "create_default_context", empty_platform_ctx)
    monkeypatch.setattr(tls, "resolve_certifi_cafile", lambda: (str(trusted_ca), None))
    monkeypatch.setattr(policy, "_effective", True)
    monkeypatch.setattr(policy, "_error", None)

    for label, cert_path, key_path in [
        ("untrusted_ca", untrusted_leaf, untrusted_key),
        ("wrong_hostname", wrong_cert, wrong_key),
    ]:
        server, _ = _start_tls_server(cert_path, key_path)
        attempts = []
        orig_getaddrinfo = socket.getaddrinfo

        def resolve_local(host, port, *args, **kwargs):
            if host in (policy._PRIMARY, policy._RELAY):
                attempts.append(host)
                return orig_getaddrinfo("127.0.0.1", server.server_port, *args, **kwargs)
            return orig_getaddrinfo(host, port, *args, **kwargs)

        try:
            monkeypatch.setattr(socket, "getaddrinfo", resolve_local)
            with pytest.raises(urllib.error.URLError) as exc_info:
                policy.open_business(f"https://{policy._PRIMARY}/api/srp/login/challenge", timeout=5, always_direct=True)
            assert isinstance(exc_info.value.reason, ssl.SSLCertVerificationError), label
            assert attempts == [policy._PRIMARY], f"{label}: TLS failure must not fall back to relay"

            attempts.clear()
            with pytest.raises(ssl.SSLCertVerificationError):
                policy.connect_websocket(f"wss://{policy._PRIMARY}/ws", timeout=5, always_direct=True)
            assert attempts == [policy._PRIMARY], f"{label}: WSS TLS failure must not fall back to relay"

            attempts.clear()
            with pytest.raises(urllib.error.URLError) as cli_exc:
                flops_cli._download_upgrade_script(f"https://{policy._PRIMARY}/api/cli/install")
            assert isinstance(cli_exc.value.reason, ssl.SSLCertVerificationError), label
            assert attempts == [policy._PRIMARY], f"{label}: CLI installer TLS failure must not fall back to relay"
        finally:
            monkeypatch.setattr(socket, "getaddrinfo", orig_getaddrinfo)
            server.shutdown()
            server.server_close()


def test_explicit_ssl_cert_file_override_is_respected_without_injecting_certifi(tmp_path, monkeypatch):
    """When SSL_CERT_FILE is explicitly set, certifi must NOT silently override or broaden it."""
    _clear_ca_env(monkeypatch)
    ca_cert, leaf_cert, leaf_key = _make_ca_and_leaf(
        tmp_path, ca_cn="Certifi Only CA", leaf_cn="localhost", san="DNS:localhost",
    )
    other_ca, _, _ = _make_ca_and_leaf(
        tmp_path, ca_cn="Explicit Custom CA", leaf_cn="custom.test", san="DNS:custom.test", prefix="custom_",
    )
    monkeypatch.setenv("SSL_CERT_FILE", str(other_ca))
    monkeypatch.setattr(tls, "resolve_certifi_cafile", lambda: (str(ca_cert), None))

    server, _ = _start_tls_server(leaf_cert, leaf_key)
    try:
        with pytest.raises(ssl.SSLCertVerificationError):
            with socket.create_connection(("127.0.0.1", server.server_port), timeout=5) as raw:
                tls.create_ssl_context().wrap_socket(raw, server_hostname="localhost")
    finally:
        server.shutdown()
        server.server_close()


def test_missing_certifi_emits_sanitized_diagnostic_and_keeps_strict_verify(monkeypatch, capsys):
    _clear_ca_env(monkeypatch)
    monkeypatch.setattr(tls, "_warned_states", set())

    def empty_platform_ctx(purpose=ssl.Purpose.SERVER_AUTH):
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        ctx.verify_mode = ssl.CERT_REQUIRED
        ctx.check_hostname = True
        return ctx

    monkeypatch.setattr(ssl, "create_default_context", empty_platform_ctx)
    monkeypatch.setattr(tls, "resolve_certifi_cafile", lambda: (None, "missing_cafile"))

    ctx = tls.create_ssl_context()
    assert ctx.verify_mode == ssl.CERT_REQUIRED
    assert ctx.check_hostname is True
    err = capsys.readouterr().err
    assert "reason=missing_cafile" in err
    assert "empty_trust_store=true" in err
    assert "/home/" not in err and "/Users/" not in err


def test_websocket_sslopt_respects_scheme_and_custom_overrides(monkeypatch, tmp_path):
    _clear_ca_env(monkeypatch)
    assert tls.websocket_sslopt("ws://127.0.0.1:18300/ws") is None

    opts = tls.websocket_sslopt("wss://flops.xenotech.studio/ws")
    assert isinstance(opts, dict) and isinstance(opts.get("context"), ssl.SSLContext)
    assert opts["context"].verify_mode == ssl.CERT_REQUIRED
    assert opts["context"].check_hostname is True

    explicit = {"ca_certs": "/custom/ca.pem"}
    assert tls.websocket_sslopt("wss://flops.xenotech.studio/ws", explicit) == explicit

    ca_file = tmp_path / "ws-ca.pem"
    ca_file.write_text("dummy", encoding="utf-8")
    monkeypatch.setenv("WEBSOCKET_CLIENT_CA_BUNDLE", str(ca_file))
    assert tls.websocket_sslopt("wss://flops.xenotech.studio/ws") is None

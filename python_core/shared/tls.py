"""Unified TLS client trust-store helper for Flops Core and CLI.

Keeps strict TLS certificate and hostname verification (`CERT_REQUIRED` +
`check_hostname=True`), preserves platform trust stores (Windows CryptoAPI,
Linux system CAs, any valid OpenSSL defaults) and explicit `SSL_CERT_FILE` /
`SSL_CERT_DIR` overrides, and augments default verification with the pinned
bundled `certifi` public CA store so frozen macOS/Windows/Linux bundles do not
depend on build-host OpenSSL paths (such as `/opt/homebrew/etc/openssl@3`).
"""
from __future__ import annotations

import http.client
import os
import ssl
import sys
import threading
import urllib.request
from pathlib import Path
from typing import Any, Dict, Optional, Tuple

_warn_lock = threading.Lock()
_warned_states: set[Tuple[str, bool]] = set()


def _custom_ca_env_configured() -> Tuple[bool, bool]:
    """Return whether explicit SSL_CERT_FILE / SSL_CERT_DIR overrides are set."""
    paths = ssl.get_default_verify_paths()
    cafile_env = paths.openssl_cafile_env or "SSL_CERT_FILE"
    capath_env = paths.openssl_capath_env or "SSL_CERT_DIR"
    has_file = bool((os.environ.get(cafile_env) or "").strip())
    has_dir = bool((os.environ.get(capath_env) or "").strip())
    return has_file, has_dir


def resolve_certifi_cafile() -> Tuple[Optional[str], Optional[str]]:
    """Locate the bundled certifi PEM file without leaking user paths on errors.

    Returns `(cafile_path, error_reason)` where `error_reason` is one of
    `None`, `"missing_package"`, `"invalid_path"`, `"missing_cafile"`, or
    `"empty_cafile"`.
    """
    try:
        import certifi
    except Exception:
        return None, "missing_package"

    try:
        raw = certifi.where()
    except Exception:
        return None, "invalid_path"

    if not isinstance(raw, (str, os.PathLike)):
        return None, "invalid_path"
    candidate = Path(raw)
    try:
        if not candidate.is_file():
            return None, "missing_cafile"
        if candidate.stat().st_size <= 0:
            return None, "empty_cafile"
        if not os.access(candidate, os.R_OK):
            return None, "unreadable_cafile"
    except OSError:
        return None, "missing_cafile"
    return str(candidate), None


def _emit_sanitized_warning(reason: str, *, empty_trust_store: bool) -> None:
    key = (reason, empty_trust_store)
    with _warn_lock:
        if key in _warned_states:
            return
        _warned_states.add(key)
    detail = "empty_trust_store=true" if empty_trust_store else "empty_trust_store=false"
    print(
        f"[flops-tls] bundled certifi CA unavailable (reason={reason}, {detail}); "
        "keeping strict TLS verification with platform default trust store",
        file=sys.stderr,
        flush=True,
    )


def augment_ssl_context_with_certifi(ctx: ssl.SSLContext) -> ssl.SSLContext:
    """Merge pinned bundled `certifi` CAs into `ctx` when no custom CA env is set.

    Preserves platform CAs already loaded into `ctx`, respects explicit
    `SSL_CERT_FILE` / `SSL_CERT_DIR` overrides without injecting extra roots,
    and never weakens verification mode or hostname checks.
    """
    has_file, has_dir = _custom_ca_env_configured()
    if has_file or has_dir:
        return ctx
    if not hasattr(ctx, "load_verify_locations"):
        return ctx

    cafile, err_reason = resolve_certifi_cafile()
    if cafile is not None:
        try:
            ctx.load_verify_locations(cafile=cafile)
            return ctx
        except (OSError, ssl.SSLError):
            err_reason = "load_failed"

    ca_count = 0
    try:
        ca_count = int(ctx.cert_store_stats().get("x509_ca", 0))
    except Exception:
        ca_count = 0
    _emit_sanitized_warning(err_reason or "unknown", empty_trust_store=(ca_count == 0))
    return ctx


def create_ssl_context() -> ssl.SSLContext:
    """Create a strict TLS client context with platform + bundled certifi CAs.

    - When `SSL_CERT_FILE` or `SSL_CERT_DIR` is explicitly set, delegates
      exclusively to `ssl.create_default_context()` so custom/restricted CA
      configurations are honored faithfully without injecting extra roots.
    - Otherwise loads platform default trust first (preserving Windows
      CryptoAPI / Linux system CAs) and merges pinned `certifi` public CAs.
    - Never disables certificate verification or hostname checking.
    """
    ctx = ssl.create_default_context(ssl.Purpose.SERVER_AUTH)
    return augment_ssl_context_with_certifi(ctx)


def build_https_handler() -> urllib.request.HTTPSHandler:
    """Return a standard `HTTPSHandler` configured with `create_ssl_context()`."""
    return urllib.request.HTTPSHandler(context=create_ssl_context())


class DynamicHTTPSHandler(urllib.request.HTTPSHandler):
    """`HTTPSHandler` that resolves `create_ssl_context()` per request.

    Module-level openers (e.g. `network_policy._direct`) stay reusable while
    still honoring dynamic `SSL_CERT_FILE` / `SSL_CERT_DIR` changes.
    """

    def https_open(self, req: urllib.request.Request):
        return self.do_open(
            http.client.HTTPSConnection,
            req,
            context=create_ssl_context(),
        )


def websocket_sslopt(url: str, user_sslopt: Optional[Dict[str, Any]] = None) -> Optional[Dict[str, Any]]:
    """Build `sslopt` for `websocket.create_connection` on `wss://` URLs.

    Respects explicit caller `sslopt` overrides and `WEBSOCKET_CLIENT_CA_BUNDLE`.
    """
    if not str(url or "").lower().startswith("wss://"):
        return user_sslopt
    opts = dict(user_sslopt or {})
    if any(k in opts for k in ("context", "ca_certs", "ca_cert_path", "certfile", "cert_chain", "ciphers", "cert_reqs")):
        return opts
    ws_ca_bundle = (os.environ.get("WEBSOCKET_CLIENT_CA_BUNDLE") or "").strip()
    if ws_ca_bundle and (os.path.isfile(ws_ca_bundle) or os.path.isdir(ws_ca_bundle)):
        return opts or None
    opts["context"] = create_ssl_context()
    return opts

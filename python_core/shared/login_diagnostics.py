"""Allowlist-only login failure diagnostics for Core.

Never inspects or forwards passwords, user_id/email, tokens, SRP secrets,
HTTP headers/bodies, filesystem home paths, or private certificate contents.
Every emitted field comes from an explicit allowlist or static lookup table.
"""
from __future__ import annotations

import errno as errno_mod
import http.client
import json
import platform
import re
import socket
import ssl
import traceback
import urllib.error
import urllib.parse
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from .config import RuntimeErrorResponse
from .core_version import read_core_version_string

SCHEMA_VERSION = "flops.login_diagnostic.v1"

_PYTHON_CORE_ROOT = Path(__file__).resolve().parent.parent

ALLOWED_STAGES = frozenset({
    "core_input_validation",
    "core_network_policy",
    "srp_challenge_request",
    "srp_challenge_validate",
    "srp_client_derive",
    "srp_proof_request",
    "srp_m2_verify",
    "core_session_validate",
    "core_session_save",
    "core_login_unknown",
})

ALLOWED_EXCEPTION_TYPES = frozenset({
    "RuntimeErrorResponse",
    "URLError",
    "HTTPError",
    "SSLCertVerificationError",
    "SSLError",
    "SSLZeroReturnError",
    "SSLWantReadError",
    "SSLWantWriteError",
    "SSLSyscallError",
    "SSLEOFError",
    "PrimaryConnectError",
    "gaierror",
    "TimeoutError",
    "ConnectionRefusedError",
    "ConnectionResetError",
    "ConnectionAbortedError",
    "BrokenPipeError",
    "ConnectionError",
    "OSError",
    "IncompleteRead",
    "RemoteDisconnected",
    "BadStatusLine",
    "HTTPException",
    "JSONDecodeError",
    "UnicodeDecodeError",
    "PermissionError",
    "FileNotFoundError",
    "ValueError",
    "TypeError",
    "KeyError",
    "RuntimeError",
    "ImportError",
    "ModuleNotFoundError",
    "MemoryError",
    "Exception",
})

ALLOWED_TLS_REASONS = frozenset({
    "CERTIFICATE_VERIFY_FAILED",
    "WRONG_VERSION_NUMBER",
    "SSLV3_ALERT_HANDSHAKE_FAILURE",
    "TLSV1_ALERT_PROTOCOL_VERSION",
    "TLSV1_ALERT_INTERNAL_ERROR",
    "TLSV1_ALERT_UNRECOGNIZED_NAME",
    "TLSV1_ALERT_DECODE_ERROR",
    "UNEXPECTED_EOF_WHILE_READING",
    "UNKNOWN_PROTOCOL",
    "UNSUPPORTED_PROTOCOL",
    "NO_SHARED_CIPHER",
    "DECRYPTION_FAILED_OR_BAD_RECORD_MAC",
    "BAD_RECORD_MAC",
    "RECORD_LAYER_FAILURE",
    "SSL_HANDSHAKE_FAILURE",
    "HANDSHAKE_FAILURE",
    "PEM_LIB",
    "X509_LIB",
    "NO_CERTIFICATE_OR_CRL_FOUND",
    "EE_KEY_TOO_SMALL",
    "CA_KEY_TOO_SMALL",
    "CA_MD_TOO_WEAK",
    "INAPPROPRIATE_FALLBACK",
    "SSLV3_ALERT_CERTIFICATE_EXPIRED",
    "SSLV3_ALERT_CERTIFICATE_UNKNOWN",
    "SSLV3_ALERT_BAD_CERTIFICATE",
    "TLSV1_ALERT_UNKNOWN_CA",
    "ALERT_CERTIFICATE_EXPIRED",
    "ALERT_CERTIFICATE_UNKNOWN",
    "ALERT_BAD_CERTIFICATE",
    "ALERT_UNKNOWN_CA",
})

ALLOWED_TLS_LIBRARIES = frozenset({
    "SSL",
    "X509",
    "PEM",
    "BIO",
    "ASN1",
    "RSA",
    "EC",
    "EVP",
    "CRYPTO",
    "SYSTEM",
    "TLS",
})

# Static OpenSSL X509_V_ERR_* table; never read raw verify_message strings.
X509_VERIFY_CODE_NAMES: Dict[int, str] = {
    2: "X509_V_ERR_UNABLE_TO_GET_ISSUER_CERT",
    3: "X509_V_ERR_UNABLE_TO_GET_CRL",
    4: "X509_V_ERR_UNABLE_TO_DECRYPT_CERT_SIGNATURE",
    7: "X509_V_ERR_CERT_SIGNATURE_FAILURE",
    9: "X509_V_ERR_CERT_NOT_YET_VALID",
    10: "X509_V_ERR_CERT_HAS_EXPIRED",
    18: "X509_V_ERR_DEPTH_ZERO_SELF_SIGNED_CERT",
    19: "X509_V_ERR_SELF_SIGNED_CERT_IN_CHAIN",
    20: "X509_V_ERR_UNABLE_TO_GET_LOCAL_ISSUER_CERT",
    21: "X509_V_ERR_UNABLE_TO_VERIFY_LEAF_SIGNATURE",
    22: "X509_V_ERR_CERT_CHAIN_TOO_LONG",
    23: "X509_V_ERR_CERT_REVOKED",
    24: "X509_V_ERR_INVALID_CA",
    26: "X509_V_ERR_INVALID_PURPOSE",
    27: "X509_V_ERR_CERT_UNTRUSTED",
    28: "X509_V_ERR_CERT_REJECTED",
    62: "X509_V_ERR_HOSTNAME_MISMATCH",
    63: "X509_V_ERR_EMAIL_MISMATCH",
    64: "X509_V_ERR_IP_ADDRESS_MISMATCH",
    66: "X509_V_ERR_EE_KEY_TOO_SMALL",
    67: "X509_V_ERR_CA_KEY_TOO_SMALL",
    68: "X509_V_ERR_CA_MD_TOO_WEAK",
    79: "X509_V_ERR_INVALID_CA",
}

WINSOCK_ERRNO_NAMES: Dict[int, str] = {
    10051: "WSAENETUNREACH",
    10053: "WSAECONNABORTED",
    10054: "WSAECONNRESET",
    10060: "WSAETIMEDOUT",
    10061: "WSAECONNREFUSED",
    10064: "WSAEHOSTDOWN",
    10065: "WSAEHOSTUNREACH",
    11001: "WSAHOST_NOT_FOUND",
    11002: "WSATRY_AGAIN",
    11004: "WSANO_DATA",
}

_GAI_ERRNO_NAMES: Dict[int, str] = {}
for _gai_name in ("EAI_AGAIN", "EAI_FAIL", "EAI_NONAME", "EAI_NODATA", "EAI_SERVICE", "EAI_FAMILY"):
    _val = getattr(socket, _gai_name, None)
    if isinstance(_val, int):
        _GAI_ERRNO_NAMES[_val] = _gai_name

_STDLIB_FRAME_SUFFIXES = (
    ("ssl.py", "stdlib:ssl.py"),
    ("socket.py", "stdlib:socket.py"),
    ("http/client.py", "stdlib:http/client.py"),
    ("urllib/request.py", "stdlib:urllib/request.py"),
    ("urllib/error.py", "stdlib:urllib/error.py"),
    ("json/__init__.py", "stdlib:json/__init__.py"),
    ("json/decoder.py", "stdlib:json/decoder.py"),
)

_SAFE_VERSION_RE = re.compile(r"^[0-9A-Za-z._+-]{1,40}$")
_SAFE_IDENT_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_<>]{0,63}$")
_SAFE_HOST_RE = re.compile(r"^[A-Za-z0-9.-]{1,253}$")
_SAFE_OPENSSL_RE = re.compile(r"^((?:OpenSSL|LibreSSL|BoringSSL)\s+[0-9]+\.[0-9]+(?:\.[0-9]+[a-z0-9._-]*)?)")
_ALLOWED_PLATFORMS = frozenset({"win32", "darwin", "linux"})
_ALLOWED_ARCHS = frozenset({"x64", "arm64", "ia32", "x86_64", "AMD64", "aarch64", "i386", "i686"})


def tag_login_stage(exc: BaseException, stage: str, *, protocol_code: Optional[str] = None) -> BaseException:
    """Attach an allowlisted stage (and optional static protocol code) to an exception."""
    if stage in ALLOWED_STAGES and not getattr(exc, "_flops_login_stage", None):
        try:
            setattr(exc, "_flops_login_stage", stage)
        except Exception:
            pass
    if protocol_code and not getattr(exc, "_flops_login_protocol_code", None):
        try:
            setattr(exc, "_flops_login_protocol_code", protocol_code)
        except Exception:
            pass
    return exc


def normalize_service_origin(raw_url: Any) -> Optional[str]:
    """Allowlist only scheme + host + optional port; drop userinfo/path/query/fragment."""
    if not isinstance(raw_url, str) or not raw_url.strip():
        return None
    try:
        parsed = urllib.parse.urlsplit(raw_url.strip())
    except ValueError:
        return None
    scheme = (parsed.scheme or "").lower()
    if scheme not in ("http", "https"):
        return None
    host = (parsed.hostname or "").lower()
    if not host or not _SAFE_HOST_RE.fullmatch(host):
        return None
    try:
        port = parsed.port
    except ValueError:
        return None
    if port is not None and not (1 <= port <= 65535):
        return None
    default_port = 443 if scheme == "https" else 80
    if port is not None and port != default_port:
        return f"{scheme}://{host}:{port}"
    return f"{scheme}://{host}"


def _safe_version(value: Any) -> Optional[str]:
    if not isinstance(value, str):
        return None
    cleaned = value.strip()
    return cleaned if _SAFE_VERSION_RE.fullmatch(cleaned) else None


def _safe_openssl_version() -> Optional[str]:
    raw = getattr(ssl, "OPENSSL_VERSION", None)
    if not isinstance(raw, str):
        return None
    match = _SAFE_OPENSSL_RE.match(raw.strip())
    return match.group(1) if match else None


def _walk_exception_chain(exc: BaseException, limit: int = 8) -> List[BaseException]:
    chain: List[BaseException] = []
    seen = set()
    cur: Optional[BaseException] = exc
    while cur is not None and id(cur) not in seen and len(chain) < limit:
        seen.add(id(cur))
        chain.append(cur)
        nxt: Optional[BaseException] = None
        if isinstance(cur, urllib.error.URLError) and isinstance(cur.reason, BaseException):
            nxt = cur.reason
        elif cur.__cause__ is not None:
            nxt = cur.__cause__
        elif cur.__context__ is not None and not cur.__suppress_context__:
            nxt = cur.__context__
        cur = nxt
    return chain


def _allowlisted_exc_name(exc: BaseException) -> str:
    name = type(exc).__name__
    return name if name in ALLOWED_EXCEPTION_TYPES else "OtherException"


def _extract_errno(chain: List[BaseException]) -> Tuple[Optional[int], Optional[str]]:
    for item in chain:
        if isinstance(item, socket.gaierror) and isinstance(item.errno, int):
            return item.errno, _GAI_ERRNO_NAMES.get(item.errno) or f"EAI_{item.errno}"
        code = getattr(item, "errno", None)
        if isinstance(code, int) and code != 0:
            name = WINSOCK_ERRNO_NAMES.get(code) or errno_mod.errorcode.get(code)
            return code, name
    return None, None


def _extract_tls(chain: List[BaseException]) -> Optional[Dict[str, Any]]:
    ssl_exc: Optional[ssl.SSLError] = None
    for item in chain:
        if isinstance(item, ssl.SSLError):
            ssl_exc = item
            break
    if ssl_exc is None:
        return None

    verify_code = getattr(ssl_exc, "verify_code", None)
    if type(verify_code) is not int:
        verify_code = None
    verify_code_name = X509_VERIFY_CODE_NAMES.get(verify_code) if verify_code is not None else None

    raw_reason = getattr(ssl_exc, "reason", None)
    reason = raw_reason if isinstance(raw_reason, str) and raw_reason in ALLOWED_TLS_REASONS else None
    raw_library = getattr(ssl_exc, "library", None)
    library = raw_library if isinstance(raw_library, str) and raw_library in ALLOWED_TLS_LIBRARIES else None

    return {
        "verify_code": verify_code,
        "verify_code_name": verify_code_name,
        "reason": reason,
        "library": library,
    }


def _extract_http_status(chain: List[BaseException]) -> Optional[int]:
    for item in chain:
        if isinstance(item, urllib.error.HTTPError) and isinstance(item.code, int) and 100 <= item.code <= 599:
            return item.code
        if isinstance(item, RuntimeErrorResponse) and isinstance(item.status_code, int) and 100 <= item.status_code <= 599:
            return item.status_code
    return None


def _normalize_frame_path(filename: str) -> Optional[str]:
    if not isinstance(filename, str) or not filename:
        return None
    try:
        resolved = Path(filename).resolve()
        rel = resolved.relative_to(_PYTHON_CORE_ROOT)
        posix_rel = "python_core/" + rel.as_posix()
        if posix_rel.endswith(".py") and ".." not in posix_rel:
            return posix_rel
    except Exception:
        pass
    normalized = filename.replace("\\", "/")
    if "/python_core/" in normalized:
        tail = "python_core/" + normalized.rsplit("/python_core/", 1)[-1]
        if tail.endswith(".py") and ".." not in tail:
            return tail
    for suffix, label in _STDLIB_FRAME_SUFFIXES:
        if normalized.endswith("/" + suffix) or normalized == suffix:
            return label
    return None


def _extract_stack_frames(chain: List[BaseException], max_frames: int = 8) -> List[str]:
    frames: List[str] = []
    seen = set()
    for item in chain:
        tb = item.__traceback__
        if tb is None:
            continue
        for summary in traceback.extract_tb(tb):
            rel = _normalize_frame_path(summary.filename)
            func = summary.name
            lineno = summary.lineno
            if not rel or not isinstance(func, str) or not _SAFE_IDENT_RE.fullmatch(func):
                continue
            if not isinstance(lineno, int) or lineno <= 0:
                continue
            entry = f"{rel}:{func}:{lineno}"
            if entry not in seen:
                seen.add(entry)
                frames.append(entry)
    return frames[-max_frames:]


def _infer_stage(chain: List[BaseException], fallback_stage: Optional[str]) -> str:
    for item in chain:
        tagged = getattr(item, "_flops_login_stage", None)
        if isinstance(tagged, str) and tagged in ALLOWED_STAGES:
            return tagged
    if isinstance(fallback_stage, str) and fallback_stage in ALLOWED_STAGES:
        return fallback_stage
    return "core_login_unknown"


def _infer_category_and_protocol(
    chain: List[BaseException],
    *,
    stage: str,
    http_status: Optional[int],
    tls_info: Optional[Dict[str, Any]],
) -> Tuple[str, Optional[str]]:
    for item in chain:
        tagged_code = getattr(item, "_flops_login_protocol_code", None)
        if isinstance(tagged_code, str) and tagged_code:
            if tagged_code in ("missing_credentials",):
                return "auth", tagged_code
            return "protocol", tagged_code

    if tls_info is not None:
        return "tls", None
    for item in chain:
        if isinstance(item, socket.gaierror):
            return "dns", None
    for item in chain:
        if isinstance(item, (TimeoutError, socket.timeout)):
            return "timeout", None
    for item in chain:
        if type(item).__name__ == "PrimaryConnectError":
            return "network", "primary_connect_failed"
        if isinstance(item, http.client.IncompleteRead):
            return "network", "incomplete_read"
        if isinstance(item, json.JSONDecodeError):
            return "protocol", "invalid_json"
    for item in chain:
        if isinstance(item, urllib.error.HTTPError):
            if item.code in (401, 403, 429):
                return "auth", f"http_{item.code}"
            return "http", "http_5xx" if item.code >= 500 else "http_4xx"
    for item in chain:
        if isinstance(item, (urllib.error.URLError, ConnectionError, OSError)):
            return "network", None

    if stage == "core_network_policy":
        return "core_unavailable", "network_policy_unready"
    if stage in ("srp_challenge_validate", "srp_m2_verify", "core_session_validate"):
        return "protocol", stage
    if http_status in (401, 403, 429):
        return "auth", f"http_{http_status}"
    if http_status is not None:
        return "http", "http_5xx" if http_status >= 500 else "http_4xx"
    return "internal", None


def build_login_diagnostic(
    exc: BaseException,
    *,
    service_url: Any = None,
    stage: Optional[str] = None,
    network_preferences: Any = None,
    relay_enabled_value: Optional[bool] = None,
) -> Dict[str, Any]:
    """Build a strict-allowlist diagnostic dictionary for a failed Core login."""
    chain = _walk_exception_chain(exc)
    resolved_stage = _infer_stage(chain, stage)
    tls_info = _extract_tls(chain)
    http_status = _extract_http_status(chain)
    errno_num, errno_name = _extract_errno(chain)
    category, protocol_code = _infer_category_and_protocol(
        chain, stage=resolved_stage, http_status=http_status, tls_info=tls_info,
    )
    cause_chain = [_allowlisted_exc_name(item) for item in chain[:4]]
    stack_frames = _extract_stack_frames(chain)

    net_saved: Optional[bool] = None
    net_core_effective: Optional[bool] = None
    if network_preferences is not None and hasattr(network_preferences, "status"):
        try:
            st = network_preferences.status()
            if isinstance(st, dict):
                if type(st.get("saved")) is bool:
                    net_saved = st["saved"]
                if type(st.get("core_effective")) is bool:
                    net_core_effective = st["core_effective"]
        except Exception:
            pass

    sys_platform = platform.system().lower()
    mapped_platform = {"windows": "win32", "darwin": "darwin", "linux": "linux"}.get(sys_platform)
    if mapped_platform not in _ALLOWED_PLATFORMS:
        mapped_platform = None
    raw_arch = platform.machine()
    arch = raw_arch if raw_arch in _ALLOWED_ARCHS else None

    return {
        "schema": SCHEMA_VERSION,
        "timestamp_utc": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "service_origin": normalize_service_origin(service_url),
        "core_version": _safe_version(read_core_version_string()),
        "python_version": _safe_version(platform.python_version()),
        "openssl_version": _safe_openssl_version(),
        "platform": mapped_platform,
        "arch": arch,
        "os_release": _safe_version(platform.release()),
        "network_enhancement": {
            "saved": net_saved,
            "core_effective": net_core_effective,
            "relay_enabled": relay_enabled_value if type(relay_enabled_value) is bool else None,
        },
        "stage": resolved_stage,
        "error_category": category,
        "error_type": cause_chain[0] if cause_chain else "Exception",
        "cause_chain": cause_chain,
        "http_status": http_status,
        "errno": errno_num,
        "errno_name": errno_name,
        "protocol_code": protocol_code,
        "tls": tls_info,
        "core_stack_frames": stack_frames,
    }

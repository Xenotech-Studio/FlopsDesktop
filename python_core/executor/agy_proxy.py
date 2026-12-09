"""Device-local, Flops-owned proxy policy for Antigravity child processes."""
from __future__ import annotations

from pathlib import Path
from urllib.parse import urlparse

from .coding_agent_proxy import BYPASS_KEYS, MEMBER_NO_PROXY
from .proxy_json import read_object

FILENAME = "flops-agy-use-settings.json"
_PROXY_KEYS = ("HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy")


class AgyProxyConfigError(ValueError):
    pass


def settings_path(home: Path | None = None) -> Path:
    return (home or Path.home()) / ".gemini" / "antigravity-cli" / FILENAME


def _proxy_route(home: Path | None = None, *, member_proxy=None) -> tuple[str, bool]:
    """Return the proxy origin and whether it is the member bridge.

    This intentionally never creates, edits, or reads Antigravity's
    ``settings.json``. Socks is rejected until it has an AGY-supported,
    integration-tested transport contract.
    """
    # Membership is authoritative for every new child, including when a local
    # proxy or direct mode is configured. An unknown status must raise here.
    if member_proxy is not None:
        selected = member_proxy(False)
        if selected:
            return selected, True
    path = settings_path(home)
    if not path.exists():
        return "", False
    try:
        data = read_object(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeError, ValueError, RecursionError) as exc:
        raise AgyProxyConfigError("AGY local proxy settings are unreadable or invalid JSON") from exc
    if "version" in data:
        raise AgyProxyConfigError("AGY legacy proxy loader cannot apply versioned settings")
    value = data.get("proxy", "")
    mode = data.get("mode", "direct" if "proxy" in data else "auto")
    if mode not in ("direct", "member", "auto"):
        raise AgyProxyConfigError("AGY proxy mode must be direct, member or auto")
    if value in (None, ""):
        if mode == "member":
            if member_proxy is None:
                raise AgyProxyConfigError("member proxy is unavailable")
            raise AgyProxyConfigError("membership required")
        return "", False
    if not isinstance(value, str):
        raise AgyProxyConfigError("AGY local proxy must be a string")
    parsed = urlparse(value)
    if parsed.scheme not in ("http", "https") or not parsed.hostname or parsed.path not in ("", "/") or parsed.query or parsed.fragment:
        raise AgyProxyConfigError("AGY local proxy must be an http:// or https:// proxy origin")
    return value, False


def load_proxy(home: Path | None = None, *, member_proxy=None) -> str:
    return _proxy_route(home, member_proxy=member_proxy)[0]


def child_env(base: dict[str, str], home: Path | None = None, *, member_proxy=None) -> dict[str, str]:
    """Construct a clean one-process environment without exposing its value."""
    env = dict(base)
    for key in _PROXY_KEYS:
        env.pop(key, None)
    proxy, member = _proxy_route(home, member_proxy=member_proxy)
    if proxy:
        env.update({"HTTP_PROXY": proxy, "HTTPS_PROXY": proxy, "http_proxy": proxy, "https_proxy": proxy})
    if member:
        env.update(dict.fromkeys(BYPASS_KEYS, MEMBER_NO_PROXY))
    return env

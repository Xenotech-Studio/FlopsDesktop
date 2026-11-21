"""Codex subscription rate-limit tracking, sparse merge, and whitelisted projection.

Tracks passive ``account/rateLimits/updated`` notifications and authoritative
post-turn ``account/rateLimits/read`` snapshots per live app-server owner.
Never reads credentials or OAuth tokens, never fabricates zero usage or
unreported windows (such as monthly limits), and invalidates cached state on
account/auth/plan changes.
"""
from __future__ import annotations

from datetime import datetime, timezone
import math
import re
from typing import Any


DEFAULT_RATE_LIMIT_READ_TIMEOUT = 3.0

_VALID_PLAN_TYPES = frozenset({
    "free", "go", "plus", "pro", "prolite", "team",
    "self_serve_business_prolite", "self_serve_business_usage_based",
    "business", "ent26", "enterprise_cbp_automation", "enterprise_cbp_usage_based",
    "enterprise", "edu", "edu_plus", "edu_pro", "unknown",
})


def now_iso_utc() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def redact_text(text: str) -> str:
    text = re.sub(r"(?i)\b(bearer\s+)\S+", r"\1[redacted]", str(text or ""))
    text = re.sub(
        r"\b(?:sk-[A-Za-z0-9_-]{12,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)",
        "[redacted]",
        text,
    )
    return re.sub(
        r"""(?i)(["']?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|authorization|password|secret)["']?\s*[:=]\s*)["']?[^\s,}"']+["']?""",
        r"\1[redacted]",
        text,
    )


def _is_finite_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def _parse_int(value: Any) -> int | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, float) and math.isfinite(value) and value.is_integer():
        return int(value)
    return None


def _parse_percent(value: Any) -> int | float | None:
    if not _is_finite_number(value):
        return None
    num = float(value)
    if num < 0:
        return None
    if num.is_integer():
        return int(num)
    return round(num, 2)


def _format_epoch_iso(epoch_seconds: int) -> str | None:
    try:
        return datetime.fromtimestamp(epoch_seconds, tz=timezone.utc).isoformat().replace("+00:00", "Z")
    except (OverflowError, OSError, ValueError):
        return None


def _parse_window(raw: Any, *, existing: dict[str, Any] | None = None, sparse: bool = False) -> dict[str, Any] | None:
    """Parse one upstream RateLimitWindow into whitelisted fields.

    In sparse mode, omitted/null metadata (windowDurationMins, resetsAt)
    preserves previously observed values from ``existing``. A missing or
    invalid ``usedPercent`` never defaults to 0.
    """
    if not isinstance(raw, dict):
        return dict(existing) if (sparse and existing) else None
    used = _parse_percent(raw.get("usedPercent"))
    if used is None:
        return dict(existing) if (sparse and existing) else None
    out: dict[str, Any] = {"used_percent": used}
    if 0 <= used <= 100:
        rem = 100 - used
        out["remaining_percent"] = int(rem) if isinstance(used, int) else round(rem, 2)
    duration = _parse_int(raw.get("windowDurationMins"))
    if duration is not None and duration > 0:
        out["window_duration_mins"] = duration
    elif sparse and existing and "window_duration_mins" in existing:
        out["window_duration_mins"] = existing["window_duration_mins"]
    resets = _parse_int(raw.get("resetsAt"))
    if resets is not None and resets > 0:
        out["resets_at"] = resets
        iso = _format_epoch_iso(resets)
        if iso:
            out["resets_at_iso"] = iso
    elif sparse and existing and "resets_at" in existing:
        out["resets_at"] = existing["resets_at"]
        if "resets_at_iso" in existing:
            out["resets_at_iso"] = existing["resets_at_iso"]
    return out


def _clean_plan_type(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    cleaned = value.strip().lower()
    if not cleaned:
        return None
    return cleaned if cleaned in _VALID_PLAN_TYPES else None


def _clean_label(value: Any, max_len: int = 128) -> str | None:
    if not isinstance(value, str):
        return None
    cleaned = value.strip()
    if not cleaned:
        return None
    return redact_text(cleaned)[:max_len]


def unsupported_subscription_quota(source: str, error_code: str, reason: str) -> dict[str, Any]:
    return {
        "provider": "codex",
        "kind": "subscription_rate_limits",
        "status": "unsupported",
        "stale": True,
        "source": str(source or "unsupported"),
        "observed_at": None,
        "windows": [],
        "error_code": str(error_code or "unsupported"),
        "reason": redact_text(reason)[:300],
    }


def _export_windows(buckets: dict[str, dict[str, Any]]) -> list[dict[str, Any]]:
    windows: list[dict[str, Any]] = []
    for bucket in buckets.values():
        limit_id = bucket.get("limit_id")
        limit_name = bucket.get("limit_name")
        for slot in ("primary", "secondary"):
            win = bucket.get(slot)
            if not isinstance(win, dict) or "used_percent" not in win:
                continue
            row: dict[str, Any] = {"bucket": slot}
            if limit_id:
                row["limit_id"] = limit_id
            if limit_name:
                row["limit_name"] = limit_name
            for key in ("used_percent", "remaining_percent", "window_duration_mins", "resets_at", "resets_at_iso"):
                if key in win:
                    row[key] = win[key]
            windows.append(row)
    return windows


def _parse_authoritative_bucket(raw: Any, fallback_limit_id: str | None = None) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    limit_id = _clean_label(raw.get("limitId")) or _clean_label(fallback_limit_id)
    limit_name = _clean_label(raw.get("limitName"))
    primary = _parse_window(raw.get("primary"), sparse=False)
    secondary = _parse_window(raw.get("secondary"), sparse=False)
    if primary is None and secondary is None:
        return None
    bucket: dict[str, Any] = {}
    if limit_id:
        bucket["limit_id"] = limit_id
    if limit_name:
        bucket["limit_name"] = limit_name
    if primary is not None:
        bucket["primary"] = primary
    if secondary is not None:
        bucket["secondary"] = secondary
    return bucket


def _extract_authoritative_buckets(response: dict[str, Any]) -> tuple[dict[str, dict[str, Any]], str | None, str | None]:
    """Parse GetAccountRateLimitsResponse into deduplicated ordered buckets."""
    buckets: dict[str, dict[str, Any]] = {}
    default_key: str | None = None
    plan_type: str | None = None

    top = response.get("rateLimits")
    top_limit_id: str | None = None
    if isinstance(top, dict):
        top_limit_id = _clean_label(top.get("limitId"))
        plan_type = _clean_plan_type(top.get("planType"))

    by_id = response.get("rateLimitsByLimitId")
    if isinstance(by_id, dict) and by_id:
        # Put the primary/default bucket first for deterministic output order.
        ordered_keys = list(by_id.keys())
        preferred = top_limit_id if (top_limit_id and top_limit_id in by_id) else ("codex" if "codex" in by_id else None)
        if preferred in ordered_keys:
            ordered_keys.remove(preferred)
            ordered_keys.insert(0, preferred)
        for key in ordered_keys:
            raw_snap = by_id.get(key)
            if plan_type is None and isinstance(raw_snap, dict):
                plan_type = _clean_plan_type(raw_snap.get("planType"))
            bucket = _parse_authoritative_bucket(raw_snap, fallback_limit_id=str(key))
            if bucket is None:
                continue
            bkey = bucket.get("limit_id") or str(key)
            buckets[bkey] = bucket
            if default_key is None:
                default_key = bkey

    if isinstance(top, dict):
        top_bucket = _parse_authoritative_bucket(top)
        if top_bucket is not None:
            bkey = top_bucket.get("limit_id") or (default_key if (default_key and len(buckets) == 1) else "__default__")
            if bkey not in buckets:
                buckets[bkey] = top_bucket
                if default_key is None:
                    default_key = bkey
            else:
                # Merge any label present on top without duplicating the bucket.
                if "limit_name" in top_bucket and "limit_name" not in buckets[bkey]:
                    buckets[bkey]["limit_name"] = top_bucket["limit_name"]
            if top_limit_id and top_limit_id in buckets:
                default_key = top_limit_id

    return buckets, default_key, plan_type


class RateLimitTracker:
    """Per-owner Codex subscription rate-limit state isolated by account."""

    def __init__(self) -> None:
        self.account_id: str | None = None
        self.auth_mode: str | None = None
        self.plan_type: str | None = None
        self.ordinary_usage_allowed: bool | None = None
        self.buckets: dict[str, dict[str, Any]] = {}
        self.default_bucket_key: str | None = None
        self.observed_at: str | None = None
        self.source: str | None = None
        self.generation: int = 0
        self._last_read_seq: int = 0

    def invalidate(self) -> None:
        self.account_id = None
        self.ordinary_usage_allowed = None
        self.buckets = {}
        self.default_bucket_key = None
        self.observed_at = None
        self.source = None
        self.generation += 1

    def on_account_updated(self, params: dict[str, Any]) -> bool:
        if not isinstance(params, dict):
            return False
        raw_mode = params.get("authMode")
        new_mode = str(raw_mode).strip() if isinstance(raw_mode, str) and raw_mode.strip() else None
        new_plan = _clean_plan_type(params.get("planType"))

        changed = False
        if new_mode is None:
            # Logout or cleared auth invalidates cached subscription quota.
            changed = True
        elif self.auth_mode is not None and new_mode != self.auth_mode:
            changed = True
        elif new_mode.lower() == "apikey":
            changed = True
        elif self.plan_type is not None and new_plan is not None and new_plan != self.plan_type:
            changed = True

        if changed:
            self.invalidate()
        self.auth_mode = new_mode
        if new_mode is None:
            self.plan_type = None
        elif new_plan is not None:
            self.plan_type = new_plan
        elif changed:
            self.plan_type = None
        return changed

    def on_login_completed(self, params: dict[str, Any]) -> bool:
        if not isinstance(params, dict) or params.get("success") is not True:
            return False
        self.invalidate()
        self.auth_mode = None
        self.plan_type = None
        return True

    def apply_sparse_update(self, params: dict[str, Any], *, now: str | None = None) -> bool:
        """Merge a sparse ``account/rateLimits/updated`` notification.

        Per upstream protocol, nullable metadata and omitted windows do NOT
        clear previously observed values.
        """
        if not isinstance(params, dict):
            return False
        snap = params.get("rateLimits")
        if not isinstance(snap, dict):
            return False
        ts = now or now_iso_utc()

        incoming_plan = _clean_plan_type(snap.get("planType"))
        if incoming_plan is not None:
            if self.plan_type is not None and incoming_plan != self.plan_type:
                self.invalidate()
            self.plan_type = incoming_plan

        limit_id = _clean_label(snap.get("limitId"))
        limit_name = _clean_label(snap.get("limitName"))
        bkey = limit_id or self.default_bucket_key or "__default__"
        if limit_id and "__default__" in self.buckets and limit_id not in self.buckets:
            # Promote unnamed default bucket once a concrete limitId is observed.
            existing = dict(self.buckets.pop("__default__"))
            self.buckets[limit_id] = existing
            if self.default_bucket_key in (None, "__default__"):
                self.default_bucket_key = limit_id
        existing = dict(self.buckets.get(bkey) or {})

        if limit_id:
            existing["limit_id"] = limit_id
        if limit_name:
            existing["limit_name"] = limit_name

        updated_window = False
        for slot in ("primary", "secondary"):
            raw_win = snap.get(slot)
            if not isinstance(raw_win, dict):
                continue
            parsed = _parse_window(raw_win, existing=existing.get(slot), sparse=True)
            if parsed is not None:
                existing[slot] = parsed
                if _parse_percent(raw_win.get("usedPercent")) is not None:
                    updated_window = True

        if "primary" in existing or "secondary" in existing:
            self.buckets[bkey] = existing
            if self.default_bucket_key is None:
                self.default_bucket_key = bkey

        if updated_window:
            self.observed_at = ts
            self.source = "account/rateLimits/updated"
        return updated_window

    def apply_full_read(
        self,
        response: dict[str, Any],
        *,
        queried_at: str,
        expected_generation: int,
        seq: int,
    ) -> dict[str, Any]:
        """Apply an authoritative ``account/rateLimits/read`` response and return its projection."""
        if not isinstance(response, dict):
            return self.snapshot_after_failure(
                error_code="rate_limits_invalid_response",
                reason="Codex returned a non-object account/rateLimits/read payload",
                queried_at=queried_at,
            )

        # Account switched or logged out while this read was in flight: do not
        # contaminate the new account's cache with pre-switch response data.
        if expected_generation != self.generation:
            return {
                "provider": "codex",
                "kind": "subscription_rate_limits",
                "status": "unknown",
                "stale": True,
                "source": "unavailable",
                "observed_at": None,
                "queried_at": queried_at,
                "windows": [],
                "error_code": "account_changed",
                "reason": "Codex account changed while querying rate limits; pre-switch data discarded",
            }

        incoming_account_id = _clean_label(response.get("accountId"), max_len=256)
        buckets, default_key, plan_type = _extract_authoritative_buckets(response)
        ordinary = response.get("ordinaryUsageAllowed")
        ordinary_bool = ordinary if isinstance(ordinary, bool) else None

        # Out-of-order response from an earlier turn must not regress newer cache.
        if seq < self._last_read_seq:
            windows = _export_windows(buckets)
            return self._build_read_projection(
                windows=windows,
                observed_at=queried_at,
                queried_at=queried_at,
                plan_type=plan_type,
                ordinary_usage_allowed=ordinary_bool,
            )

        if incoming_account_id and self.account_id and incoming_account_id != self.account_id:
            self.invalidate()
        elif plan_type and self.plan_type and plan_type != self.plan_type:
            self.invalidate()

        if incoming_account_id:
            self.account_id = incoming_account_id
        if plan_type:
            self.plan_type = plan_type
        self.ordinary_usage_allowed = ordinary_bool
        self.buckets = buckets
        self.default_bucket_key = default_key
        self.observed_at = queried_at
        self.source = "account/rateLimits/read"
        self._last_read_seq = seq

        windows = _export_windows(self.buckets)
        return self._build_read_projection(
            windows=windows,
            observed_at=queried_at,
            queried_at=queried_at,
            plan_type=self.plan_type,
            ordinary_usage_allowed=self.ordinary_usage_allowed,
        )

    def _build_read_projection(
        self,
        *,
        windows: list[dict[str, Any]],
        observed_at: str,
        queried_at: str,
        plan_type: str | None,
        ordinary_usage_allowed: bool | None,
    ) -> dict[str, Any]:
        out: dict[str, Any] = {
            "provider": "codex",
            "kind": "subscription_rate_limits",
            "status": "ok" if windows else "unknown",
            "stale": False,
            "source": "account/rateLimits/read",
            "observed_at": observed_at,
            "queried_at": queried_at,
            "windows": windows,
        }
        if plan_type:
            out["plan_type"] = plan_type
        if ordinary_usage_allowed is not None:
            out["ordinary_usage_allowed"] = ordinary_usage_allowed
        if not windows:
            out["error_code"] = "rate_limits_unavailable"
            out["reason"] = "No subscription rate-limit windows reported for current account"
        return out

    def snapshot_after_failure(self, *, error_code: str, reason: str, queried_at: str) -> dict[str, Any]:
        """Return stale cached quota (with observed_at) or unknown (never 0)."""
        windows = _export_windows(self.buckets)
        clean_reason = redact_text(reason)[:300]
        if windows and self.observed_at:
            out: dict[str, Any] = {
                "provider": "codex",
                "kind": "subscription_rate_limits",
                "status": "stale",
                "stale": True,
                "source": self.source or "account/rateLimits/updated",
                "observed_at": self.observed_at,
                "queried_at": queried_at,
                "windows": windows,
                "error_code": str(error_code or "rate_limits_read_failed"),
                "reason": clean_reason,
            }
            if self.plan_type:
                out["plan_type"] = self.plan_type
            if self.ordinary_usage_allowed is not None:
                out["ordinary_usage_allowed"] = self.ordinary_usage_allowed
            return out
        return {
            "provider": "codex",
            "kind": "subscription_rate_limits",
            "status": "unknown",
            "stale": True,
            "source": "unavailable",
            "observed_at": None,
            "queried_at": queried_at,
            "windows": [],
            "error_code": str(error_code or "rate_limits_read_failed"),
            "reason": clean_reason,
        }

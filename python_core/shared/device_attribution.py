"""Per-invocation source identity; execution target and authorization stay separate."""
from contextlib import contextmanager
from contextvars import ContextVar
import os
from typing import Dict, Iterator, Optional

# None = local human operation; empty string = delegated operation with unknown source.
_origin: ContextVar[Optional[str]] = ContextVar('flops_origin_device_id', default=None)


def current_origin_device_id() -> Optional[str]:
    value = _origin.get()
    if value is None and 'FLOPS_ORIGIN_DEVICE_ID' in os.environ:
        return os.environ['FLOPS_ORIGIN_DEVICE_ID'].strip()
    return value


@contextmanager
def bind_origin_device_id(value: object) -> Iterator[None]:
    token = _origin.set(value.strip() if isinstance(value, str) else '')
    try:
        yield
    finally:
        _origin.reset(token)


def origin_headers(headers: Dict[str, str]) -> Dict[str, str]:
    origin = current_origin_device_id()
    if origin is None:
        return dict(headers)
    result = {k: v for k, v in headers.items() if k.lower() != 'x-flops-device-id'}
    if origin:
        result['X-Flops-Device-Id'] = origin
    return result


def origin_environment(env: Dict[str, str]) -> Dict[str, str]:
    result = dict(env)
    origin = current_origin_device_id()
    if origin is not None:
        # Preserve explicit unknown too: a child must never fall back to executor B.
        result['FLOPS_ORIGIN_DEVICE_ID'] = origin
    return result

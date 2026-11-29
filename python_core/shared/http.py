"""Shared HTTP JSON request helper for remote Flops API calls."""

from __future__ import annotations

import http.client
import json
import mimetypes
import os
import secrets
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from typing import Any, Dict, Optional

from .config import RuntimeErrorResponse
from .device_attribution import origin_headers
from .network_policy import require_ready


# Core→Server 一律直连，绕开本机代理。根因实锤：开发机常开本地代理（如 Clash，http_proxy/https_proxy=
# http://127.0.0.1:7890），urllib 默认 opener 会读环境代理变量，把对 flops.xenotech.studio 的 GET 用
# 绝对 URI 形式（GET http://host/path）经代理转发——实测代理给同一请求加了 0.8~2s（401/403 都慢），而 curl
# 不读 http_proxy 走直连只 35ms。POST 偶尔快只是代理连接恰好热/命中规则的假象。flops API 是公网纯 HTTP
# 直连可达，本地代理不该拦截它 → 用 ProxyHandler({}) 建一个「无代理」opener，全部走它。实测直连 58ms（≈curl）。
# 注：_request_json_timed 用裸 http.client.HTTPConnection 本就直连主机、不经代理，与此一致。
_DIRECT_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


# 诊断开关触发文件：存在即让 request_json 走 http.client 拆 connect/send/ttfb/body 四段计时打 stderr。
# 为何不直接 `FLOPS_HTTP_TIMING = True` 默认全局开：timed 路径（_request_json_timed）与 urllib 路径在
# 失败语义上不等价——urllib 把 URLError 兜成 RuntimeErrorResponse(502)，timed 路径对 conn.connect() 的
# OSError/socket.timeout 不做兜底，会把裸异常抛出 request_json，破坏「返回 JSON 或抛 RuntimeErrorResponse」
# 的调用契约。生产网络抖动会触发这条不happy路径，故不默认全开。改用文件门控：opt-in 但零配置零重启——
# 想开就 `touch /tmp/flops-http-timing`，Core 下一次请求即生效；删文件即关，回到零开销的 urllib 路径。
_HTTP_TIMING_TRIGGER_FILE = "/tmp/flops-http-timing"


def _http_timing_enabled() -> bool:
    """诊断开关：存在触发文件 _HTTP_TIMING_TRIGGER_FILE 时，request_json 走 http.client 拆分
    connect/send/ttfb/body 四段计时打到 stderr。文件不存在 → 走原 urllib 路径，零开销、零行为变化。
    （拆分 decision-post 的 1.1s 用：看是 TCP 建连、还是远端处理、还是收包慢。）"""
    return os.path.exists(_HTTP_TIMING_TRIGGER_FILE)


def _request_json_timed(
    *,
    method: str,
    url: str,
    data: Optional[bytes],
    headers: Dict[str, str],
    timeout: int,
) -> Any:
    """诊断专用：用 http.client 手动建连，拆出 TCP connect / 发送 / 首字节(TTFB) / 收包 四段耗时。
    语义与 urllib 路径对齐（同 method/headers/body，>=400 抛 RuntimeErrorResponse）。仅 timing 开关开时调用。"""
    parsed = urllib.parse.urlsplit(url)
    is_https = parsed.scheme == "https"
    host = parsed.hostname or ""
    port = parsed.port or (443 if is_https else 80)
    path = parsed.path or "/"
    if parsed.query:
        path += "?" + parsed.query
    conn_cls = http.client.HTTPSConnection if is_https else http.client.HTTPConnection
    # 对齐 urllib 默认头：urllib 经 OpenerDirector 自动注入 User-Agent / Accept-Encoding，并由 http.client
    # 处理连接。手搓的 http.client 路径默认啥也不带——某些代理/WAF 对「无 User-Agent」的请求会拖延/质询，
    # 导致 timed 路径的 GET 比 urllib 路径慢若干秒（POST 偶尔不受影响 → 误判为 Content-Type）。这里补齐这两个
    # 头（仅在调用方未显式设置时），让 timed 路径与 urllib 路径在线上行为一致，timing 开关只测速、不改语义。
    timed_headers = dict(headers)
    timed_headers.setdefault("User-Agent", f"Python-urllib/{sys.version_info.major}.{sys.version_info.minor}")
    timed_headers.setdefault("Accept-Encoding", "identity")
    headers = timed_headers
    t0 = time.perf_counter()
    conn = conn_cls(host, port, timeout=timeout)
    try:
        conn.connect()  # DNS + TCP(+TLS) 握手
        t_conn = time.perf_counter()
        conn.request(method, path, body=data, headers=headers)  # 发请求头+体
        t_send = time.perf_counter()
        resp = conn.getresponse()  # 阻塞到响应首字节：远端处理 + 网络回程(TTFB)
        t_ttfb = time.perf_counter()
        raw_bytes = resp.read()  # 收完整 body
        t_body = time.perf_counter()
        status = resp.status
    finally:
        try:
            conn.close()
        except Exception:
            pass
    _timing_line = (
        f"[http-timing] {method} {parsed.path} "
        f"connect={(t_conn - t0) * 1000:.1f}ms send={(t_send - t_conn) * 1000:.1f}ms "
        f"ttfb={(t_ttfb - t_send) * 1000:.1f}ms body={(t_body - t_ttfb) * 1000:.1f}ms "
        f"total={(t_body - t0) * 1000:.1f}ms status={status}"
    )
    print(_timing_line, file=sys.stderr)
    # 双保险：stderr 在 dev 模式下不保证 pipe 到终端，同时把这行 append 到 /tmp/getconv-perf.log
    # （与 runtime_service 的 [getconv-perf] 共用一文件），带 UTC 时间戳前缀。诊断完即删，勿 commit。
    try:
        with open("/tmp/getconv-perf.log", "a", encoding="utf-8") as _timing_f:
            _timing_f.write(f"{datetime.now(timezone.utc).isoformat()} {_timing_line}\n")
    except Exception:
        pass
    raw = raw_bytes.decode("utf-8")
    if status >= 400:
        detail = raw
        detail_obj = None
        try:
            parsed_body = json.loads(raw)
            if isinstance(parsed_body, dict):
                detail_obj = parsed_body
                detail = str(parsed_body.get("detail", raw))
        except json.JSONDecodeError:
            pass
        raise RuntimeErrorResponse(status, detail or "remote request failed", detail_obj=detail_obj)
    if not raw:
        return {}
    return json.loads(raw)


def request_json(
    *,
    method: str,
    base_url: str,
    path: str,
    payload: Optional[Dict[str, Any]] = None,
    token: Optional[str] = None,
    query: Optional[Dict[str, str]] = None,
    extra_headers: Optional[Dict[str, str]] = None,
    timeout: int = 90,
    response_headers: Optional[tuple[str, ...]] = None,
) -> Any:
    """Send a JSON request to the remote server; returns parsed JSON or raises RuntimeErrorResponse."""
    require_ready()
    url = base_url.rstrip("/") + path
    if query:
        url += "?" + urllib.parse.urlencode(query)
    data = None
    headers: Dict[str, str] = {}
    # Content-Type: application/json 只在「有 body」时发。
    # 坑：早先无条件带 Content-Type，导致无 body 的 GET（如 /meta 轮询）也声明 application/json 却没有
    # Content-Length——中间代理（flops 是纯 HTTP 走 nginx）见 JSON content-type 即等一个永不到来的请求体，
    # 直到上游 read-timeout(~2s) 才放行 → 实测 /meta GET TTFB 卡 2.2s，而带 body 的 POST(同 host)只要 73ms。
    # 修法：bodyless 请求不带 Content-Type；payload 存在才编码 body 并补该头。
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")
        headers["Content-Type"] = "application/json"
    if token:
        headers["Authorization"] = f"Bearer {token}"
    if extra_headers:
        headers.update(extra_headers)
    headers = origin_headers(headers)
    attempts = 2 if method.upper() == "GET" and data is None else 1
    for attempt in range(attempts):
        try:
            return _request_json_once(
                method=method, url=url, data=data, headers=headers, timeout=timeout,
                response_headers=response_headers,
            )
        except http.client.IncompleteRead as exc:
            if attempt + 1 == attempts:
                raise RuntimeErrorResponse(
                    502, f"Remote server response ended early: {exc}",
                ) from exc


def _request_json_once(
    *,
    method: str,
    url: str,
    data: Optional[bytes],
    headers: Dict[str, str],
    timeout: int,
    response_headers: Optional[tuple[str, ...]],
) -> Any:
    if _http_timing_enabled():
        # 诊断路径：拆 connect/send/ttfb/body 打 stderr。仅当触发文件 /tmp/flops-http-timing 存在时。
        return _request_json_timed(method=method, url=url, data=data, headers=headers, timeout=timeout)
    # 走 _DIRECT_OPENER（无代理），不要用 urllib.request.urlopen（默认 opener 会读 http_proxy 经本机代理转发，
    # 实测把每个 /meta GET 拖到 ~2s；见模块顶 _DIRECT_OPENER 注释）。
    request = urllib.request.Request(url=url, data=data, headers=headers, method=method)
    try:
        with _DIRECT_OPENER.open(request, timeout=timeout) as response:
            raw = response.read().decode("utf-8")
            result = {} if not raw else json.loads(raw)
            if response_headers and isinstance(result, dict):
                result["_response_headers"] = {
                    name: response.headers.get(name, "") for name in response_headers
                }
            return result
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8") if exc.fp else ""
        detail_obj = None
        try:
            parsed = json.loads(detail)
            if isinstance(parsed, dict):
                detail_obj = parsed
                detail = str(parsed.get("detail", detail))
        except json.JSONDecodeError:
            pass
        raise RuntimeErrorResponse(exc.code, detail or "remote request failed", detail_obj=detail_obj) from exc
    except urllib.error.URLError as exc:
        raise RuntimeErrorResponse(502, f"Cannot connect to remote server: {exc}") from exc


def request_multipart(
    *,
    base_url: str,
    path: str,
    file_bytes: bytes,
    file_field: str = "file",
    file_name: str = "upload.bin",
    content_type: Optional[str] = None,
    extra_fields: Optional[Dict[str, str]] = None,
    token: Optional[str] = None,
    extra_headers: Optional[Dict[str, str]] = None,
    timeout: int = 300,
) -> Any:
    """POST multipart/form-data 上传单个文件 + 可选额外字段；返回解析后的 JSON。
    自己拼 body 避免引入 requests 依赖，PyInstaller 打包更轻。
    """
    require_ready()
    url = base_url.rstrip("/") + path
    if content_type is None:
        content_type = mimetypes.guess_type(file_name)[0] or "application/octet-stream"

    boundary = "----flops-core-" + secrets.token_hex(16)
    crlf = b"\r\n"
    body = bytearray()
    if extra_fields:
        for k, v in extra_fields.items():
            body += f"--{boundary}".encode() + crlf
            body += f'Content-Disposition: form-data; name="{k}"'.encode() + crlf + crlf
            body += str(v).encode("utf-8") + crlf
    body += f"--{boundary}".encode() + crlf
    body += f'Content-Disposition: form-data; name="{file_field}"; filename="{file_name}"'.encode() + crlf
    body += f"Content-Type: {content_type}".encode() + crlf + crlf
    body += file_bytes + crlf
    body += f"--{boundary}--".encode() + crlf

    headers = {
        "Content-Type": f"multipart/form-data; boundary={boundary}",
        "Content-Length": str(len(body)),
    }
    if token:
        headers["Authorization"] = f"Bearer {token}"
    if extra_headers:
        headers.update(extra_headers)
    request = urllib.request.Request(url=url, data=bytes(body), headers=origin_headers(headers), method="POST")
    try:
        with _DIRECT_OPENER.open(request, timeout=timeout) as response:  # 无代理直连，见 _DIRECT_OPENER 注释
            raw = response.read().decode("utf-8")
            if not raw:
                return {}
            return json.loads(raw)
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8") if exc.fp else ""
        try:
            parsed = json.loads(detail)
            if isinstance(parsed, dict):
                detail = str(parsed.get("detail", detail))
        except json.JSONDecodeError:
            pass
        raise RuntimeErrorResponse(exc.code, detail or "multipart upload failed") from exc
    except urllib.error.URLError as exc:
        raise RuntimeErrorResponse(502, f"Cannot connect to remote server: {exc}") from exc

"""COS 下载不应受 urllib 自动发现的系统代理影响。"""

import io
import socket
import urllib.request
from pathlib import Path
from urllib.error import URLError
from unittest.mock import patch

from python_core.shared.service.runtime_service import RuntimeService


def test_cos_download_bypasses_unresolvable_system_proxy(tmp_path):
    url = "https://test.cos.ap-shanghai.myqcloud.com/original.png"
    body = b"original uploaded bytes"
    hosts = []

    def transport(_handler, request):
        hosts.append(request.host)
        if request.host == "unresolvable-proxy.invalid:8080":
            raise URLError(socket.gaierror(8, "nodename nor servname provided, or not known"))
        response = io.BytesIO(body)
        response.code = 200
        response.msg = "OK"
        response.info = lambda: response.headers
        response.headers = {"Content-Length": str(len(body))}
        response.geturl = lambda: url
        return response

    service = RuntimeService.__new__(RuntimeService)
    service._resolve_workspace_path = lambda _: tmp_path
    # 模拟 macOS 无代理环境变量但 System Configuration 返回代理；保留真实 urllib 路由。
    with patch("urllib.request.getproxies", return_value={"https": "http://unresolvable-proxy.invalid:8080"}), \
         patch("urllib.request.proxy_bypass", return_value=False), \
         patch.object(urllib.request.HTTPSHandler, "https_open", transport), \
         patch("urllib.request._opener", None):
        result = service.local_url_to_workspace_file({"url": url, "directory": "."})

    assert result["ok"], result
    assert hosts == ["test.cos.ap-shanghai.myqcloud.com"]
    assert result["url"] == url
    assert result["size_bytes"] == len(body)
    assert Path(result["path"]).read_bytes() == body


def test_cos_download_reports_direct_dns_failure(tmp_path):
    service = RuntimeService.__new__(RuntimeService)
    service._resolve_workspace_path = lambda _: tmp_path
    with patch.object(urllib.request.HTTPSHandler, "https_open", side_effect=URLError(socket.gaierror(8, "DNS failed"))):
        result = service.local_url_to_workspace_file({
            "url": "https://test.cos.ap-shanghai.myqcloud.com/original.png", "directory": ".",
        })
    assert not result["ok"]
    assert "DNS failed" in result["error"]
    assert not list(tmp_path.iterdir())

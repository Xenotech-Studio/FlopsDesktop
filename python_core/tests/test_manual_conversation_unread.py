"""Unit and real local HTTP route tests for Desktop python_core manual unread API proxy."""
from __future__ import annotations

import json
import threading
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

from python_core.client.remote import ClientRemote
from python_core.shared.config import RuntimeErrorResponse
from python_core.shared.service.runtime_service import RuntimeService
from python_core.shared.service.server import build_handler


class TestCoreManualUnread(unittest.TestCase):
    @patch("python_core.client.remote.request_json")
    def test_client_remote_posts_unread_flag(self, mock_request_json: MagicMock):
        mock_request_json.return_value = {"ok": True, "conversation_id": "conv 1", "unread": True}
        res = ClientRemote().set_conversation_unread(
            base_url="http://127.0.0.1:9994",
            access_token="tok_123",
            device_id="dev_1",
            conversation_id="conv 1",
            unread=True,
        )
        self.assertEqual(res["unread"], True)
        mock_request_json.assert_called_once()
        kwargs = mock_request_json.call_args.kwargs
        self.assertEqual(kwargs["method"], "POST")
        self.assertEqual(kwargs["base_url"], "http://127.0.0.1:9994")
        self.assertEqual(kwargs["path"], "/api/conversations/conv%201/unread")
        self.assertEqual(kwargs["payload"], {"unread": True})
        self.assertEqual(kwargs["token"], "tok_123")
        self.assertEqual(kwargs["extra_headers"], {"X-Flops-Device-Id": "dev_1"})

    def _make_service(self) -> RuntimeService:
        svc = RuntimeService.__new__(RuntimeService)
        svc._load_session_or_raise = MagicMock(
            return_value=SimpleNamespace(
                server_base_url="http://127.0.0.1:9994",
                access_token="tok_123",
                device_id="dev_1",
            )
        )
        svc.client_remote = MagicMock()
        svc.client_remote.set_conversation_unread.return_value = {
            "ok": True,
            "conversation_id": "conv_1",
            "unread": True,
        }
        return svc

    def test_set_conversation_unread_forwards_to_remote(self):
        svc = self._make_service()
        res = svc.set_conversation_unread({"conversation_id": "conv_1", "unread": True})
        self.assertEqual(res, {"ok": True, "conversation_id": "conv_1", "unread": True})
        svc.client_remote.set_conversation_unread.assert_called_once_with(
            base_url="http://127.0.0.1:9994",
            access_token="tok_123",
            device_id="dev_1",
            conversation_id="conv_1",
            unread=True,
        )

    def test_set_conversation_unread_validates_inputs(self):
        svc = self._make_service()
        with self.assertRaises(RuntimeErrorResponse) as cm1:
            svc.set_conversation_unread({"conversation_id": "", "unread": True})
        self.assertEqual(cm1.exception.status_code, 400)

        with self.assertRaises(RuntimeErrorResponse) as cm2:
            svc.set_conversation_unread({"conversation_id": "conv_1", "unread": "yes"})
        self.assertEqual(cm2.exception.status_code, 400)

    def test_real_http_handler_routes_unread_endpoint(self):
        svc = self._make_service()
        svc.client_remote.set_conversation_unread.return_value = {
            "ok": True,
            "conversation_id": "conv 1",
            "unread": True,
        }
        handler_cls = build_handler(svc)
        httpd = ThreadingHTTPServer(("127.0.0.1", 0), handler_cls)
        port = httpd.server_address[1]
        thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        thread.start()
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        try:
            req = urllib.request.Request(
                f"http://127.0.0.1:{port}/core/chat/conversations/conv%201/unread",
                data=json.dumps({"unread": True}).encode("utf-8"),
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            with opener.open(req, timeout=5) as resp:
                self.assertEqual(resp.status, 200)
                body = json.loads(resp.read().decode("utf-8"))
                self.assertEqual(body, {"ok": True, "conversation_id": "conv 1", "unread": True})

            svc.client_remote.set_conversation_unread.assert_called_once_with(
                base_url="http://127.0.0.1:9994",
                access_token="tok_123",
                device_id="dev_1",
                conversation_id="conv 1",
                unread=True,
            )

            bad_req = urllib.request.Request(
                f"http://127.0.0.1:{port}/core/chat/conversations/conv%201/unread",
                data=json.dumps({"unread": "invalid"}).encode("utf-8"),
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            with self.assertRaises(urllib.error.HTTPError) as cm:
                opener.open(bad_req, timeout=5)
            self.assertEqual(cm.exception.code, 400)
        finally:
            httpd.shutdown()
            httpd.server_close()
            thread.join(timeout=5)


if __name__ == "__main__":
    unittest.main()

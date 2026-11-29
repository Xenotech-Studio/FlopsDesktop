"""Test the Desktop status path against a real isolated loopback server."""

import http.client
import json
import threading
import time
from http.server import ThreadingHTTPServer
from unittest.mock import Mock, patch

from python_core.shared.service.runtime_service import RuntimeService
from python_core.shared.service.server import build_handler
from python_core.shared.storage.storage import AppConfigStore, SessionStore


def test_runtime_status_does_not_wait_for_capability_probe(tmp_path):
    service = RuntimeService(
        SessionStore(tmp_path / "session.json"), AppConfigStore(tmp_path / "config.json")
    )
    entered = threading.Event()
    release = threading.Event()

    def slow_capabilities():
        entered.set()
        assert release.wait(5)
        return ["test-capability"]

    probe = Mock(side_effect=slow_capabilities)
    with (
        patch.object(service, "_base_executor_capabilities", probe),
        patch("python_core.shared.service.runtime_service.get_bg_task_registry") as registry,
        ThreadingHTTPServer(("127.0.0.1", 0), build_handler(service)) as server,
    ):
        registry.return_value.list_tasks.return_value = []
        worker = threading.Thread(target=server.serve_forever, daemon=True)
        worker.start()

        def request(path):
            connection = http.client.HTTPConnection(*server.server_address, timeout=2)
            try:
                connection.request("GET", path)
                response = connection.getresponse()
                assert response.status == 200
                return json.loads(response.read())
            finally:
                connection.close()

        status_path = "/core/runtime/info?capabilities=background"
        try:
            assert "executor_capabilities" not in request(status_path)
            assert entered.wait(2)
            assert request("/health")["ok"] is True
            service._update_executor_connection_state({"connection_state": "reconnecting"})
            info = request(status_path)
            assert info["runtime_up"] is True
            assert info["executor"]["connection_state"] == "reconnecting"
            assert "executor_capabilities" not in info
            assert probe.call_count == 1
            release.set()
            deadline = time.monotonic() + 2
            while "executor_capabilities_checked_at" not in info and time.monotonic() < deadline:
                info = request(status_path)
                time.sleep(0.01)
            assert info["executor_capabilities"] == ["test-capability"]
            assert info["executor_capabilities_checked_at"] > 0
            assert probe.call_count == 1
        finally:
            release.set()
            server.shutdown()
            worker.join()

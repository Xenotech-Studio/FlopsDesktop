"""Remote Flops API used when core acts as executor (register, heartbeat, task result)."""

from __future__ import annotations

from typing import Any, Dict, List, Optional

from ..shared.http import request_json


class ExecutorRemote:
    """HTTP client for remote Flops server: executor registration, heartbeat, task pull/result."""

    def register_executor(
        self,
        *,
        base_url: str,
        access_token: str,
        user_id: str,
        device_id: str,
        device_name: str,
        workspace_root: str,
        capabilities: List[str],
    ) -> Dict[str, Any]:
        return request_json(
            method="POST",
            base_url=base_url,
            path="/api/local_executor/register",
            token=access_token,
            payload={
                "user_id": user_id,
                "device_id": device_id,
                "device_name": device_name,
                "workspace_root": workspace_root,
                "capabilities": capabilities,
            },
            extra_headers={"X-Flops-Device-Id": device_id},
        )

    def heartbeat_executor(
        self,
        *,
        base_url: str,
        access_token: str,
        user_id: str,
        device_id: str,
        capabilities: Optional[List[str]] = None,
    ) -> Dict[str, Any]:
        payload: Dict[str, Any] = {"user_id": user_id, "device_id": device_id}
        if isinstance(capabilities, list):
            payload["capabilities"] = capabilities
        return request_json(
            method="POST",
            base_url=base_url,
            path="/api/local_executor/heartbeat",
            token=access_token,
            payload=payload,
            extra_headers={"X-Flops-Device-Id": device_id},
        )

    def offline_executor(
        self, *, base_url: str, access_token: str, user_id: str, device_id: str
    ) -> Dict[str, Any]:
        return request_json(
            method="POST",
            base_url=base_url,
            path="/api/local_executor/offline",
            token=access_token,
            payload={"user_id": user_id, "device_id": device_id},
            extra_headers={"X-Flops-Device-Id": device_id},
        )

    def pull_executor_task(
        self, *, base_url: str, access_token: str, user_id: str, device_id: str
    ) -> Dict[str, Any]:
        return request_json(
            method="POST",
            base_url=base_url,
            path="/api/local_executor/pull_task",
            token=access_token,
            payload={"user_id": user_id, "device_id": device_id},
            extra_headers={"X-Flops-Device-Id": device_id},
            timeout=20,
        )

    def submit_executor_task_result(
        self,
        *,
        base_url: str,
        access_token: str,
        user_id: str,
        device_id: str,
        task_id: str,
        status: str,
        result: Optional[Dict[str, Any]] = None,
        error: Optional[str] = None,
    ) -> Dict[str, Any]:
        payload: Dict[str, Any] = {
            "user_id": user_id,
            "device_id": device_id,
            "task_id": task_id,
            "status": status,
        }
        if status == "completed":
            payload["result"] = result
        else:
            payload["error"] = error or "Local task failed"
        return request_json(
            method="POST",
            base_url=base_url,
            path="/api/local_executor/task_result",
            token=access_token,
            payload=payload,
            extra_headers={"X-Flops-Device-Id": device_id},
        )

    def post_task_stream_chunk(
        self,
        *,
        base_url: str,
        access_token: str,
        user_id: str,
        device_id: str,
        task_id: str,
        chunk: str,
    ) -> Dict[str, Any]:
        return request_json(
            method="POST",
            base_url=base_url,
            path="/api/local_executor/task_stream",
            token=access_token,
            payload={"user_id": user_id, "device_id": device_id, "task_id": task_id, "chunk": chunk},
            extra_headers={"X-Flops-Device-Id": device_id},
            timeout=10,
        )

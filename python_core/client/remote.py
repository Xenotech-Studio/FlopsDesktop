"""Remote Flops API used when core acts as client (auth, chat, models, flowdoc)."""

from __future__ import annotations

from ..shared.device_attribution import origin_headers

import json
import socket
import urllib.error
import urllib.parse
import urllib.request
from ..shared.network_policy import open_business
from typing import Any, Dict, Generator, List, Optional

from ..shared.config import RuntimeErrorResponse
from ..shared.http import request_json, request_multipart
from ..shared.json_util import parse_json_line

VALID_DESKTOP_PLATFORMS = ("win32", "darwin-arm64", "darwin-x64")


def normalize_desktop_platform(raw: Optional[str]) -> Optional[str]:
    """Strictly validate desktop release platform (`win32` | `darwin-arm64` | `darwin-x64`).

    Non-desktop clients omit this value (returning None); legacy/unknown values
    such as ``darwin`` or ``linux`` are rejected fail-closed so the server never
    receives an ambiguous platform declaration.
    """
    if not isinstance(raw, str):
        return None
    text = raw.strip()
    return text if text in VALID_DESKTOP_PLATFORMS else None


class ClientRemote:
    """HTTP client for remote Flops server: login, conversations, chat stream, models, flowdoc."""

    def login(
        self,
        *,
        base_url: str,
        user_id: str,
        password: str,
        device_name: str,
        device_id: str,
    ) -> Dict[str, Any]:
        # SRP-6a：明文密码不出本进程；服务端只见挑战 + proof。
        # 见 ./srp_client.py + backend/user_system/srp_apis.py。
        from .srp_client import srp_login  # 延迟 import，避免常规请求路径强依赖 srptools/argon2
        return srp_login(
            base_url=base_url,
            user_id=user_id,
            password=password,
            device_name=device_name,
            device_id=device_id,
        )

    def validate(self, *, base_url: str, user_id: str, access_token: str) -> Dict[str, Any]:
        return request_json(
            method="GET",
            base_url=base_url,
            path="/api/validate_login",
            query={"user_id": user_id, "access_token": access_token},
        )

    # ---------- 用户信息 / 资料 / 头像 ----------

    def get_user(self, *, base_url: str, user_id: str, access_token: Optional[str], device_id: str) -> Dict[str, Any]:
        query: Dict[str, str] = {}
        if access_token:
            query["access_token"] = access_token
        return request_json(
            method="GET",
            base_url=base_url,
            path=f"/api/user/{urllib.parse.quote(user_id, safe='')}",
            query=query or None,
            extra_headers={"X-Flops-Device-Id": device_id},
        )

    def update_user(self, *, base_url: str, user_data: Dict[str, Any], device_id: str) -> Dict[str, Any]:
        return request_json(
            method="POST",
            base_url=base_url,
            path="/api/user",
            payload=user_data,
            extra_headers={"X-Flops-Device-Id": device_id},
        )

    def upload_avatar(
        self, *, base_url: str, file_bytes: bytes, filename: str,
        content_type: str, access_token: str, device_id: str,
    ) -> Dict[str, Any]:
        return request_multipart(
            base_url=base_url,
            path="/api/upload_avatar",
            file_bytes=file_bytes,
            file_field="file",
            file_name=filename,
            content_type=content_type,
            token=access_token,
            extra_headers={"X-Flops-Device-Id": device_id},
        )

    # ---------- 改密 / 会话管理 ----------

    def change_password(
        self, *, base_url: str, access_token: str, user_id: str,
        old_password: str, new_password: str, device_id: str,
        current_k_user_base64: Optional[str] = None,
    ) -> Dict[str, Any]:
        # 内嵌 SRP+envelope+K_user 重封实现见 ./srp_client.py
        from .srp_client import srp_change_password
        return srp_change_password(
            base_url=base_url, access_token=access_token, user_id=user_id,
            old_password=old_password, new_password=new_password, device_id=device_id,
            current_k_user_base64=current_k_user_base64,
        )

    def list_sessions(self, *, base_url: str, access_token: str, device_id: str) -> Dict[str, Any]:
        return request_json(
            method="GET",
            base_url=base_url,
            path="/api/my_sessions",
            token=access_token,
            extra_headers={"X-Flops-Device-Id": device_id},
        )

    def revoke_session(
        self, *, base_url: str, user_id: str, target_access_token: str, device_id: str,
    ) -> Dict[str, Any]:
        # /api/logout 接受 {id, access_token} —— access_token 是要作废的 token，不是当前调用方
        return request_json(
            method="POST",
            base_url=base_url,
            path="/api/logout",
            payload={"id": user_id, "access_token": target_access_token},
            extra_headers={"X-Flops-Device-Id": device_id},
        )

    def logout_all_devices(
        self, *, base_url: str, user_id: str, current_access_token: str, device_id: str,
    ) -> Dict[str, Any]:
        return request_json(
            method="POST",
            base_url=base_url,
            path="/api/logout_all_devices",
            payload={"id": user_id, "access_token": current_access_token},
            extra_headers={"X-Flops-Device-Id": device_id},
        )

    def create_manual_token(
        self, *, base_url: str, access_token: str, device_name: str,
        ttl_seconds: Optional[int], device_id: str,
    ) -> Dict[str, Any]:
        return request_json(
            method="POST",
            base_url=base_url,
            path="/api/manual_token",
            token=access_token,
            payload={"device_name": device_name, "ttl_seconds": ttl_seconds},
            extra_headers={"X-Flops-Device-Id": device_id},
        )

    def create_conversation(
        self,
        *,
        base_url: str,
        access_token: str,
        device_id: str,
        bound_agent_id: Optional[str] = None,
        encrypted: bool = False,
        k_conv_blob: Optional[str] = None,
    ) -> Dict[str, Any]:
        payload: Dict[str, Any] = {}
        if bound_agent_id is not None:
            aid = str(bound_agent_id).strip()
            if aid:
                payload["bound_agent_id"] = aid
        if encrypted:
            if not k_conv_blob:
                from ..shared.config import RuntimeErrorResponse
                raise RuntimeErrorResponse(400, "encrypted=True requires k_conv_blob")
            payload["encrypted"] = True
            payload["k_conv_blob"] = k_conv_blob
        return request_json(
            method="POST",
            base_url=base_url,
            path="/api/conversations",
            token=access_token,
            payload=payload,
            extra_headers={"X-Flops-Device-Id": device_id},
        )

    def continue_conversation(
        self, *, base_url: str, access_token: str, device_id: str, conversation_id: str, body: Dict[str, Any]
    ) -> Dict[str, Any]:
        # 从已存在对话整段 fork 出新对话（续聊）。加密对话 body 带 k_parent_wire/k_child_wire/
        # k_child_blob/wrapped_parent_kconv/new_title_ciphertext(+source_title_ciphertext)；明文带 new_title。
        return request_json(
            method="POST",
            base_url=base_url,
            path=f"/api/conversations/{conversation_id}/continue",
            token=access_token,
            payload=dict(body or {}),
            extra_headers={"X-Flops-Device-Id": device_id},
        )

    def get_agent_ids(self, *, base_url: str, access_token: str, device_id: str) -> List[str]:
        r = request_json(
            method="GET",
            base_url=base_url,
            path="/api/agentf/agent-ids",
            token=access_token,
            extra_headers={"X-Flops-Device-Id": device_id},
        )
        if isinstance(r, dict):
            raw = r.get("agent_ids")
            if isinstance(raw, list):
                return [str(x).strip() for x in raw if str(x).strip()]
        return []

    def preview_fork_context_usage(
        self, *, base_url: str, access_token: str, device_id: str, conversation_id: str,
        k_conv_bytes: Optional[bytes] = None, k_agent_bytes: Optional[bytes] = None,
    ) -> Dict[str, Any]:
        """Read-only telemetry; keys are wrapped locally, never sent to the renderer."""
        body: Dict[str, Any] = {}
        if k_conv_bytes is not None or k_agent_bytes is not None:
            from .srp_client import fetch_transport_pubkey, wrap_kagent_for_wire, wrap_kconv_for_wire
            pem = fetch_transport_pubkey(base_url, device_id)
            if k_conv_bytes is not None:
                body["k_conv_wire"] = wrap_kconv_for_wire(k_conv_bytes, pem)
            if k_agent_bytes is not None:
                body["k_agent_wire"] = wrap_kagent_for_wire(k_agent_bytes, pem)
        return request_json(
            method="POST", base_url=base_url,
            path=f"/api/conversations/{urllib.parse.quote(conversation_id, safe='')}/context-usage",
            token=access_token, payload=body, extra_headers={"X-Flops-Device-Id": device_id},
        )

    def advance_protected_wait(
        self, *, base_url: str, access_token: str, device_id: str, conversation_id: str,
        wait_id: str, phase: str, agent_id: str, origin: str, binding_id: str, receipt_key: Optional[bytes],
        notification_digest: Optional[str] = None, agent_key: Optional[bytes] = None,
    ) -> Dict[str, Any]:
        from .srp_client import fetch_transport_pubkey, wrap_kagent_for_wire

        payload: Dict[str, Any] = {"origin": origin, "agent_id": agent_id, "binding_id": binding_id}
        if notification_digest is not None:
            payload["notification_digest"] = notification_digest
        if receipt_key is not None:
            pem = fetch_transport_pubkey(base_url, device_id)
            payload["receipt_key_wire"] = wrap_kagent_for_wire(receipt_key, pem)
            if agent_key is not None:
                payload["k_agent_wire"] = wrap_kagent_for_wire(agent_key, pem)
        cid = urllib.parse.quote(conversation_id, safe="")
        wid = urllib.parse.quote(wait_id, safe="")
        return request_json(
            method="POST", base_url=base_url,
            path=f"/api/conversations/{cid}/protected-wait/{wid}/{phase}",
            token=access_token, extra_headers={"X-Flops-Device-Id": device_id},
            payload=payload,
        )

    def trigger_background_wake(
        self,
        *,
        base_url: str,
        access_token: str,
        device_id: str,
        conversation_id: str,
        k_conv_bytes: Optional[bytes] = None,
        k_agent_bytes: Optional[bytes] = None,
        timeout: int = 15,
    ) -> bool:
        """Start a standard background_trigger run for queued keyless events via chat_v2."""
        from .srp_client import fetch_transport_pubkey, wrap_kagent_for_wire, wrap_kconv_for_wire

        body: Dict[str, Any] = {"background_trigger": True, "device_id": device_id}
        if k_conv_bytes is not None or k_agent_bytes is not None:
            pem = fetch_transport_pubkey(base_url, device_id)
            if k_conv_bytes is not None:
                body["k_conv_wire"] = wrap_kconv_for_wire(k_conv_bytes, pem)
            if k_agent_bytes is not None:
                body["k_agent_wire"] = wrap_kagent_for_wire(k_agent_bytes, pem)
        url = base_url.rstrip("/") + f"/api/conversations/{urllib.parse.quote(conversation_id, safe='')}/chat_v2"
        req = urllib.request.Request(
            url=url,
            data=json.dumps(body).encode("utf-8"),
            headers=origin_headers({
                "Content-Type": "application/json",
                "Accept": "text/event-stream",
                "Authorization": f"Bearer {access_token}",
                "X-Flops-Device-Id": device_id,
            }),
            method="POST",
        )
        try:
            with open_business(req, timeout=timeout) as response:
                return 200 <= getattr(response, "status", 200) < 300
        except urllib.error.HTTPError as exc:
            if exc.code == 409:
                return False
            raise

    def get_agent_profile_remote(
        self, *, base_url: str, access_token: str, device_id: str, agent_id: str
    ) -> Dict[str, Any]:
        return request_json(
            method="GET",
            base_url=base_url,
            path="/api/agent/profile",
            token=access_token,
            query={"agent_id": agent_id},
            extra_headers={"X-Flops-Device-Id": device_id},
        )

    def get_conversations(self, *, base_url: str, access_token: str, device_id: str) -> List[Dict[str, Any]]:
        return request_json(
            method="GET",
            base_url=base_url,
            path="/api/conversations",
            token=access_token,
            extra_headers={"X-Flops-Device-Id": device_id},
        )

    def get_conversation(
        self,
        *,
        base_url: str,
        access_token: str,
        device_id: str,
        conversation_id: str,
        messages_limit: Optional[int] = None,
        mark_read: bool = True,
        timeout: Optional[float] = None,
    ) -> Dict[str, Any]:
        query: Dict[str, str] = {}
        if messages_limit is not None:
            try:
                ml = int(messages_limit)
                if ml > 0:
                    query["messages_limit"] = str(ml)
            except (TypeError, ValueError):
                pass
        # 仅在显式 False 时带参（后台/非前台聚焦加载不清未读）；默认 True 不带参，保持后端旧语义。
        if not mark_read:
            query["mark_read"] = "false"
        effective_timeout = 30.0
        if timeout is not None:
            try:
                parsed_timeout = float(timeout)
                if parsed_timeout > 0:
                    effective_timeout = max(1.0, min(parsed_timeout, 60.0))
            except (TypeError, ValueError):
                pass
        # 不在 Core HTTP 层对 get_conversation 做隐式重试：
        #  - mark_read=True 会清未读（具副作用），严禁隐式重放；
        #  - mark_read=False 的首屏/切换重试统一由上层按有界预算控制，避免 3×2=6 倍放大。
        return request_json(
            method="GET",
            base_url=base_url,
            path=f"/api/conversations/{conversation_id}",
            token=access_token,
            query=query or None,
            extra_headers={"X-Flops-Device-Id": device_id},
            timeout=effective_timeout,
            retry_incomplete_read=False,
        )

    def get_conversation_meta(
        self,
        *,
        base_url: str,
        access_token: str,
        device_id: str,
        conversation_id: str,
    ) -> Dict[str, Any]:
        """只读 conv 顶层 meta（encrypted / k_conv_blob / agent_profile / bound_agent_id /
        active_chat_v2_run_id 等），不含 messages。给 crypto-meta 预热与 resume 轮询用，
        避免 get_conversation 全量拉取。"""
        return request_json(
            method="GET",
            base_url=base_url,
            path=f"/api/conversations/{conversation_id}/meta",
            token=access_token,
            extra_headers={"X-Flops-Device-Id": device_id},
        )

    def get_conversation_titles_request_targets(
        self,
        *,
        base_url: str,
        access_token: str,
        device_id: str,
        conversation_id: str,
        request_id: str,
    ) -> Dict[str, Any]:
        """批量标题授权一次性下发：取回本请求全部隐藏对话 {id,title_ciphertext,k_conv_blob,k_conv_parent}，
        本地用 K_user 批量解密，替代逐条 get_conversation_meta（50 条 50~100 次往返 → 1 次）。"""
        return request_json(
            method="GET",
            base_url=base_url,
            path=f"/api/conversations/{conversation_id}/access/titles_request_targets?request_id={request_id}",
            token=access_token,
            extra_headers={"X-Flops-Device-Id": device_id},
        )

    def get_conversation_messages_before(
        self,
        *,
        base_url: str,
        access_token: str,
        device_id: str,
        conversation_id: str,
        before_index: int,
        limit: int,
    ) -> Dict[str, Any]:
        return request_json(
            method="GET",
            base_url=base_url,
            path=f"/api/conversations/{conversation_id}/messages/before",
            token=access_token,
            query={"before_index": str(before_index), "limit": str(limit)},
            extra_headers={"X-Flops-Device-Id": device_id},
        )

    def delete_conversation(
        self, *, base_url: str, access_token: str, device_id: str, conversation_id: str
    ) -> Dict[str, Any]:
        return request_json(
            method="DELETE",
            base_url=base_url,
            path=f"/api/conversations/{conversation_id}",
            token=access_token,
            extra_headers={"X-Flops-Device-Id": device_id},
        )

    def set_conversation_agent(
        self, *, base_url: str, access_token: str, device_id: str,
        conversation_id: str, bound_agent_id: str,
    ) -> Dict[str, Any]:
        return request_json(
            method="POST", base_url=base_url,
            path=f"/api/conversations/{conversation_id}/agent",
            token=access_token, payload={"bound_agent_id": bound_agent_id},
            extra_headers={"X-Flops-Device-Id": device_id},
        )

    def set_conversation_title(
        self, *, base_url: str, access_token: str, device_id: str, conversation_id: str,
        title: str, k_conv_bytes: Optional[bytes] = None,
    ) -> Dict[str, Any]:
        """用户手动改对话标题。加密对话：用 transport.pub 包 K_conv 成 k_conv_wire 附 body，
        server 用它解 K_conv 把新明文 title 重加密落盘（明文不出本机，同 enqueue_send_queue 范式）。"""
        body: Dict[str, Any] = {"title": title}
        if k_conv_bytes is not None:
            from .srp_client import fetch_transport_pubkey, wrap_kconv_for_wire
            pem = fetch_transport_pubkey(base_url, device_id)
            body["k_conv_wire"] = wrap_kconv_for_wire(k_conv_bytes, pem)
        return request_json(
            method="POST",
            base_url=base_url,
            path=f"/api/conversations/{conversation_id}/title",
            token=access_token,
            payload=body,
            extra_headers={"X-Flops-Device-Id": device_id},
        )

    def set_conversation_unread(
        self,
        *,
        base_url: str,
        access_token: str,
        device_id: str,
        conversation_id: str,
        unread: bool,
    ) -> Dict[str, Any]:
        """显式设置会话未读状态：POST /api/conversations/{id}/unread。"""
        return request_json(
            method="POST",
            base_url=base_url,
            path=f"/api/conversations/{urllib.parse.quote(conversation_id, safe='')}/unread",
            token=access_token,
            payload={"unread": bool(unread)},
            extra_headers={"X-Flops-Device-Id": device_id},
        )

    def compact_conversation(
        self,
        *,
        base_url: str,
        access_token: str,
        device_id: str,
        conversation_id: str,
        k_conv_bytes: Optional[bytes] = None,
        k_agent_bytes: Optional[bytes] = None,
        mode: str = "",
        client_request_id: str = "",
    ) -> Dict[str, Any]:
        """手动立即触发当前对话的上下文压缩。加密对话/Agent 用 transport.pub 包装临时 wire。"""
        body: Dict[str, Any] = {}
        if mode:
            body["mode"] = mode
        if client_request_id:
            body["client_request_id"] = client_request_id
        if k_conv_bytes is not None or k_agent_bytes is not None:
            from .srp_client import fetch_transport_pubkey, wrap_kagent_for_wire, wrap_kconv_for_wire
            pem = fetch_transport_pubkey(base_url, device_id)
            if k_conv_bytes is not None:
                body["k_conv_wire"] = wrap_kconv_for_wire(k_conv_bytes, pem)
            if k_agent_bytes is not None:
                body["k_agent_wire"] = wrap_kagent_for_wire(k_agent_bytes, pem)
        encoded_cid = urllib.parse.quote(conversation_id, safe="")
        return request_json(
            method="POST",
            base_url=base_url,
            path=f"/api/conversations/{encoded_cid}/compact",
            token=access_token,
            payload=body,
            extra_headers={"X-Flops-Device-Id": device_id},
            timeout=120,
        )

    def get_compaction_status(
        self,
        *,
        base_url: str,
        access_token: str,
        device_id: str,
        conversation_id: str,
        request_id: str = "",
    ) -> Dict[str, Any]:
        """Read the content-free current/latest manual-compaction state."""
        encoded_cid = urllib.parse.quote(conversation_id, safe="")
        return request_json(
            method="GET",
            base_url=base_url,
            path=f"/api/conversations/{encoded_cid}/compact",
            token=access_token,
            query={"request_id": request_id} if request_id else None,
            extra_headers={"X-Flops-Device-Id": device_id},
            response_headers=("X-Flops-Compaction-Modes", "X-Flops-Compaction-Request-Status"),
        )

    def enqueue_send_queue(
        self,
        *,
        base_url: str,
        access_token: str,
        device_id: str,
        conversation_id: str,
        message: Any,
        drain_only: bool = False,
        client_msg_id: str = "",
        thinking_strength: Any = None,
        speed_preference: Any = None,
        direct_input: bool = False,
        k_agent_bytes: Optional[bytes] = None,
        flops_refs: Optional[Any] = None,
        flops_ref_keys: Optional[Dict[str, bytes]] = None,
        direct_subagent: Optional[Dict[str, Any]] = None,
        slash_skill: Optional[Dict[str, Any]] = None,
        k_conv_bytes: Optional[bytes] = None,
    ) -> Dict[str, Any]:
        """P2 待发队列入队（agent 在跑时用户发的消息）。加密对话：用 transport.pub 包 K_conv
        成 k_conv_wire 附 body，server 用它解 K_conv 把 content 加密落盘（明文不出本机）。"""
        body: Dict[str, Any] = {"message": message, "device_id": device_id}
        if thinking_strength:
            body["thinking_strength"] = thinking_strength
        if speed_preference in ("fast", "ultrafast"):
            body["speed_preference"] = speed_preference
        if direct_input:
            body["_direct_input"] = True
        if client_msg_id:
            body["client_msg_id"] = client_msg_id
        if drain_only:
            body["drain_only"] = True
        if flops_refs is not None and isinstance(flops_refs, list) and len(flops_refs) > 0:
            body["flops_refs"] = flops_refs
        if isinstance(direct_subagent, dict) and direct_subagent:
            body["direct_subagent"] = direct_subagent
        if isinstance(slash_skill, dict) and slash_skill:
            body["slash_skill"] = slash_skill
        if flops_ref_keys and k_conv_bytes is None:
            raise RuntimeErrorResponse(400, "加密对话只能引用到加密对话，请新建或切换到加密对话")
        if k_conv_bytes is not None:
            from .srp_client import fetch_transport_pubkey, wrap_kconv_for_wire
            pem = fetch_transport_pubkey(base_url, device_id)
            body["k_conv_wire"] = wrap_kconv_for_wire(k_conv_bytes, pem)
            if flops_ref_keys:
                body["flops_ref_credentials"] = [
                    {"conversation_id": cid, "target_k_conv_wire": wrap_kconv_for_wire(key, pem)}
                    for cid, key in flops_ref_keys.items()
                ]
        if k_agent_bytes is not None:
            from .srp_client import fetch_transport_pubkey, wrap_kconv_for_wire
            body["k_agent_wire"] = wrap_kconv_for_wire(k_agent_bytes, fetch_transport_pubkey(base_url, device_id))
        return request_json(
            method="POST",
            base_url=base_url,
            path=f"/api/conversations/{conversation_id}/send_queue",
            token=access_token,
            payload=body,
            extra_headers={"X-Flops-Device-Id": device_id},
        )

    def resolve_conversation_ref(
        self, *, base_url: str, access_token: str, device_id: str,
        conversation_id: str, ref: Dict[str, Any], k_conv_bytes: Optional[bytes] = None,
    ) -> Dict[str, Any]:
        body: Dict[str, Any] = {"ref": ref}
        if k_conv_bytes is not None:
            from .srp_client import fetch_transport_pubkey, wrap_kconv_for_wire
            body["k_conv_wire"] = wrap_kconv_for_wire(k_conv_bytes, fetch_transport_pubkey(base_url, device_id))
        return request_json(
            method="POST", base_url=base_url,
            path=f"/api/conversations/{conversation_id}/refs/resolve", token=access_token,
            payload=body, extra_headers={"X-Flops-Device-Id": device_id},
        )

    def get_send_queue(
        self, *, base_url: str, access_token: str, device_id: str, conversation_id: str
    ) -> Dict[str, Any]:
        return request_json(
            method="GET",
            base_url=base_url,
            path=f"/api/conversations/{conversation_id}/send_queue",
            token=access_token,
            extra_headers={"X-Flops-Device-Id": device_id},
        )

    def get_input_receipt(self, *, base_url: str, access_token: str, device_id: str,
                          conversation_id: str, item_id: str) -> Dict[str, Any]:
        return request_json(method="GET", base_url=base_url,
            path=f"/api/conversations/{conversation_id}/inbound/{item_id}",
            token=access_token, extra_headers={"X-Flops-Device-Id": device_id})

    def delete_send_queue_item(
        self, *, base_url: str, access_token: str, device_id: str, conversation_id: str, item_id: str
    ) -> Dict[str, Any]:
        return request_json(
            method="POST",
            base_url=base_url,
            path=f"/api/conversations/{conversation_id}/send_queue/{item_id}/cancel",
            token=access_token,
            extra_headers={"X-Flops-Device-Id": device_id},
        )

    def inject_send_queue_item(
        self, *, base_url: str, access_token: str, device_id: str, conversation_id: str, item_id: str
    ) -> Dict[str, Any]:
        """立刻穿插：把该待发项移出队列 → 进穿插队列，活跃 run 边界 drain 喂进当前 run。
        content 已在入队时加密落盘，inject 无需再带 k_conv_wire。"""
        return request_json(
            method="POST",
            base_url=base_url,
            path=f"/api/conversations/{conversation_id}/send_queue/{item_id}/inject",
            token=access_token,
            payload={},
            extra_headers={"X-Flops-Device-Id": device_id},
        )

    def uninject_send_queue_item(
        self, *, base_url: str, access_token: str, device_id: str, conversation_id: str, item_id: str
    ) -> Dict[str, Any]:
        """收回待发：仅在服务端原子确认尚未被 agent 消费时，将穿插条目退回待发队列。"""
        return request_json(
            method="POST",
            base_url=base_url,
            path=f"/api/conversations/{conversation_id}/send_queue/{item_id}/uninject",
            token=access_token,
            payload={},
            extra_headers={"X-Flops-Device-Id": device_id},
        )

    def patch_cowriter_layout(
        self,
        *,
        base_url: str,
        access_token: str,
        device_id: str,
        conversation_id: str,
        body: Dict[str, Any],
    ) -> Dict[str, Any]:
        return request_json(
            method="POST",
            base_url=base_url,
            path=f"/api/conversations/{conversation_id}/cowriter_layout",
            token=access_token,
            payload=body,
            extra_headers={"X-Flops-Device-Id": device_id},
        )

    def set_conversation_flowtask_project(
        self,
        *,
        base_url: str,
        access_token: str,
        device_id: str,
        conversation_id: str,
        flowtask_project_id: Optional[str],
    ) -> Dict[str, Any]:
        """改绑 / 解绑此对话的 FlowTask 项目（Coplanner 项目选择器）。
        flowtask_project_id 为 None / 空串即解绑。"""
        return request_json(
            method="POST",
            base_url=base_url,
            path=f"/api/conversations/{conversation_id}/flowtask_project",
            token=access_token,
            payload={"flowtask_project_id": flowtask_project_id},
            extra_headers={"X-Flops-Device-Id": device_id},
        )

    def executor_subagent_view(
        self,
        *,
        base_url: str,
        access_token: str,
        device_id: str,
        conversation_id: str,
        session_id: str,
        agent_type: str,
        target_device_id: Optional[str] = None,
        cwd: Optional[str] = None,
        metadata_only: bool = False,
    ) -> Dict[str, Any]:
        """查看 claude / cursor 型 CLI 子对话内容：这些 session 活在执行端设备上，server 经
        websocket 把 get_session 派发到执行端。走远端 server 的 executor_subagent_view 端点，
        透传 {session_id, agent_type, device_id, cwd} 返回 {ok, agent_blocks, ...}。"""
        body: Dict[str, Any] = {"session_id": session_id, "agent_type": agent_type}
        if target_device_id:
            body["device_id"] = target_device_id
        if cwd:
            body["cwd"] = cwd
        return request_json(
            method="POST",
            base_url=base_url,
            path=f"/api/conversations/{conversation_id}/" + ("executor_subagent_metadata" if metadata_only else "executor_subagent_view"),
            token=access_token,
            payload=body,
            extra_headers={"X-Flops-Device-Id": device_id},
        )

    def upload_flowdoc_snapshot(
        self,
        *,
        base_url: str,
        access_token: str,
        doc_id: str,
        snapshot_bytes: bytes,
        device_id: str = "",
    ) -> Dict[str, Any]:
        url = base_url.rstrip("/") + f"/api/flowdoc/doc/{doc_id}/snapshot"
        headers = {
            "Content-Type": "application/octet-stream",
            "Authorization": f"Bearer {access_token}",
        }
        if device_id:
            headers["X-Flops-Device-Id"] = device_id
        request = urllib.request.Request(url=url, data=snapshot_bytes, headers=origin_headers(headers), method="POST")
        try:
            with open_business(request, timeout=30) as response:
                raw = response.read().decode("utf-8")
                if not raw:
                    return {"ok": True}
                return json.loads(raw)
        except urllib.error.HTTPError as exc:
            detail = exc.read().decode("utf-8") if exc.fp else ""
            try:
                parsed = json.loads(detail)
                if isinstance(parsed, dict):
                    detail = str(parsed.get("detail", parsed.get("error", detail)))
            except json.JSONDecodeError:
                pass
            raise RuntimeErrorResponse(exc.code, detail or "remote request failed") from exc
        except urllib.error.URLError as exc:
            raise RuntimeErrorResponse(502, f"Cannot connect to remote server: {exc}") from exc

    def get_flowdoc_tree_item(
        self,
        *,
        base_url: str,
        access_token: str,
        device_id: str,
        doc_id: str,
        conversation_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Fetch FlowDoc tree item meta via Flops GET /api/flowdoc/tree/item/{id}."""
        did = str(doc_id or "").strip()
        query: Optional[Dict[str, str]] = None
        cid = str(conversation_id or "").strip()
        if cid:
            query = {"conversation_id": cid}
        return request_json(
            method="GET",
            base_url=base_url,
            path=f"/api/flowdoc/tree/item/{urllib.parse.quote(did, safe='')}",
            query=query,
            token=access_token,
            extra_headers={"X-Flops-Device-Id": device_id},
            timeout=20,
        )

    def oauth_request(self, *, session, provider, action, payload=None):
        allowed = {
            "siwc": {"authorize-url", "exchange", "cancel", "status", "refresh-models", "disconnect"},
            "codex": {"browser/start", "browser/complete", "browser/cancel", "status", "refresh-models", "disconnect"},
        }
        if action not in allowed.get(provider, set()):
            raise RuntimeErrorResponse(400, "unsupported_oauth_action")
        headers = {"X-Flops-Device-Id": session.device_id}
        if provider == "codex":
            headers["X-Flops-Codex-Action"] = "1"
        return request_json(method="GET" if action == "status" else "POST",
                            base_url=session.server_base_url, path=f"/api/user/{provider}/{action}",
                            token=session.access_token, extra_headers=headers, payload=payload, timeout=5 if action.endswith("cancel") else 30)

    def get_model_config(self, *, base_url: str, access_token: str, device_id: str) -> Dict[str, Any]:
        return request_json(
            method="GET",
            base_url=base_url,
            path="/api/models/config",
            token=access_token,
            extra_headers={"X-Flops-Device-Id": device_id},
        )

    def set_model_config(
        self,
        *,
        base_url: str,
        access_token: str,
        device_id: str,
        model: str,
        conversation_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        # 带 conversation_id → 设该对话级模型；不带 → 设用户默认（与 Web /api/models/select 同契约）
        payload: Dict[str, Any] = {"model": model}
        cid = (conversation_id or "").strip()
        if cid:
            payload["conversation_id"] = cid
        return request_json(
            method="POST",
            base_url=base_url,
            path="/api/models/select",
            token=access_token,
            payload=payload,
            extra_headers={"X-Flops-Device-Id": device_id},
        )

    def set_model_allowlist(
        self, *, base_url: str, access_token: str, device_id: str, model_ids: List[str]
    ) -> Dict[str, Any]:
        return request_json(
            method="POST",
            base_url=base_url,
            path="/api/models/allowlist",
            token=access_token,
            payload={"model_ids": model_ids},
            extra_headers={"X-Flops-Device-Id": device_id},
        )

    def set_provider_allowlist(
        self, *, base_url: str, access_token: str, device_id: str, providers: List[str]
    ) -> Dict[str, Any]:
        return request_json(
            method="POST",
            base_url=base_url,
            path="/api/models/provider_allowlist",
            token=access_token,
            payload={"providers": providers},
            extra_headers={"X-Flops-Device-Id": device_id},
        )

    def set_provider_key(
        self, *, base_url: str, access_token: str, device_id: str, provider: str, api_key: str, purpose: Optional[str] = None
    ) -> Dict[str, Any]:
        return request_json(
            method="POST",
            base_url=base_url,
            path="/api/models/provider_key",
            token=access_token,
            payload={"provider": provider, "api_key": api_key, **({"purpose": purpose} if purpose else {})},
            extra_headers={"X-Flops-Device-Id": device_id},
            timeout=30.0,
        )

    def test_provider_key(
        self, *, base_url: str, access_token: str, device_id: str, provider: str, api_key: str, mode: Optional[str] = None
    ) -> Dict[str, Any]:
        return request_json(
            method="POST",
            base_url=base_url,
            path="/api/models/provider_key/test",
            token=access_token,
            payload={"provider": provider, "api_key": api_key, **({"mode": mode} if mode else {})},
            extra_headers={"X-Flops-Device-Id": device_id},
            timeout=30.0,
        )

    def refresh_provider_models(
        self, *, base_url: str, access_token: str, device_id: str, provider: str
    ) -> Dict[str, Any]:
        return request_json(
            method="POST",
            base_url=base_url,
            path="/api/models/provider_models/refresh",
            token=access_token,
            payload={"provider": provider},
            extra_headers={"X-Flops-Device-Id": device_id},
            timeout=30.0,
        )

    def set_specialist_config(self, *, session, payload):
        return request_json(method="POST", base_url=session.server_base_url,
            path="/api/models/specialist_config", token=session.access_token,
            payload={k: payload[k] for k in ("purpose", "enabled", "model", "limits") if k in payload},
            extra_headers={"X-Flops-Device-Id": session.device_id})

    def cloud_subagent_view(self, *, session, parent_id, target, limit_rounds=1, before_round_index=None, k_conv_bytes=None):
        body = {"target": target, "limit_rounds": limit_rounds}
        if before_round_index is not None:
            body["before_round_index"] = before_round_index
        if k_conv_bytes:
            from .srp_client import fetch_transport_pubkey, wrap_kconv_for_wire
            body["k_conv_wire"] = wrap_kconv_for_wire(k_conv_bytes, fetch_transport_pubkey(session.server_base_url, session.device_id))
        return request_json(method="POST", base_url=session.server_base_url,
            path=f"/api/conversations/{urllib.parse.quote(parent_id, safe='')}/subagent_view",
            token=session.access_token, payload=body,
            extra_headers={"X-Flops-Device-Id": session.device_id})

    def iter_chat_events(
        self,
        *,
        base_url: str,
        access_token: str,
        conversation_id: str,
        device_id: str,
        message: Any = "",
        client_msg_id: str = "",
        regenerate: bool = False,
        regenerate_user_message_id: str = "",
        regenerate_reply_message_id: str = "",
        regenerate_after_message_id: str = "",
        regenerate_after_task_id: str = "",
        confirm_non_latest_regenerate: bool = False,
        continue_agent: bool = False,
        after_user_index: Optional[int] = None,
        subscribe_only: bool = False,
        run_id: str = "",
        replay_from: int = 0,
        timeout: int = 900,
        flops_refs: Optional[Any] = None,
        flops_ref_keys: Optional[Dict[str, bytes]] = None,
        thinking_strength: Any = None,
        speed_preference: Any = None,
        k_conv_bytes: Optional[bytes] = None,
        k_agent_bytes: Optional[bytes] = None,
        direct_subagent: Optional[Dict[str, Any]] = None,
        slash_skill: Optional[Dict[str, Any]] = None,
        protected_recommendation_adoption: Optional[Dict[str, Any]] = None,
    ) -> Generator[Dict[str, Any], None, None]:
        """Stream chat events via server chat_v2 (aligned with FlopsWeb).

        k_conv_bytes 给 = 加密对话：自动用 transport.pub 包成 k_conv_wire 附 body；
        SSE 收到 encrypted_chunk type 时用 K_conv 解出内层 JSON 再 yield。

        k_agent_bytes 给 = bound agent 是 encrypted：自动用 transport.pub 包成
        k_agent_wire 附 body。server 校验 encrypted agent 的 chat_v2 必须带，
        否则 400。
        """
        url = base_url.rstrip("/") + f"/api/conversations/{conversation_id}/chat_v2"
        body: Dict[str, Any] = {"device_id": device_id}
        if subscribe_only:
            body["subscribe_only"] = True
            body["run_id"] = str(run_id or "").strip()
            body["replay_from"] = max(0, int(replay_from))
        elif regenerate:
            body["regenerate"] = True
            # 稳定消息 ID 锚点与兼容旧 task_id / after_user_index 原样透传，由 server 做互斥校验与权威回退。
            if regenerate_user_message_id:
                body["regenerate_user_message_id"] = regenerate_user_message_id
            if regenerate_reply_message_id:
                body["regenerate_reply_message_id"] = regenerate_reply_message_id
            if regenerate_after_message_id:
                body["regenerate_after_message_id"] = regenerate_after_message_id
            if regenerate_after_task_id:
                body["regenerate_after_task_id"] = regenerate_after_task_id
            if after_user_index is not None:
                body["after_user_index"] = after_user_index
            # server 防误删安全闸：target 非最新 user 时返回 409 要 client 确认；二次重试带此 flag 放行。
            if confirm_non_latest_regenerate:
                body["confirm_non_latest_regenerate"] = True
            if message not in (None, ""):
                if not (isinstance(message, list) and len(message) == 0):
                    body["message"] = message
            if isinstance(slash_skill, dict) and slash_skill:
                body["slash_skill"] = slash_skill
        elif continue_agent:
            # 服务端静默续写：无可见 user 消息，server 用历史接着跑。与 FlopsWeb 一致。
            body["continue_agent"] = True
        else:
            body["message"] = message
            if client_msg_id:
                body["client_msg_id"] = client_msg_id
            if isinstance(direct_subagent, dict) and direct_subagent:
                body["direct_subagent"] = direct_subagent
            if isinstance(slash_skill, dict) and slash_skill:
                body["slash_skill"] = slash_skill
            if isinstance(protected_recommendation_adoption, dict) and protected_recommendation_adoption:
                body["protected_recommendation_adoption"] = protected_recommendation_adoption
        if (
            not subscribe_only
            and not continue_agent
            and flops_refs is not None
            and isinstance(flops_refs, list)
        ):
            body["flops_refs"] = flops_refs
        if flops_ref_keys and not subscribe_only and not continue_agent and k_conv_bytes is None:
            raise RuntimeErrorResponse(400, "加密对话只能引用到加密对话，请新建或切换到加密对话")
        # thinking_strength 透传（发消息 / regenerate 均可），与 FlopsWeb chat_v2 body 对齐；
        # subscribe_only 续流不带。JS 未传时为 None，body 不附——不改变默认行为。
        if not subscribe_only and thinking_strength not in (None, ""):
            body["thinking_strength"] = thinking_strength
        # speed_preference 仅透传合法加速档（fast / ultrafast），标准档或 subscribe_only 一律省略；
        # 绝不在客户端构造 service_tier 或上游 header。
        if not subscribe_only and speed_preference in ("fast", "ultrafast"):
            body["speed_preference"] = speed_preference
        # 加密对话 / agent：拿 transport.pub 包 K_conv / K_agent 进 body
        if k_conv_bytes is not None or k_agent_bytes is not None:
            from .srp_client import (
                fetch_transport_pubkey,
                wrap_kconv_for_wire,
                wrap_kagent_for_wire,
            )
            pem = fetch_transport_pubkey(base_url, device_id)
            if k_conv_bytes is not None:
                body["k_conv_wire"] = wrap_kconv_for_wire(k_conv_bytes, pem)
            if k_agent_bytes is not None:
                body["k_agent_wire"] = wrap_kagent_for_wire(k_agent_bytes, pem)
            if flops_ref_keys and not subscribe_only and not continue_agent:
                body["flops_ref_credentials"] = [
                    {"conversation_id": cid, "target_k_conv_wire": wrap_kconv_for_wire(key, pem)}
                    for cid, key in flops_ref_keys.items()
                ]
        payload = json.dumps(body).encode("utf-8")
        req = urllib.request.Request(
            url=url,
            data=payload,
            headers=origin_headers({
                "Content-Type": "application/json",
                "Accept": "text/event-stream",
                "Authorization": f"Bearer {access_token}",
                "X-Flops-Device-Id": device_id,
            }),
            method="POST",
        )
        try:
            with open_business(req, timeout=timeout) as response:
                for raw in response:
                    line = raw.decode("utf-8", errors="ignore").strip()
                    if not line.startswith("data:"):
                        continue
                    parsed = parse_json_line(line[5:].strip())
                    if parsed is None:
                        continue
                    # 加密对话：encrypted_chunk wrapper → 解出 inner JSON 再 yield
                    if (
                        k_conv_bytes is not None
                        and isinstance(parsed, dict)
                        and parsed.get("type") == "encrypted_chunk"
                    ):
                        from .srp_client import decrypt_sse_event_local
                        inner = decrypt_sse_event_local(parsed, k_conv_bytes)
                        if inner is None:
                            continue  # 解不开就跳过
                        parsed = inner
                    yield parsed
        except urllib.error.HTTPError as exc:
            detail = exc.read().decode("utf-8") if exc.fp else ""
            detail_obj = None
            try:
                parsed = json.loads(detail)
                if isinstance(parsed, dict):
                    inner = parsed.get("detail", detail)
                    # 结构化 detail（dict，如 regenerate 二次确认安全闸）原样保留到 detail_obj，
                    # 别 str() 拍平——否则前端拿不到 detail.error 触发不了确认弹窗。
                    if isinstance(inner, dict):
                        detail_obj = inner
                        detail = str(inner.get("message") or inner.get("error") or detail)
                    else:
                        detail = str(inner)
            except json.JSONDecodeError:
                pass
            raise RuntimeErrorResponse(
                exc.code, detail or "chat request failed", detail_obj=detail_obj
            ) from exc
        except urllib.error.URLError as exc:
            raise RuntimeErrorResponse(502, f"Cannot connect to remote server: {exc}") from exc

    def iter_inbox_events(
        self,
        *,
        base_url: str,
        access_token: str,
        device_id: str,
        timeout: int = 120,
        desktop_platform: Optional[str] = None,
    ) -> Generator[Dict[str, Any], None, None]:
        """常驻 inbox SSE：GET /api/conversations/inbox/stream，推送 inbox_snapshot(running/unread) +
        desktop_release_latest + conversation_run / conversation_unread / sidebar_refresh（与 FlopsWeb 同源）。
        只是会话级/发布级元数据，不含消息明文，无需 K_conv 解密。

        desktop_platform 仅由桌面客户端显式声明（严格限 win32 / darwin-arm64 / darwin-x64）；
        非桌面调用方省略时保持原请求不变以维持兼容。

        timeout 是 socket 读超时，兼作上游存活判据：服务端每 25s 必发一次 `: keepalive`，所以
        静默 120s（连丢 4 拍）只可能是上游连接已经死了——机器休眠 / 网络切换后 TCP 被系统单方面
        回收，这边 read() 却会一直挂着。超时抛错让本条流收线，UI 侧随即重连。原值 900s 意味着
        睡醒后最长 15 分钟收不到任何 inbox 事件。"""
        plat = normalize_desktop_platform(desktop_platform)
        url = base_url.rstrip("/") + "/api/conversations/inbox/stream"
        headers = {
            "Accept": "text/event-stream",
            "Authorization": f"Bearer {access_token}",
            "X-Flops-Device-Id": device_id,
        }
        if plat is not None:
            url = f"{url}?desktop_platform={urllib.parse.quote(plat, safe='')}"
            headers["X-Flops-Desktop-Platform"] = plat
        req = urllib.request.Request(
            url=url,
            headers=headers,
            method="GET",
        )
        try:
            with open_business(req, timeout=timeout) as response:
                for raw in response:
                    line = raw.decode("utf-8", errors="ignore").strip()
                    if line.startswith(":"):
                        # SSE 注释帧（服务端每 25s 一发的 `: keepalive`）。业务上无意义，但必须原样
                        # 转成一个事件穿到 UI：一来 renderer→Core 这段 loopback 只有真写过东西，才能
                        # 在对端已关闭时拿到 BrokenPipe 收掉线程；二来 UI 侧才有「多久没动静 = 连接
                        # 死了」的判据（见 src/lib/streamInbox.js 的看门狗）。
                        yield {"type": "keepalive"}
                        continue
                    if not line.startswith("data:"):
                        continue
                    parsed = parse_json_line(line[5:].strip())
                    if parsed is None:
                        continue
                    yield parsed
        except socket.timeout as exc:
            # 静默超时 = 上游已死（见 timeout 参数注释）。当作连接错误抛出，交给上层收流 + UI 重连。
            raise RuntimeErrorResponse(502, "inbox stream idle timeout") from exc
        except urllib.error.HTTPError as exc:
            detail = exc.read().decode("utf-8") if exc.fp else ""
            raise RuntimeErrorResponse(exc.code, detail or "inbox stream failed") from exc
        except urllib.error.URLError as exc:
            raise RuntimeErrorResponse(502, f"Cannot connect to remote server: {exc}") from exc

    def send_chat(
        self,
        *,
        base_url: str,
        access_token: str,
        conversation_id: str,
        message: Any,
        device_id: str,
        timeout: int = 180,
    ) -> Dict[str, Any]:
        content_parts: List[str] = []
        events: List[Dict[str, Any]] = []
        done = False
        for event in self.iter_chat_events(
            base_url=base_url,
            access_token=access_token,
            conversation_id=conversation_id,
            message=message,
            device_id=device_id,
            timeout=timeout,
        ):
            events.append(event)
            if event.get("error"):
                raise RuntimeErrorResponse(502, str(event["error"]))
            chunk = event.get("content")
            if chunk:
                content_parts.append(chunk)
            if event.get("done") is True:
                done = True
                break
        return {
            "conversation_id": conversation_id,
            "assistant_message": "".join(content_parts).strip(),
            "done": done,
            "events": events,
        }

    def cancel_conversation(
        self,
        *,
        base_url: str,
        access_token: str,
        conversation_id: str,
        device_id: str,
    ) -> Dict[str, Any]:
        return request_json(
            method="POST",
            base_url=base_url,
            path=f"/api/conversations/{conversation_id}/cancel",
            token=access_token,
            payload={"device_id": device_id},
            extra_headers={"X-Flops-Device-Id": device_id},
            timeout=15,
        )

    def submit_sensitive_review_decision(
        self,
        *,
        base_url: str,
        access_token: str,
        conversation_id: str,
        device_id: str,
        review_id: str,
        decision: str,
        k_conv_bytes: Optional[bytes] = None,
        k_agent_bytes: Optional[bytes] = None,
    ) -> Dict[str, Any]:
        body: Dict[str, Any] = {"review_id": review_id, "decision": decision, "device_id": device_id}
        # 挂起/恢复：加密对话续起需 k_conv_wire / k_agent_wire——本机用 transport.pub 现场包，明文/钥不出本机。
        if k_conv_bytes is not None or k_agent_bytes is not None:
            from .srp_client import (
                fetch_transport_pubkey,
                wrap_kconv_for_wire,
                wrap_kagent_for_wire,
            )
            pem = fetch_transport_pubkey(base_url, device_id)
            if k_conv_bytes is not None:
                body["k_conv_wire"] = wrap_kconv_for_wire(k_conv_bytes, pem)
            if k_agent_bytes is not None:
                body["k_agent_wire"] = wrap_kagent_for_wire(k_agent_bytes, pem)
        res = request_json(
            method="POST",
            base_url=base_url,
            path=f"/api/conversations/{conversation_id}/safety/decision",
            token=access_token,
            payload=body,
            extra_headers={"X-Flops-Device-Id": device_id},
        )
        return res

    def submit_conversation_access_decision(
        self,
        *,
        base_url: str,
        access_token: str,
        device_id: str,
        requester_conversation_id: str,
        request_id: str,
        decision: str,
        target_conversation_id: str,
        target_kconv_bytes: Optional[bytes] = None,
        target_kagent_bytes: Optional[bytes] = None,
        requester_kconv_bytes: Optional[bytes] = None,
        requester_kagent_bytes: Optional[bytes] = None,
    ) -> Dict[str, Any]:
        """档 B 授权解密桥：用户对「agent 想读对话 D」的决策回传。

        approve 必须带 D 的 K_conv wire —— 服务端没有 K_user，不给 wire 它永远读不到 D
        （这正是零知识要的效果）。wire 在本机用 transport.pub 现场包，明文钥匙不出本机。
        服务端契约是 approve / reject（不是 approved / rejected），见 server.py。
        """
        body: Dict[str, Any] = {
            "request_id": request_id,
            "decision": decision,
            "target_conversation_id": target_conversation_id,
        }
        if (
            target_kconv_bytes is not None
            or target_kagent_bytes is not None
            or requester_kconv_bytes is not None
            or requester_kagent_bytes is not None
        ):
            from .srp_client import fetch_transport_pubkey, wrap_kconv_for_wire, wrap_kagent_for_wire

            pem = fetch_transport_pubkey(base_url, device_id)
            if target_kconv_bytes is not None:
                body["target_k_conv_wire"] = wrap_kconv_for_wire(target_kconv_bytes, pem)
            # 目标 bound agent 的 K_agent（与 target_k_conv_wire 对称）：驱动**目标**对话的 run 要它。
            # 缺它服务端自调用会撞 400「encrypted target requires k_agent_wire」→ 目标 run 永不启动、
            # 消息躺在待发区。只有跨 agent / 本机没解锁过那把钥的场景才需要上送。
            if target_kagent_bytes is not None:
                try:
                    body["target_k_agent_wire"] = wrap_kagent_for_wire(target_kagent_bytes, pem)
                except Exception:
                    pass
            # 发起方加密时一并带上，服务端据此立刻唤醒它；不带则事件入队等下次打开（不丢）
            if requester_kconv_bytes is not None:
                body["requester_k_conv_wire"] = wrap_kconv_for_wire(requester_kconv_bytes, pem)
            # 发起方绑定加密 agent：续起 run 入口要 k_agent_wire，缺则 400 被吞、续起不执行
            if requester_kagent_bytes is not None:
                try:
                    body["requester_k_agent_wire"] = wrap_kagent_for_wire(requester_kagent_bytes, pem)
                except Exception:
                    pass
        return request_json(
            method="POST",
            base_url=base_url,
            path=f"/api/conversations/{requester_conversation_id}/access/decision",
            token=access_token,
            payload=body,
            extra_headers={"X-Flops-Device-Id": device_id},
        )

    def submit_conversation_titles_decision(
        self,
        *,
        base_url: str,
        access_token: str,
        device_id: str,
        requester_conversation_id: str,
        request_id: str,
        decision: str,
        titles: Optional[list] = None,
        requester_kconv_bytes: Optional[bytes] = None,
        requester_kagent_bytes: Optional[bytes] = None,
    ) -> Dict[str, Any]:
        """批量标题解密授权：把客户端解好的标题明文（titles=[{conversation_id,title}]）回传。
        服务端无 K_user、不解标题，只短驻留缓存 5min。requester wire 可选（唤醒加密发起方）。"""
        body: Dict[str, Any] = {"request_id": request_id, "decision": decision}
        if decision == "approve":
            body["titles"] = titles or []
            if requester_kconv_bytes is not None or requester_kagent_bytes is not None:
                from .srp_client import fetch_transport_pubkey, wrap_kconv_for_wire, wrap_kagent_for_wire
                pem = fetch_transport_pubkey(base_url, device_id)
                if requester_kconv_bytes is not None:
                    try:
                        body["requester_k_conv_wire"] = wrap_kconv_for_wire(requester_kconv_bytes, pem)
                    except Exception:
                        pass
                # 发起方绑定加密 agent：续起 run 入口要 k_agent_wire，缺则 400 被吞、续起不执行
                if requester_kagent_bytes is not None:
                    try:
                        body["requester_k_agent_wire"] = wrap_kagent_for_wire(requester_kagent_bytes, pem)
                    except Exception:
                        pass
        return request_json(
            method="POST",
            base_url=base_url,
            path=f"/api/conversations/{requester_conversation_id}/access/titles_decision",
            token=access_token,
            payload=body,
            extra_headers={"X-Flops-Device-Id": device_id},
        )

    def upgrade_encrypted_kconv(
        self,
        *,
        base_url: str,
        access_token: str,
        device_id: str,
        conversation_id: str,
        k_conv_blob: str,
    ) -> Dict[str, Any]:
        """把一条加密子对话 mint 成 direct：上送用 K_user 重包的独立 k_conv_blob。
        服务端只存这个 opaque blob（零知识不破），并保留 k_conv_parent 父镜像。"""
        return request_json(
            method="POST",
            base_url=base_url,
            path=f"/api/conversations/{conversation_id}/upgrade_encrypted_kconv",
            token=access_token,
            payload={"k_conv_blob": k_conv_blob},
            extra_headers={"X-Flops-Device-Id": device_id},
        )

    def submit_ask_answer(
        self,
        *,
        base_url: str,
        access_token: str,
        conversation_id: str,
        device_id: str,
        answers: Any,
        k_conv_bytes: Optional[bytes] = None,
        k_agent_bytes: Optional[bytes] = None,
    ) -> Dict[str, Any]:
        body: Dict[str, Any] = {"answers": answers}
        # 挂起/恢复：加密对话续起需 k_conv_wire / k_agent_wire——本机用 transport.pub 现场包，明文/钥不出本机。
        # 与 safety/decision 同款；明文对话 / 非加密 agent 无缓存则不带对应 wire。
        if k_conv_bytes is not None or k_agent_bytes is not None:
            from .srp_client import (
                fetch_transport_pubkey,
                wrap_kconv_for_wire,
                wrap_kagent_for_wire,
            )
            pem = fetch_transport_pubkey(base_url, device_id)
            if k_conv_bytes is not None:
                body["k_conv_wire"] = wrap_kconv_for_wire(k_conv_bytes, pem)
            if k_agent_bytes is not None:
                body["k_agent_wire"] = wrap_kagent_for_wire(k_agent_bytes, pem)
        res = request_json(
            method="POST",
            base_url=base_url,
            path=f"/api/conversations/{conversation_id}/ask/answer",
            token=access_token,
            payload=body,
            extra_headers={"X-Flops-Device-Id": device_id},
        )
        return res

    def submit_computer_use_collaboration_decision(
        self,
        *,
        base_url: str,
        access_token: str,
        device_id: str,
        conversation_id: str,
        binding_id: str,
        decision: str,
        interrupted_dispatched: bool = False,
        source: str = "window_overlay",
        k_conv_bytes: Optional[bytes] = None,
        k_agent_bytes: Optional[bytes] = None,
    ) -> Dict[str, Any]:
        body: Dict[str, Any] = {
            "device_id": device_id,
            "binding_id": binding_id,
            "decision": decision,
            "interrupted_dispatched": bool(interrupted_dispatched),
            "source": source or "window_overlay",
        }
        if k_conv_bytes is not None or k_agent_bytes is not None:
            from .srp_client import (
                fetch_transport_pubkey,
                wrap_kconv_for_wire,
                wrap_kagent_for_wire,
            )
            pem = fetch_transport_pubkey(base_url, device_id)
            if k_conv_bytes is not None:
                body["k_conv_wire"] = wrap_kconv_for_wire(k_conv_bytes, pem)
            if k_agent_bytes is not None:
                body["k_agent_wire"] = wrap_kagent_for_wire(k_agent_bytes, pem)
        return request_json(
            method="POST",
            base_url=base_url,
            path=f"/api/conversations/{conversation_id}/computer_use/collaboration_decision",
            token=access_token,
            payload=body,
            extra_headers={"X-Flops-Device-Id": device_id},
        )

    def get_device_bg_tasks(
        self, *, base_url: str, access_token: str, device_id: str, target_device_id: str, running_only: bool = False
    ) -> Dict[str, Any]:
        """某台执行端设备的后台任务（server 中转到该设备）。与 FlopsWeb
        /api/local_executor/{deviceId}/bg_tasks 同源；可查本对话涉及的任意设备(含本机)。"""
        return request_json(
            method="GET",
            base_url=base_url,
            path=f"/api/local_executor/{target_device_id}/bg_tasks",
            token=access_token,
            query={"running_only": "true"} if running_only else None,
            extra_headers={"X-Flops-Device-Id": device_id},
        )

    def get_usage_summary(self, *, base_url: str, access_token: str, device_id: str, days: int) -> Dict[str, Any]:
        return request_json(
            method="GET",
            base_url=base_url,
            path="/api/user/usage-summary",
            token=access_token,
            query={"days": str(max(1, min(366, int(days))))},
            extra_headers={"X-Flops-Device-Id": device_id},
        )

    def get_layout_preferences(self, *, base_url: str, access_token: str, device_id: str) -> Dict[str, Any]:
        return request_json(
            method="GET",
            base_url=base_url,
            path="/api/user/layout-preferences",
            token=access_token,
            extra_headers={"X-Flops-Device-Id": device_id},
        )

    def set_layout_preferences(
        self, *, base_url: str, access_token: str, device_id: str, prefs: Dict[str, Any]
    ) -> Dict[str, Any]:
        return request_json(
            method="POST",
            base_url=base_url,
            path="/api/user/layout-preferences",
            token=access_token,
            payload=prefs,
            extra_headers={"X-Flops-Device-Id": device_id},
        )

    def get_agentf(
        self,
        *,
        base_url: str,
        access_token: str,
        device_id: str,
        file: str,
        k_agent_wire: Optional[str] = None,
    ) -> Dict[str, Any]:
        headers = {"X-Flops-Device-Id": device_id}
        if k_agent_wire:
            headers["X-Flops-K-Agent-Wire"] = k_agent_wire
        return request_json(
            method="GET",
            base_url=base_url,
            path="/api/agentf",
            token=access_token,
            query={"file": file, "meta": "1"},
            extra_headers=headers,
        )

    def set_agentf(
        self,
        *,
        base_url: str,
        access_token: str,
        device_id: str,
        file: str,
        content: str,
        k_agent_wire: Optional[str] = None,
    ) -> Dict[str, Any]:
        headers = {"X-Flops-Device-Id": device_id}
        if k_agent_wire:
            headers["X-Flops-K-Agent-Wire"] = k_agent_wire
        return request_json(
            method="POST",
            base_url=base_url,
            path="/api/agentf",
            token=access_token,
            query={"file": file},
            payload={"content": content if isinstance(content, str) else ""},
            extra_headers=headers,
        )

    def get_agent_ids(self, *, base_url: str, access_token: str, device_id: str) -> Dict[str, Any]:
        return request_json(
            method="GET",
            base_url=base_url,
            path="/api/agentf/agent-ids",
            token=access_token,
            extra_headers={"X-Flops-Device-Id": device_id},
        )

    def set_agent_id_order(
        self, *, base_url: str, access_token: str, device_id: str, agent_ids: List[str]
    ) -> Dict[str, Any]:
        return request_json(
            method="PUT",
            base_url=base_url,
            path="/api/agentf/agent-order",
            token=access_token,
            payload={"agent_ids": agent_ids},
            extra_headers={"X-Flops-Device-Id": device_id},
        )

    def get_agent_profile(
        self, *, base_url: str, access_token: str, device_id: str, agent_id: str
    ) -> Dict[str, Any]:
        return request_json(
            method="GET",
            base_url=base_url,
            path="/api/agent/profile",
            token=access_token,
            query={"agent_id": agent_id},
            extra_headers={"X-Flops-Device-Id": device_id},
        )

    def set_agent_profile(
        self,
        *,
        base_url: str,
        access_token: str,
        device_id: str,
        agent_id: str,
        display_name: str,
        call_name: str,
    ) -> Dict[str, Any]:
        return request_json(
            method="PUT",
            base_url=base_url,
            path="/api/agent/profile",
            token=access_token,
            payload={
                "agent_id": agent_id,
                "display_name": display_name,
                "call_name": call_name,
            },
            extra_headers={"X-Flops-Device-Id": device_id},
        )

    def skill_registry_hot(self, *, base_url: str, access_token: str, query: Dict[str, str]) -> Any:
        return request_json(
            method="GET",
            base_url=base_url,
            path="/api/skill-registry/hot",
            token=access_token,
            query=query or None,
        )

    def skill_registry_search(self, *, base_url: str, access_token: str, query: Dict[str, str]) -> Any:
        return request_json(
            method="GET",
            base_url=base_url,
            path="/api/skill-registry/search",
            token=access_token,
            query=query or None,
        )

    def skill_registry_detail(self, *, base_url: str, access_token: str, query: Dict[str, str]) -> Any:
        return request_json(
            method="GET",
            base_url=base_url,
            path="/api/skill-registry/detail",
            token=access_token,
            query=query or None,
        )

    def local_executor_devices(self, *, base_url: str, access_token: str) -> Any:
        return request_json(
            method="GET",
            base_url=base_url,
            path="/api/local_executor/devices",
            token=access_token,
        )

    def local_executor_coding_sessions(
        self,
        *,
        base_url: str,
        access_token: str,
        device_id: str,
        agent_type: str,
        cwd: str = "",
        query: str = "",
        limit: int = 30,
        conversation_id: str = "",
    ) -> Any:
        params: Dict[str, Any] = {"agent_type": agent_type, "limit": max(1, min(int(limit or 30), 50))}
        if cwd:
            params["cwd"] = cwd
        if query:
            params["query"] = query
        if conversation_id:
            params["conversation_id"] = conversation_id
        qs = urllib.parse.urlencode(params)
        return request_json(
            method="GET",
            base_url=base_url,
            path=f"/api/local_executor/{urllib.parse.quote(device_id, safe='')}/coding_sessions?{qs}",
            token=access_token,
        )

    def local_executor_shares(self, *, base_url: str, access_token: str, device_id: str) -> Any:
        """主账号查看某台执行端授权给了谁（服务端只认设备主人，转授 / 越权一律 403/404）。"""
        return request_json(
            method="GET",
            base_url=base_url,
            path=f"/api/local_executor/devices/{urllib.parse.quote(device_id, safe='')}/shares",
            token=access_token,
        )

    def local_executor_share_grant(
        self, *, base_url: str, access_token: str, device_id: str, grantee_user_id: str
    ) -> Any:
        return request_json(
            method="POST",
            base_url=base_url,
            path=f"/api/local_executor/devices/{urllib.parse.quote(device_id, safe='')}/shares",
            token=access_token,
            payload={"user_id": grantee_user_id},
        )

    def local_executor_share_revoke(
        self, *, base_url: str, access_token: str, device_id: str, grantee_user_id: str
    ) -> Any:
        return request_json(
            method="DELETE",
            base_url=base_url,
            path=(
                f"/api/local_executor/devices/{urllib.parse.quote(device_id, safe='')}"
                f"/shares/{urllib.parse.quote(grantee_user_id, safe='')}"
            ),
            token=access_token,
        )

    def local_executor_bg_tasks(
        self, *, base_url: str, access_token: str, device_id: str, running_only: bool = True
    ) -> Any:
        return request_json(
            method="GET",
            base_url=base_url,
            path=f"/api/local_executor/{urllib.parse.quote(device_id, safe='')}/bg_tasks",
            token=access_token,
            query={"running_only": "true" if running_only else "false"},
        )

    def local_executor_bg_task_detail(
        self,
        *,
        base_url: str,
        access_token: str,
        device_id: str,
        task_id: str,
        tail_bytes: int = 16384,
    ) -> Any:
        return request_json(
            method="GET",
            base_url=base_url,
            path=(
                f"/api/local_executor/{urllib.parse.quote(device_id, safe='')}"
                f"/bg_tasks/{urllib.parse.quote(task_id, safe='')}"
            ),
            token=access_token,
            query={"tail_bytes": str(int(tail_bytes))},
        )

    def skill_registry_install_to_executor(
        self, *, base_url: str, access_token: str, payload: Dict[str, Any], device_id: str = ""
    ) -> Any:
        return request_json(
            method="POST",
            base_url=base_url,
            path="/api/skill-registry/install-to-executor",
            token=access_token,
            payload=payload,
            extra_headers={"X-Flops-Device-Id": device_id} if device_id else {},
        )

    def skill_registry_uninstall_from_executor(
        self, *, base_url: str, access_token: str, payload: Dict[str, Any], device_id: str = ""
    ) -> Any:
        return request_json(
            method="POST",
            base_url=base_url,
            path="/api/skill-registry/uninstall-from-executor",
            token=access_token,
            payload=payload,
            extra_headers={"X-Flops-Device-Id": device_id} if device_id else {},
        )

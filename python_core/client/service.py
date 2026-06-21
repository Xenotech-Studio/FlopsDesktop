"""Client role service: login, session, chat, models, flowdoc."""

from __future__ import annotations

from typing import Any, Dict, Generator, Tuple

from ..shared.config import DEFAULT_REMOTE_BASE_URL, RuntimeErrorResponse
from ..shared.storage import AppConfigStore, Session, SessionStore
from ..shared.chat_payload import (
    normalize_outbound_message,
    outbound_message_is_nonempty,
    scalar_str_from_payload,
)
from .remote import ClientRemote


class ClientService:
    """Service for core acting as client: auth, conversations, chat stream, models, flowdoc."""

    def __init__(self, store: SessionStore, config_store: AppConfigStore):
        self.store = store
        self.config_store = config_store
        self.remote = ClientRemote()

    def _load_session_or_raise(self) -> Session:
        session = self.store.load()
        if not session:
            raise RuntimeErrorResponse(401, "Not logged in")
        if not session.device_id:
            config = self.config_store.load()
            session.device_id = config["device_id"]
            self.store.save(session)
        return session

    def _device_info(self) -> Dict[str, str]:
        cfg = self.config_store.load()
        return {
            "device_id": cfg["device_id"],
            "device_name": cfg["device_name"],
            "workspace_root": cfg["workspace_root"],
        }

    def login(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        user_id = (payload.get("user_id") or "").strip()
        password = (payload.get("password") or "").strip()
        server_base_url = (payload.get("server_base_url") or DEFAULT_REMOTE_BASE_URL).strip()
        config = self.config_store.load()
        device_name = str(payload.get("device_name") or config["device_name"]).strip()
        device_id = config["device_id"]

        if not user_id or not password:
            raise RuntimeErrorResponse(400, "user_id and password are required")

        result = self.remote.login(
            base_url=server_base_url,
            user_id=user_id,
            password=password,
            device_name=device_name,
            device_id=device_id,
        )
        access_token = result.get("access_token")
        if not access_token:
            raise RuntimeErrorResponse(502, "Remote login response missing access_token")

        session = Session(
            user_id=user_id,
            access_token=access_token,
            server_base_url=server_base_url,
            device_id=device_id,
        )
        self.store.save(session)

        user_info = result.get("user", {})
        if isinstance(user_info, dict):
            user_info.pop("password", None)

        return {
            "ok": True,
            "message": "Login successful",
            "session": session.to_dict(),
            "user": user_info,
            "device": {"device_id": device_id, "device_name": device_name},
        }

    def logout(self) -> Dict[str, Any]:
        self.store.clear()
        return {"ok": True, "message": "Local session cleared"}

    def session(self) -> Dict[str, Any]:
        session = self.store.load()
        if not session:
            return {"ok": False, "session": None, "has_k_user": False}
        if not session.device_id:
            cfg = self.config_store.load()
            session.device_id = cfg["device_id"]
            self.store.save(session)
        # has_k_user：是否为"安全登录"（本机已 materialize K_user）。只回布尔，不泄露 K_user 值。
        # 加密对话端到端解密、后台任务自主触发（executor 现算 k_conv_wire）等都依赖它。
        has_k_user = bool((getattr(session, "k_user_base64", "") or "").strip())
        return {"ok": True, "session": session.to_dict(), "has_k_user": has_k_user}

    def validate(self) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        result = self.remote.validate(
            base_url=session.server_base_url,
            user_id=session.user_id,
            access_token=session.access_token,
        )
        user_info = result.get("user", {})
        if isinstance(user_info, dict):
            user_info.pop("password", None)
        return {"ok": True, "message": result.get("message", "Validated"), "user": user_info}

    def start_conversation(self) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        created = self.remote.create_conversation(
            base_url=session.server_base_url,
            access_token=session.access_token,
            device_id=session.device_id,
        )
        return {"ok": True, "conversation": created}

    def list_conversations(self) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        conversations = self.remote.get_conversations(
            base_url=session.server_base_url,
            access_token=session.access_token,
            device_id=session.device_id,
        )
        return {"ok": True, "conversations": conversations}

    def get_conversation(self, conversation_id: str) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        conversation = self.remote.get_conversation(
            base_url=session.server_base_url,
            access_token=session.access_token,
            device_id=session.device_id,
            conversation_id=conversation_id,
        )
        return {"ok": True, "conversation_id": conversation_id, "conversation": conversation}

    def delete_conversation(self, conversation_id: str) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        self.remote.delete_conversation(
            base_url=session.server_base_url,
            access_token=session.access_token,
            device_id=session.device_id,
            conversation_id=conversation_id,
        )
        return {"ok": True, "conversation_id": conversation_id}

    def get_model_config(self) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        payload = self.remote.get_model_config(
            base_url=session.server_base_url,
            access_token=session.access_token,
            device_id=session.device_id,
        )
        return {"ok": True, **payload}

    def set_model_config(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        model = str(payload.get("model") or "").strip()
        if not model:
            raise RuntimeErrorResponse(400, "model is required")
        result = self.remote.set_model_config(
            base_url=session.server_base_url,
            access_token=session.access_token,
            device_id=session.device_id,
            model=model,
        )
        return {"ok": True, **result}

    def set_model_allowlist(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        model_ids = payload.get("model_ids")
        if not isinstance(model_ids, list):
            raise RuntimeErrorResponse(400, "model_ids must be a list")
        model_ids = [str(x).strip() for x in model_ids if str(x).strip()]
        if not model_ids:
            raise RuntimeErrorResponse(400, "model_ids must contain at least one model id")
        result = self.remote.set_model_allowlist(
            base_url=session.server_base_url,
            access_token=session.access_token,
            device_id=session.device_id,
            model_ids=model_ids,
        )
        return {"ok": True, **result}

    def set_provider_allowlist(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        providers = payload.get("providers")
        if not isinstance(providers, list):
            raise RuntimeErrorResponse(400, "providers must be a list")
        providers = [str(x).strip() for x in providers if str(x).strip()]
        if not providers:
            raise RuntimeErrorResponse(400, "providers must contain at least one label")
        result = self.remote.set_provider_allowlist(
            base_url=session.server_base_url,
            access_token=session.access_token,
            device_id=session.device_id,
            providers=providers,
        )
        return {"ok": True, **result}

    def set_provider_key(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        provider = str(payload.get("provider") or "").strip()
        if not provider:
            raise RuntimeErrorResponse(400, "provider is required")
        api_key = payload.get("api_key")
        if not isinstance(api_key, str):
            raise RuntimeErrorResponse(400, "api_key must be a string")
        result = self.remote.set_provider_key(
            base_url=session.server_base_url,
            access_token=session.access_token,
            device_id=session.device_id,
            provider=provider,
            api_key=api_key,
        )
        return {"ok": True, **result}

    def test_provider_key(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        provider = str(payload.get("provider") or "").strip()
        if not provider:
            raise RuntimeErrorResponse(400, "provider is required")
        api_key = payload.get("api_key")
        if not isinstance(api_key, str):
            api_key = ""
        return self.remote.test_provider_key(
            base_url=session.server_base_url,
            access_token=session.access_token,
            device_id=session.device_id,
            provider=provider,
            api_key=api_key,
        )

    def send_chat(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        message = normalize_outbound_message(payload)
        conversation_id = scalar_str_from_payload(payload.get("conversation_id"))
        bound_agent_id = scalar_str_from_payload(payload.get("bound_agent_id"))
        if not outbound_message_is_nonempty(message):
            raise RuntimeErrorResponse(400, "message is required")

        if not conversation_id:
            created = self.remote.create_conversation(
                base_url=session.server_base_url,
                access_token=session.access_token,
                device_id=session.device_id,
                bound_agent_id=bound_agent_id or None,
            )
            conversation_id = created.get("id", "")
            if not conversation_id:
                raise RuntimeErrorResponse(502, "Failed to create conversation")

        chat_result = self.remote.send_chat(
            base_url=session.server_base_url,
            access_token=session.access_token,
            conversation_id=conversation_id,
            message=message,
            device_id=session.device_id,
        )
        return {"ok": True, **chat_result}

    def cancel_chat(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        """Call remote cancel only. Facade must stop local executor run before calling this."""
        session = self._load_session_or_raise()
        conversation_id = str(payload.get("conversation_id") or "").strip()
        if not conversation_id:
            raise RuntimeErrorResponse(400, "conversation_id is required")

        try:
            cloud_result = self.remote.cancel_conversation(
                base_url=session.server_base_url,
                access_token=session.access_token,
                conversation_id=conversation_id,
                device_id=session.device_id,
            )
            return {"ok": True, "message": "Cancel signal sent", "cloud": cloud_result}
        except RuntimeErrorResponse as exc:
            return {
                "ok": True,
                "message": "Local run stopped (cloud cancel endpoint unavailable)",
                "local_stopped": True,
                "cloud_cancelled": False,
                "cloud_error": f"{exc.status_code}: {exc.detail}",
            }

    def prepare_chat_stream(
        self, payload: Dict[str, Any]
    ) -> Tuple[Session, str, Generator[Dict[str, Any], None, None]]:
        session = self._load_session_or_raise()
        message = normalize_outbound_message(payload)
        conversation_id = scalar_str_from_payload(payload.get("conversation_id"))
        regenerate = payload.get("regenerate") is True
        subscribe_only = payload.get("subscribe_only") is True
        run_id = str(payload.get("run_id") or "").strip()
        flops_refs = None
        if isinstance(payload, dict):
            _raw_refs = payload.get("flops_refs")
            if isinstance(_raw_refs, list) and len(_raw_refs) > 0:
                flops_refs = _raw_refs

        if subscribe_only:
            if not conversation_id:
                raise RuntimeErrorResponse(400, "conversation_id is required")
            if not run_id:
                raise RuntimeErrorResponse(400, "run_id is required for subscribe_only")
            try:
                rf = int(payload.get("replay_from") or 0)
            except (TypeError, ValueError):
                rf = 0
            event_iter = self.remote.iter_chat_events(
                base_url=session.server_base_url,
                access_token=session.access_token,
                conversation_id=conversation_id,
                device_id=session.device_id,
                message="",
                subscribe_only=True,
                run_id=run_id,
                replay_from=max(0, rf),
            )
            return session, conversation_id, event_iter

        if not regenerate and not outbound_message_is_nonempty(message) and not flops_refs:
            raise RuntimeErrorResponse(400, "message is required")
        if regenerate and not conversation_id:
            raise RuntimeErrorResponse(400, "conversation_id is required for regenerate")

        if not conversation_id:
            created = self.remote.create_conversation(
                base_url=session.server_base_url,
                access_token=session.access_token,
                device_id=session.device_id,
            )
            conversation_id = created.get("id", "")
            if not conversation_id:
                raise RuntimeErrorResponse(502, "Failed to create conversation")

        after_user_index = payload.get("after_user_index")
        if after_user_index is not None:
            try:
                after_user_index = int(after_user_index)
            except (TypeError, ValueError):
                after_user_index = None
        event_iter = self.remote.iter_chat_events(
            base_url=session.server_base_url,
            access_token=session.access_token,
            conversation_id=conversation_id,
            message=message,
            device_id=session.device_id,
            regenerate=regenerate,
            after_user_index=after_user_index,
            flops_refs=flops_refs,
        )
        return session, conversation_id, event_iter

    def upload_flowdoc_snapshot(self, doc_id: str, snapshot_bytes: bytes) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        return self.remote.upload_flowdoc_snapshot(
            base_url=session.server_base_url,
            access_token=session.access_token,
            doc_id=doc_id,
            snapshot_bytes=snapshot_bytes,
        )

    def submit_sensitive_review_decision(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        conversation_id = str(payload.get("conversation_id") or "").strip()
        review_id = str(payload.get("review_id") or "").strip()
        decision = str(payload.get("decision") or "").strip().lower()
        if not conversation_id:
            raise RuntimeErrorResponse(400, "conversation_id is required")
        if not review_id:
            raise RuntimeErrorResponse(400, "review_id is required")
        if decision not in ["approve", "reject"]:
            raise RuntimeErrorResponse(400, "decision must be approve or reject")

        # 挂起/恢复：加密对话续起需在确认时重发 k_conv_wire；本机缓存里取出 K_conv（非加密返回 None）。
        from .srp_client import get_cached_kconv
        return self.remote.submit_sensitive_review_decision(
            base_url=session.server_base_url,
            access_token=session.access_token,
            conversation_id=conversation_id,
            device_id=session.device_id,
            review_id=review_id,
            decision=decision,
            k_conv_bytes=get_cached_kconv(conversation_id),
        )

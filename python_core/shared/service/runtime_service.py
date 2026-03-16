"""Runtime service: session, chat, executor, Cursor agent, flowdoc."""

from __future__ import annotations

import json
import os
import re
import shlex
import subprocess
import threading
import time
from pathlib import Path
from typing import Any, Dict, Generator, List, Optional, Tuple

from ..config import (
    DEFAULT_REMOTE_BASE_URL,
    RuntimeErrorResponse,
    normalize_allowed_commands,
    normalize_sensitive_rules,
)
from ..storage import AppConfigStore, Session, SessionStore
from ...client.remote import ClientRemote
from ...executor import cursor_cli
from ...executor import run_summary
from ...executor.remote import ExecutorRemote


class RuntimeService:
    def __init__(self, store: SessionStore, config_store: AppConfigStore):
        self.store = store
        self.config_store = config_store
        self.client_remote = ClientRemote()
        self.executor_remote = ExecutorRemote()
        self._executor_state: Dict[str, Any] = {
            "registered": False,
            "last_success_at": None,
            "last_attempt_at": None,
            "last_error": None,
        }
        self._executor_lock = threading.Lock()
        self._stop_event = threading.Event()
        self._executor_thread: Optional[threading.Thread] = None
        self._cancel_all_event = threading.Event()
        self._active_process_lock = threading.Lock()
        self._active_process: Optional[subprocess.Popen] = None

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

        result = self.client_remote.login(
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
        self._touch_executor_presence(force_register=True)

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
            return {"ok": False, "session": None}
        if not session.device_id:
            cfg = self.config_store.load()
            session.device_id = cfg["device_id"]
            self.store.save(session)
        return {"ok": True, "session": session.to_dict()}

    def validate(self) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        result = self.client_remote.validate(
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
        created = self.client_remote.create_conversation(
            base_url=session.server_base_url,
            access_token=session.access_token,
            device_id=session.device_id,
        )
        return {"ok": True, "conversation": created}

    def list_conversations(self) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        conversations = self.client_remote.get_conversations(
            base_url=session.server_base_url,
            access_token=session.access_token,
            device_id=session.device_id,
        )
        return {"ok": True, "conversations": conversations}

    def get_conversation(self, conversation_id: str) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        conversation = self.client_remote.get_conversation(
            base_url=session.server_base_url,
            access_token=session.access_token,
            device_id=session.device_id,
            conversation_id=conversation_id,
        )
        return {"ok": True, "conversation": conversation}

    def delete_conversation(self, conversation_id: str) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        self.client_remote.delete_conversation(
            base_url=session.server_base_url,
            access_token=session.access_token,
            device_id=session.device_id,
            conversation_id=conversation_id,
        )
        return {"ok": True}

    def get_model_config(self) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        payload = self.client_remote.get_model_config(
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
        result = self.client_remote.set_model_config(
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
        result = self.client_remote.set_model_allowlist(
            base_url=session.server_base_url,
            access_token=session.access_token,
            device_id=session.device_id,
            model_ids=model_ids,
        )
        return {"ok": True, **result}

    def send_chat(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        self._cancel_all_event.clear()
        session = self._load_session_or_raise()
        message = (payload.get("message") or "").strip()
        conversation_id = (payload.get("conversation_id") or "").strip()
        if not message:
            raise RuntimeErrorResponse(400, "message is required")

        if not conversation_id:
            created = self.client_remote.create_conversation(
                base_url=session.server_base_url,
                access_token=session.access_token,
                device_id=session.device_id,
            )
            conversation_id = created.get("id", "")
            if not conversation_id:
                raise RuntimeErrorResponse(502, "Failed to create conversation")

        chat_result = self.client_remote.send_chat(
            base_url=session.server_base_url,
            access_token=session.access_token,
            conversation_id=conversation_id,
            message=message,
            device_id=session.device_id,
        )
        return {"ok": True, **chat_result}

    def cancel_chat(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        conversation_id = str(payload.get("conversation_id") or "").strip()
        if not conversation_id:
            raise RuntimeErrorResponse(400, "conversation_id is required")

        # Stop local execution asap.
        self._cancel_all_event.set()
        with self._active_process_lock:
            proc = self._active_process
        if proc and proc.poll() is None:
            try:
                proc.terminate()
            except Exception:
                pass

        try:
            cloud_result = self.client_remote.cancel_conversation(
                base_url=session.server_base_url,
                access_token=session.access_token,
                conversation_id=conversation_id,
                device_id=session.device_id,
            )
        except RuntimeErrorResponse as exc:
            return {
                "ok": True,
                "message": "Local run stopped (cloud cancel endpoint unavailable)",
                "local_stopped": True,
                "cloud_cancelled": False,
                "cloud_error": f"{exc.status_code}: {exc.detail}",
            }

        return {"ok": True, "message": "Cancel signal sent", "cloud": cloud_result}

    def runtime_info(self) -> Dict[str, Any]:
        device = self._device_info()
        with self._executor_lock:
            state = dict(self._executor_state)
        session = self.store.load()
        capabilities = [
            "executor.command.exec",
            "executor.files.list",
            "executor.files.read",
            "executor.files.write",
            "executor.project.run_summary",
        ]
        if cursor_cli.cursor_cli_available():
            capabilities.append("executor.cursor.agent")
        out = {
            "ok": True,
            "runtime_up": True,
            "device": device,
            "has_session": session is not None,
            "executor": state,
            "executor_capabilities": capabilities,
        }
        # 核心进程版本号，由启动方（如桌面端）通过环境变量注入，便于与软件本体版本对比
        core_version = os.environ.get("FLOPDESKTOP_CORE_VERSION", "").strip() or None
        if core_version is not None:
            out["core_version"] = core_version
        return out

    def set_executor_offline(self) -> Dict[str, Any]:
        session = self.store.load()
        if not session:
            with self._executor_lock:
                self._executor_state["registered"] = False
            return {"ok": True, "reported": False, "reason": "no_session"}

        device = self._device_info()
        now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        try:
            self.executor_remote.offline_executor(
                base_url=session.server_base_url,
                access_token=session.access_token,
                user_id=session.user_id,
                device_id=device["device_id"],
            )
            with self._executor_lock:
                self._executor_state["registered"] = False
                self._executor_state["last_success_at"] = now
                self._executor_state["last_error"] = None
            return {"ok": True, "reported": True, "device_id": device["device_id"]}
        except RuntimeErrorResponse as exc:
            with self._executor_lock:
                self._executor_state["last_error"] = f"{exc.status_code}: {exc.detail}"
            return {"ok": False, "reported": False, "error": f"{exc.status_code}: {exc.detail}"}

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

        return self.client_remote.submit_sensitive_review_decision(
            base_url=session.server_base_url,
            access_token=session.access_token,
            conversation_id=conversation_id,
            device_id=session.device_id,
            review_id=review_id,
            decision=decision,
        )

    def get_executor_config(self) -> Dict[str, Any]:
        config = self.config_store.load()
        return {"ok": True, "config": config}

    def set_executor_config(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        current = self.config_store.load()
        next_config: Dict[str, Any] = dict(current)

        if "workspace_root" in payload:
            workspace_root = str(payload.get("workspace_root") or "").strip()
            if not workspace_root:
                raise RuntimeErrorResponse(400, "workspace_root cannot be empty")
            next_config["workspace_root"] = str(Path(os.path.expanduser(workspace_root)).resolve())

        if "allowed_commands" in payload:
            next_config["allowed_commands"] = normalize_allowed_commands(payload.get("allowed_commands"))

        if "sensitive_command_rules" in payload:
            next_config["sensitive_command_rules"] = normalize_sensitive_rules(payload.get("sensitive_command_rules"))

        if "allow_paths_outside_workspace" in payload:
            next_config["allow_paths_outside_workspace"] = bool(payload.get("allow_paths_outside_workspace"))

        saved = self.config_store.save(next_config)
        # 立即通知服务器更新执行端信息（含 workspace_root），便于 agent 使用最新工作区
        try:
            self._touch_executor_presence(force_register=True)
        except Exception:
            pass
        return {"ok": True, "config": saved}

    def _workspace_root(self) -> Path:
        config = self.config_store.load()
        workspace_root = Path(os.path.expanduser(config["workspace_root"])).resolve()
        workspace_root.mkdir(parents=True, exist_ok=True)
        return workspace_root

    def _resolve_workspace_path(self, raw_path: str) -> Path:
        workspace_root = self._workspace_root()
        if not raw_path.strip():
            resolved = workspace_root
        else:
            candidate = Path(os.path.expanduser(raw_path))
            if not candidate.is_absolute():
                candidate = workspace_root / candidate
            resolved = candidate.resolve()
        config = self.config_store.load()
        allow_outside = bool(config.get("allow_paths_outside_workspace", False))
        if not allow_outside and resolved != workspace_root and workspace_root not in resolved.parents:
            raise RuntimeErrorResponse(403, "Path is outside workspace root")
        return resolved

    def _scan_sensitive_command(self, command: str, rules: List[Dict[str, str]]) -> List[Dict[str, str]]:
        matched: List[Dict[str, str]] = []
        normalized = (command or "").strip()
        if not normalized:
            return matched
        for rule in rules:
            pattern = str(rule.get("pattern") or "").strip()
            if not pattern:
                continue
            try:
                if re.search(pattern, normalized, flags=re.IGNORECASE):
                    matched.append(
                        {
                            "id": str(rule.get("id") or ""),
                            "label": str(rule.get("label") or ""),
                            "risk": str(rule.get("risk") or "medium"),
                            "pattern": pattern,
                        }
                    )
            except re.error:
                continue
        return matched

    def exec_workspace_command(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        self._cancel_all_event.clear()
        command = str(payload.get("command") or "").strip()
        if not command:
            raise RuntimeErrorResponse(400, "command is required")
        cwd_input = str(payload.get("cwd") or "").strip()
        timeout_seconds = int(payload.get("timeout_seconds") or 120)
        timeout_seconds = max(1, min(timeout_seconds, 600))
        double_check_approved = bool(payload.get("__double_check_approved"))

        try:
            argv = shlex.split(command)
        except ValueError as exc:
            raise RuntimeErrorResponse(400, f"Invalid command format: {exc}") from exc
        if not argv:
            raise RuntimeErrorResponse(400, "command is empty")
        config = self.config_store.load()
        allowed_commands = set(normalize_allowed_commands(config.get("allowed_commands")))
        executable = Path(argv[0]).name
        if executable not in allowed_commands:
            raise RuntimeErrorResponse(403, f"Command '{executable}' is not allowed")

        cwd_path = self._resolve_workspace_path(cwd_input)
        sensitive_rules = normalize_sensitive_rules(config.get("sensitive_command_rules"))
        matched_rules = self._scan_sensitive_command(command, sensitive_rules)
        if matched_rules and not double_check_approved:
            has_high_risk = any(str(item.get("risk")) == "high" for item in matched_rules)
            decision = "need_confirm_after_warning" if has_high_risk else "need_confirm"
            advice = (
                "High-risk command detected. Verify target scope before approving execution."
                if has_high_risk
                else "Potentially destructive command detected. Confirm intent before execution."
            )
            return {
                "ok": False,
                "requires_double_check": True,
                "decision": decision,
                "reason": "Local executor policy requires cloud review before running this sensitive command.",
                "advice": advice,
                "command": command,
                "cwd": str(cwd_path),
                "matched_rules": matched_rules,
            }
        proc: Optional[subprocess.Popen] = None
        stdout_chunks: List[str] = []
        stderr_chunks: List[str] = []
        start_time = time.time()
        try:
            proc = subprocess.Popen(  # noqa: S603
                argv,
                cwd=str(cwd_path),
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            with self._active_process_lock:
                self._active_process = proc

            while True:
                if self._cancel_all_event.is_set():
                    try:
                        proc.terminate()
                    except Exception:
                        pass
                    raise RuntimeErrorResponse(499, "Command cancelled by user")

                if (time.time() - start_time) > timeout_seconds:
                    try:
                        proc.terminate()
                    except Exception:
                        pass
                    raise RuntimeErrorResponse(504, f"Command timed out after {timeout_seconds}s")

                if proc.poll() is not None:
                    break
                time.sleep(0.1)

            out, err = proc.communicate(timeout=5)
            if out:
                stdout_chunks.append(out)
            if err:
                stderr_chunks.append(err)
        except FileNotFoundError as exc:
            raise RuntimeErrorResponse(500, f"Command not found: {executable}") from exc
        except subprocess.TimeoutExpired as exc:
            raise RuntimeErrorResponse(504, f"Command timed out after {timeout_seconds}s") from exc
        finally:
            with self._active_process_lock:
                self._active_process = None

        return {
            "ok": True,
            "command": command,
            "argv": argv,
            "cwd": str(cwd_path),
            "exit_code": int(proc.returncode if proc is not None and proc.returncode is not None else 1),
            "stdout": ("".join(stdout_chunks) or "")[-12000:],
            "stderr": ("".join(stderr_chunks) or "")[-12000:],
        }

    def list_workspace_files(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        path_input = str(payload.get("path") or payload.get("file_path") or "").strip()
        max_depth = int(payload.get("max_depth") or 2)
        max_depth = max(0, min(max_depth, 6))

        base_path = self._resolve_workspace_path(path_input)
        if not base_path.exists():
            raise RuntimeErrorResponse(404, "Path does not exist")
        if not base_path.is_dir():
            raise RuntimeErrorResponse(400, "Path is not a directory")

        entries: List[Dict[str, Any]] = []
        base_depth = len(base_path.parts)
        for root, dirs, files in os.walk(base_path):
            current = Path(root)
            depth = len(current.parts) - base_depth
            if depth > max_depth:
                dirs[:] = []
                continue

            dirs[:] = [d for d in dirs if not d.startswith(".git")]
            for d in dirs:
                p = current / d
                entries.append(
                    {"path": str(p.relative_to(base_path)), "type": "dir", "depth": depth + 1}
                )
            for f in files:
                p = current / f
                entries.append(
                    {"path": str(p.relative_to(base_path)), "type": "file", "depth": depth + 1}
                )
            if len(entries) >= 1200:
                break

        return {"ok": True, "base_path": str(base_path), "entries": entries[:1200]}

    def write_workspace_text(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        path_input = str(payload.get("path") or payload.get("file_path") or "").strip()
        if not path_input:
            raise RuntimeErrorResponse(400, "path or file_path is required")
        content = payload.get("content")
        if content is None:
            raise RuntimeErrorResponse(400, "content is required")
        if not isinstance(content, str):
            content = str(content)

        target_path = self._resolve_workspace_path(path_input)
        try:
            target_path.parent.mkdir(parents=True, exist_ok=True)
            target_path.write_text(content, encoding="utf-8")
        except Exception as exc:
            raise RuntimeErrorResponse(500, f"Failed to write file: {exc}") from exc

        return {"ok": True, "path": str(target_path), "message": "File written."}

    def edit_workspace_text(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        path_input = str(payload.get("path") or payload.get("file_path") or "").strip()
        if not path_input:
            raise RuntimeErrorResponse(400, "path or file_path is required")
        old_text = payload.get("old_string") or payload.get("oldText")
        if old_text is None:
            raise RuntimeErrorResponse(400, "old_string or oldText is required")
        if not isinstance(old_text, str):
            old_text = str(old_text)
        if "new_string" in payload:
            new_text = payload["new_string"]
        elif "newText" in payload:
            new_text = payload["newText"]
        else:
            raise RuntimeErrorResponse(400, "new_string or newText is required")
        if not isinstance(new_text, str):
            new_text = str(new_text)

        target_path = self._resolve_workspace_path(path_input)
        if not target_path.exists():
            raise RuntimeErrorResponse(404, "File does not exist")
        if not target_path.is_file():
            raise RuntimeErrorResponse(400, "Path is not a file")

        try:
            content = target_path.read_text(encoding="utf-8")
        except Exception as exc:
            raise RuntimeErrorResponse(500, f"Failed to read file: {exc}") from exc

        if old_text not in content:
            raise RuntimeErrorResponse(400, "old_string not found in file (exact match required)")

        new_content = content.replace(old_text, new_text, 1)
        try:
            target_path.write_text(new_content, encoding="utf-8")
        except Exception as exc:
            raise RuntimeErrorResponse(500, f"Failed to write file: {exc}") from exc

        return {"ok": True, "path": str(target_path), "message": "Edit applied."}

    def read_workspace_text(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        path_input = str(payload.get("path") or payload.get("file_path") or "").strip()
        if not path_input:
            raise RuntimeErrorResponse(400, "path or file_path is required")
        max_bytes = int(payload.get("max_bytes") or 200000)
        max_bytes = max(1000, min(max_bytes, 500000))
        offset_line = payload.get("offset")
        limit_line = payload.get("limit")
        if offset_line is not None:
            offset_line = int(offset_line) if isinstance(offset_line, (int, float)) else 1
            offset_line = max(1, offset_line)
        if limit_line is not None:
            limit_line = int(limit_line) if isinstance(limit_line, (int, float)) else 0
            limit_line = max(0, min(limit_line, 10000))

        target_path = self._resolve_workspace_path(path_input)
        if not target_path.exists():
            raise RuntimeErrorResponse(404, "File does not exist")
        if not target_path.is_file():
            raise RuntimeErrorResponse(400, "Path is not a file")

        try:
            content = run_summary.safe_read_text(target_path, max_bytes=max_bytes)
        except Exception as exc:
            raise RuntimeErrorResponse(500, f"Failed to read file: {exc}") from exc

        truncated = target_path.stat().st_size > max_bytes
        if offset_line is not None or (limit_line is not None and limit_line > 0):
            lines = content.splitlines()
            start = (offset_line - 1) if offset_line is not None else 0
            end = (start + limit_line) if limit_line and limit_line > 0 else len(lines)
            content = "\n".join(lines[start:end])
            if end < len(lines):
                content += f"\n\n[Use offset={end + 1} to continue.]"

        return {
            "ok": True,
            "path": str(target_path),
            "content": content,
            "truncated": truncated,
        }

    def detect_project_run_summary(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        project_path_input = str(payload.get("project_path") or "").strip()
        if not project_path_input:
            raise RuntimeErrorResponse(400, "project_path is required")
        project_path = self._resolve_workspace_path(project_path_input)
        if not project_path.exists() or not project_path.is_dir():
            raise RuntimeErrorResponse(404, "project_path does not exist or is not directory")

        summary = run_summary.build_run_summary(project_path)
        return {"ok": True, "project_path": str(project_path), "run_summary": summary}

    def run_cursor_agent(
        self, payload: Dict[str, Any], task_context: Optional[Dict[str, Any]] = None
    ) -> Dict[str, Any]:
        """Run Cursor CLI agent in the workspace. When task_context is set, streams assistant text to server."""
        cursor_exe = cursor_cli.cursor_cli_path()
        if not cursor_exe:
            raise RuntimeErrorResponse(503, "Cursor CLI is not available on this executor (cursor not in PATH)")
        prompt = str(payload.get("prompt") or "").strip()
        if not prompt:
            raise RuntimeErrorResponse(400, "prompt is required for local_cursor_agent")
        cwd_input = str(payload.get("cwd") or "").strip()
        stream_idle_timeout_seconds = int(payload.get("stream_idle_timeout_seconds") or 300)
        stream_idle_timeout_seconds = max(60, min(stream_idle_timeout_seconds, 600))
        max_total_seconds = int(payload.get("timeout_seconds") or 0)
        max_total_seconds = max(0, min(max_total_seconds, 7200))  # 0 = no cap
        cwd_path = self._resolve_workspace_path(cwd_input)
        if not cwd_path.exists() or not cwd_path.is_dir():
            raise RuntimeErrorResponse(404, f"Workspace path does not exist or is not a directory: {cwd_path}")

        resume_session_id = str(payload.get("resume_session_id") or "").strip() or None
        model = str(payload.get("model") or "auto").strip()
        argv = [
            cursor_exe, "agent", "chat",
            "--trust",
            "--model", model,
            "-p", "--output-format", "stream-json", "--stream-partial-output",
        ]
        if resume_session_id:
            argv.extend(["--resume", resume_session_id])
        argv.append(prompt)
        proc: Optional[subprocess.Popen] = None
        stdout_chunks: List[str] = []
        stderr_chunks: List[str] = []
        start_time = time.time()
        stream_shared: Dict[str, Any] = {
            "raw_stdout": [],
            "stderr": [],
            "last_chunk_time": start_time,
            "session_id": None,
        }
        reader_thread: Optional[threading.Thread] = None
        try:
            proc = subprocess.Popen(
                argv,
                cwd=str(cwd_path),
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            with self._active_process_lock:
                self._active_process = proc

            use_stream = bool(
                task_context
                and isinstance(task_context, dict)
                and str(task_context.get("task_id") or "").strip()
                and str(task_context.get("user_id") or "").strip()
                and str(task_context.get("device_id") or "").strip()
            )
            if use_stream:
                task_id = str(task_context.get("task_id") or "").strip()
                user_id_tc = str(task_context.get("user_id") or "").strip()
                device_id_tc = str(task_context.get("device_id") or "").strip()
                session = self.store.load()
                if session:

                    def _read_stdout_and_stream() -> None:
                        # 批量发送：每 20ms 或累积约 2KB 才 POST 一次，减少「每 chunk 一次 HTTP」带来的延迟
                        batch_interval = 0.02
                        batch_max_chars = 2048
                        batch: List[str] = []
                        batch_at = 0.0

                        def _flush() -> None:
                            nonlocal batch_at
                            if not batch:
                                return
                            try:
                                combined = "".join(batch)
                                batch.clear()
                                self.executor_remote.post_task_stream_chunk(
                                    base_url=session.server_base_url,
                                    access_token=session.access_token,
                                    user_id=user_id_tc,
                                    device_id=device_id_tc,
                                    task_id=task_id,
                                    chunk=combined,
                                )
                                stream_shared["last_chunk_time"] = time.time()
                            except Exception:
                                pass
                            batch_at = time.time()

                        try:
                            for line in iter(proc.stdout.readline, ""):
                                stream_shared["raw_stdout"].append(line)
                                stripped = line.strip()
                                if not stripped:
                                    continue
                                try:
                                    obj = json.loads(stripped)
                                    if not stream_shared.get("session_id"):
                                        sid = obj.get("session_id")
                                        if isinstance(sid, str) and sid:
                                            stream_shared["session_id"] = sid
                                    to_send: Optional[str] = None
                                    if obj.get("type") == "assistant":
                                        msg = obj.get("message")
                                        if isinstance(msg, dict):
                                            content = msg.get("content")
                                            if isinstance(content, list) and content:
                                                first = content[0]
                                                if isinstance(first, dict):
                                                    text = first.get("text")
                                                    if isinstance(text, str) and text:
                                                        to_send = text
                                    elif obj.get("type") == "tool_call" and obj.get("subtype") == "started":
                                        to_send = cursor_cli.format_cursor_tool_call_step(obj)
                                    if to_send:
                                        batch.append(to_send)
                                        now = time.time()
                                        if (
                                            now - batch_at >= batch_interval
                                            or sum(len(s) for s in batch) >= batch_max_chars
                                        ):
                                            _flush()
                                except (json.JSONDecodeError, TypeError):
                                    pass
                            _flush()
                        except Exception:
                            pass
                        try:
                            _flush()
                        except Exception:
                            pass

                    reader_thread = threading.Thread(target=_read_stdout_and_stream, daemon=True)
                    reader_thread.start()

            while True:
                if self._cancel_all_event.is_set():
                    try:
                        proc.terminate()
                    except Exception:
                        pass
                    raise RuntimeErrorResponse(499, "Cursor agent task cancelled by user")

                now = time.time()
                if (now - stream_shared["last_chunk_time"]) >= stream_idle_timeout_seconds:
                    try:
                        proc.terminate()
                    except Exception:
                        pass
                    break
                if max_total_seconds > 0 and (now - start_time) >= max_total_seconds:
                    try:
                        proc.terminate()
                    except Exception:
                        pass
                    break

                if proc.poll() is not None:
                    break
                time.sleep(0.2)

            if use_stream and reader_thread is not None and reader_thread.is_alive():
                reader_thread.join(timeout=15)
            if use_stream and stream_shared["raw_stdout"]:
                raw_stdout = "".join(stream_shared["raw_stdout"])
                stdout_chunks.append(raw_stdout)
                try:
                    err_rest = (proc.stderr.read() or "") if proc.stderr else ""
                    if err_rest:
                        stderr_chunks.append(err_rest)
                except Exception:
                    pass
            else:
                out, err = proc.communicate(timeout=10)
                if out:
                    stdout_chunks.append(out)
                if err:
                    stderr_chunks.append(err)
            exit_code = int(proc.returncode if proc.returncode is not None else -1)
        except subprocess.TimeoutExpired:
            try:
                proc.terminate()
            except Exception:
                pass
            raise RuntimeErrorResponse(
                504, "Cursor agent task timed out (stream idle or max total)."
            ) from None
        except FileNotFoundError:
            raise RuntimeErrorResponse(503, "Cursor CLI executable not found") from None
        finally:
            with self._active_process_lock:
                self._active_process = None

        raw_stdout = "".join(stdout_chunks) or ""
        stderr_str = ("".join(stderr_chunks) or "")[-24000:]
        # 从 stream-json 中提取 session_id（用于多轮 resume 与持久化）
        session_id = None
        if use_stream and stream_shared.get("session_id"):
            session_id = stream_shared.get("session_id")
        if not session_id:
            session_id = cursor_cli.extract_cursor_session_id(raw_stdout)
        if session_id and exit_code == 0:
            cursor_cli.persist_cursor_session(cwd_path, cwd_input or ".", session_id, prompt)
        # 从 stream-json 中提取助手正文（type==assistant 的 message.content[0].text 拼接），供模型/用户使用
        stdout_str = cursor_cli.extract_cursor_stream_json_text(raw_stdout)
        if not stdout_str:
            stdout_str = raw_stdout[-24000:]
        else:
            stdout_str = stdout_str[-24000:]
        result: Dict[str, Any] = {
            "ok": exit_code == 0,
            "stdout": stdout_str,
            "stderr": stderr_str,
            "exit_code": exit_code,
            "cwd": str(cwd_path),
        }
        if session_id:
            result["session_id"] = session_id
        return result

    def list_cursor_agent_sessions(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        """列出本执行端上、指定工作目录下已持久化的 Cursor 会话（供「按描述找会话」用）。"""
        if not cursor_cli.cursor_cli_available():
            raise RuntimeErrorResponse(503, "Cursor CLI is not available on this executor")
        cwd_input = str(payload.get("cwd") or "").strip()
        limit = int(payload.get("limit") or 20)
        limit = max(1, min(limit, 100))
        cwd_path = self._resolve_workspace_path(cwd_input)
        if not cwd_path.exists() or not cwd_path.is_dir():
            raise RuntimeErrorResponse(404, f"Workspace path does not exist or is not a directory: {cwd_path}")
        path = cwd_path / ".flops" / "cursor_sessions.jsonl"
        sessions: List[Dict[str, Any]] = []
        if path.is_file():
            try:
                with open(path, "r", encoding="utf-8") as f:
                    for line in f:
                        line = line.strip()
                        if not line:
                            continue
                        try:
                            sessions.append(json.loads(line))
                        except (json.JSONDecodeError, TypeError):
                            continue
            except OSError:
                pass
        # 按时间倒序（新在前），取 limit 条
        sessions = sessions[-limit:][::-1]
        return {"ok": True, "cwd": cwd_input or ".", "sessions": sessions}

    def prepare_chat_stream(
        self, payload: Dict[str, Any]
    ) -> Tuple[Session, str, Generator[Dict[str, Any], None, None]]:
        session = self._load_session_or_raise()
        message = (payload.get("message") or "").strip()
        conversation_id = (payload.get("conversation_id") or "").strip()
        regenerate = payload.get("regenerate") is True
        if not regenerate and not message:
            raise RuntimeErrorResponse(400, "message is required")
        if regenerate and not conversation_id:
            raise RuntimeErrorResponse(400, "conversation_id is required for regenerate")

        if not conversation_id:
            created = self.client_remote.create_conversation(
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
        event_iter = self.client_remote.iter_chat_events(
            base_url=session.server_base_url,
            access_token=session.access_token,
            conversation_id=conversation_id,
            message=message,
            device_id=session.device_id,
            regenerate=regenerate,
            after_user_index=after_user_index,
        )
        return session, conversation_id, event_iter

    def upload_flowdoc_snapshot(self, doc_id: str, snapshot_bytes: bytes) -> Dict[str, Any]:
        """上传 FlowDoc 文档快照到 Flops 服务器（经代理转发到 FlowDoc）。"""
        session = self._load_session_or_raise()
        return self.client_remote.upload_flowdoc_snapshot(
            base_url=session.server_base_url,
            access_token=session.access_token,
            doc_id=doc_id,
            snapshot_bytes=snapshot_bytes,
        )

    def _touch_executor_presence(self, force_register: bool = False) -> None:
        session = self.store.load()
        if not session:
            return
        device = self._device_info()
        capabilities = [
            "executor.command.exec",
            "executor.files.list",
            "executor.files.read",
            "executor.files.write",
            "executor.project.run_summary",
        ]
        if cursor_cli.cursor_cli_available():
            capabilities.append("executor.cursor.agent")
        now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        with self._executor_lock:
            registered = bool(self._executor_state.get("registered"))
            self._executor_state["last_attempt_at"] = now
        try:
            if force_register or not registered:
                self.executor_remote.register_executor(
                    base_url=session.server_base_url,
                    access_token=session.access_token,
                    user_id=session.user_id,
                    device_id=device["device_id"],
                    device_name=device["device_name"],
                    workspace_root=device["workspace_root"],
                    capabilities=capabilities,
                )
            else:
                self.executor_remote.heartbeat_executor(
                    base_url=session.server_base_url,
                    access_token=session.access_token,
                    user_id=session.user_id,
                    device_id=device["device_id"],
                    capabilities=capabilities,
                )
            with self._executor_lock:
                self._executor_state["registered"] = True
                self._executor_state["last_success_at"] = now
                self._executor_state["last_error"] = None
        except RuntimeErrorResponse as exc:
            with self._executor_lock:
                self._executor_state["registered"] = False
                self._executor_state["last_error"] = f"{exc.status_code}: {exc.detail}"

    def _run_local_tool_task(
        self, tool_name: str, arguments: Dict[str, Any], task: Optional[Dict[str, Any]] = None
    ) -> Dict[str, Any]:
        if tool_name == "local_exec_command":
            return self.exec_workspace_command(arguments)
        if tool_name == "local_list_files":
            return self.list_workspace_files(arguments)
        if tool_name == "local_read_file":
            return self.read_workspace_text(arguments)
        if tool_name == "local_write_file":
            return self.write_workspace_text(arguments)
        if tool_name == "local_edit_file":
            return self.edit_workspace_text(arguments)
        if tool_name == "local_detect_run_summary":
            return self.detect_project_run_summary(arguments)
        if tool_name == "local_cursor_agent":
            return self.run_cursor_agent(arguments, task_context=task)
        if tool_name == "local_cursor_agent_list_sessions":
            return self.list_cursor_agent_sessions(arguments)
        raise RuntimeErrorResponse(400, f"Unknown local tool: {tool_name}")

    def _pull_and_execute_one_remote_task(self) -> None:
        session = self.store.load()
        if not session:
            return
        device = self._device_info()
        try:
            pulled = self.executor_remote.pull_executor_task(
                base_url=session.server_base_url,
                access_token=session.access_token,
                user_id=session.user_id,
                device_id=device["device_id"],
            )
        except RuntimeErrorResponse as exc:
            # Cloud may not support task APIs yet; keep silent but observable.
            with self._executor_lock:
                self._executor_state["last_error"] = f"{exc.status_code}: {exc.detail}"
            return

        task = pulled.get("task") if isinstance(pulled, dict) else None
        if not task:
            return

        task_id = str(task.get("task_id") or "")
        tool_name = str(task.get("tool_name") or "")
        arguments = task.get("arguments")
        if not isinstance(arguments, dict):
            arguments = {}

        try:
            result = self._run_local_tool_task(tool_name, arguments, task=task)
            self.executor_remote.submit_executor_task_result(
                base_url=session.server_base_url,
                access_token=session.access_token,
                user_id=session.user_id,
                device_id=device["device_id"],
                task_id=task_id,
                status="completed",
                result=result,
            )
        except Exception as exc:  # noqa: BLE001
            self.executor_remote.submit_executor_task_result(
                base_url=session.server_base_url,
                access_token=session.access_token,
                user_id=session.user_id,
                device_id=device["device_id"],
                task_id=task_id,
                status="failed",
                error=str(exc),
            )

    def start_executor_presence_loop(self) -> None:
        if self._executor_thread and self._executor_thread.is_alive():
            return

        def _loop() -> None:
            # Keep trying; cloud may not support endpoints yet.
            while not self._stop_event.is_set():
                try:
                    self._touch_executor_presence(force_register=False)
                    # Process at most one remote task per cycle.
                    self._pull_and_execute_one_remote_task()
                except Exception:
                    pass
                self._stop_event.wait(2)

        self._executor_thread = threading.Thread(target=_loop, name="executor-presence", daemon=True)
        self._executor_thread.start()

    def stop_executor_presence_loop(self) -> None:
        self._stop_event.set()


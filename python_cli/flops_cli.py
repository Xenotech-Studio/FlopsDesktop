#!/usr/bin/env python3
"""Flops CLI entrypoint (talks to local python core runtime only)."""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Dict, Optional


RUNTIME_BASE_URL = "http://127.0.0.1:18300"
ROOT_DIR = Path(__file__).resolve().parents[1]
RUNTIME_SCRIPT = ROOT_DIR / "python_core" / "runtime.py"


def _runtime_binary_names() -> list[str]:
    if sys.platform.startswith("win"):
        return ["flops-core.exe", "flops-runtime.exe"]
    return ["flops-core", "flops-runtime"]


def _runtime_binary_candidates() -> list[Path]:
    names = _runtime_binary_names()
    candidates: list[Path] = []
    current_dir = Path(__file__).resolve().parent
    executable_dir = Path(sys.executable).resolve().parent if getattr(sys, "frozen", False) else current_dir

    for name in names:
        candidates.append(executable_dir / name)
        candidates.append(executable_dir / "flops-core" / name)
        candidates.append(executable_dir.parent / "flops-core" / name)
        candidates.append(executable_dir.parent / "runtime" / "flops-core" / name)
    for name in names:
        candidates.append(ROOT_DIR / "build" / "runtime" / sys.platform / name)
        candidates.append(ROOT_DIR / "build" / "runtime" / sys.platform / "flops-core" / name)
    for name in names:
        candidates.append(ROOT_DIR / "build" / "runtime" / name)
        candidates.append(ROOT_DIR / "build" / "runtime" / "flops-core" / name)

    # Deduplicate by resolved string path while preserving order.
    seen = set()
    deduped: list[Path] = []
    for candidate in candidates:
        key = str(candidate)
        if key in seen:
            continue
        seen.add(key)
        deduped.append(candidate)
    return deduped


def _locate_runtime_binary() -> Optional[Path]:
    for candidate in _runtime_binary_candidates():
        if candidate.exists() and candidate.is_file():
            return candidate
    return None


def _request(
    path: str,
    method: str = "GET",
    payload: Optional[Dict[str, Any]] = None,
    timeout: int = 120,
) -> Dict[str, Any]:
    data = None
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")

    req = urllib.request.Request(
        url=f"{RUNTIME_BASE_URL}{path}",
        data=data,
        headers={"Content-Type": "application/json"},
        method=method,
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        raw = resp.read().decode("utf-8")
    return json.loads(raw) if raw else {}


def _runtime_healthy() -> bool:
    try:
        req = urllib.request.Request(url=f"{RUNTIME_BASE_URL}/health", method="GET")
        with urllib.request.urlopen(req, timeout=1) as resp:
            return resp.status == 200
    except Exception:
        return False


def ensure_runtime() -> None:
    if _runtime_healthy():
        return

    runtime_binary = _locate_runtime_binary()
    if runtime_binary:
        launch_cmd = [str(runtime_binary)]
    else:
        python_cmd = sys.executable or ("python" if sys.platform.startswith("win") else "python3")
        launch_cmd = [python_cmd, str(RUNTIME_SCRIPT)]

    subprocess.Popen(  # noqa: S603
        launch_cmd,
        cwd=str(ROOT_DIR),
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        stdin=subprocess.DEVNULL,
        start_new_session=True,
    )

    for _ in range(30):
        if _runtime_healthy():
            return
        time.sleep(0.2)

    raise RuntimeError("Python core runtime did not start in time")


def print_json(payload: Dict[str, Any]) -> None:
    print(json.dumps(payload, ensure_ascii=False, indent=2))


def run_login(args: argparse.Namespace) -> int:
    ensure_runtime()
    try:
        resp = _request(
            "/core/auth/login",
            method="POST",
            payload={
                "user_id": args.user_id,
                "password": args.password,
                "server_base_url": args.server,
                "device_name": args.device_name,
            },
        )
        print_json(resp)
        return 0
    except urllib.error.HTTPError as exc:
        print(exc.read().decode("utf-8"), file=sys.stderr)
        return 1


def run_logout() -> int:
    ensure_runtime()
    try:
        print_json(_request("/core/auth/logout", method="POST", payload={}))
        return 0
    except urllib.error.HTTPError as exc:
        print(exc.read().decode("utf-8"), file=sys.stderr)
        return 1


def run_session() -> int:
    ensure_runtime()
    try:
        print_json(_request("/core/auth/session", method="GET"))
        return 0
    except urllib.error.HTTPError as exc:
        print(exc.read().decode("utf-8"), file=sys.stderr)
        return 1


def run_model(args: argparse.Namespace) -> int:
    """查询当前登录用户在服务器上使用的模型配置（需先 login）。"""
    ensure_runtime()
    try:
        resp = _request("/core/models/config", method="GET")
        if getattr(args, "json", False):
            print_json(resp)
        else:
            selected = resp.get("selected_model") or resp.get("default_model") or ""
            label = resp.get("selected_model_label") or selected
            if selected:
                print(f"当前模型: {label}")
                print(f"模型 ID:  {selected}")
            else:
                print_json(resp)
        return 0
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8")
        if exc.code == 401:
            print("未登录或已过期，请先执行: flops login --user-id <id> --password <pwd> [--server <url>]", file=sys.stderr)
        print(body, file=sys.stderr)
        return 1


def run_allowlist(args: argparse.Namespace) -> int:
    """查看或设置当前用户的模型 allowlist（需先 login，由 core 代理到服务端）。"""
    ensure_runtime()
    try:
        if getattr(args, "set_ids", None) is not None:
            ids_raw = args.set_ids
            model_ids = [s.strip() for s in (ids_raw.split(",") if isinstance(ids_raw, str) else ids_raw) if s.strip()]
            if not model_ids:
                print("请至少提供一个模型 ID，例如: flops allowlist --set openrouter/qwen/qwen-plus,openrouter/free", file=sys.stderr)
                return 1
            resp = _request("/core/models/allowlist", method="POST", payload={"model_ids": model_ids})
            if getattr(args, "json", False):
                print_json(resp)
            else:
                print(resp.get("message", "Allowlist 已更新"))
                print("当前 allowlist:", resp.get("allowlist_ids", []))
            return 0
        resp = _request("/core/models/config", method="GET")
        if getattr(args, "json", False):
            print_json(resp)
        else:
            ids = resp.get("allowlist_ids") or []
            all_models = resp.get("all_models") or {}
            print("当前 allowlist（下拉框中可见的模型）:")
            for mid in ids:
                label = next((k for k, v in all_models.items() if v == mid), mid)
                print(f"  - {label}: {mid}")
            if not ids:
                print("  (空，将使用服务端默认)")
        return 0
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8")
        if exc.code == 401:
            print("未登录或已过期，请先执行: flops login --user-id <id> --password <pwd> [--server <url>]", file=sys.stderr)
        print(body, file=sys.stderr)
        return 1


def run_chat(args: argparse.Namespace) -> int:
    ensure_runtime()
    payload = {"message": args.message}
    if args.conversation_id:
        payload["conversation_id"] = args.conversation_id
    try:
        resp = _request("/core/chat/send", method="POST", payload=payload, timeout=240)
        answer = resp.get("assistant_message", "")
        if args.json:
            print_json(resp)
        else:
            print(answer)
            if resp.get("conversation_id"):
                print(f"\n[conversation_id] {resp['conversation_id']}")
        return 0
    except urllib.error.HTTPError as exc:
        print(exc.read().decode("utf-8"), file=sys.stderr)
        return 1


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Flops CLI (core-backed)")
    sub = parser.add_subparsers(dest="command", required=True)

    login = sub.add_parser("login", help="Login via python core")
    login.add_argument("--user-id", required=True)
    login.add_argument("--password", required=True)
    login.add_argument("--server", default="http://flops.xenotech.studio/")
    login.add_argument("--device-name", default="FlopsDesktopCLI")

    sub.add_parser("logout", help="Clear local session")
    sub.add_parser("session", help="Show current local session")

    model = sub.add_parser("model", help="Show current user's model config (requires login)")
    model.add_argument("--json", action="store_true", help="Output full JSON")

    allowlist = sub.add_parser("allowlist", help="View or set model allowlist (requires login)")
    allowlist.add_argument("--set", dest="set_ids", metavar="IDS", help="Comma-separated model IDs to set as allowlist")
    allowlist.add_argument("--json", action="store_true", help="Output full JSON")

    chat = sub.add_parser("chat", help="Send one chat message")
    chat.add_argument("--message", required=True)
    chat.add_argument("--conversation-id")
    chat.add_argument("--json", action="store_true")
    return parser


def main() -> int:
    parser = build_parser()
    args = parser.parse_args()

    if args.command == "login":
        return run_login(args)
    if args.command == "logout":
        return run_logout()
    if args.command == "session":
        return run_session()
    if args.command == "model":
        return run_model(args)
    if args.command == "allowlist":
        return run_allowlist(args)
    if args.command == "chat":
        return run_chat(args)
    parser.print_help()
    return 1


if __name__ == "__main__":
    raise SystemExit(main())

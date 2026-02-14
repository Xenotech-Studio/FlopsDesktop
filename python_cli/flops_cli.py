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
RUNTIME_SCRIPT = ROOT_DIR / "python_core" / "runtime_server.py"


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

    python_cmd = sys.executable or ("python" if sys.platform.startswith("win") else "python3")
    subprocess.Popen(  # noqa: S603
        [python_cmd, str(RUNTIME_SCRIPT)],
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
            "/v1/auth/login",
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
        print_json(_request("/v1/auth/logout", method="POST", payload={}))
        return 0
    except urllib.error.HTTPError as exc:
        print(exc.read().decode("utf-8"), file=sys.stderr)
        return 1


def run_session() -> int:
    ensure_runtime()
    try:
        print_json(_request("/v1/auth/session", method="GET"))
        return 0
    except urllib.error.HTTPError as exc:
        print(exc.read().decode("utf-8"), file=sys.stderr)
        return 1


def run_chat(args: argparse.Namespace) -> int:
    ensure_runtime()
    payload = {"message": args.message}
    if args.conversation_id:
        payload["conversation_id"] = args.conversation_id
    try:
        resp = _request("/v1/chat/send", method="POST", payload=payload, timeout=240)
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
    if args.command == "chat":
        return run_chat(args)
    parser.print_help()
    return 1


if __name__ == "__main__":
    raise SystemExit(main())

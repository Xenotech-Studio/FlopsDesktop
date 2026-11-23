#!/usr/bin/env python3
"""Isolated test server for cobrowser_proxy_preference end-to-end verification.

Runs ONLY against a disposable SQLite file under /tmp/flops-probe-* and an in-memory
test token table (no production DB, no Redis, no port forwarding).
"""
from __future__ import annotations

import asyncio
import json
import os
import sys
from pathlib import Path
from typing import Any, Dict, List

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "backend"))
sys.path.insert(0, str(ROOT / "backend" / "flops_agent" / "src"))

DB_PATH = Path(os.environ["PROBE_SQLITE_PATH"]).resolve()
AUDIT_PATH = Path(os.environ["PROBE_AUDIT_PATH"]).resolve()
PORT = int(os.environ.get("PROBE_PORT", "0"))

if not str(DB_PATH).startswith("/tmp/flops-probe-") and not str(DB_PATH).startswith("/private/tmp/flops-probe-"):
    raise RuntimeError(f"Refusing non-isolated DB path: {DB_PATH}")

# Provide a disposable transport key and config stub so the probe never reads config.py or backend/secrets/.
from types import ModuleType  # noqa: E402
from cryptography.hazmat.primitives import serialization  # noqa: E402
from cryptography.hazmat.primitives.asymmetric import rsa  # noqa: E402

_disp_key_path = DB_PATH.parent / "disposable_transport.pem"
if not _disp_key_path.exists():
    _k = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    _disp_key_path.write_bytes(
        _k.private_bytes(
            encoding=serialization.Encoding.PEM,
            format=serialization.PrivateFormat.PKCS8,
            encryption_algorithm=serialization.NoEncryption(),
        )
    )
_stub_cfg = ModuleType("config")
setattr(_stub_cfg, "FLOPS_TRANSPORT_PRIVATE_KEY_PATH", str(_disp_key_path))
sys.modules["config"] = _stub_cfg

from fastapi import FastAPI, Header, HTTPException, Request  # noqa: E402
from fastapi.responses import StreamingResponse  # noqa: E402
import uvicorn  # noqa: E402

from infra import sqlite as infra_sqlite  # noqa: E402
from infra.device_attribution import DeviceAttributionMiddleware  # noqa: E402
from subsystems.auth_system.current_user import get_current_user_id  # noqa: E402
from subsystems.cobrowser_proxy_system import init_schema, router  # noqa: E402
from subsystems.inbox_system import emitters  # noqa: E402

infra_sqlite.DB_PATH = DB_PATH
init_schema()

TOKENS: Dict[str, str] = {
    "tok-owner-1": "acct_owner",
    "tok-owner-2": "acct_owner",
    "tok-user-b": "acct_b",
    "tok-user-c": "acct_c",
    "tok-empty-1": "acct_empty",
    "tok-empty-2": "acct_empty",
    "tok-owned-1": "acct_owned",
    "tok-owned-2": "acct_owned",
    "tok-del-1": "acct_del",
}

SUBSCRIBERS: Dict[str, List[asyncio.Queue[str]]] = {}


async def _emit_proxy_pref(user_id: str, payload: Dict[str, Any]) -> None:
    line = f"data: {json.dumps({'type': 'cobrowser_proxy_preference_changed', **payload}, ensure_ascii=False)}\n\n"
    for q in list(SUBSCRIBERS.get(user_id, [])):
        try:
            q.put_nowait(line)
        except asyncio.QueueFull:
            pass


emitters.cobrowser_proxy_preference_emitter = _emit_proxy_pref

app = FastAPI()
app.add_middleware(DeviceAttributionMiddleware, audit_path=str(AUDIT_PATH))


def _probe_auth(authorization: str = Header(None)) -> str:
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(status_code=401, detail="Authorization required")
    tok = authorization[7:].strip()
    uid = TOKENS.get(tok)
    if not uid:
        raise HTTPException(status_code=403, detail="Invalid test token")
    return uid


app.dependency_overrides[get_current_user_id] = _probe_auth
app.include_router(router)


@app.get("/api/test/health")
async def health() -> Dict[str, Any]:
    return {"ok": True}


@app.get("/api/test/inbox/stream")
async def test_inbox_stream(request: Request, authorization: str = Header(None)) -> StreamingResponse:
    uid = _probe_auth(authorization)
    q: asyncio.Queue[str] = asyncio.Queue(maxsize=128)
    SUBSCRIBERS.setdefault(uid, []).append(q)

    async def gen():
        try:
            yield f"data: {json.dumps({'type': 'inbox_snapshot', 'user_id': uid})}\n\n"
            while True:
                if await request.is_disconnected():
                    break
                try:
                    line = await asyncio.wait_for(q.get(), timeout=15.0)
                    yield line
                except asyncio.TimeoutError:
                    yield ": keepalive\n\n"
        finally:
            lst = SUBSCRIBERS.get(uid, [])
            if q in lst:
                lst.remove(q)

    return StreamingResponse(gen(), media_type="text/event-stream")


if __name__ == "__main__":
    config = uvicorn.Config(app, host="127.0.0.1", port=PORT, log_level="warning")
    server = uvicorn.Server(config)

    async def _run() -> None:
        import socket

        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        sock.bind(("127.0.0.1", PORT))
        sock.listen(64)
        bound_port = sock.getsockname()[1]
        print(json.dumps({"ready": True, "port": bound_port}), flush=True)
        await server.serve(sockets=[sock])

    asyncio.run(_run())

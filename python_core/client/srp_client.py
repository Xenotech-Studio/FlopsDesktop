"""SRP-6a 客户端登录（与 backend/user_system/srp_helper.py 字节级互通）。

只覆盖 desktop CLI 需要的"登录"流程。change-password / register 这两个
desktop GUI 已经通过 JS SDK 走 SRP，CLI 不暴露这两个操作，所以 Python 这边
不需要 RSA-OAEP envelope（避免拖一份额外的 cryptography 依赖进 PyInstaller bundle）。

依赖：srptools + argon2-cffi（已加进 python_core/requirements.txt）。
"""

from __future__ import annotations

from typing import Any, Dict

from argon2.low_level import Type, hash_secret_raw
from srptools import SRPClientSession, SRPContext, constants

from ..shared.http import request_json
from ..shared.config import RuntimeErrorResponse


# 必须与 backend/user_system/srp_helper.py 完全一致
SRP_PRIME = constants.PRIME_2048
SRP_GEN = constants.PRIME_2048_GEN
SRP_HASH = constants.HASH_SHA_256
SRP_BITS_RANDOM = 1024
SRP_BITS_SALT = 128

ARGON2_OPTS = dict(
    time_cost=3,
    memory_cost=64 * 1024,
    parallelism=4,
    hash_len=32,
    type=Type.ID,
)


def _derive_srp_password(plaintext: str, salt_hex: str) -> str:
    raw = hash_secret_raw(
        secret=plaintext.encode("utf-8"),
        salt=bytes.fromhex(salt_hex),
        **ARGON2_OPTS,
    )
    return raw.hex()


def srp_login(
    *,
    base_url: str,
    user_id: str,
    password: str,
    device_name: str,
    device_id: str,
) -> Dict[str, Any]:
    """两步握手 + M2 互验证。返回 server 的 /api/srp/login/proof 响应（含 access_token、user、M2）。"""
    # 1) challenge
    ch = request_json(
        method="POST",
        base_url=base_url,
        path="/api/srp/login/challenge",
        payload={"id": user_id},
        extra_headers={"X-Flops-Device-Id": device_id},
    )
    salt_hex = ch.get("salt")
    B_hex = ch.get("B")
    session_id = ch.get("session_id")
    if not salt_hex or not B_hex or not session_id:
        raise RuntimeErrorResponse(502, "SRP challenge response missing fields")

    # 2) client-side argon2 + SRP
    srp_pw = _derive_srp_password(password, salt_hex)
    ctx = SRPContext(
        user_id, srp_pw,
        prime=SRP_PRIME, generator=SRP_GEN, hash_func=SRP_HASH,
        bits_random=SRP_BITS_RANDOM, bits_salt=SRP_BITS_SALT,
    )
    cli = SRPClientSession(ctx)
    cli.process(B_hex, salt_hex)
    A_hex = cli.public if isinstance(cli.public, str) else cli.public.decode("ascii")
    M1 = cli.key_proof.decode("ascii") if isinstance(cli.key_proof, bytes) else cli.key_proof

    # 3) proof
    data = request_json(
        method="POST",
        base_url=base_url,
        path="/api/srp/login/proof",
        payload={
            "session_id": session_id,
            "A": A_hex,
            "M1": M1,
            "device_name": device_name,
        },
        extra_headers={"X-Flops-Device-Id": device_id},
    )

    # 4) 验证服务端 M2（防 fake server）。srptools 的 verify_proof 期望 bytes。
    M2_hex = data.get("M2")
    if not M2_hex:
        raise RuntimeErrorResponse(502, "SRP proof response missing M2")
    m2_bytes = M2_hex.encode("ascii") if isinstance(M2_hex, str) else M2_hex
    if not cli.verify_proof(m2_bytes):
        raise RuntimeErrorResponse(502, "Server proof (M2) verification failed")

    return data

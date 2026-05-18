"""SRP-6a + boss 公钥 envelope，与 backend/user_system/{srp_helper,envelope}.py
字节级互通。

覆盖 Desktop GUI + CLI 需要的所有跟密码相关的远端操作：
  - srp_login(): 登录
  - srp_change_password(): 改密（旧密码 SRP proof + 新 verifier + envelope）

依赖：srptools + argon2-cffi + cryptography（已加进 python_core/requirements.txt）。
"""

from __future__ import annotations

import base64
import secrets
from typing import Any, Dict

from argon2.low_level import Type, hash_secret_raw
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding, rsa
from srptools import SRPClientSession, SRPContext, constants
from srptools.utils import hex_from

from ..shared.config import RuntimeErrorResponse
from ..shared.http import request_json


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


def _generate_salt_hex() -> str:
    return secrets.token_hex(16)


def _compute_verifier(user_id: str, srp_password_hex: str, salt_hex: str) -> str:
    """salt 走 bytes 路径（与 backend srp_helper.compute_verifier 同口径），
    避免 leading-zero salt 与客户端 unhexlify 路径不一致。"""
    ctx = SRPContext(
        user_id, srp_password_hex,
        prime=SRP_PRIME, generator=SRP_GEN, hash_func=SRP_HASH,
        bits_random=SRP_BITS_RANDOM, bits_salt=SRP_BITS_SALT,
    )
    salt_bytes = bytes.fromhex(salt_hex)
    x = ctx.get_common_password_hash(salt_bytes)
    v = ctx.get_common_password_verifier(x)
    h = hex_from(v)
    return h.decode("ascii") if isinstance(h, bytes) else h


def _encrypt_envelope(plaintext_password: str, pubkey_pem: str) -> str:
    """RSA-4096 OAEP-SHA256；返回 base64 字符串。与 backend envelope.py 完全互通。"""
    key = serialization.load_pem_public_key(pubkey_pem.encode("utf-8"))
    if not isinstance(key, rsa.RSAPublicKey):
        raise RuntimeErrorResponse(500, "recovery pubkey is not RSA")
    ct = key.encrypt(
        plaintext_password.encode("utf-8"),
        padding.OAEP(
            mgf=padding.MGF1(algorithm=hashes.SHA256()),
            algorithm=hashes.SHA256(),
            label=None,
        ),
    )
    return base64.b64encode(ct).decode("ascii")


def _fetch_recovery_pubkey(base_url: str, device_id: str) -> str:
    data = request_json(
        method="GET",
        base_url=base_url,
        path="/api/srp/pubkey",
        extra_headers={"X-Flops-Device-Id": device_id},
    )
    pem = data.get("pubkey_pem") if isinstance(data, dict) else None
    if not pem:
        raise RuntimeErrorResponse(502, "remote pubkey response missing pubkey_pem")
    return pem


def srp_login(
    *,
    base_url: str,
    user_id: str,
    password: str,
    device_name: str,
    device_id: str,
) -> Dict[str, Any]:
    """两步握手 + M2 互验证。返回 server 的 /api/srp/login/proof 响应（含 access_token、user、M2）。"""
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

    M2_hex = data.get("M2")
    if not M2_hex:
        raise RuntimeErrorResponse(502, "SRP proof response missing M2")
    m2_bytes = M2_hex.encode("ascii") if isinstance(M2_hex, str) else M2_hex
    if not cli.verify_proof(m2_bytes):
        raise RuntimeErrorResponse(502, "Server proof (M2) verification failed")

    return data


def srp_change_password(
    *,
    base_url: str,
    access_token: str,
    user_id: str,
    old_password: str,
    new_password: str,
    device_id: str,
) -> Dict[str, Any]:
    """改密。流程：
      1) 用旧密码完成一次 SRP challenge + M1 证明持有
      2) 拉公钥，本地算新 salt / verifier / envelope
      3) POST /api/srp/change_password 带 old_session_id / old_A / old_M1 +
         salt / verifier / envelope；服务端 verify old M1 后写入新凭据
    """
    # 1) 旧密码 SRP proof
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

    old_srp_pw = _derive_srp_password(old_password, salt_hex)
    old_ctx = SRPContext(
        user_id, old_srp_pw,
        prime=SRP_PRIME, generator=SRP_GEN, hash_func=SRP_HASH,
        bits_random=SRP_BITS_RANDOM, bits_salt=SRP_BITS_SALT,
    )
    old_cli = SRPClientSession(old_ctx)
    old_cli.process(B_hex, salt_hex)
    old_A = old_cli.public if isinstance(old_cli.public, str) else old_cli.public.decode("ascii")
    old_M1 = old_cli.key_proof.decode("ascii") if isinstance(old_cli.key_proof, bytes) else old_cli.key_proof

    # 2) 新凭据 + envelope
    pubkey_pem = _fetch_recovery_pubkey(base_url, device_id)
    new_salt = _generate_salt_hex()
    new_srp_pw = _derive_srp_password(new_password, new_salt)
    new_verifier = _compute_verifier(user_id, new_srp_pw, new_salt)
    new_envelope = _encrypt_envelope(new_password, pubkey_pem)

    # 3) 提交
    return request_json(
        method="POST",
        base_url=base_url,
        path="/api/srp/change_password",
        token=access_token,
        payload={
            "old_session_id": session_id,
            "old_A": old_A,
            "old_M1": old_M1,
            "salt": new_salt,
            "verifier": new_verifier,
            "envelope": new_envelope,
        },
        extra_headers={"X-Flops-Device-Id": device_id},
    )

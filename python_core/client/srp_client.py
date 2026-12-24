"""SRP-6a + boss 公钥 envelope，与 backend/user_system/{srp_helper,envelope}.py
字节级互通。

覆盖 Desktop GUI + CLI 需要的所有跟密码相关的远端操作：
  - srp_login(): 登录
  - srp_change_password(): 改密（旧密码 SRP proof + 新 verifier + envelope）

依赖：srptools + argon2-cffi + cryptography（已加进 python_core/requirements.txt）。
"""

from __future__ import annotations

import base64
import hmac
import secrets
from typing import Any, Dict, Optional, Tuple, cast

from argon2.low_level import Type, hash_secret_raw
from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding, rsa
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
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


# =====================================================================
# Phase 1：用户数据加密体系（K_user / KDK / AES-GCM）
# 与 FlowUserSystemSDK/core/data_crypto.js + FlopsMobile/src/lib/srp.ts
# + backend/data_crypto/aes.py 字节级互通。
# =====================================================================

_KEY_LEN = 32
_NONCE_LEN = 12
_KDK_INFO_PREFIX = b"kuser/"


def _derive_kdk(srp_password_hex: str, salt_hex: str, user_id: str) -> bytes:
    """KDK = HKDF-SHA256(IKM=srp_password, salt=SRP salt, info='kuser/' + userId, 32)。"""
    return HKDF(
        algorithm=hashes.SHA256(),
        length=_KEY_LEN,
        salt=bytes.fromhex(salt_hex),
        info=_KDK_INFO_PREFIX + user_id.encode("utf-8"),
    ).derive(bytes.fromhex(srp_password_hex))


def _aes_gcm_encrypt(plaintext: bytes, key: bytes) -> bytes:
    """nonce(12) || ciphertext || tag(16)。每次调用 nonce 不重复（GCM 复用 nonce = 灾难）。"""
    if len(key) != _KEY_LEN:
        raise RuntimeErrorResponse(500, f"K_user key must be {_KEY_LEN} bytes")
    nonce = secrets.token_bytes(_NONCE_LEN)
    ct = AESGCM(key).encrypt(nonce, plaintext, None)
    return nonce + ct


def _aes_gcm_decrypt(blob: bytes, key: bytes) -> bytes:
    if len(key) != _KEY_LEN:
        raise RuntimeErrorResponse(500, f"K_user key must be {_KEY_LEN} bytes")
    if len(blob) < _NONCE_LEN + 16:
        raise RuntimeErrorResponse(500, "K_user blob too short")
    nonce = blob[:_NONCE_LEN]
    ct = blob[_NONCE_LEN:]
    try:
        return AESGCM(key).decrypt(nonce, ct, None)
    except InvalidTag as e:
        raise RuntimeErrorResponse(500, "K_user AES-GCM auth tag verification failed") from e


def _wrap_k_user(k_user: bytes, kdk: bytes) -> str:
    return base64.b64encode(_aes_gcm_encrypt(k_user, kdk)).decode("ascii")


def _unwrap_k_user(blob_b64: str, kdk: bytes) -> bytes:
    return _aes_gcm_decrypt(base64.b64decode(blob_b64), kdk)


def _generate_k_user() -> bytes:
    return secrets.token_bytes(_KEY_LEN)


def srp_upload_k_user(
    *,
    base_url: str,
    access_token: str,
    device_id: str,
    k_user_blob: str,
    k_user_envelope: Optional[str] = None,
) -> Dict[str, Any]:
    """老用户首次 SRP 登录后用 KDK 现场算出的 K_user_blob 上传一次。
    服务端拒绝覆盖已有 k_user_blob（409）；调用方应吞 409 当 no-op。

    k_user_envelope: 可选；K_user 用 steven.pub RSA-OAEP 包的 base64，给 Tier 3 recovery 用。
    """
    payload: Dict[str, Any] = {"k_user_blob": k_user_blob}
    if k_user_envelope:
        payload["k_user_envelope"] = k_user_envelope
    return request_json(
        method="POST",
        base_url=base_url,
        path="/api/srp/upload_k_user",
        token=access_token,
        payload=payload,
        extra_headers={"X-Flops-Device-Id": device_id},
    )


def encrypt_envelope_bytes(plaintext_bytes: bytes, pubkey_pem: str) -> str:
    """RSA-4096 OAEP-SHA256(bytes, pubkey) → base64。给 K_user envelope (Tier 3) 用。
    与 backend/user_system/envelope.py + Web SDK + Mobile 字节级互通。
    """
    if not isinstance(plaintext_bytes, (bytes, bytearray)):
        raise RuntimeErrorResponse(500, "plaintext_bytes must be bytes")
    key = serialization.load_pem_public_key(pubkey_pem.encode("utf-8"))
    if not isinstance(key, rsa.RSAPublicKey):
        raise RuntimeErrorResponse(500, "pubkey is not RSA")
    ct = key.encrypt(
        bytes(plaintext_bytes),
        padding.OAEP(
            mgf=padding.MGF1(algorithm=hashes.SHA256()),
            algorithm=hashes.SHA256(),
            label=None,
        ),
    )
    return base64.b64encode(ct).decode("ascii")


# =====================================================================
# K_conv (per-conversation) helpers + transport.pub fetch + 缓存
# 与 FlowUserSystemSDK/core/data_crypto.js + FlopsMobile/src/lib/srp.ts
# + backend/conversation_system/message_crypto.py 字节级互通。
# =====================================================================

_ENCRYPTED_MSG_FIELDS = (
    ("content", "content_ciphertext"),
    ("tool_calls", "tool_calls_ciphertext"),
    ("reasoning_content", "reasoning_content_ciphertext"),
    ("reasoning_seconds", "reasoning_seconds_ciphertext"),
)

# 进程级缓存（per Desktop core 进程）：conv_id -> K_conv 字节
_kconv_cache: Dict[str, bytes] = {}

# 进程级缓存：conv_id -> 该对话的加解密元信息（是否加密、bound agent 是否加密、agent_id）。
# 仅由一次 get_conversation 响应填充；让 resume/续起路径在稳态下跳过重复的 conv-meta GET。
# 结构：{"conv_encrypted": bool, "agent_encrypted": bool, "agent_id": Optional[str]}
# 对话创建后 encrypted 标记不可变；agent 绑定在挂起 run 续起期间固定，故缓存安全。
_conv_crypto_meta_cache: Dict[str, Dict[str, Any]] = {}


def get_cached_conv_crypto_meta(conv_id: str) -> Optional[Dict[str, Any]]:
    if not conv_id:
        return None
    return _conv_crypto_meta_cache.get(conv_id)


def set_cached_conv_crypto_meta(
    conv_id: str, *, conv_encrypted: bool, agent_encrypted: bool, agent_id: Optional[str]
) -> None:
    if not conv_id:
        return
    _conv_crypto_meta_cache[conv_id] = {
        "conv_encrypted": bool(conv_encrypted),
        "agent_encrypted": bool(agent_encrypted),
        "agent_id": (str(agent_id).strip() or None) if agent_id else None,
    }


def clear_cached_conv_crypto_meta(conv_id: Optional[str] = None) -> None:
    if conv_id:
        _conv_crypto_meta_cache.pop(conv_id, None)
    else:
        _conv_crypto_meta_cache.clear()
# transport.pub 启动后拉一次，forever 缓存（轮换罕见）
_transport_pubkey_pem: Optional[str] = None


def fetch_transport_pubkey(base_url: str, device_id: str) -> str:
    global _transport_pubkey_pem
    if _transport_pubkey_pem:
        return _transport_pubkey_pem
    data = request_json(
        method="GET",
        base_url=base_url,
        path="/api/transport/pubkey",
        extra_headers={"X-Flops-Device-Id": device_id},
    )
    pem = data.get("pubkey_pem") if isinstance(data, dict) else None
    if not pem:
        raise RuntimeErrorResponse(502, "transport pubkey_pem missing")
    _transport_pubkey_pem = pem
    return pem


def reset_transport_pubkey_cache() -> None:
    global _transport_pubkey_pem
    _transport_pubkey_pem = None


def derive_kconv_from_blob(k_conv_blob_b64: str, k_user_bytes: bytes) -> bytes:
    if not k_conv_blob_b64 or len(k_user_bytes) != _KEY_LEN:
        raise RuntimeErrorResponse(500, "derive_kconv_from_blob: invalid inputs")
    blob = base64.b64decode(k_conv_blob_b64)
    kconv = _aes_gcm_decrypt(blob, k_user_bytes)
    if len(kconv) != _KEY_LEN:
        raise RuntimeErrorResponse(500, "K_conv must be 32 bytes")
    return kconv


def wrap_kconv_for_wire(kconv_bytes: bytes, transport_pub_pem: str) -> str:
    """RSA-OAEP-SHA256(K_conv, transport.pub) → base64。"""
    if len(kconv_bytes) != _KEY_LEN:
        raise RuntimeErrorResponse(500, f"K_conv must be {_KEY_LEN} bytes")
    pub = serialization.load_pem_public_key(transport_pub_pem.encode("utf-8"))
    if not isinstance(pub, rsa.RSAPublicKey):
        raise RuntimeErrorResponse(500, "transport pubkey is not RSA")
    ct = pub.encrypt(
        kconv_bytes,
        padding.OAEP(
            mgf=padding.MGF1(algorithm=hashes.SHA256()),
            algorithm=hashes.SHA256(),
            label=None,
        ),
    )
    return base64.b64encode(ct).decode("ascii")


def set_cached_kconv(conv_id: str, kconv_bytes: bytes) -> None:
    if not conv_id or len(kconv_bytes) != _KEY_LEN:
        return
    _kconv_cache[conv_id] = kconv_bytes


def get_cached_kconv(conv_id: str) -> Optional[bytes]:
    if not conv_id:
        return None
    return _kconv_cache.get(conv_id)


def clear_cached_kconv(conv_id: Optional[str] = None) -> None:
    if conv_id:
        _kconv_cache.pop(conv_id, None)
        _conv_crypto_meta_cache.pop(conv_id, None)
    else:
        _kconv_cache.clear()
        _conv_crypto_meta_cache.clear()


# ============================================================
# K_agent（per-agent）
# ============================================================
# 跟 K_conv 完全平行：server 在 agent record 存 k_agent_blob = AES-GCM(K_agent,
# K_user)；client 拿到后用 K_user 解出 K_agent 缓存（per agent_id，多个 conv
# 共享同一 K_agent）。chat_v2 发送时若 bound agent 是 encrypted，把 K_agent 用
# transport.pub 包成 k_agent_wire 附在 body 里。
#
# Web / Mobile 规范实现：FlopsWeb/src/userSystem/core/data_crypto.js 的 K_agent
# 段、FlopsMobile/src/lib/srp.ts。

_kagent_cache: Dict[str, bytes] = {}


def derive_kagent_from_blob(k_agent_blob_b64: str, k_user_bytes: bytes) -> bytes:
    if not k_agent_blob_b64 or len(k_user_bytes) != _KEY_LEN:
        raise RuntimeErrorResponse(500, "derive_kagent_from_blob: invalid inputs")
    blob = base64.b64decode(k_agent_blob_b64)
    kagent = _aes_gcm_decrypt(blob, k_user_bytes)
    if len(kagent) != _KEY_LEN:
        raise RuntimeErrorResponse(500, "K_agent must be 32 bytes")
    return kagent


def wrap_kagent_for_wire(kagent_bytes: bytes, transport_pub_pem: str) -> str:
    """RSA-OAEP-SHA256(K_agent, transport.pub) → base64。每次 chat_v2 POST 重算。"""
    if len(kagent_bytes) != _KEY_LEN:
        raise RuntimeErrorResponse(500, f"K_agent must be {_KEY_LEN} bytes")
    pub = serialization.load_pem_public_key(transport_pub_pem.encode("utf-8"))
    if not isinstance(pub, rsa.RSAPublicKey):
        raise RuntimeErrorResponse(500, "transport pubkey is not RSA")
    ct = pub.encrypt(
        kagent_bytes,
        padding.OAEP(
            mgf=padding.MGF1(algorithm=hashes.SHA256()),
            algorithm=hashes.SHA256(),
            label=None,
        ),
    )
    return base64.b64encode(ct).decode("ascii")


def set_cached_kagent(agent_id: str, kagent_bytes: bytes) -> None:
    if not agent_id or len(kagent_bytes) != _KEY_LEN:
        return
    _kagent_cache[agent_id] = kagent_bytes


def get_cached_kagent(agent_id: str) -> Optional[bytes]:
    if not agent_id:
        return None
    return _kagent_cache.get(agent_id)


def clear_cached_kagent(agent_id: Optional[str] = None) -> None:
    if agent_id:
        _kagent_cache.pop(agent_id, None)
    else:
        _kagent_cache.clear()


def wrap_kconv_blob_for_user(kconv_bytes: bytes, k_user_bytes: bytes) -> str:
    """把一把 K_conv 用 K_user 重包成独立 k_conv_blob（= /new 同款形态）。

    用于把加密子对话 mint 成 direct：客户端解出 child_K_conv 后重包一份自包含 blob 上送，
    此后不再依赖父对话（父删也不丢）。与 flops-chat-ui/crypto/conv.js 的
    wrapKConvBlobForUser 同构。返回 base64(AES-GCM(K_conv, K_user))。
    """
    if len(kconv_bytes or b"") != _KEY_LEN:
        raise RuntimeErrorResponse(500, "wrap_kconv_blob_for_user: K_conv invalid")
    if len(k_user_bytes or b"") != _KEY_LEN:
        raise RuntimeErrorResponse(500, "wrap_kconv_blob_for_user: K_user invalid")
    return base64.b64encode(_aes_gcm_encrypt(bytes(kconv_bytes), bytes(k_user_bytes))).decode("ascii")


def is_parent_meta_child_conv(conv: Dict[str, Any]) -> bool:
    """这条 conv 是不是「K_conv 存在父对话 meta 里」的加密子对话（S9）。

    两种数据形态都认，因为服务端两个端点给的字段不一样：
      1. 单会话端点返回整份 meta → 有明确的 k_conv_source == "parent_meta"。
      2. 列表端点只投影固定几个字段（server.py 的 _project），**不带** k_conv_source
         → 只能靠形态判定：加密、有 title 密文、却没有 k_conv_blob。普通加密对话一定
         带 k_conv_blob（K_user 包的），所以不会误判。

    与 flops-chat-ui/crypto/conv.js 的 isParentMetaChildConv 同构，改一处两处都要改。
    """
    if not isinstance(conv, dict) or not conv.get("encrypted"):
        return False
    if conv.get("k_conv_source") == "parent_meta":
        return True
    return bool(conv.get("title_ciphertext")) and not conv.get("k_conv_blob")


def decrypt_subagent_children_into_cache(conv: Dict[str, Any], parent_kconv: bytes) -> int:
    """父对话 meta 的加密字段 subagent_children（= AES-GCM(JSON({childId: b64(K_conv)}),
    父 K_conv)）→ 把所有子对话 K_conv 预缓存。返回缓存进去的条数。

    服务器解不开这个字段（它没有 K_user，也就没有父 K_conv），零知识由此保住。
    """
    if not isinstance(conv, dict):
        return 0
    ct = conv.get("subagent_children_ciphertext")
    if not isinstance(ct, str) or not ct or len(parent_kconv or b"") != _KEY_LEN:
        return 0
    n = 0
    try:
        pt = _aes_gcm_decrypt(base64.b64decode(ct), parent_kconv)
        mapping = json.loads(pt.decode("utf-8"))
        if isinstance(mapping, dict):
            for child_id, b64key in mapping.items():
                try:
                    kc = base64.b64decode(b64key)
                    if len(kc) == _KEY_LEN:
                        set_cached_kconv(str(child_id), kc)
                        n += 1
                except Exception:
                    continue  # 单把坏 key 不该拖垮同批其它子对话
    except Exception:
        return 0
    return n


def prime_child_keys_from_parent(parent_conv: Dict[str, Any], k_user_bytes: Optional[bytes]) -> int:
    """已知父对话 meta（含 k_conv_blob + subagent_children_ciphertext）→ 把它名下所有
    加密子对话的 K_conv 预缓存。返回条数。

    父 K_conv 优先取缓存，miss 才用 K_user 现派。
    """
    if not isinstance(parent_conv, dict):
        return 0
    pid = str(parent_conv.get("id") or "").strip()
    parent_k = get_cached_kconv(pid) if pid else None
    if parent_k is None and parent_conv.get("k_conv_blob") and k_user_bytes:
        try:
            parent_k = derive_kconv_from_blob(parent_conv["k_conv_blob"], k_user_bytes)
            if pid:
                set_cached_kconv(pid, parent_k)
        except Exception:
            return 0
    if parent_k is None:
        return 0
    return decrypt_subagent_children_into_cache(parent_conv, parent_k)


def decrypt_message_local(msg: Dict[str, Any], k_conv: bytes | None) -> Dict[str, Any]:
    """每个 ciphertext 字段独立解；某字段坏不影响其他字段。"""
    if not isinstance(msg, dict):
        return msg
    out = dict(msg)
    meta = msg.get("metadata")
    if isinstance(meta, dict) and "flops_refs_ciphertext" in meta:
        refs_meta = dict(meta)
        refs_meta.pop("flops_refs", None)
        try:
            if k_conv is None:
                raise ValueError("missing K_conv")
            refs = json.loads(_aes_gcm_decrypt(
                base64.b64decode(meta["flops_refs_ciphertext"], validate=True), k_conv,
            ).decode("utf-8"))
            if not isinstance(refs, list):
                raise ValueError("flops_refs must be a JSON array")
            refs_meta["flops_refs"] = refs
            refs_meta.pop("flops_refs_ciphertext")
            refs_meta.pop("flops_refs_decryption_error", None)
        except Exception:
            # 保留原密文以便重试；绝不能把失败视为 [] 再通过编辑回写。
            refs_meta["flops_refs_decryption_error"] = (
                meta.get("flops_refs_decryption_error") or "missing_key"
            ) if k_conv is None else "decrypt_failed"
        out["metadata"] = refs_meta
    cur_meta = out.get("metadata")
    if isinstance(cur_meta, dict) and "direct_subagent_ciphertext" in cur_meta:
        ds_meta = dict(cur_meta)
        ds_meta.pop("direct_subagent", None)
        try:
            if k_conv is None:
                raise ValueError("missing K_conv")
            ds_obj = json.loads(_aes_gcm_decrypt(
                base64.b64decode(cur_meta["direct_subagent_ciphertext"], validate=True), k_conv,
            ).decode("utf-8"))
            if not isinstance(ds_obj, dict):
                raise ValueError("direct_subagent must be a JSON object")
            ds_meta["direct_subagent"] = ds_obj
            ds_meta.pop("direct_subagent_ciphertext")
            ds_meta.pop("direct_subagent_decryption_error", None)
        except Exception:
            ds_meta["direct_subagent_decryption_error"] = (
                cur_meta.get("direct_subagent_decryption_error") or "missing_key"
            ) if k_conv is None else "decrypt_failed"
        out["metadata"] = ds_meta
    cur_meta2 = out.get("metadata")
    if isinstance(cur_meta2, dict) and "slash_skill_ciphertext" in cur_meta2:
        ss_meta = dict(cur_meta2)
        ss_meta.pop("slash_skill", None)
        try:
            if k_conv is None:
                raise ValueError("missing K_conv")
            ss_obj = json.loads(_aes_gcm_decrypt(
                base64.b64decode(cur_meta2["slash_skill_ciphertext"], validate=True), k_conv,
            ).decode("utf-8"))
            if not isinstance(ss_obj, dict):
                raise ValueError("slash_skill must be a JSON object")
            ss_meta["slash_skill"] = ss_obj
            ss_meta.pop("slash_skill_ciphertext")
            ss_meta.pop("slash_skill_decryption_error", None)
        except Exception:
            ss_meta["slash_skill_decryption_error"] = (
                cur_meta2.get("slash_skill_decryption_error") or "missing_key"
            ) if k_conv is None else "decrypt_failed"
        out["metadata"] = ss_meta
    if k_conv is None:
        return out
    for plain_key, ct_key in _ENCRYPTED_MSG_FIELDS:
        if ct_key not in out:
            continue
        blob_b64 = out.pop(ct_key)
        try:
            blob = base64.b64decode(blob_b64)
            pt = _aes_gcm_decrypt(blob, k_conv)
            out[plain_key] = json.loads(pt.decode("utf-8"))
        except Exception as e:
            out[plain_key] = f"[encrypted {plain_key} — decrypt failed: {type(e).__name__}]"
    return out


def derive_agent_run_key(
    agent_key: bytes, *, user_id: str, conversation_id: str,
    binding: tuple[str, str, str], run_id: str, purpose: str,
) -> bytes:
    scope = json.dumps(
        [purpose, user_id, conversation_id, *binding, run_id], ensure_ascii=False, separators=(",", ":"),
    ).encode()
    return hmac.digest(agent_key, b"flops:protected-agent-run:v1\0" + scope, "sha256")


def decrypt_agent_run_message_local(
    message: Dict[str, Any], *, user_id: str, conversation_id: str,
    binding: tuple[str, str, str], agent_key: bytes,
) -> Dict[str, Any]:
    """Open a mixed-history message only for the currently authorized binding."""
    metadata = message.get("metadata")
    if not isinstance(metadata, dict):
        return message
    marker = metadata.get("protected_agent_run")
    if not isinstance(marker, dict) or marker.get("v") != 1:
        return message
    if (marker.get("agent_id"), marker.get("binding_revision"), marker.get("agent_key_revision")) != binding:
        return message
    run_id = message.get("run_id")
    if (not isinstance(run_id, str) or marker.get("run_id") != run_id
            or message.get("user_id", user_id) != user_id
            or message.get("conversation_id", conversation_id) != conversation_id):
        return message
    key = derive_agent_run_key(
        agent_key, user_id=user_id, conversation_id=conversation_id, binding=binding, run_id=run_id, purpose="message",
    )
    sidecar = "protected_agent_run_metadata_ciphertext"
    try:
        opened_meta = metadata
        if sidecar in metadata:
            opened = json.loads(_aes_gcm_decrypt(base64.b64decode(metadata[sidecar], validate=True), key))
            if not isinstance(opened, dict):
                return message
            opened_meta = {**opened, **{name: value for name, value in metadata.items() if name != sidecar}}
        # Validate all ciphertext before exposing any part of the message.
        out = {**message, "metadata": opened_meta}
        for plain, cipher in _ENCRYPTED_MSG_FIELDS:
            if message.get(cipher):
                out[plain] = json.loads(_aes_gcm_decrypt(base64.b64decode(message[cipher], validate=True), key))
                out.pop(cipher, None)
        return decrypt_message_local(out, key)
    except (ValueError, TypeError, RuntimeErrorResponse):
        return message


def decrypt_sse_event_local(event: Dict[str, Any], k_conv: bytes) -> Optional[Dict[str, Any]]:
    """SSE 事件如果是 encrypted_chunk wrapper，解出 inner JSON 返回；否则原样返回。
    解不开返回 None（调用方应跳过此 chunk）。"""
    if not isinstance(event, dict):
        return event
    if event.get("type") != "encrypted_chunk":
        return event
    ct_b64 = event.get("ciphertext")
    if not isinstance(ct_b64, str) or not ct_b64:
        return None
    try:
        blob = base64.b64decode(ct_b64)
        pt = _aes_gcm_decrypt(blob, k_conv)
        return json.loads(pt.decode("utf-8"))
    except Exception:
        return None


def decrypt_agent_run_interaction_local(
    record: Dict[str, Any], purpose: str, *, user_id: str, conversation_id: str,
    binding: tuple[str, str, str], agent_key: bytes,
) -> Optional[Dict[str, Any]]:
    marker = record.get("protected_agent_run")
    if (not isinstance(marker, dict) or marker.get("v") != 1
            or (marker.get("agent_id"), marker.get("binding_revision"), marker.get("agent_key_revision")) != binding
            or not isinstance(marker.get("run_id"), str)):
        return None
    key = derive_agent_run_key(
        agent_key, user_id=user_id, conversation_id=conversation_id, binding=binding,
        run_id=marker["run_id"], purpose="interaction:" + purpose,
    )
    raw = _aes_gcm_decrypt(base64.b64decode(record["protected_interaction_ciphertext"], validate=True), key)
    content = json.loads(raw)
    return content if isinstance(content, dict) else None


def decrypt_agent_run_event_local(
    event: Dict[str, Any], *, user_id: str, conversation_id: str,
    binding: tuple[str, str, str], agent_key: bytes,
) -> Optional[Dict[str, Any]]:
    marker = event.get("protected_agent_run")
    if (not isinstance(marker, dict) or marker.get("v") != 1
            or (marker.get("agent_id"), marker.get("binding_revision"), marker.get("agent_key_revision")) != binding
            or not isinstance(marker.get("run_id"), str)):
        return None
    key = derive_agent_run_key(
        agent_key, user_id=user_id, conversation_id=conversation_id, binding=binding,
        run_id=marker["run_id"], purpose="stream",
    )
    opened = decrypt_sse_event_local(event, key)
    if not isinstance(opened, dict) or event.get("type") != "encrypted_chunk":
        return None
    cursor = event.get("_replay_from")
    if isinstance(cursor, int):
        opened["_replay_from"] = cursor
    return opened


# 在 srp_login() 头部 import json 已隐式（用过 json.dumps 的话）。补一个 import json 在
# 顶部确保 decrypt_message_local 能用。
import json  # noqa: E402  (intentional late import for module clarity)
import unicodedata  # noqa: E402
from urllib.parse import urlsplit as _urlsplit  # noqa: E402


def _clean_wait_text(value: Any, limit: int) -> str:
    if not isinstance(value, str):
        return ""
    cleaned = "".join(ch for ch in value if unicodedata.category(ch) not in ("Cc", "Cf")).strip()
    return cleaned[:limit]


def _safe_wait_url(raw: Any, origin: str) -> str:
    if not isinstance(raw, str) or not raw or len(raw) > 2048:
        return ""
    if "\\" in raw or any(not 33 <= ord(ch) <= 126 for ch in raw):
        return ""
    try:
        parsed = _urlsplit(raw)
        if not parsed.netloc or "@" in parsed.netloc or parsed.username or parsed.password:
            return ""
        scheme = (parsed.scheme or "").lower()
        host = (parsed.hostname or "").lower()
        if not host:
            return ""
        if ":" in host:
            host = f"[{host}]"
        default_port = {"http": 80, "https": 443}.get(scheme)
        if default_port is None:
            return ""
        port = f":{parsed.port}" if parsed.port is not None and parsed.port != default_port else ""
        if f"{scheme}://{host}{port}" != origin:
            return ""
        if scheme != "https" and parsed.hostname not in ("localhost", "127.0.0.1", "::1"):
            return ""
        return raw
    except Exception:
        return ""


def sanitize_wait_notification_display(raw: Any, origin: str) -> Optional[Dict[str, str]]:
    """Extract only sanitized display fields (title, subtitle, url); never expose agentText."""
    if not isinstance(raw, dict):
        return None
    out: Dict[str, str] = {}
    title = _clean_wait_text(raw.get("title"), 120)
    if title:
        out["title"] = title
    subtitle = _clean_wait_text(raw.get("subtitle"), 240)
    if subtitle:
        out["subtitle"] = subtitle
    url = _safe_wait_url(raw.get("url"), origin)
    if url:
        out["url"] = url
    return out


def project_wait_task_event_local(
    event: Dict[str, Any],
    *,
    conversation_id: str,
    user_id: str = "",
    k_conv: Optional[bytes] = None,
    agent_credentials: Optional[Tuple[Tuple[str, str, str], bytes]] = None,
    locked: bool = False,
    has_user_key: bool = False,
) -> Dict[str, Any]:
    """Unseal protected external_wait task_event inside Core into a unified core_projection.

    Never mutates the input dict and never exposes agentText. Used identically for
    getConversation, getConversationMessagesBefore, and chat_v2 SSE task_event frames.
    """
    if not isinstance(event, dict) or event.get("kind") != "external_wait":
        return event
    out = dict(event)
    out.pop("core_projection", None)
    agent_ct = event.get("notification_agent_ciphertext")
    conv_ct = event.get("notification_ciphertext")
    sealed_backend = event.get("notification_sealed")
    key_ct = event.get("notification_key_ciphertext")
    has_agent_ct = isinstance(agent_ct, str) and bool(agent_ct)
    has_conv_ct = isinstance(conv_ct, str) and bool(conv_ct)
    has_sealed = isinstance(sealed_backend, dict) and isinstance(key_ct, str) and bool(key_ct)
    if not has_agent_ct and not has_conv_ct and not has_sealed:
        return out

    origin = event.get("origin")
    phase = event.get("phase")
    binding_id = event.get("notification_binding_id")
    notif_cid = event.get("notification_conversation_id")
    server_run_status = event.get("protected_run_status")
    run_status = server_run_status if isinstance(server_run_status, str) and server_run_status else None
    aid = event.get("notification_agent_id")

    if has_agent_ct or (has_sealed and isinstance(aid, str) and aid):
        wait_id = event.get("wait_id")
        if run_status == "authorization_failed":
            out["core_projection"] = {
                "v": 1, "state": "authorization_failed", "run_status": "authorization_failed",
            }
            return out
        if locked or not has_user_key:
            out["core_projection"] = {
                "v": 1, "state": "needs_unlock", "run_status": "needs_unlock",
            }
            return out
        if (not isinstance(aid, str) or not aid or not isinstance(origin, str) or not origin
                or phase not in ("registered", "terminal") or not isinstance(binding_id, str) or not binding_id
                or notif_cid != conversation_id):
            out["core_projection"] = {
                "v": 1, "state": "authorization_failed", "run_status": "authorization_failed",
            }
            return out
        if has_agent_ct and len(cast(str, agent_ct)) > 14_000:
            out["core_projection"] = {
                "v": 1, "state": "authorization_failed", "run_status": "authorization_failed",
            }
            return out
        if has_agent_ct and isinstance(wait_id, str) and wait_id and (
            not wait_id.startswith("xw_") or (phase == "terminal" and wait_id != binding_id)
        ):
            out["core_projection"] = {
                "v": 1, "state": "authorization_failed", "run_status": "authorization_failed",
            }
            return out
        if agent_credentials is None:
            out["core_projection"] = {
                "v": 1, "state": "authorization_failed", "run_status": "authorization_failed",
            }
            return out
        current_binding, agent_key = agent_credentials
        if current_binding[0] != aid:
            out["core_projection"] = {
                "v": 1, "state": "authorization_failed", "run_status": "authorization_failed",
            }
            return out
        if has_sealed and not has_agent_ct:
            from .wait_notification_hpke import open_completion_notification_raw

            completion_id = event.get("completion_id")
            outcome = event.get("outcome") or event.get("state")
            result_ref = event.get("result_ref", "")
            if (phase != "terminal" or not user_id
                    or not isinstance(wait_id, str) or not wait_id.startswith("xw_")
                    or not isinstance(completion_id, str) or not completion_id
                    or not isinstance(outcome, str) or not outcome
                    or not isinstance(result_ref, str)):
                out["core_projection"] = {
                    "v": 1, "state": "authorization_failed", "run_status": "authorization_failed",
                }
                return out
            try:
                raw_notif = open_completion_notification_raw(
                    sealed=cast(Dict[str, Any], sealed_backend),
                    key_ciphertext_b64=cast(str, key_ct),
                    key=agent_key,
                    user_id=user_id,
                    conversation_id=conversation_id,
                    wait_id=wait_id,
                    origin=origin,
                    request_id=binding_id,
                    completion_id=completion_id,
                    outcome=outcome,
                    result_ref=result_ref,
                    agent_binding=current_binding,
                )
                display = sanitize_wait_notification_display(raw_notif, origin)
                if display is None:
                    out["core_projection"] = {
                        "v": 1, "state": "unavailable", "run_status": run_status,
                    }
                    return out
                out["core_projection"] = {
                    "v": 1, "state": "opened", "notification": display, "run_status": run_status,
                }
                return out
            except Exception:
                out["core_projection"] = {
                    "v": 1, "state": "authorization_failed", "run_status": "authorization_failed",
                }
                return out
        binding = {
            "conversationId": conversation_id, "agentId": aid,
            "origin": origin, "phase": phase, "id": binding_id,
        }
        legacy_key = hmac.digest(agent_key, b"flops:external-wait:agent-notification:v1", "sha256")
        scope_bytes = json.dumps(list(binding.values()), ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        scoped_key = hmac.digest(legacy_key, scope_bytes, "sha256")
        try:
            raw_ct = base64.b64decode(cast(str, agent_ct), validate=True)
            envelope = None
            scoped = True
            try:
                envelope = json.loads(_aes_gcm_decrypt(raw_ct, scoped_key))
            except (RuntimeErrorResponse, ValueError):
                scoped = False
                envelope = json.loads(_aes_gcm_decrypt(raw_ct, legacy_key))
            if not isinstance(envelope, dict) or any(envelope.get(field) != value for field, value in binding.items()):
                out["core_projection"] = {
                    "v": 1, "state": "authorization_failed", "run_status": "authorization_failed",
                }
                return out
            env_binding_rev = envelope.get("agentBindingRevision")
            env_key_rev = envelope.get("agentKeyRevision")
            if env_binding_rev is not None or env_key_rev is not None:
                if (env_binding_rev, env_key_rev) != (current_binding[1], current_binding[2]):
                    out["core_projection"] = {
                        "v": 1, "state": "authorization_failed", "run_status": "authorization_failed",
                    }
                    return out
            display = sanitize_wait_notification_display(envelope.get("notification"), origin)
            if display is None:
                out["core_projection"] = {
                    "v": 1, "state": "unavailable", "run_status": run_status,
                }
                return out
            proj: Dict[str, Any] = {
                "v": 1, "state": "opened", "notification": display, "run_status": run_status,
            }
            legacy_result_ct = event.get("protected_result_ciphertext")
            if scoped and isinstance(legacy_result_ct, str) and legacy_result_ct and len(legacy_result_ct) <= 14_000:
                try:
                    opened_res = json.loads(_aes_gcm_decrypt(base64.b64decode(legacy_result_ct, validate=True), scoped_key))
                    if isinstance(opened_res, dict) and all(opened_res.get(field) == value for field, value in binding.items()):
                        if opened_res.get("purpose") == "protected-wait-result/v1" and isinstance(opened_res.get("summary"), str):
                            proj["summary"] = opened_res["summary"][:1500]
                except Exception:
                    pass
            out["core_projection"] = proj
            return out
        except Exception:
            out["core_projection"] = {
                "v": 1, "state": "authorization_failed", "run_status": "authorization_failed",
            }
            return out

    # Encrypted conversation notification_ciphertext or backend HPKE notification_sealed
    if run_status in ("notification_revoked", "authorization_failed"):
        out["core_projection"] = {"v": 1, "state": "unavailable", "run_status": None}
        return out
    if locked or k_conv is None:
        out["core_projection"] = {"v": 1, "state": "needs_unlock", "run_status": None}
        return out
    if (not isinstance(origin, str) or not origin or phase not in ("registered", "terminal")
            or not isinstance(binding_id, str) or not binding_id
            or notif_cid != conversation_id):
        out["core_projection"] = {"v": 1, "state": "unavailable", "run_status": None}
        return out
    if has_sealed and not has_conv_ct:
        from .wait_notification_hpke import open_completion_notification_raw

        wait_id = event.get("wait_id")
        completion_id = event.get("completion_id")
        outcome = event.get("outcome") or event.get("state")
        result_ref = event.get("result_ref", "")
        if (phase != "terminal" or not user_id
                or not isinstance(wait_id, str) or not wait_id.startswith("xw_")
                or not isinstance(completion_id, str) or not completion_id
                or not isinstance(outcome, str) or not outcome
                or not isinstance(result_ref, str)):
            out["core_projection"] = {"v": 1, "state": "unavailable", "run_status": None}
            return out
        try:
            raw_notif = open_completion_notification_raw(
                sealed=cast(Dict[str, Any], sealed_backend),
                key_ciphertext_b64=cast(str, key_ct),
                key=k_conv,
                user_id=user_id,
                conversation_id=conversation_id,
                wait_id=wait_id,
                origin=origin,
                request_id=binding_id,
                completion_id=completion_id,
                outcome=outcome,
                result_ref=result_ref,
                agent_binding=None,
            )
            display = sanitize_wait_notification_display(raw_notif, origin)
            if display is None:
                out["core_projection"] = {"v": 1, "state": "unavailable", "run_status": None}
                return out
            out["core_projection"] = {"v": 1, "state": "opened", "notification": display, "run_status": None}
            return out
        except Exception:
            out["core_projection"] = {"v": 1, "state": "unavailable", "run_status": None}
            return out
    if not isinstance(conv_ct, str) or len(conv_ct) > 14_000:
        out["core_projection"] = {"v": 1, "state": "unavailable", "run_status": None}
        return out
    try:
        envelope = json.loads(_aes_gcm_decrypt(base64.b64decode(conv_ct, validate=True), k_conv))
        if (not isinstance(envelope, dict)
                or envelope.get("conversationId") != conversation_id
                or envelope.get("origin") != origin
                or envelope.get("phase") != phase
                or envelope.get("id") != binding_id):
            out["core_projection"] = {"v": 1, "state": "unavailable", "run_status": None}
            return out
        display = sanitize_wait_notification_display(envelope.get("notification"), origin)
        if display is None:
            out["core_projection"] = {"v": 1, "state": "unavailable", "run_status": None}
            return out
        out["core_projection"] = {"v": 1, "state": "opened", "notification": display, "run_status": None}
        return out
    except Exception:
        out["core_projection"] = {"v": 1, "state": "unavailable", "run_status": None}
        return out


def strip_wait_projection_local(message: Dict[str, Any]) -> Dict[str, Any]:
    """Remove any Core-projected plaintext from an external_wait task_event message."""
    if not isinstance(message, dict):
        return message
    ev = message.get("task_event")
    if isinstance(ev, dict) and "core_projection" in ev:
        clean_ev = {k: v for k, v in ev.items() if k != "core_projection"}
        return {**message, "task_event": clean_ev}
    return message


def srp_login(
    *,
    base_url: str,
    user_id: str,
    password: str,
    device_name: str,
    device_id: str,
) -> Dict[str, Any]:
    """两步握手 + M2 互验证。返回 server 的 /api/srp/login/proof 响应（含 access_token、user、M2）。"""
    from ..shared.login_diagnostics import tag_login_stage

    try:
        ch = request_json(
            method="POST",
            base_url=base_url,
            path="/api/srp/login/challenge",
            payload={"id": user_id},
            extra_headers={"X-Flops-Device-Id": device_id},
        )
    except Exception as exc:
        tag_login_stage(exc, "srp_challenge_request")
        raise
    salt_hex = ch.get("salt")
    B_hex = ch.get("B")
    session_id = ch.get("session_id")
    if not salt_hex or not B_hex or not session_id:
        raise tag_login_stage(
            RuntimeErrorResponse(502, "SRP challenge response missing fields"),
            "srp_challenge_validate",
            protocol_code="srp_challenge_missing_fields",
        )

    try:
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
    except Exception as exc:
        tag_login_stage(exc, "srp_client_derive")
        raise

    try:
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
    except Exception as exc:
        tag_login_stage(exc, "srp_proof_request")
        raise

    M2_hex = data.get("M2")
    if not M2_hex:
        raise tag_login_stage(
            RuntimeErrorResponse(502, "SRP proof response missing M2"),
            "srp_m2_verify",
            protocol_code="srp_proof_missing_m2",
        )
    # srptools 1.x 与 2.0 的 verify_proof 对 bytes/str 语义不同；
    # 2.0 打进包后，传入 hex bytes 会导致所有登录 M2 校验失败。
    # 统一为 hex 字符串后自行做常量时间比较，兼容两版。
    expected_m2 = cli.key_proof_hash
    if isinstance(expected_m2, bytes):
        expected_m2 = expected_m2.decode("ascii")
    received_m2 = M2_hex.decode("ascii") if isinstance(M2_hex, bytes) else M2_hex
    if not hmac.compare_digest(received_m2.strip().lower(), expected_m2.lower()):
        raise tag_login_stage(
            RuntimeErrorResponse(502, "Server proof (M2) verification failed"),
            "srp_m2_verify",
            protocol_code="srp_m2_mismatch",
        )

    # K_user 生命周期（Phase 1）：与 Web SDK / Mobile 行为一致。
    # 任何 K_user 异常都不影响登录主流程，只是 result 里不带 k_user_base64
    # —— renderer 拿不到就当本机暂无 K_user（小锁不亮）。
    access_token = data.get("access_token")
    try:
        kdk = _derive_kdk(srp_pw, salt_hex, user_id)
        server_blob = data.get("k_user_blob")
        if server_blob:
            k_user = _unwrap_k_user(server_blob, kdk)
            data["k_user_base64"] = base64.b64encode(k_user).decode("ascii")
        elif access_token:
            k_user = _generate_k_user()
            blob = _wrap_k_user(k_user, kdk)
            # 顺手包 K_user envelope 给 Tier 3 recovery 用（用 steven.pub）
            k_user_envelope: Optional[str] = None
            try:
                pem = _fetch_recovery_pubkey(base_url, device_id)
                k_user_envelope = encrypt_envelope_bytes(k_user, pem)
            except Exception:
                pass  # envelope 失败不阻塞 K_user 上传
            try:
                srp_upload_k_user(
                    base_url=base_url,
                    access_token=access_token,
                    device_id=device_id,
                    k_user_blob=blob,
                    k_user_envelope=k_user_envelope,
                )
                data["k_user_base64"] = base64.b64encode(k_user).decode("ascii")
            except RuntimeErrorResponse as up_err:
                # 409 = 别的设备已传过；下次登录会从 server 拿正确的，本机这把先弃
                if getattr(up_err, "status_code", None) != 409:
                    # 其他错误也是 best-effort 失败
                    pass
    except Exception:
        # K_user 任何异常都不影响 access_token；renderer 端就 "本机暂无 K_user"
        pass

    return data


def srp_change_password(
    *,
    base_url: str,
    access_token: str,
    user_id: str,
    old_password: str,
    new_password: str,
    device_id: str,
    current_k_user_base64: Optional[str] = None,
) -> Dict[str, Any]:
    """改密。流程：
      1) 用旧密码完成一次 SRP challenge + M1 证明持有
      2) 拉公钥，本地算新 salt / verifier / envelope
      3) 重封 K_user（复用 current_k_user_base64；没有就新建一把）
      4) POST /api/srp/change_password 带 old_session_id / old_A / old_M1 +
         salt / verifier / envelope + k_user_blob

    返回 server 响应里塞 k_user_base64 字段，方便调用方更新本机 K_user。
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

    # 3) K_user 重封：复用本机现有 K_user；没有就新建（也算 materialize 一把）
    k_user_bytes: Optional[bytes] = None
    if current_k_user_base64:
        try:
            b = base64.b64decode(current_k_user_base64)
            if len(b) == _KEY_LEN:
                k_user_bytes = b
        except Exception:
            k_user_bytes = None
    if k_user_bytes is None:
        k_user_bytes = _generate_k_user()
    new_kdk = _derive_kdk(new_srp_pw, new_salt, user_id)
    rewrapped_k_user_blob = _wrap_k_user(k_user_bytes, new_kdk)

    # 4) 提交
    result = request_json(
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
            "k_user_blob": rewrapped_k_user_blob,
        },
        extra_headers={"X-Flops-Device-Id": device_id},
    )
    if isinstance(result, dict):
        result["k_user_base64"] = base64.b64encode(k_user_bytes).decode("ascii")
    return result

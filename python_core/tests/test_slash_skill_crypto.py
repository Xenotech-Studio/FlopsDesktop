"""Tests for Desktop python_core slash_skill_ciphertext decryption and wire forwarding."""

from __future__ import annotations

import base64
import json
import sys
from copy import deepcopy
from pathlib import Path

import pytest
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

FLOPS_DESKTOP_ROOT = Path(__file__).resolve().parents[2]
if str(FLOPS_DESKTOP_ROOT) not in sys.path:
    sys.path.insert(0, str(FLOPS_DESKTOP_ROOT))

from python_core.client import srp_client as crypto
from python_core.client.remote import ClientRemote

KEY = bytes(range(32))
SKILL = {
    "version": 1,
    "slug": "mineru",
    "source": "local",
    "device_id": "dev_92e580e3ec0c4ea7aefb2e0fed8e31e4",
    "device_name_snapshot": "Steven的主MacBookPro",
    "skill_md_relative": ".flops/skills/mineru/SKILL.md",
}


def _envelope(value, key=KEY):
    nonce = bytes(range(12))
    return base64.b64encode(nonce + AESGCM(key).encrypt(nonce, json.dumps(value).encode(), None)).decode()


def test_decrypt_slash_skill_ciphertext_roundtrip_and_fail_closed():
    raw = {
        "role": "user",
        "content_ciphertext": _envelope("/mineru\n解析"),
        "metadata": {"slash_skill_ciphertext": _envelope(SKILL)},
    }
    before = deepcopy(raw)
    view = crypto.decrypt_message_local(raw, KEY)
    assert raw == before
    assert view["content"] == "/mineru\n解析"
    assert view["metadata"] == {"slash_skill": SKILL}

    # Missing key preserves ciphertext and reports missing_key
    locked = crypto.decrypt_message_local(raw, None)
    assert "slash_skill" not in locked["metadata"]
    assert locked["metadata"]["slash_skill_ciphertext"] == raw["metadata"]["slash_skill_ciphertext"]
    assert locked["metadata"]["slash_skill_decryption_error"] == "missing_key"

    # Wrong key fails closed
    wrong = crypto.decrypt_message_local(raw, b"x" * 32)
    assert "slash_skill" not in wrong["metadata"]
    assert wrong["metadata"]["slash_skill_decryption_error"] == "decrypt_failed"
    assert crypto.decrypt_message_local(wrong, KEY)["metadata"]["slash_skill"] == SKILL

    # Legacy message without slash_skill_ciphertext is untouched
    legacy = {"role": "user", "content": "/paper-digest", "metadata": {}}
    assert crypto.decrypt_message_local(legacy, KEY) == legacy


def test_remote_client_forwards_slash_skill_in_enqueue_and_chat_v2(monkeypatch):
    captured = []

    def fake_request_json(**kwargs):
        captured.append(kwargs)
        return {"id": "m1"}

    monkeypatch.setattr("python_core.client.remote.request_json", fake_request_json)
    rc = ClientRemote()
    rc.enqueue_send_queue(
        base_url="https://example.test",
        access_token="tok",
        device_id="dev_mac",
        conversation_id="conv_1",
        message="/mineru\nhi",
        slash_skill=SKILL,
    )
    assert len(captured) == 1
    assert captured[0]["payload"]["slash_skill"] == SKILL

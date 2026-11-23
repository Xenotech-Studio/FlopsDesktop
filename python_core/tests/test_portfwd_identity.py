"""Port-forward device key: explicit creation, possession proof and revocation."""
from __future__ import annotations

import base64
import os
import stat
from pathlib import Path

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

from python_core.portfwd.identity import DeviceKeyError, DeviceKeyStore


def test_key_is_created_only_by_explicit_pairing_path(tmp_path: Path):
    store = DeviceKeyStore(str(tmp_path / "config.json"))
    with pytest.raises(DeviceKeyError, match="not paired"):
        store.load("dev_a")
    assert not store.path.exists()
    credential = store.load_or_create("dev_a")
    assert store.path.exists() and store.load("dev_a").public_key == credential.public_key
    if os.name != "nt":
        assert stat.S_IMODE(os.stat(store.path).st_mode) == 0o600


def test_challenge_signature_proves_registered_private_key(tmp_path: Path):
    credential = DeviceKeyStore(str(tmp_path / "config.json")).load_or_create("dev_a")
    challenge = base64.b64encode(b"fresh synthetic relay challenge").decode("ascii")
    signature = base64.b64decode(credential.sign_challenge(challenge))
    Ed25519PublicKey.from_public_bytes(base64.b64decode(credential.public_key)).verify(
        signature, base64.b64decode(challenge))


def test_key_cannot_be_relabelled_by_claimed_device_id(tmp_path: Path):
    store = DeviceKeyStore(str(tmp_path / "config.json"))
    store.load_or_create("dev_a")
    with pytest.raises(DeviceKeyError, match="current device"):
        store.load("dev_b")
    with pytest.raises(DeviceKeyError, match="current device"):
        store.load_or_create("dev_b")


def test_local_revocation_deletes_only_matching_credential(tmp_path: Path):
    store = DeviceKeyStore(str(tmp_path / "config.json"))
    store.load_or_create("dev_a")
    with pytest.raises(DeviceKeyError):
        store.delete("dev_b")
    assert store.path.exists()
    store.delete("dev_a")
    assert not store.path.exists()


@pytest.mark.parametrize("challenge", ["", "***", base64.b64encode(b"x" * 513).decode("ascii")])
def test_malformed_or_oversized_challenge_is_rejected(tmp_path: Path, challenge: str):
    credential = DeviceKeyStore(str(tmp_path / "config.json")).load_or_create("dev_a")
    with pytest.raises(DeviceKeyError):
        credential.sign_challenge(challenge)

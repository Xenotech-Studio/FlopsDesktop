import pytest

from python_core.executor import agy_proxy
from python_core.executor.coding_agent_proxy import MEMBER_NO_PROXY


def _path(monkeypatch, tmp_path):
    p = tmp_path / agy_proxy.FILENAME
    monkeypatch.setattr(agy_proxy, "settings_path", lambda _home=None: p)
    return p


def test_missing_or_empty_is_explicit_direct_and_never_creates(monkeypatch, tmp_path):
    p = _path(monkeypatch, tmp_path)
    assert agy_proxy.child_env({"HTTP_PROXY": "ambient", "NO_PROXY": "*"}) == {}
    assert not p.exists()
    p.write_text('{"proxy":""}')
    assert agy_proxy.load_proxy() == ""


@pytest.mark.parametrize("text", ["{", "[]", '{"proxy":3}', '{"proxy":"socks5://127.0.0.1:1"}', '{"proxy":"http://host/path"}', '{"proxy":"http://host", "extra":{"x":1,"x":2}}'])
def test_invalid_proxy_is_error_not_direct(monkeypatch, tmp_path, text):
    p = _path(monkeypatch, tmp_path); p.write_text(text)
    with pytest.raises(agy_proxy.AgyProxyConfigError): agy_proxy.child_env({})


def test_proxy_is_per_child_and_does_not_leak_value_in_error(monkeypatch, tmp_path):
    p = _path(monkeypatch, tmp_path); p.write_text('{"proxy":"https://user:secret@device.example:443"}')
    env = agy_proxy.child_env({"ALL_PROXY":"ambient", "NO_PROXY":"ambient"})
    assert env["HTTP_PROXY"].startswith("https://")
    assert "ALL_PROXY" not in env and "NO_PROXY" not in env


@pytest.mark.parametrize("text", [
    '{"proxy":"http://custom.test:1234"}',
    '{"mode":"member","proxy":"http://custom.test:1234"}',
    '{"mode":"direct"}',
    '{"proxy":""}',
    '{',
])
def test_member_proxy_overrides_local_selection(monkeypatch, tmp_path, text):
    p = _path(monkeypatch, tmp_path)
    p.write_text(text)
    env = agy_proxy.child_env({}, member_proxy=lambda required: "http://127.0.0.1:17890")
    assert env["HTTPS_PROXY"] == "http://127.0.0.1:17890"
    assert env["NO_PROXY"] == env["no_proxy"] == MEMBER_NO_PROXY


@pytest.mark.parametrize("text,expected", [
    ('{"proxy":"http://custom.test:1234"}', 'http://custom.test:1234'),
    ('{"mode":"member","proxy":"http://custom.test:1234"}', 'http://custom.test:1234'),
    ('{"mode":"direct"}', ''),
    ('{"proxy":""}', ''),
    ('{}', ''),
    ('{"proxy":"http://custom.test:1234","future":{"nested":true}}', 'http://custom.test:1234'),
])
def test_nonmember_preserves_local_choice(monkeypatch, tmp_path, text, expected):
    p = _path(monkeypatch, tmp_path)
    p.write_text(text)
    assert agy_proxy.load_proxy(member_proxy=lambda required: '') == expected


@pytest.mark.parametrize("text", ['{"proxy":"http://custom.test:1234"}', '{"mode":"direct"}', '{}'])
def test_unknown_membership_fails_closed(monkeypatch, tmp_path, text):
    p = _path(monkeypatch, tmp_path)
    p.write_text(text)
    def unavailable(required):
        raise agy_proxy.AgyProxyConfigError('status unavailable')
    with pytest.raises(agy_proxy.AgyProxyConfigError, match='status unavailable'):
        agy_proxy.child_env({}, member_proxy=unavailable)


def test_explicit_member_mode_remains_required_for_nonmember(monkeypatch, tmp_path):
    p = _path(monkeypatch, tmp_path)
    p.write_text('{"mode":"member"}')
    with pytest.raises(agy_proxy.AgyProxyConfigError, match='membership required'):
        agy_proxy.child_env({}, member_proxy=lambda required: '')
    with pytest.raises(agy_proxy.AgyProxyConfigError, match='unavailable'):
        agy_proxy.child_env({})

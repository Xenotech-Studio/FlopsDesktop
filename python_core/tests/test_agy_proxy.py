import pytest

from python_core.executor import agy_proxy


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


@pytest.mark.parametrize("text", ["{", "[]", '{"proxy":3}', '{"proxy":"socks5://127.0.0.1:1"}', '{"proxy":"http://host/path"}', '{"proxy":"http://host", "extra":true}'])
def test_invalid_proxy_is_error_not_direct(monkeypatch, tmp_path, text):
    p = _path(monkeypatch, tmp_path); p.write_text(text)
    with pytest.raises(agy_proxy.AgyProxyConfigError): agy_proxy.child_env({})


def test_proxy_is_per_child_and_does_not_leak_value_in_error(monkeypatch, tmp_path):
    p = _path(monkeypatch, tmp_path); p.write_text('{"proxy":"https://user:secret@device.example:443"}')
    env = agy_proxy.child_env({"ALL_PROXY":"ambient", "NO_PROXY":"ambient"})
    assert env["HTTP_PROXY"].startswith("https://")
    assert "ALL_PROXY" not in env and "NO_PROXY" not in env


def test_member_mode_is_explicit_and_custom_proxy_wins(monkeypatch, tmp_path):
    p = _path(monkeypatch, tmp_path)
    p.write_text('{"mode":"member"}')
    with pytest.raises(agy_proxy.AgyProxyConfigError):
        agy_proxy.child_env({})
    env = agy_proxy.child_env({}, member_proxy=lambda required: "http://127.0.0.1:17890")
    assert env["HTTPS_PROXY"] == "http://127.0.0.1:17890"
    p.write_text('{"mode":"member","proxy":"http://custom.test:1234"}')
    env = agy_proxy.child_env({}, member_proxy=lambda required: (_ for _ in ()).throw(AssertionError()))
    assert env["HTTPS_PROXY"] == "http://custom.test:1234"


def test_auto_and_explicit_direct_are_distinct(monkeypatch, tmp_path):
    p = _path(monkeypatch, tmp_path)
    calls = []
    decide = lambda required: calls.append(required) or "http://127.0.0.1:17890"
    assert agy_proxy.child_env({}, member_proxy=decide)["HTTPS_PROXY"].endswith(":17890")
    p.write_text('{"mode":"direct"}')
    assert agy_proxy.child_env({}, member_proxy=decide) == {}
    p.write_text('{"proxy":""}')
    assert agy_proxy.child_env({}, member_proxy=decide) == {}
    assert calls == [False]

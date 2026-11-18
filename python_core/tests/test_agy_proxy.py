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

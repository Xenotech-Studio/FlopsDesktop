"""Installer routing regressions use only loopback fixtures or mocked vendor commands."""
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
from pathlib import Path
from types import SimpleNamespace

import pytest

from python_cli import install_agents, ports_cli
from python_core.executor import coding_agent_install as installer


@pytest.mark.parametrize("platform,curl", [("darwin", "/usr/bin/curl"), ("linux", "/usr/bin/curl"), ("win32", "curl.exe")])
def test_explicit_proxy_cleans_bypass_and_preserves_other_environment(monkeypatch, platform, curl):
    for key in ("no_proxy", "NO_PROXY", "No_Proxy", "ALL_PROXY"):
        monkeypatch.setenv(key, "*")
    monkeypatch.setenv("KEEP_INSTALL_FIXTURE", "keep")
    monkeypatch.setattr(installer.sys, "platform", platform)
    monkeypatch.setattr(installer.shutil, "which", lambda _name: curl)
    calls = []

    def run(argv, *, env, **kw):
        assert env["KEEP_INSTALL_FIXTURE"] == "keep"
        assert env["HTTPS_PROXY"] == env["https_proxy"] == "http://proxy.fixture:8080"
        assert not any(key.lower() in ("no_proxy", "all_proxy") for key in env)
        calls.append(argv[0])
        if argv[0] == curl:
            assert argv[1:5] == ["--disable", "--noproxy", "", "--fail"]
            assert argv[-1] in (installer.AGENTS["claude"]["install_windows_url"],
                                installer.AGENTS["claude"]["install_unix_url"])
            Path(argv[argv.index("--output") + 1]).write_text("fixture script")
        else:
            curl_home = Path(env["CURL_HOME"])
            assert (curl_home / ".curlrc").read_text() == 'noproxy = ""\n'
        if argv[0] == "powershell":
            assert (curl_home / "_curlrc").read_text() == 'noproxy = ""\n'
            bootstrap = Path(argv[-1]).read_text()
            assert "[System.Net.WebRequest]::DefaultWebProxy = $proxy" in bootstrap
            assert "$uri, $false" in bootstrap
            assert "proxy.fixture" not in bootstrap + " ".join(argv)
            assert Path(argv[-1]).with_name("install.ps1").read_text() == "fixture script"
        return SimpleNamespace(returncode=0)

    monkeypatch.setattr(installer.subprocess, "run", run)
    assert installer._run_install("claude", "proxy.fixture:8080") == 0
    assert calls == [curl, "powershell" if platform == "win32" else "/bin/bash"]
    assert installer._install_env("claude", None)["NO_PROXY"] == "*"


def test_inherited_install_keeps_user_curl_configuration(monkeypatch, tmp_path):
    monkeypatch.setenv("CURL_HOME", str(tmp_path))
    monkeypatch.setenv("NO_PROXY", "*")
    config = tmp_path / ".curlrc"
    config.write_text('noproxy="*"\n')

    def assert_inherited(env):
        assert env["CURL_HOME"] == str(tmp_path)
        assert env["NO_PROXY"] == "*"

    def download(_url, _path, env, explicit_proxy):
        assert not explicit_proxy
        assert_inherited(env)
        return b"fixture script"

    def run(_argv, *, env, **_kwargs):
        assert_inherited(env)
        return SimpleNamespace(returncode=0)

    monkeypatch.setattr(installer, "_download_installer", download)
    monkeypatch.setattr(installer.subprocess, "run", run)
    assert installer._run_install("claude", None) == 0
    assert config.read_text() == 'noproxy="*"\n'


@pytest.mark.skipif(os.name == "nt" or not shutil.which("curl"), reason="Unix curl fixture")
def test_rejecting_proxy_does_not_fall_back_to_direct_target(monkeypatch):
    monkeypatch.setenv("NO_PROXY", "*")
    monkeypatch.setenv("no_proxy", "127.0.0.1")
    with socket.socket() as target, socket.socket() as proxy:
        for listener in (target, proxy):
            listener.bind(("127.0.0.1", 0))
            listener.listen()
            listener.settimeout(3)
        target_port, proxy_port = (item.getsockname()[1] for item in (target, proxy))
        request = []

        def serve():
            with proxy.accept()[0] as client:
                client.settimeout(2)
                request.append(client.recv(4096).split(b"\r\n")[0])
                client.sendall(b"HTTP/1.1 502 Fixture refused\r\nContent-Length: 0\r\n\r\n")

        thread = threading.Thread(target=serve)
        thread.start()
        monkeypatch.setitem(installer.AGENTS["claude"], "install_unix_url", f"https://127.0.0.1:{target_port}/")
        try:
            assert installer._run_install("claude", f"127.0.0.1:{proxy_port}") == 1
        finally:
            thread.join(4)
        assert request == [f"CONNECT 127.0.0.1:{target_port} HTTP/1.1".encode()]
        target.setblocking(False)
        with pytest.raises(BlockingIOError):
            target.accept()


@pytest.fixture
def cli_fixture(monkeypatch):
    with tempfile.TemporaryDirectory(prefix="flops-install-", dir="/tmp") as name:
        base = Path(name)
        folder = base / "coding-agents"
        folder.mkdir(mode=0o700)
        endpoint = folder / "control.sock"
        monkeypatch.setattr(ports_cli, "control_endpoint", lambda **_kw: str(endpoint))
        monkeypatch.setattr(install_agents, "control_endpoint", ports_cli.control_endpoint)
        calls = []
        monkeypatch.setattr(install_agents, "_run_install", lambda *args: calls.append(args) or 0)
        # Drive the production handoff without inspecting or installing a real binary.
        monkeypatch.setattr(install_agents, "_dispatch", lambda args, install: install(args.install_cmd, args.proxy))
        monkeypatch.setattr(install_agents.sys, "platform", "darwin")
        options = SimpleNamespace(install_cmd="claude", proxy="proxy.fixture:8080", force=False)
        yield base, endpoint, calls, options


def _bind(sock, endpoint):
    sock.bind(str(endpoint))
    endpoint.chmod(0o600)


@pytest.mark.skipif(os.name == "nt", reason="Unix control socket")
@pytest.mark.parametrize("core_present", [False, True])
def test_stale_socket_fallback_only_without_core(cli_fixture, monkeypatch, core_present):
    base, endpoint, calls, options = cli_fixture
    with socket.socket(socket.AF_UNIX) as server:
        _bind(server, endpoint)
    if core_present:
        (base / "runtime.pid").write_text(json.dumps({"pid": os.getpid(), "port": 18300}))
    probes = []

    def refused(address, timeout):
        probes.append(address)
        raise ConnectionRefusedError

    monkeypatch.setattr(install_agents.socket, "create_connection", refused)
    assert install_agents.dispatch(options) == int(core_present)
    assert calls == ([] if core_present else [("claude", "proxy.fixture:8080")])
    assert bool(probes) is not core_present
    assert endpoint.exists()


@pytest.mark.skipif(os.name == "nt", reason="Unix control socket")
def test_stale_socket_does_not_fall_back_when_runtime_port_accepts(cli_fixture, monkeypatch):
    _, endpoint, calls, options = cli_fixture
    with socket.socket(socket.AF_UNIX) as server:
        _bind(server, endpoint)
    # A reachable runtime is enough to block. It need not return /health.
    monkeypatch.setattr(install_agents.socket, "create_connection", lambda *_a, **_kw: socket.socket())
    assert install_agents.dispatch(options) == 1
    assert not calls


@pytest.mark.skipif(os.name == "nt", reason="Unix control socket")
@pytest.mark.parametrize("reply", ["drop", "accepted_then_refused"])
def test_delivered_or_unknown_install_is_never_retried(cli_fixture, monkeypatch, reply):
    _, endpoint, calls, options = cli_fixture
    monkeypatch.setattr(install_agents, "_core_absent", lambda _folder: pytest.fail("must not test fallback"))
    monkeypatch.setattr(install_agents.time, "sleep", lambda _seconds: None)
    with socket.socket(socket.AF_UNIX) as server:
        _bind(server, endpoint)
        server.listen()
        server.settimeout(3)
        requests = []

        def serve():
            import struct
            with server.accept()[0] as client:
                client.settimeout(3)
                with client.makefile("rb") as stream:
                    size = struct.unpack(">I", stream.read(4))[0]
                    requests.append(json.loads(stream.read(size))["op"])
                server.close()
                if reply == "accepted_then_refused":
                    body = json.dumps({"ok": True, "result": {"state": "running", "phase": "queued", "job_id": "test"}}).encode()
                    client.sendall(struct.pack(">I", len(body)) + body)

        thread = threading.Thread(target=serve)
        thread.start()
        try:
            assert install_agents.dispatch(options) == 1
        finally:
            thread.join(4)
        assert requests == ["coding_agents.start_install"]
        assert not calls


@pytest.mark.skipif(os.name == "nt" or not shutil.which("curl") or not shutil.which("openssl"),
                    reason="Unix curl and openssl fixture")
@pytest.mark.parametrize("config_location", [None, "HOME", "XDG_CONFIG_HOME", "CURL_HOME"])
@pytest.mark.parametrize("reject_payload", [False, True])
def test_both_install_stages_traverse_proxy(monkeypatch, tmp_path, config_location, reject_payload):
    import ssl

    cert, key = tmp_path / "cert.pem", tmp_path / "key.pem"
    subprocess.run(
        ["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
         "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost",
         "-keyout", str(key), "-out", str(cert)],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10, check=True,
    )
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls.load_cert_chain(cert, key)
    monkeypatch.setenv("NO_PROXY", "*")
    monkeypatch.setenv("no_proxy", "localhost")
    monkeypatch.setenv("CURL_CA_BUNDLE", str(cert))
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setenv("HOME", str(home))
    for name in ("XDG_CONFIG_HOME", "CURL_HOME", "BASH_ENV"):
        monkeypatch.delenv(name, raising=False)
    if config_location:
        config_dir = home if config_location == "HOME" else tmp_path / config_location
        config_dir.mkdir(exist_ok=True)
        monkeypatch.setenv(config_location, str(config_dir))
        conflict = config_dir / ("curlrc" if config_location == "XDG_CONFIG_HOME" else ".curlrc")
        conflict.write_text('noproxy="*"\n')

    with socket.socket() as proxy, socket.socket() as unproxied:
        for listener in (proxy, unproxied):
            listener.bind(("127.0.0.1", 0))
            listener.listen()
            listener.settimeout(4)
        authority = f"localhost:{unproxied.getsockname()[1]}"
        origin = f"https://{authority}"
        monkeypatch.setitem(installer.AGENTS["claude"], "install_unix_url", origin + "/install")
        requests, fixture_errors = [], []

        def respond():
            try:
                for index in range(2):
                    with proxy.accept()[0] as client:
                        client.settimeout(4)
                        with client.makefile("rb", buffering=0) as stream:
                            request = stream.readline().strip()
                            while stream.readline() not in (b"\r\n", b""):
                                pass
                        assert request == f"CONNECT {authority} HTTP/1.1".encode()
                        if index == 1 and reject_payload:
                            requests.append(b"/payload CONNECT rejected")
                            client.sendall(b"HTTP/1.1 502 Fixture refused\r\nContent-Length: 0\r\n\r\n")
                            continue
                        client.sendall(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                        with tls.wrap_socket(client, server_side=True) as connection:
                            with connection.makefile("rb") as stream:
                                request = stream.readline().strip()
                                while stream.readline() not in (b"\r\n", b""):
                                    pass
                            requests.append(request.split()[1])
                            body = (f'test -z "${{NO_PROXY+x}}${{no_proxy+x}}" || exit 1\n'
                                    f'curl -fsS {origin}/payload >/dev/null\n').encode() if len(requests) == 1 else b"fixture"
                            connection.sendall(b"HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: "
                                               + str(len(body)).encode() + b"\r\n\r\n" + body)
            except Exception as exc:
                fixture_errors.append(exc)

        direct_hits = []
        done = threading.Event()
        unproxied.settimeout(0.1)

        def watch_direct():
            while not done.is_set():
                try:
                    with unproxied.accept()[0]:
                        direct_hits.append(True)
                        break
                except TimeoutError:
                    continue

        watcher = threading.Thread(target=watch_direct)
        watcher.start()
        thread = threading.Thread(target=respond)
        thread.start()
        try:
            result = installer._run_install("claude", f"127.0.0.1:{proxy.getsockname()[1]}")
        finally:
            done.set()
            thread.join(9)
            watcher.join(1)
        assert not direct_hits
        assert not fixture_errors
        assert requests == [b"/install", b"/payload CONNECT rejected" if reject_payload else b"/payload"]
        assert (result != 0) == reject_payload
        if config_location:
            assert conflict.read_text() == 'noproxy="*"\n'
        unproxied.setblocking(False)
        with pytest.raises(BlockingIOError):
            unproxied.accept()


def test_explicit_windows_proxy_without_curl_fails_closed(monkeypatch):
    monkeypatch.setattr(installer.sys, "platform", "win32")
    monkeypatch.setattr(installer.shutil, "which", lambda _name: None)
    monkeypatch.setattr(installer.urllib.request, "build_opener", lambda *_args: pytest.fail("must not use urllib"))
    monkeypatch.setattr(installer.subprocess, "run", lambda *_a, **_kw: pytest.fail("must not start installer"))
    assert installer._run_install("claude", "127.0.0.1:8080") == 1


@pytest.mark.parametrize("platform", ("darwin", "linux", "win32"))
def test_agy_updates_with_native_command_after_proxy_preflight(monkeypatch, platform):
    from python_core.executor import coding_agent_install as installer

    monkeypatch.setattr(installer.sys, "platform", platform)
    exe = r"C:\fixture\agy.exe" if platform == "win32" else "/fixture/agy"
    proxy = "http://127.0.0.1:7890"
    calls = []

    def download(url, path, env, explicit_proxy):
        assert url == installer.AGENTS["agy"]["install_windows_url" if platform == "win32" else "install_unix_url"]
        assert explicit_proxy and env["HTTPS_PROXY"] == proxy
        calls.append("preflight")
        return b"bootstrap is not run for updates"

    def run(argv, *, env, **options):
        assert argv[-2:] == [exe, "update"]
        assert (argv[0] == "/usr/bin/sandbox-exec") == (platform == "darwin")
        assert env["HTTPS_PROXY"] == proxy
        assert options["stdin"] == installer.subprocess.DEVNULL
        calls.append("update")
        return SimpleNamespace(returncode=0)

    monkeypatch.setattr(installer, "_download_installer", download)
    monkeypatch.setattr(installer.subprocess, "run", run)
    options = {"update_executable": exe, "bridge_sandbox_port": 7890 if platform == "darwin" else None}
    assert installer._run_install("agy", proxy, **options) == 0
    assert calls == ["preflight", "update"]

    def rejected(*args):
        raise OSError("proxy rejected bootstrap")

    monkeypatch.setattr(installer, "_download_installer", rejected)
    assert installer._run_install("agy", proxy, **options) == 1
    assert calls == ["preflight", "update"]


@pytest.mark.skipif(sys.platform == "win32", reason="official Unix AGY shell download layout")
@pytest.mark.parametrize("proxy", ("http://127.0.0.1:7890", None))
def test_agy_managed_download_pins_route_without_transfer_deadline(monkeypatch, tmp_path, proxy):
    curl = tmp_path / "curl shim"
    args_path = tmp_path / "args"
    curl.write_text('#!/bin/sh\nprintf "<%s>" "$@" >> "$FIXTURE_ARGS"\nprintf "\\n" >> "$FIXTURE_ARGS"\n')
    curl.chmod(0o700)
    monkeypatch.setattr(installer, "_curl_binary", lambda: str(curl))
    monkeypatch.setenv("FIXTURE_ARGS", str(args_path))
    fixture = b'''STAGING_DIR="$HOME/.cache/antigravity/staging"
if true; then
    set -- https://manifest.example/fixture
    curl -fsSL "$1"
else
    wget -q -O - "$1"
fi
dst="$STAGING_DIR/fixture"
src=https://payload.example/fixture
if true; then
    curl -fsSL -o "$dst" "$src"
else
    wget -q -O "$dst" "$src"
fi
'''
    phase_file = tmp_path / "phase"
    script = tmp_path / "installer"
    script.write_bytes(installer._configure_agy_downloads(fixture, proxy, phase_file))
    phases = []
    execution = installer.InstallExecution()
    execution.progress = (phase_file, phases.append)
    assert execution.run(["/bin/sh", str(script)]).returncode == 0
    first, second = args_path.read_text().splitlines()
    route = "<--proxy><http://127.0.0.1:7890><--noproxy><>" if proxy else "<--proxy><><--noproxy><*>"
    assert route in first and route in second
    for args in (first, second):
        assert "<--max-time>" not in args
        assert "<--connect-timeout><15>" in args and "<--speed-limit><1>" in args
    assert first.startswith("<--disable>") and second.startswith("<--disable>")
    assert "<--proto-redir><=https>" in second
    assert phases[-1] == "release_payload"
    with pytest.raises(ValueError, match="download layout changed"):
        installer._configure_agy_downloads(fixture.replace(b"curl -fsSL", b"curl --something"), proxy, phase_file)


@pytest.mark.parametrize("windows", (False, True))
def test_unreviewed_agy_script_refused_even_if_known_fragments_remain(monkeypatch, windows):
    import hashlib

    reviewed = b'curl -fsSL "$1"\n"$BINARY_PATH" install\n'
    changed = reviewed + b'echo additional-command\n'
    monkeypatch.setitem(installer._AGY_INSTALLER_SHA256, windows, hashlib.sha256(reviewed).hexdigest())
    installer._verify_agy_installer(reviewed, windows)
    monkeypatch.setattr(installer, "sys", SimpleNamespace(platform="win32" if windows else "linux"))
    monkeypatch.setattr(installer, "_download_installer", lambda *args: changed)
    monkeypatch.setattr(installer.subprocess, "run", lambda *a, **k: pytest.fail("unreviewed script started"))
    phases = []
    assert installer._run_install("agy", "http://127.0.0.1:7890", phase=phases.append, quiet=True) == 1
    assert phases == ["downloading", "unreviewed_installer"]


def test_managed_download_timeout_classifies_curl_exit_code():
    execution = installer.InstallExecution()
    with pytest.raises(installer.InstallTimedOut):
        execution.run([sys.executable, "-c", "raise SystemExit(28)"], check=True, download_only=True)
    assert not execution.vendor_started


def test_install_step_can_outlive_old_deadline(monkeypatch):
    clock = [0]

    class LongRunningStep:
        def __enter__(self):
            return self

        def __exit__(self, *exc):
            pass

        def wait(self, *, timeout):
            assert timeout == 0.2
            clock[0] += 350
            if clock[0] < 1050:
                raise installer.subprocess.TimeoutExpired("fixture", timeout)
            return 0

    monkeypatch.setattr(installer.subprocess, "Popen", lambda *args, **kwargs: LongRunningStep())
    monkeypatch.setattr(installer, "time", SimpleNamespace(monotonic=lambda: clock[0]))
    execution = installer.InstallExecution()
    assert execution.run(["fixture"]).returncode == 0
    assert execution.vendor_started and clock[0] == 1050

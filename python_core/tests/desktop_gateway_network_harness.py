"""Chromium and real TLS/WSS within a disposable Linux network and mount namespace.

Run from FlopsDesktop with FLOPS_PROBE_DIRECTORY and FLOPS_ELECTRON set. The
launcher must bind an isolated hosts file over /etc/hosts and bring loopback up.
"""
from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess
import time
import threading

import uvicorn
from fastapi import FastAPI, Header, HTTPException, WebSocket

from python_core.shared.network_policy import NetworkPreferences
from python_core.shared.service.desktop_gateway import DesktopGateway


def main():
    root = Path(os.environ["FLOPS_PROBE_DIRECTORY"])
    cert = root / "suite.crt"
    key = root / "suite.key"
    subprocess.run([
        "openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", str(key),
        "-out", str(cert), "-days", "1", "-subj", "/CN=flops.xenotech.studio", "-addext",
        "subjectAltName=DNS:flops.xenotech.studio,DNS:flops-relay.xenotech.studio",
    ], check=True, capture_output=True)
    os.environ["SSL_CERT_FILE"] = str(cert)
    seen = []
    servers = []

    def start(address, tag):
        app = FastAPI()

        @app.get("/api/conversations/fixture/meta")
        def session(authorization: str = Header("")):
            if authorization != "Bearer isolated-fixture":
                raise HTTPException(401)
            seen.append((tag, "HTTP"))
            return {"origin": tag}

        @app.websocket("/api/ws/terminal")
        async def terminal(ws: WebSocket):
            if ws.query_params.get("access_token") != "isolated-fixture":
                await ws.close(code=1008)
                return
            seen.append((tag, "WSS"))
            await ws.accept()
            data = await ws.receive_json()
            assert data["type"] == "term_input"
            await ws.send_json({"type": "term_output", "origin": tag, "data_b64": data["data_b64"]})
            await ws.close()

        config = uvicorn.Config(app, host=address, port=443, ssl_keyfile=str(key), ssl_certfile=str(cert),
                                access_log=False, log_level="warning")
        server = uvicorn.Server(config)
        thread = threading.Thread(target=server.run, daemon=True)
        thread.start()
        servers.append((server, thread))
        for _ in range(100):
            if server.started:
                return
            time.sleep(0.02)
        raise RuntimeError(f"{tag} failed to start")

    def map_hosts(primary):
        text = "127.0.0.1 localhost\n127.0.0.3 flops-relay.xenotech.studio\n"
        if primary:
            text += f"{primary} flops.xenotech.studio\n"
        Path("/etc/hosts").write_text(text)

    def electron(name, gateway, expected=None):
        user_data = root / name
        user_data.mkdir()
        payload = {"directory": str(root), "gateway": gateway, "expected": expected}
        env = {**os.environ, "FLOPS_GATEWAY_PROBE": json.dumps(payload), "NO_PROXY": "*", "no_proxy": "*"}
        result = subprocess.run([
            os.environ["FLOPS_ELECTRON"], "tests/desktop-network-electron.cjs",
            f"--user-data-dir={user_data}", "--no-sandbox", "--disable-dev-shm-usage",
            "--disable-gpu", "--no-proxy-server",
        ], env=env, capture_output=True, text=True, timeout=30)
        print(name, result.stdout.strip(), flush=True)
        if result.returncode:
            raise RuntimeError(result.stderr)

    start("127.0.0.2", "primary")
    start("127.0.0.3", "relay")
    prefs = NetworkPreferences(root / "network-settings.json")
    prefs.save(True)
    NetworkPreferences(prefs.path)
    gateway = DesktopGateway()
    try:
        map_hosts("127.0.0.4")
        electron("baseline-tcp-failure", None)
        assert not seen, seen
        electron("core-tcp-failure", gateway.descriptor(), "relay")
        assert seen == [("relay", "HTTP"), ("relay", "WSS")], seen
        seen.clear()
        map_hosts(None)
        electron("core-dns-failure", gateway.descriptor(), "relay")
        assert seen == [("relay", "HTTP"), ("relay", "WSS")], seen
        seen.clear()
        map_hosts("127.0.0.2")
        electron("core-healthy", gateway.descriptor(), "primary")
        assert seen == [("primary", "HTTP"), ("primary", "WSS")], seen
    finally:
        gateway.stop()
        for server, thread in servers:
            server.should_exit = True
            thread.join(timeout=3)


if __name__ == "__main__":
    main()

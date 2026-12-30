#!/usr/bin/env python3
"""Flops Desktop local runtime service.

This runtime is the only component allowed to talk to remote Flops server
for auth/chat flows. GUI and CLI must call this local API instead.
"""

from __future__ import annotations

# When run as script (e.g. by Electron), parent dir must be on path for python_core.* imports.
if __name__ == "__main__":
    import sys
    from pathlib import Path
    _root = Path(__file__).resolve().parent.parent
    if str(_root) not in sys.path:
        sys.path.insert(0, str(_root))
    # This entry also exists in frozen builds: never start a second service just
    # to query a CLI catalog, and never require an external Python installation.
    if sys.argv[1:2] == ["--pty-exec"]:
        if sys.platform == "win32":
            raise SystemExit(1)
        from python_core.executor.pty_exec import main as pty_exec_main
        raise SystemExit(pty_exec_main(sys.argv[2:]))
    if sys.argv[1:2] == ["--subagent-model-catalog"]:
        from python_core.executor.cli_models import main as catalog_main
        catalog_main(sys.argv[2:])
        raise SystemExit(0)
    if sys.argv[1:2] == ["--agy-auth-probe-gate"]:
        from python_core.executor.agy_auth_status import run_windows_gate
        raise SystemExit(run_windows_gate(sys.argv[2:]))
    if sys.argv[1:2] == ["--coding-console-attest"]:
        if sys.platform != "win32":
            raise SystemExit(1)
        from python_core.executor.standard_conpty import attest_console
        try:
            raise SystemExit(attest_console(int(sys.argv[2]), sys.argv[3]))
        except (IndexError, ValueError):
            raise SystemExit(1)
    # Trusted desktop one-shot client.  It reuses python_cli's verified Unix
    # peer-owner / Windows SID + server-process-SID checks and never starts the
    # HTTP runtime or a second Core.
    if sys.argv[1:2] in (["--port-control"], ["--coding-agent-control"], ["--coding-agent-control-stdin"]):
        import json
        from python_cli.ports_cli import MAX_MESSAGE, ControlError, call
        try:
            private_input = sys.argv[1] == "--coding-agent-control-stdin"
            if private_input:
                raw = sys.stdin.buffer.read(MAX_MESSAGE + 1)
                if len(raw) > MAX_MESSAGE:
                    raise ControlError("bad_request", "oversized control request")
                request = json.loads(raw)
            else:
                request = json.loads(sys.argv[2]) if len(sys.argv) > 2 else {}
            op = str(request.pop("op", ""))
            if private_input != op.startswith("coding_agents.login_"):
                raise ControlError("bad_request", "invalid control request transport")
            namespace = "portfwd" if sys.argv[1] == "--port-control" else "coding-agents"
            result = call(op, control_namespace=namespace, **request)
            print(json.dumps({"ok": True, "result": result}, separators=(",", ":")))
        except ControlError as exc:
            print(json.dumps({"ok": False, "error": exc.code, "message": exc.message}, separators=(",", ":")))
        except Exception as exc:
            print(json.dumps({"ok": False, "error": "bad_request", "message": type(exc).__name__}, separators=(",", ":")))
        raise SystemExit(0)
    from python_core.shared.service.server import parse_args, run_server
    host_arg, port_arg = parse_args()
    print("CORE_RUNTIME_ENTRY", file=sys.stderr, flush=True)
    run_server(host_arg, port_arg)
else:
    from .shared.service.server import parse_args, run_server

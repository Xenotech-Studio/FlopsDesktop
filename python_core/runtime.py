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
    from python_core.shared.service.server import parse_args, run_server
    host_arg, port_arg = parse_args()
    print("CORE_RUNTIME_ENTRY", file=sys.stderr, flush=True)
    run_server(host_arg, port_arg)
else:
    from .shared.service.server import parse_args, run_server

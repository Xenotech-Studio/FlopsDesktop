# Run from the Desktop checkout with pytest, websocket-client and websockets installed.
# The fixtures use a temporary HOME, fake accounts and a local WebSocket relay.
param([string]$Python = "python")

$ErrorActionPreference = "Stop"
if ($env:OS -ne "Windows_NT") { throw "Run this acceptance check on Windows." }

Push-Location (Split-Path -Parent $PSScriptRoot)
try {
    & $Python -B -m pytest -q -p no:cacheprovider `
        python_core/tests/test_member_proxy.py::test_windows_agy_member_bridge_synthetic_relay `
        python_core/tests/test_coding_agents_windows.py::test_windows_agy_capability_and_other_agents
    if ($LASTEXITCODE -ne 0) { throw "Windows AGY bridge acceptance failed (exit $LASTEXITCODE)." }
} finally {
    Pop-Location
}

# Offline Checkbox Acceptance — Child stdin/stdout Bounded NDJSON Protocol (v1)

## 1. Security & Transport Invariants

- **Transport**: Parent spawns the native target child directly with `stdio: ["pipe", "pipe", "pipe"]` (`stdin` = parent -> target, `stdout` = target -> parent, `stderr` = diagnostic logs only).
- **Zero external listeners**: No HTTP, TCP, UDP, Unix socket, or named pipe server.
- **Zero arbitrary target / action commands**: The protocol exposes **only** fixed readback (`target:read-state`) and graceful exit (`target:shutdown`). The harness **never** sends click/toggle/key commands over the pipe; real checkbox manipulation goes exclusively through the host's official `ComputerUseController.experimentalSetCheckboxState` (macOS AX / Windows UIA).
- **Bounded framing**: UTF-8 NDJSON (`\n` terminated; `\r\n` accepted on read for Windows). Hard cap **`MAX_NDJSON_LINE_BYTES = 16384`** (16 KiB) enforced before buffering. Oversize lines, malformed JSON, non-object JSON, wrong `protocolVersion`, unknown `type`, or truncated EOF immediately fail closed and invalidate the session.

## 2. Session Environment Variables (Parent -> Child)

Passed exclusively via child process `env` (never via target/PID CLI flags):

| Env Key | Description |
| :--- | :--- |
| `FLOPS_OFFLINE_CHECKBOX_ACCEPTANCE` | Must equal `"1"` |
| `FLOPS_ACCEPTANCE_PROTOCOL_VERSION` | Must equal `"1"` |
| `FLOPS_ACCEPTANCE_SESSION_ID` | Per-launch 16-byte random hex (`32` chars) |
| `FLOPS_ACCEPTANCE_NONCE` | Per-launch 16-byte random hex (`32` chars) |
| `FLOPS_ACCEPTANCE_HANDSHAKE` | Per-launch 16-byte random hex (`32` chars, echoed only in `target:ready`) |
| `FLOPS_ACCEPTANCE_SCENARIO_ID` | Fixed `"standard_checkbox_off_to_on_readback"` |
| `FLOPS_ACCEPTANCE_MAX_LIFETIME_MS` | Auto-expiry watchdog duration in ms (`5000..120000`) |
| `FLOPS_ACCEPTANCE_USER_DATA_DIR` | Dedicated isolated temp directory |
| `FLOPS_ACCEPTANCE_DISABLE_RESUME` | `"1"` (disables OS window restoration) |
| `FLOPS_ACCEPTANCE_SELFTEST_DOUBLE` | **Stripped by default** from inherited env; set to `"1"` ONLY in trusted headless pipe-selftest mode (`headless_pipe_test` on macOS or Windows). Real GUI targets (`macos_appkit_gui` / `windows_win32_non_activating`) MUST reject `"1"`; pure-CLI selftest doubles MUST require `"1"`. |

## 3. Fixed Platform Target Profiles

| Field | macOS GUI (`macos_appkit_gui`) | macOS CLI Selftest Double (`headless_pipe_test`) | Windows GUI (`windows_win32_non_activating`) | Windows CLI Selftest Double (`headless_pipe_test`) |
| :--- | :--- | :--- | :--- | :--- |
| `platform` | `"darwin"` | `"darwin"` | `"win32"` | `"win32"` |
| `targetKind` | `"macos_appkit_gui"` (**required**) | `"headless_pipe_test"` (**required**, forbidden in live/host/dispatch) | `"windows_win32_non_activating"` (**required**; empty / old `"windows_win32_gui"` rejected) | `"headless_pipe_test"` (**required**, forbidden in live/host/dispatch) |
| `windowNumber` | Positive safe integer `NSWindow.windowNumber > 0` (**required**) | `0` (**required**) | N/A | N/A |
| `scenarioId` | `"standard_checkbox_off_to_on_readback"` | `"standard_checkbox_off_to_on_readback"` | `"standard_checkbox_off_to_on_readback"` | `"standard_checkbox_off_to_on_readback"` |
| `windowTitle` | `"FlopsCheckboxTarget-Standard"` | `"FlopsCheckboxTarget-HeadlessPipeSelftest"` | `"FlopsCheckboxTarget-Standard"` | `"FlopsCheckboxTarget-HeadlessPipeSelftest"` |
| `windowIdentifier` | `"flops.target.win.standard"` | `"flops.target.win.headless_pipe_selftest"` | `""` (raw Win32 `HWND` empty UIA `AutomationId`) | `"flops.target.win.headless_pipe_selftest"` |
| `windowNativeHandle` | `0` | `0` | Positive safe integer `HWND` (**required strict number `> 0`**) | `0` (**required strict number `0`**) |
| `elementIdentifier` | `"flops.target.cb.std_off"` | `"flops.target.cb.headless_pipe_selftest"` | `"2001"` (Win32 numeric control ID `2001`, UIA `AutomationId`) | `"flops.target.cb.headless_pipe_selftest"` |
| `elementTitle` | `"StdCheckboxOff"` | `"HeadlessPipeSelftestCheckbox"` | `"FlopsTarget_NormalCheckbox"` (Win32 checkbox text, UIA `Name`) | `"HeadlessPipeSelftestCheckbox"` |

## 4. Exact Wire Examples

### 4.1 Handshake: Target -> Parent (`target:ready`)

**macOS real AppKit GUI example (`targetKind="macos_appkit_gui"`, `windowNumber > 0`):**
```json
{"protocolVersion":1,"type":"target:ready","targetKind":"macos_appkit_gui","windowNumber":4182,"sessionId":"a1b2c3d4e5f60718293a4b5c6d7e8f90","nonce":"102030405060708090a0b0c0d0e0f001","handshakeToken":"ffeeddccbbaa99887766554433221100","pid":42100,"platform":"darwin","scenarioId":"standard_checkbox_off_to_on_readback","windowTitle":"FlopsCheckboxTarget-Standard","windowIdentifier":"flops.target.win.standard","windowNativeHandle":0,"elementIdentifier":"flops.target.cb.std_off","elementTitle":"StdCheckboxOff","nonActivating":true,"checked":false,"disabled":false,"actionCount":0,"selfBecameFrontmost":false,"selfBecameActive":false,"anyWindowBecameKeyOrMain":false}
```

**macOS CLI selftest double example (`targetKind="headless_pipe_test"`, `windowNumber=0`, distinct selftest IDs, requires `FLOPS_ACCEPTANCE_SELFTEST_DOUBLE=1`):**
```json
{"protocolVersion":1,"type":"target:ready","targetKind":"headless_pipe_test","windowNumber":0,"sessionId":"a1b2c3d4e5f60718293a4b5c6d7e8f90","nonce":"102030405060708090a0b0c0d0e0f001","handshakeToken":"ffeeddccbbaa99887766554433221100","pid":42101,"platform":"darwin","scenarioId":"standard_checkbox_off_to_on_readback","windowTitle":"FlopsCheckboxTarget-HeadlessPipeSelftest","windowIdentifier":"flops.target.win.headless_pipe_selftest","windowNativeHandle":0,"elementIdentifier":"flops.target.cb.headless_pipe_selftest","elementTitle":"HeadlessPipeSelftestCheckbox","nonActivating":true,"checked":false,"disabled":false,"actionCount":0,"selfBecameFrontmost":false,"selfBecameActive":false,"anyWindowBecameKeyOrMain":false}
```

**Windows real Win32 GUI example (`targetKind="windows_win32_non_activating"`, numeric control `2001` + `FlopsTarget_NormalCheckbox` + positive `HWND`):**
```json
{"protocolVersion":1,"type":"target:ready","targetKind":"windows_win32_non_activating","sessionId":"a1b2c3d4e5f60718293a4b5c6d7e8f90","nonce":"102030405060708090a0b0c0d0e0f001","handshakeToken":"ffeeddccbbaa99887766554433221100","pid":18420,"platform":"win32","scenarioId":"standard_checkbox_off_to_on_readback","windowTitle":"FlopsCheckboxTarget-Standard","windowIdentifier":"","windowNativeHandle":196942,"elementIdentifier":"2001","elementTitle":"FlopsTarget_NormalCheckbox","nonActivating":true,"checked":false,"disabled":false,"actionCount":0,"selfBecameFrontmost":false,"selfBecameActive":false,"anyWindowBecameKeyOrMain":false}
```

**Windows CLI selftest double example (`targetKind="headless_pipe_test"`, strict `windowNativeHandle=0`, distinct selftest IDs, requires `FLOPS_ACCEPTANCE_SELFTEST_DOUBLE=1`):**
```json
{"protocolVersion":1,"type":"target:ready","targetKind":"headless_pipe_test","sessionId":"a1b2c3d4e5f60718293a4b5c6d7e8f90","nonce":"102030405060708090a0b0c0d0e0f001","handshakeToken":"ffeeddccbbaa99887766554433221100","pid":18421,"platform":"win32","scenarioId":"standard_checkbox_off_to_on_readback","windowTitle":"FlopsCheckboxTarget-HeadlessPipeSelftest","windowIdentifier":"flops.target.win.headless_pipe_selftest","windowNativeHandle":0,"elementIdentifier":"flops.target.cb.headless_pipe_selftest","elementTitle":"HeadlessPipeSelftestCheckbox","nonActivating":true,"checked":false,"disabled":false,"actionCount":0,"selfBecameFrontmost":false,"selfBecameActive":false,"anyWindowBecameKeyOrMain":false}
```

### 4.2 Ground-Truth Readback Request: Parent -> Target (`target:read-state`)

```json
{"protocolVersion":1,"type":"target:read-state","sessionId":"a1b2c3d4e5f60718293a4b5c6d7e8f90","nonce":"102030405060708090a0b0c0d0e0f001","reqId":"1"}
```

### 4.3 Ground-Truth Readback Reply: Target -> Parent (`target:state`)

```json
{"protocolVersion":1,"type":"target:state","sessionId":"a1b2c3d4e5f60718293a4b5c6d7e8f90","nonce":"102030405060708090a0b0c0d0e0f001","reqId":"1","pid":18420,"checked":true,"disabled":false,"actionCount":1,"selfBecameFrontmost":false,"selfBecameActive":false,"anyWindowBecameKeyOrMain":false}
```

### 4.4 Graceful Shutdown: Parent -> Target (`target:shutdown`) & Target -> Parent (`target:bye`)

Parent writes `target:shutdown` then closes `stdin`:
```json
{"protocolVersion":1,"type":"target:shutdown","sessionId":"a1b2c3d4e5f60718293a4b5c6d7e8f90","nonce":"102030405060708090a0b0c0d0e0f001","reason":"normal_end"}
```

Target flushes `target:bye` on `stdout`, closes window(s) without activating, and exits with code `0`:
```json
{"protocolVersion":1,"type":"target:bye","sessionId":"a1b2c3d4e5f60718293a4b5c6d7e8f90","nonce":"102030405060708090a0b0c0d0e0f001","pid":18420,"reason":"normal_end"}
```

## 5. EOF, Timeout & Failure Rules

- **Target `stdin` EOF**: Target treats EOF as an implicit graceful shutdown (`reason: "stdin_eof"`), emits `target:bye` (best-effort), and exits cleanly (`0`).
- **Parent `stdout` EOF / `stdin` error / protocol error**: Parent immediately invalidates `boundTarget`, fails all pending `target:read-state` requests, and cancels any active acceptance run (`cancelled_by_target_disconnect`).
- **Handshake / read / shutdown timeouts**:
  - Handshake (`targetReadyTimeoutMs`): sends `target:shutdown` + closes `stdin` on timeout; rejects launch (`controlled_target_timeout`).
  - Readback (`targetReadTimeoutMs`): deletes pending `reqId` and resolves `controlled_target_read_timeout`.
  - Max lifetime (`maxTargetLifetimeMs`): both parent and child run independent auto-expiry watchdogs (`duration_elapsed`).
  - Graceful stop (`shutdownGraceMs`): parent writes `target:shutdown`, ends `stdin`, waits up to `shutdownGraceMs` for normal exit without blind immediate `SIGKILL`.

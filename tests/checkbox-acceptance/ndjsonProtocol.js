"use strict";

const crypto = require("node:crypto");

const PROTOCOL_VERSION = 1;
const MAX_NDJSON_LINE_BYTES = 16384; // Hard 16 KiB cap per NDJSON line

const ALLOWED_PARENT_TO_TARGET_TYPES = Object.freeze([
  "target:read-state",
  "target:shutdown",
]);

const ALLOWED_TARGET_TO_PARENT_TYPES = Object.freeze([
  "target:ready",
  "target:state",
  "target:bye",
]);

const ENV_KEYS = Object.freeze({
  ACCEPTANCE_FLAG: "FLOPS_OFFLINE_CHECKBOX_ACCEPTANCE",
  PROTOCOL_VERSION: "FLOPS_ACCEPTANCE_PROTOCOL_VERSION",
  SESSION_ID: "FLOPS_ACCEPTANCE_SESSION_ID",
  NONCE: "FLOPS_ACCEPTANCE_NONCE",
  HANDSHAKE_TOKEN: "FLOPS_ACCEPTANCE_HANDSHAKE",
  SCENARIO_ID: "FLOPS_ACCEPTANCE_SCENARIO_ID",
  MAX_LIFETIME_MS: "FLOPS_ACCEPTANCE_MAX_LIFETIME_MS",
  USER_DATA_DIR: "FLOPS_ACCEPTANCE_USER_DATA_DIR",
  DISABLE_RESUME: "FLOPS_ACCEPTANCE_DISABLE_RESUME",
  SELFTEST_DOUBLE: "FLOPS_ACCEPTANCE_SELFTEST_DOUBLE",
});

const MACOS_TARGET_KINDS = Object.freeze({
  APPKIT_GUI: "macos_appkit_gui",
  HEADLESS_PIPE_TEST: "headless_pipe_test",
});

const WIN32_TARGET_KINDS = Object.freeze({
  WIN32_GUI: "windows_win32_non_activating",
  HEADLESS_PIPE_TEST: "headless_pipe_test",
});

function timingSafeStringEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  if (!a || a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
  } catch (_e) {
    return false;
  }
}

function isPlainObject(v) {
  return Boolean(v && typeof v === "object" && !Array.isArray(v));
}

function encodeParentFrame(frame) {
  if (!isPlainObject(frame)) {
    throw new Error("NDJSON frame must be a plain object.");
  }
  if (!ALLOWED_PARENT_TO_TARGET_TYPES.includes(frame.type)) {
    throw new Error(`Disallowed parent-to-target NDJSON message type: ${String(frame.type)}`);
  }
  const normalized = {
    protocolVersion: PROTOCOL_VERSION,
    ...frame,
  };
  const json = JSON.stringify(normalized);
  if (json.includes("\n") || json.includes("\r")) {
    throw new Error("Encoded NDJSON frame must not contain raw newline characters.");
  }
  const line = `${json}\n`;
  if (Buffer.byteLength(line, "utf8") > MAX_NDJSON_LINE_BYTES) {
    throw new Error(`Encoded NDJSON frame exceeds ${MAX_NDJSON_LINE_BYTES} bytes.`);
  }
  return line;
}

/**
 * Incremental bounded NDJSON parser for child stdout.
 * Enforces hard per-line byte limit BEFORE allocating unbounded buffers.
 * Rejects malformed JSON, non-plain-object frames, unsupported protocolVersion, and unknown message types.
 */
function createBoundedNdjsonParser({
  maxLineBytes = MAX_NDJSON_LINE_BYTES,
  onMessage,
  onProtocolError,
} = {}) {
  const limit = Math.max(256, Math.min(MAX_NDJSON_LINE_BYTES, Math.round(Number(maxLineBytes) || MAX_NDJSON_LINE_BYTES)));
  let chunks = [];
  let bufferedBytes = 0;
  let failed = false;

  function fail(code, message) {
    if (failed) return;
    failed = true;
    chunks = [];
    bufferedBytes = 0;
    try {
      onProtocolError?.({ code, message });
    } catch (_e) {
      /* ignore */
    }
  }

  function processLineBuffer(lineBuf) {
    if (failed) return;
    // Strip optional trailing CR for Windows CRLF compatibility
    const trimmedBuf = (lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 0x0d)
      ? lineBuf.subarray(0, lineBuf.length - 1)
      : lineBuf;
    const text = trimmedBuf.toString("utf8");
    if (!text.trim()) {
      fail("protocol_empty_line", "Received empty NDJSON line from controlled target.");
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (err) {
      fail("protocol_malformed_json", `Malformed NDJSON from controlled target: ${err?.message || err}`);
      return;
    }
    if (!isPlainObject(parsed)) {
      fail("protocol_invalid_frame", "NDJSON frame from controlled target must be a JSON object.");
      return;
    }
    if (parsed.protocolVersion !== PROTOCOL_VERSION) {
      fail("protocol_version_mismatch", `Unsupported NDJSON protocolVersion: ${String(parsed.protocolVersion)}`);
      return;
    }
    if (!ALLOWED_TARGET_TO_PARENT_TYPES.includes(parsed.type)) {
      fail("protocol_unknown_type", `Unknown or disallowed target message type: ${String(parsed.type)}`);
      return;
    }
    try {
      onMessage?.(parsed);
    } catch (err) {
      fail("protocol_handler_error", err?.message || String(err));
    }
  }

  function push(chunk) {
    if (failed || chunk == null) return;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
    if (buf.length === 0) return;

    let offset = 0;
    while (offset < buf.length && !failed) {
      const nlIdx = buf.indexOf(0x0a, offset);
      if (nlIdx === -1) {
        const rest = buf.subarray(offset);
        if (bufferedBytes + rest.length > limit) {
          fail("protocol_line_too_long", `NDJSON line exceeded max length of ${limit} bytes without newline.`);
          return;
        }
        chunks.push(rest);
        bufferedBytes += rest.length;
        return;
      }

      const slice = buf.subarray(offset, nlIdx);
      const totalLineBytes = bufferedBytes + slice.length + 1; // including '\n'
      if (totalLineBytes > limit) {
        fail("protocol_line_too_long", `NDJSON line length ${totalLineBytes} exceeded max limit ${limit} bytes.`);
        return;
      }
      const fullLine = chunks.length > 0 ? Buffer.concat([...chunks, slice]) : slice;
      chunks = [];
      bufferedBytes = 0;
      offset = nlIdx + 1;
      processLineBuffer(fullLine);
    }
  }

  function end() {
    if (failed) return;
    if (bufferedBytes > 0) {
      fail("protocol_truncated_frame", "Child stdout reached EOF with an unterminated NDJSON line.");
    }
  }

  return {
    push,
    end,
    isFailed: () => failed,
  };
}

function validateReadyFrame(msg, expected) {
  if (!isPlainObject(msg) || msg.type !== "target:ready") {
    return { ok: false, reason: "not_ready_frame" };
  }
  if (msg.protocolVersion !== PROTOCOL_VERSION) {
    return { ok: false, reason: "protocol_version_mismatch" };
  }
  if (!timingSafeStringEqual(msg.sessionId, expected.sessionId)) {
    return { ok: false, reason: "session_id_mismatch" };
  }
  if (!timingSafeStringEqual(msg.nonce, expected.nonce)) {
    return { ok: false, reason: "nonce_mismatch" };
  }
  if (!timingSafeStringEqual(msg.handshakeToken, expected.handshakeToken)) {
    return { ok: false, reason: "handshake_token_mismatch" };
  }
  if (!Number.isInteger(msg.pid) || msg.pid !== expected.pid) {
    return { ok: false, reason: "pid_mismatch" };
  }
  if (msg.platform !== expected.platform) {
    return { ok: false, reason: "platform_mismatch" };
  }
  // macOS MUST explicitly declare targetKind (decided strictly by parent's trusted test mode, never child-selected)
  // and enforce real positive safe integer windowNumber for macos_appkit_gui vs windowNumber === 0 for headless_pipe_test.
  let verifiedTargetKind = typeof msg.targetKind === "string" ? msg.targetKind : "";
  let verifiedWindowNumber = 0;
  if (expected.platform === "darwin") {
    const allowedKinds = [MACOS_TARGET_KINDS.APPKIT_GUI, MACOS_TARGET_KINDS.HEADLESS_PIPE_TEST];
    if (!allowedKinds.includes(verifiedTargetKind)) {
      return { ok: false, reason: "missing_or_invalid_target_kind" };
    }
    if (!expected.expectedTargetKind || verifiedTargetKind !== expected.expectedTargetKind) {
      return { ok: false, reason: "target_kind_mismatch" };
    }
    if (typeof msg.windowNumber !== "number" || !Number.isSafeInteger(msg.windowNumber)) {
      return { ok: false, reason: "invalid_window_number" };
    }
    if (verifiedTargetKind === MACOS_TARGET_KINDS.APPKIT_GUI) {
      if (msg.windowNumber <= 0) {
        return { ok: false, reason: "missing_positive_window_number" };
      }
      verifiedWindowNumber = msg.windowNumber;
    } else {
      if (msg.windowNumber !== 0) {
        return { ok: false, reason: "headless_pipe_nonzero_window_number" };
      }
      verifiedWindowNumber = 0;
    }
  } else if (expected.platform === "win32") {
    const allowedWinKinds = [WIN32_TARGET_KINDS.WIN32_GUI, WIN32_TARGET_KINDS.HEADLESS_PIPE_TEST];
    if (!allowedWinKinds.includes(verifiedTargetKind)) {
      return { ok: false, reason: "missing_or_invalid_target_kind" };
    }
    if (!allowedWinKinds.includes(expected.expectedTargetKind) || verifiedTargetKind !== expected.expectedTargetKind) {
      return { ok: false, reason: "target_kind_mismatch" };
    }
    if (
      typeof msg.windowNativeHandle !== "number" ||
      !Number.isSafeInteger(msg.windowNativeHandle) ||
      msg.windowNativeHandle < 0
    ) {
      return { ok: false, reason: "invalid_window_native_handle" };
    }
    if (verifiedTargetKind === WIN32_TARGET_KINDS.WIN32_GUI) {
      if (msg.windowNativeHandle <= 0) {
        return { ok: false, reason: "missing_window_native_handle" };
      }
    } else if (msg.windowNativeHandle !== 0) {
      return { ok: false, reason: "headless_pipe_nonzero_window_native_handle" };
    }
  } else if (expected.expectedTargetKind && verifiedTargetKind !== expected.expectedTargetKind) {
    return { ok: false, reason: verifiedTargetKind ? "target_kind_mismatch" : "missing_or_invalid_target_kind" };
  }
  if (msg.scenarioId !== expected.scenarioId) {
    return { ok: false, reason: "scenario_mismatch" };
  }
  if (msg.windowTitle !== expected.windowTitle) {
    return { ok: false, reason: "window_title_mismatch" };
  }
  const actualWinId = msg.windowIdentifier == null ? "" : String(msg.windowIdentifier);
  if (actualWinId !== String(expected.windowIdentifier || "")) {
    return { ok: false, reason: "window_identifier_mismatch" };
  }
  if (msg.elementIdentifier !== expected.elementIdentifier) {
    return { ok: false, reason: "element_identifier_mismatch" };
  }
  if (msg.elementTitle !== expected.elementTitle) {
    return { ok: false, reason: "element_title_mismatch" };
  }
  if (msg.nonActivating !== true) {
    return { ok: false, reason: "non_activating_required" };
  }
  if (msg.checked !== false || msg.disabled !== false || msg.actionCount !== 0) {
    return { ok: false, reason: "initial_checkbox_state_invalid" };
  }
  if (
    msg.selfBecameFrontmost !== false ||
    msg.selfBecameActive !== false ||
    msg.anyWindowBecameKeyOrMain !== false
  ) {
    return { ok: false, reason: "initial_activation_telemetry_invalid" };
  }

  let rawHandle = 0;
  if (msg.windowNativeHandle !== undefined && msg.windowNativeHandle !== null) {
    if (
      typeof msg.windowNativeHandle !== "number" ||
      !Number.isSafeInteger(msg.windowNativeHandle) ||
      msg.windowNativeHandle < 0
    ) {
      return { ok: false, reason: "invalid_window_native_handle" };
    }
    rawHandle = msg.windowNativeHandle;
  }
  if (expected.windowNativeHandleRequired && rawHandle <= 0) {
    return { ok: false, reason: "missing_window_native_handle" };
  }

  return { ok: true, windowNativeHandle: rawHandle, targetKind: verifiedTargetKind, windowNumber: verifiedWindowNumber };
}

function validateStateFrame(msg, expected) {
  if (!isPlainObject(msg) || msg.type !== "target:state") {
    return { ok: false, reason: "not_state_frame" };
  }
  if (msg.protocolVersion !== PROTOCOL_VERSION) {
    return { ok: false, reason: "protocol_version_mismatch" };
  }
  if (!timingSafeStringEqual(msg.sessionId, expected.sessionId)) {
    return { ok: false, reason: "session_id_mismatch" };
  }
  if (!timingSafeStringEqual(msg.nonce, expected.nonce)) {
    return { ok: false, reason: "nonce_mismatch" };
  }
  if (!Number.isInteger(msg.pid) || msg.pid !== expected.pid) {
    return { ok: false, reason: "pid_mismatch" };
  }
  if (typeof msg.reqId !== "string" || !msg.reqId) {
    return { ok: false, reason: "invalid_req_id" };
  }
  if (
    typeof msg.checked !== "boolean" ||
    typeof msg.disabled !== "boolean" ||
    typeof msg.actionCount !== "number" ||
    !Number.isSafeInteger(msg.actionCount) ||
    msg.actionCount < 0 ||
    typeof msg.selfBecameFrontmost !== "boolean" ||
    typeof msg.selfBecameActive !== "boolean" ||
    typeof msg.anyWindowBecameKeyOrMain !== "boolean"
  ) {
    return { ok: false, reason: "invalid_state_fields" };
  }
  return {
    ok: true,
    reqId: msg.reqId,
    checked: msg.checked,
    disabled: msg.disabled,
    actionCount: msg.actionCount,
    selfBecameFrontmost: msg.selfBecameFrontmost,
    selfBecameActive: msg.selfBecameActive,
    anyWindowBecameKeyOrMain: msg.anyWindowBecameKeyOrMain,
    pid: msg.pid,
  };
}

function validateByeFrame(msg, expected) {
  if (!isPlainObject(msg) || msg.type !== "target:bye") {
    return { ok: false, reason: "not_bye_frame" };
  }
  if (msg.protocolVersion !== PROTOCOL_VERSION) {
    return { ok: false, reason: "protocol_version_mismatch" };
  }
  if (!timingSafeStringEqual(msg.sessionId, expected.sessionId)) {
    return { ok: false, reason: "session_id_mismatch" };
  }
  if (!timingSafeStringEqual(msg.nonce, expected.nonce)) {
    return { ok: false, reason: "nonce_mismatch" };
  }
  if (!Number.isInteger(msg.pid) || msg.pid !== expected.pid) {
    return { ok: false, reason: "pid_mismatch" };
  }
  return { ok: true, reason: typeof msg.reason === "string" ? msg.reason : "" };
}

module.exports = {
  PROTOCOL_VERSION,
  MAX_NDJSON_LINE_BYTES,
  ALLOWED_PARENT_TO_TARGET_TYPES,
  ALLOWED_TARGET_TO_PARENT_TYPES,
  ENV_KEYS,
  MACOS_TARGET_KINDS,
  WIN32_TARGET_KINDS,
  timingSafeStringEqual,
  encodeParentFrame,
  createBoundedNdjsonParser,
  validateReadyFrame,
  validateStateFrame,
  validateByeFrame,
};

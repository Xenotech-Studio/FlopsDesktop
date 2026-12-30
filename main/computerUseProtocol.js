"use strict";

const SUPPORTED_PLATFORMS = Object.freeze(["darwin", "win32"]);
const SUPPORTED_BUTTONS = Object.freeze(["left", "right", "middle"]);
const SUPPORTED_MODIFIERS = Object.freeze(["primary", "cmd", "meta", "ctrl", "alt", "shift"]);

const MOD_SHIFT = 1 << 0;
const MOD_CTRL = 1 << 1;
const MOD_ALT = 1 << 2;
const MOD_SUPER = 1 << 3; // macOS Command / Windows Win key

const MAX_TYPE_TEXT_LENGTH = 2000;
const MAX_SCROLL_DELTA = 5000;
const MIN_DRAG_DURATION_MS = 80;
const MAX_DRAG_DURATION_MS = 3000;
const DEFAULT_DRAG_DURATION_MS = 400;
const MIN_DIRECT_UI_TIMEOUT_MS = 200;
const MAX_DIRECT_UI_TIMEOUT_MS = 3000;
const DEFAULT_DIRECT_UI_TIMEOUT_MS = 1500;
const DEFAULT_WINDOW_ACTION_TIMEOUT_MS = 2500;
const MAX_WINDOW_ACTION_TIMEOUT_MS = 5000;

// macOS Carbon Events.h kVK_* virtual keycodes (ANSI layout)
const MACOS_KEYCODES = Object.freeze({
  a: 0x00, s: 0x01, d: 0x02, f: 0x03, h: 0x04, g: 0x05, z: 0x06, x: 0x07,
  c: 0x08, v: 0x09, b: 0x0b, q: 0x0c, w: 0x0d, e: 0x0e, r: 0x0f, y: 0x10,
  t: 0x11, "1": 0x12, "2": 0x13, "3": 0x14, "4": 0x15, "6": 0x16, "5": 0x17,
  "=": 0x18, "9": 0x19, "7": 0x1a, "-": 0x1b, "8": 0x1c, "0": 0x1d, "]": 0x1e,
  o: 0x1f, u: 0x20, "[": 0x21, i: 0x22, p: 0x23, l: 0x25, j: 0x26, "'": 0x27,
  k: 0x28, ";": 0x29, "\\": 0x2a, ",": 0x2b, "/": 0x2c, n: 0x2d, m: 0x2e,
  ".": 0x2f, "`": 0x32,
  enter: 0x24, return: 0x24,
  tab: 0x30,
  space: 0x31, " ": 0x31,
  backspace: 0x33,
  escape: 0x35, esc: 0x35,
  delete: 0x75, forwarddelete: 0x75, del: 0x75,
  home: 0x73, end: 0x77,
  page_up: 0x74, pageup: 0x74,
  page_down: 0x79, pagedown: 0x79,
  left: 0x7b, arrowleft: 0x7b,
  right: 0x7c, arrowright: 0x7c,
  down: 0x7d, arrowdown: 0x7d,
  up: 0x7e, arrowup: 0x7e,
  f1: 0x7a, f2: 0x78, f3: 0x63, f4: 0x76, f5: 0x60, f6: 0x61,
  f7: 0x62, f8: 0x64, f9: 0x65, f10: 0x6d, f11: 0x67, f12: 0x6f,
});

// Windows Win32 VK_* virtual keycodes
const WINDOWS_KEYCODES = Object.freeze({
  a: 0x41, b: 0x42, c: 0x43, d: 0x44, e: 0x45, f: 0x46, g: 0x47, h: 0x48,
  i: 0x49, j: 0x4a, k: 0x4b, l: 0x4c, m: 0x4d, n: 0x4e, o: 0x4f, p: 0x50,
  q: 0x51, r: 0x52, s: 0x53, t: 0x54, u: 0x55, v: 0x56, w: 0x57, x: 0x58,
  y: 0x59, z: 0x5a,
  "0": 0x30, "1": 0x31, "2": 0x32, "3": 0x33, "4": 0x34,
  "5": 0x35, "6": 0x36, "7": 0x37, "8": 0x38, "9": 0x39,
  "-": 0xbd, "=": 0xbb, "[": 0xdb, "]": 0xdd, "\\": 0xdc,
  ";": 0xba, "'": 0xde, ",": 0xbc, ".": 0xbe, "/": 0xbf, "`": 0xc0,
  enter: 0x0d, return: 0x0d,
  tab: 0x09,
  space: 0x20, " ": 0x20,
  backspace: 0x08,
  escape: 0x1b, esc: 0x1b,
  delete: 0x2e, forwarddelete: 0x2e, del: 0x2e,
  home: 0x24, end: 0x23,
  page_up: 0x21, pageup: 0x21,
  page_down: 0x22, pagedown: 0x22,
  left: 0x25, arrowleft: 0x25,
  up: 0x26, arrowup: 0x26,
  right: 0x27, arrowright: 0x27,
  down: 0x28, arrowdown: 0x28,
  f1: 0x70, f2: 0x71, f3: 0x72, f4: 0x73, f5: 0x74, f6: 0x75,
  f7: 0x76, f8: 0x77, f9: 0x78, f10: 0x79, f11: 0x7a, f12: 0x7b,
});

function isSupportedPlatform(platform = process.platform) {
  return SUPPORTED_PLATFORMS.includes(platform);
}

function normalizeModifiers(rawModifiers, platform = process.platform) {
  if (rawModifiers == null) {
    return { ok: true, modifiers: [], mask: 0 };
  }
  if (!Array.isArray(rawModifiers)) {
    return { ok: false, errorCode: "invalid_arguments", error: "modifiers must be an array of strings" };
  }
  const normalized = [];
  let mask = 0;
  for (const item of rawModifiers) {
    const token = String(item || "").trim().toLowerCase();
    if (!token) continue;
    let canonical = token;
    if (token === "command" || token === "super") canonical = "cmd";
    else if (token === "control") canonical = "ctrl";
    else if (token === "option") canonical = "alt";

    if (!SUPPORTED_MODIFIERS.includes(canonical)) {
      return {
        ok: false,
        errorCode: "invalid_arguments",
        error: `Unsupported modifier: ${item}. Allowed: ${SUPPORTED_MODIFIERS.join(", ")}`,
      };
    }

    let resolved = canonical;
    if (canonical === "primary") {
      resolved = platform === "darwin" ? "cmd" : "ctrl";
    } else if (canonical === "meta") {
      resolved = "cmd";
    }

    if (!normalized.includes(resolved)) {
      normalized.push(resolved);
    }
    if (resolved === "shift") mask |= MOD_SHIFT;
    else if (resolved === "ctrl") mask |= MOD_CTRL;
    else if (resolved === "alt") mask |= MOD_ALT;
    else if (resolved === "cmd") mask |= MOD_SUPER;
  }
  return { ok: true, modifiers: normalized, mask };
}

function resolveKeyCode(rawKey, platform = process.platform) {
  const key = String(rawKey == null ? "" : rawKey).trim();
  if (!key) {
    return { ok: false, errorCode: "invalid_arguments", error: "key is required" };
  }
  const lookup = key === " " ? " " : key.toLowerCase();
  const table = platform === "win32" ? WINDOWS_KEYCODES : MACOS_KEYCODES;
  if (!Object.prototype.hasOwnProperty.call(table, lookup)) {
    return {
      ok: false,
      errorCode: "unsupported_key",
      error: `Unsupported key '${key}' for platform '${platform}'.`,
    };
  }
  return { ok: true, key: lookup, keyCode: table[lookup] };
}

function normalizeButton(rawButton) {
  const b = String(rawButton == null || rawButton === "" ? "left" : rawButton).trim().toLowerCase();
  const index = SUPPORTED_BUTTONS.indexOf(b);
  if (index < 0) {
    return {
      ok: false,
      errorCode: "invalid_arguments",
      error: `Invalid mouse button '${rawButton}'. Expected one of: ${SUPPORTED_BUTTONS.join(", ")}`,
    };
  }
  return { ok: true, button: b, buttonIndex: index };
}

function normalizeClickCount(rawCount) {
  if (rawCount == null || rawCount === "") {
    return { ok: true, clickCount: 1 };
  }
  const n = Number(rawCount);
  if (!Number.isInteger(n) || n < 1 || n > 3) {
    return { ok: false, errorCode: "invalid_arguments", error: "click_count must be an integer between 1 and 3" };
  }
  return { ok: true, clickCount: n };
}

function normalizeScrollDeltas(rawDeltaX, rawDeltaY) {
  const dx = rawDeltaX == null || rawDeltaX === "" ? 0 : Number(rawDeltaX);
  const dy = rawDeltaY == null || rawDeltaY === "" ? 0 : Number(rawDeltaY);
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) {
    return { ok: false, errorCode: "invalid_arguments", error: "delta_x and delta_y must be finite numbers" };
  }
  if (dx === 0 && dy === 0) {
    return { ok: false, errorCode: "invalid_arguments", error: "At least one of delta_x or delta_y must be non-zero" };
  }
  const clampedX = Math.max(-MAX_SCROLL_DELTA, Math.min(MAX_SCROLL_DELTA, dx));
  const clampedY = Math.max(-MAX_SCROLL_DELTA, Math.min(MAX_SCROLL_DELTA, dy));
  return { ok: true, deltaX: clampedX, deltaY: clampedY };
}

function normalizeTypeText(rawText) {
  if (typeof rawText !== "string" || rawText.length === 0) {
    return { ok: false, errorCode: "invalid_arguments", error: "text must be a non-empty string" };
  }
  if (rawText.length > MAX_TYPE_TEXT_LENGTH) {
    return {
      ok: false,
      errorCode: "text_too_long",
      error: `text exceeds max length of ${MAX_TYPE_TEXT_LENGTH} characters`,
    };
  }
  return { ok: true, text: rawText };
}

function normalizeDragDuration(rawDuration) {
  if (rawDuration == null || rawDuration === "") {
    return { ok: true, durationMs: DEFAULT_DRAG_DURATION_MS };
  }
  const n = Number(rawDuration);
  if (!Number.isFinite(n) || n <= 0) {
    return { ok: false, errorCode: "invalid_arguments", error: "duration_ms must be a positive number" };
  }
  const clamped = Math.max(MIN_DRAG_DURATION_MS, Math.min(MAX_DRAG_DURATION_MS, Math.round(n)));
  return { ok: true, durationMs: clamped };
}

function normalizeOptionalAnchorString(value, fieldName, maxLen) {
  if (value == null) return { ok: true, value: "" };
  if (typeof value !== "string") {
    return { ok: false, errorCode: "invalid_arguments", error: `${fieldName} must be a string` };
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return { ok: false, errorCode: "invalid_arguments", error: `${fieldName} must not be empty when provided` };
  }
  if (trimmed.length > maxLen) {
    return { ok: false, errorCode: "invalid_arguments", error: `${fieldName} exceeds max length of ${maxLen} characters` };
  }
  return { ok: true, value: trimmed };
}

function normalizeSetCheckboxArgs(rawArgs = {}) {
  if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) {
    return { ok: false, errorCode: "invalid_arguments", error: "set_checkbox arguments must be an object" };
  }
  if (typeof rawArgs.target_checked !== "boolean") {
    return { ok: false, errorCode: "invalid_arguments", error: "target_checked must be a strict boolean (true or false)" };
  }
  if (typeof rawArgs.expected_checked !== "boolean") {
    return { ok: false, errorCode: "invalid_arguments", error: "expected_checked must be a strict boolean representing the previously observed state" };
  }
  const frameGen = typeof rawArgs.expected_frame_generation === "string" ? rawArgs.expected_frame_generation.trim() : "";
  if (!frameGen) {
    return { ok: false, errorCode: "missing_frame_generation", error: "expected_frame_generation is required for direct checkbox state setting" };
  }
  const fgPid = Number(rawArgs.expected_foreground_pid);
  if (!Number.isInteger(fgPid) || fgPid <= 0) {
    return { ok: false, errorCode: "missing_foreground_pid", error: "expected_foreground_pid must be a positive integer" };
  }

  const rawTarget = rawArgs.target;
  if (!rawTarget || typeof rawTarget !== "object" || Array.isArray(rawTarget)) {
    return { ok: false, errorCode: "invalid_arguments", error: "target object is required" };
  }
  const pid = Number(rawTarget.pid);
  if (!Number.isInteger(pid) || pid <= 0) {
    return { ok: false, errorCode: "invalid_arguments", error: "target.pid must be a positive integer" };
  }

  const winTitle = normalizeOptionalAnchorString(rawTarget.window_title, "target.window_title", 512);
  if (!winTitle.ok) return winTitle;
  const winId = normalizeOptionalAnchorString(rawTarget.window_identifier, "target.window_identifier", 256);
  if (!winId.ok) return winId;
  let winHandle = 0;
  if (rawTarget.window_native_handle != null) {
    const h = Number(rawTarget.window_native_handle);
    if (!Number.isSafeInteger(h) || h <= 0) {
      return { ok: false, errorCode: "invalid_arguments", error: "target.window_native_handle must be a positive integer" };
    }
    winHandle = h;
  }
  if (!winTitle.value && !winId.value && winHandle === 0) {
    return {
      ok: false,
      errorCode: "missing_target_identity",
      error: "At least one window anchor (target.window_title, target.window_identifier, or target.window_native_handle) is required",
    };
  }

  const elId = normalizeOptionalAnchorString(rawTarget.element_identifier, "target.element_identifier", 256);
  if (!elId.ok) return elId;
  const elTitle = normalizeOptionalAnchorString(rawTarget.element_title, "target.element_title", 512);
  if (!elTitle.ok) return elTitle;
  if (!elId.value && !elTitle.value) {
    return {
      ok: false,
      errorCode: "missing_target_identity",
      error: "At least one element anchor (target.element_identifier or target.element_title) is required",
    };
  }

  let timeoutMs = DEFAULT_DIRECT_UI_TIMEOUT_MS;
  if (rawArgs.timeout_ms != null && rawArgs.timeout_ms !== "") {
    const t = Number(rawArgs.timeout_ms);
    if (!Number.isFinite(t) || t <= 0) {
      return { ok: false, errorCode: "invalid_arguments", error: "timeout_ms must be a positive finite number" };
    }
    timeoutMs = Math.max(MIN_DIRECT_UI_TIMEOUT_MS, Math.min(MAX_DIRECT_UI_TIMEOUT_MS, Math.round(t)));
  }

  return {
    ok: true,
    target_checked: rawArgs.target_checked,
    expected_checked: rawArgs.expected_checked,
    expected_frame_generation: frameGen,
    expected_foreground_pid: fgPid,
    timeout_ms: timeoutMs,
    target: {
      pid,
      window_title: winTitle.value,
      window_identifier: winId.value,
      window_native_handle: winHandle,
      element_identifier: elId.value,
      element_title: elTitle.value,
    },
  };
}

function computeDisplayTopologyHash(displays = []) {
  const crypto = require("node:crypto");
  const canonical = (Array.isArray(displays) ? displays : [])
    .map((d) => [
      String(d.display_id ?? ""),
      Number(d.origin_x) || 0,
      Number(d.origin_y) || 0,
      Number(d.logical_width) || 0,
      Number(d.logical_height) || 0,
      Number(d.scale_factor) || 1,
      Boolean(d.is_primary) ? 1 : 0,
    ])
    .sort((a, b) => a[0].localeCompare(b[0]));
  return crypto.createHash("sha256").update(JSON.stringify(canonical)).digest("hex").slice(0, 12);
}

function normalizeDisplayInfo(electronDisplay, primaryId) {
  const bounds = electronDisplay?.bounds || { x: 0, y: 0, width: 0, height: 0 };
  const workArea = electronDisplay?.workArea || bounds;
  const scaleFactor = Number(electronDisplay?.scaleFactor) || 1;
  const id = String(electronDisplay?.id ?? "");
  return {
    display_id: id,
    label: typeof electronDisplay?.label === "string" && electronDisplay.label.trim()
      ? electronDisplay.label.trim()
      : (id === String(primaryId) ? "Primary Display" : `Display ${id}`),
    is_primary: id === String(primaryId),
    origin_x: Number(bounds.x) || 0,
    origin_y: Number(bounds.y) || 0,
    logical_width: Math.max(0, Number(bounds.width) || 0),
    logical_height: Math.max(0, Number(bounds.height) || 0),
    work_area: {
      x: Number(workArea.x) || 0,
      y: Number(workArea.y) || 0,
      width: Math.max(0, Number(workArea.width) || 0),
      height: Math.max(0, Number(workArea.height) || 0),
    },
    scale_factor: scaleFactor,
    physical_width: Math.round(Math.max(0, Number(bounds.width) || 0) * scaleFactor),
    physical_height: Math.round(Math.max(0, Number(bounds.height) || 0) * scaleFactor),
    coordinate_space: "display_logical",
  };
}

function collectDisplays(screenApi) {
  const primary = screenApi?.getPrimaryDisplay?.() || null;
  const primaryId = primary ? String(primary.id) : "";
  const rawList = typeof screenApi?.getAllDisplays === "function" ? screenApi.getAllDisplays() : (primary ? [primary] : []);
  const displays = (Array.isArray(rawList) ? rawList : []).map((d) => normalizeDisplayInfo(d, primaryId));
  return { displays, primaryId };
}

function resolveDisplay(screenApi, requestedDisplayId) {
  const { displays, primaryId } = collectDisplays(screenApi);
  if (displays.length === 0) {
    return { ok: false, errorCode: "no_display_available", error: "No active display detected." };
  }
  const req = requestedDisplayId == null ? "" : String(requestedDisplayId).trim();
  if (!req) {
    const primary = displays.find((d) => d.is_primary) || displays[0];
    return { ok: true, display: primary, displays };
  }
  const found = displays.find((d) => d.display_id === req);
  if (!found) {
    return {
      ok: false,
      errorCode: "display_not_found",
      error: `Display '${req}' not found. Available display_id values: ${displays.map((d) => d.display_id).join(", ")}`,
      available_displays: displays,
    };
  }
  return { ok: true, display: found, displays };
}

/**
 * Resolve display-local logical coordinates (0 <= x < logical_width, 0 <= y < logical_height)
 * into:
 * - global logical coordinates (for macOS CGEvent)
 * - global physical pixel coordinates (for Windows SendInput)
 */
function resolveDisplayPoint({ screenApi, displayId, x, y, platform = process.platform }) {
  const dispRes = resolveDisplay(screenApi, displayId);
  if (!dispRes.ok) return dispRes;

  const nx = Number(x);
  const ny = Number(y);
  if (!Number.isFinite(nx) || !Number.isFinite(ny)) {
    return { ok: false, errorCode: "invalid_arguments", error: "x and y must be finite numbers" };
  }
  const d = dispRes.display;
  if (nx < 0 || ny < 0 || nx >= d.logical_width || ny >= d.logical_height) {
    return {
      ok: false,
      errorCode: "coordinates_out_of_bounds",
      error: `Coordinates (${nx}, ${ny}) out of bounds for display '${d.display_id}' (${d.logical_width}x${d.logical_height} logical DIP).`,
      display: d,
    };
  }

  const globalLogicalX = d.origin_x + nx;
  const globalLogicalY = d.origin_y + ny;

  let globalPhysicalX = Math.round(globalLogicalX * d.scale_factor);
  let globalPhysicalY = Math.round(globalLogicalY * d.scale_factor);
  if (platform === "win32" && typeof screenApi?.dipToScreenPoint === "function") {
    try {
      const pt = screenApi.dipToScreenPoint({ x: Math.round(globalLogicalX), y: Math.round(globalLogicalY) });
      if (pt && Number.isFinite(pt.x) && Number.isFinite(pt.y)) {
        globalPhysicalX = pt.x;
        globalPhysicalY = pt.y;
      }
    } catch (_e) {
      // Fallback to scale_factor approximation
    }
  }

  return {
    ok: true,
    display: d,
    localX: nx,
    localY: ny,
    globalLogicalX,
    globalLogicalY,
    globalPhysicalX,
    globalPhysicalY,
  };
}

const WINDOW_DIRECT_UI_ACTIONS = Object.freeze([
  "press",
  "set_checkbox",
  "set_value",
  "increment",
  "decrement",
  "confirm",
  "cancel",
  "scroll_to_visible",
]);

const WINDOW_DIRECT_UI_COORD_ACTIONS = Object.freeze([
  "click",
  "double_click",
  "right_click",
  "drag",
]);

const WINDOW_CLICK_DELIVERY_MODES = Object.freeze([
  "standard",
  "non_activating",
]);

const WINDOW_DIRECT_UI_KEYBOARD_ACTIONS = Object.freeze([
  "type",
  "press_key",
]);

const MIN_WINDOW_DRAG_STEPS = 2;
const MAX_WINDOW_DRAG_STEPS = 30;
const DEFAULT_WINDOW_DRAG_STEPS = 8;
const DEFAULT_WINDOW_DRAG_DURATION_MS = 320;
const DEFAULT_POST_ACTION_OBSERVE_AFTER_MS = 500;
const MAX_POST_ACTION_OBSERVE_AFTER_MS = 5000;

function normalizeWindowActionArgs(rawArgs = {}, platform = process.platform) {
  if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) {
    return { ok: false, errorCode: "invalid_arguments", error: "window_action arguments must be an object" };
  }
  const bindingId = typeof rawArgs.binding_id === "string" ? rawArgs.binding_id.trim() : "";
  if (!bindingId) {
    return { ok: false, errorCode: "missing_binding_id", error: "binding_id is required for window_action" };
  }
  const expectedFrameGen = typeof rawArgs.expected_session_frame_generation === "string"
    ? rawArgs.expected_session_frame_generation.trim()
    : (typeof rawArgs.expected_frame_generation === "string" ? rawArgs.expected_frame_generation.trim() : "");
  if (!expectedFrameGen) {
    return {
      ok: false,
      errorCode: "missing_frame_generation",
      error: "expected_session_frame_generation is required for window_action",
    };
  }
  const action = typeof rawArgs.action === "string" ? rawArgs.action.trim().toLowerCase() : "";
  const isSemanticAction = WINDOW_DIRECT_UI_ACTIONS.includes(action);
  const isCoordAction = WINDOW_DIRECT_UI_COORD_ACTIONS.includes(action);
  const isKeyboardAction = WINDOW_DIRECT_UI_KEYBOARD_ACTIONS.includes(action);
  if (!isSemanticAction && !isCoordAction && !isKeyboardAction) {
    return {
      ok: false,
      errorCode: "independent_action_unsupported",
      error: `Unsupported independent window action '${rawArgs.action}'. Allowed coordinate: ${WINDOW_DIRECT_UI_COORD_ACTIONS.join(", ")}; keyboard: ${WINDOW_DIRECT_UI_KEYBOARD_ACTIONS.join(", ")}; semantic: ${WINDOW_DIRECT_UI_ACTIONS.join(", ")}`,
    };
  }

  const out = {
    ok: true,
    binding_id: bindingId,
    expected_session_frame_generation: expectedFrameGen,
    action,
    is_coord_action: isCoordAction,
    is_keyboard_action: isKeyboardAction,
    timeout_ms: DEFAULT_WINDOW_ACTION_TIMEOUT_MS,
  };

  const parseNonNegFinite = (val, name) => {
    if (val === undefined || val === null || val === "" || typeof val === "boolean") {
      return { ok: false, error: `${name} is required and must be a non-negative finite number` };
    }
    const n = Number(val);
    if (!Number.isFinite(n) || n < 0) {
      return { ok: false, error: `${name} must be a non-negative finite number (window-local logical pixels)` };
    }
    return { ok: true, value: n };
  };

  if (isCoordAction) {
    if (action === "drag") {
      const fx = parseNonNegFinite(rawArgs.from_x, "from_x");
      const fy = parseNonNegFinite(rawArgs.from_y, "from_y");
      const tx = parseNonNegFinite(rawArgs.to_x, "to_x");
      const ty = parseNonNegFinite(rawArgs.to_y, "to_y");
      for (const p of [fx, fy, tx, ty]) {
        if (!p.ok) return { ok: false, errorCode: "invalid_arguments", error: p.error };
      }
      out.from_x = fx.value;
      out.from_y = fy.value;
      out.to_x = tx.value;
      out.to_y = ty.value;
      if (rawArgs.duration_ms != null && rawArgs.duration_ms !== "") {
        const d = Number(rawArgs.duration_ms);
        if (!Number.isFinite(d) || d <= 0) {
          return { ok: false, errorCode: "invalid_arguments", error: "duration_ms must be a positive finite number" };
        }
        out.duration_ms = Math.max(MIN_DRAG_DURATION_MS, Math.min(MAX_DRAG_DURATION_MS, Math.round(d)));
      } else {
        out.duration_ms = DEFAULT_WINDOW_DRAG_DURATION_MS;
      }
      if (rawArgs.steps != null && rawArgs.steps !== "") {
        const st = Number(rawArgs.steps);
        if (!Number.isFinite(st) || st < 1) {
          return { ok: false, errorCode: "invalid_arguments", error: "steps must be a positive integer" };
        }
        out.steps = Math.max(MIN_WINDOW_DRAG_STEPS, Math.min(MAX_WINDOW_DRAG_STEPS, Math.round(st)));
      } else {
        out.steps = DEFAULT_WINDOW_DRAG_STEPS;
      }
    } else {
      const px = parseNonNegFinite(rawArgs.x, "x");
      const py = parseNonNegFinite(rawArgs.y, "y");
      if (!px.ok) return { ok: false, errorCode: "invalid_arguments", error: px.error };
      if (!py.ok) return { ok: false, errorCode: "invalid_arguments", error: py.error };
      out.x = px.value;
      out.y = py.value;
      if (rawArgs.click_delivery !== undefined && rawArgs.click_delivery !== null && rawArgs.click_delivery !== "") {
        if (action !== "click") {
          return {
            ok: false,
            errorCode: "invalid_arguments",
            error: "click_delivery is only supported when action is 'click'",
          };
        }
        const cd = typeof rawArgs.click_delivery === "string" ? rawArgs.click_delivery.trim().toLowerCase() : "";
        if (!WINDOW_CLICK_DELIVERY_MODES.includes(cd)) {
          return {
            ok: false,
            errorCode: "invalid_arguments",
            error: `Invalid click_delivery '${rawArgs.click_delivery}'. Allowed: ${WINDOW_CLICK_DELIVERY_MODES.join(", ")}`,
          };
        }
        out.click_delivery = cd;
      } else if (action === "click") {
        out.click_delivery = "standard";
      }
    }
    if (action === "drag" && rawArgs.click_delivery !== undefined && rawArgs.click_delivery !== null && rawArgs.click_delivery !== "") {
      return {
        ok: false,
        errorCode: "invalid_arguments",
        error: "click_delivery is only supported when action is 'click'",
      };
    }
  } else if (isKeyboardAction) {
    const hasX = rawArgs.x !== undefined && rawArgs.x !== null && rawArgs.x !== "";
    const hasY = rawArgs.y !== undefined && rawArgs.y !== null && rawArgs.y !== "";
    if (hasX || hasY) {
      const px = parseNonNegFinite(rawArgs.x, "x");
      const py = parseNonNegFinite(rawArgs.y, "y");
      if (!px.ok) return { ok: false, errorCode: "invalid_arguments", error: px.error };
      if (!py.ok) return { ok: false, errorCode: "invalid_arguments", error: py.error };
      out.has_click_point = true;
      out.x = px.value;
      out.y = py.value;
    } else {
      out.has_click_point = false;
    }
    if (action === "type") {
      const t = normalizeTypeText(rawArgs.text);
      if (!t.ok) return t;
      out.text = t.text;
    } else {
      const k = resolveKeyCode(rawArgs.key, platform);
      if (!k.ok) return k;
      const m = normalizeModifiers(rawArgs.modifiers, platform);
      if (!m.ok) return m;
      out.key = k.key;
      out.key_code = k.keyCode;
      out.modifiers = m.modifiers;
      out.modifier_mask = m.mask;
    }
  } else {
    const elementRef = typeof rawArgs.element_ref === "string" ? rawArgs.element_ref.trim() : "";
    if (!elementRef || elementRef.length > 64) {
      return { ok: false, errorCode: "invalid_arguments", error: "Valid element_ref from local_computer_window_observe is required" };
    }
    out.element_ref = elementRef;
  }

  if (action === "set_checkbox") {
    if (typeof rawArgs.target_checked !== "boolean") {
      return { ok: false, errorCode: "invalid_arguments", error: "set_checkbox requires strict boolean target_checked" };
    }
    out.target_checked = rawArgs.target_checked;
    if (rawArgs.expected_checked !== undefined && rawArgs.expected_checked !== null) {
      if (typeof rawArgs.expected_checked !== "boolean") {
        return { ok: false, errorCode: "invalid_arguments", error: "expected_checked must be a boolean when provided" };
      }
      out.expected_checked = rawArgs.expected_checked;
    }
  } else if (action === "set_value") {
    if (typeof rawArgs.value === "string") {
      if (rawArgs.value.length > MAX_TYPE_TEXT_LENGTH) {
        return { ok: false, errorCode: "text_too_long", error: `value exceeds max length of ${MAX_TYPE_TEXT_LENGTH} characters` };
      }
      out.value = rawArgs.value;
    } else if (typeof rawArgs.value === "number" && Number.isFinite(rawArgs.value)) {
      out.value = rawArgs.value;
    } else {
      return { ok: false, errorCode: "invalid_arguments", error: "set_value requires string or finite numeric value" };
    }
    if (rawArgs.expected_value !== undefined && rawArgs.expected_value !== null) {
      if (typeof rawArgs.expected_value !== "string") {
        return { ok: false, errorCode: "invalid_arguments", error: "expected_value must be a string when provided" };
      }
      out.expected_value = rawArgs.expected_value;
    }
  }

  if (rawArgs.timeout_ms != null && rawArgs.timeout_ms !== "") {
    const t = Number(rawArgs.timeout_ms);
    if (!Number.isFinite(t) || t <= 0) {
      return { ok: false, errorCode: "invalid_arguments", error: "timeout_ms must be a positive finite number" };
    }
    out.timeout_ms = Math.max(MIN_DIRECT_UI_TIMEOUT_MS, Math.min(MAX_WINDOW_ACTION_TIMEOUT_MS, Math.round(t)));
  }

  if (rawArgs.observe_after_ms !== undefined && rawArgs.observe_after_ms !== null && rawArgs.observe_after_ms !== "") {
    if (typeof rawArgs.observe_after_ms === "boolean") {
      return { ok: false, errorCode: "invalid_arguments", error: "observe_after_ms must be a non-negative number (0..5000)" };
    }
    const o = Number(rawArgs.observe_after_ms);
    if (!Number.isFinite(o) || o < 0 || o > MAX_POST_ACTION_OBSERVE_AFTER_MS) {
      return {
        ok: false,
        errorCode: "invalid_arguments",
        error: `observe_after_ms must be between 0 and ${MAX_POST_ACTION_OBSERVE_AFTER_MS} ms (0 disables auto-observe)`,
      };
    }
    out.observe_after_ms = Math.round(o);
    out.observe_after_ms_explicit = true;
  } else {
    out.observe_after_ms = DEFAULT_POST_ACTION_OBSERVE_AFTER_MS;
    out.observe_after_ms_explicit = false;
  }
  out.observe_include_screenshot = rawArgs.observe_include_screenshot !== false;
  out.observe_include_ui_tree = rawArgs.observe_include_ui_tree !== false;

  return out;
}

function describeActionForHud(command, args = {}) {
  switch (command) {
    case "screenshot":
      return "正在截取桌面画面";
    case "mouse_move":
      return `正在移动鼠标 (${Math.round(Number(args.x) || 0)}, ${Math.round(Number(args.y) || 0)})`;
    case "mouse_click": {
      const btn = args.button === "right" ? "右键" : args.button === "middle" ? "中键" : "点击";
      const cnt = Number(args.click_count) === 2 ? "双击" : Number(args.click_count) === 3 ? "三击" : btn;
      return `正在${cnt} (${Math.round(Number(args.x) || 0)}, ${Math.round(Number(args.y) || 0)})`;
    }
    case "mouse_drag":
      return `正在拖拽 (${Math.round(Number(args.from_x) || 0)}, ${Math.round(Number(args.from_y) || 0)}) → (${Math.round(Number(args.to_x) || 0)}, ${Math.round(Number(args.to_y) || 0)})`;
    case "mouse_scroll":
      return `正在滚动画面 (${Math.round(Number(args.x) || 0)}, ${Math.round(Number(args.y) || 0)})`;
    case "user_preempted":
      return "检测到手动操作，已暂停 AI 控制并释放按键";
    case "listener_fault":
      return "输入监听异常，已安全暂停桌面控制";
    case "type":
      return "正在输入键盘文本";
    case "press_key": {
      const mods = Array.isArray(args.modifiers) && args.modifiers.length ? `${args.modifiers.join("+")}+` : "";
      return `正在按键 ${mods}${String(args.key || "")}`;
    }
    case "experimental_set_checkbox": {
      const targetState = args.target_checked === true ? "勾选" : "取消勾选";
      const label = args.target?.element_title || args.target?.element_identifier || "复选框";
      return `正在设置复选框「${String(label).slice(0, 32)}」为${targetState}`;
    }
    case "experimental_set_checkbox_uncertain":
      return "复选框操作结果未确认，已停止自动重试";
    case "window_observe": {
      const app = args.app_name ? `「${String(args.app_name).slice(0, 24)}」` : "";
      return `正在独立观察后台窗口${app}`;
    }
    case "window_action": {
      const app = args.app_name ? `「${String(args.app_name).slice(0, 20)}」` : "";
      const act = String(args.action || "操作");
      return `正在独立操作窗口${app}（${act}）`;
    }
    case "window_action_uncertain":
      return "独立窗口控件操作结果未确认，已停止自动重试";
    default:
      return "正在执行桌面操作";
  }
}

module.exports = {
  SUPPORTED_PLATFORMS,
  SUPPORTED_BUTTONS,
  SUPPORTED_MODIFIERS,
  MOD_SHIFT,
  MOD_CTRL,
  MOD_ALT,
  MOD_SUPER,
  MAX_TYPE_TEXT_LENGTH,
  MAX_SCROLL_DELTA,
  MIN_DRAG_DURATION_MS,
  MAX_DRAG_DURATION_MS,
  DEFAULT_DRAG_DURATION_MS,
  MIN_DIRECT_UI_TIMEOUT_MS,
  MAX_DIRECT_UI_TIMEOUT_MS,
  DEFAULT_DIRECT_UI_TIMEOUT_MS,
  MACOS_KEYCODES,
  WINDOWS_KEYCODES,
  isSupportedPlatform,
  normalizeModifiers,
  resolveKeyCode,
  normalizeButton,
  normalizeClickCount,
  normalizeScrollDeltas,
  normalizeTypeText,
  normalizeDragDuration,
  normalizeSetCheckboxArgs,
  WINDOW_DIRECT_UI_ACTIONS,
  WINDOW_DIRECT_UI_COORD_ACTIONS,
  WINDOW_DIRECT_UI_KEYBOARD_ACTIONS,
  normalizeWindowActionArgs,
  computeDisplayTopologyHash,
  normalizeDisplayInfo,
  collectDisplays,
  resolveDisplay,
  resolveDisplayPoint,
  describeActionForHud,
};

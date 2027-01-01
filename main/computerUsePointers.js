"use strict";

const path = require("node:path");

const POINTER_PALETTE = Object.freeze([
  "#0ea5e9", // Sky Blue (Slot #1)
  "#10b981", // Emerald Green (Slot #2 — high contrast vs Sky Blue)
  "#f59e0b", // Amber (Slot #3)
  "#ec4899", // Rose (Slot #4)
  "#8b5cf6", // Violet (Slot #5)
  "#06b6d4", // Cyan (Slot #6)
  "#ef4444", // Coral Red (Slot #7)
  "#14b8a6", // Teal (Slot #8)
]);

const VALID_VISIBILITY_REASONS = new Set([
  "visible",
  "partially_occluded",
  "window_occluded",
  "target_point_occluded",
  "window_minimized_or_offscreen",
  "window_closed",
  "point_outside_window_bounds",
  "bounds_unavailable",
  "display_unavailable",
  "overlay_click_through_failed",
  "overlay_unavailable",
  "cleared",
]);

function sanitizeActionBadge(slotNumber, actionPhase) {
  const prefix = `AI #${slotNumber}`;
  switch (actionPhase) {
    case "bound":
      return `${prefix} · 已绑定`;
    case "paused":
      return `${prefix} · 已为你暂停`;
    case "collaborating":
      return `${prefix} · 协作中`;
    case "observe":
    case "observing":
      return `${prefix} · 观察`;
    case "press":
      return `${prefix} · 点击`;
    case "set_checkbox":
      return `${prefix} · 勾选`;
    case "set_value":
      return `${prefix} · 填值`;
    case "increment":
    case "decrement":
      return `${prefix} · 调节`;
    case "confirm":
      return `${prefix} · 确认`;
    case "cancel":
      return `${prefix} · 取消`;
    case "scroll_to_visible":
      return `${prefix} · 滚动`;
    case "active":
    case "operating":
      return `${prefix} · 操作`;
    default:
      return prefix;
  }
}

function sanitizeWindowFrameBadge(slotNumber, phase, actionName = null, collaborationActive = false) {
  if (phase === "paused") {
    return sanitizeActionBadge(slotNumber, "paused");
  }
  if (phase === "operating") {
    const base = sanitizeActionBadge(slotNumber, actionName || "operating");
    return collaborationActive ? `${base}（协作）` : base;
  }
  if (phase === "observing") {
    return collaborationActive ? sanitizeActionBadge(slotNumber, "collaborating") : sanitizeActionBadge(slotNumber, "observing");
  }
  return collaborationActive ? sanitizeActionBadge(slotNumber, "collaborating") : sanitizeActionBadge(slotNumber, "bound");
}

function sanitizeHiddenWindowStatusChip(slotNumber, phase, visibilityReason, collaborationActive = false) {
  const prefix = `AI #${slotNumber}`;
  const reasonTag = visibilityReason === "window_minimized_or_offscreen"
    ? "已最小化"
    : (visibilityReason === "window_occluded" || visibilityReason === "target_point_occluded"
      ? "已遮挡"
      : null);
  if (!reasonTag) return null;
  if (phase === "paused") {
    return `${prefix} 已暂停（等你决定·${reasonTag}）`;
  }
  if (phase === "operating") {
    return `${prefix} ${collaborationActive ? "协作运行中" : "后台运行中"}（${reasonTag}）`;
  }
  if (phase === "observing") {
    return `${prefix} ${collaborationActive ? "协作观察中" : "后台观察中"}（${reasonTag}）`;
  }
  return collaborationActive ? `${prefix} 协作中（${reasonTag}）` : `${prefix} ${reasonTag}`;
}

function normalizeWindowRect(bounds) {
  if (!bounds || typeof bounds !== "object") return null;
  const x = Number(bounds.x);
  const y = Number(bounds.y);
  const width = Number(bounds.width);
  const height = Number(bounds.height);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(width) || !Number.isFinite(height)) {
    return null;
  }
  if (width < 20 || height < 20) return null;
  return { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) };
}

function computeDisplayClippedRect(rect, disp) {
  if (!rect || !disp || typeof disp !== "object") return null;
  const dx = Number(disp.origin_x) || 0;
  const dy = Number(disp.origin_y) || 0;
  const dw = Math.max(100, Number(disp.logical_width) || 1280);
  const dh = Math.max(100, Number(disp.logical_height) || 800);
  const left = Math.max(rect.x, dx);
  const top = Math.max(rect.y, dy);
  const right = Math.min(rect.x + rect.width, dx + dw);
  const bottom = Math.min(rect.y + rect.height, dy + dh);
  const width = right - left;
  const height = bottom - top;
  if (width < 20 || height < 20) return null;
  return {
    x: Math.round(left - dx),
    y: Math.round(top - dy),
    width: Math.round(width),
    height: Math.round(height),
    screenX: Math.round(left),
    screenY: Math.round(top),
  };
}

function normalizeOccluderRects(rawList) {
  if (!Array.isArray(rawList) || rawList.length === 0) return [];
  const out = [];
  for (const raw of rawList) {
    if (!raw || typeof raw !== "object") continue;
    const x = Number(raw.x);
    const y = Number(raw.y);
    const w = Number(raw.width);
    const h = Number(raw.height);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h)) continue;
    if (w <= 0 || h <= 0) continue;
    out.push({ x, y, width: w, height: h });
    if (out.length >= 32) break;
  }
  return out;
}

const VALID_EDGE_NAMES = new Set(["top", "bottom", "left", "right"]);
const EDGE_EPS = 1e-6;

function normalizeEdgeSegments(rawList) {
  if (!Array.isArray(rawList)) return null;
  const out = [];
  for (const raw of rawList) {
    if (!raw || typeof raw !== "object") continue;
    const edge = typeof raw.edge === "string" ? raw.edge : "";
    const start = Number(raw.start);
    const end = Number(raw.end);
    if (!VALID_EDGE_NAMES.has(edge) || !Number.isFinite(start) || !Number.isFinite(end) || (end - start) <= EDGE_EPS) {
      continue;
    }
    const rawThick = Number(raw.max_thickness ?? raw.maxThickness);
    const maxThickness = (Number.isFinite(rawThick) && rawThick > 0) ? Math.min(12, rawThick) : 4;
    out.push({ edge, start, end, maxThickness });
    if (out.length >= 128) break;
  }
  return out;
}

function subtractIntervals1DJs(segStart, segEnd, covered) {
  if (!Number.isFinite(segStart) || !Number.isFinite(segEnd) || (segEnd - segStart) <= EDGE_EPS) return [];
  const clamped = [];
  for (const [a0, b0] of covered) {
    const a = Math.max(segStart, a0);
    const b = Math.min(segEnd, b0);
    if (b - a > EDGE_EPS) clamped.push([a, b]);
  }
  if (clamped.length === 0) return [[segStart, segEnd]];
  clamped.sort((u, v) => (u[0] - v[0]) || (u[1] - v[1]));
  const out = [];
  let cursor = segStart;
  for (const [a, b] of clamped) {
    if (a - cursor > EDGE_EPS) out.push([cursor, a]);
    if (b > cursor) cursor = b;
  }
  if (segEnd - cursor > EDGE_EPS) out.push([cursor, segEnd]);
  return out;
}

function computeVisibleEdgeSegmentsJs(bounds, occluderRects, bandPx = 1, maxThicknessCap = 4) {
  if (!bounds || bounds.width <= EDGE_EPS || bounds.height <= EDGE_EPS) return [];
  const x0 = bounds.x;
  const y0 = bounds.y;
  const x1 = x0 + bounds.width;
  const y1 = y0 + bounds.height;
  const effX = Math.min(bandPx, bounds.width);
  const effY = Math.min(bandPx, bounds.height);
  const occList = Array.isArray(occluderRects) ? occluderRects : [];
  const covTop = [];
  const covBottom = [];
  const covLeft = [];
  const covRight = [];
  for (const occ of occList) {
    const ox0 = occ.x;
    const oy0 = occ.y;
    const ox1 = ox0 + occ.width;
    const oy1 = oy0 + occ.height;
    if (oy0 < y0 + effY - EDGE_EPS && oy1 > y0 + EDGE_EPS) covTop.push([ox0, ox1]);
    if (oy0 < y1 - EDGE_EPS && oy1 > y1 - effY + EDGE_EPS) covBottom.push([ox0, ox1]);
    if (ox0 < x0 + effX - EDGE_EPS && ox1 > x0 + EDGE_EPS) covLeft.push([oy0, oy1]);
    if (ox0 < x1 - EDGE_EPS && ox1 > x1 - effX + EDGE_EPS) covRight.push([oy0, oy1]);
  }
  const computeInwardClearance = (edge, s0, s1) => {
    let clearance = maxThicknessCap;
    for (const occ of occList) {
      const ox0 = occ.x;
      const oy0 = occ.y;
      const ox1 = ox0 + occ.width;
      const oy1 = oy0 + occ.height;
      if (edge === "top") {
        if (ox1 > s0 + EDGE_EPS && ox0 < s1 - EDGE_EPS && oy0 >= y0 - EDGE_EPS && oy0 < y0 + clearance) {
          clearance = Math.min(clearance, Math.max(bandPx, oy0 - y0));
        }
      } else if (edge === "bottom") {
        if (ox1 > s0 + EDGE_EPS && ox0 < s1 - EDGE_EPS && oy1 <= y1 + EDGE_EPS && oy1 > y1 - clearance) {
          clearance = Math.min(clearance, Math.max(bandPx, y1 - oy1));
        }
      } else if (edge === "left") {
        if (oy1 > s0 + EDGE_EPS && oy0 < s1 - EDGE_EPS && ox0 >= x0 - EDGE_EPS && ox0 < x0 + clearance) {
          clearance = Math.min(clearance, Math.max(bandPx, ox0 - x0));
        }
      } else if (edge === "right") {
        if (oy1 > s0 + EDGE_EPS && oy0 < s1 - EDGE_EPS && ox1 <= x1 + EDGE_EPS && ox1 > x1 - clearance) {
          clearance = Math.min(clearance, Math.max(bandPx, x1 - ox1));
        }
      }
    }
    return Math.max(bandPx, clearance);
  };
  const segs = [];
  const push = (edge, s0, s1, cov) => {
    for (const [a, b] of subtractIntervals1DJs(s0, s1, cov)) {
      segs.push({ edge, start: a, end: b, maxThickness: computeInwardClearance(edge, a, b) });
    }
  };
  push("top", x0, x1, covTop);
  push("bottom", x0, x1, covBottom);
  push("left", y0, y1, covLeft);
  push("right", y0, y1, covRight);
  return segs;
}

function roundCoord(v) {
  return Math.round(v * 100) / 100;
}

function clipEdgeSegmentsToDisplay(screenSegments, bounds, disp) {
  if (!Array.isArray(screenSegments) || !bounds || !disp) return [];
  const dx = Number(disp.origin_x) || 0;
  const dy = Number(disp.origin_y) || 0;
  const dw = Math.max(100, Number(disp.logical_width) || 1280);
  const dh = Math.max(100, Number(disp.logical_height) || 800);
  const x0 = bounds.x;
  const y0 = bounds.y;
  const x1 = x0 + bounds.width;
  const y1 = y0 + bounds.height;
  const out = [];
  for (const s of screenSegments) {
    const maxThickness = (Number.isFinite(Number(s.maxThickness)) && Number(s.maxThickness) > 0)
      ? roundCoord(Number(s.maxThickness))
      : 4;
    if (s.edge === "top") {
      if (y0 < dy - 2 || y0 > dy + dh) continue;
      const a = Math.max(s.start, dx);
      const b = Math.min(s.end, dx + dw);
      if (b - a > EDGE_EPS) {
        out.push({ edge: "top", x: roundCoord(a - dx), y: Math.max(0, roundCoord(y0 - dy)), length: roundCoord(b - a), maxThickness });
      }
    } else if (s.edge === "bottom") {
      if (y1 < dy || y1 > dy + dh + 2) continue;
      const a = Math.max(s.start, dx);
      const b = Math.min(s.end, dx + dw);
      if (b - a > EDGE_EPS) {
        out.push({ edge: "bottom", x: roundCoord(a - dx), y: Math.min(dh, roundCoord(y1 - dy)), length: roundCoord(b - a), maxThickness });
      }
    } else if (s.edge === "left") {
      if (x0 < dx - 2 || x0 > dx + dw) continue;
      const a = Math.max(s.start, dy);
      const b = Math.min(s.end, dy + dh);
      if (b - a > EDGE_EPS) {
        out.push({ edge: "left", x: Math.max(0, roundCoord(x0 - dx)), y: roundCoord(a - dy), length: roundCoord(b - a), maxThickness });
      }
    } else if (s.edge === "right") {
      if (x1 < dx || x1 > dx + dw + 2) continue;
      const a = Math.max(s.start, dy);
      const b = Math.min(s.end, dy + dh);
      if (b - a > EDGE_EPS) {
        out.push({ edge: "right", x: Math.min(dw, roundCoord(x1 - dx)), y: roundCoord(a - dy), length: roundCoord(b - a), maxThickness });
      }
    }
  }
  return out;
}

function clipOccludersToDisplay(screenOccluders, disp) {
  if (!Array.isArray(screenOccluders) || screenOccluders.length === 0 || !disp) return [];
  const dx = Number(disp.origin_x) || 0;
  const dy = Number(disp.origin_y) || 0;
  const dw = Math.max(100, Number(disp.logical_width) || 1280);
  const dh = Math.max(100, Number(disp.logical_height) || 800);
  const out = [];
  for (const occ of screenOccluders) {
    const ix0 = Math.max(dx, occ.x);
    const iy0 = Math.max(dy, occ.y);
    const ix1 = Math.min(dx + dw, occ.x + occ.width);
    const iy1 = Math.min(dy + dh, occ.y + occ.height);
    if (ix1 - ix0 > EDGE_EPS && iy1 - iy0 > EDGE_EPS) {
      out.push({
        x: roundCoord(ix0 - dx),
        y: roundCoord(iy0 - dy),
        width: roundCoord(ix1 - ix0),
        height: roundCoord(iy1 - iy0),
      });
    }
  }
  return out;
}

function pickBadgeAnchorForDisplay(localFrame, localStrokeSegments, displayOccluders) {
  const bw = 104;
  const bh = 24;
  const overlapsOccluder = (box) => displayOccluders.some((occ) => (
    box.x < occ.x + occ.width &&
    box.x + box.width > occ.x &&
    box.y < occ.y + occ.height &&
    box.y + box.height > occ.y
  ));
  if (displayOccluders.length === 0 && localFrame) {
    return { x: localFrame.x + 10, y: localFrame.y + 8 };
  }
  const candidates = [];
  if (localFrame) {
    candidates.push(
      { x: localFrame.x + 10, y: localFrame.y + 8 },
      { x: Math.max(localFrame.x + 10, localFrame.x + localFrame.width - bw - 10), y: localFrame.y + 8 },
      { x: localFrame.x + 10, y: Math.max(localFrame.y + 8, localFrame.y + localFrame.height - bh - 10) },
      { x: Math.max(localFrame.x + 10, localFrame.x + localFrame.width - bw - 10), y: Math.max(localFrame.y + 8, localFrame.y + localFrame.height - bh - 10) },
    );
  }
  // Also try placing badge cleanly inside any exposed horizontal/vertical edge segment!
  for (const seg of localStrokeSegments) {
    if (seg.edge === "top" && seg.length >= 64) {
      candidates.push({ x: seg.x + 8, y: seg.y + 6 });
    } else if (seg.edge === "bottom" && seg.length >= 64) {
      candidates.push({ x: seg.x + 8, y: Math.max(0, seg.y - bh - 6) });
    } else if (seg.edge === "left" && seg.length >= 36) {
      candidates.push({ x: seg.x + 8, y: seg.y + 8 });
    } else if (seg.edge === "right" && seg.length >= 36) {
      candidates.push({ x: Math.max(0, seg.x - bw - 8), y: seg.y + 8 });
    }
  }
  for (const c of candidates) {
    const box = { x: Math.round(c.x), y: Math.round(c.y), width: bw, height: bh };
    if (!overlapsOccluder(box)) {
      return { x: box.x, y: box.y };
    }
  }
  return null;
}

function computeStatusDockOffsetForDisplay(targetDisplay) {
  const originX = Number(targetDisplay?.origin_x) || 0;
  const originY = Number(targetDisplay?.origin_y) || 0;
  const height = Math.max(100, Number(targetDisplay?.logical_height) || 800);
  const wa = targetDisplay?.work_area || {
    x: originX,
    y: originY,
    width: Number(targetDisplay?.logical_width) || 1280,
    height,
  };
  const stopX = Math.round((Number(wa.x) || originX) + 8);
  const stopY = Math.round((Number(wa.y) || originY) + Math.max(40, Number(wa.height) || height) - 30 - 8);
  return {
    left: Math.max(0, (stopX - originX) + 92 + 8),
    bottom: Math.max(0, (originY + height) - (stopY + 30)),
  };
}

function extractNativeWindowId(win) {
  if (!win || win.isDestroyed?.() || typeof win.getNativeWindowHandle !== "function") return 0;
  try {
    const buf = win.getNativeWindowHandle();
    if (!Buffer.isBuffer(buf) || buf.length < 4) return 0;
    if (buf.length >= 8) {
      const v = Number(buf.readBigUInt64LE(0));
      return Number.isSafeInteger(v) && v > 0 ? v : 0;
    }
    const v = buf.readUInt32LE(0);
    return Number.isSafeInteger(v) && v > 0 ? v : 0;
  } catch (_e) {
    return 0;
  }
}

/**
 * Pure-visual per-session independent AI pointer & window-scoped border overlay manager
 * (multi-display, click-through, non-focus-stealing).
 *
 * Strictly honest contract:
 * - Renders N independent window-scoped glowing frames (bound / observing / operating)
 *   AND N independent visual target pointers across displays for bound Direct-UI sessions.
 * - NEVER moves or hijacks the OS hardware cursor; NEVER claims to be a second OS physical mouse.
 * - NEVER draws a fake window border or pointer on top of occluding windows or minimized/offscreen targets:
 *   if live visibility != "visible", the window border and pointer for that session are hidden immediately
 *   and a sanitized status chip (e.g. "AI #1 已遮挡" / "AI #1 后台运行中（已遮挡）") is shown beside Emergency Stop.
 * - NEVER passes raw account_id, conversation_id, binding_id, window titles, app names, or element text into overlay IPC.
 */
function createSessionPointerOverlayManager(deps = {}) {
  const {
    BrowserWindow,
    platform = process.platform,
    appRoot = path.resolve(__dirname, ".."),
    isEnabled = () => false,
    isDestroyed = () => false,
    registerMotionWebContents = null,
    onClickThroughOverlayWindowsChanged = null,
    now = () => Date.now(),
  } = deps;

  const slotByBindingId = new Map(); // bindingId -> positive slot integer
  const usedSlots = new Set();
  const pointerByBindingId = new Map(); // bindingId -> pointerState
  const frameByBindingId = new Map(); // bindingId -> windowFrameState
  const overlayByDisplayId = new Map(); // displayId -> { win, boundsKey, targetDisplay, loaded, visible, clickThroughOk, lastPayload }
  const pausedBarByBindingId = new Map(); // bindingId -> { win, boundsKey, loaded, visible, lastPayload, displayId, slotNumber, bounds }
  const PAUSED_BAR_WIDTH = 356;
  const PAUSED_BAR_HEIGHT = 54;

  function computePausedBarBounds(targetDisplay, anchorLocal = null, slotNumber = 1) {
    if (!targetDisplay || typeof targetDisplay !== "object") return null;
    const dx = Math.round(Number(targetDisplay.origin_x) || 0);
    const dy = Math.round(Number(targetDisplay.origin_y) || 0);
    const dw = Math.max(200, Math.round(Number(targetDisplay.logical_width) || 1280));
    const dh = Math.max(120, Math.round(Number(targetDisplay.logical_height) || 800));
    const wa = targetDisplay.work_area || { x: dx, y: dy, width: dw, height: dh };
    const waX = Math.round(Number(wa.x) || dx);
    const waY = Math.round(Number(wa.y) || dy);
    const waW = Math.max(200, Math.round(Number(wa.width) || dw));
    const waH = Math.max(100, Math.round(Number(wa.height) || dh));
    const w = Math.min(PAUSED_BAR_WIDTH, Math.max(220, waW - 16));
    const h = PAUSED_BAR_HEIGHT;
    let gx;
    let gy;
    if (anchorLocal && Number.isFinite(Number(anchorLocal.x)) && Number.isFinite(Number(anchorLocal.y))) {
      gx = dx + Math.round(Number(anchorLocal.x));
      gy = dy + Math.round(Number(anchorLocal.y));
    } else {
      gx = waX + 108;
      gy = waY + waH - h - 10 - (Math.max(0, slotNumber - 1) * (h + 6));
    }
    const x = Math.min(waX + waW - w - 6, Math.max(waX + 6, gx));
    const y = Math.min(waY + waH - h - 6, Math.max(waY + 6, gy));
    return { x, y, width: w, height: h };
  }

  function destroyPausedBar(bindingId) {
    const bid = typeof bindingId === "string" ? bindingId.trim() : "";
    if (!bid) return;
    const entry = pausedBarByBindingId.get(bid);
    if (!entry) return;
    pausedBarByBindingId.delete(bid);
    if (entry.win && !entry.win.isDestroyed?.()) {
      try {
        entry.win.destroy();
      } catch (_e) {
        /* ignore */
      }
    }
    notifyOverlayWindowsChanged();
  }

  function syncPausedBarForBinding(bindingId, {
    slotNumber,
    phase,
    targetDisplay,
    anchorLocal = null,
    statusText = undefined,
    errorText = undefined,
    busy = undefined,
  } = {}) {
    const bid = typeof bindingId === "string" ? bindingId.trim() : "";
    if (!bid) return;
    if (phase !== "paused" || isDestroyed() || !isEnabled() || typeof BrowserWindow !== "function" || !targetDisplay) {
      destroyPausedBar(bid);
      return;
    }
    const bounds = computePausedBarBounds(targetDisplay, anchorLocal, slotNumber);
    if (!bounds) {
      destroyPausedBar(bid);
      return;
    }
    const dispId = String(targetDisplay.display_id ?? "primary");
    const boundsKey = `${dispId}:${bounds.x},${bounds.y},${bounds.width},${bounds.height}`;
    let entry = pausedBarByBindingId.get(bid);
    const prevPayload = entry?.lastPayload || {};
    const nextPayload = {
      bindingId: bid,
      slotNumber,
      busy: busy !== undefined ? Boolean(busy) : Boolean(prevPayload.busy),
      statusText: statusText !== undefined ? String(statusText || "") : String(prevPayload.statusText || ""),
      errorText: errorText !== undefined ? String(errorText || "") : String(prevPayload.errorText || ""),
    };

    if (!entry || !entry.win || entry.win.isDestroyed?.()) {
      const win = new BrowserWindow({
        ...bounds,
        frame: false,
        transparent: true,
        backgroundColor: "#00000000",
        resizable: false,
        movable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        closable: false,
        focusable: false,
        acceptFirstMouse: true,
        alwaysOnTop: true,
        skipTaskbar: true,
        hasShadow: false,
        show: false,
        title: `Flops AI #${slotNumber} 窗口暂停控制`,
        webPreferences: {
          preload: path.join(appRoot, "bridge", "computerUsePausedBarPreload.js"),
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          backgroundThrottling: false,
        },
      });
      try { registerMotionWebContents?.(win.webContents); } catch (_e) {}
      try {
        win.setAlwaysOnTop?.(true, "screen-saver", 1);
      } catch (_e) {
        try { win.setAlwaysOnTop?.(true, "screen-saver"); } catch (_e2) {}
      }
      try {
        win.setVisibleOnAllWorkspaces?.(
          true,
          platform === "darwin"
            ? { visibleOnFullScreen: true, skipTransformProcessType: true }
            : { visibleOnFullScreen: true },
        );
      } catch (_e) {
        /* ignore */
      }
      entry = {
        win,
        boundsKey,
        loaded: false,
        visible: false,
        lastPayload: nextPayload,
        lastPayloadKey: "",
        displayId: dispId,
        slotNumber,
        bounds,
      };
      pausedBarByBindingId.set(bid, entry);
      win.on?.("closed", () => {
        if (pausedBarByBindingId.get(bid) === entry) {
          pausedBarByBindingId.delete(bid);
          notifyOverlayWindowsChanged();
        }
      });
      win.webContents?.once?.("did-finish-load", () => {
        if (pausedBarByBindingId.get(bid) !== entry || isDestroyed() || !isEnabled()) return;
        entry.loaded = true;
        if (entry.visible && !win.isDestroyed?.() && win.webContents && !win.webContents.isDestroyed?.()) {
          try {
            win.webContents.send("computer-use:paused-bar:update", entry.lastPayload);
            entry.lastPayloadKey = JSON.stringify(entry.lastPayload);
          } catch (_e) {
            /* ignore */
          }
        }
      });
      try {
        win.loadFile?.(path.join(appRoot, "bridge", "computer-use-paused-bar.html"));
      } catch (_e) {
        destroyPausedBar(bid);
        return;
      }
      notifyOverlayWindowsChanged();
    } else {
      entry.displayId = dispId;
      entry.slotNumber = slotNumber;
      entry.bounds = bounds;
      entry.lastPayload = nextPayload;
      if (entry.boundsKey !== boundsKey) {
        entry.boundsKey = boundsKey;
        try {
          entry.win.setBounds?.(bounds);
        } catch (_e) {
          /* ignore */
        }
      }
    }

    try {
      const nextPayloadKey = JSON.stringify(entry.lastPayload);
      if (entry.loaded && entry.win.webContents && !entry.win.webContents.isDestroyed?.()) {
        if (!entry.visible || entry.lastPayloadKey !== nextPayloadKey) {
          entry.win.webContents.send("computer-use:paused-bar:update", entry.lastPayload);
          entry.lastPayloadKey = nextPayloadKey;
        }
      }
      if (!entry.visible) {
        if (typeof entry.win.showInactive === "function") {
          entry.win.showInactive();
        } else {
          entry.win.show?.();
        }
        entry.visible = true;
      }
    } catch (_e) {
      /* ignore */
    }
  }

  function updatePausedBarStatus(bindingId, { busy, statusText, errorText, status, error } = {}) {
    const bid = typeof bindingId === "string" ? bindingId.trim() : "";
    const entry = pausedBarByBindingId.get(bid);
    if (!entry || !entry.win || entry.win.isDestroyed?.()) return false;
    const effStatus = statusText !== undefined ? statusText : status;
    const effError = errorText !== undefined ? errorText : error;
    entry.lastPayload = {
      ...entry.lastPayload,
      ...(busy !== undefined ? { busy: Boolean(busy) } : {}),
      ...(effStatus !== undefined ? { statusText: String(effStatus || "") } : {}),
      ...(effError !== undefined ? { errorText: String(effError || "") } : {}),
    };
    if (entry.loaded && entry.win.webContents && !entry.win.webContents.isDestroyed?.()) {
      try {
        entry.win.webContents.send("computer-use:paused-bar:update", entry.lastPayload);
        entry.lastPayloadKey = JSON.stringify(entry.lastPayload);
      } catch (_e) {
        /* ignore */
      }
    }
    return true;
  }

  function isPausedBarWebContents(bindingId, webContents) {
    const bid = typeof bindingId === "string" ? bindingId.trim() : "";
    if (!bid || !webContents) return false;
    const entry = pausedBarByBindingId.get(bid);
    return Boolean(entry && entry.win && !entry.win.isDestroyed?.() && entry.win.webContents === webContents);
  }

  function getInteractiveOverlayWindowIds() {
    const ids = [];
    for (const entry of pausedBarByBindingId.values()) {
      const id = extractNativeWindowId(entry.win);
      if (id > 0 && !ids.includes(id)) ids.push(id);
    }
    return ids;
  }

  function getPausedBarSnapshotInternal() {
    return [...pausedBarByBindingId.entries()].map(([bid, entry]) => Object.freeze({
      binding_id: bid,
      slot_number: entry.slotNumber,
      display_id: entry.displayId,
      visible: Boolean(entry.visible),
      bounds: entry.bounds ? Object.freeze({ ...entry.bounds }) : null,
      payload: entry.lastPayload ? Object.freeze({ ...entry.lastPayload }) : null,
    }));
  }

  function allocateSlot(bindingId) {
    if (slotByBindingId.has(bindingId)) return slotByBindingId.get(bindingId);
    let slot = 1;
    while (usedSlots.has(slot)) slot += 1;
    usedSlots.add(slot);
    slotByBindingId.set(bindingId, slot);
    return slot;
  }

  function releaseSessionSlot(bindingId) {
    const bid = typeof bindingId === "string" ? bindingId.trim() : "";
    if (!bid) return;
    clearSessionPointer(bid);
    clearSessionWindowFrame(bid);
    const slot = slotByBindingId.get(bid);
    if (slot !== undefined) {
      slotByBindingId.delete(bid);
      usedSlots.delete(slot);
    }
  }

  function colorForSlot(slotNumber) {
    const idx = Math.max(0, (Number(slotNumber) || 1) - 1) % POINTER_PALETTE.length;
    return POINTER_PALETTE[idx];
  }

  function notifyOverlayWindowsChanged() {
    if (typeof onClickThroughOverlayWindowsChanged === "function") {
      try {
        onClickThroughOverlayWindowsChanged();
      } catch (_e) {
        /* ignore */
      }
    }
  }

  function destroyOverlayEntry(displayId) {
    const entry = overlayByDisplayId.get(displayId);
    if (!entry) return;
    overlayByDisplayId.delete(displayId);
    if (entry.win && !entry.win.isDestroyed?.()) {
      try {
        entry.win.destroy();
      } catch (_e) {
        /* ignore */
      }
    }
    notifyOverlayWindowsChanged();
  }

  function hideOverlayEntry(displayId) {
    const entry = overlayByDisplayId.get(displayId);
    if (!entry || !entry.visible) return;
    entry.lastPayload = { pointers: [], frames: [], statusChips: [] };
    entry.lastPayloadKey = "";
    if (!entry.win || entry.win.isDestroyed?.()) {
      overlayByDisplayId.delete(displayId);
      notifyOverlayWindowsChanged();
      return;
    }
    try {
      if (entry.win.webContents && !entry.win.webContents.isDestroyed?.()) {
        entry.win.webContents.send("computer-use:pointers:sync", entry.lastPayload);
      }
    } catch (_e) {
      /* still hide window */
    }
    try {
      entry.win.hide?.();
      entry.visible = false;
    } catch (_e) {
      /* leave visible=true so next hide retries */
    }
  }

  function ensureDisplayOverlay(targetDisplay) {
    if (typeof BrowserWindow !== "function") {
      return { ok: false, reason: "overlay_unavailable" };
    }
    const displayId = String(targetDisplay.display_id ?? "primary");
    const bounds = {
      x: Math.round(Number(targetDisplay.origin_x) || 0),
      y: Math.round(Number(targetDisplay.origin_y) || 0),
      width: Math.max(100, Math.round(Number(targetDisplay.logical_width) || 1280)),
      height: Math.max(100, Math.round(Number(targetDisplay.logical_height) || 800)),
    };
    const boundsKey = `${displayId}:${bounds.x},${bounds.y},${bounds.width},${bounds.height}`;
    let entry = overlayByDisplayId.get(displayId);

    if (!entry || !entry.win || entry.win.isDestroyed?.()) {
      const win = new BrowserWindow({
        x: bounds.x,
        y: bounds.y,
        width: bounds.width,
        height: bounds.height,
        frame: false,
        transparent: true,
        backgroundColor: "#00000000",
        resizable: false,
        movable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        closable: false,
        focusable: false,
        skipTaskbar: true,
        hasShadow: false,
        show: false,
        alwaysOnTop: true,
        enableLargerThanScreen: true,
        title: `Flops Independent AI Pointers (${displayId})`,
        webPreferences: {
          preload: path.join(appRoot, "bridge", "computerUseCursorPreload.js"),
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          backgroundThrottling: false,
        },
      });

      // Strict fail-closed click-through gate: setIgnoreMouseEvents(true) MUST succeed BEFORE showInactive!
      try { registerMotionWebContents?.(win.webContents); } catch (_e) {}
      let clickThroughOk = false;
      try {
        if (typeof win.setIgnoreMouseEvents === "function") {
          win.setIgnoreMouseEvents(true);
          clickThroughOk = true;
        }
      } catch (_e) {
        clickThroughOk = false;
      }
      if (!clickThroughOk) {
        try {
          win.destroy?.();
        } catch (_e) {
          /* ignore */
        }
        return { ok: false, reason: "overlay_click_through_failed" };
      }

      try {
        win.setAlwaysOnTop?.(true, "screen-saver");
      } catch (_e) {
        /* ignore */
      }
      try {
        win.setVisibleOnAllWorkspaces?.(
          true,
          platform === "darwin"
            ? { visibleOnFullScreen: true, skipTransformProcessType: true }
            : { visibleOnFullScreen: true },
        );
      } catch (_e) {
        /* ignore */
      }
      // Stabilize bounds after raising window level so macOS does not clamp y=0 below menu bar or drift on cross-DPI secondary displays.
      try {
        win.setBounds?.(bounds);
        if (typeof win.getBounds === "function") {
          const actual = win.getBounds();
          if (
            actual &&
            (Math.abs((actual.x || 0) - bounds.x) > 2 ||
              Math.abs((actual.y || 0) - bounds.y) > 2 ||
              Math.abs((actual.width || 0) - bounds.width) > 2 ||
              Math.abs((actual.height || 0) - bounds.height) > 2)
          ) {
            win.setBounds?.(bounds);
          }
        }
      } catch (_e) {
        /* ignore */
      }

      entry = {
        displayId,
        win,
        boundsKey,
        targetDisplay,
        loaded: false,
        visible: false,
        clickThroughOk: true,
        lastPayload: null,
        lastPayloadKey: "",
      };
      overlayByDisplayId.set(displayId, entry);

      win.on?.("closed", () => {
        if (overlayByDisplayId.get(displayId) === entry) {
          overlayByDisplayId.delete(displayId);
          notifyOverlayWindowsChanged();
        }
      });

      win.webContents?.once?.("did-finish-load", () => {
        if (overlayByDisplayId.get(displayId) !== entry || isDestroyed() || !isEnabled()) return;
        entry.loaded = true;
        if (entry.visible && entry.lastPayload && !win.isDestroyed?.()) {
          try {
            win.webContents.send("computer-use:pointers:sync", entry.lastPayload);
            entry.lastPayloadKey = JSON.stringify(entry.lastPayload);
          } catch (_e) {
            /* ignore */
          }
        }
      });

      try {
        win.loadFile(path.join(appRoot, "bridge", "computer-use-cursor.html"));
      } catch (_e) {
        destroyOverlayEntry(displayId);
        return { ok: false, reason: "overlay_unavailable" };
      }
      notifyOverlayWindowsChanged();
    } else {
      entry.targetDisplay = targetDisplay;
      if (entry.boundsKey !== boundsKey) {
        entry.boundsKey = boundsKey;
        try {
          entry.win.setBounds?.(bounds);
        } catch (_e) {
          /* ignore */
        }
      }
    }

    return { ok: true, entry };
  }

  function syncDisplayOverlay(displayId, targetDisplay = null) {
    const existingEntry = overlayByDisplayId.get(displayId) || null;
    const effectiveDisplay = targetDisplay || existingEntry?.targetDisplay || null;

    const pointersForDisplay = [];
    for (const p of pointerByBindingId.values()) {
      if (p.visibleOnScreen && p.displayId === displayId) {
        pointersForDisplay.push({
          pointerId: `slot_${p.slotNumber}`,
          slotNumber: p.slotNumber,
          accentColor: p.accentColor,
          x: p.localX,
          y: p.localY,
          badge: p.badge,
          active: Boolean(p.active),
          ripple: Boolean(p.pendingRipple),
        });
        p.pendingRipple = false;
      }
    }

    const framesForDisplay = [];
    const statusChipsForDisplay = [];
    for (const f of frameByBindingId.values()) {
      if (f.visibleOnScreen && f.clippedByDisplayId && f.clippedByDisplayId.has(displayId)) {
        const perDisp = f.clippedByDisplayId.get(displayId);
        const local = perDisp.rect;
        const strokeSegments = perDisp.strokeSegments || [];
        const glowSegments = perDisp.glowSegments || [];
        const isPartial = f.visibilityReason === "partially_occluded" || (Array.isArray(f.occluderRects) && f.occluderRects.length > 0);
        const renderMode = isPartial ? "edge_segments" : "full_rect";
        if (renderMode === "full_rect" || strokeSegments.length > 0) {
          framesForDisplay.push({
            frameId: `frame_slot_${f.slotNumber}`,
            slotNumber: f.slotNumber,
            accentColor: f.accentColor,
            renderMode,
            x: local ? local.x : 0,
            y: local ? local.y : 0,
            width: local ? local.width : 0,
            height: local ? local.height : 0,
            phase: f.phase,
            badge: f.badge,
            badgeAnchor: perDisp.badgeAnchor || null,
            strokeSegments,
            glowSegments,
          });
        }
      } else if (!f.visibleOnScreen && f.statusChip && f.statusDisplayId === displayId) {
        statusChipsForDisplay.push({
          chipId: `chip_slot_${f.slotNumber}`,
          slotNumber: f.slotNumber,
          accentColor: f.accentColor,
          text: f.statusChip,
        });
      }
    }

    if (pointersForDisplay.length === 0 && framesForDisplay.length === 0 && statusChipsForDisplay.length === 0) {
      hideOverlayEntry(displayId);
      return { ok: true, visible: false };
    }

    if (isDestroyed() || !isEnabled() || !effectiveDisplay) {
      hideOverlayEntry(displayId);
      return { ok: false, visible: false, reason: "overlay_unavailable" };
    }

    const ensured = ensureDisplayOverlay(effectiveDisplay);
    if (!ensured.ok) {
      return { ok: false, visible: false, reason: ensured.reason };
    }
    const { entry } = ensured;
    const payload = {
      pointers: pointersForDisplay,
      frames: framesForDisplay,
      statusChips: statusChipsForDisplay,
      dockOffset: computeStatusDockOffsetForDisplay(effectiveDisplay),
    };
    const hasRipple = pointersForDisplay.some((p) => p.ripple === true);
    const payloadKey = JSON.stringify(payload);
    entry.lastPayload = payload;
    try {
      if (entry.win.webContents && !entry.win.webContents.isDestroyed?.()) {
        if (!entry.visible || hasRipple || entry.lastPayloadKey !== payloadKey) {
          entry.win.webContents.send("computer-use:pointers:sync", payload);
          entry.lastPayloadKey = hasRipple ? "" : payloadKey;
        }
      }
      if (!entry.visible) {
        if (typeof entry.win.showInactive === "function") {
          entry.win.showInactive();
        } else {
          entry.win.show?.();
        }
        entry.visible = true;
      }
      return { ok: true, visible: true };
    } catch (_e) {
      return { ok: false, visible: false, reason: "overlay_unavailable" };
    }
  }

  function updateSessionWindowFrame(bindingId, {
    bounds = null,
    phase = "bound",
    actionName = null,
    collaborationActive = false,
    visibleOnScreen = true,
    visibilityReason = "visible",
    occluderRects = [],
    visibleEdgeSegments = null,
    glowEdgeSegments = null,
    displays = [],
    preferredDisplay = null,
  } = {}) {
    const bid = typeof bindingId === "string" ? bindingId.trim() : "";
    if (!bid) {
      return {
        mode: "window_scoped",
        slot_number: 0,
        visible_on_screen: false,
        visibility_reason: "bounds_unavailable",
        display_ids: [],
        status_chip: null,
      };
    }

    const slotNumber = allocateSlot(bid);
    const normPhase = phase === "paused"
      ? "paused"
      : (phase === "operating" ? "operating" : (phase === "observing" ? "observing" : "bound"));
    const accentColor = normPhase === "paused" ? "#f59e0b" : colorForSlot(slotNumber);
    const isCollab = Boolean(collaborationActive) && normPhase !== "paused";
    const prev = frameByBindingId.get(bid) || null;
    const prevDisplays = new Set();
    if (prev?.clippedByDisplayId) {
      for (const dId of prev.clippedByDisplayId.keys()) prevDisplays.add(dId);
    }
    if (prev?.statusDisplayId) prevDisplays.add(prev.statusDisplayId);

    if (isDestroyed() || !isEnabled()) {
      clearSessionWindowFrame(bid);
      return {
        mode: "window_scoped",
        slot_number: slotNumber,
        accent_color: accentColor,
        phase: normPhase,
        visible_on_screen: false,
        visibility_reason: "cleared",
        display_ids: [],
        status_chip: null,
      };
    }

    const normBounds = normalizeWindowRect(bounds);
    const normOccluders = normalizeOccluderRects(occluderRects);
    const safeReason = VALID_VISIBILITY_REASONS.has(visibilityReason) ? visibilityReason : "bounds_unavailable";
    let normStrokeSegs = normalizeEdgeSegments(visibleEdgeSegments);
    let normGlowSegs = normalizeEdgeSegments(glowEdgeSegments);
    if (normBounds && visibleOnScreen === true) {
      if (normStrokeSegs === null) {
        normStrokeSegs = computeVisibleEdgeSegmentsJs(normBounds, normOccluders, 1, 4);
      }
      if (normGlowSegs === null) {
        normGlowSegs = computeVisibleEdgeSegmentsJs(normBounds, normOccluders, 12, 12);
      }
    } else {
      normStrokeSegs = [];
      normGlowSegs = [];
    }
    const totalExposedEdgePx = normStrokeSegs.reduce((acc, s) => acc + Math.max(0, s.end - s.start), 0);
    const hasExposedEdge = Boolean(normStrokeSegs.length > 0 && totalExposedEdgePx > EDGE_EPS);
    const reportedExposedEdgePx = totalExposedEdgePx > EDGE_EPS && totalExposedEdgePx < 1
      ? roundCoord(totalExposedEdgePx)
      : Math.round(totalExposedEdgePx);
    const effectiveActionName = actionName !== undefined && actionName !== null
      ? actionName
      : (prev && prev.phase === normPhase ? prev.actionName : null);
    const badge = sanitizeWindowFrameBadge(slotNumber, normPhase, effectiveActionName, isCollab);

    const displayList = Array.isArray(displays) ? displays.filter((d) => d && typeof d === "object") : [];
    const dispById = new Map();
    for (const d of displayList) {
      dispById.set(String(d.display_id ?? "primary"), d);
    }
    if (preferredDisplay && typeof preferredDisplay === "object") {
      dispById.set(String(preferredDisplay.display_id ?? "primary"), preferredDisplay);
    }

    // Window closed -> clear frame & pointer cleanly!
    if (safeReason === "window_closed") {
      clearSessionPointer(bid);
      clearSessionWindowFrame(bid);
      return {
        mode: "window_scoped",
        slot_number: slotNumber,
        accent_color: accentColor,
        phase: normPhase,
        visible_on_screen: false,
        visibility_reason: "window_closed",
        display_ids: [],
        status_chip: null,
      };
    }

    const canShowFrame = Boolean(visibleOnScreen === true && normBounds && dispById.size > 0 && hasExposedEdge);
    const clippedByDisplayId = new Map();
    if (canShowFrame) {
      for (const [dId, d] of dispById.entries()) {
        const localRect = computeDisplayClippedRect(normBounds, d);
        const localStroke = clipEdgeSegmentsToDisplay(normStrokeSegs, normBounds, d);
        const localGlow = clipEdgeSegmentsToDisplay(normGlowSegs, normBounds, d);
        if (localStroke.length > 0) {
          const dispOccluders = clipOccludersToDisplay(normOccluders, d);
          const badgeAnchor = pickBadgeAnchorForDisplay(localRect, localStroke, dispOccluders);
          clippedByDisplayId.set(dId, {
            rect: localRect,
            strokeSegments: localStroke,
            glowSegments: localGlow,
            badgeAnchor,
          });
        }
      }
    }

    if (canShowFrame && clippedByDisplayId.size > 0) {
      const displayIds = [...clippedByDisplayId.keys()];
      const effectiveVisReason = (safeReason === "partially_occluded" || normOccluders.length > 0)
        ? "partially_occluded"
        : "visible";
      frameByBindingId.set(bid, {
        bindingId: bid,
        slotNumber,
        accentColor,
        phase: normPhase,
        actionName: effectiveActionName,
        badge,
        bounds: normBounds,
        occluderRects: normOccluders,
        visibleEdgeSegments: normStrokeSegs,
        glowEdgeSegments: normGlowSegs,
        visibleEdgeSegmentCount: normStrokeSegs.length,
        visibleEdgeLengthPx: reportedExposedEdgePx,
        visibleOnScreen: true,
        visibilityReason: effectiveVisReason,
        clippedByDisplayId,
        statusChip: null,
        statusDisplayId: null,
        updatedAt: now(),
      });

      const affectedDisplays = new Set([...prevDisplays, ...displayIds]);
      let anyVisible = false;
      let lastFailReason = null;
      for (const dId of affectedDisplays) {
        const res = syncDisplayOverlay(dId, dispById.get(dId) || null);
        if (clippedByDisplayId.has(dId)) {
          if (res.ok && res.visible) anyVisible = true;
          else lastFailReason = res.reason || "overlay_unavailable";
        }
      }
      if (normPhase === "paused" && anyVisible) {
        const firstDispId = displayIds[0];
        const firstDisp = dispById.get(firstDispId) || preferredDisplay || null;
        const firstPerDisp = clippedByDisplayId.get(firstDispId);
        const anchorLocal = firstPerDisp?.badgeAnchor || (firstPerDisp?.rect ? { x: firstPerDisp.rect.x + 8, y: firstPerDisp.rect.y + 8 } : null);
        syncPausedBarForBinding(bid, {
          slotNumber,
          phase: "paused",
          targetDisplay: firstDisp,
          anchorLocal,
        });
      } else {
        destroyPausedBar(bid);
      }
      if (!anyVisible) {
        const rec = frameByBindingId.get(bid);
        if (rec) {
          rec.visibleOnScreen = false;
          rec.visibilityReason = lastFailReason || "overlay_unavailable";
        }
        return {
          mode: "window_scoped",
          slot_number: slotNumber,
          accent_color: accentColor,
          phase: normPhase,
          badge,
          visible_on_screen: false,
          visibility_reason: lastFailReason || "overlay_unavailable",
          display_ids: [],
          status_chip: null,
        };
      }
      return {
        mode: "window_scoped",
        slot_number: slotNumber,
        accent_color: accentColor,
        phase: normPhase,
        badge,
        visible_on_screen: true,
        visibility_reason: (safeReason === "partially_occluded" || normOccluders.length > 0) ? "partially_occluded" : "visible",
        occluder_count: normOccluders.length,
        visible_edge_segment_count: normStrokeSegs.length,
        visible_edge_length_px: reportedExposedEdgePx,
        display_ids: displayIds,
        bounds: normBounds,
        status_chip: null,
      };
    }

    // Window is completely occluded (0 exposed edge segments), minimized, or offscreen:
    // NEVER draw a fake border or pointer over covering apps; instead hide pointer and render compact status chip!
    const effectiveReason = visibleOnScreen === true
      ? (!normBounds ? "bounds_unavailable" : (!hasExposedEdge ? "window_occluded" : "display_unavailable"))
      : safeReason;
    const statusChip = sanitizeHiddenWindowStatusChip(slotNumber, normPhase, effectiveReason, isCollab);
    const statusDisp = preferredDisplay || displayList.find((d) => d.is_primary) || displayList[0] || null;
    const statusDisplayId = (statusChip && statusDisp) ? String(statusDisp.display_id ?? "primary") : null;

    // Also hide on-screen pointer for this occluded/minimized binding so no orphan cursor floats on top of covering app!
    if (pointerByBindingId.has(bid)) {
      const ptr = pointerByBindingId.get(bid);
      if (ptr && ptr.visibleOnScreen) {
        if (ptr.displayId) prevDisplays.add(ptr.displayId);
        ptr.visibleOnScreen = false;
        ptr.visibilityReason = effectiveReason;
        ptr.active = false;
      }
    }

    frameByBindingId.set(bid, {
      bindingId: bid,
      slotNumber,
      accentColor,
      phase: normPhase,
      actionName: actionName || null,
      badge,
      bounds: normBounds,
      visibleOnScreen: false,
      visibilityReason: effectiveReason,
      clippedByDisplayId: new Map(),
      statusChip,
      statusDisplayId,
      updatedAt: now(),
    });

    const affectedDisplays = new Set([...prevDisplays]);
    if (statusDisplayId) affectedDisplays.add(statusDisplayId);
    for (const dId of affectedDisplays) {
      syncDisplayOverlay(dId, dispById.get(dId) || null);
    }
    if (normPhase === "paused" && statusDisp) {
      syncPausedBarForBinding(bid, {
        slotNumber,
        phase: "paused",
        targetDisplay: statusDisp,
        anchorLocal: null,
      });
    } else {
      destroyPausedBar(bid);
    }

    return {
      mode: "window_scoped",
      slot_number: slotNumber,
      accent_color: accentColor,
      phase: normPhase,
      badge,
      visible_on_screen: false,
      visibility_reason: effectiveReason,
      display_ids: statusDisplayId ? [statusDisplayId] : [],
      status_chip: statusChip,
    };
  }

  function clearSessionWindowFrame(bindingId) {
    const bid = typeof bindingId === "string" ? bindingId.trim() : "";
    if (!bid) return false;
    destroyPausedBar(bid);
    const prev = frameByBindingId.get(bid);
    if (!prev) return false;
    const affected = new Set();
    if (prev.clippedByDisplayId) {
      for (const dId of prev.clippedByDisplayId.keys()) affected.add(dId);
    }
    if (prev.statusDisplayId) affected.add(prev.statusDisplayId);
    frameByBindingId.delete(bid);
    for (const dId of affected) {
      syncDisplayOverlay(dId, null);
    }
    return true;
  }

  function updateSessionPointer(bindingId, {
    anchor = null,
    actionPhase = "active",
    ripple = false,
    resolveDisplayForPoint = null,
  } = {}) {
    const bid = typeof bindingId === "string" ? bindingId.trim() : "";
    if (!bid) {
      return {
        slot_number: 0,
        visible_on_screen: false,
        visibility_reason: "bounds_unavailable",
        display_id: null,
        is_os_hardware_cursor: false,
      };
    }

    const slotNumber = allocateSlot(bid);
    const accentColor = colorForSlot(slotNumber);
    const prev = pointerByBindingId.get(bid) || null;
    const prevDisplayId = prev?.visibleOnScreen ? prev.displayId : null;

    if (isDestroyed() || !isEnabled()) {
      clearSessionPointer(bid);
      return {
        slot_number: slotNumber,
        accent_color: accentColor,
        visible_on_screen: false,
        visibility_reason: "cleared",
        display_id: null,
        is_os_hardware_cursor: false,
      };
    }

    const rawReason = typeof anchor?.visibilityReason === "string"
      ? anchor.visibilityReason
      : (typeof anchor?.visibility_reason === "string" ? anchor.visibility_reason : "bounds_unavailable");
    const safeReason = VALID_VISIBILITY_REASONS.has(rawReason) ? rawReason : "bounds_unavailable";
    const isVisibleAnchor = Boolean(anchor && (anchor.visibleOnScreen === true || anchor.visible_on_screen === true));
    const screenX = Number(anchor?.screenX ?? anchor?.screen_x);
    const screenY = Number(anchor?.screenY ?? anchor?.screen_y);

    if (!isVisibleAnchor || !Number.isFinite(screenX) || !Number.isFinite(screenY)) {
      pointerByBindingId.set(bid, {
        bindingId: bid,
        slotNumber,
        accentColor,
        displayId: null,
        localX: null,
        localY: null,
        badge: sanitizeActionBadge(slotNumber, actionPhase),
        active: false,
        pendingRipple: false,
        visibleOnScreen: false,
        visibilityReason: isVisibleAnchor ? "bounds_unavailable" : safeReason,
        updatedAt: now(),
      });
      if (prevDisplayId) {
        syncDisplayOverlay(prevDisplayId, null);
      }
      return {
        slot_number: slotNumber,
        accent_color: accentColor,
        visible_on_screen: false,
        visibility_reason: isVisibleAnchor ? "bounds_unavailable" : safeReason,
        display_id: null,
        is_os_hardware_cursor: false,
      };
    }

    const targetDisp = typeof resolveDisplayForPoint === "function"
      ? resolveDisplayForPoint(screenX, screenY)
      : null;
    if (!targetDisp || typeof targetDisp !== "object") {
      pointerByBindingId.set(bid, {
        bindingId: bid,
        slotNumber,
        accentColor,
        displayId: null,
        localX: null,
        localY: null,
        badge: sanitizeActionBadge(slotNumber, actionPhase),
        active: false,
        pendingRipple: false,
        visibleOnScreen: false,
        visibilityReason: "display_unavailable",
        updatedAt: now(),
      });
      if (prevDisplayId) {
        syncDisplayOverlay(prevDisplayId, null);
      }
      return {
        slot_number: slotNumber,
        accent_color: accentColor,
        visible_on_screen: false,
        visibility_reason: "display_unavailable",
        display_id: null,
        is_os_hardware_cursor: false,
      };
    }

    const displayId = String(targetDisp.display_id ?? "primary");
    const originX = Number(targetDisp.origin_x) || 0;
    const originY = Number(targetDisp.origin_y) || 0;
    const maxW = Math.max(1, (Number(targetDisp.logical_width) || 1280) - 1);
    const maxH = Math.max(1, (Number(targetDisp.logical_height) || 800) - 1);
    const localX = Math.max(0, Math.min(maxW, Math.round(screenX - originX)));
    const localY = Math.max(0, Math.min(maxH, Math.round(screenY - originY)));

    pointerByBindingId.set(bid, {
      bindingId: bid,
      slotNumber,
      accentColor,
      displayId,
      localX,
      localY,
      badge: sanitizeActionBadge(slotNumber, actionPhase),
      active: true,
      pendingRipple: Boolean(ripple),
      visibleOnScreen: true,
      visibilityReason: "visible",
      updatedAt: now(),
    });

    if (prevDisplayId && prevDisplayId !== displayId) {
      syncDisplayOverlay(prevDisplayId, null);
    }
    const syncRes = syncDisplayOverlay(displayId, targetDisp);
    if (!syncRes.ok || !syncRes.visible) {
      const rec = pointerByBindingId.get(bid);
      if (rec) {
        rec.visibleOnScreen = false;
        rec.visibilityReason = syncRes.reason || "overlay_unavailable";
      }
      return {
        slot_number: slotNumber,
        accent_color: accentColor,
        visible_on_screen: false,
        visibility_reason: syncRes.reason || "overlay_unavailable",
        display_id: displayId,
        is_os_hardware_cursor: false,
      };
    }

    return {
      slot_number: slotNumber,
      accent_color: accentColor,
      visible_on_screen: true,
      visibility_reason: "visible",
      display_id: displayId,
      local_x: localX,
      local_y: localY,
      badge: sanitizeActionBadge(slotNumber, actionPhase),
      is_os_hardware_cursor: false,
    };
  }

  function clearSessionPointer(bindingId) {
    const bid = typeof bindingId === "string" ? bindingId.trim() : "";
    if (!bid) return false;
    const prev = pointerByBindingId.get(bid);
    if (!prev) return false;
    const prevDisplayId = prev.displayId;
    pointerByBindingId.delete(bid);
    if (prevDisplayId) {
      syncDisplayOverlay(prevDisplayId, null);
    }
    return true;
  }

  function clearAllPointers(_reason = "clear") {
    const affectedDisplays = new Set([...overlayByDisplayId.keys()]);
    for (const p of pointerByBindingId.values()) {
      if (p.displayId) affectedDisplays.add(p.displayId);
    }
    for (const f of frameByBindingId.values()) {
      if (f.clippedByDisplayId) {
        for (const dId of f.clippedByDisplayId.keys()) affectedDisplays.add(dId);
      }
      if (f.statusDisplayId) affectedDisplays.add(f.statusDisplayId);
    }
    pointerByBindingId.clear();
    frameByBindingId.clear();
    for (const bid of [...pausedBarByBindingId.keys()]) {
      destroyPausedBar(bid);
    }
    for (const dispId of affectedDisplays) {
      hideOverlayEntry(dispId);
    }
  }

  function getActiveFrameDisplays() {
    const set = new Set();
    for (const f of frameByBindingId.values()) {
      if (f.visibleOnScreen && f.clippedByDisplayId) {
        for (const dId of f.clippedByDisplayId.keys()) set.add(dId);
      } else if (f.statusDisplayId) {
        set.add(f.statusDisplayId);
      }
    }
    return [...set];
  }

  function getClickThroughOverlayWindowIds() {
    const ids = [];
    for (const entry of overlayByDisplayId.values()) {
      const id = extractNativeWindowId(entry.win);
      if (id > 0 && !ids.includes(id)) ids.push(id);
    }
    return ids;
  }

  function getWindowFramesSnapshotInternal() {
    const frames = [...frameByBindingId.values()].map((f) => Object.freeze({
      binding_id: f.bindingId,
      slot_number: f.slotNumber,
      accent_color: f.accentColor,
      phase: f.phase,
      badge: f.badge,
      visible_on_screen: Boolean(f.visibleOnScreen),
      visibility_reason: f.visibilityReason,
      occluder_count: Array.isArray(f.occluderRects) ? f.occluderRects.length : 0,
      visible_edge_segment_count: Number(f.visibleEdgeSegmentCount) || 0,
      visible_edge_length_px: Number(f.visibleEdgeLengthPx) || 0,
      display_ids: Object.freeze(
        f.visibleOnScreen && f.clippedByDisplayId
          ? [...f.clippedByDisplayId.keys()]
          : (f.statusDisplayId ? [f.statusDisplayId] : []),
      ),
      bounds: f.bounds ? Object.freeze({ ...f.bounds }) : null,
      status_chip: f.statusChip || null,
    }));
    return Object.freeze({
      tracked_frame_count: frames.length,
      visible_frame_count: frames.filter((f) => f.visible_on_screen).length,
      occluded_or_minimized_count: frames.filter((f) => !f.visible_on_screen && Boolean(f.status_chip)).length,
      frames: Object.freeze(frames),
    });
  }

  function getSnapshotInternal() {
    const visibleDisplays = [];
    for (const [dispId, entry] of overlayByDisplayId.entries()) {
      if (entry.visible && entry.win && !entry.win.isDestroyed?.()) {
        visibleDisplays.push(dispId);
      }
    }
    const pointers = [...pointerByBindingId.values()].map((p) => Object.freeze({
      binding_id: p.bindingId,
      slot_number: p.slotNumber,
      accent_color: p.accentColor,
      display_id: p.displayId,
      visible_on_screen: Boolean(p.visibleOnScreen),
      visibility_reason: p.visibilityReason,
      badge: p.badge,
      is_os_hardware_cursor: false,
    }));
    const frameSnap = getWindowFramesSnapshotInternal();
    return Object.freeze({
      tracked_pointer_count: pointers.length,
      visible_pointer_count: pointers.filter((p) => p.visible_on_screen).length,
      tracked_frame_count: frameSnap.tracked_frame_count,
      visible_frame_count: frameSnap.visible_frame_count,
      occluded_or_minimized_count: frameSnap.occluded_or_minimized_count,
      visible_overlay_displays: Object.freeze(visibleDisplays),
      pointers: Object.freeze(pointers),
      window_frames: frameSnap.frames,
    });
  }

  function destroy() {
    pointerByBindingId.clear();
    frameByBindingId.clear();
    slotByBindingId.clear();
    usedSlots.clear();
    for (const bid of [...pausedBarByBindingId.keys()]) {
      destroyPausedBar(bid);
    }
    for (const dispId of [...overlayByDisplayId.keys()]) {
      destroyOverlayEntry(dispId);
    }
  }

  return {
    updateSessionWindowFrame,
    clearSessionWindowFrame,
    updateSessionPointer,
    clearSessionPointer,
    releaseSessionSlot,
    clearAllPointers,
    getActiveFrameDisplays,
    getClickThroughOverlayWindowIds,
    getInteractiveOverlayWindowIds,
    isPausedBarWebContents,
    updatePausedBarStatus,
    getPausedBarSnapshotInternal,
    getWindowFramesSnapshotInternal,
    getSnapshotInternal,
    destroy,
  };
}

module.exports = {
  createSessionPointerOverlayManager,
  POINTER_PALETTE,
  sanitizeActionBadge,
  sanitizeWindowFrameBadge,
  sanitizeHiddenWindowStatusChip,
};

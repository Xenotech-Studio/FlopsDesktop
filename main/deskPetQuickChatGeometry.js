const { screen } = require("electron");

/**
 * 快捷对话布局：球到工作区某边距离 < 阈值则落入该边的条形区域。
 * 多向同时落入条带时布局优先级：**底 > 左右 > 顶**（角上先按底边走 column，不再被左右 row 抢走）。
 * 不在任何条带内时，按球心在工作区左/右半屏选用 row（面板在球另一侧）。
 * 球位置由 ballScreen 或小窗右下推算，与主进程 placement 一致。
 *
 * pack.meta（与 alignInset 同参考边长缩放后传入本模块的 px）：
 * - quickChatWorkEdgeOffset：球落在某工作区边条带内时，clamp 对话窗时在该边多留出的「离工作区边的额外内缩」。
 * - quickChatBallGapOffset：对话窗与球视觉边挨着时的额外间距——row 左/右侧用 left/right；column 上/下侧用 top/bottom。
 */
/** @type {number} 各边统一的边缘带深度（px），实际会夹在工作区尺寸内 */
const QUICK_CHAT_EDGE_ZONE_PX = 100;

/**
 * @returns {{ layout: object; zones: { left: boolean; right: boolean; top: boolean; bottom: boolean } }}
 */
function computeDeskPetLayoutWithZones(ctx) {
  const fallbackLayout = { kind: "row", panelSide: "left", vAlign: "bottom" };
  const noZones = { left: false, right: false, top: false, bottom: false };
  if (!ctx?.windowBounds || !ctx.workArea) {
    return { layout: fallbackLayout, zones: noZones };
  }

  const wb = ctx.windowBounds;
  const wa = ctx.workArea;
  const ballSize = Math.max(8, Number(ctx.ballSize) || 60);
  const bs = ctx.ballScreen;
  const hasBs =
    bs &&
    Number.isFinite(bs.left) &&
    Number.isFinite(bs.top) &&
    (bs.size === undefined || Number.isFinite(bs.size));
  const hasBsRect =
    hasBs && Number.isFinite(bs.right) && Number.isFinite(bs.bottom);
  const sz = hasBs && bs.size != null ? Math.max(8, Number(bs.size)) : ballSize;

  let ballLeft;
  let ballTop;
  let ballRight;
  let ballBottom;
  if (hasBs) {
    ballLeft = bs.left;
    ballTop = bs.top;
    if (hasBsRect) {
      ballRight = bs.right;
      ballBottom = bs.bottom;
    } else {
      ballRight = ballLeft + sz;
      ballBottom = ballTop + sz;
    }
  } else {
    ballLeft = wb.x + wb.width - ballSize;
    ballTop = wb.y + wb.height - ballSize;
    ballRight = ballLeft + ballSize;
    ballBottom = ballTop + ballSize;
  }
  const ballCx = (ballLeft + ballRight) / 2;
  const ballCy = (ballTop + ballBottom) / 2;

  const distT = ballTop - wa.y;
  const distB = wa.y + wa.height - ballBottom;
  const distL = ballLeft - wa.x;
  const distR = wa.x + wa.width - ballRight;

  const halfMin = Math.floor(Math.min(wa.width, wa.height) / 2);
  const T = Math.max(8, Math.min(QUICK_CHAT_EDGE_ZONE_PX, Math.max(8, halfMin - 1)));

  const zoneL = distL < T;
  const zoneR = distR < T;
  const zoneT = distT < T;
  const zoneB = distB < T;

  const inLeftHalf = ballCx < wa.x + wa.width / 2;
  const inUpperHalf = ballCy < wa.y + wa.height / 2;

  const rowLayout = (panelSide) => ({
    kind: "row",
    panelSide,
    vAlign: inUpperHalf ? "top" : "bottom",
  });

  const columnLayout = () => {
    const nearBottom = distB <= distT;
    return {
      kind: "column",
      hAlign: inLeftHalf ? "left" : "right",
      columnAnchor: nearBottom ? "above-ball" : "below-ball",
    };
  };

  let layout;
  // 底 > 左右 > 顶：底条带内一律先 column；否则再看左右 row；仅顶条带再 column
  if (zoneB) {
    layout = columnLayout();
  } else if (zoneL || zoneR) {
    let panelSide;
    if (zoneL && zoneR) {
      panelSide = distL <= distR ? "right" : "left";
    } else if (zoneL) {
      panelSide = "right";
    } else {
      panelSide = "left";
    }
    layout = rowLayout(panelSide);
  } else if (zoneT) {
    layout = columnLayout();
  } else {
    layout = rowLayout(inLeftHalf ? "right" : "left");
  }

  return {
    layout,
    zones: { left: zoneL, right: zoneR, top: zoneT, bottom: zoneB },
  };
}

function computeDeskPetLayout(ctx) {
  return computeDeskPetLayoutWithZones(ctx).layout;
}

function clampRectToWorkArea(x, y, w, h, wa) {
  let nx = x;
  let ny = y;
  if (nx < wa.x) nx = wa.x;
  if (ny < wa.y) ny = wa.y;
  if (nx + w > wa.x + wa.width) nx = wa.x + wa.width - w;
  if (ny + h > wa.y + wa.height) ny = wa.y + wa.height - h;
  return { x: Math.round(nx), y: Math.round(ny), width: Math.round(w), height: Math.round(h) };
}

/** 仅在 zones 为 true 的边把有效工作区内缩（用于贴边对齐时的额外留白） */
function clampRectToWorkAreaWithEdgeInsets(x, y, w, h, wa, insetPx, zones) {
  const il = zones.left ? insetPx.left : 0;
  const ir = zones.right ? insetPx.right : 0;
  const it = zones.top ? insetPx.top : 0;
  const ib = zones.bottom ? insetPx.bottom : 0;
  const minX = wa.x + il;
  const minY = wa.y + it;
  const maxX = wa.x + wa.width - ir - w;
  const maxY = wa.y + wa.height - ib - h;
  let nx = x;
  let ny = y;
  if (nx < minX) nx = minX;
  if (ny < minY) ny = minY;
  if (nx > maxX) nx = maxX;
  if (ny > maxY) ny = maxY;
  return { x: Math.round(nx), y: Math.round(ny), width: Math.round(w), height: Math.round(h) };
}

/**
 * ballVisualRect：屏幕坐标下视觉球体外框（快捷对话跟贴用）；缺省则按球窗右下角 sz×sz 命中区。
 *
 * @param {{
 *   ballWindowBounds: { x: number; y: number; width: number; height: number };
 *   ballSize: number;
 *   ballVisualRect?: { left: number; top: number; right: number; bottom: number };
 *   quickChatWorkEdgeInsetPx?: { top?: number; right?: number; bottom?: number; left?: number };
 *   quickChatBallGapInsetPx?: { top?: number; right?: number; bottom?: number; left?: number };
 *   expandExtra?: number;
 *   panelWidth?: number;
 *   panelGap?: number;
 *   panelMinHeight?: number;
 * }} opts
 * @returns {{ rect: { x: number; y: number; width: number; height: number }; layout: ReturnType<typeof computeDeskPetLayout> }}
 */
function sanitizeInsetPx(raw) {
  const z = (v) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  };
  if (!raw || typeof raw !== "object") {
    return { top: 0, right: 0, bottom: 0, left: 0 };
  }
  return {
    top: z(raw.top),
    right: z(raw.right),
    bottom: z(raw.bottom),
    left: z(raw.left),
  };
}

function computeQuickChatWindowPlacement(opts) {
  const {
    ballWindowBounds: wb,
    ballSize: sz,
    ballVisualRect: vr,
    quickChatWorkEdgeInsetPx: workInsetRaw,
    quickChatBallGapInsetPx: ballGapRaw,
    expandExtra = 0,
    panelWidth = 280,
    panelGap = 10,
    panelMinHeight = 260,
  } = opts;
  const workInset = sanitizeInsetPx(workInsetRaw);
  const ballGapExtra = sanitizeInsetPx(ballGapRaw);

  let ballLeft;
  let ballTop;
  let ballRight;
  let ballBottom;
  if (
    vr &&
    Number.isFinite(vr.left) &&
    Number.isFinite(vr.top) &&
    Number.isFinite(vr.right) &&
    Number.isFinite(vr.bottom)
  ) {
    ballLeft = vr.left;
    ballTop = vr.top;
    ballRight = vr.right;
    ballBottom = vr.bottom;
  } else {
    ballLeft = wb.x + wb.width - sz;
    ballTop = wb.y + wb.height - sz;
    ballRight = ballLeft + sz;
    ballBottom = ballTop + sz;
  }
  const ballCx = (ballLeft + ballRight) / 2;
  const ballCy = (ballTop + ballBottom) / 2;

  let display;
  try {
    display = screen.getDisplayNearestPoint({ x: Math.round(ballCx), y: Math.round(ballCy) });
  } catch (_e) {
    display = screen.getPrimaryDisplay();
  }
  // 与桌宠球一致：用整屏 bounds，不把对话窗强压在 workArea 内而让开 macOS Dock
  const wa = display.bounds;

  const visW = Math.max(1, ballRight - ballLeft);
  const visH = Math.max(1, ballBottom - ballTop);
  const ctx = {
    windowBounds: { x: wb.x, y: wb.y, width: wb.width, height: wb.height },
    workArea: wa,
    ballSize: sz,
    ballScreen: {
      left: ballLeft,
      top: ballTop,
      right: ballRight,
      bottom: ballBottom,
      size: Math.min(visW, visH),
    },
  };
  const { layout, zones } = computeDeskPetLayoutWithZones(ctx);

  const panelH = Math.max(panelMinHeight + expandExtra, sz);
  const pw = panelWidth;
  let gBall = panelGap;
  if (layout.kind === "row") {
    gBall += layout.panelSide === "left" ? ballGapExtra.left : ballGapExtra.right;
  } else {
    gBall += layout.columnAnchor === "below-ball" ? ballGapExtra.bottom : ballGapExtra.top;
  }

  let x;
  let y;
  let w;
  let h;

  if (layout.kind === "column") {
    w = Math.max(pw, sz);
    h = panelH;
    x = layout.hAlign === "left" ? ballLeft : ballRight - w;
    if (layout.columnAnchor === "below-ball") {
      y = ballBottom + gBall;
    } else {
      y = ballTop - gBall - h;
    }
  } else {
    w = pw;
    h = panelH;
    x = layout.panelSide === "left" ? ballLeft - gBall - w : ballRight + gBall;
    y = layout.vAlign === "top" ? ballTop : ballBottom - h;
  }

  const useWorkEdge =
    workInset.top !== 0 ||
    workInset.right !== 0 ||
    workInset.bottom !== 0 ||
    workInset.left !== 0;
  const rect = useWorkEdge
    ? clampRectToWorkAreaWithEdgeInsets(x, y, w, h, wa, workInset, zones)
    : clampRectToWorkArea(x, y, w, h, wa);
  return { rect, layout };
}

module.exports = { computeDeskPetLayout, computeQuickChatWindowPlacement };

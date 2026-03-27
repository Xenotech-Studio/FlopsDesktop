const { screen } = require("electron");

/**
 * 快捷对话布局：球到工作区某边距离 < 阈值则落入该边的条形区域（角上左右条与上下条重叠时优先左右）。
 * 不在任何条带内时，按球心在工作区左/右半屏选用与左/右边缘相同的 row（面板在球另一侧）。
 * 球位置由 ballScreen 或小窗右下推算，与主进程 placement 一致。
 */
/** @type {number} 各边统一的边缘带深度（px），实际会夹在工作区尺寸内 */
const QUICK_CHAT_EDGE_ZONE_PX = 100;

function computeDeskPetLayout(ctx) {
  const fallback = { kind: "row", panelSide: "left", vAlign: "bottom" };
  if (!ctx?.windowBounds || !ctx.workArea) return fallback;

  const wb = ctx.windowBounds;
  const wa = ctx.workArea;
  const ballSize = Math.max(8, Number(ctx.ballSize) || 60);
  const bs = ctx.ballScreen;
  const hasBs =
    bs &&
    Number.isFinite(bs.left) &&
    Number.isFinite(bs.top) &&
    (bs.size === undefined || Number.isFinite(bs.size));
  const sz = hasBs && bs.size != null ? Math.max(8, Number(bs.size)) : ballSize;

  let ballLeft;
  let ballTop;
  if (hasBs) {
    ballLeft = bs.left;
    ballTop = bs.top;
  } else {
    ballLeft = wb.x + wb.width - ballSize;
    ballTop = wb.y + wb.height - ballSize;
  }
  const ballRight = ballLeft + sz;
  const ballBottom = ballTop + sz;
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

  // 左右条优先于上下条（角落在左右条内则走 row，不再走 column）
  if (zoneL || zoneR) {
    let panelSide;
    if (zoneL && zoneR) {
      panelSide = distL <= distR ? "right" : "left";
    } else if (zoneL) {
      panelSide = "right";
    } else {
      panelSide = "left";
    }
    return rowLayout(panelSide);
  }

  if (zoneT || zoneB) {
    const nearBottom = distB <= distT;
    return {
      kind: "column",
      hAlign: inLeftHalf ? "left" : "right",
      columnAnchor: nearBottom ? "above-ball" : "below-ball",
    };
  }

  return rowLayout(inLeftHalf ? "right" : "left");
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

/**
 * @param {{
 *   ballWindowBounds: { x: number; y: number; width: number; height: number };
 *   ballSize: number;
 *   expandExtra?: number;
 *   panelWidth?: number;
 *   panelGap?: number;
 *   panelMinHeight?: number;
 * }} opts
 * @returns {{ rect: { x: number; y: number; width: number; height: number }; layout: ReturnType<typeof computeDeskPetLayout> }}
 */
function computeQuickChatWindowPlacement(opts) {
  const {
    ballWindowBounds: wb,
    ballSize: sz,
    expandExtra = 0,
    panelWidth = 280,
    panelGap = 10,
    panelMinHeight = 260,
  } = opts;

  const ballLeft = wb.x + wb.width - sz;
  const ballTop = wb.y + wb.height - sz;
  const ballRight = ballLeft + sz;
  const ballBottom = ballTop + sz;
  const ballCx = (ballLeft + ballRight) / 2;
  const ballCy = (ballTop + ballBottom) / 2;

  let display;
  try {
    display = screen.getDisplayNearestPoint({ x: Math.round(ballCx), y: Math.round(ballCy) });
  } catch (_e) {
    display = screen.getPrimaryDisplay();
  }
  const wa = display.workArea || display.bounds;

  const ctx = {
    windowBounds: { x: wb.x, y: wb.y, width: wb.width, height: wb.height },
    workArea: wa,
    ballSize: sz,
    ballScreen: { left: ballLeft, top: ballTop, size: sz },
  };
  const layout = computeDeskPetLayout(ctx);

  const panelH = Math.max(panelMinHeight + expandExtra, sz);
  const pw = panelWidth;
  const g = panelGap;

  let x;
  let y;
  let w;
  let h;

  if (layout.kind === "column") {
    w = Math.max(pw, sz);
    h = panelH;
    x = layout.hAlign === "left" ? ballLeft : ballRight - w;
    if (layout.columnAnchor === "below-ball") {
      y = ballBottom + g;
    } else {
      y = ballTop - g - h;
    }
  } else {
    w = pw;
    h = panelH;
    x = layout.panelSide === "left" ? ballLeft - g - w : ballRight + g;
    y = layout.vAlign === "top" ? ballTop : ballBottom - h;
  }

  const rect = clampRectToWorkArea(x, y, w, h, wa);
  return { rect, layout };
}

module.exports = { computeDeskPetLayout, computeQuickChatWindowPlacement };

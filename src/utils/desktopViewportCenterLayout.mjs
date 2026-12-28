/**
 * Viewport-relative horizontal centering geometry for FlopsDesktop top bar (.app-top-bar)
 * and constrained settings body (.settings-main-inner).
 *
 * Design principles:
 * - Coordinates are always measured against the real window content area
 *   (document.documentElement.clientWidth) and real element boxes, never fixed
 *   screenshot-width special cases.
 * - When the window is wide enough, both the full top capsule (.tabs) outer box and
 *   constrained settings content (.settings-main-inner) center on viewportWidth / 2
 *   (deviation <= 1 CSS px), ignoring asymmetric platform titlebar controls and the
 *   left settings sidebar width.
 * - When width is tight, absolute centering relaxes continuously so controls never
 *   overlap the settings sidebar, macOS traffic lights, Windows caption buttons,
 *   or top-right widgets, and never clip horizontally.
 */

export const DEFAULT_TOP_BAR_EDGE_PADDING_PX = 12;
export const DEFAULT_TOP_BAR_COLUMN_GAP_PX = 8;
export const DEFAULT_TOP_BAR_CONTROL_GAP_PX = 8;
export const DEFAULT_WIN_CAPTION_CONTROLS_WIDTH_PX = 138;
export const DEFAULT_MAC_TRAFFIC_LIGHT_RIGHT_PT = 68;
export const DEFAULT_TAB_BUTTON_NATURAL_WIDTH_PX = 112;

function toFiniteNonNeg(value, fallback = 0) {
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? num : fallback;
}

function roundPx(value) {
  return Math.round(value * 100) / 100;
}

/**
 * Estimate macOS native traffic-light safe left inset in CSS px, accounting for
 * Chromium page zoom. Native traffic lights (x: 12, y: 12) remain fixed in OS
 * points (~68pt right edge) regardless of webContents zoomFactor.
 *
 * Cross-checking outerWidth/innerWidth against outerHeight/innerHeight avoids
 * misreading docked DevTools as a page zoom change.
 */
export function estimateMacTrafficLightSafeLeft({
  outerWidth,
  innerWidth,
  outerHeight,
  innerHeight,
  baseTrafficLightRightPt = DEFAULT_MAC_TRAFFIC_LIGHT_RIGHT_PT,
  gapPx = DEFAULT_TOP_BAR_CONTROL_GAP_PX,
} = {}) {
  let zoom = 1;
  const ow = Number(outerWidth);
  const iw = Number(innerWidth);
  const oh = Number(outerHeight);
  const ih = Number(innerHeight);
  if (
    Number.isFinite(ow) &&
    Number.isFinite(iw) &&
    iw > 0 &&
    Number.isFinite(oh) &&
    Number.isFinite(ih) &&
    ih > 0
  ) {
    const ratioW = ow / iw;
    const ratioH = oh / ih;
    if (
      ratioW >= 0.25 &&
      ratioW <= 4 &&
      ratioH >= 0.25 &&
      ratioH <= 4 &&
      Math.abs(ratioW - ratioH) < 0.08
    ) {
      zoom = ratioW;
    }
  }
  return Math.ceil(baseTrafficLightRightPt / zoom) + gapPx;
}

/**
 * Compute layout parameters for `.app-top-bar` given real container measurements.
 */
export function computeTopBarLayout({
  viewportWidth,
  capsuleNaturalWidth,
  endContentWidth = 0,
  platform = "other",
  captionControlsWidth = 0,
  macSafeLeft = DEFAULT_MAC_TRAFFIC_LIGHT_RIGHT_PT + DEFAULT_TOP_BAR_CONTROL_GAP_PX,
  edgePadding = DEFAULT_TOP_BAR_EDGE_PADDING_PX,
  columnGap = DEFAULT_TOP_BAR_COLUMN_GAP_PX,
  controlGap = DEFAULT_TOP_BAR_CONTROL_GAP_PX,
} = {}) {
  const W = toFiniteNonNeg(viewportWidth, 0);
  const capsuleW = toFiniteNonNeg(capsuleNaturalWidth, 0);
  const endW = toFiniteNonNeg(endContentWidth, 0);
  const edge = toFiniteNonNeg(edgePadding, DEFAULT_TOP_BAR_EDGE_PADDING_PX);
  const gap = toFiniteNonNeg(columnGap, DEFAULT_TOP_BAR_COLUMN_GAP_PX);
  const ctrlGap = toFiniteNonNeg(controlGap, DEFAULT_TOP_BAR_CONTROL_GAP_PX);

  const isWin = platform === "win32";
  const isMac = platform === "darwin";

  const safeLeftOverlay = isMac ? Math.max(edge, toFiniteNonNeg(macSafeLeft, 76)) : edge;
  const winControlsW =
    toFiniteNonNeg(captionControlsWidth, 0) > 0
      ? toFiniteNonNeg(captionControlsWidth, 0)
      : DEFAULT_WIN_CAPTION_CONTROLS_WIDTH_PX;
  const safeRightOverlay = isWin ? Math.max(edge, winControlsW + ctrlGap) : edge;

  const fullContentW = Math.max(0, W - 2 * edge);
  const compact = W > 0 && capsuleW > fullContentW;

  // On the overlaid titlebar row (3-column grid), the start/end tracks plus their
  // adjacent column-gaps reserve at least (edge + gap) on each side, or the platform
  // safe inset when larger.
  const startMinOverlay = Math.max(0, safeLeftOverlay - edge - gap);
  const endMinOverlayNoWidgets = Math.max(0, safeRightOverlay - edge - gap);
  const row1MaxCapsuleOverlay = Math.max(
    0,
    W - 2 * edge - 2 * gap - startMinOverlay - endMinOverlayNoWidgets,
  );

  const belowControls =
    compact || ((isWin || isMac) && W > 0 && capsuleW > row1MaxCapsuleOverlay);

  let singleColumn = false;
  let widgetsWrapped = false;
  let startMinPx = 0;
  let endMinPx = 0;
  let endPadRightPx = 0;

  if (belowControls) {
    // Below native/frameless caption controls: full width [edge, W - edge] is free.
    if (compact) {
      singleColumn = true;
      widgetsWrapped = endW > 0;
    } else if (endW > 0) {
      const neededWithWidgets = capsuleW + 2 * edge + 2 * gap + endW;
      if (neededWithWidgets <= W) {
        singleColumn = false;
        widgetsWrapped = false;
        startMinPx = 0;
        endMinPx = endW;
      } else {
        singleColumn = true;
        widgetsWrapped = true;
      }
    } else {
      // No widgets; use single-column if 2*gap wouldn't leave room for the 3-col grid.
      singleColumn = capsuleW > Math.max(0, W - 2 * edge - 2 * gap);
      widgetsWrapped = false;
    }
  } else {
    // Overlaid on titlebar row.
    startMinPx = startMinOverlay;
    const winPadRight = isWin ? Math.max(0, safeRightOverlay - edge) : 0;
    if (endW > 0) {
      const endMinWithWidgets = Math.max(endMinOverlayNoWidgets, endW + winPadRight);
      const neededWithWidgets =
        capsuleW + 2 * edge + 2 * gap + startMinPx + endMinWithWidgets;
      if (neededWithWidgets <= W) {
        widgetsWrapped = false;
        endPadRightPx = winPadRight;
        endMinPx = endMinWithWidgets;
      } else {
        widgetsWrapped = true;
        endPadRightPx = 0;
        endMinPx = endMinOverlayNoWidgets;
      }
    } else {
      widgetsWrapped = false;
      endPadRightPx = 0;
      endMinPx = endMinOverlayNoWidgets;
    }
  }

  // Analytical resulting capsule box (matches CSS Grid sizing algorithm exactly).
  let capsuleLeft = edge;
  let renderedCapsuleW = Math.min(capsuleW, fullContentW);
  if (!singleColumn && W > 0) {
    renderedCapsuleW = capsuleW;
    const leftover = Math.max(0, W - 2 * edge - 2 * gap - renderedCapsuleW);
    const half = leftover / 2;
    let col1;
    if (startMinPx <= half && endMinPx <= half) {
      col1 = half;
    } else if (startMinPx > half) {
      col1 = startMinPx;
    } else {
      col1 = Math.max(startMinPx, leftover - endMinPx);
    }
    capsuleLeft = edge + col1 + gap;
  } else if (W > 0) {
    capsuleLeft = (W - renderedCapsuleW) / 2;
  }

  const capsuleRight = capsuleLeft + renderedCapsuleW;
  const capsuleCenter = (capsuleLeft + capsuleRight) / 2;
  const viewportCenter = W / 2;
  const centerOffset = capsuleCenter - viewportCenter;

  return {
    belowControls,
    compact,
    singleColumn,
    widgetsWrapped,
    startMinPx: roundPx(startMinPx),
    endMinPx: roundPx(endMinPx),
    endPadRightPx: roundPx(endPadRightPx),
    safeLeftPx: belowControls ? edge : roundPx(safeLeftOverlay),
    safeRightPx: belowControls ? edge : roundPx(safeRightOverlay),
    capsuleLeft: roundPx(capsuleLeft),
    capsuleRight: roundPx(capsuleRight),
    capsuleCenter: roundPx(capsuleCenter),
    viewportCenter: roundPx(viewportCenter),
    centerOffset: roundPx(centerOffset),
    isCentered: Math.abs(centerOffset) <= 1,
  };
}

/**
 * Compute horizontal margin-left for `.settings-main-inner` inside `.settings-main`
 * so constrained settings pages align their center with `viewportWidth / 2` when
 * space permits, and smoothly clamp against the left sidebar padding when narrow.
 */
export function computeSettingsBodyLayout({
  viewportWidth,
  mainLeft,
  mainClientWidth,
  padLeft = 0,
  padRight = 0,
  maxWidth = null,
} = {}) {
  const W = toFiniteNonNeg(viewportWidth, 0);
  const mLeft = Number.isFinite(Number(mainLeft)) ? Number(mainLeft) : 0;
  const mClientW = toFiniteNonNeg(mainClientWidth, 0);
  const pLeft = toFiniteNonNeg(padLeft, 0);
  const pRight = toFiniteNonNeg(padRight, 0);

  const maxW = Number(maxWidth);
  if (!Number.isFinite(maxW) || maxW <= 0) {
    return {
      constrained: false,
      marginLeftPx: 0,
      innerWidth: roundPx(Math.max(0, mClientW - pLeft - pRight)),
      innerLeft: roundPx(mLeft + pLeft),
      innerRight: roundPx(mLeft + Math.max(pLeft, mClientW - pRight)),
      innerCenter: roundPx(mLeft + pLeft + Math.max(0, mClientW - pLeft - pRight) / 2),
      viewportCenter: roundPx(W / 2),
      centerOffset: 0,
      isCentered: false,
    };
  }

  const availWidth = Math.max(0, mClientW - pLeft - pRight);
  const innerWidth = Math.min(maxW, availWidth);
  const mainContentLeft = mLeft + pLeft;
  const maxInnerLeft = mainContentLeft + Math.max(0, availWidth - innerWidth);
  const viewportCenter = W / 2;
  const idealLeft = viewportCenter - innerWidth / 2;
  const clampedLeft = Math.min(Math.max(idealLeft, mainContentLeft), maxInnerLeft);
  const marginLeftPx = Math.max(0, clampedLeft - mainContentLeft);
  const innerLeft = mainContentLeft + marginLeftPx;
  const innerRight = innerLeft + innerWidth;
  const innerCenter = (innerLeft + innerRight) / 2;
  const centerOffset = innerCenter - viewportCenter;

  return {
    constrained: true,
    marginLeftPx: roundPx(marginLeftPx),
    innerWidth: roundPx(innerWidth),
    innerLeft: roundPx(innerLeft),
    innerRight: roundPx(innerRight),
    innerCenter: roundPx(innerCenter),
    viewportCenter: roundPx(viewportCenter),
    centerOffset: roundPx(centerOffset),
    isCentered: Math.abs(centerOffset) <= 1,
  };
}

/**
 * Measure the unconstrained natural outer width of the top capsule (`.tabs`) inside
 * `.app-top-bar__center`. Invariant to `data-top-bar-compact="true"` so compact
 * mode cannot trigger ResizeObserver oscillation.
 */
export function measureTopBarNaturalCapsuleWidth(centerEl) {
  if (!centerEl || typeof window === "undefined") return 0;
  const tabsEl =
    centerEl.querySelector(":scope > .main-mode-bar > .tabs") ||
    centerEl.querySelector(":scope > .tabs") ||
    centerEl.firstElementChild;
  if (!tabsEl) return 0;

  const topBarEl = centerEl.closest?.(".app-top-bar");
  const isCompact = topBarEl?.dataset?.topBarCompact === "true";

  // When not compact, scrollWidth / bounding rect directly gives the true rendered outer box.
  if (!isCompact) {
    const rectW = tabsEl.getBoundingClientRect?.().width || 0;
    const scrollW = tabsEl.scrollWidth || 0;
    return Math.max(rectW, scrollW);
  }

  // When compact is active, sum non-compact child widths so we know accurately when
  // the window has widened enough to exit compact mode.
  const style = window.getComputedStyle(tabsEl);
  const padL = parseFloat(style.paddingLeft) || 0;
  const padR = parseFloat(style.paddingRight) || 0;
  const borderL = parseFloat(style.borderLeftWidth) || 0;
  const borderR = parseFloat(style.borderRightWidth) || 0;
  const isProject = tabsEl.classList.contains("tabs--project");
  // Restore non-compact gap (6px for main .tabs, 8px for .tabs--project)
  const gap = isProject ? 8 : 6;
  const children = Array.from(tabsEl.children);
  let sum = padL + padR + borderL + borderR;
  let visibleCount = 0;
  for (const child of children) {
    const cs = window.getComputedStyle(child);
    if (cs.display === "none") continue;
    visibleCount += 1;
    if (child.classList.contains("tab-button")) {
      sum += Math.max(DEFAULT_TAB_BUTTON_NATURAL_WIDTH_PX, child.scrollWidth || 0);
    } else if (child.classList.contains("project-nav-tabs")) {
      const subBtns = Array.from(child.children);
      let subSum = 0;
      for (const btn of subBtns) {
        subSum += Math.max(DEFAULT_TAB_BUTTON_NATURAL_WIDTH_PX, btn.scrollWidth || 0);
      }
      if (subBtns.length > 1) subSum += (subBtns.length - 1) * 6;
      sum += Math.max(subSum, child.scrollWidth || 0);
    } else {
      const r = child.getBoundingClientRect?.().width || 0;
      sum += Math.max(r, child.scrollWidth || 0);
    }
  }
  if (visibleCount > 1) {
    sum += (visibleCount - 1) * gap;
  }
  return sum;
}

/**
 * Measure the natural content width of `.app-top-bar__end` (TopBarWidgets).
 * Returns 0 when no top-right widgets are mounted.
 */
export function measureTopBarEndContentWidth(endEl) {
  if (!endEl || typeof window === "undefined") return 0;
  const widgetsEl = endEl.firstElementChild;
  if (!widgetsEl) return 0;
  const style = window.getComputedStyle(widgetsEl);
  if (style.display === "none" || style.visibility === "hidden") return 0;
  const rectW = widgetsEl.getBoundingClientRect?.().width || 0;
  const scrollW = widgetsEl.scrollWidth || 0;
  return Math.max(rectW, scrollW);
}

function setAttrIfChanged(el, name, value) {
  if (value == null || value === false) {
    if (el.hasAttribute(name)) el.removeAttribute(name);
  } else {
    const str = String(value);
    if (el.getAttribute(name) !== str) el.setAttribute(name, str);
  }
}

function setPropIfChanged(el, name, value) {
  if (value == null) {
    if (el.style.getPropertyValue(name) !== "") el.style.removeProperty(name);
  } else if (el.style.getPropertyValue(name) !== value) {
    el.style.setProperty(name, value);
  }
}

export function applyTopBarLayoutToElement(topBarEl, layout) {
  if (!topBarEl || !layout) return;
  setAttrIfChanged(topBarEl, "data-top-bar-managed", "true");
  setAttrIfChanged(topBarEl, "data-top-bar-below-controls", layout.belowControls ? "true" : null);
  setAttrIfChanged(topBarEl, "data-top-bar-compact", layout.compact ? "true" : null);
  setAttrIfChanged(topBarEl, "data-top-bar-single-column", layout.singleColumn ? "true" : null);
  setAttrIfChanged(topBarEl, "data-top-bar-widgets-wrapped", layout.widgetsWrapped ? "true" : null);
  setPropIfChanged(topBarEl, "--app-top-bar-start-min", `${layout.startMinPx}px`);
  setPropIfChanged(topBarEl, "--app-top-bar-end-min", `${layout.endMinPx}px`);
  setPropIfChanged(topBarEl, "--app-top-bar-end-pad-right", `${layout.endPadRightPx}px`);
}

export function applySettingsBodyLayoutToElement(mainEl, layout) {
  if (!mainEl || !layout) return;
  if (!layout.constrained) {
    setAttrIfChanged(mainEl, "data-settings-viewport-center", "full");
    setPropIfChanged(mainEl, "--settings-main-inner-margin-left", "0px");
    setPropIfChanged(mainEl, "--settings-main-inner-margin-right", "0px");
    return;
  }
  setAttrIfChanged(mainEl, "data-settings-viewport-center", "constrained");
  setPropIfChanged(mainEl, "--settings-main-inner-margin-left", `${layout.marginLeftPx}px`);
  setPropIfChanged(mainEl, "--settings-main-inner-margin-right", "0px");
}

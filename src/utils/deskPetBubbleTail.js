/**
 * 小圆角（6px）朝向桌宠球：行布局看 panelSide/vAlign，列布局看 columnAnchor/hAlign。
 * @param {{ kind: string; hAlign?: string; vAlign?: string; panelSide?: string; columnAnchor?: string } | null} layout
 * @returns {'tl' | 'tr' | 'bl' | 'br'}
 */
export function bubbleTailFromLayout(layout) {
  if (!layout || !layout.kind) return "bl";
  if (layout.kind === "row") {
    const ballOnRight = layout.panelSide === "left";
    const upper = layout.vAlign === "top";
    if (ballOnRight) {
      return upper ? "tr" : "br";
    }
    return upper ? "tl" : "bl";
  }
  if (layout.kind === "column") {
    const anchor = layout.columnAnchor || "above-ball";
    if (anchor === "below-ball") {
      return layout.hAlign === "left" ? "tl" : "tr";
    }
    return layout.hAlign === "left" ? "bl" : "br";
  }
  return "bl";
}

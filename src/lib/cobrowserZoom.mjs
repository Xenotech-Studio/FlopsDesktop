/** 显示比例档位（page zoom）。<1 = 缩小 → 网页按更宽视口重排、窄面板里看到更多内容。
 *  与主进程 settings.normalizeCobrowserZoom 的 [0.25,1.5] clamp 相容。 */
export const ZOOM_LADDER = [0.5, 0.67, 0.75, 0.8, 0.9, 1.0, 1.1, 1.25];
export const ZOOM_DEFAULT = 1.0;
/** 找到 ladder 里最接近 z 的下标（用于 −/+ 步进定位起点）。 */
export function nearestZoomIndex(z) {
  let best = 0;
  let bestD = Infinity;
  for (let i = 0; i < ZOOM_LADDER.length; i += 1) {
    const d = Math.abs(ZOOM_LADDER[i] - z);
    if (d < bestD) {
      bestD = d;
      best = i;
    }
  }
  return best;
}
export function nextZoom(z, direction) {
  const dir = direction === "in" ? 1 : direction === "out" ? -1 : direction;
  if (dir !== 1 && dir !== -1) return z;
  const idx = nearestZoomIndex(z);
  return ZOOM_LADDER[Math.min(ZOOM_LADDER.length - 1, Math.max(0, idx + dir))];
}

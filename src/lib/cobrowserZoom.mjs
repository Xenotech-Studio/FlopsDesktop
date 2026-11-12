import zoomPolicy from '../../main/cobrowserZoom.js';

// 同一策略同时供主进程持久化、外壳与独立菜单使用。
export const { ZOOM_LADDER, ZOOM_MIN, ZOOM_MAX, ZOOM_DEFAULT, normalizeZoom } = zoomPolicy;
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

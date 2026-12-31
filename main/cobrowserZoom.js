// Page zoom policy shared by main-process settings and both browser menus.
// Keep the legacy persisted lower bound; interactive stepping starts at 50%.
const ZOOM_MIN = 0.25;
const ZOOM_MAX = 1.5;
const ZOOM_DEFAULT = 1.0;
const ZOOM_LADDER = Object.freeze([0.5, 0.67, 0.75, 0.8, 0.9, ZOOM_DEFAULT, 1.1, 1.25, ZOOM_MAX]);

function normalizeZoom(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return ZOOM_DEFAULT;
  return Math.round(Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, n)) * 100) / 100;
}

function nextZoom(current, direction) {
  const c = normalizeZoom(current);
  const eps = 1e-6;
  if (direction > 0) {
    const higher = ZOOM_LADDER.find((z) => z > c + eps);
    return higher !== undefined ? higher : ZOOM_LADDER[ZOOM_LADDER.length - 1];
  }
  for (let i = ZOOM_LADDER.length - 1; i >= 0; i -= 1) {
    if (ZOOM_LADDER[i] < c - eps) return ZOOM_LADDER[i];
  }
  return ZOOM_LADDER[0];
}

module.exports = { ZOOM_MIN, ZOOM_MAX, ZOOM_DEFAULT, ZOOM_LADDER, normalizeZoom, nextZoom };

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

module.exports = { ZOOM_MIN, ZOOM_MAX, ZOOM_DEFAULT, ZOOM_LADDER, normalizeZoom };

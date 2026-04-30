/** 与 FlopsWeb Chat.jsx 一致：composer mention 截断与行号后缀（FlowDoc 引用） */

export const MENTION_TITLE_MAX_VISUAL_WIDTH = 16;

export function truncateMentionTitle(title, maxVisualWidth = MENTION_TITLE_MAX_VISUAL_WIDTH) {
  const s = String(title || "").trim();
  if (!s) return s;
  let width = 0;
  let endIdx = s.length;
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    const isCjk =
      (code >= 0x2e80 && code <= 0x9fff) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef) ||
      (code >= 0xac00 && code <= 0xd7a3);
    const w = isCjk ? 2 : 1;
    if (width + w > maxVisualWidth) {
      endIdx = i;
      break;
    }
    width += w;
  }
  return endIdx < s.length ? `${s.slice(0, endIdx)}…` : s;
}

export function formatMentionLineRange(lineStart, lineEnd) {
  const a = Number.isInteger(lineStart) && lineStart > 0 ? lineStart : null;
  const b = Number.isInteger(lineEnd) && lineEnd > 0 ? lineEnd : null;
  if (a == null && b == null) return "";
  if (a != null && b != null && a !== b) return `(${a}-${b})`;
  return `(${a ?? b})`;
}

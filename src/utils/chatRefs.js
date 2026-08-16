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

/**
 * 一条 flops_refs 记录 → chip 展示字段。历史气泡里的 inline pill（UserMessageContent）与
 * 待发队列条目里的紧凑 chip 共用，保证两处图标/标签/副标口径一致。
 *
 * label 优先取 mention_text 去掉 @（已含截短标题 + 行号），fallback 到完整 title。
 */
export function describeRefChip(refData) {
  const kind = String(refData?.kind || "");
  const fullTitle = String(refData?.title || "(未命名)");
  const mentionText = String(refData?.mention_text || "");
  const label = (mentionText.replace(/^@/, "") || fullTitle).trim() || fullTitle;
  const charCount = typeof refData?.char_count === "number" ? refData.char_count : 0;
  const isPointer = !(typeof refData?.content_md === "string" && refData.content_md.length > 0);
  const subtitle = isPointer ? "按需阅读" : `${charCount.toLocaleString()} 字`;
  const icon =
    kind === "local_dir"
      ? "📂"
      : kind.startsWith("local_file")
        ? "📁"
        : kind.startsWith("browser_tab")
          ? "🌐" // 引用的是「我这个标签页的当前状态」，不是一个地址 —— 故意与 url_full 的 🔗 区分
          : kind === "url_full"
            ? "🔗"
            : "📄";
  return { kind, fullTitle, mentionText, label, subtitle, isPointer, icon };
}

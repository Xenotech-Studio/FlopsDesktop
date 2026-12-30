/**
 * Lightweight main-renderer bridge for CoBrowser webpage -> conversation APIs
 * (selection-quote ref builder & per-conversation showDocument host registry).
 *
 * Keeps `conversationId` scoping strictly explicit so aux-window requests
 * always route to the webpage's original `ownerConversationId` without
 * cross-contaminating whichever conversation happens to be active in main.
 */

const showDocHostsByConv = new Map();

function cleanConvKey(cid) {
  return String(cid == null ? "" : cid).trim();
}

export function registerCobrowserShowDocHost(conversationId, host) {
  const key = cleanConvKey(conversationId);
  if (!key || !host) return () => {};
  showDocHostsByConv.set(key, host);
  return () => {
    if (showDocHostsByConv.get(key) === host) {
      showDocHostsByConv.delete(key);
    }
  };
}

export function getCobrowserShowDocHost(conversationId) {
  const key = cleanConvKey(conversationId);
  if (!key) return null;
  return showDocHostsByConv.get(key) || null;
}

export function buildSelectionQuoteRef(payload, formatTitle = (s) => s) {
  if (!payload || typeof payload !== "object") return null;
  const wid = String(payload.window_id || "").trim();
  const exact = String(payload.exact || "").trim();
  if (!wid || !exact) return null;
  const a = payload.anchors && typeof payload.anchors === "object" ? payload.anchors : {};
  const capturedAt = Number(payload.captured_at) || Math.floor(Date.now() / 1000);
  const pageTitle = String(payload.title || "").trim();
  const snippet = exact.replace(/\s+/g, " ").trim();
  const title = snippet.length > 40 ? `${snippet.slice(0, 40)}…` : snippet || pageTitle || "网页选区";
  return {
    key: `browser_tab_selection:${wid}:${capturedAt}`,
    kind: "browser_tab_selection",
    title,
    mention_text: `@${formatTitle(title)}`,
    content_md: exact,
    char_count: exact.length,
    captured_at: capturedAt,
    source: {
      window_id: wid,
      executor_id: String(payload.executor_id || ""),
      url: String(payload.url || ""),
      title: pageTitle,
      captured_at: capturedAt,
      text_quote: {
        exact,
        prefix: String(a.prefix || ""),
        suffix: String(a.suffix || ""),
      },
      selector: String(a.selector || ""),
      text_position:
        a.text_position && typeof a.text_position === "object"
          ? { start: Number(a.text_position.start) || 0, end: Number(a.text_position.end) || 0 }
          : null,
      scroll_ratio: Number(a.scroll_ratio) || 0,
    },
  };
}

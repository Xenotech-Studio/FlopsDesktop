// Shared by the editor and main-process command boundary. No privileged APIs.
function normalizeBookmarkUrl(value) {
  if (typeof value !== "string") return "";
  const text = value.trim();
  if (!/^https?:\/\//i.test(text) || text.length > 4096 || /[\s\u0000-\u001f\u007f]/.test(text) || /%(?![\da-f]{2})/i.test(text)) return "";
  try {
    const url = new URL(text);
    return url.hostname && !url.username && !url.password ? url.href : "";
  } catch (_) { return ""; }
}
module.exports = { normalizeBookmarkUrl };

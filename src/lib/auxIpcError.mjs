const MISSING_IPC_HANDLER_RE = /No handler registered for ['"]([^'"]+)['"]/i;
const ELECTRON_INVOKE_PREFIX_RE = /^Error invoking remote method ['"][^'"]+['"]:\s*/i;

/**
 * Returns true ONLY when `err` is Electron's explicit missing-IPC-handler error
 * (e.g. mixed-version dev where renderer/preload is newer than the running main process).
 * Never matches ordinary runtime exceptions, IPC serialization errors, or `{ ok: false }` payloads.
 */
export function isMissingIpcHandlerError(err, channelPrefix = "") {
  const raw = String(err?.message ?? err ?? "");
  const match = MISSING_IPC_HANDLER_RE.exec(raw);
  if (!match) return false;
  if (!channelPrefix) return true;
  return String(match[1] || "").startsWith(channelPrefix);
}

/**
 * Extracts a concise human-readable error message from an IPC rejection,
 * stripping Electron's redundant "Error invoking remote method '...':" wrapper.
 */
export function formatIpcErrorDetail(err) {
  let raw = String(err?.message ?? err ?? "").trim();
  raw = raw.replace(ELECTRON_INVOKE_PREFIX_RE, "").trim();
  if (/^Error:\s*/i.test(raw)) raw = raw.replace(/^Error:\s*/i, "").trim();
  return raw;
}

/**
 * Classifies an aux-window IPC rejection into either:
 *  - `{ isOldMain: true, message: oldMainMessage }` ONLY for an explicit missing IPC handler
 *  - `{ isOldMain: false, message, detail }` for any genuine runtime failure
 */
export function describeAuxIpcError(
  err,
  { fallbackMessage = "操作失败", oldMainMessage = "", channelPrefix = "aux:" } = {},
) {
  if (isMissingIpcHandlerError(err, channelPrefix)) {
    return {
      isOldMain: true,
      detail: formatIpcErrorDetail(err),
      message: oldMainMessage || fallbackMessage,
    };
  }
  const detail = formatIpcErrorDetail(err);
  return {
    isOldMain: false,
    detail,
    message: detail ? `${fallbackMessage}：${detail}` : fallbackMessage,
  };
}

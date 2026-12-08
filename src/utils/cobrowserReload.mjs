/**
 * Refresh the page on the device currently presented by CoBrowser.
 *
 * A local refresh deliberately uses the trusted renderer IPC.  Remote devices
 * keep using the server relay; keeping this exception here prevents a click
 * from reaching both transports and refreshing twice.
 */
export function dispatchCobrowserReload({
  browser,
  conversationId,
  localDeviceId,
  targetDeviceId,
  relay,
  hard = false,
}) {
  const args = { action: "reload", wait: false, ...(hard ? { ignore_cache: true } : {}) };
  if (targetDeviceId && targetDeviceId === localDeviceId) {
    if (typeof browser?.command !== "function") {
      return Promise.resolve({ ok: false, error: "local_browser_unavailable" });
    }
    return browser.command("navigate", args, conversationId);
  }
  return relay("navigate", args);
}

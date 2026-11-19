function runtimePlatform() {
  const exposed = globalThis.window?.flopsCore?.platform;
  if (exposed) return exposed;
  const navigatorPlatform = globalThis.navigator?.platform || "";
  if (/Mac/i.test(navigatorPlatform)) return "darwin";
  if (/Win/i.test(navigatorPlatform)) return "win32";
  return "linux";
}

function isImeEvent(event) {
  const native = event?.nativeEvent || event;
  return !!(
    event?.isComposing ||
    native?.isComposing ||
    event?.keyCode === 229 ||
    native?.keyCode === 229 ||
    event?.key === "Process" ||
    native?.key === "Process"
  );
}

/** Returns "trigger", "consume" for held-key repeats, or null. */
export function composerInterjectionKeyAction(event, platform = runtimePlatform()) {
  if (!event || event.defaultPrevented || event.key !== "Enter" || event.shiftKey || isImeEvent(event)) {
    return null;
  }
  const matches = platform === "win32"
    ? event.altKey && !event.metaKey && !event.ctrlKey
    : (event.metaKey || event.ctrlKey);
  if (!matches) return null;
  return event.repeat ? "consume" : "trigger";
}

/**
 * Desktop release realtime event adapter aligned with FlopsServer's
 * `/api/conversations/inbox/stream` `desktop_release_latest` contract.
 *
 * Server contract:
 * - Client declares exact desktop platform on `/api/conversations/inbox/stream`
 *   via query `desktop_platform` or header `X-Flops-Desktop-Platform`
 *   (strictly one of `win32` | `darwin-arm64` | `darwin-x64`).
 * - Both initial connect and official release publish emit an independent event:
 *   {
 *     "type": "desktop_release_latest",
 *     "platform": "darwin-arm64",
 *     "version": "0.6.2",
 *     "channel": "stable",
 *     "release_date": "2026-12-28T02:00:00Z",
 *     "reason": "connect_snapshot" | "release_published"
 *   }
 *
 * Security invariants:
 * - Strictly accepts ONLY `type === "desktop_release_latest"`, `channel === "stable"`,
 *   exact matching platform (`win32` | `darwin-arm64` | `darwin-x64`), strict official
 *   semver (`^\d+\.\d+\.\d+$`), and valid `reason` (`connect_snapshot` | `release_published`).
 * - NEVER reads or forwards any URL field from the event; actual update downloads
 *   proceed exclusively through `electron-updater`'s trusted feed.
 */

export const SUPPORTED_DESKTOP_PLATFORMS = Object.freeze({
  WIN32: "win32",
  DARWIN_ARM64: "darwin-arm64",
  DARWIN_X64: "darwin-x64",
});

export const VALID_DESKTOP_PLATFORMS = Object.freeze([
  SUPPORTED_DESKTOP_PLATFORMS.WIN32,
  SUPPORTED_DESKTOP_PLATFORMS.DARWIN_ARM64,
  SUPPORTED_DESKTOP_PLATFORMS.DARWIN_X64,
]);

export const VALID_RELEASE_REASONS = Object.freeze([
  "connect_snapshot",
  "release_published",
]);

export const DESKTOP_RELEASE_REALTIME_CONTRACT = Object.freeze({
  transport: "/core/chat/inbox/stream -> /api/conversations/inbox/stream (SSE)",
  platformQueryParam: "desktop_platform",
  platformHeader: "X-Flops-Desktop-Platform",
  eventType: "desktop_release_latest",
  requiredChannel: "stable",
  validReasons: VALID_RELEASE_REASONS,
  supportedPlatforms: VALID_DESKTOP_PLATFORMS,
});

/**
 * Validate strict official semver (`x.y.z`, no leading zeroes on numeric segments,
 * matching FlopsServer & `electron-updater`'s SemVer 2.0.0 parser). Prereleases,
 * build metadata, leading `v`, leading zeroes, and malformed strings fail closed.
 */
export function normalizeOfficialReleaseVersion(raw) {
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  const match = /^((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$/.exec(text);
  return match ? match[1] : null;
}

/**
 * Strictly validate an explicit desktop platform identifier against
 * `win32` | `darwin-arm64` | `darwin-x64`. Rejects legacy `darwin`, `linux`, etc.
 */
export function normalizeClientPlatformKey(raw) {
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  return VALID_DESKTOP_PLATFORMS.includes(text) ? text : null;
}

/**
 * Resolve this Electron process's canonical desktop release platform key.
 * Returns `null` on unsupported platforms (e.g. Linux) so non-desktop / unsupported
 * hosts omit desktop platform declaration and ignore release events fail-closed.
 */
export function resolveClientReleasePlatform(platform, arch) {
  if (platform === "win32") {
    return arch === "arm64" || arch === "x64" || arch === "ia32"
      ? SUPPORTED_DESKTOP_PLATFORMS.WIN32
      : null;
  }
  if (platform === "darwin") {
    return arch === "arm64"
      ? SUPPORTED_DESKTOP_PLATFORMS.DARWIN_ARM64
      : SUPPORTED_DESKTOP_PLATFORMS.DARWIN_X64;
  }
  return null;
}

/**
 * Parse an incoming inbox SSE event into a canonical `DesktopReleaseSignal` for the
 * current client platform, or return `null` if unrelated / non-stable / wrong platform /
 * invalid version / invalid reason.
 *
 * Only whitelisted fields are copied; any URL fields present on the event are ignored.
 *
 * @param {object} event
 * @param {{ platformKey: string | null, connectionId?: number | null }} context
 */
export function extractDesktopReleaseSignal(event, { platformKey, connectionId = null } = {}) {
  const expectedPlatform = normalizeClientPlatformKey(platformKey);
  if (!event || typeof event !== "object" || !expectedPlatform) return null;

  if (event.type !== DESKTOP_RELEASE_REALTIME_CONTRACT.eventType) return null;
  if (event.channel !== DESKTOP_RELEASE_REALTIME_CONTRACT.requiredChannel) return null;

  const eventPlatform = normalizeClientPlatformKey(event.platform);
  if (!eventPlatform || eventPlatform !== expectedPlatform) return null;

  const version = normalizeOfficialReleaseVersion(event.version);
  if (!version) return null;

  const reason = typeof event.reason === "string" ? event.reason.trim() : "";
  if (!VALID_RELEASE_REASONS.includes(reason)) return null;

  const releaseDate =
    typeof event.release_date === "string" && event.release_date.trim()
      ? event.release_date.trim()
      : null;

  const normalizedConnectionId =
    typeof connectionId === "number" && Number.isFinite(connectionId) ? connectionId : null;

  return {
    type: DESKTOP_RELEASE_REALTIME_CONTRACT.eventType,
    channel: DESKTOP_RELEASE_REALTIME_CONTRACT.requiredChannel,
    reason,
    platform: eventPlatform,
    version,
    releaseDate,
    connectionId: normalizedConnectionId,
  };
}

/**
 * Create a renderer-side bridge that declares the client's exact desktop platform
 * and forwards validated `desktop_release_latest` signals from the existing inbox
 * SSE loop into the main-process `desktopUpdater` via `coreApi.reportServerRelease`.
 */
export function createDesktopUpdateRealtimeBridge({
  coreApi,
  platform = coreApi?.platform,
  arch = coreApi?.arch,
  extractSignal = extractDesktopReleaseSignal,
} = {}) {
  const platformKey = resolveClientReleasePlatform(platform, arch);

  function handleInboxEvent(event, meta = {}) {
    if (!platformKey || !coreApi || typeof coreApi.reportServerRelease !== "function") {
      return null;
    }
    const signal = extractSignal(event, {
      platformKey,
      connectionId: meta?.connectionId ?? null,
    });
    if (!signal) return null;
    return Promise.resolve(coreApi.reportServerRelease(signal)).catch(() => ({
      ok: false,
      accepted: false,
      reason: "ipc_error",
    }));
  }

  return {
    platformKey,
    handleInboxEvent,
  };
}

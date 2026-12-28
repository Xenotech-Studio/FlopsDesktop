/**
 * Desktop release realtime event adapter (client-side integration boundary).
 *
 * IMPORTANT: The FlopsServer realtime release event envelope is being finalized
 * in an isolated server workspace. This module isolates all schema parsing to
 * ONE file so confirming/adjusting the server envelope is a single-file change,
 * without touching updater mechanics or UI components.
 *
 * Security invariant:
 * - Only official semver (`x.y.z`) and canonical platform key are extracted.
 * - No download URLs or binary metadata from realtime events are ever forwarded;
 *   actual update downloads always go through `electron-updater`'s trusted feed.
 */

export const SUPPORTED_DESKTOP_PLATFORMS = Object.freeze({
  WIN32: "win32",
  DARWIN_ARM64: "darwin-arm64",
  DARWIN_X64: "darwin-x64",
});

/**
 * Provisional event names/fields expected on the existing inbox SSE channel
 * (`/core/chat/inbox/stream` <- `/api/conversations/inbox/stream`).
 * Update ONLY this contract + `extractDesktopReleaseSignal` once FlopsServer
 * confirms its final schema.
 */
export const DESKTOP_RELEASE_REALTIME_CONTRACT = Object.freeze({
  transport: "/core/chat/inbox/stream -> /api/conversations/inbox/stream (SSE)",
  snapshotEventType: "inbox_snapshot",
  provisionalPublishEventTypes: Object.freeze([
    "desktop_release_published",
    "desktop_release",
    "desktop_update_available",
  ]),
  supportedPlatforms: Object.freeze(["win32", "darwin-arm64", "darwin-x64"]),
  canonicalSignalShape: Object.freeze({
    kind: '"snapshot" | "release_published"',
    platform: '"win32" | "darwin-arm64" | "darwin-x64"',
    version: '"x.y.z" (official release semver only)',
    publishedAt: "string | null",
    sourceEventType: "string",
    connectionId: "number | null",
  }),
});

export function normalizeOfficialReleaseVersion(raw) {
  if (typeof raw !== "string" && typeof raw !== "number") return null;
  const text = String(raw).trim();
  const match = /^v?(\d+\.\d+\.\d+)$/.exec(text);
  return match ? match[1] : null;
}

export function normalizeClientPlatformKey(raw) {
  const text = String(raw || "").trim().toLowerCase();
  if (!text) return null;
  if (text === "darwin") return SUPPORTED_DESKTOP_PLATFORMS.DARWIN_ARM64;
  if (
    text === SUPPORTED_DESKTOP_PLATFORMS.WIN32 ||
    text === SUPPORTED_DESKTOP_PLATFORMS.DARWIN_ARM64 ||
    text === SUPPORTED_DESKTOP_PLATFORMS.DARWIN_X64
  ) {
    return text;
  }
  return null;
}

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

function readReleaseEntryForPlatform(candidate, platformKey) {
  if (!candidate || !platformKey) return null;

  // Case 1: Single release object `{ platform, version, published_at? }`
  if (typeof candidate === "object" && !Array.isArray(candidate)) {
    const explicitPlatform = normalizeClientPlatformKey(candidate.platform);
    if (explicitPlatform) {
      if (explicitPlatform !== platformKey) return null;
      const version = normalizeOfficialReleaseVersion(
        candidate.version ?? candidate.latest_version ?? candidate.latestVersion,
      );
      if (!version) return null;
      return {
        platform: platformKey,
        version,
        publishedAt:
          typeof candidate.published_at === "string"
            ? candidate.published_at
            : typeof candidate.publishedAt === "string"
              ? candidate.publishedAt
              : null,
      };
    }

    // Case 2: Map keyed by platform `{ "darwin-arm64": "0.6.2" | { version: "0.6.2", ... }, ... }`
    for (const [key, value] of Object.entries(candidate)) {
      if (normalizeClientPlatformKey(key) !== platformKey) continue;
      if (typeof value === "string" || typeof value === "number") {
        const version = normalizeOfficialReleaseVersion(value);
        return version ? { platform: platformKey, version, publishedAt: null } : null;
      }
      if (value && typeof value === "object" && !Array.isArray(value)) {
        const version = normalizeOfficialReleaseVersion(
          value.version ?? value.latest_version ?? value.latestVersion,
        );
        if (!version) return null;
        return {
          platform: platformKey,
          version,
          publishedAt:
            typeof value.published_at === "string"
              ? value.published_at
              : typeof value.publishedAt === "string"
                ? value.publishedAt
                : null,
        };
      }
    }
  }

  // Case 3: Array of per-platform release objects `[{ platform, version, ... }, ...]`
  if (Array.isArray(candidate)) {
    for (const item of candidate) {
      const matched = readReleaseEntryForPlatform(item, platformKey);
      if (matched) return matched;
    }
  }

  return null;
}

/**
 * Parse an incoming realtime inbox SSE event into a canonical `DesktopReleaseSignal`
 * for the current client platform, or return `null` if unrelated / wrong platform /
 * invalid version.
 *
 * @param {object} event
 * @param {{ platformKey: string | null, connectionId?: number | null }} context
 */
export function extractDesktopReleaseSignal(event, { platformKey, connectionId = null } = {}) {
  if (!event || typeof event !== "object" || !platformKey) return null;
  const type = typeof event.type === "string" ? event.type.trim() : "";
  if (!type) return null;

  const normalizedConnectionId =
    typeof connectionId === "number" && Number.isFinite(connectionId) ? connectionId : null;

  if (type === DESKTOP_RELEASE_REALTIME_CONTRACT.snapshotEventType) {
    const candidates = [
      event.desktop_latest_releases,
      event.desktop_releases,
      event.desktop_release,
      event.latest_desktop_release,
      event.desktop_update,
    ];
    for (const candidate of candidates) {
      const entry = readReleaseEntryForPlatform(candidate, platformKey);
      if (entry) {
        return {
          kind: "snapshot",
          platform: entry.platform,
          version: entry.version,
          publishedAt: entry.publishedAt,
          sourceEventType: type,
          connectionId: normalizedConnectionId,
        };
      }
    }
    return null;
  }

  if (DESKTOP_RELEASE_REALTIME_CONTRACT.provisionalPublishEventTypes.includes(type)) {
    const candidates = [
      event,
      event.release,
      event.releases,
      event.desktop_release,
      event.desktop_latest_releases,
      event.desktop_releases,
    ];
    for (const candidate of candidates) {
      const entry = readReleaseEntryForPlatform(candidate, platformKey);
      if (entry) {
        return {
          kind: "release_published",
          platform: entry.platform,
          version: entry.version,
          publishedAt: entry.publishedAt,
          sourceEventType: type,
          connectionId: normalizedConnectionId,
        };
      }
    }
  }

  return null;
}

/**
 * Create a lightweight renderer-side bridge that forwards validated realtime
 * release signals from the existing inbox SSE loop into the main-process
 * `desktopUpdater` via `coreApi.reportServerRelease`.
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
